// Insights determinísticos para "Sugerir campanha" (Fase 1, sem mudanças no banco).
//
// loadInsightData() faz as consultas (somente leitura) e buildInsights() é
// PURO: recebe os dados e devolve produtos anotados, segmentos de clientes,
// resumo de vendas e as oportunidades pontuadas — cada uma já com um rascunho
// de campanha, usado como plano B quando o n8n/IA não responde.

const pool = require("../db");
const { tableExists, columnExists } = require("../helpers/schema");
const { computeCosts } = require("../helpers/technicalSheet");
const { resolveTimezone, localDate } = require("../helpers/bookingSlots");
const { inferProductRole, normalizeText, ROLE_LABELS } = require("../helpers/productRoles");
const cal = require("../helpers/brazilianCalendar");
const audience = require("../helpers/campaignAudience");
const { historyAdjustment } = require("../helpers/campaignAttribution");
const { suggestComboPrice } = require("../helpers/campaignCombo");
const birthday = require("../helpers/birthDate");

const GOALS = ["increase_ticket", "reactivate", "slow_day", "seasonal", "launch", "clear_stock", "auto"];
const MAX_SUGGESTIONS = 3;
const MIN_MARGIN = 0.25; // margem bruta mínima (sobre o preço final) ao dar desconto
const RECENT_CAMPAIGN_DAYS = 14;
const WEEKDAY_NAMES = ["domingo", "segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado"];
// Status que não contam como venda: 6/7 (cancelado/recusado) e 10 (aguardando pagamento online).
const EXCLUDED_STATUSES = ["6", "7", "10"];

