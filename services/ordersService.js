const pool = require("../db");
const orderWebhookService = require("./orderWebhookService");
const campaignsService = require("./campaignsService");
const couponsService = require("./couponsService");
const bookingService = require("./bookingService");
const pagarmeService = require("./pagarmeService");
const customerCreditService = require("./customerCreditService");
const pagarmeAcceptedMethodsService = require("./pagarmeAcceptedMethodsService");
const productOptionsService = require("./productOptionsService");
const { generateUniqueOrderTag } = require("../helpers/orderTag");
const { columnExists, tableExists } = require("../helpers/schema");
const { assertIdsBelongToCompany } = require("../helpers/tenantOwnership");
const {
  CASH_PAYMENT_TYPE,
  parseChangeFor,
  assertChangeForCoversTotal,
  notesWithChangeFor,
} = require("../helpers/changeFor");
const STATUS_IN_PROGRESS = [1, 2, 3, 4, 8];
const STATUS_COMPLETED = [5, 9];
const STATUS_CANCELLED = [6, 7];

// Fuso do negócio (BRT, UTC-3, sem horário de verão desde 2019). O servidor de
// produção roda em UTC, então comparar `created_at::date` com `CURRENT_DATE`
// (ambos em UTC) faz os pedidos "de hoje" sumirem depois das 21h BRT — quando já
// é meia-noite em UTC.
//
// `orders.created_at` é `timestamp WITHOUT time zone` guardando o relógio de
// parede em UTC. Por isso primeiro anexamos UTC (AT TIME ZONE 'UTC' → instante
// timestamptz) e só então convertemos para São Paulo antes do ::date. O `now()`
// já é timestamptz, então uma única conversão basta.
const BUSINESS_TZ = "America/Sao_Paulo";
const IS_TODAY_BRT = `((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE '${BUSINESS_TZ}')::date = (now() AT TIME ZONE '${BUSINESS_TZ}')::date`;

const _hasStockReservationSchema = async () => {
  const [unlimited, quantity, reserved, reservationItems] = await Promise.all([
    columnExists("menu_items", "stock_unlimited"),
    columnExists("menu_items", "stock_quantity"),
    columnExists("orders", "stock_reserved"),
    columnExists("orders", "stock_reservation_items"),
  ]);
  return unlimited && quantity && reserved && reservationItems;
};

const _restoreReservedStock = async (client, reservationItems) => {
  if (!Array.isArray(reservationItems)) return;
  for (const entry of reservationItems) {
    const menuItemId = Number(entry?.menu_item_id);
    const quantity = Number(entry?.quantity);
    if (!Number.isInteger(menuItemId) || menuItemId <= 0) continue;
    if (!Number.isInteger(quantity) || quantity <= 0) continue;
    await client.query(
      `UPDATE menu_items
       SET stock_quantity = stock_quantity + $2
       WHERE id = $1
         AND COALESCE(stock_unlimited, true) = false`,
      [menuItemId, quantity],
    );
  }
};

const ORDER_SELECT = `
  SELECT o.*,
         COALESCE(
           (to_jsonb(o)->>'delivery_fee_pending_agreement')::boolean,
           false
         ) AS delivery_fee_pending_agreement,
         (to_jsonb(o)->>'delivery_distance_meters')::integer AS delivery_distance_meters,
         (to_jsonb(o)->>'delivery_fee_agreement_confirmed_at')::timestamptz
           AS delivery_fee_agreement_confirmed_at,
         c.name  AS client_name,
         c.phone AS client_phone,
         pm.label AS payment_method_label,
         pm.type  AS payment_method_type,
         (to_jsonb(o)->>'coupon_discount')::numeric AS coupon_discount,
         (SELECT cp.code FROM coupons cp
           WHERE cp.id = (to_jsonb(o)->>'coupon_id')::int) AS coupon_code,
         COALESCE(
           (SELECT json_agg(
              json_build_object(
                'id', oi.id,
                'menu_item_id', oi.menu_item_id,
                'item_name', oi.item_name,
                'name', oi.item_name,
                'image_url', (SELECT mi.image_url FROM menu_items mi WHERE mi.id = oi.menu_item_id),
                'quantity', oi.quantity,
                'item_price', oi.item_price,
                'unit_price', oi.item_price,
                'subtotal', oi.subtotal,
                'notes', oi.notes,
                'promotion_id', oi.promotion_id,
                'promotion_group_key', oi.promotion_group_key,
                'options', COALESCE((
                  SELECT json_agg(
                    json_build_object(
                      'menu_item_id', oio.menu_item_id,
                      'group_id', oio.group_id,
                      'group_name', oio.group_name,
                      'option_id', oio.option_id,
                      'option_name', oio.option_name,
                      'additional_price', oio.additional_price,
                      'quantity', oio.quantity
                    ) ORDER BY oio.id
                  ) FROM order_item_options oio WHERE oio.order_item_id = oi.id
                ), '[]'::json)
              ) ORDER BY oi.id
            ) FROM order_items oi WHERE oi.order_id = o.id),
           '[]'::json
         ) AS items,
         (SELECT COUNT(*) FROM order_messages m
          WHERE m.order_id = o.id AND m.sender_type = 'customer' AND m.is_read = false) AS unread_messages_count
         /*APPOINTMENT*/
  FROM orders o
  LEFT JOIN clients c ON c.id = o.client_id AND c.company_id = o.company_id
  LEFT JOIN payment_methods pm ON pm.id = o.payment_method_id
`;

