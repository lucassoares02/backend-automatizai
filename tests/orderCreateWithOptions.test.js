// "Novo pedido" do painel com complementos/adicionais: as opções são validadas
// pela regra do produto, o preço dos adicionais é resolvido no servidor e o
// snapshot é gravado em order_item_options.
const test = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../db");
const orderWebhookService = require("../services/orderWebhookService");
const service = require("../services/ordersService");

const COMPANY = 10;
const CLIENT = 500;
const PAYMENT = 700;
const ITEM = 900;

const GROUPS = [
  {
    id: 1, name: "Tamanho", type: "single", is_required: true, min_selection: 1, max_selection: 1,
    items: [{ id: 11, name: "Grande", additional_price: 4 }],
  },
  {
    id: 2, name: "Adicionais", type: "quantity", is_required: false, min_selection: 0, max_selection: 3,
    items: [{ id: 21, name: "Bacon", additional_price: 2.5 }],
  },
];

let orders;
let orderItems;
let itemOptions;
let originalQuery;
let originalConnect;
let originalNotify;

const fakeQuery = async (sql, params = []) => {
  if (sql.includes("information_schema.columns")) return { rows: [{}], rowCount: 1 };
  if (sql.includes("to_regclass")) return { rows: [{ name: params[0] }], rowCount: 1 };
  const owners = sql.match(/^SELECT id, company_id FROM (\w+) WHERE id = ANY/);
  if (owners) {
    return { rows: params[0].filter((id) => id != null).map((id) => ({ id, company_id: COMPANY })) };
  }
  if (sql.includes("INSERT INTO orders")) {
    const cols = sql.match(/INSERT INTO orders \(([^)]+)\)/)[1].split(",").map((c) => c.trim());
    const row = Object.fromEntries(cols.map((c, i) => [c, params[i]]));
    orders.push(row);
    return { rows: [{ id: 1, ...row }] };
  }
  if (sql.includes("INSERT INTO order_items")) {
    orderItems.push(params);
    return { rows: [{ id: 100 + orderItems.length }] };
  }
  if (sql.includes("INSERT INTO order_item_options")) {
    itemOptions.push(params);
    return { rows: [] };
  }
  if (sql.includes("FROM orders o")) return { rows: [{ id: 1 }] };
  return { rows: [], rowCount: 0 };
};

const body = (items) => ({ company_id: COMPANY, client_id: CLIENT, payment_method_id: PAYMENT, items });

test.before(() => {
  originalQuery = pool.query;
  originalConnect = pool.connect;
  originalNotify = orderWebhookService.notifyAwaitingOrder;
  pool.query = fakeQuery;
  pool.connect = async () => ({ query: fakeQuery, release() {} });
  orderWebhookService.notifyAwaitingOrder = () => {};
});

test.after(() => {
  pool.query = originalQuery;
  pool.connect = originalConnect;
  orderWebhookService.notifyAwaitingOrder = originalNotify;
});

test.beforeEach(() => {
  orders = [];
  orderItems = [];
  itemOptions = [];
});

// validateSelections usa findByProduct do próprio módulo; simulamos via pool.
const optionRows = () =>
  GROUPS.flatMap((g) =>
    g.items.map((it) => ({
      group_id: g.id, company_id: COMPANY, product_id: ITEM, group_name: g.name, type: g.type,
      min_selection: g.min_selection, max_selection: g.max_selection, is_required: g.is_required,
      sort_order: 0, item_id: it.id, item_name: it.name, additional_price: it.additional_price,
      item_sort_order: 0, is_active: true, item_image_url: null,
    })),
  );

const withOptionRows = (fn) => async () => {
  const prev = pool.query;
  pool.query = async (sql, params) => {
    if (sql.includes("FROM product_option_groups g")) return { rows: optionRows() };
    return fakeQuery(sql, params);
  };
  try {
    await fn();
  } finally {
    pool.query = prev;
  }
};

test("soma adicionais no servidor e grava o snapshot das opções", withOptionRows(async () => {
  await service.create(body([{
    menu_item_id: ITEM, name: "Lanche", quantity: 2, base_unit_price: 20, unit_price: 999, subtotal: 999,
    options: [
      { group_id: 1, options: [{ option_id: 11, quantity: 1 }] },
      { group_id: 2, options: [{ option_id: 21, quantity: 2 }] },
    ],
  }]));
  // base 20 + 4 + 2×2,5 = 29 por unidade × 2
  assert.equal(orderItems[0][4], 29);
  assert.equal(orderItems[0][5], 58);
  assert.equal(orders[0].subtotal, 58);
  assert.equal(itemOptions.length, 2);
  assert.deepEqual(itemOptions.map((o) => [o[0], o[4], o[5], o[6], o[7]]), [
    [101, 11, "Grande", 4, 1],
    [101, 21, "Bacon", 2.5, 2],
  ]);
}));

test("rejeita com 400 quando falta grupo obrigatório", withOptionRows(async () => {
  await assert.rejects(
    service.create(body([{ menu_item_id: ITEM, name: "Lanche", quantity: 1, unit_price: 20, subtotal: 20, options: [] }])),
    (err) => err.status === 400 && /Tamanho/.test(err.message),
  );
  assert.equal(orders.length, 0);
}));

test("item sem o campo options mantém o comportamento antigo", async () => {
  await service.create(body([{ menu_item_id: ITEM, name: "X", quantity: 2, unit_price: 10, subtotal: 20 }]));
  assert.equal(orderItems[0][4], 10);
  assert.equal(orderItems[0][5], 20);
  assert.equal(itemOptions.length, 0);
});
