const test = require("node:test");
const assert = require("node:assert/strict");
const { inferProductRole } = require("../helpers/productRoles");
const cal = require("../helpers/brazilianCalendar");
const insights = require("../services/campaignInsightsService");
const suggestion = require("../services/campaignSuggestionService");

// ─── Papel do produto (inferido, sem classificação manual) ──────────────────

test("infere o papel do produto pela categoria, nome e descrição", () => {
  assert.equal(inferProductRole({ name: "Coca-Cola Lata", category_name: "Bebidas" }), "drink");
  assert.equal(inferProductRole({ name: "Suco de laranja 500ml", category_name: "Mais Vendidos" }), "drink");
  assert.equal(inferProductRole({ name: "Pudim de leite", category_name: "Doces" }), "dessert");
  assert.equal(inferProductRole({ name: "Açaí 500ml", category_name: "Açaí - Combos da Semana" }), "dessert");
  assert.equal(inferProductRole({ name: "Combo casal", category_name: "Hambúrgueres" }), "combo");
  assert.equal(inferProductRole({ name: "Batata frita média", category_name: "Porção" }), "side");
  assert.equal(inferProductRole({ name: "X-Burger", category_name: "Hambúrgueres", description: "Acompanha refrigerante lata e batata frita crocante da casa" }), "main");
  assert.equal(inferProductRole({ name: "Corte masculino", item_type: "service" }), "service");
  assert.equal(inferProductRole({ name: "Shampoo 300ml", category_name: "Produtos Vonixx" }, { businessSegment: "servicos" }), "product");
  // "cha" não pode casar com "chapa".
  assert.equal(inferProductRole({ name: "Misto na chapa", category_name: "Lanches" }), "main");
});

// ─── Calendário ─────────────────────────────────────────────────────────────

test("calcula datas móveis do calendário brasileiro", () => {
  assert.equal(cal.easterSunday(2027), "2027-03-28");
  assert.equal(cal.easterSunday(2026), "2026-04-05");
  assert.equal(cal.nthWeekday(2027, 5, 0, 2), "2027-05-09"); // Dia das Mães
  assert.equal(cal.fifthBusinessDay(2027, 1), "2027-01-07");
  const events = cal.upcomingEvents("2026-12-29", 21);
  const keys = events.map((e) => e.key);
  assert.ok(keys.includes("ano_novo_2027"));
  assert.ok(keys.some((k) => k.startsWith("pagamento_2027_01")));
  assert.ok(!keys.includes("natal_2026"), "datas passadas ficam de fora");
  const anoNovo = events.find((e) => e.key === "ano_novo_2027");
  assert.equal(anoNovo.days_until, 3);
  assert.equal(anoNovo.send_date, "2026-12-29");
});

// ─── Insights ───────────────────────────────────────────────────────────────

const product = (id, name, extra = {}) => ({
  id, name, description: null, price: 30, image_url: `https://img/${id}.jpg`, featured: false,
  stock_unlimited: true, stock_quantity: null, low_stock_threshold: null, item_type: "product",
  category_name: null, ...extra,
});

