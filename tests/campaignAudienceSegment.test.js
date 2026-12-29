const test = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../db");
const audience = require("../helpers/campaignAudience");
const service = require("../services/campaignsService");
const insights = require("../services/campaignInsightsService");
const suggestion = require("../services/campaignSuggestionService");
const controller = require("../controllers/campaignsController");

// Banco em memória para o público "Segmento". `columns` decide quais colunas
// "existem" (helpers/schema faz cache: o teste sem a coluna roda primeiro e o
// relógio é avançado antes dos testes com a coluna).

const COMPANY = 3;
let columns;
let queries;
let insertedCampaign;
let campaignClients;

// Clientes da empresa 3 com as estatísticas que o SQL devolveria.
const clientRows = () => [
  // fiel: 5 pedidos, comprou há 3 dias
  { id: 1, name: "Ana", phone: "11911110001", order_count: 5, days_since_last: 3, days_since_first: 120, span_days: 117, avg_ticket: 80, matches_preference: true, matches_delivery: true },
  // em risco: compra a cada ~10 dias, sumiu há 40
  { id: 2, name: "Bruno", phone: "11911110002", order_count: 4, days_since_last: 40, days_since_first: 70, span_days: 30, avg_ticket: 40, matches_preference: true, matches_delivery: true },
  // perdido
  { id: 3, name: "Carla", phone: "11911110003", order_count: 2, days_since_last: 120, days_since_first: 200, span_days: 80, avg_ticket: 30, matches_preference: false, matches_delivery: true },
  // novo
  { id: 4, name: "Davi", phone: "11911110004", order_count: 1, days_since_last: 5, days_since_first: 5, span_days: 0, avg_ticket: 50, matches_preference: true, matches_delivery: false },
  // fiel, mas não pediu do produto filtrado
  { id: 5, name: "Eva", phone: "11911110005", order_count: 3, days_since_last: 10, days_since_first: 40, span_days: 30, avg_ticket: 35, matches_preference: false, matches_delivery: true },
  // nunca pediu
  { id: 6, name: "Fábio", phone: "11911110006", order_count: 0, days_since_last: null, days_since_first: null, span_days: null, avg_ticket: 0, matches_preference: false, matches_delivery: false },
];

const menuItems = [
  { id: 10, company_id: COMPANY, category_id: 100, name: "Coca-Cola Lata", description: null, item_type: "product", category_name: "Bebidas" },
  { id: 11, company_id: COMPANY, category_id: 101, name: "X-Burger", description: null, item_type: "product", category_name: "Lanches" },
  { id: 12, company_id: COMPANY, category_id: 101, name: "Suco de laranja", description: null, item_type: "product", category_name: "Lanches" },
];
const categories = [
  { id: 100, company_id: COMPANY },
  { id: 101, company_id: COMPANY },
  { id: 900, company_id: 99 }, // outra empresa
];

const respond = async (sql, params = []) => {
  queries.push({ sql, params });
  if (/information_schema\.columns/.test(sql)) {
    const ok = columns.has(`${params[0]}.${params[1]}`);
    return { rows: ok ? [{ "?column?": 1 }] : [], rowCount: ok ? 1 : 0 };
  }
  if (/to_regclass/.test(sql)) return { rows: [{ name: params[0] }], rowCount: 1 };
  if (/SELECT id, company_id FROM menu_categories/.test(sql)) {
    return { rows: categories.filter((c) => params[0].includes(c.id)) };
  }
  if (/SELECT id, company_id FROM menu_items/.test(sql)) {
    return { rows: menuItems.filter((m) => params[0].includes(m.id)) };
  }
  if (/SELECT id FROM menu_items/.test(sql)) {
    const [companyId, ids, cats] = params;
    return { rows: menuItems.filter((m) => m.company_id === companyId && (ids.includes(m.id) || cats.includes(m.category_id))) };
  }
  if (/FROM menu_items mi\s+LEFT JOIN menu_categories mc/.test(sql)) {
    return { rows: menuItems.filter((m) => m.company_id === params[0]) };
  }
  if (/SELECT business_segment FROM companies/.test(sql)) return { rows: [{ business_segment: "alimentacao" }] };
  if (/FROM order_reviews/.test(sql)) return { rows: [{ client_id: 3 }, { client_id: 4 }] };
  if (/AS matches_preference/.test(sql)) {
    // Sem o filtro correspondente o SQL devolve TRUE nas colunas de preferência.
    const pref = /oi\.menu_item_id/.test(sql);
    const delivery = /dq\.delivery_type/.test(sql);
    const rows = params[0] === COMPANY ? clientRows() : [];
    return {
      rows: rows.map((r) => ({ ...r, matches_preference: pref ? r.matches_preference : true, matches_delivery: delivery ? r.matches_delivery : true })),
    };
  }
  if (/INSERT INTO campaigns/.test(sql)) {
    insertedCampaign = { sql, params };
    return { rows: [{ id: 50, company_id: params[0] }] };
  }
  if (/INSERT INTO campaign_clients/.test(sql)) {
    campaignClients.push(params[1]);
    return { rows: [], rowCount: 1 };
  }
  return { rows: [], rowCount: 0 };
};

