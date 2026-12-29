// Fase 4 do "Sugerir campanha": combos em campanha e aniversariantes.
const test = require("node:test");
const assert = require("node:assert/strict");
const birthday = require("../helpers/birthDate");
const combo = require("../helpers/campaignCombo");
const audience = require("../helpers/campaignAudience");
const attribution = require("../helpers/campaignAttribution");
const insights = require("../services/campaignInsightsService");
const suggestion = require("../services/campaignSuggestionService");

// ─── Aniversário ────────────────────────────────────────────────────────────

test("normaliza a data de nascimento nos formatos aceitos", () => {
  const today = "2026-12-29";
  assert.equal(birthday.parseBirthDate("1990-05-10", { today }), "1990-05-10");
  assert.equal(birthday.parseBirthDate("10/05/1990", { today }), "1990-05-10");
  assert.equal(birthday.parseBirthDate("10/05", { today }), "1900-05-10"); // sem ano
  assert.equal(birthday.parseBirthDate("29/02", { today }), "2000-02-29");
  assert.equal(birthday.parseBirthDate("", { today }), null);
  assert.equal(birthday.parseBirthDate(null, { today }), null);
  assert.equal(birthday.parseBirthDate("31/02/1990", { today }), null);
  assert.equal(birthday.parseBirthDate("2027-01-01", { today }), null); // futuro
  assert.throws(() => birthday.parseBirthDate("abc", { strict: true, today }), /inválida/);
  assert.throws(() => birthday.parseBirthDate("2027-01-01", { strict: true, today }), /futuro/);
});

test("formata DATE do driver sem deslocar o dia", () => {
  assert.equal(birthday.formatBirthDate(new Date(1990, 4, 10)), "1990-05-10");
  assert.equal(birthday.formatBirthDate("1990-05-10T03:00:00.000Z"), "1990-05-10");
  assert.equal(birthday.formatBirthDate(null), null);
});

test("aniversariantes do mês e da semana (virada de ano e 29/02)", () => {
  const today = "2026-12-29";
  assert.equal(birthday.isBirthdayMonth("1990-12-01", today), true);
  assert.equal(birthday.isBirthdayMonth("1990-01-02", today), false);
  assert.equal(birthday.daysUntilBirthday("1990-12-29", today), 0);
  assert.equal(birthday.daysUntilBirthday("1990-01-02", today), 4);
  assert.equal(birthday.isBirthdayWeek("1990-01-04", today), true); // 6 dias
  assert.equal(birthday.isBirthdayWeek("1990-01-05", today), false); // 7 dias
  assert.equal(birthday.isBirthdayWeek("1990-12-28", today), false); // já passou
  // 29/02 em ano não bissexto conta em 28/02.
  assert.equal(birthday.daysUntilBirthday("2000-02-29", "2027-02-27"), 1);
  assert.equal(birthday.isBirthdayWeek(null, today), false);
});

test("segmentos de aniversariantes no público", () => {
  const ctx = audience.segmentContext([], { today: "2026-12-29" });
  const c = { id: 1, order_count: 0, birth_date: "1990-01-02" };
  assert.equal(audience.matchesSegment(c, "birthday_week", ctx), true);
  assert.equal(audience.matchesSegment(c, "birthday_month", ctx), false);
  assert.equal(audience.matchesSegment({ id: 2, order_count: 3 }, "birthday_week", ctx), false);
  assert.deepEqual(audience.normalizeAudienceFilter({ segment: "birthday_month" }), {
    segment: "birthday_month",
    category_ids: [],
    menu_item_ids: [],
    product_role: null,
    min_orders: null,
    min_avg_ticket: null,
    delivery_type: null,
  });
  assert.equal(audience.isBirthdaySegment("birthday_week"), true);
  assert.equal(audience.isBirthdaySegment("loyal"), false);
});

// ─── Combo ──────────────────────────────────────────────────────────────────

test("valida o combo enviado e calcula o preço pelo cardápio", () => {
  const input = combo.normalizeComboInput(
    { items: [{ menu_item_id: 1 }, { menu_item_id: 2, quantity: 1 }, { menu_item_id: 1 }], final_price: "39.9" },
    { strict: true },
  );
  assert.deepEqual(input.items, [{ menu_item_id: 1, quantity: 2 }, { menu_item_id: 2, quantity: 1 }]);
  const priced = combo.priceCombo(input, new Map([[1, 20], [2, 7]]));
  assert.equal(priced.original_price, 47);
  assert.equal(priced.final_price, 39.9);
  assert.equal(priced.discount_percent, 15.11);

  assert.equal(combo.normalizeComboInput(null), null);
  assert.throws(() => combo.normalizeComboInput({ items: [{ menu_item_id: 1 }], final_price: 10 }, { strict: true }), /pelo menos 2/);
  assert.throws(() => combo.normalizeComboInput({ items: [{ menu_item_id: 1 }, { menu_item_id: 2 }] }, { strict: true }), /preço/);
  // Preço igual ou maior que os itens separados não é combo.
  assert.throws(() => combo.priceCombo({ items: [{ menu_item_id: 1, quantity: 1 }, { menu_item_id: 2, quantity: 1 }], final_price: 27 }, new Map([[1, 20], [2, 7]])), /menor/);
  // Produto de outra empresa (sem preço no mapa).
  assert.throws(() => combo.priceCombo({ items: [{ menu_item_id: 9, quantity: 2 }], final_price: 5 }, new Map()), /não encontrado/);
});