// Pedido de serviço: o agendamento vem junto para os cards/detalhes mostrarem
// serviço, profissional e horário sem outra chamada.
const APPOINTMENT_JSON = `,
         (SELECT json_build_object(
            'id', a.id,
            'status', a.status,
            'starts_at', a.starts_at,
            'ends_at', a.ends_at,
            'hold_expires_at', a.hold_expires_at,
            'menu_item_id', a.menu_item_id,
            'service_name', mi.name,
            'service_image_url', mi.image_url,
            'professional_id', a.professional_id,
            'professional_name', p.name,
            'professional_photo_url', p.photo_url,
            'rescheduled_count', a.rescheduled_count,
            'cancel_reason', a.cancel_reason
          )
          FROM appointments a
          LEFT JOIN menu_items mi ON mi.id = a.menu_item_id
          LEFT JOIN professionals p ON p.id = a.professional_id
          WHERE a.order_id = o.id
          ORDER BY a.id DESC
          LIMIT 1) AS appointment`;

const _orderSelect = async () =>
  ORDER_SELECT.replace("/*APPOINTMENT*/", (await tableExists("appointments")) ? APPOINTMENT_JSON : "");

const findByCompany = async (companyId) => {
  const result = await pool.query(
    `${await _orderSelect()}
     WHERE o.company_id = $1
     GROUP BY o.id, c.name, c.phone, pm.label, pm.type
     ORDER BY o.created_at DESC`,
    [companyId],
  );
  return result.rows;
};

const findTodayByCompany = async (companyId) => {
  const result = await pool.query(
    `${await _orderSelect()}
     WHERE o.company_id = $1
       AND ${IS_TODAY_BRT}
     GROUP BY o.id, c.name, c.phone, pm.label, pm.type
     ORDER BY o.created_at DESC`,
    [companyId],
  );
  return result.rows;
};

const unseenCountByCompany = async (companyId) => {
  if (!(await columnExists("orders", "merchant_viewed"))) {
    return { tracking_enabled: false, count: 0 };
  }

  const hasAppointments = await tableExists("appointments");
  const appointmentFilter = hasAppointments
    ? `AND (
         NOT EXISTS (SELECT 1 FROM appointments a WHERE a.order_id = o.id)
         OR EXISTS (
           SELECT 1 FROM appointments a
           WHERE a.order_id = o.id AND a.status IN ('pending', 'confirmed')
         )
       )`
    : "";
  const result = await pool.query(
    `SELECT COUNT(*)::int AS count
     FROM orders o
     WHERE o.company_id = $1
       AND o.merchant_viewed = false
       ${appointmentFilter}`,
    [companyId],
  );
  return { tracking_enabled: true, count: result.rows[0]?.count ?? 0 };
};

const markCompanyOrdersViewed = async (companyId) => {
  if (!(await columnExists("orders", "merchant_viewed"))) return false;
  await pool.query(
    `UPDATE orders SET merchant_viewed = true
     WHERE company_id = $1 AND merchant_viewed = false`,
    [companyId],
  );
  return true;
};

const markOrderViewed = async (orderId) => {
  if (!(await columnExists("orders", "merchant_viewed"))) return false;
  await pool.query(
    "UPDATE orders SET merchant_viewed = true WHERE id = $1",
    [orderId],
  );
  return true;
};

const find = async (id) => {
  const result = await pool.query(
    `${await _orderSelect()}
     WHERE o.id = $1
     GROUP BY o.id, c.name, c.phone, pm.label, pm.type`,
    [id],
  );
  return result.rows[0] || null;
};

const summarize = async (companyId) => {
  const result = await pool.query(
    `WITH latest_status AS (
       SELECT DISTINCT ON (order_id)
         order_id,
         CASE WHEN status ~ '^[0-9]+$' THEN status::int ELSE NULL END AS status_code
       FROM order_status_history
       ORDER BY order_id, created_at DESC
     )
     SELECT
       COUNT(*)                                                                                      AS total,
       COUNT(*) FILTER (WHERE ${IS_TODAY_BRT})                                                       AS today,
       COUNT(*) FILTER (WHERE ls.status_code IS NULL OR ls.status_code = ANY($2::int[]))            AS in_progress,
       COUNT(*) FILTER (WHERE ls.status_code = ANY($3::int[]))                                      AS completed,
       COUNT(*) FILTER (WHERE ls.status_code = ANY($4::int[]))                                      AS cancelled,
       COALESCE(SUM(o.total), 0)                                                                     AS total_value,
       COALESCE(SUM(o.total) FILTER (WHERE ${IS_TODAY_BRT}), 0)                                      AS today_value,
       COALESCE(SUM(o.total) FILTER (WHERE ls.status_code IS NULL OR ls.status_code = ANY($2::int[])), 0) AS in_progress_value,
       COALESCE(SUM(o.total) FILTER (WHERE ls.status_code = ANY($3::int[])), 0)                     AS completed_value,
       COALESCE(SUM(o.total) FILTER (WHERE ls.status_code = ANY($4::int[])), 0)                     AS cancelled_value
     FROM orders o
     LEFT JOIN latest_status ls ON ls.order_id = o.id
     WHERE o.company_id = $1`,
    [companyId, STATUS_IN_PROGRESS, STATUS_COMPLETED, STATUS_CANCELLED],
  );
  return result.rows[0];
};

const CLIENT_NOT_OWNED = "Cliente não pertence a esta empresa.";

