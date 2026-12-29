const test = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../db");
const rules = require("../helpers/campaignAttribution");
const resultsService = require("../services/campaignResultsService");
const insights = require("../services/campaignInsightsService");
const campaignsService = require("../services/campaignsService");

const DAY = 86400;
const products = [{ menu_item_id: 1, price: 30, final_price: 24, name: "X-Burger" }];

// ─── Regras puras ───────────────────────────────────────────────────────────

test("lê a referência da campanha do link só quando é um id válido", () => {
  assert.equal(rules.parseCampaignRef("12"), 12);
  assert.equal(rules.parseCampaignRef(7), 7);
  assert.equal(rules.parseCampaignRef(" 3 "), 3);
  assert.equal(rules.parseCampaignRef("0"), null);
  assert.equal(rules.parseCampaignRef("12abc"), null);
  assert.equal(rules.parseCampaignRef("-4"), null);
  assert.equal(rules.parseCampaignRef(""), null);
  assert.equal(rules.parseCampaignRef(undefined), null);
});

test("desconto concedido ignora combos, benefícios de assinatura e itens fora da campanha", () => {
  const lines = [
    { menu_item_id: 1, quantity: 2, item_price: 24 },
    { menu_item_id: 1, quantity: 1, item_price: 10, promotion_id: 5 },
    { menu_item_id: 1, quantity: 1, item_price: 24, subscription_id: 9 },
    { menu_item_id: 2, quantity: 3, item_price: 7 },
  ];
  assert.equal(rules.lineDiscount(products, lines), 12);
});

test("pedido com produto da campanha é atribuído à campanha mais recente com desconto valendo", () => {
  const picked = rules.pickAttribution({
    candidates: [
      { id: 1, fired_epoch: 100, discount_active: true, link_active: true, products },
      { id: 2, fired_epoch: 200, discount_active: true, link_active: true, products },
      { id: 3, fired_epoch: 300, discount_active: false, link_active: true, products },
    ],
    lines: [{ menu_item_id: 1, quantity: 1, item_price: 24 }],
  });
  assert.deepEqual(picked, { campaign_id: 2, attribution: "discount", discount: 6 });
});

test("o link da mensagem atribui mesmo sem produto da campanha e tem prioridade", () => {
  const candidates = [
    { id: 1, fired_epoch: 100, discount_active: false, link_active: true, products },
    { id: 2, fired_epoch: 200, discount_active: true, link_active: true, products },
  ];
  const lines = [{ menu_item_id: 1, quantity: 1, item_price: 30 }];
  assert.deepEqual(rules.pickAttribution({ candidates, lines, campaignRef: "1" }), {
    campaign_id: 1,
    attribution: "link",
    discount: 0,
  });
  // Link de campanha cujo público não inclui o cliente (não está nos candidatos) não vale.
  assert.equal(rules.pickAttribution({ candidates: [], lines, campaignRef: "1" }), null);
  // Sem link e sem produto da campanha: não atribui.
  assert.equal(
    rules.pickAttribution({ candidates, lines: [{ menu_item_id: 9, quantity: 1, item_price: 5 }] }),
    null,
  );
});