const originalQuery = pool.query;
const originalConnect = pool.connect;
const originalNow = Date.now;
let clockOffset = 0;

const reset = () => {
  queries = [];
  insertedCampaign = null;
  campaignClients = [];
};

test.before(() => {
  columns = new Set(["clients.deactivated_at", "clients.campaign_opt_out_at"]);
  pool.query = respond;
  pool.connect = async () => ({ query: respond, release() {} });
  Date.now = () => originalNow() + clockOffset;
});

test.after(() => {
  pool.query = originalQuery;
  pool.connect = originalConnect;
  Date.now = originalNow;
});

const fakeRes = () => {
  const res = { statusCode: null, body: null };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
};

// ─── Regras puras ────────────────────────────────────────────────────────────

test("normaliza o filtro do público e rejeita valores inválidos no modo estrito", () => {
  assert.deepEqual(audience.normalizeAudienceFilter({ segment: "loyal", category_ids: ["100", 100, 101], min_orders: "2" }), {
    segment: "loyal",
    category_ids: [100, 101],
    menu_item_ids: [],
    product_role: null,
    min_orders: 2,
    min_avg_ticket: null,
    delivery_type: null,
  });
  assert.equal(audience.normalizeAudienceFilter({}), null, "sem critério nenhum");
  assert.equal(audience.normalizeAudienceFilter('{"product_role":"drink"}').product_role, "drink", "aceita JSON em texto");
  // Leitura tolerante descarta o inválido…
  assert.equal(audience.normalizeAudienceFilter({ segment: "vip", delivery_type: "pickup" }).segment, null);
  // …mas criação/edição recusa.
  assert.throws(() => audience.normalizeAudienceFilter({ segment: "vip" }, { strict: true }), (e) => e.status === 400);
  assert.throws(() => audience.normalizeAudienceFilter({ menu_item_ids: [1, -2] }, { strict: true }), (e) => e.status === 400);
  assert.throws(() => audience.normalizeAudienceFilter({ min_orders: 1.5 }, { strict: true }), (e) => e.status === 400);
  assert.throws(() => audience.normalizeAudienceFilter({ product_role: "pizza" }, { strict: true }), (e) => e.status === 400);
  assert.throws(() => audience.normalizeAudienceFilter("{nao-json", { strict: true }), (e) => e.status === 400);
});

test("classifica clientes nas mesmas fases usadas pelo Sugerir campanha", () => {
  const rows = clientRows();
  const phases = rows.map((c) => audience.lifecycleSegment(c));
  assert.deepEqual(phases, ["loyal", "at_risk", "lost", "new", "loyal", null]);

  // Os contadores do insights batem com a classificação usada no envio.
  const data = {
    company: { id: COMPANY, business_segment: "alimentacao" },
    today: "2026-12-29",
    products: [],
    orders: [],
    clients: rows,
    recentCampaigns: [],
    reviews: {},
    appointments: [],
    costs: new Map(),
  };
  const { segments } = insights.buildInsights(data);
  assert.equal(segments.loyal, 2);
  assert.equal(segments.at_risk, 1);
  assert.equal(segments.lost, 1);
  assert.equal(segments.new, 1);
});

// ─── Sem a coluna audience_filter (migration pendente) ─────────────────────