// O corpo pode trazer o id como string; a conferência de dono e a gravação usam o mesmo número.
const _toId = (value) => (value === null || value === undefined ? null : Number(value));

// ─── Pagamento online no pedido criado pelo painel ─────────────────────────────
// Mesma regra do cardápio público: a loja só recebe online com o recebedor
// Pagar.me habilitado (com self-heal do status) e apenas pelas formas aceitas
// (Pix e/ou cartão). Devolve { enabled, pix, card } — nunca lança por falha de
// sincronização com a Pagar.me (conta como desabilitado).
const ONLINE_METHODS = ["pix", "card"];
const ONLINE_METHOD_LABEL = { pix: "Pix", card: "Cartão de crédito" };
const _onlineServiceFee = () =>
  Number(Number(process.env.PUBLIC_SERVICE_FEE_AMOUNT ?? 1.49).toFixed(2));
// Taxa informada ao comerciante quando o "Novo pedido" gera link de pagamento.
const _paymentLinkFeePercent = () => {
  const n = Number(process.env.PANEL_PAYMENT_LINK_FEE_PERCENT ?? 2);
  return Number.isFinite(n) && n >= 0 ? n : 2;
};

// "Pagamento já efetuado" marcado no painel: aceita boolean ou string.
const _isTruthy = (v) => v === true || v === 1 || ["true", "1", "on", "yes"].includes(String(v ?? "").toLowerCase());

const getOnlinePaymentOptions = async (companyId) => {
  const r = await pool.query(
    "SELECT pagarme_recipient_id, pagarme_charges_enabled FROM companies WHERE id = $1",
    [Number(companyId)],
  );
  const company = r.rows[0];
  const disabled = { enabled: false, pix: false, card: false, service_fee: 0, link_fee_percent: 0 };
  if (!company) return disabled;
  let enabled = company.pagarme_charges_enabled === true;
  if (!enabled && company.pagarme_recipient_id) {
    try {
      const status = await pagarmeService.refreshRecipientStatus(Number(companyId));
      enabled = status?.charges_enabled === true;
    } catch (_) {
      enabled = false;
    }
  }
  if (!enabled) return disabled;
  const accepted = await pagarmeAcceptedMethodsService.getAcceptedMethods(Number(companyId));
  return {
    enabled: true,
    pix: accepted.pix === true,
    card: accepted.card === true,
    service_fee: _onlineServiceFee(),
    link_fee_percent: _paymentLinkFeePercent(),
  };
};

// Valida o sub-método online pedido pelo painel. Sem pedido de online devolve
// null (pedido presencial, comportamento anterior — o n8n também usa esta rota).
// Com `alreadyPaid` o pedido só é registrado (sem link/cobrança), então não
// depende do recebedor Pagar.me — só o sub-método precisa ser válido.
const _resolvePanelOnlineMethod = async (companyId, requested, { alreadyPaid = false } = {}) => {
  if (requested === undefined || requested === null || requested === "") return null;
  const method = String(requested).trim().toLowerCase();
  if (!ONLINE_METHODS.includes(method)) {
    throw Object.assign(new Error("Forma de pagamento online inválida. Use Pix ou cartão."), { status: 400 });
  }
  if (alreadyPaid) return method;
  const options = await getOnlinePaymentOptions(companyId);
  if (!options.enabled) {
    throw Object.assign(
      new Error("O pagamento online não está disponível para esta loja."),
      { status: 409, code: "online_payment_unavailable" },
    );
  }
  if (options[method] !== true) {
    throw Object.assign(
      new Error(`Esta loja não aceita pagamento online com ${ONLINE_METHOD_LABEL[method]}.`),
      { status: 409, code: "online_method_disabled" },
    );
  }
  return method;
};

// Complementos/adicionais escolhidos pelo comerciante no "Novo pedido".
// Item com `options` (array, mesmo vazio) é validado pela mesma regra do fluxo
// público (obrigatórios, mínimo/máximo, opções ativas do produto) e o preço dos
// adicionais é resolvido no servidor: unit_price = base + adicionais. O preço
// base é `base_unit_price` (ou `unit_price`, quando só a base é enviada).
// Item sem `options` (ex.: n8n) mantém o comportamento antigo.
const _resolvePanelItems = async (items) => {
  const out = [];
  for (const item of items) {
    if (!Array.isArray(item.options) || !item.menu_item_id) {
      out.push({ ...item, _options_snapshot: [] });
      continue;
    }
    let result;
    try {
      result = await productOptionsService.validateSelections(_toId(item.menu_item_id), item.options);
    } catch (err) {
      throw Object.assign(new Error(err.message), { status: 400 });
    }
    const qty = Number(item.quantity ?? 1);
    const base = Number(item.base_unit_price ?? item.unit_price ?? 0);
    const unit = Number((base + result.extraTotalPerUnit).toFixed(2));
    out.push({
      ...item,
      unit_price: unit,
      subtotal: Number((unit * qty).toFixed(2)),
      _options_snapshot: result.snapshot,
    });
  }
  return out;
};