test("preço redondo do combo respeita o teto de margem", () => {
  const p = combo.suggestComboPrice([{ price: 30, quantity: 1 }, { price: 15, quantity: 1 }], 12);
  assert.equal(p.original_price, 45);
  assert.equal(p.final_price, 39.9);
  assert.ok(p.discount_percent >= 5 && p.discount_percent <= 12);
  // Teto de 3% (margem) → não cabe o mínimo de 5%.
  assert.equal(combo.suggestComboPrice([{ price: 30, quantity: 1, max_discount_percent: 3 }, { price: 15, quantity: 1 }], 12), null);
});

test("atribui pedido com o combo da campanha e calcula o desconto", () => {
  const comboInfo = { promotion_id: 50, original_price: 45, final_price: 36 }; // ratio 0,8
  const lines = [
    { menu_item_id: 1, quantity: 1, item_price: 24, promotion_id: 50 },
    { menu_item_id: 4, quantity: 1, item_price: 12, promotion_id: 50 },
    { menu_item_id: 7, quantity: 1, item_price: 4 },
  ];
  assert.equal(attribution.campaignLines([], lines, comboInfo).length, 2);
  assert.equal(attribution.lineDiscount([], lines, comboInfo), 9);
  const picked = attribution.pickAttribution({
    candidates: [{ id: 3, discount_active: true, link_active: true, fired_epoch: 1, products: [], combo: comboInfo }],
    lines,
  });
  assert.deepEqual(picked, { campaign_id: 3, attribution: "discount", discount: 9 });
  // Combo de outra promoção não conta.
  assert.equal(attribution.pickAttribution({ candidates: [{ id: 3, discount_active: true, products: [], combo: { ...comboInfo, promotion_id: 51 } }], lines }), null);

  const results = attribution.computeCampaignResults({
    campaigns: [{ id: 3, clients_count: 10, fired_epoch: 0, discount_end_epoch: null, window_end_epoch: 1e12, products: [], combo: comboInfo }],
    audiences: new Map([[3, new Set([8])]]),
    orders: [{ id: 1, client_id: 8, total: 40, created_epoch: 100, items: lines.map((l) => ({ ...l, subtotal: l.item_price })) }],
  });
  const r = results.get(3);
  assert.equal(r.orders, 1);
  assert.equal(r.attributed.inferred, 1);
  assert.equal(r.discount_given, 9);
  assert.equal(r.products.length, 2);
});

// ─── Sugestões ──────────────────────────────────────────────────────────────

const product = (id, name, extra = {}) => ({
  id, name, description: null, price: 30, image_url: `https://img/${id}.jpg`, featured: false,
  stock_unlimited: true, stock_quantity: null, low_stock_threshold: null, item_type: "product",
  category_name: null, ...extra,
});

const buildData = (overrides = {}) => {
  const orders = [];
  for (let i = 0; i < 30; i++) {
    orders.push({
      id: i + 1, client_id: (i % 10) + 1, total: 45, local_dow: i % 7, local_hour: 20, age_days: (i % 30) + 1,
      items: [
        { menu_item_id: 1, quantity: 1, subtotal: 30 },
        { menu_item_id: 4, quantity: 1, subtotal: 15 },
      ],
    });
  }
  const clients = [];
  for (let i = 1; i <= 12; i++) {
    clients.push({
      id: i, order_count: 2, days_since_last: 5, days_since_first: 40, span_days: 30, avg_ticket: 45,
      // 3 fazem aniversário nos próximos dias; 1 no começo do mês.
      birth_date: i <= 3 ? `1990-12-${30 + (i % 2)}` : i === 4 ? "1985-12-02" : null,
    });
  }
  return {
    company: { id: 9, name: "Burger da Vila", business_segment: "alimentacao", timezone: "America/Sao_Paulo" },
    today: "2026-12-29",
    segmentAudiences: true,
    comboCampaigns: true,
    birthDates: true,
    products: [
      product(1, "X-Burger", { category_name: "Hambúrgueres" }),
      product(2, "Coca-Cola Lata", { category_name: "Bebidas", price: 7 }),
      product(4, "Batata frita", { category_name: "Porção", price: 15 }),
    ],
    orders,
    clients,
    recentCampaigns: [],
    reviews: { total: 0, avg_rating: 0, low_rating_clients: 0 },
    appointments: [],
    costs: new Map(),
    ...overrides,
  };
};