const buildData = (overrides = {}) => {
  const products = [
    product(1, "X-Burger", { category_name: "Hambúrgueres" }),
    product(2, "Coca-Cola Lata", { category_name: "Bebidas", price: 7 }),
    product(3, "Pudim", { category_name: "Sobremesas", price: 12 }),
    product(4, "Batata frita", { category_name: "Porção", price: 15 }),
    product(5, "Brownie novo", { category_name: "Sobremesas", featured: true }),
    product(6, "Hambúrguer especial", { category_name: "Hambúrgueres", stock_unlimited: false, stock_quantity: 1, low_stock_threshold: 3 }),
    product(7, "Água 500ml", { category_name: "Bebidas", price: 4, stock_unlimited: false, stock_quantity: 200, low_stock_threshold: 10 }),
  ];
  const orders = [];
  // 40 pedidos em 90 dias; quase nenhum na terça (dow 2); X-Burger sempre com batata.
  for (let i = 0; i < 40; i++) {
    const dow = i < 2 ? 2 : [1, 3, 4, 5, 6, 0][i % 6];
    orders.push({
      id: i + 1, client_id: (i % 10) + 1, total: 45, local_dow: dow, local_hour: 20, age_days: (i % 30) + 1,
      items: [
        { menu_item_id: 1, quantity: 1, subtotal: 30 },
        { menu_item_id: 4, quantity: 1, subtotal: 15 },
        ...(i % 8 === 0 ? [{ menu_item_id: 2, quantity: 1, subtotal: 7 }] : []),
      ],
    });
  }
  const clients = [];
  for (let i = 1; i <= 20; i++) {
    clients.push({ id: i, order_count: 4, days_since_last: i <= 8 ? 50 : 3, days_since_first: 80, span_days: 30, avg_ticket: 45 });
  }
  return {
    company: { id: 9, name: "Burger da Vila", business_segment: "alimentacao", timezone: "America/Sao_Paulo" },
    today: "2026-12-29",
    products,
    orders,
    clients,
    recentCampaigns: [],
    reviews: { total: 4, avg_rating: 3.5, low_rating_clients: 2 },
    appointments: [],
    costs: new Map([[2, 5]]), // Coca: custo 5 de 7 → margem não permite desconto
    ...overrides,
  };
};

test("gera oportunidades pontuadas a partir dos dados da loja", () => {
  const result = insights.buildInsights(buildData());
  const byKey = new Map(result.opportunities.map((o) => [o.key, o]));

  // Dia fraco: terça, agendado antes do pico (20h → envio às 18h).
  const slow = byKey.get("slow_day:2");
  assert.ok(slow, "detecta a terça-feira fraca");
  assert.equal(slow.campaign.schedule_type, "scheduled");
  assert.equal(slow.campaign.scheduled_date, "2027-01-05");
  assert.equal(slow.campaign.period, "evening");

  // Pares frequentes: X-Burger + Batata, desconto na batata.
  const pair = byKey.get("pair:1-4");
  assert.ok(pair);
  assert.equal(pair.campaign.products[0].menu_item_id, 4);

  // Pedido de prato principal sem bebida → complemento; Coca não tem margem → usa a Água.
  const drink = byKey.get("complement:drink");
  assert.ok(drink);
  assert.equal(drink.campaign.products[0].menu_item_id, 7);

  // Sobremesa: pudim/brownie (nenhum vendido) também aparece.
  assert.ok(byKey.get("complement:dessert"));

  // Clientes em risco (passaram do intervalo médio) → público inativo.
  const risk = byKey.get("reactivate:at_risk");
  assert.ok(risk);
  assert.equal(risk.campaign.audience_type, "inactive");
  assert.equal(result.segments.at_risk, 8);

  // Avaliações baixas, lançamento (destaque sem vendas) e estoque alto.
  assert.ok(byKey.get("reactivate:reviews"));
  assert.ok(byKey.get("launch:5"));
  assert.ok(byKey.get("stock:7"));

  // Estoque baixo nunca é promovido.
  const used = result.opportunities.flatMap((o) => o.campaign.products.map((p) => p.menu_item_id));
  assert.ok(!used.includes(6));
  assert.equal(result.products.find((p) => p.id === 6).promotable, false);
  // Sazonalidade: Ano Novo em 3 dias.
  assert.ok(result.opportunities.some((o) => o.key === "seasonal:ano_novo_2027"));
});

test("objetivo prioriza oportunidades e exclude_keys remove as já vistas", () => {
  const data = buildData();
  const ticket = insights.buildInsights(data, { goal: "increase_ticket" });
  assert.ok(ticket.opportunities[0].goals.includes("increase_ticket"));

  const excluded = insights.buildInsights(data, { goal: "increase_ticket", excludeKeys: ["pair:1-4", "complement:drink"] });
  assert.ok(!excluded.opportunities.some((o) => ["pair:1-4", "complement:drink"].includes(o.key)));

  const stock = insights.buildInsights(data, { goal: "clear_stock" });
  assert.equal(stock.opportunities[0].key, "stock:7");
});

