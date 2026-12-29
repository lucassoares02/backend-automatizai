// Atribuição de pedidos a campanhas e resultados por campanha.
// Regras puras em helpers/campaignAttribution.js.
//
// Banco (DB_CHANGES_NEEDED.md, "Atribuição e resultados de Campanhas"):
//   orders.campaign_id / campaign_attribution / campaign_discount e
//   campaigns.insight_type / suggestion_key. Tudo aqui tolera as colunas
//   ausentes: sem orders.campaign_id nada é gravado e os resultados usam só a
//   atribuição estimada (público + produto da campanha + janela).
const pool = require("../db");
const { columnExists } = require("../helpers/schema");
const rules = require("../helpers/campaignAttribution");
const insights = require("./campaignInsightsService");

const ORDER_EXCLUDED_STATUSES = ["6", "7", "10"];
const HISTORY_DAYS = 180;
const HISTORY_MAX_CAMPAIGNS = 40;
const ORDER_SCAN_LIMIT = 20000;

const attributionAvailable = async () =>
  (await columnExists("orders", "campaign_id"))
  && (await columnExists("orders", "campaign_attribution"))
  && (await columnExists("orders", "campaign_discount"));

// Fim da janela de atribuição (SQL): validade do desconto, no mínimo N dias após o envio.
const WINDOW_END_SQL = `GREATEST(COALESCE(ca.discount_valid_until, ca.fired_at), ca.fired_at + INTERVAL '${rules.ATTRIBUTION_WINDOW_DAYS} days')`;

const _hasSubscriptionItems = () => columnExists("order_items", "subscription_id");

// Combo da campanha (campaigns.promotion_id, opcional) para a atribuição.
const _comboSql = async () =>
  (await columnExists("campaigns", "promotion_id"))
    ? `(SELECT json_build_object('promotion_id', p.id, 'original_price', p.original_price, 'final_price', p.final_price)
          FROM promotions p WHERE p.id = ca.promotion_id) AS combo`
    : "NULL::json AS combo";

// ─── Atribuição na criação do pedido ────────────────────────────────────────

/**
 * Grava a campanha do pedido (pós-COMMIT, best-effort: nunca lança).
 * `campaignRef` = id do link da mensagem (?campanha=<id>), opcional.
 * Retorna { campaign_id, attribution, discount } ou null.
 */
const attributeOrder = async (orderId, { campaignRef = null } = {}) => {
  try {
    if (!(await attributionAvailable())) return null;
    const orderRes = await pool.query(
      "SELECT id, company_id, client_id, campaign_id FROM orders WHERE id = $1",
      [orderId],
    );
    const order = orderRes.rows[0];
    if (!order || order.campaign_id || !order.client_id) return null;

    const comboSql = await _comboSql();
    const candidatesRes = await pool.query(
      `SELECT ca.id, ${comboSql},
              EXTRACT(EPOCH FROM ca.fired_at)::float AS fired_epoch,
              (ca.discount_valid_until IS NULL OR ca.discount_valid_until >= NOW()) AS discount_active,
              (NOW() <= ${WINDOW_END_SQL}) AS link_active,
              COALESCE((
                SELECT json_agg(json_build_object('menu_item_id', cp.menu_item_id, 'price', cp.price, 'final_price', cp.final_price))
                  FROM campaign_products cp WHERE cp.campaign_id = ca.id
              ), '[]'::json) AS products
         FROM campaigns ca
         JOIN campaign_clients cc ON cc.campaign_id = ca.id AND cc.client_id = $2
        WHERE ca.company_id = $1
          AND ca.status IN ('running', 'sent')
          AND ca.fired_at IS NOT NULL AND ca.fired_at <= NOW()
          AND COALESCE(cc.status, '') <> 'failed'
          AND NOW() <= ${WINDOW_END_SQL}`,
      [order.company_id, order.client_id],
    );
    if (!candidatesRes.rows.length) return null;

    const subCol = (await _hasSubscriptionItems()) ? "subscription_id" : "NULL::int AS subscription_id";
    const linesRes = await pool.query(
      `SELECT menu_item_id, quantity, item_price, promotion_id, ${subCol}
         FROM order_items WHERE order_id = $1`,
      [orderId],
    );
    const picked = rules.pickAttribution({
      candidates: candidatesRes.rows,
      lines: linesRes.rows,
      campaignRef,
    });
    if (!picked) return null;

    await pool.query(
      `UPDATE orders
          SET campaign_id = $2, campaign_attribution = $3, campaign_discount = $4
        WHERE id = $1 AND campaign_id IS NULL`,
      [orderId, picked.campaign_id, picked.attribution, picked.discount],
    );
    return picked;
  } catch (err) {
    console.error(`[campaign-results] atribuição do pedido ${orderId} falhou: ${err.message}`);
    return null;
  }
};