test("par frequente vira combo e prato sem bebida vira combo com a bebida", () => {
  const result = insights.buildInsights(buildData());
  const byKey = new Map(result.opportunities.map((o) => [o.key, o]));
  const pair = byKey.get("combo:1-4");
  assert.ok(pair, "sugere combo X-Burger + Batata");
  assert.equal(pair.type, "combo_pair");
  assert.deepEqual(pair.campaign.products, []);
  assert.deepEqual(pair.campaign.combo.items.map((i) => i.menu_item_id), [1, 4]);
  assert.equal(pair.campaign.combo.original_price, 45);
  assert.ok(pair.campaign.combo.final_price < 45);
  assert.ok(!byKey.has("pair:1-4"), "não duplica com o desconto avulso");

  const drink = byKey.get("combo_complement:drink:1");
  assert.ok(drink, "combo prato + bebida");
  assert.deepEqual(drink.campaign.combo.items.map((i) => i.menu_item_id), [1, 2]);

  // Sem a coluna campaigns.promotion_id, volta ao desconto avulso.
  const legacy = insights.buildInsights(buildData({ comboCampaigns: false }));
  assert.ok(legacy.opportunities.some((o) => o.key === "pair:1-4"));
  assert.ok(!legacy.opportunities.some((o) => o.campaign.combo));
});

test("sugere campanha de aniversário com o segmento da semana", () => {
  const result = insights.buildInsights(buildData());
  assert.equal(result.segments.birthday_week, 3);
  assert.equal(result.segments.birthday_month, 4);
  assert.equal(result.segments.with_birth_date, 4);
  const b = result.opportunities.find((o) => o.key === "birthday:week");
  assert.ok(b);
  assert.equal(b.campaign.audience_type, "segment");
  assert.deepEqual(b.campaign.audience_filter, { segment: "birthday_week" });
  assert.equal(b.campaign.valid_until, "2027-01-05");
  // Sem clients.birth_date, não há sugestão de aniversário.
  const none = insights.buildInsights(buildData({ birthDates: false }));
  assert.ok(!none.opportunities.some((o) => o.type === "birthday"));
});

test("normalização aceita combo e corrige preço fora da margem", () => {
  const menu = [
    { id: 1, name: "X-Burger", price: 30, image_url: "https://img/1.jpg", role: "main", max_discount_percent: 20 },
    { id: 4, name: "Batata", price: 15, image_url: "https://img/4.jpg", role: "side", max_discount_percent: 90 },
    { id: 8, name: "Corte", price: 50, image_url: null, role: "service", max_discount_percent: 90 },
  ];
  const opts = { today: "2026-12-29", comboCampaigns: true };
  const s = suggestion._normalizeSuggestion(
    { title: "Combo", description: "Leve os dois", combo: { items: [{ menu_item_id: 1 }, { menu_item_id: 4 }], final_price: 20 }, products: [{ menu_item_id: 1, discount_value: 10 }] },
    menu, 9, opts,
  );
  assert.deepEqual(s.products, []);
  assert.equal(s.combo.original_price, 45);
  // 20 seria 55% de desconto; o teto é 20% → preço redondo dentro do teto.
  assert.ok(s.combo.final_price >= 36 && s.combo.final_price < 45);
  assert.equal(s.image_url, "https://img/1.jpg");

  // Serviço não entra em combo; sem combo e sem produtos → inválida.
  assert.throws(() =>
    suggestion._normalizeSuggestion({ title: "x", description: "y", combo: { items: [{ menu_item_id: 1 }, { menu_item_id: 8 }], final_price: 60 } }, menu, 9, opts),
  );
  // Sem a coluna, o combo é ignorado.
  const legacy = suggestion._normalizeSuggestion(
    { title: "x", description: "y", combo: { items: [{ menu_item_id: 1 }, { menu_item_id: 4 }], final_price: 40 }, products: [{ menu_item_id: 4, discount_value: 10 }] },
    menu, 9, { today: "2026-12-29" },
  );
  assert.equal(legacy.combo, null);
  assert.equal(legacy.products.length, 1);

  // Aniversariantes sem clients.birth_date caem no público antigo.
  const noBirth = suggestion._normalizeSuggestion(
    { title: "x", description: "y", audience_type: "segment", audience_filter: { segment: "birthday_week" }, products: [{ menu_item_id: 4, discount_value: 10 }] },
    menu, 9, { today: "2026-12-29", segmentAudiences: true },
  );
  assert.equal(noBirth.audience_type, "all");
});