const create = async (data) => {
  const { company_id, notes, delivery_address, scheduled_for } = data;
  const client_id = Number(data.client_id);
  // "Pagamento já efetuado": o comerciante já recebeu (qualquer forma). O pedido
  // é só registrado como pago — sem link de pagamento nem taxa de serviço.
  const alreadyPaid = _isTruthy(data.already_paid);
  // Pagamento online (Pagar.me): o pedido nasce em "Pagamento Pendente" (10) e o
  // cliente paga pelo link de acompanhamento (/pedido/:uuid). Sem forma presencial.
  const onlineMethod = await _resolvePanelOnlineMethod(company_id, data.online_payment_method, { alreadyPaid });
  const payment_provider = onlineMethod && !alreadyPaid ? "pagarme" : null;
  const payment_method_id = onlineMethod ? null : _toId(data.payment_method_id);

  // delivery_type é BOOLEAN no DB (TRUE = entrega, FALSE = retirada).
  // Aceita boolean direto, ou string 'delivery'/'pickup' por compatibilidade.
  let delivery_type;
  if (data.delivery_type === false || data.delivery_type === "pickup") {
    delivery_type = false;
  } else if (data.delivery_type === true || data.delivery_type === "delivery") {
    delivery_type = true;
  } else {
    delivery_type = null;
  }

  const delivery_fee = Number(data.delivery_fee ?? 0);
  const manualDiscount = Number(data.discount ?? 0);
  const couponCode = data.coupon_code ? String(data.coupon_code).trim() : null;
  let scheduledFor = null;
  if (scheduled_for != null) {
    const parsed = new Date(scheduled_for);
    if (Number.isNaN(parsed.getTime())) {
      throw Object.assign(new Error("Data de agendamento inválida."), { status: 400 });
    }
    if (parsed.getTime() <= Date.now()) {
      throw Object.assign(new Error("O agendamento deve ser para um horário futuro."), { status: 400 });
    }
    scheduledFor = parsed.toISOString();
  }

  await assertIdsBelongToCompany("clients", [client_id], company_id, CLIENT_NOT_OWNED);
  await assertIdsBelongToCompany("payment_methods", [payment_method_id], company_id, "Forma de pagamento não pertence a esta empresa.");
  await assertIdsBelongToCompany("menu_items", data.items.map((i) => _toId(i.menu_item_id)), company_id, "Produto não pertence a esta empresa.");
  // Só depois de confirmar que os produtos são da empresa (não expõe grupos de
  // opções de outra loja nas mensagens de validação).
  const items = await _resolvePanelItems(data.items);
  const subtotal = items.reduce((sum, i) => sum + Number(i.subtotal), 0);

  // Troco: só no pagamento em dinheiro (payment_methods.type = 4) cobrado na
  // entrega. Online ou "já efetuado" não tem troco — o valor é ignorado.
  let change_for = null;
  const requestedChangeFor = parseChangeFor(data.change_for);
  if (requestedChangeFor != null && !onlineMethod && !alreadyPaid && payment_method_id) {
    const pmTypeRes = await pool.query(
      "SELECT type FROM payment_methods WHERE id = $1 AND company_id = $2",
      [payment_method_id, company_id],
    );
    if (String(pmTypeRes.rows[0]?.type ?? "") === CASH_PAYMENT_TYPE) change_for = requestedChangeFor;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const tag = await generateUniqueOrderTag(client);

    // Cupom: revalida e resgata dentro da transação (servidor é a fonte da
    // verdade do desconto, como no fluxo público). Incrementa o uso de forma
    // atômica e lança 400 se o cupom não for mais válido.
    let couponId = null;
    let couponDiscount = 0;
    if (couponCode && client_id) {
      const redeemed = await couponsService.redeemForOrder(client, {
        companyId: company_id,
        code: couponCode,
        clientId: client_id,
        subtotal,
        deliveryFee: delivery_fee,
        items,
      });
      couponId = redeemed.coupon_id;
      couponDiscount = redeemed.discount;
    }

    // Taxa de serviço: mesma regra do fluxo público — cobrada só no pagamento
    // online, entra no total cobrado pela Pagar.me e fica com a plataforma.
    const service_fee = payment_provider ? _onlineServiceFee() : 0;
    const total = Number(
      (subtotal + delivery_fee - manualDiscount - couponDiscount + service_fee).toFixed(2),
    );
    const initialStatus = payment_provider ? 10 : 1;
    assertChangeForCoversTotal(change_for, total);
    // Sem a coluna (DB #45 pendente), o troco vai nas observações do pedido.
    const hasChangeForCol = change_for != null && (await columnExists("orders", "change_for"));
    const orderNotes = change_for != null && !hasChangeForCol
      ? notesWithChangeFor(notes, change_for)
      : notes ?? null;

    // Colunas de cupom são opcionais no schema (mesmo critério do fluxo público).
    const hasCouponCols =
      (await columnExists("orders", "coupon_id")) &&
      (await columnExists("orders", "coupon_discount"));

    const columns = [
      "company_id", "client_id", "status", "notes", "subtotal", "delivery_fee",
      "discount", "total", "payment_method_id", "delivery_address",
      "delivery_type", "scheduled_for", "tag",
    ];
    const values = [
      company_id, client_id, initialStatus, orderNotes, subtotal, delivery_fee,
      manualDiscount, total, payment_method_id ?? null, delivery_address ?? null,
      delivery_type ?? null, scheduledFor, tag,
    ];
    if (payment_provider) {
      columns.push("payment_provider", "service_fee", "online_payment_method");
      values.push(payment_provider, service_fee, onlineMethod);
    } else if (onlineMethod) {
      // Pix/cartão recebido fora da plataforma: guarda a forma só para exibição.
      columns.push("online_payment_method");
      values.push(onlineMethod);
    }
    if (alreadyPaid) {
      columns.push("payment_status");
      values.push("paid");
    }
    if (hasCouponCols) {
      columns.push("coupon_id", "coupon_discount");
      values.push(couponId, couponDiscount);
    }
    if (hasChangeForCol) {
      columns.push("change_for");
      values.push(change_for);
    }
    const placeholders = values.map((_, i) => `$${i + 1}`).join(", ");
    const orderRes = await client.query(
      `INSERT INTO orders (${columns.join(", ")})
       VALUES (${placeholders})
       RETURNING *`,
      values,
    );
    const order = orderRes.rows[0];

    if (couponId) {
      await couponsService.recordRedemption(client, {
        couponId,
        orderId: order.id,
        clientId: client_id,
        discount: couponDiscount,
      });
    }

    for (const item of items) {
      const itemRes = await client.query(
        `INSERT INTO order_items (order_id, menu_item_id, item_name, quantity, item_price, subtotal)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [order.id, _toId(item.menu_item_id), item.name, item.quantity, item.unit_price, item.subtotal],
      );
      const orderItemId = itemRes.rows[0]?.id;
      for (const opt of item._options_snapshot) {
        await client.query(
          `INSERT INTO order_item_options
             (order_item_id, menu_item_id, group_id, group_name, option_id, option_name, additional_price, quantity)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            orderItemId,
            _toId(item.menu_item_id),
            opt.group_id ?? null,
            opt.group_name,
            opt.option_id ?? null,
            opt.option_name,
            Number(opt.additional_price ?? 0),
            Math.max(1, Number(opt.quantity ?? 1)),
          ],
        );
      }
    }

    if (payment_provider) {
      await client.query(
        "INSERT INTO order_status_history (order_id, status) VALUES ($1, $2)",
        [order.id, String(initialStatus)],
      );
    }

    await client.query("COMMIT");
    const createdOrder = await find(order.id);
    // Pedido presencial já nasce em "Aguardando" e dispara o webhook (assíncrono,
    // só depois da transação confirmada). O online só vai para "Aguardando" quando
    // a Pagar.me confirmar o pagamento (_markOrderPaid dispara o webhook).
    if (initialStatus === 1) orderWebhookService.notifyAwaitingOrder(order.id);
    return createdOrder;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
};