// ─── Resultados ──────────────────────────────────────────────────────────────

const _loadCampaigns = async (companyId, { campaignIds = null, sinceDays = null } = {}) => {
  const params = [companyId];
  let filter = "";
  if (campaignIds) {
    params.push(campaignIds);
    filter += ` AND ca.id = ANY($${params.length}::int[])`;
  }
  if (sinceDays) filter += ` AND ca.fired_at >= NOW() - INTERVAL '${Number(sinceDays)} days'`;
  const hasInsight = await columnExists("campaigns", "insight_type");
  const hasFilter = await columnExists("campaigns", "audience_filter");
  const comboSql = await _comboSql();
  const res = await pool.query(
    `SELECT ca.id, ca.title, ca.status, ca.audience_type, ca.clients_count, ${comboSql},
            ${hasInsight ? "ca.insight_type" : "NULL::text AS insight_type"},
            ${hasFilter ? "ca.audience_filter" : "NULL::jsonb AS audience_filter"},
            EXTRACT(EPOCH FROM ca.fired_at)::float AS fired_epoch,
            EXTRACT(EPOCH FROM ca.discount_valid_until)::float AS discount_end_epoch,
            EXTRACT(EPOCH FROM ${WINDOW_END_SQL})::float AS window_end_epoch,
            (EXTRACT(EPOCH FROM (NOW() - ca.fired_at)) / 86400)::float AS days_since_fired,
            COALESCE((
              SELECT json_agg(json_build_object(
                'menu_item_id', cp.menu_item_id, 'name', mi.name, 'price', cp.price,
                'final_price', cp.final_price, 'discount_type', cp.discount_type, 'discount_value', cp.discount_value
              ) ORDER BY cp.id)
                FROM campaign_products cp
                LEFT JOIN menu_items mi ON mi.id = cp.menu_item_id
               WHERE cp.campaign_id = ca.id
            ), '[]'::json) AS products
       FROM campaigns ca
      WHERE ca.company_id = $1 AND ca.fired_at IS NOT NULL
        AND ca.status IN ('running', 'sent', 'failed')${filter}
      ORDER BY ca.fired_at DESC`,
    params,
  );
  return res.rows;
};

const _loadReachAndAudiences = async (ids) => {
  const [reachRes, audRes] = await Promise.all([
    pool.query(
      `SELECT campaign_id,
              COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status IN ('sent', 'responded'))::int AS sent,
              COUNT(*) FILTER (WHERE responded IS TRUE OR status = 'responded')::int AS responded
         FROM campaign_clients WHERE campaign_id = ANY($1::int[])
        GROUP BY campaign_id`,
      [ids],
    ),
    pool.query(
      `SELECT campaign_id, client_id FROM campaign_clients
        WHERE campaign_id = ANY($1::int[]) AND COALESCE(status, '') <> 'failed'`,
      [ids],
    ),
  ]);
  const reach = new Map(reachRes.rows.map((r) => [Number(r.campaign_id), r]));
  const audiences = new Map();
  for (const r of audRes.rows) {
    const set = audiences.get(Number(r.campaign_id)) || new Set();
    set.add(Number(r.client_id));
    audiences.set(Number(r.campaign_id), set);
  }
  return { reach, audiences };
};

const _loadOrders = async (companyId, ids) => {
  const hasAttribution = await attributionAvailable();
  const subCol = (await _hasSubscriptionItems()) ? "oi.subscription_id" : "NULL";
  const explicitCols = hasAttribution
    ? "o.campaign_id, o.campaign_attribution, o.campaign_discount::float AS campaign_discount"
    : "NULL::int AS campaign_id, NULL::text AS campaign_attribution, NULL::float AS campaign_discount";
  const res = await pool.query(
    `SELECT o.id, o.client_id, o.total::float AS total,
            EXTRACT(EPOCH FROM o.created_at)::float AS created_epoch,
            ${explicitCols},
            COALESCE(json_agg(json_build_object(
              'menu_item_id', oi.menu_item_id, 'item_name', oi.item_name, 'quantity', oi.quantity,
              'item_price', oi.item_price, 'subtotal', oi.subtotal,
              'promotion_id', oi.promotion_id, 'subscription_id', ${subCol}
            )) FILTER (WHERE oi.id IS NOT NULL), '[]'::json) AS items
       FROM orders o
       LEFT JOIN order_items oi ON oi.order_id = o.id
      WHERE o.company_id = $1
        AND COALESCE(o.status::text, '') <> ALL($3::text[])
        AND o.created_at >= (SELECT MIN(fired_at) FROM campaigns WHERE id = ANY($2::int[]))
        AND (
          o.client_id IN (SELECT client_id FROM campaign_clients WHERE campaign_id = ANY($2::int[]))
          ${hasAttribution ? "OR o.campaign_id = ANY($2::int[])" : ""}
        )
      GROUP BY o.id
      ORDER BY o.created_at ASC
      LIMIT ${ORDER_SCAN_LIMIT}`,
    [companyId, ids, ORDER_EXCLUDED_STATUSES],
  );
  // Pedidos já atribuídos a campanhas fora desta lista não podem virar "estimados".
  if (hasAttribution) {
    const idSet = new Set(ids.map(Number));
    return res.rows.filter((o) => o.campaign_id == null || idSet.has(Number(o.campaign_id)));
  }
  return res.rows;
};

