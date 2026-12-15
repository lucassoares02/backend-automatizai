/**
 * Crédito por falta (não comparecimento).
 *
 * Agendamento pago online + "não compareceu" → o valor pago (sem a taxa de
 * serviço) vira crédito do cliente NA MESMA LOJA, válido por
 * `companies.no_show_credit_days` (30). O cliente usa o crédito ao agendar de
 * novo, pede o dinheiro antes, ou recebe automaticamente no vencimento — sempre
 * o saldo menos a retenção aceita no checkout (`orders.no_show_retention_percent`,
 * 0–50%). A taxa de serviço (R$ 1,49) nunca volta.
 *
 * Regras de concorrência:
 *  - emitir/restaurar/consumir rodam DENTRO da transação do pedido (o chamador
 *    passa o client `db`); o consumo trava os créditos com FOR UPDATE;
 *  - o reembolso só chama a Pagar.me depois de trocar `active|refund_failed →
 *    refund_pending` num UPDATE condicional (quem não conseguir a troca não estorna).
 *
 * Tolera a migração pendente (DB_CHANGES_NEEDED.md #38): `isReady()` falso →
 * o fluxo antigo continua (falta cancela e estorna 100%).
 */
const crypto = require("crypto");
const pool = require("../db");
const { columnExists, tableExists } = require("../helpers/schema");
const slots = require("../helpers/bookingSlots");

const MAX_RETENTION = 50;
const DEFAULT_RETENTION = 30;
const DEFAULT_CREDIT_DAYS = 30;
const REMINDER_DAYS_BEFORE = 5;
const MAX_REFUND_ATTEMPTS = 5;
const RETRY_AFTER_HOURS = 20;
const STUCK_PENDING_MINUTES = 30;
const APP_URL = (process.env.PUBLIC_APP_URL || process.env.ORIGIN || "").replace(/\/$/, "");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const _error = (status, message, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

// ─── Esquema ──────────────────────────────────────────────────────────────────

const isReady = async () =>
  (await tableExists("customer_credits")) &&
  (await tableExists("customer_credit_movements")) &&
  (await columnExists("orders", "customer_credit_amount")) &&
  (await columnExists("companies", "no_show_retention_percent"));

const _ensureReady = async () => {
  if (!(await isReady())) {
    throw _error(503, "O crédito por falta ainda não está disponível (alteração de banco pendente).", "CREDITS_UNAVAILABLE");
  }
};

// ─── Cálculos puros ─────────────────────────────────────────────────────────

const toCents = (value) => Math.max(0, Math.round(Number(value || 0) * 100));

const clampRetention = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(MAX_RETENTION, Math.max(0, Math.round(n)));
};

/** Retenção arredondada para baixo: o arredondamento favorece o cliente. */
const computeRefund = (balanceCents, retentionPercent) => {
  const balance = Math.max(0, Math.round(Number(balanceCents) || 0));
  const pct = clampRetention(retentionPercent);
  const retention = Math.floor((balance * pct) / 100);
  return { retention_cents: retention, refund_cents: balance - retention };
};

const formatBRL = (cents) => {
  const value = (Math.round(Number(cents) || 0) / 100).toFixed(2).split(".");
  const int = value[0].replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `R$ ${int},${value[1]}`;
};

/** Texto da política mostrado no checkout e na configuração da loja. */
const policyText = (retentionPercent, creditDays = DEFAULT_CREDIT_DAYS) => {
  const pct = clampRetention(retentionPercent);
  const days = Number(creditDays) || DEFAULT_CREDIT_DAYS;
  const refund = pct === 0
    ? "Se não usar, devolvemos o valor integral."
    : `Se não usar, devolvemos o valor com desconto de ${pct}%.`;
  return `Se você não comparecer, o valor vira crédito para remarcar em até ${days} dias. ${refund} A taxa de serviço não é devolvida.`;
};

const _dateLabel = (date, timezone) => {
  const tz = slots.resolveTimezone(timezone);
  const p = slots.zonedParts(new Date(date), tz);
  return `${String(p.day).padStart(2, "0")}/${String(p.month).padStart(2, "0")}`;
};

const creditLink = (token) => (APP_URL && token ? `${APP_URL}/credito/${token}` : "");

// ─── Política da loja ────────────────────────────────────────────────────────

const getCompanyPolicy = async (companyId) => {
  if (!(await isReady())) {
    return {
      available: false,
      retention_percent: DEFAULT_RETENTION,
      credit_days: DEFAULT_CREDIT_DAYS,
      max_retention_percent: MAX_RETENTION,
      text: policyText(DEFAULT_RETENTION),
    };
  }
  const row = (
    await pool.query("SELECT no_show_retention_percent, no_show_credit_days FROM companies WHERE id = $1", [companyId])
  ).rows[0];
  if (!row) throw _error(404, "Empresa não encontrada.");
  const pct = clampRetention(row.no_show_retention_percent);
  const days = Number(row.no_show_credit_days) || DEFAULT_CREDIT_DAYS;
  return {
    available: true,
    retention_percent: pct,
    credit_days: days,
    max_retention_percent: MAX_RETENTION,
    text: policyText(pct, days),
  };
};