// ─── Upsert simplificado (id do cardápio + quantidade) ──────────────────────────
// Cria (order nula) ou edita (order = id) um pedido a partir de uma lista enxuta
// de itens { id, quantity }. O preço NUNCA vem do cliente: é resolvido no servidor
// a partir de menu_items.price (com desconto de campanha ativo quando houver),
// restrito à empresa. Na edição, as quantidades são SOMADAS aos itens já existentes.
// Retorna { order_id, tag, products, total }.

// Normaliza e agrega a lista recebida em Map(menu_item_id -> quantity). Rejeita
// entradas sem id ou com quantidade inválida.
const _normalizeCartItems = (items) => {
  if (!Array.isArray(items) || items.length === 0) {
    throw Object.assign(new Error("items é obrigatório e deve ter ao menos um item."), { status: 400 });
  }
  const qtyById = new Map();
  for (const raw of items) {
    const id = Number(raw?.id ?? raw?.menu_item_id);
    const qty = Number(raw?.quantity);
    if (!Number.isInteger(id) || id <= 0) {
      throw Object.assign(new Error("Cada item precisa de um id numérico válido."), { status: 400 });
    }
    if (!Number.isInteger(qty) || qty <= 0) {
      throw Object.assign(new Error(`Quantidade inválida para o item ${id}.`), { status: 400 });
    }
    qtyById.set(id, (qtyById.get(id) || 0) + qty);
  }
  return qtyById;
};

// Busca o preço autoritativo (com campanha) e o nome de cada item, restrito à
// empresa. Lança 400 se algum id não pertencer à empresa / estiver excluído.
const _resolveMenuItems = async (companyId, ids) => {
  const activeCampaignPrices = await campaignsService.getActivePricesMap(companyId);
  const r = await pool.query(
    `SELECT id, name, price FROM menu_items
     WHERE company_id = $1 AND id = ANY($2::int[]) AND deleted_at IS NULL`,
    [companyId, ids],
  );
  const byId = new Map();
  for (const row of r.rows) {
    const base = Number(row.price ?? 0);
    const camp = activeCampaignPrices.get(Number(row.id));
    const price = camp ? Math.min(base, camp.final_price) : base;
    byId.set(Number(row.id), { name: row.name, price });
  }
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length) {
    throw Object.assign(
      new Error(`Itens não encontrados nesta empresa: ${missing.join(", ")}.`),
      { status: 400 },
    );
  }
  return byId;
};

// Monta a resposta enxuta a partir do pedido persistido.
const _cartResponse = (order) => ({
  order_id: order.id,
  tag: order.tag,
  products: (order.items || []).map((it) => ({
    menu_item_id: it.menu_item_id,
    name: it.item_name,
    quantity: Number(it.quantity),
    unit_price: Number(it.unit_price),
    subtotal: Number(it.subtotal),
  })),
  total: Number(order.total),
});

