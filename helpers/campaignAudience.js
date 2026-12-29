// Público segmentado das campanhas (audience_type = 'segment').
//
// PURO: validação do filtro (campaigns.audience_filter) e classificação dos
// clientes em segmentos. As mesmas regras são usadas no envio, na prévia de
// contagem e no "Sugerir campanha" (campaignInsightsService), para que o número
// mostrado na sugestão seja o mesmo público que recebe a mensagem.
//
// Regra do produto: o "tipo de produto" (bebida, sobremesa…) é sempre INFERIDO
// (helpers/productRoles.js); não existe classificação manual de categorias.

const { ROLES } = require("./productRoles");
const birthday = require("./birthDate");

const SEGMENTS = ["new", "loyal", "at_risk", "lost", "high_ticket", "low_rating", "birthday_month", "birthday_week"];
// Dependem de clients.birth_date (opcional, preenchido pelo cliente/painel).
const BIRTHDAY_SEGMENTS = ["birthday_month", "birthday_week"];
const SEGMENT_LABELS = {
  new: "Clientes novos",
  loyal: "Clientes fiéis",
  at_risk: "Clientes em risco",
  lost: "Clientes perdidos",
  high_ticket: "Ticket alto",
  low_rating: "Deram nota baixa",
  birthday_month: "Aniversariantes do mês",
  birthday_week: "Aniversariantes da semana",
};
const DELIVERY_TYPES = ["delivery", "pickup"];
const MAX_IDS = 200;
const MAX_INT4 = 2147483647;

// Janelas usadas nos filtros (mesmas da análise do "Sugerir campanha").
const PREFERENCE_WINDOW_DAYS = 365; // "já pediu de…" e entrega/retirada
const LOW_RATING_WINDOW_DAYS = 120;
const LOW_RATING_MAX = 3;
const LOST_AFTER_DAYS = 90;
const NEW_WITHIN_DAYS = 30;
const HIGH_TICKET_MIN_SAMPLE = 8;

const _invalid = (message) => Object.assign(new Error(message), { status: 400 });

const _ids = (value, label, strict) => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    if (strict) throw _invalid(`${label}: envie uma lista de ids.`);
    return [];
  }
  const out = [];
  for (const raw of value) {
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0 || n > MAX_INT4) {
      if (strict) throw _invalid(`${label}: id inválido.`);
      continue;
    }
    if (!out.includes(n)) out.push(n);
  }
  if (out.length > MAX_IDS) {
    if (strict) throw _invalid(`${label}: no máximo ${MAX_IDS} itens.`);
    return out.slice(0, MAX_IDS);
  }
  return out;
};

const _optionalNumber = (value, label, { min, max, integer }, strict) => {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  const ok = Number.isFinite(n) && n >= min && n <= max && (!integer || Number.isInteger(n));
  if (!ok) {
    if (strict) throw _invalid(`${label}: valor inválido.`);
    return null;
  }
  return integer ? n : Math.round(n * 100) / 100;
};

const _optionalEnum = (value, allowed, label, strict) => {
  if (value === undefined || value === null || value === "") return null;
  if (allowed.includes(value)) return value;
  if (strict) throw _invalid(`${label}: valor inválido.`);
  return null;
};

/**
 * Normaliza o filtro do público. `strict` (criação/edição) lança 400 em
 * qualquer valor inválido; sem `strict` (leitura do banco, sugestão da IA)
 * descarta o que for inválido. Aceita objeto ou JSON em texto.
 * Retorna `null` quando não sobra nenhum critério.
 */
const normalizeAudienceFilter = (raw, { strict = false } = {}) => {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      if (strict) throw _invalid("Filtro do público inválido.");
      return null;
    }
  }
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    if (strict) throw _invalid("Filtro do público inválido.");
    return null;
  }

  const filter = {
    segment: _optionalEnum(value.segment, SEGMENTS, "Segmento", strict),
    category_ids: _ids(value.category_ids, "Categorias", strict),
    menu_item_ids: _ids(value.menu_item_ids, "Produtos", strict),
    product_role: _optionalEnum(value.product_role, ROLES, "Tipo de produto", strict),
    min_orders: _optionalNumber(value.min_orders, "Mínimo de pedidos", { min: 1, max: 10000, integer: true }, strict),
    min_avg_ticket: _optionalNumber(value.min_avg_ticket, "Ticket médio mínimo", { min: 0.01, max: 1000000 }, strict),
    delivery_type: _optionalEnum(value.delivery_type, DELIVERY_TYPES, "Entrega ou retirada", strict),
  };
  return hasCriteria(filter) ? filter : null;
};