const updateCompanyPolicy = async (companyId, { retention_percent: raw }) => {
  await _ensureReady();
  const pct = Number(raw);
  if (!Number.isInteger(pct) || pct < 0 || pct > MAX_RETENTION) {
    throw _error(400, `A retenção precisa ser um número inteiro entre 0% e ${MAX_RETENTION}%.`, "INVALID_RETENTION");
  }
  const res = await pool.query(
    "UPDATE companies SET no_show_retention_percent = $2 WHERE id = $1 RETURNING id",
    [companyId, pct],
  );
  if (!res.rowCount) throw _error(404, "Empresa não encontrada.");
  return getCompanyPolicy(companyId);
};

/**
 * Fotografia da política no checkout: a retenção só vale se o cliente aceitou.
 * Devolve as colunas a gravar no pedido (ou null se o esquema não existe).
 */
const policySnapshotFor = async (db, companyId, accepted) => {
  if (!(await isReady())) return null;
  if (!accepted) return { no_show_retention_percent: null, no_show_policy_accepted_at: null };
  const row = (await db.query("SELECT no_show_retention_percent FROM companies WHERE id = $1", [companyId])).rows[0];
  return {
    no_show_retention_percent: clampRetention(row?.no_show_retention_percent ?? DEFAULT_RETENTION),
    no_show_policy_accepted_at: new Date(),
  };
};

// ─── Movimentos ──────────────────────────────────────────────────────────────

const _movement = (db, creditId, type, amountCents, { orderId = null, createdBy = "system", notes = null } = {}) =>
  db.query(
    `INSERT INTO customer_credit_movements (credit_id, type, amount_cents, order_id, created_by, notes)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [creditId, type, Math.round(amountCents), orderId, String(createdBy || "system").slice(0, 40), notes],
  );

const _actor = (userId, fallback = "system") => (userId ? `user:${userId}` : fallback);

// ─── Uso no checkout ─────────────────────────────────────────────────────────

/**
 * Trava os créditos ativos (não vencidos) do cliente na loja, do que vence
 * primeiro para o último. Chamar dentro da transação do pedido.
 */
const lockAvailable = async (db, companyId, clientId) => {
  if (!(await isReady())) return [];
  const res = await db.query(
    `SELECT id, balance_cents, expires_at
     FROM customer_credits
     WHERE company_id = $1 AND client_id = $2 AND status = 'active'
       AND balance_cents > 0 AND expires_at > NOW()
     ORDER BY expires_at ASC, id ASC
     FOR UPDATE`,
    [companyId, clientId],
  );
  return res.rows.map((r) => ({ id: Number(r.id), balance_cents: Number(r.balance_cents), expires_at: r.expires_at }));
};

/** Divide `amountCents` entre os créditos travados (sem gravar). */
const planUsage = (credits, amountCents) => {
  let remaining = Math.max(0, Math.round(amountCents));
  const plan = [];
  for (const credit of credits) {
    if (remaining <= 0) break;
    const take = Math.min(credit.balance_cents, remaining);
    if (take <= 0) continue;
    plan.push({ credit_id: credit.id, amount_cents: take, balance_after: credit.balance_cents - take });
    remaining -= take;
  }
  return { plan, used_cents: plan.reduce((s, p) => s + p.amount_cents, 0) };
};

/** Grava o consumo planejado (mesma transação da criação do pedido). */
const consume = async (db, plan, orderId, createdBy = "customer") => {
  for (const item of plan) {
    await db.query(
      `UPDATE customer_credits
       SET balance_cents = balance_cents - $2,
           status = CASE WHEN balance_cents - $2 <= 0 THEN 'used' ELSE status END,
           updated_at = NOW()
       WHERE id = $1 AND status = 'active' AND balance_cents >= $2`,
      [item.credit_id, item.amount_cents],
    ).then((r) => {
      if (!r.rowCount) throw _error(409, "Seu crédito mudou. Atualize a tela e tente de novo.", "CREDIT_CHANGED");
    });
    await _movement(db, item.credit_id, "used", item.amount_cents, { orderId, createdBy });
  }
};

/**
 * Pedido que usou crédito foi cancelado/recusado (ou o cliente faltou de novo):
 * o crédito usado volta. Se o crédito ainda está ativo/usado, o saldo volta para
 * ele (mesmo vencimento); se ele já foi reembolsado/encerrado, nasce um crédito
 * novo com as mesmas regras. Idempotente: compara usado × já devolvido.
 */
const restoreUsedForOrder = async (db, orderId, createdBy = "system") => {
  if (!(await isReady())) return [];
  const net = await db.query(
    `SELECT m.credit_id,
            SUM(CASE WHEN m.type = 'used' THEN m.amount_cents ELSE 0 END)
          - SUM(CASE WHEN m.type = 'reversal' THEN m.amount_cents ELSE 0 END) AS pending
     FROM customer_credit_movements m
     WHERE m.order_id = $1 AND m.type IN ('used', 'reversal')
     GROUP BY m.credit_id
     HAVING SUM(CASE WHEN m.type = 'used' THEN m.amount_cents ELSE 0 END)
          - SUM(CASE WHEN m.type = 'reversal' THEN m.amount_cents ELSE 0 END) > 0`,
    [orderId],
  );
  const restored = [];
  for (const row of net.rows) {
    const amount = Number(row.pending);
    const credit = (
      await db.query("SELECT * FROM customer_credits WHERE id = $1 FOR UPDATE", [row.credit_id])
    ).rows[0];
    if (!credit) continue;
    if (["active", "used"].includes(credit.status)) {
      const room = Number(credit.amount_cents) - Number(credit.balance_cents);
      const back = Math.min(amount, room);
      await db.query(
        `UPDATE customer_credits
         SET balance_cents = balance_cents + $2, status = 'active', updated_at = NOW()
         WHERE id = $1`,
        [credit.id, back],
      );
      await _movement(db, credit.id, "reversal", amount, { orderId, createdBy, notes: "Pedido cancelado: crédito devolvido" });
      restored.push({ credit_id: Number(credit.id), amount_cents: back });
    } else {
      // Já reembolsado/encerrado: registra a devolução no extrato antigo e abre
      // um crédito novo com as mesmas regras (origem, retenção e vencimento).
      await _movement(db, credit.id, "reversal", amount, { orderId, createdBy, notes: "Saldo transferido para um novo crédito" });
      const fresh = (
        await db.query(
          `INSERT INTO customer_credits (company_id, client_id, origin_order_id, origin_appointment_id,
             amount_cents, balance_cents, retention_percent, expires_at, status)
           VALUES ($1, $2, $3, $4, $5, $5, $6, $7, 'active')
           RETURNING id`,
          [credit.company_id, credit.client_id, credit.origin_order_id, credit.origin_appointment_id, amount,
            credit.retention_percent, credit.expires_at],
        )
      ).rows[0];
      await _movement(db, fresh.id, "issued", amount, { orderId, createdBy, notes: `Devolução do crédito #${credit.id}` });
      restored.push({ credit_id: Number(fresh.id), amount_cents: amount });
    }
  }
  return restored;
};