// Orçamento (preview): resolve preços e calcula o total SEM tocar no banco.
// Mesma entrada enxuta do upsert ({ id, quantity }) — mas não cria/edita pedido.
// Retorna { products, subtotal, total, items_count }.
const quoteCart = async ({ company_id, items }) => {
  const companyId = Number(company_id);
  if (!Number.isInteger(companyId) || companyId <= 0) {
    throw Object.assign(new Error("company_id é obrigatório."), { status: 400 });
  }
  const qtyById = _normalizeCartItems(items);
  const ids = [...qtyById.keys()];
  const menuById = await _resolveMenuItems(companyId, ids);

  const products = ids.map((id) => {
    const { name, price } = menuById.get(id);
    const quantity = qtyById.get(id);
    return {
      menu_item_id: id,
      name,
      quantity,
      unit_price: price,
      subtotal: Number((price * quantity).toFixed(2)),
    };
  });
  const subtotal = Number(products.reduce((sum, p) => sum + p.subtotal, 0).toFixed(2));

  return {
    products,
    subtotal,
    // Sem pedido persistido não há taxa de entrega/desconto: total = subtotal.
    total: subtotal,
    items_count: products.reduce((sum, p) => sum + p.quantity, 0),
  };
};

const upsertCart = async ({ order: orderId, company_id, client_id, items }) => {
  const companyId = Number(company_id);
  if (!Number.isInteger(companyId) || companyId <= 0) {
    throw Object.assign(new Error("company_id é obrigatório."), { status: 400 });
  }
  const qtyById = _normalizeCartItems(items);
  const ids = [...qtyById.keys()];
  const menuById = await _resolveMenuItems(companyId, ids);

  // Na edição o client_id do corpo é ignorado: o cliente do pedido não muda.
  const clientId = Number(client_id);
  if (orderId == null) {
    if (!Number.isInteger(clientId) || clientId <= 0) {
      throw Object.assign(new Error("client_id é obrigatório para criar o pedido."), { status: 400 });
    }
    await assertIdsBelongToCompany("clients", [clientId], companyId, CLIENT_NOT_OWNED);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    let order;
    if (orderId == null) {
      // ── CRIAÇÃO ──────────────────────────────────────────────────────────
      const subtotal = ids.reduce((sum, id) => sum + menuById.get(id).price * qtyById.get(id), 0);
      const tag = await generateUniqueOrderTag(client);
      const orderRes = await client.query(
        `INSERT INTO orders
           (company_id, client_id, status, subtotal, delivery_fee, discount, total, tag)
         VALUES ($1, $2, 1, $3, 0, 0, $3, $4)
         RETURNING id`,
        [companyId, clientId, subtotal, tag],
      );
      const newId = orderRes.rows[0].id;
      for (const id of ids) {
        const { name, price } = menuById.get(id);
        await client.query(
          `INSERT INTO order_items (order_id, menu_item_id, item_name, quantity, item_price, subtotal)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [newId, id, name, qtyById.get(id), price, price * qtyById.get(id)],
        );
      }
      order = { id: newId };
    } else {
      // ── EDIÇÃO (soma quantidades) ────────────────────────────────────────
      const existingRes = await client.query(
        "SELECT id, company_id, delivery_fee, discount FROM orders WHERE id = $1 FOR UPDATE",
        [orderId],
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw Object.assign(new Error("Pedido não encontrado."), { status: 404 });
      }
      if (Number(existing.company_id) !== companyId) {
        throw Object.assign(new Error("Pedido não pertence a esta empresa."), { status: 403 });
      }
      for (const id of ids) {
        const { name, price } = menuById.get(id);
        // Soma à linha existente do mesmo item (sem promoção); senão, cria nova.
        // Alvo em UMA linha só (a mais antiga) — evita duplicar caso o pedido já
        // tenha mais de uma linha do mesmo item. O RHS do SET usa o valor ANTIGO
        // de quantity (semântica do UPDATE no PostgreSQL), então o subtotal fica
        // correto.
        const upd = await client.query(
          `UPDATE order_items
             SET quantity = quantity + $2,
                 subtotal = (quantity + $2) * item_price
           WHERE id = (
             SELECT id FROM order_items
             WHERE order_id = $1 AND menu_item_id = $3 AND promotion_id IS NULL
             ORDER BY id LIMIT 1
           )`,
          [orderId, qtyById.get(id), id],
        );
        if (upd.rowCount === 0) {
          await client.query(
            `INSERT INTO order_items (order_id, menu_item_id, item_name, quantity, item_price, subtotal)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [orderId, id, name, qtyById.get(id), price, price * qtyById.get(id)],
          );
        }
      }
      // Recalcula os totais a partir das linhas persistidas.
      const sumRes = await client.query(
        "SELECT COALESCE(SUM(subtotal), 0) AS subtotal FROM order_items WHERE order_id = $1",
        [orderId],
      );
      const subtotal = Number(sumRes.rows[0].subtotal);
      const total = subtotal + Number(existing.delivery_fee || 0) - Number(existing.discount || 0);
      await client.query(
        "UPDATE orders SET subtotal = $2, total = $3, updated_at = NOW() WHERE id = $1",
        [orderId, subtotal, total],
      );
      order = { id: existing.id };
    }

    await client.query("COMMIT");
    const savedOrder = await find(order.id);
    if (orderId == null) {
      // O upsert cria pedidos presenciais diretamente em "Aguardando".
      orderWebhookService.notifyAwaitingOrder(order.id);
    }
    return _cartResponse(savedOrder);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
};

