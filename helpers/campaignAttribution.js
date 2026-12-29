// Atribuição de pedidos a campanhas e cálculo de resultados — funções puras
// (sem banco). O serviço (services/campaignResultsService.js) carrega os dados
// e usa estas regras na criação do pedido, na tela de resultados e no
// histórico enviado ao "Sugerir campanha".
//
// Regras de atribuição (um pedido conta para no máximo UMA campanha):
//  1. Link da mensagem (?campanha=<id>): vale se o cliente estava no público
//     dessa campanha e o pedido caiu na janela de atribuição dela.
//  2. Preço de campanha: o pedido tem um produto da campanha, o desconto ainda
//     estava valendo e o cliente estava no público. Empate → a mais recente.
//  3. (Só nos resultados) Pedidos sem atribuição gravada — ex.: feitos pela IA
//     do WhatsApp, que grava o pedido direto — contam como "estimados" quando
//     seguem a regra 2 dentro da janela de atribuição.
//
// Janela de atribuição = até o fim da validade do desconto, com no mínimo
// ATTRIBUTION_WINDOW_DAYS dias depois do envio.

const { comboLineDiscount } = require("./campaignCombo");

const ATTRIBUTION_WINDOW_DAYS = 3;
const ATTRIBUTION_TYPES = ["link", "discount"];

const _num = (v, def = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};
const _round = (v, d = 2) => Math.round((Number(v) + Number.EPSILON) * 10 ** d) / 10 ** d;