/**
 * Resultados das campanhas disparadas da empresa (todas ou `campaignIds`).
 * Retorna { campaigns (linhas carregadas), results: Map(id -> resultado) }.
 */
const loadResults = async (companyId, opts = {}) => {
  const campaigns = await _loadCampaigns(companyId, opts);
  if (!campaigns.length) return { campaigns, results: new Map() };
  const ids = campaigns.map((c) => Number(c.id));
  const [{ reach, audiences }, orders] = await Promise.all([_loadReachAndAudiences(ids), _loadOrders(companyId, ids)]);
  const costs = orders.length
    ? await insights.loadCosts(companyId).catch((e) => {
        console.error(`[campaign-results] custos da ficha técnica indisponíveis: ${e.message}`);
        return new Map();
      })
    : new Map();
  const results = rules.computeCampaignResults({ campaigns, reach, audiences, orders, costs });
  return { campaigns, results };
};

/** Mapa id -> resultado para a listagem (nunca lança: lista sem resultados). */
const resultsByCompany = async (companyId) => {
  try {
    return (await loadResults(companyId)).results;
  } catch (err) {
    console.error(`[campaign-results] resultados da empresa ${companyId} indisponíveis: ${err.message}`);
    return new Map();
  }
};

/**
 * Resultado detalhado de uma campanha. Lança 404 (não existe nesta empresa)
 * ou 409 (ainda não foi enviada).
 */
const getCampaignResults = async (campaignId, companyId) => {
  const cur = await pool.query("SELECT fired_at FROM campaigns WHERE id = $1 AND company_id = $2", [campaignId, companyId]);
  if (!cur.rows[0]) throw Object.assign(new Error("Campanha não encontrada."), { status: 404 });
  if (!cur.rows[0].fired_at) {
    throw Object.assign(new Error("Os resultados aparecem depois que a campanha é enviada."), { status: 409 });
  }
  const { results } = await loadResults(companyId, { campaignIds: [Number(campaignId)] });
  const result = results.get(Number(campaignId));
  if (!result) throw Object.assign(new Error("Os resultados aparecem depois que a campanha é enviada."), { status: 409 });
  return {
    ...result,
    attribution_window_days: rules.ATTRIBUTION_WINDOW_DAYS,
    attribution_saved: await attributionAvailable(),
  };
};

// ─── Histórico para o "Sugerir campanha" ─────────────────────────────────────

const _discountPercent = (products) => {
  const list = (products || []).filter((p) => Number(p.price) > 0);
  if (!list.length) return null;
  const avg = list.reduce((s, p) => s + (1 - Number(p.final_price) / Number(p.price)), 0) / list.length;
  return Math.round(avg * 1000) / 10;
};

/**
 * Desempenho das campanhas dos últimos 180 dias (com pelo menos 1 dia de
 * envio, para não julgar campanha que acabou de sair). Nunca lança.
 */
const performanceHistory = async (companyId) => {
  try {
    const { campaigns, results } = await loadResults(companyId, { sinceDays: HISTORY_DAYS });
    const entries = campaigns
      .filter((c) => c.status === "sent" && Number(c.days_since_fired) >= 1)
      .slice(0, HISTORY_MAX_CAMPAIGNS)
      .map((c) => {
        const r = results.get(Number(c.id));
        return {
          campaign_id: Number(c.id),
          title: c.title,
          insight_type: c.insight_type || null,
          audience_type: c.audience_type,
          segment: c.audience_type === "segment" ? c.audience_filter?.segment || null : null,
          product_ids: (c.products || []).map((p) => Number(p.menu_item_id)),
          discount_percent: _discountPercent(c.products),
          days_since_fired: Math.round(Number(c.days_since_fired)),
          reached: r.reached,
          orders: r.orders,
          buyers: r.buyers,
          revenue: r.revenue,
          conversion_rate: r.conversion_rate,
          discount_given: r.discount_given,
          roi: r.roi,
        };
      });
    return { ...rules.summarizeHistory(entries), campaigns: entries.slice(0, 20) };
  } catch (err) {
    console.error(`[campaign-results] histórico da empresa ${companyId} indisponível: ${err.message}`);
    return null;
  }
};

module.exports = {
  attributionAvailable,
  attributeOrder,
  loadResults,
  resultsByCompany,
  getCampaignResults,
  performanceHistory,
};