test("campanhas recentes reduzem a prioridade do mesmo produto", () => {
  const base = insights.buildInsights(buildData());
  const withHistory = insights.buildInsights(buildData({ recentCampaigns: [{ audience_type: "all", product_ids: [4] }] }));
  const before = base.opportunities.find((o) => o.key === "pair:1-4").score;
  const after = withHistory.opportunities.find((o) => o.key === "pair:1-4").score;
  assert.ok(after < before);
});

test("limita o desconto pela margem da ficha técnica", () => {
  assert.equal(insights.maxDiscountForCost(30, null), 90);
  assert.equal(insights.maxDiscountForCost(30, 15), 33); // final ≥ 20 → até 33%
  assert.equal(insights.maxDiscountForCost(7, 6), 0);
});

test("pickDiverse evita sugestões repetidas de tipo e produto", () => {
  const result = insights.buildInsights(buildData());
  const picked = insights.pickDiverse(result.opportunities, 3);
  assert.equal(picked.length, 3);
  assert.equal(new Set(picked.map((o) => o.type)).size, 3);
});

test("loja sem histórico recebe uma sugestão de partida", () => {
  const result = insights.buildInsights(buildData({ orders: [], clients: [], reviews: {}, today: "2026-03-02" }));
  assert.ok(result.opportunities.length >= 1);
});

// ─── Normalização ───────────────────────────────────────────────────────────

const menu = [
  { id: 1, name: "X-Burger", price: 30, image_url: "https://img/1.jpg", max_discount_percent: 20 },
  { id: 2, name: "Coca", price: 7, image_url: "https://img/2.jpg", max_discount_percent: 90 },
];

test("normalização valida produtos, margem, agendamento e validade", () => {
  const s = suggestion._normalizeSuggestion(
    {
      title: "Oferta", description: "Texto", image_url: "https://evil/x.jpg",
      audience_type: "vip", schedule_type: "scheduled", scheduled_date: "2027-01-05", period: "evening",
      valid_until: "2027-01-01", key: "pair:1-4", reason: "Porque sim", insight_type: "frequently_bought_together",
      products: [
        { menu_item_id: 1, discount_type: "percent", discount_value: 50 },
        { menu_item_id: 1, discount_type: "percent", discount_value: 10 },
        { menu_item_id: 999, discount_value: 10 },
        { menu_item_id: 2, discount_type: "fixed", discount_value: 20 },
      ],
    },
    menu, 9, { today: "2026-12-29" },
  );
  assert.equal(s.products.length, 2);
  assert.equal(s.products[0].discount_value, 20); // teto da margem
  assert.equal(s.products[1].discount_value, 6.3); // fixo limitado a 90% do preço
  assert.equal(s.image_url, "https://img/1.jpg");
  assert.equal(s.audience_type, "all");
  assert.equal(s.schedule_type, "scheduled");
  assert.equal(s.period, "evening");
  assert.equal(s.valid_until, "2027-01-12"); // validade antes do envio → envio + 7
  assert.equal(s.discount_valid_until, s.valid_until);
  assert.equal(s.key, "pair:1-4");
  assert.equal(s.reason, "Porque sim");
});

test("normalização transforma agendamento passado em envio imediato", () => {
  const s = suggestion._normalizeSuggestion(
    { title: "T", description: "D", schedule_type: "scheduled", scheduled_date: "2026-01-01", period: "morning", products: [{ menu_item_id: 2, discount_value: 10 }] },
    menu, 9, { today: "2026-12-29" },
  );
  assert.equal(s.schedule_type, "now");
  assert.equal(s.scheduled_date, null);
  assert.equal(s.period, null);
  assert.equal(s.valid_until, "2027-01-05");
});

