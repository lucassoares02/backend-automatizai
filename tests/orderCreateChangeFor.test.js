// "Novo pedido" do painel com troco: change_for só vale para dinheiro
// (payment_methods.type = 4) na entrega, precisa ser maior que o total
// recalculado no servidor e, sem a coluna (DB #45), vai nas observações.
const test = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../db");
const orderWebhookService = require("../services/orderWebhookService");
const pagarmeService = require("../services/pagarmeService");
const service = require("../services/ordersService");

const COMPANY = 10;
const CASH = 700;
const PIX_ON_DELIVERY = 701;
const ITEM = 900;

let hasChangeForCol;
let inserts;
let originalQuery;
let originalConnect;
let originalNotify;
let originalRefresh;

const fakeQuery = async (sql, params = []) => {
  if (sql.includes("information_schema.columns")) {
    if (params.includes("change_for")) return { rows: hasChangeForCol ? [{}] : [], rowCount: hasChangeForCol ? 1 : 0 };
    return { rows: [{}], rowCount: 1 };
  }
  if (sql.includes("to_regclass")) return { rows: [{ name: params[0] }], rowCount: 1 };
  if (sql.includes("FROM companies WHERE id = $1") && sql.includes("pagarme_charges_enabled")) {
    return { rows: [{ pagarme_recipient_id: "rp_1", pagarme_charges_enabled: true }] };
  }
  if (sql.includes("pagarme_pix_enabled AS pix")) return { rows: [{ pix: true, card: true }] };
  if (sql.includes("SELECT type FROM payment_methods")) {
    return { rows: [{ type: params[0] === CASH ? 4 : 3 }] };
  }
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
  if (sql.includes("FROM orders o")) return { rows: [{ id: 1 }] };
  return { rows: [], rowCount: 0 };
};

// Total = 2 × 10 + 5 de entrega = 25.
const body = (extra = {}) => ({
  company_id: COMPANY,
  client_id: 500,
  payment_method_id: CASH,
  items: [{ menu_item_id: ITEM, name: "X", quantity: 2, unit_price: 10, subtotal: 20 }],
  delivery_fee: 5,
  ...extra,
});

test.before(() => {
  originalQuery = pool.query;
  originalConnect = pool.connect;
  originalNotify = orderWebhookService.notifyAwaitingOrder;
  originalRefresh = pagarmeService.refreshRecipientStatus;
  pool.query = fakeQuery;
  pool.connect = async () => ({ query: fakeQuery, release() {} });
  orderWebhookService.notifyAwaitingOrder = () => {};
  pagarmeService.refreshRecipientStatus = async () => ({ charges_enabled: false });
});

test.after(() => {
  pool.query = originalQuery;
  pool.connect = originalConnect;
  orderWebhookService.notifyAwaitingOrder = originalNotify;
  pagarmeService.refreshRecipientStatus = originalRefresh;
});

test.beforeEach(() => {
  hasChangeForCol = true;
  inserts = [];
});

test("dinheiro com troco grava change_for", async () => {
  await service.create(body({ change_for: "50,00", notes: "Sem cebola" }));
  assert.equal(inserts[0].change_for, 50);
  assert.equal(inserts[0].notes, "Sem cebola");
});

test("sem troco não envia a coluna", async () => {
  await service.create(body());
  assert.equal("change_for" in inserts[0], false);
  await service.create(body({ change_for: 0 }));
  assert.equal("change_for" in inserts[1], false);
});

test("troco menor ou igual ao total recalculado é recusado", async () => {
  await assert.rejects(
    service.create(body({ change_for: 25 })),
    (e) => e.status === 400 && e.code === "CHANGE_FOR_TOO_LOW" && /R\$ 25,00/.test(e.message),
  );
  assert.equal(inserts.length, 0);
});

test("troco inválido é recusado", async () => {
  await assert.rejects(service.create(body({ change_for: "abc" })), (e) => e.status === 400);
});

test("forma que não é dinheiro ignora o troco", async () => {
  await service.create(body({ payment_method_id: PIX_ON_DELIVERY, change_for: 10 }));
  assert.equal("change_for" in inserts[0], false);
});

test("online ou já pago ignora o troco", async () => {
  await service.create(body({ online_payment_method: "pix", change_for: 10 }));
  assert.equal("change_for" in inserts[0], false);
  await service.create(body({ already_paid: true, change_for: 10 }));
  assert.equal("change_for" in inserts[1], false);
});
