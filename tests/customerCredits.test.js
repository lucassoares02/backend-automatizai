// Crédito por falta (não comparecimento) — casos da especificação (seção 2.6).
const test = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../db");
const pagarmeService = require("../services/pagarmeService");
const credits = require("../services/customerCreditService");

const originalQuery = pool.query;
const originalConnect = pool.connect;
const originalRefund = pagarmeService.refundCharge;
const originalFetch = global.fetch;

// ─── Banco em memória (só o que o service usa) ───────────────────────────────

let db;
let refundCalls;
let refundError;

const reset = () => {
  db = {
    credits: new Map(),
    movements: [],
    companies: new Map([[1, { id: 1, no_show_retention_percent: 30, no_show_credit_days: 30 }]]),
    orders: new Map(),
    nextId: 1,
  };
  refundCalls = [];
  refundError = null;
};

const addCredit = (fields) => {
  const id = db.nextId++;
  const row = {
    id,
    public_token: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
    company_id: 1,
    client_id: 5,
    origin_order_id: 100,
    origin_appointment_id: 50,
    amount_cents: 10000,
    balance_cents: 10000,
    retention_percent: 30,
    expires_at: new Date(Date.now() + 10 * 86400000),
    status: "active",
    refund_cents: null,
    retention_cents: null,
    refund_attempts: 0,
    ...fields,
  };
  db.credits.set(id, row);
  return row;
};