// ─── Falta (dentro da transação de ordersService.updateStatus) ──────────────

/**
 * Chamado por ordersService.updateStatus antes do COMMIT, em todo
 * cancelamento/recusa. Devolve o crédito que o pedido usou e, se for falta em
 * pedido pago online, emite o crédito novo. Retorna `{ creditIssued, credit }`;
 * com crédito emitido o chamador NÃO estorna o pagamento.
 */
const onOrderCancelled = async (db, { orderId, current, noShow = false, actor = "system" }) => {
  if (!(await isReady())) return { creditIssued: false, credit: null, restored: [] };
  const restored = await restoreUsedForOrder(db, orderId, actor);
  if (!noShow) return { creditIssued: false, credit: null, restored };

  const paidOnline = current.payment_provider === "pagarme" && current.payment_status === "paid";
  if (!paidOnline) return { creditIssued: false, credit: null, restored };

  const order = (
    await db.query(
      `SELECT o.id, o.company_id, o.client_id, o.total, o.service_fee, o.no_show_retention_percent,
              o.no_show_policy_accepted_at, COALESCE(c.no_show_credit_days, $2) AS credit_days,
              (SELECT a.id FROM appointments a WHERE a.order_id = o.id ORDER BY a.id DESC LIMIT 1) AS appointment_id
       FROM orders o JOIN companies c ON c.id = o.company_id
       WHERE o.id = $1`,
      [orderId, DEFAULT_CREDIT_DAYS],
    )
  ).rows[0];
  if (!order) return { creditIssued: false, credit: null, restored };
  const amount = Math.max(0, toCents(order.total) - toCents(order.service_fee));
  if (amount <= 0) return { creditIssued: false, credit: null, restored };
  // Sem aceite registrado (pedidos antigos), nada é retido.
  const retention = order.no_show_policy_accepted_at ? clampRetention(order.no_show_retention_percent) : 0;
  const days = Math.max(1, Number(order.credit_days) || DEFAULT_CREDIT_DAYS);
  const credit = (
    await db.query(
      `INSERT INTO customer_credits (company_id, client_id, origin_order_id, origin_appointment_id,
         amount_cents, balance_cents, retention_percent, expires_at, status)
       VALUES ($1, $2, $3, $4, $5, $5, $6, NOW() + make_interval(days => $7), 'active')
       RETURNING *`,
      [order.company_id, order.client_id, order.id, order.appointment_id, amount, retention, days],
    )
  ).rows[0];
  await _movement(db, credit.id, "issued", amount, { orderId, createdBy: actor, notes: "Cliente não compareceu" });
  return { creditIssued: true, credit, restored };
};

// ─── Desfazer a falta ────────────────────────────────────────────────────────

/**
 * DELETE /orders/:id/no-show — a loja marcou errado. Só enquanto o crédito
 * emitido estiver intacto (ativo e sem uso). O pedido volta à etapa anterior e
 * o agendamento volta a ocupar o horário.
 */