// `options.onlyFrom`: só aplica a mudança se o pedido ainda estiver nesse status
// (usado pelo aceite automático para não sobrescrever uma ação manual da loja).
// `options.appointmentStatus`: 'no_show' marca o agendamento como "não
// compareceu" ao cancelar o pedido de serviço.
const updateStatus = async (id, status, cancelReason, options = {}) => {
  const hasStockReservation = await _hasStockReservationSchema();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const stockReservationSelect = hasStockReservation
      ? `COALESCE(o.stock_reserved, false) AS stock_reserved,
         o.stock_reservation_items,`
      : `false AS stock_reserved,
         NULL::jsonb AS stock_reservation_items,`;

    const currentResult = await client.query(
      `SELECT
         o.status,
         o.payment_status,
         o.payment_provider,
         o.pagarme_charge_id,
         ${stockReservationSelect}
         COALESCE(
           (to_jsonb(o)->>'delivery_fee_pending_agreement')::boolean,
           false
         ) AS delivery_fee_pending_agreement,
         (to_jsonb(o)->>'delivery_fee_agreement_confirmed_at')::timestamptz
           AS delivery_fee_agreement_confirmed_at
       FROM orders o
       WHERE o.id = $1
       FOR UPDATE`,
      [id],
    );
    const current = currentResult.rows[0];
    if (!current) {
      await client.query("ROLLBACK");
      return null;
    }
    if (
      options.onlyFrom != null &&
      Number(current.status) !== Number(options.onlyFrom)
    ) {
      await client.query("ROLLBACK");
      return null;
    }

    const isCancellation = STATUS_CANCELLED.includes(Number(status));
    const shouldReleaseStock =
      hasStockReservation &&
      isCancellation &&
      !STATUS_CANCELLED.includes(Number(current.status)) &&
      current.stock_reserved === true;
    if (
      current.delivery_fee_pending_agreement === true &&
      !current.delivery_fee_agreement_confirmed_at &&
      !isCancellation
    ) {
      throw Object.assign(
        new Error("Confirme que o frete foi combinado antes de mudar a etapa do pedido."),
        { status: 409 },
      );
    }
    const isOnlinePaymentPending =
      Number(current.status) === 10 &&
      ["pagarme", "stripe"].includes(String(current.payment_provider || "")) &&
      !["paid", "refunded"].includes(String(current.payment_status || ""));
    if (isOnlinePaymentPending && !isCancellation) {
      throw Object.assign(
        new Error("Aguarde a confirmação do pagamento antes de mudar a etapa do pedido."),
        { status: 409 },
      );
    }

    if (shouldReleaseStock) {
      await _restoreReservedStock(client, current.stock_reservation_items);
    }

    const releaseStockSet = shouldReleaseStock ? ", stock_reserved = false" : "";

    const result = await client.query(
      `UPDATE orders
       SET status = $2,
           cancel_reason = CASE WHEN $2 = ANY($4::int[]) THEN $3 ELSE cancel_reason END,
           updated_at = NOW()${releaseStockSet}
       WHERE id = $1
       RETURNING *`,
      [id, status, cancelReason ?? null, STATUS_CANCELLED],
    );

    const order = result.rows[0];
    if (!order) {
      await client.query("ROLLBACK");
      return null;
    }

    await client.query(
      `INSERT INTO order_status_history (order_id, status, notes)
       VALUES ($1, $2, $3)`,
      [id, String(status), cancelReason ?? null],
    );

    // Pedido de serviço: o agendamento acompanha a etapa (cancelar libera o horário).
    await bookingService.syncOrderStatus(client, id, status, {
      appointmentStatus: options.appointmentStatus ?? null,
    });

    // Crédito por falta: cancelar devolve o crédito que o pedido usou; a falta
    // em pedido pago online vira crédito (e aí NÃO há estorno integral).
    let creditResult = null;
    if (isCancellation && !STATUS_CANCELLED.includes(Number(current.status))) {
      creditResult = await customerCreditService.onOrderCancelled(client, {
        orderId: id,
        current,
        noShow: options.appointmentStatus === "no_show",
        actor: options.actor || "system",
      });
    }

    await client.query("COMMIT");
    if (creditResult?.creditIssued) {
      customerCreditService.notifyCustomer(creditResult.credit.id, "issued");
      order.customer_credit = { id: Number(creditResult.credit.id), amount_cents: Number(creditResult.credit.amount_cents) };
    }

    // Fire-and-forget: o service decide se o status dispara e nunca lança —
    // falha do n8n não pode impactar a atualização do pedido.
    // Com crédito emitido, a mensagem da falta é a do crédito (valor + links).
    if (!creditResult?.creditIssued) {
      orderWebhookService.notifyStatusChange(order, Number(status), {
        noShow: options.appointmentStatus === "no_show",
      });
    }
    if (Number(status) === 1 && Number(current.status) !== 1) {
      orderWebhookService.notifyAwaitingOrder(order.id);
    }

    // Cancelamentos/recusas feitos pela loja devolvem pagamentos Pagar.me já
    // liquidados. Executa após o COMMIT: a chamada externa e suas atualizações
    // de pagamento não devem manter a transação do pedido aberta.
    const shouldRefund =
      [6, 7].includes(Number(status)) &&
      !creditResult?.creditIssued &&
      current.payment_provider === "pagarme" &&
      current.payment_status === "paid";
    if (shouldRefund) {
      try {
        if (!current.pagarme_charge_id) {
          throw new Error("Cobrança Pagar.me não encontrada para estorno.");
        }
        const refund = await pagarmeService.requestRefundForOrder(
          id,
          current.pagarme_charge_id,
        );
        order.payment_status =
          refund.status === "refunded" ? "refunded" : "refund_pending";
      } catch (err) {
        console.error(
          `Falha ao solicitar estorno Pagar.me (pedido ${id}):`,
          err.message,
        );
        await pool.query(
          "UPDATE orders SET payment_status = 'refund_pending' WHERE id = $1",
          [id],
        );
        order.payment_status = "refund_pending";
      }
    }

    return order;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
};