const respond = async (sql, params = []) => {
  const q = String(sql);
  if (q.includes("to_regclass")) return { rows: [{ name: params[0] }], rowCount: 1 };
  if (q.includes("information_schema.columns")) return { rows: [{ "?column?": 1 }], rowCount: 1 };
  if (/^\s*(BEGIN|COMMIT|ROLLBACK)/.test(q)) return { rows: [], rowCount: 0 };

  if (q.includes("INSERT INTO customer_credit_movements")) {
    db.movements.push({ credit_id: params[0], type: params[1], amount_cents: params[2], order_id: params[3], created_by: params[4] });
    return { rows: [], rowCount: 1 };
  }
  if (q.includes("FROM companies WHERE id = $1") && q.includes("no_show_retention_percent")) {
    const c = db.companies.get(Number(params[0]));
    return { rows: c ? [c] : [], rowCount: c ? 1 : 0 };
  }
  if (q.includes("UPDATE companies SET no_show_retention_percent")) {
    const c = db.companies.get(Number(params[0]));
    if (c) c.no_show_retention_percent = params[1];
    return { rows: c ? [{ id: c.id }] : [], rowCount: c ? 1 : 0 };
  }
  // Troca atômica para refund_pending.
  if (q.includes("SET status = 'refund_pending'")) {
    const [id, refund, retention, pct, by, from, balance] = params;
    const c = db.credits.get(Number(id));
    if (!c || !from.includes(c.status) || Number(c.balance_cents) !== Number(balance)) return { rows: [], rowCount: 0 };
    Object.assign(c, {
      status: "refund_pending",
      refund_cents: refund,
      retention_cents: retention,
      retention_percent: pct,
      refund_requested_by: by,
      refund_attempts: c.refund_attempts + 1,
    });
    return { rows: [{ ...c }], rowCount: 1 };
  }
  if (q.includes("SET status = 'refunded'")) {
    const c = db.credits.get(Number(params[0]));
    if (c && c.status === "refund_pending") Object.assign(c, { status: "refunded", balance_cents: 0 });
    return { rows: [], rowCount: 1 };
  }
  if (q.includes("SET status = 'refund_failed'") && q.includes("WHERE id = $1")) {
    const c = db.credits.get(Number(params[0]));
    if (c && c.status === "refund_pending") Object.assign(c, { status: "refund_failed", refund_error: params[1] });
    return { rows: [], rowCount: 1 };
  }
  if (q.includes("FROM orders WHERE id = $1") && q.includes("pagarme_charge_id")) {
    return { rows: [{ id: params[0], payment_provider: "pagarme", pagarme_charge_id: "ch_origin" }], rowCount: 1 };
  }
  // Emissão do crédito na falta.
  if (q.includes("FROM orders o JOIN companies c")) {
    const o = db.orders.get(Number(params[0]));
    return { rows: o ? [{ ...o, credit_days: 30, appointment_id: 50 }] : [], rowCount: o ? 1 : 0 };
  }
  if (q.includes("INSERT INTO customer_credits")) {
    if (q.includes("make_interval(days")) {
      const [company, client, origin, appt, amount, retention] = params;
      const row = addCredit({ company_id: company, client_id: client, origin_order_id: origin, origin_appointment_id: appt, amount_cents: amount, balance_cents: amount, retention_percent: retention });
      return { rows: [{ ...row }], rowCount: 1 };
    }
    const [company, client, origin, appt, amount, retention, expires] = params;
    const row = addCredit({ company_id: company, client_id: client, origin_order_id: origin, origin_appointment_id: appt, amount_cents: amount, balance_cents: amount, retention_percent: retention, expires_at: expires });
    return { rows: [{ id: row.id }], rowCount: 1 };
  }
  // Créditos usados por um pedido (para devolver).
  if (q.includes("GROUP BY m.credit_id")) {
    const by = new Map();
    for (const m of db.movements.filter((x) => Number(x.order_id) === Number(params[0]))) {
      if (!["used", "reversal"].includes(m.type)) continue;
      by.set(m.credit_id, (by.get(m.credit_id) || 0) + (m.type === "used" ? m.amount_cents : -m.amount_cents));
    }
    return { rows: [...by].filter(([, n]) => n > 0).map(([credit_id, pending]) => ({ credit_id, pending })), rowCount: 1 };
  }
  if (q.includes("SELECT * FROM customer_credits WHERE id = $1")) {
    const c = db.credits.get(Number(params[0]));
    return { rows: c ? [{ ...c }] : [], rowCount: c ? 1 : 0 };
  }
  if (q.includes("SET balance_cents = balance_cents + $2")) {
    const c = db.credits.get(Number(params[0]));
    c.balance_cents += params[1];
    c.status = "active";
    return { rows: [], rowCount: 1 };
  }
  if (q.includes("SET balance_cents = balance_cents - $2")) {
    const c = db.credits.get(Number(params[0]));
    if (!c || c.status !== "active" || c.balance_cents < params[1]) return { rows: [], rowCount: 0 };
    c.balance_cents -= params[1];
    if (c.balance_cents <= 0) c.status = "used";
    return { rows: [], rowCount: 1 };
  }
  if (q.includes("FROM customer_credits cc")) {
    const c = String(params[0]).includes("-")
      ? [...db.credits.values()].find((x) => x.public_token === params[0])
      : db.credits.get(Number(params[0]));
    return { rows: c ? [{ ...c, client_name: "Ana Souza", client_phone: "11999999999", company_name: "Studio" }] : [], rowCount: c ? 1 : 0 };
  }
  return { rows: [], rowCount: 0 };
};

const fakeClient = { query: respond, release() {} };

test.beforeEach(() => {
  reset();
  pool.query = respond;
  pool.connect = async () => fakeClient;
  global.fetch = async () => ({ ok: true, text: async () => "" });
  pagarmeService.refundCharge = async (...args) => {
    refundCalls.push(args);
    if (refundError) throw refundError;
    return { status: "refunded" };
  };
});

test.after(() => {
  pool.query = originalQuery;
  pool.connect = originalConnect;
  pagarmeService.refundCharge = originalRefund;
  global.fetch = originalFetch;
});

// ─── Cálculos ────────────────────────────────────────────────────────────────

test("cálculo do reembolso arredonda a retenção para baixo (a favor do cliente)", () => {
  assert.deepEqual(credits.computeRefund(10000, 30), { retention_cents: 3000, refund_cents: 7000 }); // caso 7
  assert.deepEqual(credits.computeRefund(4000, 30), { retention_cents: 1200, refund_cents: 2800 }); // caso 6
  assert.deepEqual(credits.computeRefund(10000, 0), { retention_cents: 0, refund_cents: 10000 }); // retenção 0%
  assert.deepEqual(credits.computeRefund(333, 30), { retention_cents: 99, refund_cents: 234 });
  // Nunca retém acima de 50%.
  assert.deepEqual(credits.computeRefund(10000, 80), { retention_cents: 5000, refund_cents: 5000 });
});