const undoNoShow = async (orderId, userId = null) => {
  const db = await pool.connect();
  const ready = await isReady();
  try {
    await db.query("BEGIN");
    const order = (
      await db.query("SELECT id, status, payment_status, company_id FROM orders WHERE id = $1 FOR UPDATE", [orderId])
    ).rows[0];
    if (!order) throw _error(404, "Pedido não encontrado.");
    const appointment = (
      await db.query(
        "SELECT id, status FROM appointments WHERE order_id = $1 ORDER BY id DESC LIMIT 1 FOR UPDATE",
        [orderId],
      )
    ).rows[0];
    if (!appointment || appointment.status !== "no_show" || Number(order.status) !== 6) {
      throw _error(409, "Este agendamento não está marcado como falta.", "NOT_NO_SHOW");
    }
    if (["refunded", "refund_pending"].includes(String(order.payment_status || ""))) {
      throw _error(409, "O pagamento deste pedido já foi devolvido; não dá para desfazer a falta.", "ALREADY_REFUNDED");
    }

    if (ready) {
      const credits = (
        await db.query(
          `SELECT * FROM customer_credits
           WHERE origin_order_id = $1 AND status <> 'cancelled'
             AND EXISTS (SELECT 1 FROM customer_credit_movements m
                         WHERE m.credit_id = customer_credits.id AND m.type = 'issued' AND m.order_id = $1)
           FOR UPDATE`,
          [orderId],
        )
      ).rows;
      for (const credit of credits) {
        const moved = (
          await db.query(
            "SELECT COUNT(*)::int AS n FROM customer_credit_movements WHERE credit_id = $1 AND type <> 'issued'",
            [credit.id],
          )
        ).rows[0].n;
        if (credit.status !== "active" || Number(credit.balance_cents) !== Number(credit.amount_cents) || moved > 0) {
          throw _error(409, "O crédito desta falta já foi usado ou devolvido; não dá para desfazer.", "CREDIT_IN_USE");
        }
        await db.query(
          "UPDATE customer_credits SET status = 'cancelled', balance_cents = 0, updated_at = NOW() WHERE id = $1",
          [credit.id],
        );
        await _movement(db, credit.id, "cancelled", Number(credit.amount_cents), {
          orderId,
          createdBy: _actor(userId),
          notes: "Falta desfeita pela loja",
        });
      }
      // Créditos antigos que este pedido tinha usado e que voltaram na falta:
      // são consumidos de novo (o atendimento volta a valer).
      const reversals = (
        await db.query(
          `SELECT credit_id, SUM(amount_cents)::int AS amount
           FROM customer_credit_movements
           WHERE order_id = $1 AND type = 'reversal'
           GROUP BY credit_id`,
          [orderId],
        )
      ).rows;
      for (const r of reversals) {
        const credit = (await db.query("SELECT * FROM customer_credits WHERE id = $1 FOR UPDATE", [r.credit_id])).rows[0];
        if (!credit || credit.status !== "active" || Number(credit.balance_cents) < Number(r.amount)) {
          throw _error(409, "O crédito usado neste pedido já foi devolvido ao cliente; não dá para desfazer.", "CREDIT_IN_USE");
        }
        await consume(db, [{ credit_id: Number(credit.id), amount_cents: Number(r.amount) }], orderId, _actor(userId));
      }
    }

    const history = (
      await db.query(
        "SELECT status FROM order_status_history WHERE order_id = $1 ORDER BY id DESC LIMIT 5",
        [orderId],
      )
    ).rows.map((r) => Number(r.status));
    const idx = history.indexOf(6);
    let previous = idx >= 0 && history[idx + 1] ? history[idx + 1] : 2;
    if ([6, 7, 10].includes(previous)) previous = 2;
    let apptStatus = "confirmed";
    if (previous === 3) apptStatus = "in_progress";
    else if (previous === 1) {
      const approval = (await columnExists("companies", "booking_requires_approval"))
        ? (await db.query("SELECT booking_requires_approval FROM companies WHERE id = $1", [order.company_id])).rows[0]
        : null;
      apptStatus = approval?.booking_requires_approval === true ? "pending" : "confirmed";
    }

    await db.query(
      `UPDATE orders SET status = $2, cancel_reason = NULL, updated_at = NOW() WHERE id = $1`,
      [orderId, previous],
    );
    await db.query(
      `UPDATE appointments SET status = $2, cancelled_at = NULL, cancel_reason = NULL, updated_at = NOW() WHERE id = $1`,
      [appointment.id, apptStatus],
    );
    await db.query(
      "INSERT INTO order_status_history (order_id, status, notes) VALUES ($1, $2, $3)",
      [orderId, String(previous), "Falta desfeita pela loja"],
    );
    await db.query("COMMIT");
    return { order_id: Number(orderId), status: previous, appointment_status: apptStatus };
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    if (err.code === "23P01") {
      throw _error(409, "O horário deste agendamento já foi ocupado por outro cliente.", "BOOKING_SLOT_TAKEN");
    }
    throw err;
  } finally {
    db.release();
  }
};

// ─── Reembolso ───────────────────────────────────────────────────────────────

/**
 * Reembolsa o saldo de um crédito (antecipado, automático ou pela loja).
 * `retentionPercent` (opcional, só da loja) pode ser MENOR que a do pedido —
 * nunca maior. `allowFailedRetry` deixa o job tentar de novo `refund_failed`.
 */