const _round = (v, d = 2) => Math.round((Number(v) + Number.EPSILON) * 10 ** d) / 10 ** d;
const _clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const _num = (v) => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const _male = (dow) => dow === 0 || dow === 6; // "o domingo", "o sábado"
const _dayArt = (dow) => `${_male(dow) ? "o" : "a"} ${WEEKDAY_NAMES[dow]}`;
const _dayIn = (dow) => `${_male(dow) ? "no" : "na"} ${WEEKDAY_NAMES[dow]}`;
const _dayThis = (dow) => `${_male(dow) ? "neste" : "nesta"} ${WEEKDAY_NAMES[dow]}`;
const _cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
const _dm = (date) => `${date.slice(8, 10)}/${date.slice(5, 7)}`;
const _median = (values) => {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

const _brl = (v) => `R$ ${Number(v).toFixed(2).replace(".", ",")}`;
const _endOfMonth = (date) => {
  const [y, m] = date.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${date.slice(0, 7)}-${String(last).padStart(2, "0")}`;
};

const normalizeGoal = (goal) => (GOALS.includes(goal) ? goal : "auto");

const periodForHour = (hour) => (hour < 12 ? "morning" : hour < 18 ? "afternoon" : "evening");

/** Período de envio ANTES do pico (o agendador dispara às 8h, 12h ou 18h). */
const sendPeriodBeforePeak = (peakHour) => {
  if (peakHour === null || peakHour === undefined) return "morning";
  if (peakHour >= 19) return "evening";
  if (peakHour >= 14) return "afternoon";
  return "morning";
};

/** Desconto máximo (%) que mantém a margem mínima, quando há ficha técnica. */
const maxDiscountForCost = (price, portionCost) => {
  const p = Number(price);
  const c = Number(portionCost);
  if (!(p > 0) || !(c > 0)) return 90;
  const minFinal = c / (1 - MIN_MARGIN);
  return _clamp(Math.floor((1 - minFinal / p) * 100), 0, 90);
};

// ─── Consultas ──────────────────────────────────────────────────────────────

const _loadCosts = async (companyId) => {
  const available =
    (await tableExists("menu_item_technical_sheets")) && (await tableExists("menu_item_technical_sheet_ingredients"));
  if (!available) return new Map();
  const [sheets, ingredients] = await Promise.all([
    pool.query("SELECT * FROM menu_item_technical_sheets WHERE company_id = $1", [companyId]),
    pool.query(
      `SELECT i.* FROM menu_item_technical_sheet_ingredients i
         JOIN menu_item_technical_sheets s ON s.menu_item_id = i.menu_item_id
        WHERE s.company_id = $1`,
      [companyId],
    ),
  ]);
  const byItem = new Map();
  for (const ing of ingredients.rows) {
    const list = byItem.get(Number(ing.menu_item_id)) || [];
    list.push(ing);
    byItem.set(Number(ing.menu_item_id), list);
  }
  const costs = new Map();
  for (const sheet of sheets.rows) {
    const id = Number(sheet.menu_item_id);
    const result = computeCosts({ ...sheet, ingredients: byItem.get(id) || [] }, null);
    if (result.portion_cost > 0) costs.set(id, result.portion_cost);
  }
  return costs;
};

const loadInsightData = async (companyId) => {
  const companyResult = await pool.query(
    `SELECT id, name, cuisine_type, business_segment, ai_personality,
            dietary_restrictions, custom_dietary_restrictions, timezone
       FROM companies WHERE id = $1`,
    [companyId],
  );
  const company = companyResult.rows[0];
  if (!company) return null;
  const tz = resolveTimezone(company.timezone);
  // Com campaigns.audience_filter, as sugestões usam o público "Segmento" real;
  // sem a coluna, caem nos públicos antigos (todos/recorrentes/inativos).
  const segmentAudiences = await columnExists("campaigns", "audience_filter");
  // Fase 4: combo em campanha (campaigns.promotion_id) e aniversário (clients.birth_date).
  const [comboCampaigns, birthDates] = await Promise.all([
    columnExists("campaigns", "promotion_id"),
    columnExists("clients", "birth_date"),
  ]);

  const [products, orders, clients, recentCampaigns, reviews, appointments, costs] = await Promise.all([
    pool.query(
      `SELECT mi.id, mi.name, mi.description, mi.price, mi.image_url, mi.featured,
              mi.stock_unlimited, mi.stock_quantity, mi.low_stock_threshold, mi.item_type,
              mi.category_id, mc.name AS category_name
         FROM menu_items mi
         LEFT JOIN menu_categories mc ON mc.id = mi.category_id
        WHERE mi.company_id = $1 AND mi.deleted_at IS NULL AND mi.available = true
        ORDER BY mi.id`,
      [companyId],
    ),
    pool.query(
      `SELECT o.id, o.client_id, o.total, o.created_at,
              EXTRACT(DOW FROM (o.created_at AT TIME ZONE 'UTC') AT TIME ZONE $2)::int AS local_dow,
              EXTRACT(HOUR FROM (o.created_at AT TIME ZONE 'UTC') AT TIME ZONE $2)::int AS local_hour,
              (EXTRACT(EPOCH FROM ((NOW() AT TIME ZONE 'UTC') - o.created_at)) / 86400)::float AS age_days,
              COALESCE(json_agg(json_build_object(
                'menu_item_id', oi.menu_item_id,
                'name', oi.item_name,
                'quantity', oi.quantity,
                'subtotal', oi.subtotal
              ) ORDER BY oi.id) FILTER (WHERE oi.id IS NOT NULL), '[]'::json) AS items
         FROM orders o
         LEFT JOIN order_items oi ON oi.order_id = o.id
        WHERE o.company_id = $1
          AND o.created_at >= (NOW() AT TIME ZONE 'UTC') - INTERVAL '180 days'
          AND COALESCE(o.status::text, '') <> ALL($3::text[])
        GROUP BY o.id
        ORDER BY o.created_at DESC
        LIMIT 1500`,
      [companyId, tz, EXCLUDED_STATUSES],
    ),
    // Só clientes que podem receber campanha (ativos e sem opt-out).
    pool.query(
      `SELECT c.id, ${birthDates ? "to_char(c.birth_date, 'YYYY-MM-DD')" : "NULL::text"} AS birth_date,
              COUNT(o.id)::int AS order_count,
              (EXTRACT(EPOCH FROM ((NOW() AT TIME ZONE 'UTC') - MAX(o.created_at))) / 86400)::float AS days_since_last,
              (EXTRACT(EPOCH FROM ((NOW() AT TIME ZONE 'UTC') - MIN(o.created_at))) / 86400)::float AS days_since_first,
              (EXTRACT(EPOCH FROM (MAX(o.created_at) - MIN(o.created_at))) / 86400)::float AS span_days,
              COALESCE(AVG(o.total), 0)::float AS avg_ticket
         FROM clients c
         LEFT JOIN orders o ON o.client_id = c.id AND o.company_id = c.company_id
                           AND COALESCE(o.status::text, '') <> ALL($2::text[])
        WHERE c.company_id = $1 AND c.deactivated_at IS NULL AND c.campaign_opt_out_at IS NULL
        GROUP BY c.id
        LIMIT 20000`,
      [companyId, EXCLUDED_STATUSES],
    ),
    pool.query(
      `SELECT ca.id, ca.title, ca.audience_type, ca.status,${segmentAudiences ? " ca.audience_filter," : ""}
              COALESCE(array_agg(cp.menu_item_id) FILTER (WHERE cp.menu_item_id IS NOT NULL), '{}') AS product_ids
         FROM campaigns ca
         LEFT JOIN campaign_products cp ON cp.campaign_id = ca.id
        WHERE ca.company_id = $1
          AND COALESCE(ca.status, '') <> 'canceled'
          AND COALESCE(ca.fired_at, ca.created_at) >= (NOW() AT TIME ZONE 'UTC') - INTERVAL '${RECENT_CAMPAIGN_DAYS} days'
        GROUP BY ca.id`,
      [companyId],
    ),
    (async () => {
      if (!(await tableExists("order_reviews"))) return { rows: [] };
      return pool.query(
        `SELECT COUNT(*)::int AS total,
                COALESCE(AVG(rating), 0)::float AS avg_rating,
                COUNT(DISTINCT client_id) FILTER (WHERE rating <= 3)::int AS low_rating_clients
           FROM order_reviews
          WHERE company_id = $1 AND created_at >= NOW() - INTERVAL '120 days'`,
        [companyId],
      );
    })(),
    pool.query(
      `SELECT EXTRACT(DOW FROM starts_at AT TIME ZONE $2)::int AS local_dow,
              EXTRACT(HOUR FROM starts_at AT TIME ZONE $2)::int AS local_hour
         FROM appointments
        WHERE company_id = $1
          AND starts_at >= NOW() - INTERVAL '90 days' AND starts_at < NOW()
          AND status IN ('confirmed', 'done', 'completed', 'in_progress')
        LIMIT 5000`,
      [companyId, tz],
    ),
    _loadCosts(companyId).catch((error) => {
      console.error(`[campaign-insights] technical sheet costs unavailable: ${error.message}`);
      return new Map();
    }),
  ]);

  return {
    company: { ...company, timezone: tz },
    segmentAudiences,
    comboCampaigns,
    birthDates,
    today: localDate(new Date(), tz),
    products: products.rows,
    orders: orders.rows,
    clients: clients.rows,
    recentCampaigns: recentCampaigns.rows,
    reviews: reviews.rows[0] || { total: 0, avg_rating: 0, low_rating_clients: 0 },
    appointments: appointments.rows,
    costs,
  };
};

// ─── Cálculo (puro) ─────────────────────────────────────────────────────────

const _annotateProducts = (data) => {
  const segment = data.company?.business_segment;
  const stats = new Map();
  for (const order of data.orders || []) {
    const age = Number(order.age_days);
    for (const item of Array.isArray(order.items) ? order.items : []) {
      const id = Number(item.menu_item_id);
      if (!id) continue;
      const s = stats.get(id) || { recent_30: 0, previous_30: 0, quantity_180: 0, revenue_180: 0, orders_180: 0 };
      const qty = Number(item.quantity) || 0;
      if (age <= 30) s.recent_30 += qty;
      else if (age <= 60) s.previous_30 += qty;
      s.quantity_180 += qty;
      s.revenue_180 += Number(item.subtotal) || 0;
      s.orders_180 += 1;
      stats.set(id, s);
    }
  }

  return (data.products || []).map((p) => {
    const id = Number(p.id);
    const price = Number(p.price) || 0;
    const stockQty = _num(p.stock_quantity);
    const threshold = _num(p.low_stock_threshold) ?? 0;
    const limited = p.stock_unlimited === false && stockQty !== null;
    const s = stats.get(id) || { recent_30: 0, previous_30: 0, quantity_180: 0, revenue_180: 0, orders_180: 0 };
    let stockStatus = "unlimited";
    if (limited) {
      if (stockQty <= threshold || stockQty <= 0) stockStatus = "low";
      else if (stockQty >= Math.max(20, threshold * 3) && s.recent_30 * 3 < stockQty) stockStatus = "high";
      else stockStatus = "ok";
    }
    const portionCost = data.costs instanceof Map ? data.costs.get(id) ?? null : null;
    return {
      id,
      name: p.name,
      description: p.description || null,
      category_id: p.category_id != null ? Number(p.category_id) : null,
      category_name: p.category_name || null,
      item_type: p.item_type || null,
      role: inferProductRole(p, { businessSegment: segment }),
      price,
      image_url: p.image_url || null,
      featured: p.featured === true,
      stock_status: stockStatus,
      stock_quantity: limited ? stockQty : null,
      portion_cost: portionCost,
      max_discount_percent: maxDiscountForCost(price, portionCost),
      stats: { ...s, revenue_180: _round(s.revenue_180) },
      // Estoque baixo nunca é promovido; sem preço ou sem margem para ao menos
      // 5% de desconto, também não (toda campanha tem desconto).
      promotable: stockStatus !== "low" && price > 0 && maxDiscountForCost(price, portionCost) >= 5,
    };
  });
};

// Mesmas regras do público "Segmento" do envio (helpers/campaignAudience.js).
const _segments = (clients, today) => {
  const withOrders = (clients || []).filter((c) => Number(c.order_count) > 0);
  const gaps = [];
  const seg = {
    total: (clients || []).length,
    with_orders: withOrders.length,
    new: 0,
    loyal: 0,
    at_risk: 0,
    lost: 0,
    high_ticket: 0,
    never_ordered: 0,
    with_birth_date: 0,
    birthday_month: 0,
    birthday_week: 0,
  };
  seg.never_ordered = seg.total - seg.with_orders;
  const ctx = audience.segmentContext(clients, { today });
  for (const c of clients || []) {
    if (!c.birth_date) continue;
    seg.with_birth_date += 1;
    if (birthday.isBirthdayMonth(c.birth_date, today)) seg.birthday_month += 1;
    if (birthday.isBirthdayWeek(c.birth_date, today)) seg.birthday_week += 1;
  }

  for (const c of withOrders) {
    const gap = audience.purchaseGap(c);
    if (gap) gaps.push(gap);
    const phase = audience.lifecycleSegment(c);
    if (phase) seg[phase] += 1;
    if (audience.isHighTicket(c, ctx)) seg.high_ticket += 1;
  }
  const medianGap = _median(gaps);
  seg.median_purchase_interval_days = medianGap === null ? null : _round(medianGap, 1);
  seg.at_risk_inactive_days = medianGap === null ? 30 : _clamp(Math.round(medianGap * 1.5), 15, 90);
  seg.high_ticket_threshold = _round(ctx.highTicketThreshold || 0);
  seg.today = today;
  return seg;
};

// Chave do público para não sugerir de novo o mesmo público de uma campanha recente.
const audienceKey = (a) => {
  if (a?.audience_type !== "segment") return a?.audience_type || "all";
  const f = audience.normalizeAudienceFilter(a.audience_filter);
  return `segment:${f?.segment || f?.product_role || "custom"}`;
};

const _salesSummary = (orders) => {
  const last90 = (orders || []).filter((o) => Number(o.age_days) <= 90);
  const weekday = Array(7).fill(0);
  const hours = Array(24).fill(0);
  for (const o of last90) {
    if (Number.isInteger(o.local_dow)) weekday[o.local_dow] += 1;
    if (Number.isInteger(o.local_hour)) hours[o.local_hour] += 1;
  }
  const totalTicket = (orders || []).reduce((sum, o) => sum + (Number(o.total) || 0), 0);
  const peakHour = last90.length ? hours.indexOf(Math.max(...hours)) : null;
  return {
    orders_180: (orders || []).length,
    orders_90: last90.length,
    orders_30: (orders || []).filter((o) => Number(o.age_days) <= 30).length,
    avg_ticket: orders?.length ? _round(totalTicket / orders.length) : 0,
    orders_by_weekday_90: weekday,
    orders_by_hour_90: hours,
    peak_hour: peakHour,
  };
};

/** Próxima ocorrência do dia da semana a partir de amanhã. */
const _nextWeekday = (today, dow) => {
  let date = cal.addDays(today, 1);
  while (cal.weekdayOf(date) !== dow) date = cal.addDays(date, 1);
  return date;
};

const buildInsights = (data, { goal = "auto", excludeKeys = [] } = {}) => {
  const today = data.today;
  const products = _annotateProducts(data);
  const segments = _segments(data.clients, today);
  const sales = _salesSummary(data.orders);
  const productsById = new Map(products.map((p) => [p.id, p]));

  const recentProductIds = new Set();
  const recentAudiences = new Set();
  for (const c of data.recentCampaigns || []) {
    for (const id of c.product_ids || []) recentProductIds.add(Number(id));
    if (c.audience_type) recentAudiences.add(audienceKey(c));
  }

  const promotable = products.filter((p) => p.promotable);
  const sellable = promotable.filter((p) => p.role !== "service");
  const services = promotable.filter((p) => p.role === "service");
  const byPopularity = (list) =>
    [...list].sort((a, b) => b.stats.recent_30 - a.stats.recent_30 || b.stats.quantity_180 - a.stats.quantity_180 || Number(b.featured) - Number(a.featured) || b.price - a.price);
  const fresh = (list) => list.filter((p) => !recentProductIds.has(p.id));
  // Prefere produtos que não estiveram em campanhas recentes.
  const pickTop = (list) => byPopularity(fresh(list))[0] || byPopularity(list)[0] || null;

  const discountFor = (product, desired) => {
    const value = Math.min(desired, product.max_discount_percent);
    return value >= 5 ? Math.round(value) : null;
  };

  const allAudience = { audience_type: "all", audience_limit: null, inactive_days: null };
  // Público "Segmento" real (Fase 2) quando o banco já tem audience_filter;
  // senão, o público antigo mais próximo.
  const useSegments = data.segmentAudiences === true;
  const segmentAudience = (filter) => ({ audience_type: "segment", audience_limit: null, inactive_days: null, audience_filter: filter });
  const legacyLoyal = () =>
    segments.loyal + segments.high_ticket >= 3
      ? { audience_type: "top_recurrence", audience_limit: _clamp(segments.loyal + segments.high_ticket, 10, 500), inactive_days: null }
      : allAudience;
  const loyalAudience = () => (useSegments && segments.loyal >= 3 ? segmentAudience({ segment: "loyal" }) : legacyLoyal());
  const inactiveAudience = (days, segment) =>
    useSegments && segment ? segmentAudience({ segment }) : { audience_type: "inactive", audience_limit: null, inactive_days: days };

  const opportunities = [];
  const add = ({ key, type, goals, score, reason, metrics = {}, product, discount, audience = allAudience, schedule, title, description, imageProduct, validUntil, combo = null }) => {
    if (!product || (!discount && !combo)) return;
    const sendDate = schedule?.date && schedule.date > today ? schedule.date : today;
    const isScheduled = sendDate > today;
    let s = score;
    if (recentProductIds.has(product.id)) s -= 30;
    if (recentAudiences.has(audienceKey(audience))) s -= 10;
    // Histórico da loja (Fase 3): o que converteu acima da média sobe; o que
    // converteu pouco perde peso. Sem histórico suficiente, nada muda.
    const history = historyAdjustment(data.performance, { type, productId: product.id });
    if (history) s += history.delta;
    opportunities.push({
      key,
      type,
      goals,
      score: _round(s, 1),
      reason,
      metrics: history ? { ...metrics, history } : metrics,
      campaign: {
        title,
        description,
        image_url: imageProduct?.image_url || product.image_url || null,
        ...audience,
        audience_filter: audience.audience_filter || null,
        schedule_type: isScheduled ? "scheduled" : "now",
        scheduled_date: isScheduled ? sendDate : null,
        period: isScheduled ? schedule?.period || "morning" : null,
        valid_until: validUntil && validUntil >= sendDate ? validUntil : cal.addDays(sendDate, 7),
        // Combo: o desconto está no preço do combo, não nos produtos avulsos.
        products: combo ? [] : [{ menu_item_id: product.id, discount_type: "percent", discount_value: discount }],
        combo,
      },
    });
  };

  const sendPeriod = sendPeriodBeforePeak(sales.peak_hour);

  // 1) Dia da semana fraco (pedidos) / horários ociosos na agenda (serviços).
  const weakDay = (counts, minTotal) => {
    const total = counts.reduce((a, b) => a + b, 0);
    const active = counts.map((c, dow) => ({ c, dow })).filter((x) => x.c > 0);
    if (total < minTotal || active.length < 3) return null;
    const avg = total / active.length;
    const weakest = active.sort((a, b) => a.c - b.c)[0];
    const ratio = weakest.c / avg;
    return ratio <= 0.75 ? { dow: weakest.dow, count: weakest.c, avg: _round(avg, 1), ratio: _round(ratio, 2) } : null;
  };
  const slow = weakDay(sales.orders_by_weekday_90, 20);
  if (slow && sellable.length) {
    const product = pickTop(sellable);
    const date = _nextWeekday(today, slow.dow);
    const day = WEEKDAY_NAMES[slow.dow];
    const discount = discountFor(product, 10);
    add({
      key: `slow_day:${slow.dow}`,
      type: "slow_day",
      goals: ["slow_day"],
      score: 40 + (1 - slow.ratio) * 60,
      reason: `${_cap(_dayArt(slow.dow))} tem ${Math.round((1 - slow.ratio) * 100)}% menos pedidos que a média dos outros dias (${slow.count} pedidos em 90 dias). Uma oferta enviada antes do horário de pico ajuda a movimentar o dia.`,
      metrics: { weekday: slow.dow, orders_on_weekday_90: slow.count, avg_orders_per_active_weekday: slow.avg, peak_hour: sales.peak_hour },
      product,
      discount,
      schedule: { date, period: sendPeriod },
      validUntil: date,
      title: `Oferta de ${day}: ${product.name}`,
      description: `Hoje é dia de ${product.name} com ${discount}% de desconto! Oferta válida só ${_dayThis(slow.dow)}. Peça já o seu.`,
    });
  }

  const apptCounts = Array(7).fill(0);
  const apptHours = Array(24).fill(0);
  for (const a of data.appointments || []) {
    if (Number.isInteger(a.local_dow)) apptCounts[a.local_dow] += 1;
    if (Number.isInteger(a.local_hour)) apptHours[a.local_hour] += 1;
  }
  const idle = weakDay(apptCounts, 10);
  if (idle && services.length) {
    const product = pickTop(services);
    const date = _nextWeekday(today, idle.dow);
    const day = WEEKDAY_NAMES[idle.dow];
    const discount = discountFor(product, 10);
    add({
      key: `idle_slots:${idle.dow}`,
      type: "idle_slots",
      goals: ["slow_day"],
      score: 45 + (1 - idle.ratio) * 55,
      reason: `A agenda ${_dayIn(idle.dow).replace(/^n/, "d")} tem ${Math.round((1 - idle.ratio) * 100)}% menos atendimentos que a média dos outros dias. Um desconto para esse dia ajuda a preencher horários livres.`,
      metrics: { weekday: idle.dow, appointments_on_weekday_90: idle.count, avg_appointments_per_active_weekday: idle.avg },
      product,
      discount,
      schedule: { date: cal.addDays(date, -1), period: "afternoon" },
      validUntil: date,
      title: `Horários livres ${_dayIn(idle.dow)}: ${product.name}`,
      description: `Temos horários livres ${_dayIn(idle.dow)}! Agende ${product.name} com ${discount}% de desconto nesse dia.`,
    });
  }

  // 2) Sazonalidade: datas comemorativas e início do mês nos próximos 21 dias.
  const events = cal.upcomingEvents(today, 21);
  let seasonalCount = 0;
  for (const event of events) {
    if (seasonalCount >= 2 || !promotable.length) break;
    const isPayday = event.key.startsWith("pagamento_");
    const themed = event.keywords.length
      ? byPopularity(fresh(promotable)).find((p) => {
          const text = ` ${normalizeText(`${p.name} ${p.category_name || ""} ${p.description || ""}`)} `;
          return event.keywords.some((k) => text.includes(` ${k} `));
        })
      : null;
    const product = themed || pickTop(sellable.length ? sellable : promotable);
    if (!product) continue;
    const discount = discountFor(product, event.key.startsWith("black_friday") ? 20 : 10);
    if (!discount) continue;
    seasonalCount += 1;
    add({
      key: `seasonal:${event.key}`,
      type: "seasonal",
      goals: ["seasonal"],
      score: (isPayday ? 42 : 55) + (21 - event.days_until) * 1.2 + (themed ? 12 : 0),
      reason: isPayday
        ? `O ${_dm(event.date)} é o 5º dia útil do mês, quando muita gente recebe o salário — bom momento para uma oferta.`
        : `${event.name} é em ${event.days_until === 0 ? "hoje" : `${event.days_until} dia(s)`} (${_dm(event.date)}). Avisar os clientes alguns dias antes aumenta as encomendas${themed ? ` e ${product.name} combina com a data` : ""}.`,
      metrics: { event: event.name, event_date: event.date, days_until: event.days_until, themed_product: Boolean(themed) },
      product,
      discount,
      schedule: { date: event.send_date, period: sendPeriod },
      validUntil: isPayday ? cal.addDays(event.date, 5) : event.date,
      title: isPayday ? `Começo de mês com ${product.name}` : `${event.name}: ${product.name} com ${discount}% off`,
      description: isPayday
        ? `Começo de mês merece! ${product.name} com ${discount}% de desconto por tempo limitado.`
        : `${event.name} está chegando! Garanta ${product.name} com ${discount}% de desconto até ${_dm(event.date)}.`,
    });
  }

  // 3) Pedidos juntos e o que falta no pedido (papel inferido do produto).
  const roleOf = (id) => productsById.get(Number(id))?.role;
  const pairCounts = new Map();
  let multiItemOrders = 0;
  let mainOrders = 0;
  let mainWithoutDrink = 0;
  let mainWithoutDessert = 0;
  const drinkSales = new Map();
  const dessertSales = new Map();
  for (const order of data.orders || []) {
    const ids = [...new Set((order.items || []).map((i) => Number(i.menu_item_id)).filter((id) => productsById.has(id)))];
    const roles = new Set(ids.map(roleOf));
    if (roles.has("main") || roles.has("combo")) {
      mainOrders += 1;
      if (!roles.has("drink")) mainWithoutDrink += 1;
      if (!roles.has("dessert")) mainWithoutDessert += 1;
    }
    for (const id of ids) {
      if (roleOf(id) === "drink") drinkSales.set(id, (drinkSales.get(id) || 0) + 1);
      if (roleOf(id) === "dessert") dessertSales.set(id, (dessertSales.get(id) || 0) + 1);
    }
    const goods = ids.filter((id) => roleOf(id) !== "service").sort((a, b) => a - b);
    if (goods.length >= 2) multiItemOrders += 1;
    for (let i = 0; i < goods.length && i < 15; i++) {
      for (let j = i + 1; j < goods.length && j < 15; j++) {
        const key = `${goods[i]}-${goods[j]}`;
        pairCounts.set(key, (pairCounts.get(key) || 0) + 1);
      }
    }
  }

  const topPair = [...pairCounts.entries()].sort((a, b) => b[1] - a[1])[0];
  if (topPair && topPair[1] >= 3 && multiItemOrders) {
    const [a, b] = topPair[0].split("-").map((id) => productsById.get(Number(id)));
    // Desconto no item mais barato (o "complemento"); destaque visual no principal.
    const [anchor, complement] = a.price >= b.price ? [a, b] : [b, a];
    // Com combo em campanha disponível, vira "leve os dois por R$ Z".
    const comboPrice =
      data.comboCampaigns === true && anchor?.promotable && complement?.promotable
        ? suggestComboPrice([{ ...anchor, quantity: 1 }, { ...complement, quantity: 1 }], 12)
        : null;
    if (comboPrice) {
      const price = _brl(comboPrice.final_price);
      add({
        key: `combo:${topPair[0]}`,
        type: "combo_pair",
        goals: ["increase_ticket"],
        score: 44 + Math.min(30, (topPair[1] / multiItemOrders) * 100),
        reason: `${anchor.name} e ${complement.name} aparecem juntos em ${topPair[1]} pedidos. Um combo dos dois por ${price} (em vez de ${_brl(comboPrice.original_price)}) aumenta o valor do pedido de quem pediria só um.`,
        metrics: { orders_together: topPair[1], multi_item_orders: multiItemOrders, combo_discount_percent: comboPrice.discount_percent },
        product: anchor,
        combo: {
          items: [
            { menu_item_id: anchor.id, quantity: 1 },
            { menu_item_id: complement.id, quantity: 1 },
          ],
          final_price: comboPrice.final_price,
          original_price: comboPrice.original_price,
        },
        title: `Combo ${anchor.name} + ${complement.name}`,
        description: `Leve ${anchor.name} + ${complement.name} por apenas ${price}! Combo especial por tempo limitado.`,
      });
    } else if (anchor?.promotable && complement?.promotable) {
      const discount = discountFor(complement, 15);
      add({
        key: `pair:${topPair[0]}`,
        type: "frequently_bought_together",
        goals: ["increase_ticket"],
        score: 40 + Math.min(30, (topPair[1] / multiItemOrders) * 100),
        reason: `${anchor.name} e ${complement.name} aparecem juntos em ${topPair[1]} pedidos. Um desconto no ${complement.name} incentiva quem pede ${anchor.name} a levar os dois.`,
        metrics: { orders_together: topPair[1], multi_item_orders: multiItemOrders },
        product: complement,
        imageProduct: anchor,
        discount,
        title: `${anchor.name} + ${complement.name}`,
        description: `Vai pedir ${anchor.name}? Leve também ${complement.name} com ${discount}% de desconto!`,
      });
    }
  }

  const complementOpp = (role, missing, salesMap, desired) => {
    const candidates = sellable.filter((p) => p.role === role);
    if (!candidates.length || mainOrders < 10) return;
    const share = missing / mainOrders;
    if (share < 0.5) return;
    const product =
      [...fresh(candidates)].sort((x, y) => (salesMap.get(y.id) || 0) - (salesMap.get(x.id) || 0) || x.price - y.price)[0] || candidates[0];
    const discount = discountFor(product, desired);
    const label = ROLE_LABELS[role];
    // Com combo disponível: prato principal mais vendido + o complemento.
    const main = data.comboCampaigns === true ? pickTop(sellable.filter((p) => p.role === "main")) : null;
    const comboPrice = main ? suggestComboPrice([{ ...main, quantity: 1 }, { ...product, quantity: 1 }], 10) : null;
    if (main && comboPrice) {
      const price = _brl(comboPrice.final_price);
      add({
        key: `combo_complement:${role}:${main.id}`,
        type: role === "drink" ? "combo_drink" : "combo_dessert",
        goals: ["increase_ticket"],
        score: 47 + share * 40,
        reason: `${Math.round(share * 100)}% dos pedidos com prato principal saem sem ${label} (${missing} de ${mainOrders}). Um combo ${main.name} + ${product.name} por ${price} faz o cliente levar os dois.`,
        metrics: { orders_with_main: mainOrders, orders_without_role: missing, share: _round(share, 2), combo_discount_percent: comboPrice.discount_percent },
        product: main,
        combo: {
          items: [
            { menu_item_id: main.id, quantity: 1 },
            { menu_item_id: product.id, quantity: 1 },
          ],
          final_price: comboPrice.final_price,
          original_price: comboPrice.original_price,
        },
        audience: useSegments ? segmentAudience({ product_role: "main" }) : allAudience,
        title: role === "drink" ? `Combo ${main.name} + ${product.name}` : `${main.name} com sobremesa: ${product.name}`,
        description: `Combo especial: ${main.name} + ${product.name} por apenas ${price}. Aproveite!`,
      });
      return;
    }
    add({
      key: `complement:${role}`,
      type: role === "drink" ? "missing_drink" : "missing_dessert",
      goals: ["increase_ticket"],
      score: 45 + share * 40,
      reason: `${Math.round(share * 100)}% dos pedidos com prato principal saem sem ${label} (${missing} de ${mainOrders}). Uma oferta em ${product.name} ajuda a aumentar o valor do pedido.`,
      metrics: { orders_with_main: mainOrders, orders_without_role: missing, share: _round(share, 2) },
      product,
      discount,
      // Quem já pede pratos principais é quem pode completar o pedido.
      audience: useSegments ? segmentAudience({ product_role: "main" }) : allAudience,
      title: role === "drink" ? `Peça sua bebida: ${product.name} com desconto` : `Hora da sobremesa: ${product.name}`,
      description:
        role === "drink"
          ? `Que tal completar seu pedido? ${product.name} com ${discount}% de desconto para acompanhar seu prato.`
          : `Para fechar com chave de ouro: ${product.name} com ${discount}% de desconto no seu próximo pedido.`,
    });
  };
  complementOpp("drink", mainWithoutDrink, drinkSales, 15);
  complementOpp("dessert", mainWithoutDessert, dessertSales, 15);

  // 4) Segmentos de clientes (mapeados para os públicos existentes).
  const top = pickTop(sellable.length ? sellable : promotable);
  if (top && segments.at_risk >= 5) {
    const days = segments.at_risk_inactive_days;
    const discount = discountFor(top, 15);
    add({
      key: "reactivate:at_risk",
      type: "customers_at_risk",
      goals: ["reactivate"],
      score: 50 + Math.min(30, segments.at_risk),
      reason: `${segments.at_risk} clientes passaram do intervalo normal de compra deles (em média a cada ${segments.median_purchase_interval_days ?? "—"} dias) e podem estar indo para a concorrência. Uma oferta agora ajuda a trazê-los de volta.`,
      metrics: { at_risk: segments.at_risk, inactive_days: days },
      product: top,
      discount,
      audience: inactiveAudience(days, "at_risk"),
      title: `Saudade de você: ${top.name} com ${discount}% off`,
      description: `Faz um tempinho que você não pede com a gente! Volte com ${top.name} com ${discount}% de desconto.`,
    });
  }
  if (top && segments.lost >= 10) {
    const discount = discountFor(top, 20);
    add({
      key: "reactivate:lost",
      type: "customers_lost",
      goals: ["reactivate"],
      score: 40 + Math.min(25, segments.lost / 2),
      reason: `${segments.lost} clientes não pedem há mais de 90 dias. Um desconto maior é o empurrão para quem já esqueceu da loja.`,
      metrics: { lost: segments.lost },
      product: top,
      discount,
      audience: inactiveAudience(90, "lost"),
      title: `Volta pra gente: ${discount}% em ${top.name}`,
      description: `Sentimos sua falta! Preparamos ${discount}% de desconto em ${top.name} para você voltar.`,
    });
  }
  const lowRated = Number(data.reviews?.low_rating_clients) || 0;
  if (top && lowRated >= 2) {
    const discount = discountFor(top, 15);
    add({
      key: "reactivate:reviews",
      type: "review_recovery",
      goals: ["reactivate"],
      score: 35 + Math.min(20, lowRated * 3),
      reason: `${lowRated} clientes deram nota 3 ou menos nos últimos 120 dias. Uma oferta de reconquista para quem sumiu mostra que a loja quer melhorar.`,
      metrics: { low_rating_clients: lowRated, avg_rating: _round(data.reviews?.avg_rating || 0, 1) },
      product: top,
      discount,
      audience: inactiveAudience(21, "low_rating"),
      title: `Queremos te surpreender: ${top.name}`,
      description: `Queremos que sua próxima experiência seja incrível! ${top.name} com ${discount}% de desconto para você.`,
    });
  }
  if (top && segments.loyal >= 5) {
    const discount = discountFor(top, 10);
    add({
      key: "loyal:thanks",
      type: "loyal_customers",
      goals: ["increase_ticket"],
      score: 35 + Math.min(15, segments.loyal / 2),
      reason: `${segments.loyal} clientes compram com frequência. Uma oferta exclusiva de agradecimento fortalece a fidelidade de quem mais compra.`,
      metrics: { loyal: segments.loyal, high_ticket: segments.high_ticket },
      product: top,
      discount,
      audience: loyalAudience(),
      title: `Exclusivo para clientes especiais`,
      description: `Obrigado por estar sempre com a gente! ${top.name} com ${discount}% de desconto exclusivo para você.`,
    });
  }

  // Aniversariantes (clients.birth_date): presente com desconto na semana.
  if (top && useSegments && data.birthDates === true) {
    const week = segments.birthday_week >= 2;
    const count = week ? segments.birthday_week : segments.birthday_month;
    if (week || segments.birthday_month >= 4) {
      const discount = discountFor(top, 15);
      add({
        key: `birthday:${week ? "week" : "month"}`,
        type: "birthday",
        goals: ["reactivate", "increase_ticket"],
        score: 48 + Math.min(25, count * (week ? 4 : 2)),
        reason: `${count} cliente(s) fazem aniversário ${week ? "nos próximos 7 dias" : "neste mês"}. Um presente de aniversário é uma mensagem esperada e bem recebida — costuma converter mais que uma oferta comum.`,
        metrics: { birthday_week: segments.birthday_week, birthday_month: segments.birthday_month, with_birth_date: segments.with_birth_date },
        product: top,
        discount,
        audience: segmentAudience({ segment: week ? "birthday_week" : "birthday_month" }),
        validUntil: week ? cal.addDays(today, 7) : _endOfMonth(today),
        title: `Feliz aniversário! ${discount}% em ${top.name}`,
        description: `Parabéns pelo seu aniversário! 🎉 Para comemorar, ${top.name} com ${discount}% de desconto — presente da casa.`,
      });
    }
  }

  // 5) Produto: tendência, lançamento e estoque.
  const trendingUp = byPopularity(fresh(promotable)).find((p) => p.stats.recent_30 >= 5 && p.stats.recent_30 >= p.stats.previous_30 * 1.3);
  if (trendingUp) {
    const growth = trendingUp.stats.previous_30 ? Math.round((trendingUp.stats.recent_30 / trendingUp.stats.previous_30 - 1) * 100) : null;
    const discount = discountFor(trendingUp, 10);
    add({
      key: `trend_up:${trendingUp.id}`,
      type: "product_trending_up",
      goals: ["increase_ticket"],
      score: 38 + Math.min(20, (growth ?? 50) / 5),
      reason: `${trendingUp.name} vendeu ${trendingUp.stats.recent_30} nos últimos 30 dias${growth !== null ? ` (+${growth}% vs. os 30 anteriores)` : ""}. Aproveitar a onda leva o item a mais clientes.`,
      metrics: { recent_30: trendingUp.stats.recent_30, previous_30: trendingUp.stats.previous_30 },
      product: trendingUp,
      discount,
      title: `O queridinho do momento: ${trendingUp.name}`,
      description: `${trendingUp.name} é sucesso por aqui! Experimente com ${discount}% de desconto por tempo limitado.`,
    });
  }
  const trendingDown = byPopularity(fresh(promotable)).find((p) => p.stats.previous_30 >= 5 && p.stats.recent_30 <= p.stats.previous_30 * 0.6);
  if (trendingDown) {
    const discount = discountFor(trendingDown, 15);
    add({
      key: `trend_down:${trendingDown.id}`,
      type: "product_trending_down",
      goals: ["reactivate"],
      score: 36,
      reason: `As vendas de ${trendingDown.name} caíram de ${trendingDown.stats.previous_30} para ${trendingDown.stats.recent_30} no último mês. Uma oferta por tempo limitado pode recuperar o interesse.`,
      metrics: { recent_30: trendingDown.stats.recent_30, previous_30: trendingDown.stats.previous_30 },
      product: trendingDown,
      discount,
      title: `${trendingDown.name} com ${discount}% off`,
      description: `Bateu vontade de ${trendingDown.name}? Aproveite ${discount}% de desconto por tempo limitado.`,
    });
  }
  const launch = [...fresh(promotable)]
    .filter((p) => p.stats.quantity_180 === 0)
    .sort((a, b) => Number(b.featured) - Number(a.featured) || b.price - a.price)[0];
  if (launch) {
    const discount = discountFor(launch, 10);
    add({
      key: `launch:${launch.id}`,
      type: "new_product",
      goals: ["launch"],
      score: 32 + (launch.featured ? 15 : 0) + ((data.orders || []).length ? 0 : 15),
      reason: `${launch.name} ainda não teve vendas nos últimos 180 dias${launch.featured ? " e está em destaque no cardápio" : ""}. Apresentar o item com um desconto de lançamento ajuda os clientes a experimentar.`,
      metrics: { featured: launch.featured },
      product: launch,
      discount,
      audience: loyalAudience(),
      title: `Novidade: ${launch.name}`,
      description: `Tem novidade no cardápio! Experimente ${launch.name} com ${discount}% de desconto de lançamento.`,
    });
  }
  const highStock = [...fresh(promotable)].filter((p) => p.stock_status === "high").sort((a, b) => b.stock_quantity - a.stock_quantity)[0];
  if (highStock) {
    const discount = discountFor(highStock, 20);
    add({
      key: `stock:${highStock.id}`,
      type: "high_stock",
      goals: ["clear_stock"],
      score: 45 + Math.min(20, highStock.stock_quantity / 10),
      reason: `${highStock.name} tem ${highStock.stock_quantity} unidades em estoque e vendeu ${highStock.stats.recent_30} nos últimos 30 dias. Uma promoção ajuda a girar o estoque.`,
      metrics: { stock_quantity: highStock.stock_quantity, recent_30: highStock.stats.recent_30 },
      product: highStock,
      discount,
      title: `Aproveite: ${highStock.name} com ${discount}% off`,
      description: `Oferta especial enquanto durar o estoque: ${highStock.name} com ${discount}% de desconto!`,
    });
  }

  // Loja sem histórico: sempre há ao menos uma sugestão de partida.
  if (!opportunities.length && promotable.length) {
    const product = byPopularity(promotable)[0];
    const discount = discountFor(product, 10) || null;
    add({
      key: `starter:${product.id}`,
      type: "starter",
      goals: GOALS,
      score: 20,
      reason: `Ainda há poucos dados de vendas. Uma oferta simples com ${product.name} é um bom primeiro contato com a sua base de clientes.`,
      product,
      discount,
      title: `Oferta especial: ${product.name}`,
      description: `Aproveite ${product.name} com ${discount}% de desconto por tempo limitado!`,
    });
  }

  const g = normalizeGoal(goal);
  const excluded = new Set((excludeKeys || []).map(String));
  const ranked = opportunities
    .filter((o) => !excluded.has(o.key))
    .map((o) => ({ ...o, score: _round(o.score + (g !== "auto" && o.goals.includes(g) ? 40 : 0), 1), matches_goal: g === "auto" || o.goals.includes(g) }))
    .sort((a, b) => b.score - a.score);

  return { today, goal: g, products, segments, sales, recentProductIds: [...recentProductIds], opportunities: ranked };
};

/**
 * Escolhe até `limit` oportunidades variando tipo e produto principal (evita
 * três sugestões iguais com o mesmo item).
 */
const pickDiverse = (opportunities, limit = MAX_SUGGESTIONS) => {
  const chosen = [];
  const types = new Set();
  const productIds = new Set();
  for (const pass of [true, false]) {
    for (const o of opportunities) {
      if (chosen.length >= limit) break;
      if (chosen.includes(o)) continue;
      const productId = o.campaign.products[0]?.menu_item_id ?? o.campaign.combo?.items?.[0]?.menu_item_id;
      if (pass && (types.has(o.type) || productIds.has(productId))) continue;
      chosen.push(o);
      types.add(o.type);
      productIds.add(productId);
    }
  }
  return chosen;
};

module.exports = {
  GOALS,
  MAX_SUGGESTIONS,
  MIN_MARGIN,
  normalizeGoal,
  periodForHour,
  sendPeriodBeforePeak,
  maxDiscountForCost,
  loadInsightData,
  loadCosts: _loadCosts,
  buildInsights,
  pickDiverse,
};