test("resultados somam pedidos gravados e estimados, com conversão, ticket e ROI", () => {
  const fired = 1_000_000;
  const campaigns = [
    { id: 10, clients_count: 4, fired_epoch: fired, discount_end_epoch: fired + DAY, window_end_epoch: fired + 3 * DAY, products },
  ];
  const reach = new Map([[10, { total: 4, sent: 4, responded: 1 }]]);
  const audiences = new Map([[10, new Set([1, 2, 3, 4])]]);
  const orders = [
    // Gravado pela API via link.
    { id: 1, client_id: 1, total: 50, created_epoch: fired + 60, campaign_id: 10, campaign_attribution: "link", campaign_discount: 6,
      items: [{ menu_item_id: 1, quantity: 1, item_price: 24, subtotal: 24 }, { menu_item_id: 2, quantity: 2, item_price: 13, subtotal: 26 }] },
    // Feito pela IA do WhatsApp (sem atribuição gravada), dentro da janela e do desconto.
    { id: 2, client_id: 2, total: 48, created_epoch: fired + 3600, campaign_id: null,
      items: [{ menu_item_id: 1, quantity: 2, item_price: 24, subtotal: 48 }] },
    // Fora da janela: não conta.
    { id: 3, client_id: 3, total: 24, created_epoch: fired + 5 * DAY, campaign_id: null,
      items: [{ menu_item_id: 1, quantity: 1, item_price: 24, subtotal: 24 }] },
    // Cliente fora do público: não conta.
    { id: 4, client_id: 99, total: 24, created_epoch: fired + 60, campaign_id: null,
      items: [{ menu_item_id: 1, quantity: 1, item_price: 24, subtotal: 24 }] },
    // No público, mas sem produto da campanha: não conta como estimado.
    { id: 5, client_id: 4, total: 13, created_epoch: fired + 60, campaign_id: null,
      items: [{ menu_item_id: 2, quantity: 1, item_price: 13, subtotal: 13 }] },
  ];
  const costs = new Map([[1, 10]]);
  const r = rules.computeCampaignResults({ campaigns, reach, audiences, orders, costs }).get(10);
  assert.equal(r.orders, 2);
  assert.equal(r.buyers, 2);
  assert.equal(r.revenue, 98);
  assert.equal(r.avg_ticket, 49);
  assert.equal(r.conversion_rate, 0.5);
  assert.equal(r.discount_given, 18); // 6 gravado + 2 × 6 estimado
  assert.deepEqual(r.attributed, { link: 1, discount: 0, inferred: 1 });
  // Itens com ficha técnica: 24 + 48 de receita, custo 3 × 10.
  assert.equal(r.estimated_cost, 30);
  assert.equal(r.gross_profit, 42);
  assert.equal(r.roi, 2.33);
  assert.equal(r.cost_coverage, Number((72 / 98).toFixed(4)));
  assert.deepEqual(r.products, [{ menu_item_id: 1, name: "X-Burger", quantity: 3, revenue: 72 }]);
});

test("pedido estimado depois do fim do desconto conta, mas sem desconto concedido", () => {
  const fired = 1_000_000;
  const r = rules.computeCampaignResults({
    campaigns: [{ id: 1, clients_count: 2, fired_epoch: fired, discount_end_epoch: fired + 100, window_end_epoch: fired + 3 * DAY, products }],
    reach: new Map(),
    audiences: new Map([[1, new Set([5])]]),
    orders: [{ id: 1, client_id: 5, total: 30, created_epoch: fired + DAY, items: [{ menu_item_id: 1, quantity: 1, item_price: 30, subtotal: 30 }] }],
  }).get(1);
  assert.equal(r.orders, 1);
  assert.equal(r.discount_given, 0);
  assert.equal(r.reached, 2, "sem retorno por cliente usa clients_count");
  assert.equal(r.roi, null);
});

test("histórico ajusta a pontuação: padrão que converte pouco perde peso", () => {
  const entries = [
    { campaign_id: 1, insight_type: "slow_day", product_ids: [1], reached: 100, buyers: 2, orders: 2, revenue: 60 },
    { campaign_id: 2, insight_type: "customers_at_risk", product_ids: [2], reached: 100, buyers: 18, orders: 20, revenue: 600 },
    { campaign_id: 3, insight_type: "customers_at_risk", product_ids: [2], reached: 5, buyers: 0, orders: 0, revenue: 0 },
    { campaign_id: 4, insight_type: null, product_ids: [3], reached: 0, buyers: 0, orders: 0, revenue: 0 },
  ];
  const history = rules.summarizeHistory(entries);
  assert.equal(history.overall.campaigns, 3, "campanhas sem alcance ficam de fora");
  assert.equal(history.by_insight_type.customers_at_risk.campaigns, 2);
  const low = rules.historyAdjustment(history, { type: "slow_day", productId: 1 });
  const high = rules.historyAdjustment(history, { type: "customers_at_risk", productId: 2 });
  assert.ok(low.delta < 0);
  assert.ok(high.delta > 0);
  assert.equal(rules.historyAdjustment(history, { type: "seasonal", productId: 42 }), null);
  assert.equal(rules.historyAdjustment(null, { type: "slow_day" }), null);
});