const refundCredit = async (creditId, { requestedBy = "system", retentionPercent = null, allowFailedRetry = false } = {}) => {
  await _ensureReady();
  const current = (await pool.query("SELECT * FROM customer_credits WHERE id = $1", [creditId])).rows[0];
  if (!current) throw _error(404, "Crédito não encontrado.");
  let pct = Number(current.retention_percent);
  if (retentionPercent != null && retentionPercent !== "") {
    const asked = Number(retentionPercent);
    if (!Number.isInteger(asked) || asked < 0) throw _error(400, "Retenção inválida.", "INVALID_RETENTION");
    if (asked > pct) {
      throw _error(400, `A retenção não pode passar de ${pct}%, que foi o combinado com o cliente.`, "RETENTION_ABOVE_POLICY");
    }
    pct = asked;
  }
  const { refund_cents: refund, retention_cents: retention } = computeRefund(current.balance_cents, pct);
  const fromStatuses = allowFailedRetry ? ["active", "refund_failed"] : ["active"];

  // Troca atômica: só quem conseguir chamará a Pagar.me (evita estorno duplicado).
  const claimed = (
    await pool.query(
      `UPDATE customer_credits
       SET status = 'refund_pending', refund_cents = $2, retention_cents = $3, retention_percent = $4,
           refund_requested_by = $5, refund_requested_at = NOW(), refund_attempts = refund_attempts + 1,
           refund_error = NULL, updated_at = NOW()
       WHERE id = $1 AND status = ANY($6::text[]) AND balance_cents = $7
       RETURNING *`,
      [creditId, refund, retention, pct, String(requestedBy).slice(0, 20), fromStatuses, Number(current.balance_cents)],
    )
  ).rows[0];
  if (!claimed) {
    throw _error(409, "Este crédito não pode mais ser reembolsado (já foi usado, devolvido ou está em processamento).", "CREDIT_NOT_REFUNDABLE");
  }
  if (pct !== Number(current.retention_percent)) {
    await _movement(pool, creditId, "manual_adjustment", 0, {
      createdBy: requestedBy,
      notes: `Retenção reduzida de ${current.retention_percent}% para ${pct}%`,
    });
  }
  return _executeRefund(claimed);
};

const _executeRefund = async (credit) => {
  const pagarmeService = require("./pagarmeService");
  const refund = Number(credit.refund_cents);
  const retention = Number(credit.retention_cents);
  try {
    if (refund > 0) {
      const origin = (
        await pool.query(
          "SELECT id, payment_provider, pagarme_charge_id FROM orders WHERE id = $1",
          [credit.origin_order_id],
        )
      ).rows[0];
      if (!origin || origin.payment_provider !== "pagarme" || !origin.pagarme_charge_id) {
        throw new Error("Cobrança Pagar.me do pedido de origem não encontrada.");
      }
      await pagarmeService.refundCharge(origin.pagarme_charge_id, refund, `credit-refund-${credit.id}`);
    }
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query(
        `UPDATE customer_credits
         SET status = 'refunded', balance_cents = 0, refunded_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND status = 'refund_pending'`,
        [credit.id],
      );
      if (retention > 0) {
        await _movement(db, credit.id, "retention", retention, { createdBy: "system", notes: `Retenção de ${credit.retention_percent}%` });
      }
      await _movement(db, credit.id, "refund", refund, { orderId: credit.origin_order_id, createdBy: credit.refund_requested_by || "system" });
      await db.query("COMMIT");
    } catch (err) {
      await db.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      db.release();
    }
    notifyCustomer(credit.id, "refunded");
    return { ...(await _creditRow(credit.id)), refunded: true };
  } catch (err) {
    console.error(`[ALERTA][credito] estorno do crédito ${credit.id} falhou:`, err.message);
    await pool.query(
      `UPDATE customer_credits SET status = 'refund_failed', refund_error = $2, updated_at = NOW()
       WHERE id = $1 AND status = 'refund_pending'`,
      [credit.id, String(err.message || "erro").slice(0, 500)],
    );
    return { ...(await _creditRow(credit.id)), refunded: false };
  }
};

// ─── Leitura ──────────────────────────────────────────────────────────────────

const _creditSelect = `
  SELECT cc.*, cl.name AS client_name, cl.phone AS client_phone,
         o.tag AS origin_order_tag, o.uuid AS origin_order_uuid, o.online_payment_method,
         a.starts_at AS origin_starts_at, mi.name AS origin_service_name,
         comp.name AS company_name, comp.uuid AS company_uuid,
         COALESCE(to_jsonb(comp)->>'slug', NULL) AS company_slug,
         COALESCE(to_jsonb(comp)->>'timezone', NULL) AS company_timezone
  FROM customer_credits cc
  JOIN clients cl ON cl.id = cc.client_id
  JOIN companies comp ON comp.id = cc.company_id
  LEFT JOIN orders o ON o.id = cc.origin_order_id
  LEFT JOIN appointments a ON a.id = cc.origin_appointment_id
  LEFT JOIN menu_items mi ON mi.id = a.menu_item_id`;

const _creditRow = async (id) => {
  const row = (await pool.query(`${_creditSelect} WHERE cc.id = $1`, [id])).rows[0];
  return row ? _serialize(row) : null;
};

const _serialize = (row, { forCustomer = false } = {}) => {
  const balance = Number(row.balance_cents);
  const preview = computeRefund(balance, row.retention_percent);
  const expired = new Date(row.expires_at).getTime() <= Date.now();
  const base = {
    status: row.status,
    amount_cents: Number(row.amount_cents),
    balance_cents: balance,
    retention_percent: Number(row.retention_percent),
    refund_preview_cents: preview.refund_cents,
    retention_preview_cents: preview.retention_cents,
    refund_cents: row.refund_cents == null ? null : Number(row.refund_cents),
    retention_cents: row.retention_cents == null ? null : Number(row.retention_cents),
    expires_at: row.expires_at,
    expired,
    can_use: row.status === "active" && balance > 0 && !expired,
    can_refund: row.status === "active" && balance > 0,
    refunded_at: row.refunded_at,
    created_at: row.created_at,
    origin: {
      service_name: row.origin_service_name || null,
      starts_at: row.origin_starts_at || null,
      order_tag: row.origin_order_tag || null,
      payment_method: row.online_payment_method || null,
    },
    company: {
      name: row.company_name,
      uuid: row.company_uuid,
      slug: row.company_slug || null,
    },
  };
  if (forCustomer) {
    return {
      ...base,
      token: row.public_token,
      client_first_name: String(row.client_name || "").trim().split(/\s+/)[0] || null,
    };
  }
  return {
    ...base,
    id: Number(row.id),
    token: row.public_token,
    link: creditLink(row.public_token),
    company_id: Number(row.company_id),
    client_id: Number(row.client_id),
    client_name: row.client_name,
    client_phone: row.client_phone,
    origin_order_id: Number(row.origin_order_id),
    origin_appointment_id: row.origin_appointment_id == null ? null : Number(row.origin_appointment_id),
    refund_attempts: Number(row.refund_attempts || 0),
    refund_error: row.refund_error || null,
    refund_requested_by: row.refund_requested_by || null,
  };
};

