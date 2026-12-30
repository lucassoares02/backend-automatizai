const pool = require("../db");

// Visão geral das empresas para o admin do sistema (somente leitura):
// faturamento e quantidade de pedidos de TODAS as lojas, com detalhe por loja.
//
// Regras de valores:
// - Status atual = orders.status (coluna inteira, sempre preenchida). Pedidos
//   sem status caem em 1 (Aguardando).
// - Faturamento/pedidos válidos excluem cancelados (6), rejeitados (7) e os que
//   ainda aguardam o pagamento online (10) — esses não viraram venda.
// - Período [from, to] em datas inclusivas (YYYY-MM-DD) sobre created_at. Sem
//   datas = todo o histórico.

const STATUS = "COALESCE(o.status, 1)";
const VALID = `${STATUS} NOT IN (6, 7, 10)`;
const CANCELLED = `${STATUS} IN (6, 7)`;
const AWAITING_PAYMENT = `${STATUS} = 10`;
const COMPLETED = `${STATUS} IN (5, 9)`;

const _DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isValidDate = (s) => {
  if (typeof s !== "string" || !_DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

const _error = (code, message) => Object.assign(new Error(message), { code });

// Normaliza o período. Os dois vazios = todo o histórico; só um informado ou
// datas inválidas/invertidas → INVALID_RANGE.
const normalizeRange = (from, to) => {
  const hasFrom = from !== undefined && from !== null && from !== "";
  const hasTo = to !== undefined && to !== null && to !== "";
  if (!hasFrom && !hasTo) return { from: null, to: null };
  if (!hasFrom || !hasTo || !isValidDate(from) || !isValidDate(to) || from > to) {
    throw _error("INVALID_RANGE", "Período inválido");
  }
  return { from, to };
};

// Filtro de período parametrizado a partir do índice informado ($n, $n+1).
const _periodSql = (range, alias, firstIndex) =>
  range.from
    ? `AND ${alias}.created_at::date BETWEEN $${firstIndex}::date AND $${firstIndex + 1}::date`
    : "";
const _periodParams = (range) => (range.from ? [range.from, range.to] : []);

const _num = (v) => Number(v) || 0;

// Coordenada válida (finita, dentro do globo e diferente de 0,0) ou null.
const _coord = (v, limit) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && Math.abs(n) <= limit ? n : null;
};

// Localização do endereço principal da loja (null quando sem coordenadas).
const _location = (r) => {
  const latitude = _coord(r.latitude, 90);
  const longitude = _coord(r.longitude, 180);
  if (latitude === null || longitude === null || (latitude === 0 && longitude === 0)) return null;
  return {
    latitude,
    longitude,
    street: r.street || null,
    number: r.number || null,
    neighborhood: r.neighborhood || null,
    city: r.city || null,
    state: r.state || null,
  };
};

/**
 * Lista todas as empresas com os números do período.
 * Retorna { range, totals, companies[] } (ordenado por faturamento desc).
 */
const listCompanies = async ({ from, to } = {}, db = pool) => {
  const range = normalizeRange(from, to);
  const result = await db.query(
    `WITH period AS (
       SELECT o.company_id,
              COUNT(*) FILTER (WHERE ${VALID})::int                          AS orders,
              COALESCE(SUM(o.total) FILTER (WHERE ${VALID}), 0)::float        AS revenue,
              COALESCE(SUM(o.total) FILTER (WHERE ${VALID}
                         AND o.payment_status = 'paid'), 0)::float             AS online_revenue,
              COUNT(*) FILTER (WHERE ${CANCELLED})::int                      AS cancelled,
              COUNT(*) FILTER (WHERE ${AWAITING_PAYMENT})::int               AS awaiting_payment,
              COUNT(*)::int                                                  AS total_all
         FROM orders o
        WHERE o.company_id IS NOT NULL ${_periodSql(range, "o", 1)}
        GROUP BY o.company_id
     ),
     lifetime AS (
       SELECT o.company_id,
              MAX(o.created_at)                                              AS last_order_at,
              MIN(o.created_at)                                              AS first_order_at
         FROM orders o
        WHERE o.company_id IS NOT NULL
        GROUP BY o.company_id
     ),
     users AS (
       SELECT company_id, COUNT(*)::int AS users_count
         FROM user_companies
        GROUP BY company_id
     )
     SELECT c.id, c.name, c.business_segment, c.slug, c.logo_url,
            c.status AS active, c.onboarding_completed_at,
            COALESCE(u.users_count, 0)        AS users_count,
            COALESCE(p.orders, 0)             AS orders,
            COALESCE(p.revenue, 0)            AS revenue,
            COALESCE(p.online_revenue, 0)     AS online_revenue,
            COALESCE(p.cancelled, 0)          AS cancelled,
            COALESCE(p.awaiting_payment, 0)   AS awaiting_payment,
            COALESCE(p.total_all, 0)          AS total_all,
            l.first_order_at, l.last_order_at,
            ca.latitude, ca.longitude, ca.street, ca.number,
            ca.neighborhood, ca.city, ca.state
       FROM companies c
       LEFT JOIN period p   ON p.company_id = c.id
       LEFT JOIN lifetime l ON l.company_id = c.id
       LEFT JOIN users u    ON u.company_id = c.id
       -- Endereço principal (para o mapa de empresas): o marcado como
       -- principal; sem ele, o mais recente com coordenadas.
       LEFT JOIN LATERAL (
         SELECT a.latitude::float AS latitude, a.longitude::float AS longitude,
                a.street, a.number, a.neighborhood, a.city, a.state
           FROM company_addresses a
          WHERE a.company_id = c.id
          ORDER BY (a.latitude IS NOT NULL AND a.longitude IS NOT NULL) DESC,
                   a.is_main DESC NULLS LAST, a.id DESC
          LIMIT 1
       ) ca ON TRUE
      ORDER BY COALESCE(p.revenue, 0) DESC, COALESCE(p.orders, 0) DESC,
               c.name ASC NULLS LAST, c.id ASC`,
    _periodParams(range),
  );

  const companies = result.rows.map((r) => {
    const orders = _num(r.orders);
    const revenue = _num(r.revenue);
    return {
      id: r.id,
      name: r.name,
      business_segment: r.business_segment,
      slug: r.slug,
      logo_url: r.logo_url,
      active: r.active !== false,
      onboarding_completed_at: r.onboarding_completed_at,
      users_count: _num(r.users_count),
      orders,
      revenue,
      avg_ticket: orders > 0 ? revenue / orders : 0,
      online_revenue: _num(r.online_revenue),
      cancelled: _num(r.cancelled),
      awaiting_payment: _num(r.awaiting_payment),
      total_all: _num(r.total_all),
      first_order_at: r.first_order_at,
      last_order_at: r.last_order_at,
      location: _location(r),
    };
  });

  const totals = companies.reduce(
    (acc, c) => {
      acc.orders += c.orders;
      acc.revenue += c.revenue;
      acc.online_revenue += c.online_revenue;
      acc.cancelled += c.cancelled;
      acc.awaiting_payment += c.awaiting_payment;
      if (c.orders > 0) acc.companies_with_orders += 1;
      return acc;
    },
    {
      companies: companies.length,
      companies_with_orders: 0,
      orders: 0,
      revenue: 0,
      online_revenue: 0,
      cancelled: 0,
      awaiting_payment: 0,
    },
  );
  totals.avg_ticket = totals.orders > 0 ? totals.revenue / totals.orders : 0;

  return { range, totals, companies };
};

const RECENT_ORDERS_LIMIT = 50;
const TOP_PRODUCTS_LIMIT = 10;

/**
 * Detalhe da operação de uma empresa no período.
 * Lança STORE_NOT_FOUND se a empresa não existe.
 */
const getCompanyDetail = async (companyId, { from, to } = {}, db = pool) => {
  const range = normalizeRange(from, to);
  const id = Number(companyId);
  const pp = _periodParams(range);
  const period = (alias) => _periodSql(range, alias, 2);

  const companyRes = await db.query(
    `SELECT id, name, business_segment, slug, uuid, phone, logo_url,
            status AS active, manual_open, onboarding_completed_at,
            accepts_delivery, accepts_pickup, accepts_scheduling,
            pagarme_recipient_status, pagarme_charges_enabled,
            pagarme_pix_enabled, pagarme_card_enabled,
            ifood_merchant_name
       FROM companies WHERE id = $1`,
    [id],
  );
  const company = companyRes.rows[0];
  if (!company) throw _error("STORE_NOT_FOUND", "Loja não encontrada");

  // Série diária só faz sentido com período definido; sem período, agrupa por mês.
  const chartSql = range.from
    ? `SELECT to_char(d::date, 'YYYY-MM-DD') AS bucket,
              COALESCE(SUM(o.total) FILTER (WHERE ${VALID}), 0)::float AS revenue,
              COUNT(o.id) FILTER (WHERE ${VALID})::int                 AS orders
         FROM generate_series($2::date, $3::date, '1 day') d
         LEFT JOIN orders o ON o.company_id = $1 AND o.created_at::date = d::date
        GROUP BY d::date
        ORDER BY d::date`
    : `SELECT to_char(date_trunc('month', o.created_at), 'YYYY-MM') AS bucket,
              COALESCE(SUM(o.total) FILTER (WHERE ${VALID}), 0)::float AS revenue,
              COUNT(o.id) FILTER (WHERE ${VALID})::int                 AS orders
         FROM orders o
        WHERE o.company_id = $1
        GROUP BY 1
        ORDER BY 1`;

  const [
    summaryRes,
    lifetimeRes,
    chartRes,
    statusRes,
    paymentRes,
    sourceRes,
    productsRes,
    ordersRes,
    usersRes,
    catalogRes,
  ] = await Promise.all([
    db.query(
      `SELECT
         COUNT(*) FILTER (WHERE ${VALID})::int                                   AS orders,
         COALESCE(SUM(o.total) FILTER (WHERE ${VALID}), 0)::float                 AS revenue,
         COALESCE(SUM(o.total) FILTER (WHERE ${VALID} AND o.payment_status = 'paid'), 0)::float AS online_revenue,
         COALESCE(SUM(o.delivery_fee) FILTER (WHERE ${VALID}), 0)::float          AS delivery_fees,
         COALESCE(SUM(COALESCE(o.discount, 0) + COALESCE(o.coupon_discount, 0))
                  FILTER (WHERE ${VALID}), 0)::float                              AS discounts,
         COUNT(*) FILTER (WHERE ${COMPLETED})::int                               AS completed,
         COUNT(*) FILTER (WHERE ${CANCELLED})::int                               AS cancelled,
         COUNT(*) FILTER (WHERE ${AWAITING_PAYMENT})::int                        AS awaiting_payment,
         COALESCE(SUM(o.total) FILTER (WHERE ${AWAITING_PAYMENT}), 0)::float      AS awaiting_payment_amount,
         COUNT(*) FILTER (WHERE ${VALID} AND o.delivery_type IS FALSE)::int       AS pickup_count,
         COUNT(*) FILTER (WHERE ${VALID} AND o.delivery_type IS DISTINCT FROM FALSE)::int AS delivery_count,
         COUNT(*) FILTER (WHERE ${VALID} AND o.closed_by_ai IS TRUE)::int         AS ai_orders,
         COUNT(DISTINCT o.client_id) FILTER (WHERE ${VALID})::int                AS unique_clients,
         COUNT(*)::int                                                           AS total_all
       FROM orders o
       WHERE o.company_id = $1 ${period("o")}`,
      [id, ...pp],
    ),
    db.query(
      `SELECT COUNT(*) FILTER (WHERE ${VALID})::int                    AS orders,
              COALESCE(SUM(o.total) FILTER (WHERE ${VALID}), 0)::float  AS revenue,
              MIN(o.created_at) AS first_order_at,
              MAX(o.created_at) AS last_order_at
         FROM orders o
        WHERE o.company_id = $1`,
      [id],
    ),
    db.query(chartSql, [id, ...pp]),
    db.query(
      `SELECT ${STATUS} AS status, COUNT(*)::int AS count,
              COALESCE(SUM(o.total), 0)::float AS amount
         FROM orders o
        WHERE o.company_id = $1 ${period("o")}
        GROUP BY 1
        ORDER BY count DESC`,
      [id, ...pp],
    ),
    // Forma de pagamento: online (Pix/cartão) ou a forma cadastrada pela loja.
    db.query(
      `SELECT CASE
                WHEN o.online_payment_method = 'pix'  THEN 'Pix online'
                WHEN o.online_payment_method = 'card' THEN 'Cartão online'
                ELSE COALESCE(NULLIF(TRIM(pm.label), ''), 'Não informado')
              END AS label,
              COUNT(*)::int AS count,
              COALESCE(SUM(o.total), 0)::float AS revenue
         FROM orders o
         LEFT JOIN payment_methods pm ON pm.id = o.payment_method_id
        WHERE o.company_id = $1 AND ${VALID} ${period("o")}
        GROUP BY 1
        ORDER BY revenue DESC, count DESC`,
      [id, ...pp],
    ),
    db.query(
      `SELECT COALESCE(NULLIF(TRIM(o.source), ''), 'cardapio') AS source,
              COUNT(*)::int AS count,
              COALESCE(SUM(o.total), 0)::float AS revenue
         FROM orders o
        WHERE o.company_id = $1 AND ${VALID} ${period("o")}
        GROUP BY 1
        ORDER BY count DESC`,
      [id, ...pp],
    ),
    db.query(
      `SELECT COALESCE(oi.menu_item_id, 0) AS id,
              COALESCE(MAX(mi.name), MAX(oi.item_name), 'Item') AS name,
              SUM(oi.quantity)::int                AS quantity,
              COALESCE(SUM(oi.subtotal), 0)::float AS revenue
         FROM order_items oi
         JOIN orders o ON o.id = oi.order_id
         LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id
        WHERE o.company_id = $1 AND ${VALID} ${period("o")}
        GROUP BY COALESCE(oi.menu_item_id, 0), CASE WHEN oi.menu_item_id IS NULL THEN oi.item_name END
        ORDER BY revenue DESC, quantity DESC
        LIMIT ${TOP_PRODUCTS_LIMIT}`,
      [id, ...pp],
    ),
    db.query(
      `SELECT o.id, o.tag, ${STATUS} AS status, o.total::float AS total,
              o.created_at, o.payment_status, o.online_payment_method,
              CASE WHEN o.delivery_type IS FALSE THEN 'pickup' ELSE 'delivery' END AS delivery_type,
              c.name AS client_name
         FROM orders o
         LEFT JOIN clients c ON c.id = o.client_id
        WHERE o.company_id = $1 ${period("o")}
        ORDER BY o.created_at DESC
        LIMIT ${RECENT_ORDERS_LIMIT}`,
      [id, ...pp],
    ),
    db.query(
      `SELECT u.id, u.name, u.email, u.phone, uc.created_at AS linked_at
         FROM user_companies uc
         JOIN users u ON u.id = uc.user_id
        WHERE uc.company_id = $1
        ORDER BY u.name ASC NULLS LAST, u.id ASC`,
      [id],
    ),
    db.query(
      `SELECT
         (SELECT COUNT(*)::int FROM menu_items WHERE company_id = $1 AND deleted_at IS NULL) AS menu_items,
         (SELECT COUNT(*)::int FROM clients WHERE company_id = $1)                          AS clients,
         (SELECT COUNT(*)::int FROM connections WHERE company_id = $1)                      AS connections,
         (SELECT COUNT(*)::int FROM connections WHERE company_id = $1
                                              AND lower(COALESCE(status, '')) = 'open')     AS connections_open`,
      [id],
    ),
  ]);

  const s = summaryRes.rows[0] || {};
  const orders = _num(s.orders);
  const revenue = _num(s.revenue);
  const totalAll = _num(s.total_all);
  const cancelled = _num(s.cancelled);
  const l = lifetimeRes.rows[0] || {};

  return {
    range,
    chart_granularity: range.from ? "day" : "month",
    company: { ...company, active: company.active !== false },
    summary: {
      orders,
      revenue,
      avg_ticket: orders > 0 ? revenue / orders : 0,
      online_revenue: _num(s.online_revenue),
      offline_revenue: Math.max(0, revenue - _num(s.online_revenue)),
      delivery_fees: _num(s.delivery_fees),
      discounts: _num(s.discounts),
      completed: _num(s.completed),
      cancelled,
      cancellation_rate: totalAll > 0 ? (cancelled / totalAll) * 100 : 0,
      awaiting_payment: _num(s.awaiting_payment),
      awaiting_payment_amount: _num(s.awaiting_payment_amount),
      delivery_count: _num(s.delivery_count),
      pickup_count: _num(s.pickup_count),
      ai_orders: _num(s.ai_orders),
      unique_clients: _num(s.unique_clients),
      total_all: totalAll,
    },
    lifetime: {
      orders: _num(l.orders),
      revenue: _num(l.revenue),
      first_order_at: l.first_order_at || null,
      last_order_at: l.last_order_at || null,
    },
    sales_chart: chartRes.rows.map((r) => ({
      bucket: r.bucket,
      revenue: _num(r.revenue),
      orders: _num(r.orders),
    })),
    status_breakdown: statusRes.rows.map((r) => ({
      status: _num(r.status),
      count: _num(r.count),
      amount: _num(r.amount),
    })),
    payment_breakdown: paymentRes.rows.map((r) => ({
      label: r.label,
      count: _num(r.count),
      revenue: _num(r.revenue),
    })),
    source_breakdown: sourceRes.rows.map((r) => ({
      source: r.source,
      count: _num(r.count),
      revenue: _num(r.revenue),
    })),
    top_products: productsRes.rows.map((r) => ({
      id: _num(r.id) || null,
      name: r.name,
      quantity: _num(r.quantity),
      revenue: _num(r.revenue),
    })),
    recent_orders: ordersRes.rows.map((r) => ({ ...r, status: _num(r.status), total: _num(r.total) })),
    recent_orders_limit: RECENT_ORDERS_LIMIT,
    users: usersRes.rows,
    catalog: catalogRes.rows[0] || {},
  };
};

module.exports = { listCompanies, getCompanyDetail, normalizeRange, isValidDate, _location };
