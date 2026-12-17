// "Novo pedido" do painel com pagamento online (Pagar.me): o pedido nasce em
// "Pagamento Pendente" (10), grava provedor/sub-método/taxa de serviço e não
// dispara o webhook de "Aguardando" — o cliente paga pelo link /pedido/:uuid.
const test = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../db");
const pagarmeService = require("../services/pagarmeService");
const orderWebhookService = require("../services/orderWebhookService");
const service = require("../services/ordersService");

const COMPANY = 10;
const CLIENT = 500;
const PAYMENT = 700;
const ITEM = 900;

let company;
let accepted;
let inserts;
let history;
let webhookCalls;
let originalQuery;
let originalConnect;
let originalRefresh;
let originalNotify;

const fakeQuery = async (sql, params = []) => {
  if (sql.includes("information_schema.columns")) return { rows: [{}], rowCount: 1 };
  if (sql.includes("to_regclass")) return { rows: [{ name: params[0] }], rowCount: 1 };
  if (sql.includes("FROM companies WHERE id = $1") && sql.includes("pagarme_charges_enabled")) {
    return { rows: company ? [company] : [] };
  }
  if (sql.includes("pagarme_pix_enabled AS pix")) return { rows: [accepted] };
  const owners = sql.match(/^SELECT id, company_id FROM (\w+) WHERE id = ANY/);
  if (owners) {
    return { rows: params[0].filter((id) => id != null).map((id) => ({ id, company_id: COMPANY })) };
  }
  if (sql.includes("INSERT INTO orders")) {
    const cols = sql.match(/INSERT INTO orders \(([^)]+)\)/)[1].split(",").map((c) => c.trim());
    const row = Object.fromEntries(cols.map((c, i) => [c, params[i]]));
    inserts.push(row);
    return { rows: [{ id: 1, ...row }] };
  }
  if (sql.includes("INSERT INTO order_status_history")) {
    history.push(params);
    return { rows: [] };
  }
  if (sql.includes("FROM orders o")) return { rows: [{ id: 1 }] };
  return { rows: [], rowCount: 0 };
};

const body = (extra = {}) => ({
  company_id: COMPANY,
  client_id: CLIENT,
  payment_method_id: PAYMENT,
  items: [{ menu_item_id: ITEM, name: "X", quantity: 2, unit_price: 10, subtotal: 20 }],
  delivery_fee: 5,
  ...extra,
});

test.before(() => {
  originalQuery = pool.query;
  originalConnect = pool.connect;
  originalRefresh = pagarmeService.refreshRecipientStatus;
  originalNotify = orderWebhookService.notifyAwaitingOrder;
  pool.query = fakeQuery;
  pool.connect = async () => ({ query: fakeQuery, release() {} });
  pagarmeService.refreshRecipientStatus = async () => ({ charges_enabled: false });
  orderWebhookService.notifyAwaitingOrder = (id) => webhookCalls.push(id);
});

test.after(() => {
  pool.query = originalQuery;
  pool.connect = originalConnect;
  pagarmeService.refreshRecipientStatus = originalRefresh;
  orderWebhookService.notifyAwaitingOrder = originalNotify;
});

test.beforeEach(() => {
  company = { pagarme_recipient_id: "rp_1", pagarme_charges_enabled: true };
  accepted = { pix: true, card: true };
  inserts = [];
  history = [];
  webhookCalls = [];
});

test("opções online refletem recebedor habilitado e formas aceitas", async () => {
  assert.deepEqual(await service.getOnlinePaymentOptions(COMPANY), { enabled: true, pix: true, card: true, service_fee: 1.49, link_fee_percent: 2 });
  accepted = { pix: true, card: false };
  assert.deepEqual(await service.getOnlinePaymentOptions(COMPANY), { enabled: true, pix: true, card: false, service_fee: 1.49, link_fee_percent: 2 });
  company = { pagarme_recipient_id: null, pagarme_charges_enabled: false };
  assert.deepEqual(await service.getOnlinePaymentOptions(COMPANY), { enabled: false, pix: false, card: false, service_fee: 0, link_fee_percent: 0 });
});

test("pedido online nasce pendente, sem forma presencial e com taxa de serviço", async () => {
  await service.create(body({ online_payment_method: "pix" }));
  const row = inserts[0];
  assert.equal(row.status, 10);
  assert.equal(row.payment_provider, "pagarme");
  assert.equal(row.online_payment_method, "pix");
  assert.equal(row.payment_method_id, null);
  assert.equal(row.service_fee, 1.49);
  assert.equal(row.total, 26.49);
  assert.deepEqual(history, [[1, "10"]]);
  assert.deepEqual(webhookCalls, []);
});

test("pedido presencial mantém o comportamento anterior", async () => {
  await service.create(body());
  const row = inserts[0];
  assert.equal(row.status, 1);
  assert.equal(row.payment_method_id, PAYMENT);
  assert.equal(row.payment_provider, undefined);
  assert.equal(row.total, 25);
  assert.deepEqual(webhookCalls, [1]);
});

test("forma online não aceita pela loja é recusada", async () => {
  accepted = { pix: true, card: false };
  await assert.rejects(service.create(body({ online_payment_method: "card" })), (e) => e.status === 409);
  assert.equal(inserts.length, 0);
});

test("online sem recebedor habilitado é recusado", async () => {
  company = { pagarme_recipient_id: null, pagarme_charges_enabled: false };
  await assert.rejects(service.create(body({ online_payment_method: "pix" })), (e) => e.status === 409);
});

test("sub-método inválido é recusado", async () => {
  await assert.rejects(service.create(body({ online_payment_method: "boleto" })), (e) => e.status === 400);
});

test("online já pago só registra: sem link, sem taxa e já em Aguardando", async () => {
  company = { pagarme_recipient_id: null, pagarme_charges_enabled: false };
  await service.create(body({ online_payment_method: "card", already_paid: true }));
  const row = inserts[0];
  assert.equal(row.status, 1);
  assert.equal(row.payment_provider, undefined);
  assert.equal(row.service_fee, undefined);
  assert.equal(row.online_payment_method, "card");
  assert.equal(row.payment_method_id, null);
  assert.equal(row.payment_status, "paid");
  assert.equal(row.total, 25);
  assert.deepEqual(webhookCalls, [1]);
});

test("pagamento na entrega já pago fica marcado como pago", async () => {
  await service.create(body({ already_paid: "true" }));
  const row = inserts[0];
  assert.equal(row.status, 1);
  assert.equal(row.payment_method_id, PAYMENT);
  assert.equal(row.payment_status, "paid");
});

test("pagamento na entrega sem marcar como pago mantém o status padrão", async () => {
  await service.create(body({ already_paid: false }));
  assert.equal(inserts[0].payment_status, undefined);
});