const listForCompany = async (companyId, { status = null } = {}) => {
  if (!(await isReady())) return { available: false, credits: [], totals: { active_cents: 0, active_count: 0 } };
  const params = [companyId];
  let filter = "";
  if (status === "open") {
    filter = "AND cc.status IN ('active', 'refund_pending', 'refund_failed')";
  } else if (status) {
    params.push(String(status));
    filter = `AND cc.status = $${params.length}`;
  } else {
    filter = "AND cc.status <> 'cancelled'";
  }
  const rows = (
    await pool.query(
      `${_creditSelect} WHERE cc.company_id = $1 ${filter}
       ORDER BY (cc.status = 'refund_failed') DESC, (cc.status = 'active') DESC, cc.expires_at ASC, cc.id DESC
       LIMIT 500`,
      params,
    )
  ).rows.map((r) => _serialize(r));
  const active = rows.filter((c) => c.status === "active");
  return {
    available: true,
    credits: rows,
    totals: {
      active_cents: active.reduce((s, c) => s + c.balance_cents, 0),
      active_count: active.length,
      failed_count: rows.filter((c) => c.status === "refund_failed").length,
    },
  };
};

const getForCompany = async (creditId) => {
  await _ensureReady();
  const credit = await _creditRow(creditId);
  if (!credit) throw _error(404, "Crédito não encontrado.");
  const movements = (
    await pool.query(
      `SELECT m.id, m.type, m.amount_cents, m.order_id, m.created_by, m.notes, m.created_at, o.tag AS order_tag
       FROM customer_credit_movements m LEFT JOIN orders o ON o.id = m.order_id
       WHERE m.credit_id = $1 ORDER BY m.created_at ASC, m.id ASC`,
      [creditId],
    )
  ).rows.map((m) => ({ ...m, id: Number(m.id), amount_cents: Number(m.amount_cents) }));
  return { ...credit, movements };
};

/** Crédito emitido pela falta de um pedido (detalhe da Agenda). */
const forOriginOrder = async (orderId) => {
  if (!(await isReady())) return null;
  const row = (
    await pool.query(
      `${_creditSelect} WHERE cc.origin_order_id = $1 AND cc.status <> 'cancelled'
       ORDER BY cc.id ASC LIMIT 1`,
      [orderId],
    )
  ).rows[0];
  if (!row) return null;
  const credit = _serialize(row);
  const moved = (
    await pool.query("SELECT COUNT(*)::int AS n FROM customer_credit_movements WHERE credit_id = $1 AND type <> 'issued'", [credit.id])
  ).rows[0].n;
  return { ...credit, can_undo: credit.status === "active" && credit.balance_cents === credit.amount_cents && moved === 0 };
};

/** Quanto de crédito o pedido usou (para o detalhe e o acompanhamento). */
const usedByOrder = async (orderId) => {
  if (!(await isReady())) return 0;
  const row = (
    await pool.query(
      `SELECT COALESCE(SUM(CASE WHEN type = 'used' THEN amount_cents ELSE 0 END), 0)
            - COALESCE(SUM(CASE WHEN type = 'reversal' THEN amount_cents ELSE 0 END), 0) AS n
       FROM customer_credit_movements WHERE order_id = $1 AND type IN ('used', 'reversal')`,
      [orderId],
    )
  ).rows[0];
  return Math.max(0, Number(row?.n || 0));
};

const _resolveToken = async (token) => {
  const ref = String(token || "").trim();
  if (!UUID_RE.test(ref)) throw _error(404, "Crédito não encontrado.");
  await _ensureReady();
  const row = (await pool.query(`${_creditSelect} WHERE cc.public_token = $1 AND cc.status <> 'cancelled'`, [ref])).rows[0];
  if (!row) throw _error(404, "Crédito não encontrado.");
  return row;
};

/** GET /public/credits/:token — tela "Meu crédito" (link do WhatsApp). */
const getPublic = async (token) => _serialize(await _resolveToken(token), { forCustomer: true });

/** POST /public/credits/:token/refund — cliente prefere o dinheiro. */
const requestPublicRefund = async (token) => {
  const row = await _resolveToken(token);
  await refundCredit(Number(row.id), { requestedBy: "customer" });
  return getPublic(token);
};

/**
 * Saldo disponível para o checkout. Exige o telefone do cliente (mesma prova
 * de posse do fluxo de identificação) para não expor saldo por id.
 */
