// "Novo pedido" do painel com troco, sem a coluna orders.change_for (DB #45
// pendente): o troco vai nas observações. Arquivo separado porque o cache de
// columnExists guarda "existe" para sempre dentro do processo.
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
  hasChangeForCol = false;
  inserts = [];
});

test("sem a coluna (DB #45 pendente) o troco vai nas observações", async () => {
  await service.create(body({ change_for: 1050, notes: "Portão azul" }));
  assert.equal("change_for" in inserts[0], false);
  assert.equal(inserts[0].notes, "Portão azul — Troco para R$ 1.050,00");
  await service.create(body({ change_for: 50 }));
  assert.equal(inserts[1].notes, "Troco para R$ 50,00");
});