test("insights aplicam o histórico na pontuação e mostram a conversão anterior", () => {
  const product = (id, name, extra = {}) => ({
    id, name, description: null, price: 30, image_url: null, featured: false, stock_unlimited: true,
    stock_quantity: null, low_stock_threshold: null, item_type: "product", category_name: null, ...extra,
  });
  const clients = [];
  for (let i = 1; i <= 20; i++) clients.push({ id: i, order_count: 4, days_since_last: i <= 8 ? 50 : 3, days_since_first: 80, span_days: 30, avg_ticket: 45 });
  const base = {
    company: { id: 1, name: "Loja", business_segment: "alimentacao", timezone: "America/Sao_Paulo" },
    today: "2026-12-29",
    products: [product(1, "X-Burger", { category_name: "Hambúrgueres" })],
    orders: [],
    clients,
    recentCampaigns: [],
    reviews: { total: 0, avg_rating: 0, low_rating_clients: 0 },
    appointments: [],
    costs: new Map(),
  };
  const without = insights.buildInsights(base).opportunities.find((o) => o.type === "customers_at_risk");
  assert.ok(without, "cenário precisa gerar a oportunidade de clientes em risco");
  const performance = rules.summarizeHistory([
    { campaign_id: 1, insight_type: "customers_at_risk", product_ids: [], reached: 100, buyers: 1, orders: 1, revenue: 30 },
    { campaign_id: 2, insight_type: "seasonal", product_ids: [], reached: 100, buyers: 20, orders: 20, revenue: 600 },
  ]);
  const withHistory = insights.buildInsights({ ...base, performance }).opportunities.find((o) => o.type === "customers_at_risk");
  assert.ok(withHistory.score < without.score);
  assert.equal(withHistory.metrics.history.conversion_rate, 0.01);
});

test("link da campanha usa o subdomínio da loja ou o /order/<uuid>", () => {
  assert.equal(campaignsService.campaignOrderLink({ slug: "burger-da-vila" }, 7), "https://burger-da-vila.arbian.com.br/?campanha=7");
  assert.equal(
    campaignsService.campaignOrderLink({ slug: null, uuid: "ccc9a4cf-50f5-4498-85a1-e37c78db463f" }, 7),
    "https://dash.arbian.com.br/order/ccc9a4cf-50f5-4498-85a1-e37c78db463f?campanha=7",
  );
});

// ─── Serviço (banco simulado) ───────────────────────────────────────────────

const originalQuery = pool.query;

const withDb = async (handler, fn) => {
  const queries = [];
  pool.query = async (sql, params = []) => {
    queries.push({ sql, params });
    return handler(sql, params) || { rows: [], rowCount: 0 };
  };
  try {
    await fn(queries);
  } finally {
    pool.query = originalQuery;
  }
};

test("sem as colunas de atribuição, o pedido não é tocado", async () => {
  await withDb(() => null, async (queries) => {
    const r = await resultsService.attributeOrder(901, { campaignRef: "3" });
    assert.equal(r, null);
    assert.ok(!queries.some((q) => /UPDATE orders/.test(q.sql)));
  });
});

test("grava a campanha do pedido quando o cliente estava no público", async (t) => {
  // O teste anterior deixou "coluna ausente" no cache curto (30 s) de helpers/schema.
  const realNow = Date.now;
  Date.now = () => realNow() + 60_000;
  t.after(() => {
    Date.now = realNow;
  });
  await withDb((sql) => {
    if (/information_schema\.columns/.test(sql)) return { rows: [{ "?column?": 1 }], rowCount: 1 };
    if (/FROM orders WHERE id = \$1/.test(sql)) return { rows: [{ id: 902, company_id: 3, client_id: 8, campaign_id: null }] };
    if (/JOIN campaign_clients cc/.test(sql)) {
      return { rows: [{ id: 44, fired_epoch: 100, discount_active: true, link_active: true, products }] };
    }
    if (/FROM order_items WHERE order_id/.test(sql)) return { rows: [{ menu_item_id: 1, quantity: 2, item_price: 24 }] };
    return null;
  }, async (queries) => {
    const r = await resultsService.attributeOrder(902, {});
    assert.deepEqual(r, { campaign_id: 44, attribution: "discount", discount: 12 });
    const update = queries.find((q) => /UPDATE orders/.test(q.sql));
    assert.deepEqual(update.params, [902, 44, "discount", 12]);
    assert.match(update.sql, /campaign_id IS NULL/, "não sobrescreve atribuição existente");
  });
});

test("falha no banco durante a atribuição nunca derruba o pedido", async () => {
  await withDb(() => {
    throw new Error("connection lost");
  }, async () => {
    assert.equal(await resultsService.attributeOrder(903, {}), null);
  });
});

test("resultados de campanha de outra empresa ou ainda não enviada", async () => {
  await withDb((sql, params) => {
    if (/SELECT fired_at FROM campaigns/.test(sql)) {
      return params[0] === 1 ? { rows: [{ fired_at: null }] } : { rows: [] };
    }
    return null;
  }, async () => {
    await assert.rejects(resultsService.getCampaignResults(1, 3), { status: 409 });
    await assert.rejects(resultsService.getCampaignResults(2, 3), { status: 404 });
  });
});