test("uso do crédito: igual, mais caro e mais barato que o saldo (casos 3, 4 e 5)", () => {
  const saldo = [{ id: 1, balance_cents: 10000 }];
  assert.deepEqual(credits.planUsage(saldo, 10000), { plan: [{ credit_id: 1, amount_cents: 10000, balance_after: 0 }], used_cents: 10000 });
  const caro = credits.planUsage(saldo, 13000);
  assert.equal(caro.used_cents, 10000); // paga R$ 30 (+ taxa, no online)
  const barato = credits.planUsage(saldo, 6000);
  assert.deepEqual(barato.plan, [{ credit_id: 1, amount_cents: 6000, balance_after: 4000 }]);
  // Vários créditos: consome do que vence primeiro.
  const varios = credits.planUsage([{ id: 1, balance_cents: 3000 }, { id: 2, balance_cents: 5000 }], 4000);
  assert.deepEqual(varios.plan.map((p) => [p.credit_id, p.amount_cents]), [[1, 3000], [2, 1000]]);
});

test("texto da política reflete a retenção da loja", () => {
  assert.match(credits.policyText(30), /desconto de 30%/);
  assert.match(credits.policyText(0), /valor integral/);
  assert.match(credits.policyText(30), /taxa de serviço não é devolvida/);
});

// ─── Configuração ────────────────────────────────────────────────────────────

test("configurar retenção acima de 50% é rejeitado (caso 9)", async () => {
  await assert.rejects(credits.updateCompanyPolicy(1, { retention_percent: 60 }), (e) => e.status === 400);
  await assert.rejects(credits.updateCompanyPolicy(1, { retention_percent: -1 }), (e) => e.status === 400);
  const ok = await credits.updateCompanyPolicy(1, { retention_percent: 50 });
  assert.equal(ok.retention_percent, 50);
});

// ─── Falta ───────────────────────────────────────────────────────────────────

test("falta em pedido pago online vira crédito sem a taxa, com a retenção aceita no pedido (casos 1 e 8)", async () => {
  // A loja mudou para 50% depois; o pedido guardou 30%.
  db.companies.get(1).no_show_retention_percent = 50;
  db.orders.set(100, {
    id: 100, company_id: 1, client_id: 5, total: "101.49", service_fee: "1.49",
    no_show_retention_percent: 30, no_show_policy_accepted_at: new Date(),
  });
  const r = await credits.onOrderCancelled(fakeClient, {
    orderId: 100,
    current: { payment_provider: "pagarme", payment_status: "paid" },
    noShow: true,
    actor: "user:9",
  });
  assert.equal(r.creditIssued, true);
  assert.equal(Number(r.credit.amount_cents), 10000);
  assert.equal(Number(r.credit.retention_percent), 30);
  assert.deepEqual(db.movements.map((m) => m.type), ["issued"]);
});

test("pedido sem aceite registrado da política não retém nada", async () => {
  db.orders.set(100, { id: 100, company_id: 1, client_id: 5, total: "101.49", service_fee: "1.49", no_show_retention_percent: null, no_show_policy_accepted_at: null });
  const r = await credits.onOrderCancelled(fakeClient, {
    orderId: 100, current: { payment_provider: "pagarme", payment_status: "paid" }, noShow: true,
  });
  assert.equal(Number(r.credit.retention_percent), 0);
});

test("falta em pagamento presencial ou não pago só registra (sem crédito)", async () => {
  db.orders.set(100, { id: 100, company_id: 1, client_id: 5, total: "100", service_fee: "0" });
  const presencial = await credits.onOrderCancelled(fakeClient, { orderId: 100, current: { payment_provider: null, payment_status: "pending" }, noShow: true });
  const pendente = await credits.onOrderCancelled(fakeClient, { orderId: 100, current: { payment_provider: "pagarme", payment_status: "pending" }, noShow: true });
  assert.equal(presencial.creditIssued, false);
  assert.equal(pendente.creditIssued, false);
  assert.equal(db.credits.size, 0);
});