const availableForClient = async ({ companyId, clientId, phone }) => {
  const empty = { available: false, balance_cents: 0, credits: [] };
  if (!(await isReady())) return empty;
  const { normalizePhone } = require("../helpers/phone");
  const norm = normalizePhone(phone);
  if (!norm) throw _error(400, "Informe o telefone do cliente.");
  const owner = await pool.query(
    `SELECT 1 FROM clients WHERE id = $1 AND company_id = $2 AND deactivated_at IS NULL
       AND normalize_phone(phone) = $3 LIMIT 1`,
    [clientId, companyId, norm],
  );
  if (!owner.rows[0]) return { ...empty, available: true };
  const rows = (
    await pool.query(
      `SELECT public_token, balance_cents, expires_at FROM customer_credits
       WHERE company_id = $1 AND client_id = $2 AND status = 'active' AND balance_cents > 0 AND expires_at > NOW()
       ORDER BY expires_at ASC, id ASC`,
      [companyId, clientId],
    )
  ).rows;
  return {
    available: true,
    balance_cents: rows.reduce((s, r) => s + Number(r.balance_cents), 0),
    credits: rows.map((r) => ({ token: r.public_token, balance_cents: Number(r.balance_cents), expires_at: r.expires_at })),
  };
};

// ─── Ajuste manual (só mais generoso) ───────────────────────────────────────

const adjust = async (creditId, { expires_at: rawExpires, retention_percent: rawRetention }, userId = null) => {
  await _ensureReady();
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const credit = (await db.query("SELECT * FROM customer_credits WHERE id = $1 FOR UPDATE", [creditId])).rows[0];
    if (!credit) throw _error(404, "Crédito não encontrado.");
    if (credit.status !== "active") throw _error(409, "Só dá para ajustar um crédito ativo.", "CREDIT_NOT_ACTIVE");
    const notes = [];
    if (rawRetention != null && rawRetention !== "") {
      const pct = Number(rawRetention);
      if (!Number.isInteger(pct) || pct < 0) throw _error(400, "Retenção inválida.", "INVALID_RETENTION");
      if (pct > Number(credit.retention_percent)) {
        throw _error(400, `A retenção não pode passar de ${credit.retention_percent}%, que foi o combinado com o cliente.`, "RETENTION_ABOVE_POLICY");
      }
      if (pct !== Number(credit.retention_percent)) {
        await db.query("UPDATE customer_credits SET retention_percent = $2, updated_at = NOW() WHERE id = $1", [creditId, pct]);
        notes.push(`Retenção reduzida de ${credit.retention_percent}% para ${pct}%`);
      }
    }
    if (rawExpires != null && rawExpires !== "") {
      const date = new Date(rawExpires);
      if (Number.isNaN(date.getTime())) throw _error(400, "Data de vencimento inválida.");
      if (date.getTime() <= new Date(credit.expires_at).getTime()) {
        throw _error(400, "O novo vencimento precisa ser depois do atual (só dá para estender o prazo).", "EXPIRES_NOT_EXTENDED");
      }
      await db.query(
        "UPDATE customer_credits SET expires_at = $2, reminder_sent_at = NULL, updated_at = NOW() WHERE id = $1",
        [creditId, date],
      );
      notes.push(`Prazo estendido até ${date.toISOString().slice(0, 10)}`);
    }
    if (!notes.length) throw _error(400, "Nada para ajustar.");
    await _movement(db, creditId, "manual_adjustment", 0, { createdBy: _actor(userId), notes: notes.join("; ") });
    await db.query("COMMIT");
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    db.release();
  }
  return getForCompany(creditId);
};

// ─── Mensagens ao cliente (WhatsApp via n8n) ────────────────────────────────

const _MESSAGES = {
  issued: (c) => {
    const when = c.origin_starts_at ? ` de ${_dateLabel(c.origin_starts_at, c.company_timezone)}` : "";
    const link = creditLink(c.public_token);
    const preview = computeRefund(c.balance_cents, c.retention_percent);
    return `Olá ${_firstName(c.client_name)}, você não compareceu ao agendamento${when} na ${c.company_name}. `
      + `Seus ${formatBRL(c.balance_cents)} viraram crédito até ${_dateLabel(c.expires_at, c.company_timezone)}. `
      + `Remarque aqui: ${link} . Se preferir o dinheiro, você recebe ${formatBRL(preview.refund_cents)}: ${link}?acao=reembolso`;
  },
  reminder: (c) => {
    const preview = computeRefund(c.balance_cents, c.retention_percent);
    return `Olá ${_firstName(c.client_name)}, você ainda tem ${formatBRL(c.balance_cents)} de crédito na ${c.company_name}, `
      + `válido até ${_dateLabel(c.expires_at, c.company_timezone)}. Remarque aqui: ${creditLink(c.public_token)} . `
      + `Se não usar, devolvemos ${formatBRL(preview.refund_cents)} automaticamente.`;
  },
  refunded: (c) => {
    const when = c.online_payment_method === "pix"
      ? "No Pix, o valor costuma cair em até 1 dia útil."
      : "No cartão, o valor aparece na fatura em até 2 ciclos, conforme o banco.";
    return `Olá ${_firstName(c.client_name)}, devolvemos ${formatBRL(c.refund_cents)} do seu crédito na ${c.company_name}. ${when}`;
  },
};

const _firstName = (name) => String(name || "").trim().split(/\s+/)[0] || "";