const hasCriteria = (filter) =>
  Boolean(
    filter &&
      (filter.segment ||
        filter.category_ids?.length ||
        filter.menu_item_ids?.length ||
        filter.product_role ||
        filter.min_orders ||
        filter.min_avg_ticket ||
        filter.delivery_type),
  );

const hasProductPreference = (filter) =>
  Boolean(filter && (filter.category_ids?.length || filter.menu_item_ids?.length || filter.product_role));

// ─── Classificação ────────────────────────────────────────────────────────────
// Cliente = { order_count, days_since_last, days_since_first, span_days, avg_ticket }.

const _p75 = (values) => (values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length * 0.75)] : 0);

/**
 * Dados da base inteira de que a classificação depende (percentil do ticket)
 * e o dia de hoje no fuso da loja (aniversariantes).
 */
const segmentContext = (clients, { today } = {}) => {
  const tickets = (clients || []).filter((c) => Number(c.order_count) > 0).map((c) => Number(c.avg_ticket) || 0);
  return {
    highTicketThreshold: _p75(tickets),
    highTicketEnabled: tickets.length >= HIGH_TICKET_MIN_SAMPLE,
    today: today || birthday.todayBrazil(),
  };
};

const isBirthdaySegment = (segment) => BIRTHDAY_SEGMENTS.includes(segment);

/** Intervalo médio entre compras (dias) ou null com menos de 2 pedidos. */
const purchaseGap = (c) => {
  const n = Number(c.order_count);
  return n > 1 ? Number(c.span_days) / (n - 1) : null;
};

/** Fase do cliente (exclusiva): lost | new | at_risk | loyal | null. */
const lifecycleSegment = (c) => {
  const n = Number(c.order_count);
  if (!n) return null;
  const since = Number(c.days_since_last) || 0;
  const gap = purchaseGap(c);
  if (since > LOST_AFTER_DAYS) return "lost";
  if (n === 1 && Number(c.days_since_first) <= NEW_WITHIN_DAYS) return "new";
  if (n >= 2 && gap && since > Math.max(gap * 1.5, 14)) return "at_risk";
  if (n >= 3) return "loyal";
  return null;
};

const isHighTicket = (c, ctx) =>
  Boolean(ctx.highTicketEnabled && Number(c.order_count) >= 2 && Number(c.avg_ticket) >= ctx.highTicketThreshold);

/** O cliente pertence ao segmento? `lowRatingIds`: Set de clientes com nota baixa. */
const matchesSegment = (c, segment, ctx, lowRatingIds = new Set()) => {
  if (!segment) return true;
  if (segment === "high_ticket") return isHighTicket(c, ctx);
  if (segment === "low_rating") return lowRatingIds.has(Number(c.id));
  // Aniversariantes não dependem de ter pedido antes (cadastro já basta).
  if (segment === "birthday_month") return birthday.isBirthdayMonth(c.birth_date, ctx.today);
  if (segment === "birthday_week") return birthday.isBirthdayWeek(c.birth_date, ctx.today);
  return lifecycleSegment(c) === segment;
};

/** Aplica segmento + mínimos. As preferências de produto/entrega vêm do SQL. */
const matchesFilter = (c, filter, ctx, lowRatingIds) => {
  if (!matchesSegment(c, filter.segment, ctx, lowRatingIds)) return false;
  if (filter.min_orders && Number(c.order_count) < filter.min_orders) return false;
  if (filter.min_avg_ticket && !(Number(c.avg_ticket) >= filter.min_avg_ticket)) return false;
  return true;
};

module.exports = {
  SEGMENTS,
  SEGMENT_LABELS,
  BIRTHDAY_SEGMENTS,
  isBirthdaySegment,
  DELIVERY_TYPES,
  PREFERENCE_WINDOW_DAYS,
  LOW_RATING_WINDOW_DAYS,
  LOW_RATING_MAX,
  normalizeAudienceFilter,
  hasCriteria,
  hasProductPreference,
  segmentContext,
  purchaseGap,
  lifecycleSegment,
  isHighTicket,
  matchesSegment,
  matchesFilter,
};