test("pedido pago com crédito e cancelado devolve o saldo ao crédito", async () => {
  const c = addCredit({ balance_cents: 4000, status: "active" });
  db.movements.push({ credit_id: c.id, type: "used", amount_cents: 6000, order_id: 200 });
  const r = await credits.onOrderCancelled(fakeClient, { orderId: 200, current: { payment_provider: null, payment_status: "pending" } });
  assert.equal(r.restored[0].amount_cents, 6000);
  assert.equal(db.credits.get(c.id).balance_cents, 10000);
  // Idempotente: rodar de novo não devolve duas vezes.
  await credits.restoreUsedForOrder(fakeClient, 200);
  assert.equal(db.credits.get(c.id).balance_cents, 10000);
});

test("marcar falta antes do horário é rejeitado (caso 2)", async () => {
  const appointmentsService = require("../services/appointmentsService");
  pool.query = async (sql, params) => {
    if (String(sql).includes("FROM appointments WHERE order_id")) {
      return { rows: [{ status: "confirmed", starts_at: new Date(Date.now() + 3600000) }], rowCount: 1 };
    }
    return respond(sql, params);
  };
  await assert.rejects(appointmentsService.markNoShow(100), (e) => e.status === 409 && e.code === "NO_SHOW_TOO_EARLY");
});

// ─── Reembolso ───────────────────────────────────────────────────────────────

test("cliente pede o dinheiro no dia 5: estorno de R$ 70 e crédito encerrado (caso 7)", async () => {
  const c = addCredit({});
  const r = await credits.requestPublicRefund(c.public_token);
  assert.equal(refundCalls.length, 1);
  assert.deepEqual(refundCalls[0], ["ch_origin", 7000, `credit-refund-${c.id}`]);
  assert.equal(db.credits.get(c.id).status, "refunded");
  assert.deepEqual(db.movements.map((m) => [m.type, m.amount_cents]), [["retention", 3000], ["refund", 7000]]);
  assert.ok(r);
});

test("duas execuções simultâneas geram um único estorno (caso 10)", async () => {
  const c = addCredit({ expires_at: new Date(Date.now() - 1000) });
  const results = await Promise.allSettled([
    credits.refundCredit(c.id, { requestedBy: "system" }),
    credits.refundCredit(c.id, { requestedBy: "system" }),
  ]);
  assert.equal(refundCalls.length, 1);
  assert.equal(results.filter((r) => r.status === "rejected").length, 1);
});

test("falha na Pagar.me deixa refund_failed para nova tentativa (caso 11)", async () => {
  const c = addCredit({});
  refundError = new Error("gateway fora");
  const r = await credits.refundCredit(c.id, { requestedBy: "system" });
  assert.equal(r.refunded, false);
  assert.equal(db.credits.get(c.id).status, "refund_failed");
  // Sem permitir retry, não refaz.
  await assert.rejects(credits.refundCredit(c.id, { requestedBy: "system" }), (e) => e.code === "CREDIT_NOT_REFUNDABLE");
  refundError = null;
  const retry = await credits.refundCredit(c.id, { requestedBy: "system", allowFailedRetry: true });
  assert.equal(retry.refunded, true);
  assert.equal(db.credits.get(c.id).status, "refunded");
});

test("loja pode ser mais generosa, nunca reter acima do combinado", async () => {
  const c = addCredit({});
  await assert.rejects(credits.refundCredit(c.id, { requestedBy: "store", retentionPercent: 40 }), (e) => e.code === "RETENTION_ABOVE_POLICY");
  await credits.refundCredit(c.id, { requestedBy: "store", retentionPercent: 0 });
  assert.equal(refundCalls[0][1], 10000);
});

test("retenção 0% devolve tudo", async () => {
  const c = addCredit({ retention_percent: 0 });
  await credits.refundCredit(c.id, { requestedBy: "system" });
  assert.equal(refundCalls[0][1], 10000);
});