/** Fire-and-forget: nunca lança. Retorna true se enviou. */
const notifyCustomer = async (creditId, kind) => {
  try {
    const builder = _MESSAGES[kind];
    if (!builder) return false;
    const c = (await pool.query(`${_creditSelect} WHERE cc.id = $1`, [creditId])).rows[0];
    if (!c || !String(c.client_phone || "").trim()) return false;
    const message = builder(c);
    const { n8nUrlWebhook } = require("./evolutionService");
    const user = process.env.WEBHOOK_N8N_USER;
    const pass = process.env.WEBHOOK_N8N_PASS;
    const res = await fetch(`${n8nUrlWebhook}automatic-update-order`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`,
      },
      body: JSON.stringify({
        event: "customer_credit",
        notification_id: `credit_${kind}`,
        order_id: Number(c.origin_order_id),
        message,
        company: { id: Number(c.company_id), name: c.company_name },
        customer: { id: Number(c.client_id), name: c.client_name, phone: c.client_phone },
        credit: {
          id: Number(c.id),
          status: c.status,
          balance: Number(c.balance_cents) / 100,
          refund: c.refund_cents == null ? null : Number(c.refund_cents) / 100,
          expires_at: c.expires_at,
          link: creditLink(c.public_token) || null,
        },
        notified_at: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return true;
  } catch (err) {
    console.error(`[credito] falha ao avisar o cliente. credito=${creditId} evento=${kind} erro=${err.message}`);
    return false;
  }
};

// ─── Job (vencimento, nova tentativa, lembrete) ─────────────────────────────

const runMaintenance = async ({ limit = 100 } = {}) => {
  const summary = { expired: 0, retried: 0, reminded: 0, failed: 0 };
  if (!(await isReady())) return summary;

  // Reembolso que ficou no meio do caminho (processo caiu) vira falha para nova tentativa.
  await pool.query(
    `UPDATE customer_credits
     SET status = 'refund_failed', refund_error = COALESCE(refund_error, 'Estorno interrompido'), updated_at = NOW()
     WHERE status = 'refund_pending' AND refund_requested_at < NOW() - make_interval(mins => $1)`,
    [STUCK_PENDING_MINUTES],
  );

  const expired = (
    await pool.query(
      `SELECT id FROM customer_credits WHERE status = 'active' AND expires_at < NOW() ORDER BY expires_at ASC LIMIT $1`,
      [limit],
    )
  ).rows;
  for (const { id } of expired) {
    try {
      const r = await refundCredit(Number(id), { requestedBy: "system" });
      summary.expired += 1;
      if (!r.refunded) summary.failed += 1;
    } catch (err) {
      if (err.code !== "CREDIT_NOT_REFUNDABLE") console.error(`[credito] vencimento do crédito ${id}:`, err.message);
    }
  }

  const failed = (
    await pool.query(
      `SELECT id FROM customer_credits
       WHERE status = 'refund_failed' AND refund_attempts < $1
         AND (refund_requested_at IS NULL OR refund_requested_at < NOW() - make_interval(hours => $2))
       ORDER BY refund_requested_at ASC NULLS FIRST LIMIT $3`,
      [MAX_REFUND_ATTEMPTS, RETRY_AFTER_HOURS, limit],
    )
  ).rows;
  for (const { id } of failed) {
    try {
      const r = await refundCredit(Number(id), { requestedBy: "system", allowFailedRetry: true });
      summary.retried += 1;
      if (!r.refunded) summary.failed += 1;
    } catch (err) {
      if (err.code !== "CREDIT_NOT_REFUNDABLE") console.error(`[credito] nova tentativa do crédito ${id}:`, err.message);
    }
  }
  const exhausted = (
    await pool.query(
      "SELECT COUNT(*)::int AS n FROM customer_credits WHERE status = 'refund_failed' AND refund_attempts >= $1",
      [MAX_REFUND_ATTEMPTS],
    )
  ).rows[0].n;
  if (exhausted > 0) {
    console.error(`[ALERTA][credito] ${exhausted} estorno(s) de crédito esgotaram as tentativas automáticas; tratar manualmente.`);
  }

  // Lembrete 5 dias antes de vencer (marca antes de enviar: no máximo um aviso).
  const due = (
    await pool.query(
      `UPDATE customer_credits SET reminder_sent_at = NOW()
       WHERE id IN (
         SELECT id FROM customer_credits
         WHERE status = 'active' AND balance_cents > 0 AND reminder_sent_at IS NULL
           AND expires_at > NOW() AND expires_at <= NOW() + make_interval(days => $1)
           AND created_at < NOW() - INTERVAL '1 day'
         ORDER BY expires_at ASC LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       RETURNING id`,
      [REMINDER_DAYS_BEFORE, limit],
    )
  ).rows;
  for (const { id } of due) {
    if (await notifyCustomer(Number(id), "reminder")) summary.reminded += 1;
  }
  return summary;
};

module.exports = {
  MAX_RETENTION,
  DEFAULT_RETENTION,
  DEFAULT_CREDIT_DAYS,
  isReady,
  computeRefund,
  clampRetention,
  formatBRL,
  policyText,
  creditLink,
  getCompanyPolicy,
  updateCompanyPolicy,
  policySnapshotFor,
  lockAvailable,
  planUsage,
  consume,
  restoreUsedForOrder,
  onOrderCancelled,
  undoNoShow,
  refundCredit,
  listForCompany,
  getForCompany,
  forOriginOrder,
  usedByOrder,
  getPublic,
  requestPublicRefund,
  availableForClient,
  adjust,
  notifyCustomer,
  runMaintenance,
};
