const { n8nUrlWebhook } = require("./evolutionService");
const insights = require("./campaignInsightsService");
const cal = require("../helpers/brazilianCalendar");
const audienceRules = require("../helpers/campaignAudience");
const campaignResults = require("./campaignResultsService");
const comboRules = require("../helpers/campaignCombo");

const WEBHOOK_PATH = "campaign-suggestion";
// Abaixo do timeout de 60 s do Portal, para sobrar tempo ao plano B.
const FETCH_TIMEOUT_MS = 40000;
const AUDIENCE_TYPES = new Set(["all", "top_recurrence", "inactive"]);
const PERIODS = new Set(["morning", "afternoon", "evening"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_EXCLUDE_KEYS = 60;
const MAX_OPPORTUNITIES_TO_AI = 8;

const _string = (value, maxLength) =>
  typeof value === "string" ? value.trim().slice(0, maxLength) : "";

const _validDate = (value) => {
  const text = _string(value, 10);
  if (!DATE_RE.test(text)) return null;
  const parsed = new Date(`${text}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text ? null : text;
};

const _error = (message, status) => Object.assign(new Error(message), { status });

/**
 * Valida uma sugestão (vinda do n8n ou do plano B) contra o cardápio da
 * empresa. `products` traz só itens promovíveis (sem estoque baixo) e pode ter
 * `max_discount_percent` (margem mínima pela ficha técnica).
 */
// Público antigo mais próximo de um segmento (banco sem audience_filter).
const _legacyAudience = (filter, segments = {}) => {
  if (filter?.segment === "at_risk") return { audience_type: "inactive", inactive_days: Number(segments.at_risk_inactive_days) || 30 };
  if (filter?.segment === "lost") return { audience_type: "inactive", inactive_days: 90 };
  if (filter?.segment === "low_rating") return { audience_type: "inactive", inactive_days: 21 };
  if (filter?.segment === "loyal" || filter?.segment === "high_ticket") return { audience_type: "top_recurrence", audience_limit: 50 };
  return { audience_type: "all" };
};

// Filtro do público vindo da IA: descarta valores inválidos e ids que não são
// da empresa (categorias/produtos conhecidos da análise).
const _normalizeSuggestedFilter = (raw, products) => {
  const filter = audienceRules.normalizeAudienceFilter(raw);
  if (!filter) return null;
  const itemIds = new Set(products.map((p) => Number(p.id)));
  const categoryIds = new Set(products.map((p) => Number(p.category_id)).filter(Boolean));
  filter.menu_item_ids = filter.menu_item_ids.filter((id) => itemIds.has(id));
  filter.category_ids = filter.category_ids.filter((id) => categoryIds.has(id));
  return audienceRules.hasCriteria(filter) ? filter : null;
};

// Combo sugerido: só produtos promovíveis (não serviços) e desconto entre 5% e
// o menor teto de margem dos itens (o desconto é rateado entre todos).
const _normalizeSuggestedCombo = (raw, productsById) => {
  const combo = comboRules.normalizeComboInput(raw);
  if (!combo) return null;
  const items = [];
  for (const it of combo.items) {
    const product = productsById.get(it.menu_item_id);
    if (!product || product.role === "service" || !(Number(product.price) > 0)) return null;
    items.push({ ...it, name: product.name, image_url: product.image_url || null, price: Number(product.price), max_discount_percent: product.max_discount_percent });
  }
  let priced;
  try {
    priced = comboRules.priceCombo(combo, new Map(items.map((i) => [i.menu_item_id, i.price])));
  } catch {
    return null;
  }
  const cap = Math.min(90, ...items.map((i) => (Number.isFinite(Number(i.max_discount_percent)) ? Number(i.max_discount_percent) : 90)));
  if (priced.discount_percent < 5 || priced.discount_percent > cap) {
    // Preço fora da margem: recalcula um preço redondo dentro do teto.
    const fallback = comboRules.suggestComboPrice(items, Math.min(cap, 12));
    if (!fallback) return null;
    priced = { ...priced, ...fallback };
  }
  return {
    items: items.map(({ menu_item_id, quantity, name, image_url, price }) => ({ menu_item_id, quantity, name, image_url, price })),
    original_price: priced.original_price,
    final_price: priced.final_price,
    discount_percent: priced.discount_percent,
  };
};

const _normalizeSuggestion = (raw, products, companyId, { today, segmentAudiences = false, segments, comboCampaigns = false, birthDates = false } = {}) => {
  const value = raw?.suggestion ?? raw?.data ?? raw;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw _error("O n8n não retornou uma sugestão válida.", 502);
  }

  const productsById = new Map(products.map((p) => [Number(p.id), p]));
  const allowedImageUrls = new Set(products.map((p) => p.image_url).filter(Boolean));
  const seen = new Set();
  const suggestedProducts = (Array.isArray(value.products) ? value.products : [])
    .map((p) => {
      const product = productsById.get(Number(p?.menu_item_id));
      if (!product || seen.has(Number(product.id))) return null;
      const price = Number(product.price) || 0;
      const discountType = p.discount_type === "fixed" ? "fixed" : "percent";
      const discountValue = Number(p.discount_value);
      if (!Number.isFinite(discountValue) || discountValue <= 0) return null;
      // Teto de margem: sem ficha técnica vale o limite geral de 90%.
      const maxPercent = Math.min(90, Number.isFinite(Number(product.max_discount_percent)) ? Number(product.max_discount_percent) : 90);
      const cappedValue = discountType === "percent"
        ? Math.min(discountValue, maxPercent)
        : Math.min(discountValue, price, price * (maxPercent / 100));
      if (!(cappedValue > 0)) return null;
      seen.add(Number(product.id));
      return {
        menu_item_id: product.id,
        name: product.name,
        image_url: product.image_url,
        price,
        discount_type: discountType,
        discount_value: Number(cappedValue.toFixed(2)),
        final_price: Number(Math.max(0, discountType === "fixed"
          ? price - cappedValue
          : price * (1 - cappedValue / 100)).toFixed(2)),
      };
    })
    .filter(Boolean);

  const combo = comboCampaigns ? _normalizeSuggestedCombo(value.combo, productsById) : null;
  if (!suggestedProducts.length && !combo) {
    throw _error("A sugestão não incluiu produtos válidos do cardápio da empresa.", 502);
  }

  let audienceType = AUDIENCE_TYPES.has(value.audience_type) || value.audience_type === "segment" ? value.audience_type : "all";
  let audienceFilter = null;
  let audienceLimit = value.audience_limit;
  let inactiveDays = value.inactive_days;
  if (audienceType === "segment") {
    const filter = _normalizeSuggestedFilter(value.audience_filter, products);
    const birthdayBlocked = audienceRules.isBirthdaySegment(filter?.segment) && !birthDates;
    if (filter && segmentAudiences && !birthdayBlocked) {
      audienceFilter = filter;
    } else {
      const legacy = _legacyAudience(filter, segments);
      audienceType = legacy.audience_type;
      audienceLimit = legacy.audience_limit;
      inactiveDays = legacy.inactive_days;
    }
  }
  const suggestedImageUrl = _string(value.image_url, 2000);

  // Agendamento: só aceita data futura válida; senão vira envio imediato.
  const scheduledDate = _validDate(value.scheduled_date);
  const isScheduled = value.schedule_type === "scheduled" && scheduledDate && (!today || scheduledDate > today);
  const sendDate = isScheduled ? scheduledDate : today || null;
  let validUntil = _validDate(value.valid_until);
  if (validUntil && sendDate && validUntil < sendDate) validUntil = null;
  if (!validUntil && sendDate) validUntil = cal.addDays(sendDate, 7);

  const campaign = {
    company_id: companyId,
    title: _string(value.title, 120),
    description: _string(value.description, 2000),
    image_url: allowedImageUrls.has(suggestedImageUrl)
      ? suggestedImageUrl
      : (suggestedProducts[0] || combo?.items[0])?.image_url || null,
    audience_type: audienceType,
    audience_limit: audienceType === "top_recurrence" ? Math.max(1, Math.min(Number(audienceLimit) || 50, 500)) : null,
    inactive_days: audienceType === "inactive" ? Math.max(1, Math.min(Number(inactiveDays) || 30, 3650)) : null,
    audience_filter: audienceFilter,
    schedule_type: isScheduled ? "scheduled" : "now",
    scheduled_date: isScheduled ? scheduledDate : null,
    period: isScheduled && PERIODS.has(value.period) ? value.period : null,
    valid_until: validUntil,
    // O formulário do Portal lê a validade deste campo (mesmo nome da listagem).
    discount_valid_until: validUntil,
    // Com combo, o desconto está no preço do combo (sem desconto avulso).
    products: combo ? [] : suggestedProducts,
    combo,
    key: _string(value.key, 80).replace(/[^\w:.\-]/g, "") || null,
    insight_type: _string(value.insight_type, 40) || null,
    reason: _string(value.reason, 400) || null,
  };

  if (!campaign.title || !campaign.description) {
    throw _error("A sugestão retornada pelo n8n está incompleta.", 502);
  }
  return campaign;
};

/** Aceita {suggestions:[…]}, [ … ], {output: …} (nó de IA) ou um objeto único (legado). */
const _extractCandidates = (result) => {
  let value = result;
  if (Array.isArray(value) && value.length === 1 && value[0] && !value[0].products && (value[0].suggestions || value[0].output || value[0].json)) {
    value = value[0];
  }
  if (value?.json && typeof value.json === "object") value = value.json;
  if (value?.output !== undefined) value = value.output;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value.replace(/^```(?:json)?\s*|\s*```$/g, ""));
    } catch {
      return [];
    }
  }
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.suggestions)) return value.suggestions;
  return value && typeof value === "object" ? [value] : [];
};

const _normalizeExcludeKeys = (keys) =>
  (Array.isArray(keys) ? keys : [])
    .filter((k) => typeof k === "string" && k.trim())
    .map((k) => k.trim().slice(0, 80))
    .slice(0, MAX_EXCLUDE_KEYS);

const _opportunityToSuggestion = (o) => ({
  ...o.campaign,
  key: o.key,
  insight_type: o.type,
  reason: o.reason,
});

const _compactProduct = (p) => ({
  id: p.id,
  name: p.name,
  description: p.description ? p.description.slice(0, 200) : null,
  category_id: p.category_id,
  category_name: p.category_name,
  role: p.role,
  price: p.price,
  image_url: p.image_url,
  featured: p.featured,
  stock_status: p.stock_status,
  max_discount_percent: p.max_discount_percent,
  stats: p.stats,
});

const _callN8n = async (payload) => {
  const user = process.env.WEBHOOK_N8N_USER;
  const pass = process.env.WEBHOOK_N8N_PASS;
  if (!user || !pass) {
    console.error("[campaign-suggestion] webhook auth not configured; using rule-based suggestions");
    return null;
  }
  try {
    const response = await fetch(`${n8nUrlWebhook}${WEBHOOK_PATH}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.error(`[campaign-suggestion] n8n returned HTTP ${response.status}`);
      return null;
    }
    return await response.json();
  } catch (error) {
    console.error(`[campaign-suggestion] webhook request failed: ${error.message}`);
    return null;
  }
};

/**
 * Até 3 sugestões de campanha: a API calcula as oportunidades, o n8n (IA)
 * prioriza e escreve; se o n8n falhar ou devolver algo inválido, as
 * oportunidades de maior pontuação viram as sugestões (plano B).
 */
const suggestCampaigns = async (companyId, { goal, exclude_keys: excludeKeys } = {}) => {
  const data = await insights.loadInsightData(companyId);
  if (!data) throw _error("Empresa não encontrada.", 404);

  // Desempenho das campanhas passadas (conversão por tipo de insight, público e
  // produto). Ajusta a pontuação das oportunidades e vai para a IA.
  data.performance = await campaignResults.performanceHistory(companyId);

  const normalizedGoal = insights.normalizeGoal(goal);
  const exclude = _normalizeExcludeKeys(excludeKeys);
  const result = insights.buildInsights(data, { goal: normalizedGoal, excludeKeys: exclude });
  const promotable = result.products.filter((p) => p.promotable);
  if (!promotable.length) {
    throw _error("Cadastre produtos disponíveis no cardápio para receber sugestões de campanha.", 422);
  }

  const opportunities = result.opportunities.slice(0, MAX_OPPORTUNITIES_TO_AI);
  const company = data.company;
  const payload = {
    event: "campaign_suggestion",
    version: 2,
    company: {
      id: company.id,
      name: company.name,
      cuisine_type: company.cuisine_type || null,
      business_segment: company.business_segment || null,
      ai_personality: company.ai_personality || null,
      dietary_restrictions: [...(company.dietary_restrictions || []), ...(company.custom_dietary_restrictions || [])],
      timezone: company.timezone,
    },
    today: result.today,
    goal: normalizedGoal,
    exclude_keys: exclude,
    max_suggestions: insights.MAX_SUGGESTIONS,
    rules: {
      audience_types: data.segmentAudiences ? [...AUDIENCE_TYPES, "segment"] : [...AUDIENCE_TYPES],
      // Só com audience_type 'segment'. Tipo de produto é sempre o papel inferido (products[].role).
      audience_filter: data.segmentAudiences
        ? {
            segments: audienceRules.SEGMENTS,
            product_roles: ["main", "drink", "dessert", "side", "combo", "service", "product"],
            delivery_types: audienceRules.DELIVERY_TYPES,
            fields: "segment, category_ids, menu_item_ids, product_role, min_orders, min_avg_ticket, delivery_type",
          }
        : null,
      // Combo "leve X + Y por R$ Z": { items: [{ menu_item_id, quantity }], final_price }.
      // Com combo, deixe products vazio; o preço precisa respeitar o menor max_discount_percent dos itens.
      combo: data.comboCampaigns
        ? "Opcional. combo = { items: [{ menu_item_id, quantity }], final_price } com 2+ itens; products fica vazio. Use os pares de opportunities (combo_*)."
        : null,
      birthdays: data.birthDates
        ? "Segmentos birthday_week/birthday_month = aniversariantes (clients.birth_date). Tom de presente, sem citar idade."
        : null,
      periods: [...PERIODS],
      schedule_types: ["now", "scheduled"],
      discount: "Respeite max_discount_percent de cada produto (margem mínima).",
      products: "Use somente ids de products; itens com estoque baixo já foram removidos.",
      history:
        "campaign_history mostra a conversão (compradores ÷ clientes alcançados) das campanhas passadas da loja. Prefira tipos de insight, públicos e produtos que converteram acima de overall.conversion_rate e evite repetir padrões com conversão baixa. Só considere grupos com reached >= min_reach_for_weight.",
    },
    opportunities,
    products: promotable.slice(0, 150).map(_compactProduct),
    segments: result.segments,
    sales_summary: result.sales,
    recent_campaign_product_ids: result.recentProductIds,
    // Fase 3: histórico de desempenho (null quando ainda não há campanhas enviadas).
    campaign_history: data.performance,
    // Campos do contrato v1 (workflow antigo de regras continua funcionando).
    sales: data.orders.slice(0, 500).map((o) => ({ created_at: o.created_at, total: o.total, items: o.items })),
    clients: {
      total: result.segments.total,
      customers_with_orders: result.segments.with_orders,
      recurring: result.segments.loyal + result.segments.at_risk,
      inactive_30_days: data.clients.filter((c) => !c.order_count || Number(c.days_since_last) > 30).length,
      inactive_60_days: data.clients.filter((c) => !c.order_count || Number(c.days_since_last) > 60).length,
    },
    analysis_window_days: 180,
  };

  const normalizeOpts = {
    today: result.today,
    segmentAudiences: data.segmentAudiences === true,
    segments: result.segments,
    comboCampaigns: data.comboCampaigns === true,
    birthDates: data.birthDates === true,
  };
  const suggestions = [];
  const usedKeys = new Set(exclude);
  const push = (raw, source) => {
    if (suggestions.length >= insights.MAX_SUGGESTIONS) return;
    try {
      const s = _normalizeSuggestion(raw, promotable, companyId, normalizeOpts);
      if (s.key && usedKeys.has(s.key)) return;
      if (!s.key) s.key = `${source}:${suggestions.length + 1}:${(s.products[0] || s.combo?.items[0])?.menu_item_id}`;
      usedKeys.add(s.key);
      suggestions.push({ ...s, source });
    } catch (error) {
      console.error(`[campaign-suggestion] discarded ${source} suggestion: ${error.message}`);
    }
  };

  const n8nResult = await _callN8n(payload);
  if (n8nResult) {
    const byKey = new Map(opportunities.map((o) => [o.key, o]));
    for (const candidate of _extractCandidates(n8nResult)) {
      // A IA pode devolver só o texto; completa com o rascunho da oportunidade.
      const base = candidate && byKey.get(candidate.key);
      push(base ? { ..._opportunityToSuggestion(base), ...candidate } : candidate, "ai");
    }
  }
  // Plano B / complemento: oportunidades de maior pontuação, variando o tipo.
  for (const o of insights.pickDiverse(result.opportunities.filter((x) => !usedKeys.has(x.key)), insights.MAX_SUGGESTIONS)) {
    push(_opportunityToSuggestion(o), "rules");
  }

  if (!suggestions.length) {
    throw _error(
      exclude.length
        ? "Não há outras sugestões para este objetivo agora. Tente outro objetivo."
        : "Não foi possível gerar uma sugestão de campanha agora. Tente novamente.",
      exclude.length ? 404 : 502,
    );
  }
  return { goal: normalizedGoal, suggestions };
};

/** Contrato legado (1 sugestão) — mantido para clientes antigos. */
const suggestCampaign = async (companyId, options) => {
  const { suggestions } = await suggestCampaigns(companyId, options);
  return suggestions[0];
};

module.exports = { suggestCampaigns, suggestCampaign, _normalizeSuggestion, _extractCandidates };