test("normalização rejeita sugestão sem produtos válidos", () => {
  assert.throws(() => suggestion._normalizeSuggestion({ title: "T", description: "D", products: [{ menu_item_id: 999, discount_value: 5 }] }, menu, 9), /produtos válidos/);
});

test("extrai sugestões dos formatos do n8n", () => {
  assert.equal(suggestion._extractCandidates({ suggestions: [{ a: 1 }, { b: 2 }] }).length, 2);
  assert.equal(suggestion._extractCandidates([{ output: { suggestions: [{ a: 1 }] } }]).length, 1);
  assert.equal(suggestion._extractCandidates({ output: '```json\n{"suggestions":[{"a":1}]}\n```' }).length, 1);
  assert.equal(suggestion._extractCandidates({ title: "legado", products: [] }).length, 1);
  assert.deepEqual(suggestion._extractCandidates({ output: "texto livre" }), []);
});

// ─── Serviço completo (n8n + plano B) ───────────────────────────────────────

const originalLoad = insights.loadInsightData;
const originalFetch = global.fetch;
const originalEnv = { user: process.env.WEBHOOK_N8N_USER, pass: process.env.WEBHOOK_N8N_PASS };

const withService = async (fetchImpl, fn) => {
  insights.loadInsightData = async () => buildData();
  process.env.WEBHOOK_N8N_USER = "u";
  process.env.WEBHOOK_N8N_PASS = "p";
  let payload = null;
  global.fetch = async (url, init) => {
    payload = JSON.parse(init.body);
    return fetchImpl(url, init);
  };
  try {
    await fn(() => payload);
  } finally {
    insights.loadInsightData = originalLoad;
    global.fetch = originalFetch;
    process.env.WEBHOOK_N8N_USER = originalEnv.user;
    process.env.WEBHOOK_N8N_PASS = originalEnv.pass;
  }
};

test("usa as sugestões da IA e completa até 3 com o plano B", async () => {
  await withService(
    async () => ({
      ok: true,
      json: async () => ({
        suggestions: [
          { key: "pair:1-4", title: "Combo da casa", description: "Texto da IA", reason: "IA explicou" },
          { title: "Sem produto", description: "x", products: [{ menu_item_id: 6, discount_value: 10 }] },
        ],
      }),
    }),
    async (getPayload) => {
      const result = await suggestion.suggestCampaigns(9, { goal: "increase_ticket" });
      assert.equal(result.suggestions.length, 3);
      assert.equal(result.suggestions[0].title, "Combo da casa");
      assert.equal(result.suggestions[0].source, "ai");
      assert.equal(result.suggestions[0].products[0].menu_item_id, 4); // veio do rascunho
      assert.ok(result.suggestions.slice(1).every((s) => s.source === "rules"));
      assert.equal(new Set(result.suggestions.map((s) => s.key)).size, 3);
      const payload = getPayload();
      assert.equal(payload.company.id, 9);
      assert.equal(payload.goal, "increase_ticket");
      assert.ok(payload.opportunities.length > 0);
      assert.ok(!payload.products.some((p) => p.id === 6), "estoque baixo não vai ao n8n");
    },
  );
});

test("se o n8n falhar, responde com o plano B", async () => {
  await withService(
    async () => ({ ok: false, status: 500, json: async () => ({}) }),
    async () => {
      const result = await suggestion.suggestCampaigns(9, {});
      assert.equal(result.suggestions.length, 3);
      assert.ok(result.suggestions.every((s) => s.source === "rules" && s.reason));
    },
  );
});

test("Gerar outras não repete as chaves já mostradas", async () => {
  await withService(
    async () => { throw new Error("offline"); },
    async () => {
      const first = await suggestion.suggestCampaigns(9, {});
      const keys = first.suggestions.map((s) => s.key);
      const second = await suggestion.suggestCampaigns(9, { exclude_keys: keys });
      assert.ok(second.suggestions.length > 0);
      assert.ok(second.suggestions.every((s) => !keys.includes(s.key)));
    },
  );
});