/** Id da campanha vindo do link (?campanha=12). Inteiro positivo ou null. */
const parseCampaignRef = (raw) => {
  if (raw === null || raw === undefined || raw === "") return null;
  const text = String(raw).trim();
  if (!/^\d{1,10}$/.test(text)) return null;
  const id = Number(text);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

// Mapa menu_item_id -> { price, final_price } a partir de lista ou Map.
const _productsMap = (products) => {
  if (products instanceof Map) return products;
  const map = new Map();
  for (const p of Array.isArray(products) ? products : []) {
    const id = Number(p.menu_item_id);
    if (id) map.set(id, { price: _num(p.price), final_price: _num(p.final_price), name: p.name || null });
  }
  return map;
};

// Linha paga normalmente (fora de combo e de benefício de assinatura).
const _isRegularLine = (line) =>
  line && line.menu_item_id && !line.promotion_id && !line.subscription_id && _num(line.item_price) > 0;

// Linha do combo da campanha (campaigns.promotion_id → order_items.promotion_id).
const _isComboLine = (line, combo) =>
  Boolean(line && combo && combo.promotion_id && Number(line.promotion_id) === Number(combo.promotion_id));

/** Linhas do pedido que vêm da campanha: produtos com desconto ou o combo dela. */
const campaignLines = (products, lines, combo = null) => {
  const map = _productsMap(products);
  return (Array.isArray(lines) ? lines : []).filter(
    (l) => (_isRegularLine(l) && map.has(Number(l.menu_item_id))) || _isComboLine(l, combo),
  );
};

/**
 * Desconto concedido pela campanha no pedido: (preço − preço de campanha) ×
 * quantidade, mais o desconto do combo (preço cheio − preço rateado).
 */
const lineDiscount = (products, lines, combo = null) => {
  const map = _productsMap(products);
  let total = 0;
  for (const line of campaignLines(map, lines, combo)) {
    if (_isComboLine(line, combo)) {
      total += comboLineDiscount(line, combo);
      continue;
    }
    const p = map.get(Number(line.menu_item_id));
    total += Math.max(0, p.price - p.final_price) * Math.max(0, _num(line.quantity));
  }
  return _round(total);
};

/**
 * Escolhe a campanha do pedido no momento da criação.
 * `candidates`: campanhas disparadas cujo público inclui o cliente, com
 * `discount_active` (desconto valendo agora) e `link_active` (dentro da janela).
 * Retorna { campaign_id, attribution, discount } ou null.
 */
const pickAttribution = ({ candidates = [], lines = [], campaignRef = null } = {}) => {
  const list = (Array.isArray(candidates) ? candidates : []).map((c) => ({ ...c, products: _productsMap(c.products) }));
  const ref = parseCampaignRef(campaignRef);
  if (ref) {
    const linked = list.find((c) => Number(c.id) === ref && (c.link_active || c.discount_active));
    if (linked) {
      return {
        campaign_id: Number(linked.id),
        attribution: "link",
        discount: linked.discount_active ? lineDiscount(linked.products, lines, linked.combo) : 0,
      };
    }
  }
  const byDiscount = list
    .filter((c) => c.discount_active && campaignLines(c.products, lines, c.combo).length > 0)
    .sort((a, b) => _num(b.fired_epoch) - _num(a.fired_epoch) || Number(b.id) - Number(a.id));
  const chosen = byDiscount[0];
  if (!chosen) return null;
  return { campaign_id: Number(chosen.id), attribution: "discount", discount: lineDiscount(chosen.products, lines, chosen.combo) };
};

const _emptyResult = (campaign, reach = {}) => {
  const total = _num(reach.total);
  const sent = _num(reach.sent);
  // Sem retorno do n8n por cliente, usa o total gravado no disparo.
  const reached = sent || _num(campaign.clients_count) || total;
  return {
    campaign_id: Number(campaign.id),
    reached,
    responded: _num(reach.responded),
    orders: 0,
    buyers: 0,
    revenue: 0,
    avg_ticket: 0,
    conversion_rate: null,
    discount_given: 0,
    items_revenue: 0,
    estimated_cost: null,
    gross_profit: null,
    roi: null,
    cost_coverage: 0,
    attributed: { link: 0, discount: 0, inferred: 0 },
    products: [],
    _buyers: new Set(),
    _products: new Map(),
    _costKnownRevenue: 0,
    _cost: 0,
  };
};

/**
 * Resultados por campanha.
 * - campaigns: [{ id, clients_count, fired_epoch, discount_end_epoch, window_end_epoch, products }]
 * - reach: Map(campaign_id -> { total, sent, responded })
 * - audiences: Map(campaign_id -> Set(client_id))
 * - orders: [{ id, client_id, total, created_epoch, campaign_id, campaign_attribution, campaign_discount, items }]
 * - costs: Map(menu_item_id -> custo da porção) pela ficha técnica
 * Retorna Map(campaign_id -> resultado).
 */
const computeCampaignResults = ({ campaigns = [], reach = new Map(), audiences = new Map(), orders = [], costs = new Map() } = {}) => {
  const list = campaigns.map((c) => ({ ...c, products: _productsMap(c.products) }));
  const byId = new Map(list.map((c) => [Number(c.id), c]));
  const results = new Map(list.map((c) => [Number(c.id), _emptyResult(c, reach.get(Number(c.id)))]));

  for (const order of orders) {
    const items = Array.isArray(order.items) ? order.items : [];
    let campaign = null;
    let kind = null;
    const explicitId = order.campaign_id != null ? Number(order.campaign_id) : null;
    if (explicitId) {
      campaign = byId.get(explicitId) || null;
      kind = ATTRIBUTION_TYPES.includes(order.campaign_attribution) ? order.campaign_attribution : "discount";
      // Atribuído a outra campanha (fora desta lista): não entra como estimado.
      if (!campaign) continue;
    } else {
      const created = _num(order.created_epoch, NaN);
      if (!Number.isFinite(created)) continue;
      campaign = list
        .filter((c) => {
          const aud = audiences.get(Number(c.id));
          return aud && aud.has(Number(order.client_id))
            && created >= _num(c.fired_epoch, Infinity)
            && created <= _num(c.window_end_epoch, -Infinity)
            && campaignLines(c.products, items, c.combo).length > 0;
        })
        .sort((a, b) => _num(b.fired_epoch) - _num(a.fired_epoch) || Number(b.id) - Number(a.id))[0] || null;
      kind = "inferred";
      if (!campaign) continue;
    }

    const r = results.get(Number(campaign.id));
    r.orders += 1;
    r.attributed[kind] += 1;
    r.revenue += _num(order.total);
    if (order.client_id != null) r._buyers.add(Number(order.client_id));

    let discount;
    if (explicitId && order.campaign_discount != null) {
      discount = _num(order.campaign_discount);
    } else {
      const created = _num(order.created_epoch, NaN);
      const end = campaign.discount_end_epoch;
      const discountValid = end === null || end === undefined || !Number.isFinite(created) || created <= _num(end);
      discount = discountValid ? lineDiscount(campaign.products, items, campaign.combo) : 0;
    }
    r.discount_given += discount;

    for (const line of items) {
      const subtotal = _num(line.subtotal);
      const qty = _num(line.quantity);
      r.items_revenue += subtotal;
      const cost = line.menu_item_id ? costs.get(Number(line.menu_item_id)) : undefined;
      if (cost > 0 && qty > 0) {
        r._costKnownRevenue += subtotal;
        r._cost += cost * qty;
      }
      const id = Number(line.menu_item_id);
      const fromCombo = _isComboLine(line, campaign.combo);
      if (id && (campaign.products.has(id) || fromCombo)) {
        const p = r._products.get(id) || { menu_item_id: id, name: line.item_name || campaign.products.get(id)?.name || null, quantity: 0, revenue: 0 };
        p.quantity += qty;
        p.revenue += subtotal;
        r._products.set(id, p);
      }
    }
  }

  for (const r of results.values()) {
    r.buyers = r._buyers.size;
    r.revenue = _round(r.revenue);
    r.items_revenue = _round(r.items_revenue);
    r.discount_given = _round(r.discount_given);
    r.avg_ticket = r.orders ? _round(r.revenue / r.orders) : 0;
    r.conversion_rate = r.reached > 0 ? _round(Math.min(1, r.buyers / r.reached), 4) : null;
    r.cost_coverage = r.items_revenue > 0 ? _round(r._costKnownRevenue / r.items_revenue, 4) : 0;
    if (r._costKnownRevenue > 0) {
      r.estimated_cost = _round(r._cost);
      r.gross_profit = _round(r._costKnownRevenue - r._cost);
      // ROI estimado: lucro bruto dos itens com ficha técnica ÷ desconto concedido.
      r.roi = r.discount_given > 0 ? _round(r.gross_profit / r.discount_given, 2) : null;
    }
    r.products = [...r._products.values()]
      .map((p) => ({ ...p, revenue: _round(p.revenue) }))
      .sort((a, b) => b.quantity - a.quantity);
    delete r._buyers;
    delete r._products;
    delete r._costKnownRevenue;
    delete r._cost;
  }
  return results;
};

// ─── Histórico para o "Sugerir campanha" ─────────────────────────────────────

// Mínimo de clientes alcançados para um padrão pesar na pontuação.
const MIN_REACH_FOR_WEIGHT = 10;

const _aggregate = (entries) => {
  const reached = entries.reduce((s, e) => s + e.reached, 0);
  const buyers = entries.reduce((s, e) => s + e.buyers, 0);
  return {
    campaigns: entries.length,
    reached,
    buyers,
    orders: entries.reduce((s, e) => s + e.orders, 0),
    revenue: _round(entries.reduce((s, e) => s + e.revenue, 0)),
    conversion_rate: reached > 0 ? _round(buyers / reached, 4) : null,
  };
};

/**
 * Resume o desempenho das campanhas passadas da loja.
 * `entries`: [{ campaign_id, title, insight_type, audience_type, segment,
 *   product_ids, discount_percent, days_since_fired, ...resultado }]
 */
const summarizeHistory = (entries = []) => {
  const list = entries.filter((e) => e && e.reached > 0);
  const overall = _aggregate(list);
  const group = (keyFn) => {
    const map = new Map();
    for (const e of list) {
      for (const key of [].concat(keyFn(e)).filter((k) => k !== null && k !== undefined && k !== "")) {
        const arr = map.get(String(key)) || [];
        arr.push(e);
        map.set(String(key), arr);
      }
    }
    return Object.fromEntries([...map].map(([k, arr]) => [k, _aggregate(arr)]));
  };
  return {
    overall,
    by_insight_type: group((e) => e.insight_type || null),
    by_audience: group((e) => (e.audience_type === "segment" && e.segment ? `segment:${e.segment}` : e.audience_type)),
    by_product: group((e) => e.product_ids || []),
    min_reach_for_weight: MIN_REACH_FOR_WEIGHT,
  };
};

/**
 * Ajuste de pontuação de uma oportunidade pelo histórico da loja: padrões que
 * converteram acima da média sobem; abaixo da média descem. Sem histórico
 * suficiente, 0. Retorna { delta, conversion_rate, campaigns } ou null.
 */
const historyAdjustment = (history, { type, productId } = {}) => {
  const base = history?.overall?.conversion_rate;
  if (!(base > 0)) return null;
  const minReach = history.min_reach_for_weight || MIN_REACH_FOR_WEIGHT;
  let delta = 0;
  let info = null;
  const byType = type ? history.by_insight_type?.[type] : null;
  if (byType && byType.reached >= minReach && byType.conversion_rate !== null) {
    delta += Math.max(-25, Math.min(15, (byType.conversion_rate / base - 1) * 20));
    info = { conversion_rate: byType.conversion_rate, campaigns: byType.campaigns };
  }
  const byProduct = productId ? history.by_product?.[String(productId)] : null;
  if (byProduct && byProduct.reached >= minReach && byProduct.conversion_rate !== null) {
    delta += Math.max(-10, Math.min(8, (byProduct.conversion_rate / base - 1) * 10));
    info = info || { conversion_rate: byProduct.conversion_rate, campaigns: byProduct.campaigns };
    info.product_conversion_rate = byProduct.conversion_rate;
  }
  if (!info) return null;
  return { delta: _round(delta, 1), ...info };
};

module.exports = {
  ATTRIBUTION_WINDOW_DAYS,
  MIN_REACH_FOR_WEIGHT,
  parseCampaignRef,
  campaignLines,
  lineDiscount,
  pickAttribution,
  computeCampaignResults,
  summarizeHistory,
  historyAdjustment,
};
