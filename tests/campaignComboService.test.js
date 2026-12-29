// Campanha com combo: o servidor precifica o combo pelos preços do cardápio e
// grava o combo exclusivo em promotions (banco simulado).
const test = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../db");
const service = require("../services/campaignsService");

const COMPANY = 3;
let columns;
let queries;

const respond = async (sql, params = []) => {
  queries.push({ sql, params });
  if (/information_schema\.columns/.test(sql)) {
    const ok = columns.has(`${params[0]}.${params[1]}`);
    return { rows: ok ? [{ "?column?": 1 }] : [], rowCount: ok ? 1 : 0 };
  }
  if (/SELECT id, price FROM menu_items/.test(sql)) {
    const prices = { 10: 30, 11: 15 }; // 99 é de outra empresa
    return { rows: params[1].filter((id) => prices[id]).map((id) => ({ id, price: prices[id] })) };
  }
  if (/INSERT INTO campaigns/.test(sql)) return { rows: [{ id: 77, company_id: COMPANY }] };
  if (/INSERT INTO promotions/.test(sql)) return { rows: [{ id: 501 }] };
  if (/FROM campaigns ca\s+WHERE ca.id = \$1 AND ca.company_id = \$2/.test(sql)) {
    return { rows: [{ id: 77, company_id: COMPANY, status: "scheduled", products: [], clients: [], combo: null }] };
  }
  return { rows: [], rowCount: 0 };
};

const client = { query: respond, release: () => {} };
pool.query = respond;
pool.connect = async () => client;

const base = {
  company_id: COMPANY,
  title: "Combo da semana",
  description: "Leve os dois",
  audience_type: "all",
  schedule_type: "scheduled",
  scheduled_date: "2099-01-05",
  period: "evening",
};

test("sem campaigns.promotion_id, campanha com combo responde 503", async () => {
  columns = new Set();
  queries = [];
  await assert.rejects(
    service.create({ ...base, combo: { items: [{ menu_item_id: 10 }, { menu_item_id: 11 }], final_price: 39.9 } }),
    (err) => err.status === 503 && err.code === "SCHEMA_OUTDATED",
  );
  assert.ok(!queries.some((q) => /INSERT INTO promotions/.test(q.sql)));
});

test("cria o combo com preço do servidor e liga à campanha", async (t) => {
  // O cache negativo de colunas vale 30 s; avança o relógio.
  const realNow = Date.now;
  Date.now = () => realNow() + 60_000;
  t.after(() => {
    Date.now = realNow;
  });
  columns = new Set(["campaigns.promotion_id"]);
  queries = [];
  await service.create({
    ...base,
    // unit_price enviado pelo cliente é ignorado.
    combo: { items: [{ menu_item_id: 10, unit_price: 1 }, { menu_item_id: 11 }], final_price: 39.9 },
  });
  const promo = queries.find((q) => /INSERT INTO promotions/.test(q.sql));
  assert.ok(promo);
  assert.deepEqual(promo.params.slice(0, 2), [COMPANY, "Combo da semana"]);
  assert.deepEqual(promo.params.slice(4), [45, 11.33, 39.9]); // original, %, final
  const items = queries.filter((q) => /INSERT INTO promotion_items/.test(q.sql)).map((q) => q.params);
  assert.deepEqual(items, [[501, 10, 1], [501, 11, 1]]);
  const link = queries.find((q) => /UPDATE campaigns SET promotion_id/.test(q.sql));
  assert.deepEqual(link.params, [77, 501]);
});

test("rejeita combo com produto de outra empresa ou mais caro que os itens", async () => {
  columns = new Set(["campaigns.promotion_id"]);
  queries = [];
  await assert.rejects(
    service.create({ ...base, combo: { items: [{ menu_item_id: 10 }, { menu_item_id: 99 }], final_price: 20 } }),
    (err) => err.status === 400,
  );
  await assert.rejects(
    service.create({ ...base, combo: { items: [{ menu_item_id: 10 }, { menu_item_id: 11 }], final_price: 50 } }),
    (err) => err.status === 400 && /menor/.test(err.message),
  );
  assert.ok(!queries.some((q) => /INSERT INTO promotions/.test(q.sql)));
});

test("combo de campanha só aparece/vale dentro da validade do desconto", async () => {
  columns = new Set(["campaigns.promotion_id"]);
  const gate = await service.comboGateSql("p");
  assert.match(gate, /gca\.promotion_id = p\.id/);
  assert.match(gate, /status IN \('running', 'sent'\)/);
  assert.match(gate, /discount_valid_until >= NOW\(\)/);
});