test("sem a coluna: salvar público Segmento responde 503 e a prévia avisa", async () => {
  reset();
  const res = fakeRes();
  await controller.create({ body: { company_id: COMPANY, title: "Volta", audience_type: "segment", audience_filter: { segment: "at_risk" } } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, "SCHEMA_OUTDATED");
  assert.equal(insertedCampaign, null, "nada é gravado");

  const preview = await service.audiencePreview(COMPANY, { audience_type: "segment", audience_filter: '{"segment":"at_risk"}' });
  assert.deepEqual(preview, { audience_type: "segment", count: 1, segment_available: false });
});

test("sem a coluna: campanha comum continua sendo criada sem audience_filter", async () => {
  reset();
  await service.create({ company_id: COMPANY, title: "Promo", audience_type: "all", schedule_type: "scheduled", scheduled_date: "2027-01-10" });
  assert.ok(insertedCampaign);
  assert.ok(!/audience_filter/.test(insertedCampaign.sql));
  assert.equal(insertedCampaign.params.length, 12);
});

test("sem a coluna: sugestão com segmento cai no público antigo mais próximo", () => {
  const menu = [{ id: 1, name: "X", price: 30, image_url: null, max_discount_percent: 50, category_id: 101 }];
  const base = { title: "T", description: "D", products: [{ menu_item_id: 1, discount_value: 10 }] };
  const atRisk = suggestion._normalizeSuggestion({ ...base, audience_type: "segment", audience_filter: { segment: "at_risk" } }, menu, COMPANY, {
    today: "2026-12-29",
    segmentAudiences: false,
    segments: { at_risk_inactive_days: 33 },
  });
  assert.equal(atRisk.audience_type, "inactive");
  assert.equal(atRisk.inactive_days, 33);
  assert.equal(atRisk.audience_filter, null);
  const loyal = suggestion._normalizeSuggestion({ ...base, audience_type: "segment", audience_filter: { segment: "loyal" } }, menu, COMPANY, {});
  assert.equal(loyal.audience_type, "top_recurrence");
});

// ─── Com a coluna ───────────────────────────────────────────────────────────

test("com a coluna: valida o filtro e grava audience_filter", async () => {
  columns.add("campaigns.audience_filter");
  clockOffset += 60_000; // expira o cache negativo de helpers/schema

  reset();
  const empty = fakeRes();
  await controller.create({ body: { company_id: COMPANY, title: "X", audience_type: "segment", audience_filter: {} } }, empty);
  assert.equal(empty.statusCode, 400);
  assert.match(empty.body.error, /segmento ou pelo menos um filtro/);

  const foreign = fakeRes();
  await controller.create({ body: { company_id: COMPANY, title: "X", audience_type: "segment", audience_filter: { category_ids: [900] } } }, foreign);
  assert.equal(foreign.statusCode, 400, "categoria de outra empresa");
  assert.equal(insertedCampaign, null);

  reset();
  await service.create({
    company_id: COMPANY,
    title: "Fiéis",
    audience_type: "segment",
    audience_filter: { segment: "loyal", category_ids: [100] },
    schedule_type: "scheduled",
    scheduled_date: "2027-01-10",
  });
  assert.match(insertedCampaign.sql, /audience_filter/);
  assert.deepEqual(JSON.parse(insertedCampaign.params[12]), {
    segment: "loyal",
    category_ids: [100],
    menu_item_ids: [],
    product_role: null,
    min_orders: null,
    min_avg_ticket: null,
    delivery_type: null,
  });
});

test("resolve o segmento só com clientes da empresa, sem opt-out e com preferência de produto", async () => {
  reset();
  const preview = await service.audiencePreview(COMPANY, {
    audience_type: "segment",
    audience_filter: JSON.stringify({ segment: "loyal", category_ids: [100] }),
  });
  // Ana (fiel e pediu da categoria); Eva é fiel mas não pediu.
  assert.deepEqual(preview, { audience_type: "segment", count: 1, segment_available: true });

  const main = queries.find((q) => /AS matches_preference/.test(q.sql));
  assert.equal(main.params[0], COMPANY);
  assert.match(main.sql, /WHERE c\.company_id = \$1 AND c\.deactivated_at IS NULL AND c\.campaign_opt_out_at IS NULL/);
  assert.match(main.sql, /po\.company_id = \$1/);
  assert.deepEqual(main.params[2], [10], "produtos da categoria 100");
  const items = queries.find((q) => /SELECT id FROM menu_items/.test(q.sql));
  assert.equal(items.params[0], COMPANY, "categorias resolvidas dentro da empresa");
});

test("tipo de produto usa o papel inferido (nome/categoria), sem classificação manual", async () => {
  reset();
  await service.audiencePreview(COMPANY, { audience_type: "segment", audience_filter: { product_role: "drink" } });
  const main = queries.find((q) => /AS matches_preference/.test(q.sql));
  // Coca (categoria Bebidas) e Suco (nome) são bebidas; X-Burger não.
  assert.deepEqual([...main.params[2]].sort(), [10, 12]);
});

test("filtros de entrega, nota baixa, mínimos e limite", async () => {
  reset();
  const pickup = await service.audiencePreview(COMPANY, { audience_type: "segment", audience_filter: { delivery_type: "pickup" } });
  const main = queries.find((q) => /AS matches_preference/.test(q.sql));
  assert.match(main.sql, /dq\.delivery_type IS FALSE/);
  assert.equal(pickup.count, 4); // todos com matches_delivery

  const lowRating = await service.audiencePreview(COMPANY, { audience_type: "segment", audience_filter: { segment: "low_rating" } });
  assert.equal(lowRating.count, 2, "Carla e Davi deram nota 3 ou menos");

  const minOrders = await service.audiencePreview(COMPANY, { audience_type: "segment", audience_filter: { min_orders: 4 } });
  assert.equal(minOrders.count, 2); // Ana e Bruno

  const limited = await service.audiencePreview(COMPANY, { audience_type: "segment", audience_limit: 1, audience_filter: { min_orders: 1 } });
  assert.equal(limited.count, 1);

  const invalid = fakeRes();
  await controller.audiencePreview({ params: { companyId: String(COMPANY) }, query: { audience_type: "segment", audience_filter: '{"menu_item_ids":[777]}' } }, invalid);
  assert.equal(invalid.statusCode, 400, "produto inexistente/de outra empresa");
});

test("disparo do segmento grava só os clientes do público", async () => {
  reset();
  const campaign = { id: 70, company_id: COMPANY, audience_type: "segment", audience_filter: { segment: "at_risk" }, status: "scheduled" };
  const respondDispatch = async (sql, params = []) => {
    if (/SET status = 'running'/.test(sql)) return { rows: [{ id: 70 }], rowCount: 1 };
    if (/FROM campaigns ca JOIN companies comp/.test(sql)) return { rows: [{ ...campaign, company_name: "Loja" }] };
    if (/FROM campaign_clients cc JOIN clients c/.test(sql)) {
      queries.push({ sql, params });
      return { rows: campaignClients.map((id, i) => ({ campaign_client_id: i + 1, client_id: id, name: "x", phone: "11900000000" })) };
    }
    return respond(sql, params);
  };
  pool.query = respondDispatch;
  const originalFetch = global.fetch;
  let payload = null;
  global.fetch = async (url, init) => {
    payload = JSON.parse(init.body);
    return { ok: true, status: 200, text: async () => "" };
  };
  try {
    await service.dispatchCampaign(70, { allowedStatuses: ["scheduled"] });
  } finally {
    pool.query = respond;
    global.fetch = originalFetch;
  }
  assert.deepEqual(campaignClients, [2], "só o cliente em risco");
  assert.equal(payload.campaign.audience_type, "segment");
  assert.equal(payload.campaign.audience_filter.segment, "at_risk");
  const target = queries.find((q) => /FROM campaign_clients cc JOIN clients c/.test(q.sql));
  assert.match(target.sql, /campaign_opt_out_at IS NULL/, "opt-out também no envio final");
});

test("com a coluna: Sugerir campanha devolve audience_filter real", () => {
  const clients = [];
  for (let i = 1; i <= 12; i++) {
    clients.push({ id: i, order_count: 4, days_since_last: 60, days_since_first: 100, span_days: 30, avg_ticket: 40 });
  }
  const data = {
    company: { id: COMPANY, business_segment: "alimentacao" },
    segmentAudiences: true,
    today: "2026-12-29",
    products: [{ id: 11, name: "X-Burger", price: 30, stock_unlimited: true, item_type: "product", category_id: 101, category_name: "Lanches" }],
    orders: [],
    clients,
    recentCampaigns: [],
    reviews: {},
    appointments: [],
    costs: new Map(),
  };
  const result = insights.buildInsights(data, { goal: "reactivate" });
  const atRisk = result.opportunities.find((o) => o.key === "reactivate:at_risk");
  assert.equal(atRisk.campaign.audience_type, "segment");
  assert.deepEqual(atRisk.campaign.audience_filter, { segment: "at_risk" });

  const s = suggestion._normalizeSuggestion(
    { ...atRisk.campaign, title: "T", description: "D", audience_filter: { segment: "at_risk", menu_item_ids: [11, 999], category_ids: [900] } },
    result.products,
    COMPANY,
    { today: "2026-12-29", segmentAudiences: true },
  );
  assert.equal(s.audience_type, "segment");
  assert.deepEqual(s.audience_filter.menu_item_ids, [11], "ids fora da empresa são descartados");
  assert.deepEqual(s.audience_filter.category_ids, []);

  // Sem a coluna, a mesma análise usa o público antigo.
  const legacy = insights.buildInsights({ ...data, segmentAudiences: false }, { goal: "reactivate" });
  assert.equal(legacy.opportunities.find((o) => o.key === "reactivate:at_risk").campaign.audience_type, "inactive");
});