const confirmDeliveryFeeAgreement = async (id, deliveryFee) => {
  const amount = Number(deliveryFee);
  if (!Number.isFinite(amount) || amount < 0 || amount > 99999.99) {
    throw Object.assign(
      new Error("Informe um valor de frete válido."),
      { status: 400 },
    );
  }
  if (!(await columnExists("orders", "delivery_fee_agreement_confirmed_at"))) {
    throw Object.assign(
      new Error("A confirmação do frete aguarda a aplicação da alteração de banco."),
      { status: 503 },
    );
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const currentResult = await client.query(
      `SELECT
         o.id,
         o.total,
         o.delivery_fee,
         o.payment_status,
         o.pagarme_charge_id,
         COALESCE(
           (to_jsonb(o)->>'delivery_fee_pending_agreement')::boolean,
           false
         ) AS delivery_fee_pending_agreement,
         (to_jsonb(o)->>'delivery_fee_agreement_confirmed_at')::timestamptz
           AS delivery_fee_agreement_confirmed_at
       FROM orders o
       WHERE o.id = $1
       FOR UPDATE`,
      [id],
    );
    const current = currentResult.rows[0];
    if (!current) {
      throw Object.assign(new Error("Pedido não encontrado."), { status: 404 });
    }
    if (current.delivery_fee_pending_agreement !== true) {
      throw Object.assign(
        new Error("Este pedido não possui frete pendente de combinação."),
        { status: 409 },
      );
    }
    if (current.delivery_fee_agreement_confirmed_at) {
      throw Object.assign(
        new Error("O frete deste pedido já foi definido."),
        { status: 409 },
      );
    }
    if (
      ["paid", "refunded", "refund_pending", "chargedback"].includes(
        String(current.payment_status || ""),
      ) ||
      current.pagarme_charge_id
    ) {
      throw Object.assign(
        new Error("Não é possível alterar o frete depois que a cobrança foi iniciada."),
        { status: 409 },
      );
    }

    const total = Number(
      (
        Number(current.total || 0) -
        Number(current.delivery_fee || 0) +
        amount
      ).toFixed(2),
    );
    const result = await client.query(
      `UPDATE orders
       SET delivery_fee = $2,
           total = $3,
           delivery_fee_agreement_confirmed_at = NOW(),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id, Number(amount.toFixed(2)), total],
    );
    await client.query("COMMIT");
    return result.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

// Exclui um pedido e TODOS os seus dependentes numa única transação. As tabelas
// order_items e order_status_history possuem ON DELETE CASCADE, mas as demais
// (mensagens, rastreamento, tentativas de pagamento, rotas de entrega) não
// necessariamente — então limpamos explicitamente, em ordem segura de FK.
// Cada dependente é protegido por tableExists para tolerar ambientes onde a
// tabela ainda não existe. Os nomes de tabela são constantes do próprio código
// (não vêm do usuário), então não há risco de injeção.
const remove = async (id) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // 1) Filhos dos itens do pedido (opções escolhidas em cada item).
    if (await tableExists("order_item_options")) {
      await client.query(
        `DELETE FROM order_item_options
          WHERE order_item_id IN (SELECT id FROM order_items WHERE order_id = $1)`,
        [id],
      );
    }

    // 2) Eventos de rastreamento: ligados às sessões pelo token textual
    // `session_id` (varchar) — NÃO há FK e o casamento é varchar = varchar,
    // por isso comparamos com session_id (e não com o id numérico da sessão).
    if (
      (await tableExists("tracking_events")) &&
      (await tableExists("customer_tracking_sessions"))
    ) {
      await client.query(
        `DELETE FROM tracking_events
          WHERE session_id IN (
            SELECT session_id FROM customer_tracking_sessions WHERE order_id = $1
          )`,
        [id],
      );
    }

    // 3) Dependências diretas por order_id. Só `payment_attempts` (ON DELETE
    // NO ACTION) realmente bloqueia a exclusão do pedido; as demais são CASCADE
    // ou SET NULL, mas removemos explicitamente para não deixar órfãos. Guardado
    // por tableExists + columnExists para tolerar diferenças de schema.
    const dependents = [
      "customer_tracking_sessions",
      "payment_attempts",
      "order_messages",
      "delivery_route_orders",
      "order_status_history",
      "order_items",
    ];
    for (const table of dependents) {
      if (
        (await tableExists(table)) &&
        (await columnExists(table, "order_id"))
      ) {
        await client.query(`DELETE FROM ${table} WHERE order_id = $1`, [id]);
      }
    }

    // 4) Por fim, o próprio pedido.
    const result = await client.query(
      "DELETE FROM orders WHERE id = $1 RETURNING *",
      [id],
    );

    await client.query("COMMIT");
    return result.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

module.exports = {
  findByCompany,
  findTodayByCompany,
  unseenCountByCompany,
  markCompanyOrdersViewed,
  markOrderViewed,
  find,
  summarize,
  create,
  getOnlinePaymentOptions,
  upsertCart,
  quoteCart,
  updateStatus,
  confirmDeliveryFeeAgreement,
  remove,
};
