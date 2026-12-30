const pool = require("../db");
const msgVars = require("../helpers/messageVariables");
const { n8nUrlWebhook } = require("./evolutionService");
const { assertIdsBelongToCompany } = require("../helpers/tenantOwnership");
const { mimeFromUrl } = require("../helpers/imageMime");
const { columnExists, tableExists } = require("../helpers/schema");
const audienceRules = require("../helpers/campaignAudience");
const { inferProductRole } = require("../helpers/productRoles");
const campaignResults = require("./campaignResultsService");
const comboRules = require("../helpers/campaignCombo");

// Webhook do n8n que roda a campanha (IA dispara as mensagens no WhatsApp).
const WEBHOOK_PATH = "alerta-promo";
const FETCH_TIMEOUT_MS = 15000;
const WEBHOOK_AUTH_USER = process.env.WEBHOOK_N8N_USER;
const WEBHOOK_AUTH_PASS = process.env.WEBHOOK_N8N_PASS;
const WEBHOOK_AUTH_HEADER = `Basic ${Buffer.from(`${WEBHOOK_AUTH_USER}:${WEBHOOK_AUTH_PASS}`).toString("base64")}`;

const AUDIENCE_TYPES = ["all", "selected", "top_recurrence", "inactive", "segment"];
// Pedidos cancelados/recusados/aguardando pagamento não contam no histórico do cliente.
const ORDER_EXCLUDED_STATUSES = ["6", "7", "10"];
const SEGMENT_SCAN_LIMIT = 20000;
const SCHEDULE_TYPES = ["now", "scheduled"];
const PERIODS = ["morning", "afternoon", "evening"];

// ─── Helpers ────────────────────────────────────────────────────────────────

const _num = (v, def = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};


// Normaliza o telefone para o padrão do Brasil (só dígitos, com DDI 55 na frente).
// Se já vier com o 55 (DDI + DDD + número = 12/13 dígitos) mantém; caso contrário prefixa.
// A checagem de comprimento evita confundir o DDD 55 (ex.: Santa Maria/RS) com o DDI.
const _normalizeBrazilPhone = (raw) => {
  const digits = String(raw ?? "").replace(/\D/g, "");
  if (!digits) return null;
  if (digits.startsWith("55") && digits.length >= 12) return digits;
  return `55${digits}`;
};

// Janela de validade do desconto no carrinho. Recebe 'yyyy-MM-dd' opcional;
// default = fim do dia da data agendada (ou de hoje, quando 'Agora').
//
// IMPORTANTE (fuso): a coluna `discount_valid_until` é TIMESTAMP (sem fuso) e a
// comparação de validade usa `NOW()` (timestamptz). Sem um offset explícito,
// "23:59:59" seria interpretado no fuso da SESSÃO do Postgres — que em produção
// roda em UTC — fazendo o desconto expirar às 20:59:59 de Brasília (3h cedo).
// Por isso gravamos sempre com o offset de Brasília (BRT, UTC-3). Assim o instante
// armazenado fica correto independentemente do fuso do servidor/sessão.
const _computeValidUntil = (validUntil, scheduledDate) => {
  const base = validUntil || scheduledDate;
  // "Hoje" também precisa ser o dia de Brasília: perto da meia-noite, o dia do
  // servidor em UTC já virou e escolheria a data errada.
  const day = base ? String(base).slice(0, 10) : _brazilNow().date;
  return `${day} 23:59:59${BRT_UTC_OFFSET}`;
};

// Calcula o preço final a partir do desconto (percentual ou fixo). Nunca negativo.
const _finalPrice = (price, discountType, discountValue) => {
  const p = _num(price);
  const d = _num(discountValue);
  const final = discountType === "fixed" ? p - d : p * (1 - d / 100);
  return Number(Math.max(0, final).toFixed(2));
};

// Resolve os produtos com preço autoritativo do banco (restrito à empresa).
const _buildProducts = async (companyId, products) => {
  const list = Array.isArray(products) ? products : [];
  const ids = [...new Set(list.map((p) => Number(p.menu_item_id)).filter(Boolean))];
  if (!ids.length) return [];
  const res = await pool.query("SELECT id, name, price FROM menu_items WHERE company_id = $1 AND id = ANY($2::int[])", [companyId, ids]);
  const byId = new Map(res.rows.map((r) => [r.id, r]));
  const out = [];
  for (const p of list) {
    const product = byId.get(Number(p.menu_item_id));
    if (!product) continue;
    const discountType = p.discount_type === "fixed" ? "fixed" : "percent";
    const discountValue = _num(p.discount_value);
    const price = _num(product.price);
    out.push({
      menu_item_id: product.id,
      name: product.name,
      discount_type: discountType,
      discount_value: discountValue,
      price,
      final_price: _finalPrice(price, discountType, discountValue),
    });
  }
  return out;
};

// ─── Combo da campanha ("leve X + Y por R$ Z") ─────────────────────────────────
// Reaproveita os combos de Promoções (promotions/promotion_items): o pedido
// público já precifica combos no servidor. campaigns.promotion_id liga o combo
// exclusivo à campanha; ele só aparece no cardápio e só vale no pedido
// enquanto o desconto da campanha estiver ativo (comboGateSql).
const comboAvailable = () => columnExists("campaigns", "promotion_id");

const _comboUnavailable = () =>
  Object.assign(new Error("Combo em campanha ainda não está disponível nesta conta: falta uma atualização do banco de dados."), {
    status: 503,
    code: "SCHEMA_OUTDATED",
  });

// Preço do combo pelos preços do cardápio (restrito à empresa). Serviços e
// itens excluídos não entram (não vão para o carrinho).
const _buildCombo = async (companyId, raw) => {
  const combo = comboRules.normalizeComboInput(raw, { strict: true });
  if (!combo) return null;
  const serviceFilter = (await columnExists("menu_items", "item_type")) ? "AND COALESCE(item_type, '') <> 'service'" : "";
  const res = await pool.query(
    `SELECT id, price FROM menu_items
      WHERE company_id = $1 AND id = ANY($2::int[]) AND deleted_at IS NULL ${serviceFilter}`,
    [companyId, combo.items.map((i) => i.menu_item_id)],
  );
  return comboRules.priceCombo(combo, new Map(res.rows.map((r) => [Number(r.id), Number(r.price)])));
};

// Grava (ou atualiza) o combo em promotions dentro da transação `db`.
const _saveComboPromotion = async (db, { companyId, promotionId, title, description, imageUrl, combo }) => {
  const name = String(title || "Combo da campanha").slice(0, 255);
  let id = promotionId ? Number(promotionId) : null;
  if (id) {
    const upd = await db.query(
      `UPDATE promotions
          SET name = $3, description = $4, image_url = $5, original_price = $6,
              discount_percent = $7, final_price = $8, active = true, updated_at = NOW()
        WHERE id = $1 AND company_id = $2
        RETURNING id`,
      [id, companyId, name, description || null, imageUrl || null, combo.original_price, combo.discount_percent, combo.final_price],
    );
    if (!upd.rows[0]) id = null;
    else await db.query("DELETE FROM promotion_items WHERE promotion_id = $1", [id]);
  }
  if (!id) {
    const ins = await db.query(
      `INSERT INTO promotions (company_id, name, description, image_url, active, original_price, discount_percent, final_price)
       VALUES ($1,$2,$3,$4,true,$5,$6,$7) RETURNING id`,
      [companyId, name, description || null, imageUrl || null, combo.original_price, combo.discount_percent, combo.final_price],
    );
    id = ins.rows[0].id;
  }
  for (const it of combo.items) {
    await db.query("INSERT INTO promotion_items (promotion_id, menu_item_id, quantity) VALUES ($1,$2,$3)", [id, it.menu_item_id, it.quantity]);
  }
  return id;
};

// Combo desligado da campanha (removido na edição ou campanha excluída): o
// combo continua em Promoções para o histórico de pedidos, mas inativo.
const _deactivatePromotion = (db, promotionId, companyId) =>
  promotionId
    ? db.query("UPDATE promotions SET active = false, updated_at = NOW() WHERE id = $1 AND company_id = $2", [promotionId, companyId])
    : null;

/**
 * Trecho SQL (começa com " AND") que esconde combos de campanha fora da
 * validade do desconto. `alias` = alias da tabela promotions. Vazio sem a coluna.
 */
const comboGateSql = async (alias = "p") => {
  if (!(await comboAvailable())) return "";
  return ` AND (
    NOT EXISTS (SELECT 1 FROM campaigns gca WHERE gca.promotion_id = ${alias}.id)
    OR EXISTS (
      SELECT 1 FROM campaigns gca
       WHERE gca.promotion_id = ${alias}.id
         AND gca.status IN ('running', 'sent')
         AND (gca.discount_valid_until IS NULL OR gca.discount_valid_until >= NOW())
    )
  )`;
};

// Combo da campanha para leitura (detalhe, listagem, disparo).
const _comboSelectSql = async (alias = "ca") =>
  (await comboAvailable())
    ? `(SELECT json_build_object(
          'promotion_id', p.id, 'name', p.name, 'active', p.active,
          'original_price', p.original_price, 'final_price', p.final_price, 'discount_percent', p.discount_percent,
          'items', COALESCE((
            SELECT json_agg(json_build_object(
              'menu_item_id', pi.menu_item_id, 'quantity', pi.quantity, 'name', mi.name,
              'image_url', mi.image_url, 'price', mi.price
            ) ORDER BY pi.id)
              FROM promotion_items pi JOIN menu_items mi ON mi.id = pi.menu_item_id
             WHERE pi.promotion_id = p.id
          ), '[]'::json))
         FROM promotions p WHERE p.id = ${alias}.promotion_id AND p.company_id = ${alias}.company_id) AS combo`
    : "NULL::json AS combo";

// ─── Resolução de público ─────────────────────────────────────────────────────

const _httpError = (message, status, extra = {}) => Object.assign(new Error(message), { status, ...extra });

// O público "Segmento" grava os filtros em campaigns.audience_filter (JSONB).
// Sem a coluna (migration pendente), a prévia funciona, mas salvar recusa com 503.
const segmentAudienceAvailable = () => columnExists("campaigns", "audience_filter");

// Clientes desativados ou que pediram para não receber campanhas nunca entram
// no público. Tolera colunas ausentes (bancos antigos).
const _eligibleClientsSql = async (alias = "c") => {
  const conds = [];
  if (await columnExists("clients", "deactivated_at")) conds.push(`${alias}.deactivated_at IS NULL`);
  if (await columnExists("clients", "campaign_opt_out_at")) conds.push(`${alias}.campaign_opt_out_at IS NULL`);
  return conds.length ? ` AND ${conds.join(" AND ")}` : "";
};

// Ids dos produtos que contam como "já pediu de…": produtos escolhidos +
// produtos das categorias escolhidas + produtos cujo tipo INFERIDO (nome,
// categoria, descrição) é o pedido. Sempre restrito à empresa; inclui itens
// excluídos do cardápio, que continuam no histórico de pedidos.
// Retorna null quando o filtro não tem preferência de produto.
const _preferenceItemIds = async (companyId, filter) => {
  if (!audienceRules.hasProductPreference(filter)) return null;
  const ids = new Set();
  if (filter.menu_item_ids.length || filter.category_ids.length) {
    const res = await pool.query(
      `SELECT id FROM menu_items
        WHERE company_id = $1 AND (id = ANY($2::int[]) OR category_id = ANY($3::int[]))`,
      [companyId, filter.menu_item_ids, filter.category_ids],
    );
    for (const r of res.rows) ids.add(Number(r.id));
  }
  if (filter.product_role) {
    const [items, company] = await Promise.all([
      pool.query(
        `SELECT mi.id, mi.name, mi.description, mi.item_type, mc.name AS category_name
           FROM menu_items mi
           LEFT JOIN menu_categories mc ON mc.id = mi.category_id AND mc.company_id = mi.company_id
          WHERE mi.company_id = $1`,
        [companyId],
      ),
      pool.query("SELECT business_segment FROM companies WHERE id = $1", [companyId]),
    ]);
    const businessSegment = company.rows[0]?.business_segment;
    for (const item of items.rows) {
      if (inferProductRole(item, { businessSegment }) === filter.product_role) ids.add(Number(item.id));
    }
  }
  return [...ids];
};

const _lowRatingClientIds = async (companyId) => {
  if (!(await tableExists("order_reviews"))) return new Set();
  const res = await pool.query(
    `SELECT DISTINCT client_id FROM order_reviews
      WHERE company_id = $1 AND client_id IS NOT NULL AND rating <= $2
        AND created_at >= NOW() - INTERVAL '${audienceRules.LOW_RATING_WINDOW_DAYS} days'`,
    [companyId, audienceRules.LOW_RATING_MAX],
  );
  return new Set(res.rows.map((r) => Number(r.client_id)));
};

// Público "Segmento": estatísticas de compra por cliente no SQL e classificação
// no JS com as mesmas regras do "Sugerir campanha" (helpers/campaignAudience).
const _resolveSegmentClients = async (campaign) => {
  const companyId = campaign.company_id;
  const filter = audienceRules.normalizeAudienceFilter(campaign.audience_filter);
  if (!filter) return [];

  const itemIds = await _preferenceItemIds(companyId, filter);
  if (itemIds && !itemIds.length) return [];

  const params = [companyId, ORDER_EXCLUDED_STATUSES];
  const windowSql = `(NOW() AT TIME ZONE 'UTC') - INTERVAL '${audienceRules.PREFERENCE_WINDOW_DAYS} days'`;
  let preferenceSql = "TRUE";
  if (itemIds) {
    params.push(itemIds);
    preferenceSql = `EXISTS (
         SELECT 1 FROM orders po JOIN order_items oi ON oi.order_id = po.id
          WHERE po.company_id = $1 AND po.client_id = c.id
            AND COALESCE(po.status::text, '') <> ALL($2::text[])
            AND po.created_at >= ${windowSql}
            AND oi.menu_item_id = ANY($${params.length}::int[]))`;
  }
  let deliverySql = "TRUE";
  if (filter.delivery_type) {
    // orders.delivery_type é BOOLEAN: FALSE = retirada; TRUE/NULL = entrega.
    const cond = filter.delivery_type === "pickup" ? "dq.delivery_type IS FALSE" : "dq.delivery_type IS DISTINCT FROM FALSE";
    deliverySql = `EXISTS (
         SELECT 1 FROM orders dq
          WHERE dq.company_id = $1 AND dq.client_id = c.id
            AND COALESCE(dq.status::text, '') <> ALL($2::text[])
            AND dq.created_at >= ${windowSql}
            AND ${cond})`;
  }

  const eligible = await _eligibleClientsSql("c");
  const birthCol = (await birthDateAvailable()) ? "to_char(c.birth_date, 'YYYY-MM-DD')" : "NULL::text";
  const res = await pool.query(
    `SELECT c.id, c.name, c.phone, ${birthCol} AS birth_date,
            COUNT(o.id)::int AS order_count,
            (EXTRACT(EPOCH FROM ((NOW() AT TIME ZONE 'UTC') - MAX(o.created_at))) / 86400)::float AS days_since_last,
            (EXTRACT(EPOCH FROM ((NOW() AT TIME ZONE 'UTC') - MIN(o.created_at))) / 86400)::float AS days_since_first,
            (EXTRACT(EPOCH FROM (MAX(o.created_at) - MIN(o.created_at))) / 86400)::float AS span_days,
            COALESCE(AVG(o.total), 0)::float AS avg_ticket,
            ${preferenceSql} AS matches_preference,
            ${deliverySql} AS matches_delivery
       FROM clients c
       LEFT JOIN orders o ON o.client_id = c.id AND o.company_id = c.company_id
                         AND COALESCE(o.status::text, '') <> ALL($2::text[])
      WHERE c.company_id = $1${eligible}
      GROUP BY c.id
      LIMIT ${SEGMENT_SCAN_LIMIT}`,
    params,
  );

  // O percentil do ticket alto considera a base inteira, não só quem passou nos filtros.
  const ctx = audienceRules.segmentContext(res.rows);
  const lowRatingIds = filter.segment === "low_rating" ? await _lowRatingClientIds(companyId) : new Set();
  const matched = res.rows
    .filter((c) => c.matches_preference !== false && c.matches_delivery !== false)
    .filter((c) => audienceRules.matchesFilter(c, filter, ctx, lowRatingIds))
    // Quem comprou mais recentemente primeiro (o limite corta os mais antigos).
    .sort((a, b) => (a.days_since_last ?? Infinity) - (b.days_since_last ?? Infinity) || Number(a.id) - Number(b.id));

  const limit = campaign.audience_limit != null ? Number(campaign.audience_limit) : null;
  return (limit ? matched.slice(0, limit) : matched).map((c) => ({ id: c.id, name: c.name, phone: c.phone }));
};

// Aniversariantes usam clients.birth_date (DB_CHANGES_NEEDED.md, "Aniversário do cliente").
const birthDateAvailable = () => columnExists("clients", "birth_date");

// Valida o filtro enviado pelo cliente (criação, edição e prévia): valores
// válidos, ao menos um critério e ids de categorias/produtos da própria empresa.
const _validateAudienceFilter = async (raw, companyId) => {
  const filter = audienceRules.normalizeAudienceFilter(raw, { strict: true });
  if (!filter) throw _httpError("Escolha um segmento ou pelo menos um filtro para o público.", 400);
  if (audienceRules.isBirthdaySegment(filter.segment) && !(await birthDateAvailable())) {
    throw _httpError("Aniversariantes ainda não estão disponíveis nesta conta: falta uma atualização do banco de dados.", 503, {
      code: "SCHEMA_OUTDATED",
    });
  }
  await assertIdsBelongToCompany("menu_items", filter.menu_item_ids, companyId, "Produto do filtro não pertence a esta empresa.");
  await assertIdsBelongToCompany("menu_categories", filter.category_ids, companyId, "Categoria do filtro não pertence a esta empresa.");
  return filter;
};

const _segmentUnavailable = () =>
  _httpError("O público por segmento ainda não está disponível nesta conta: falta uma atualização do banco de dados.", 503, {
    code: "SCHEMA_OUTDATED",
  });
// Monta a query de clientes-alvo conforme o tipo. Para 'selected', os clientes
// são gravados na criação (campaign_clients) — aqui só listamos os já vinculados.
const _resolveAudienceClients = async (campaign) => {
  const companyId = campaign.company_id;
  const type = campaign.audience_type;

  if (type === "segment") return _resolveSegmentClients(campaign);
  const eligible = await _eligibleClientsSql("c");

  if (type === "selected") {
    const res = await pool.query(
      `SELECT c.id, c.name, c.phone
         FROM campaign_clients cc
         JOIN clients c ON c.id = cc.client_id
        WHERE cc.campaign_id = $1 AND c.company_id = $2`,
      [campaign.id, companyId],
    );
    return res.rows;
  }

  const limit = campaign.audience_limit != null ? Number(campaign.audience_limit) : null;

  if (type === "inactive") {
    const days = campaign.inactive_days != null ? Number(campaign.inactive_days) : 30;
    const res = await pool.query(
      `WITH stats AS (
         SELECT o.client_id, MAX(o.created_at) AS last_order_at
           FROM orders o WHERE o.company_id = $1 GROUP BY o.client_id
       )
       SELECT c.id, c.name, c.phone
         FROM clients c
         LEFT JOIN stats s ON s.client_id = c.id
        WHERE c.company_id = $1${eligible}
          AND (s.last_order_at IS NULL OR s.last_order_at < NOW() - ($2 || ' days')::interval)
        ORDER BY s.last_order_at ASC NULLS FIRST
        ${limit ? "LIMIT " + Number(limit) : ""}`,
      [companyId, String(days)],
    );
    return res.rows;
  }

  if (type === "top_recurrence") {
    const res = await pool.query(
      `WITH stats AS (
         SELECT o.client_id, COUNT(o.id)::int AS total_orders, MAX(o.created_at) AS last_order_at
           FROM orders o WHERE o.company_id = $1 GROUP BY o.client_id
       )
       SELECT c.id, c.name, c.phone
         FROM clients c
         JOIN stats s ON s.client_id = c.id
        WHERE c.company_id = $1${eligible}
        ORDER BY s.total_orders DESC, s.last_order_at DESC
        ${limit ? "LIMIT " + Number(limit) : "LIMIT 100"}`,
      [companyId],
    );
    return res.rows;
  }

  // all
  const res = await pool.query(
    `SELECT c.id, c.name, c.phone FROM clients c WHERE c.company_id = $1${eligible} ORDER BY c.name ASC
     ${limit ? "LIMIT " + Number(limit) : ""}`,
    [companyId],
  );
  return res.rows;
};

// Prévia da contagem do público (sem gravar nada). Para 'selected' recebe a
// própria lista escolhida no formulário.
const audiencePreview = async (companyId, params) => {
  const type = AUDIENCE_TYPES.includes(params.audience_type) ? params.audience_type : "all";
  if (type === "selected") {
    const ids = Array.isArray(params.client_ids) ? params.client_ids : [];
    return { audience_type: type, count: ids.length };
  }
  const fake = {
    id: null,
    company_id: companyId,
    audience_type: type,
    audience_limit: params.audience_limit != null && params.audience_limit !== "" ? Number(params.audience_limit) : null,
    inactive_days: params.inactive_days != null && params.inactive_days !== "" ? Number(params.inactive_days) : null,
    audience_filter: type === "segment" ? await _validateAudienceFilter(params.audience_filter, companyId) : null,
  };
  const rows = await _resolveAudienceClients(fake);
  const result = { audience_type: type, count: rows.length };
  // Avisa a tela quando o segmento ainda não pode ser salvo (migration pendente).
  if (type === "segment") result.segment_available = await segmentAudienceAvailable();
  return result;
};

// ─── Origem da sugestão (Fase 3) ───────────────────────────────────────────────
// campaigns.insight_type / suggestion_key guardam de qual oportunidade do
// "Sugerir campanha" a campanha nasceu — base do histórico de desempenho.
// Sem as colunas, a campanha é salva normalmente sem essa informação.
const INSIGHT_TYPE_RE = /^[a-z_]{1,40}$/;
const _suggestionOrigin = (data) => {
  const type = typeof data.insight_type === "string" ? data.insight_type.trim() : "";
  const key = typeof data.suggestion_key === "string" ? data.suggestion_key.trim().slice(0, 80).replace(/[^\w:.\-]/g, "") : "";
  return { insight_type: INSIGHT_TYPE_RE.test(type) ? type : null, suggestion_key: key || null };
};
const _originColumnsAvailable = async () =>
  (await columnExists("campaigns", "insight_type")) && (await columnExists("campaigns", "suggestion_key"));

// Link do cardápio com a referência da campanha (?campanha=<id>): pedidos
// feitos por ele são atribuídos à campanha (services/campaignResultsService).
const PUBLIC_ROOT_DOMAIN = process.env.PUBLIC_MENU_ROOT_DOMAIN || "arbian.com.br";
const PUBLIC_ORDER_BASE_URL = (process.env.PUBLIC_ORDER_BASE_URL || "https://dash.arbian.com.br").replace(/\/$/, "");
const campaignOrderLink = ({ slug, uuid, companyId }, campaignId) => {
  const ref = `campanha=${encodeURIComponent(campaignId)}`;
  if (slug && /^[a-z0-9-]+$/.test(slug)) return `https://${slug}.${PUBLIC_ROOT_DOMAIN}/?${ref}`;
  const key = uuid || companyId;
  return key ? `${PUBLIC_ORDER_BASE_URL}/order/${encodeURIComponent(key)}?${ref}` : null;
};

// ─── Leitura ──────────────────────────────────────────────────────────────────

const _mapCampaign = (row) => ({
  ...row,
  products: row.products || [],
});

const findByCompany = async (companyId) => {
  const comboSql = await _comboSelectSql("ca");
  const res = await pool.query(
    `SELECT ca.*, ${comboSql},
            COALESCE((
              SELECT json_agg(json_build_object(
                'id', cp.id, 'menu_item_id', cp.menu_item_id, 'name', mi.name,
                'image_url', mi.image_url, 'discount_type', cp.discount_type,
                'discount_value', cp.discount_value, 'price', cp.price, 'final_price', cp.final_price
              ) ORDER BY cp.id)
              FROM campaign_products cp
              JOIN menu_items mi ON mi.id = cp.menu_item_id
              WHERE cp.campaign_id = ca.id
            ), '[]'::json) AS products,
            (SELECT COUNT(*)::int FROM campaign_clients cc WHERE cc.campaign_id = ca.id) AS clients_total,
            (SELECT COUNT(*)::int FROM campaign_clients cc WHERE cc.campaign_id = ca.id AND cc.status = 'sent') AS clients_sent
       FROM campaigns ca
      WHERE ca.company_id = $1
      ORDER BY ca.created_at DESC`,
    [companyId],
  );
  // Resultados (pedidos, faturamento, conversão…) das campanhas já disparadas.
  const results = res.rows.some((r) => r.fired_at) ? await campaignResults.resultsByCompany(companyId) : new Map();
  return res.rows.map((row) => ({ ..._mapCampaign(row), results: results.get(Number(row.id)) || null }));
};

const find = async (id, companyId) => {
  const comboSql = await _comboSelectSql("ca");
  const res = await pool.query(
    `SELECT ca.*, ${comboSql},
            COALESCE((
              SELECT json_agg(json_build_object(
                'id', cp.id, 'menu_item_id', cp.menu_item_id, 'name', mi.name,
                'image_url', mi.image_url, 'discount_type', cp.discount_type,
                'discount_value', cp.discount_value, 'price', cp.price, 'final_price', cp.final_price
              ) ORDER BY cp.id)
              FROM campaign_products cp
              JOIN menu_items mi ON mi.id = cp.menu_item_id
              WHERE cp.campaign_id = ca.id
            ), '[]'::json) AS products,
            COALESCE((
              SELECT json_agg(json_build_object(
                'id', cc.id, 'client_id', cc.client_id, 'name', c.name, 'phone', c.phone,
                'status', cc.status, 'responded', cc.responded, 'message', cc.message,
                'sent_at', cc.sent_at
              ) ORDER BY cc.id)
              FROM campaign_clients cc
              JOIN clients c ON c.id = cc.client_id
              WHERE cc.campaign_id = ca.id AND c.company_id = ca.company_id
            ), '[]'::json) AS clients
       FROM campaigns ca
      WHERE ca.id = $1 AND ca.company_id = $2`,
    [id, companyId],
  );
  const row = res.rows[0];
  if (!row) return null;
  return { ...row, products: row.products || [], clients: row.clients || [] };
};

// ─── Criação / edição ───────────────────────────────────────────────────────

const create = async (data) => {
  const companyId = Number(data.company_id);
  const title = (data.title || "").trim();
  if (!title) throw Object.assign(new Error("Título é obrigatório."), { status: 400 });

  const audienceType = AUDIENCE_TYPES.includes(data.audience_type) ? data.audience_type : "all";
  const scheduleType = SCHEDULE_TYPES.includes(data.schedule_type) ? data.schedule_type : "now";
  const period = PERIODS.includes(data.period) ? data.period : null;
  const scheduledDate = scheduleType === "scheduled" ? data.scheduled_date || null : null;

  if (scheduleType === "scheduled" && !scheduledDate) {
    throw Object.assign(new Error("Data é obrigatória para campanha programada."), { status: 400 });
  }

  const hasFilterColumn = await segmentAudienceAvailable();
  if (audienceType === "segment" && !hasFilterColumn) throw _segmentUnavailable();
  const audienceFilter = audienceType === "segment" ? await _validateAudienceFilter(data.audience_filter, companyId) : null;
  const hasOriginColumns = await _originColumnsAvailable();
  const origin = _suggestionOrigin(data);

  const products = await _buildProducts(companyId, data.products);
  const hasComboColumn = await comboAvailable();
  if (data.combo && !hasComboColumn) throw _comboUnavailable();
  const combo = hasComboColumn ? await _buildCombo(companyId, data.combo) : null;
  const selectedClientIds =
    audienceType === "selected" && Array.isArray(data.client_ids) ? [...new Set(data.client_ids.map(Number).filter(Boolean))] : [];
  await assertIdsBelongToCompany("clients", selectedClientIds, companyId, "Cliente selecionado não pertence a esta empresa.");

  // 'now' já nasce como 'scheduled' e é despachado logo abaixo; o cron cobre o resto.
  const status = "scheduled";

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const camp = await client.query(
      `INSERT INTO campaigns
        (company_id, title, description, image_url, audience_type, audience_limit,
         inactive_days, schedule_type, scheduled_date, period, status, discount_valid_until${hasFilterColumn ? ", audience_filter" : ""}${hasOriginColumns ? ", insight_type, suggestion_key" : ""})
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12${hasFilterColumn ? ",$13::jsonb" : ""}${hasOriginColumns ? (hasFilterColumn ? ",$14,$15" : ",$13,$14") : ""}) RETURNING *`,
      [
        companyId,
        title,
        data.description || null,
        data.image_url || null,
        audienceType,
        data.audience_limit != null ? Number(data.audience_limit) : null,
        data.inactive_days != null ? Number(data.inactive_days) : null,
        scheduleType,
        scheduledDate,
        period,
        status,
        _computeValidUntil(data.valid_until, scheduledDate),
        ...(hasFilterColumn ? [audienceFilter ? JSON.stringify(audienceFilter) : null] : []),
        ...(hasOriginColumns ? [origin.insight_type, origin.suggestion_key] : []),
      ],
    );
    const campaign = camp.rows[0];

    if (combo) {
      const promotionId = await _saveComboPromotion(client, {
        companyId,
        title,
        description: data.description,
        imageUrl: data.image_url,
        combo,
      });
      await client.query("UPDATE campaigns SET promotion_id = $2 WHERE id = $1", [campaign.id, promotionId]);
    }

    for (const p of products) {
      await client.query(
        `INSERT INTO campaign_products
          (campaign_id, menu_item_id, discount_type, discount_value, price, final_price)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [campaign.id, p.menu_item_id, p.discount_type, p.discount_value, p.price, p.final_price],
      );
    }

    // Para 'selected', grava o público escolhido já na criação.
    for (const cid of selectedClientIds) {
      await client.query(
        `INSERT INTO campaign_clients (campaign_id, client_id)
         VALUES ($1,$2) ON CONFLICT (campaign_id, client_id) DO NOTHING`,
        [campaign.id, cid],
      );
    }

    await client.query("COMMIT");

    // Disparo imediato quando "Agora".
    if (scheduleType === "now") {
      // fora da transação: falha no n8n não deve desfazer a campanha criada.
      // Só a partir de 'scheduled': se algo já a disparou, não repete.
      dispatchCampaign(campaign.id, { allowedStatuses: ["scheduled"] }).catch((e) => console.error(`[campaigns] dispatch imediato falhou id=${campaign.id}: ${e.message}`));
    }

    return await find(campaign.id, companyId);
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
};

const update = async (id, companyId, data) => {
  const current = await pool.query("SELECT * FROM campaigns WHERE id = $1 AND company_id = $2", [id, companyId]);
  const camp = current.rows[0];
  if (!camp) throw Object.assign(new Error("Campanha não encontrada."), { status: 404 });
  if (!["draft", "scheduled"].includes(camp.status)) {
    throw Object.assign(new Error("Só é possível editar campanhas ainda não disparadas."), { status: 409 });
  }

  const audienceType = AUDIENCE_TYPES.includes(data.audience_type) ? data.audience_type : camp.audience_type;
  const scheduleType = SCHEDULE_TYPES.includes(data.schedule_type) ? data.schedule_type : camp.schedule_type;
  const period = data.period !== undefined ? (PERIODS.includes(data.period) ? data.period : null) : camp.period;
  const scheduledDate = scheduleType === "scheduled" ? data.scheduled_date || camp.scheduled_date : null;
  // Editar não dispara: uma campanha 'now' salva pela edição ficaria parada
  // para sempre (o cron só pega schedule_type='scheduled').
  if (scheduleType === "now") {
    throw Object.assign(
      new Error('Ao editar, escolha "Programar" com dia e período. Para enviar agora, use "Disparar agora" na lista de campanhas.'),
      { status: 400 },
    );
  }
  if (!scheduledDate) {
    throw Object.assign(new Error("Data é obrigatória para campanha programada."), { status: 400 });
  }
  const hasFilterColumn = await segmentAudienceAvailable();
  if (audienceType === "segment" && !hasFilterColumn) throw _segmentUnavailable();
  // Mantém o filtro salvo quando a edição não o reenvia e o público continua "Segmento".
  const rawFilter = data.audience_filter !== undefined || camp.audience_type !== "segment" ? data.audience_filter : camp.audience_filter;
  const audienceFilter = audienceType === "segment" ? await _validateAudienceFilter(rawFilter, companyId) : null;

  const products = await _buildProducts(companyId, data.products);
  const hasComboColumn = await comboAvailable();
  if (data.combo && !hasComboColumn) throw _comboUnavailable();
  // combo ausente = mantém; null = remove; objeto = substitui.
  const comboChanged = hasComboColumn && data.combo !== undefined;
  const combo = comboChanged ? await _buildCombo(companyId, data.combo) : null;
  const selectedClientIds =
    audienceType === "selected" && Array.isArray(data.client_ids) ? [...new Set(data.client_ids.map(Number).filter(Boolean))] : null;
  await assertIdsBelongToCompany("clients", selectedClientIds, companyId, "Cliente selecionado não pertence a esta empresa.");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `UPDATE campaigns SET
         title = $2, description = $3, image_url = $4, audience_type = $5, audience_limit = $6,
         inactive_days = $7, schedule_type = $8, scheduled_date = $9, period = $10,
         discount_valid_until = $11${hasFilterColumn ? ", audience_filter = $12::jsonb" : ""}, updated_at = NOW()
       WHERE id = $1`,
      [
        id,
        (data.title || camp.title).trim(),
        data.description !== undefined ? data.description : camp.description,
        data.image_url !== undefined ? data.image_url : camp.image_url,
        audienceType,
        data.audience_limit != null ? Number(data.audience_limit) : null,
        data.inactive_days != null ? Number(data.inactive_days) : null,
        scheduleType,
        scheduledDate,
        period,
        _computeValidUntil(data.valid_until, scheduledDate),
        ...(hasFilterColumn ? [audienceFilter ? JSON.stringify(audienceFilter) : null] : []),
      ],
    );

    if (comboChanged) {
      if (combo) {
        const promotionId = await _saveComboPromotion(client, {
          companyId,
          promotionId: camp.promotion_id,
          title: (data.title || camp.title).trim(),
          description: data.description !== undefined ? data.description : camp.description,
          imageUrl: data.image_url !== undefined ? data.image_url : camp.image_url,
          combo,
        });
        await client.query("UPDATE campaigns SET promotion_id = $2 WHERE id = $1", [id, promotionId]);
      } else if (camp.promotion_id) {
        await _deactivatePromotion(client, camp.promotion_id, companyId);
        await client.query("UPDATE campaigns SET promotion_id = NULL WHERE id = $1", [id]);
      }
    }

    if (Array.isArray(data.products)) {
      await client.query("DELETE FROM campaign_products WHERE campaign_id = $1", [id]);
      for (const p of products) {
        await client.query(
          `INSERT INTO campaign_products
            (campaign_id, menu_item_id, discount_type, discount_value, price, final_price)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [id, p.menu_item_id, p.discount_type, p.discount_value, p.price, p.final_price],
        );
      }
    }

    if (selectedClientIds) {
      await client.query("DELETE FROM campaign_clients WHERE campaign_id = $1", [id]);
      for (const cid of selectedClientIds) {
        await client.query(
          `INSERT INTO campaign_clients (campaign_id, client_id)
           VALUES ($1,$2) ON CONFLICT (campaign_id, client_id) DO NOTHING`,
          [id, cid],
        );
      }
    }

    await client.query("COMMIT");
    return await find(id, companyId);
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
};

const remove = async (id, companyId) => {
  const hasComboColumn = await comboAvailable();
  const res = await pool.query(
    `DELETE FROM campaigns WHERE id = $1 AND company_id = $2 RETURNING id${hasComboColumn ? ", promotion_id" : ""}`,
    [id, companyId],
  );
  if (!res.rows[0]) throw Object.assign(new Error("Campanha não encontrada."), { status: 404 });
  // Sem a campanha, o combo exclusivo viraria um combo comum no cardápio.
  if (res.rows[0].promotion_id) await _deactivatePromotion(pool, res.rows[0].promotion_id, companyId);
  return { id: res.rows[0].id };
};

// ─── Disparo (n8n) ──────────────────────────────────────────────────────────

const _postWebhook = async (payload) => {
  const url = `${n8nUrlWebhook}${WEBHOOK_PATH}`;
  console.log(`URl Webhook: ${url}`);
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: WEBHOOK_AUTH_HEADER },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}: ${text}`);
  }
};

// ─── Trava de disparo ─────────────────────────────────────────────────────────
// O disparo envia mensagens reais. Para nunca enviar duas vezes quando o cron,
// o "Disparar agora" e outro aparelho correm juntos, a campanha só é disparada
// por quem conseguir a transição atômica para 'running' (UPDATE ... WHERE status
// IN (...) RETURNING). Quem chegar depois recebe 409 e não envia nada.

// Status a partir dos quais o disparo manual é aceito. 'sent' = reenvio (mesmos
// destinatários); mantido sem parâmetro por compatibilidade com Portal/Mobile.
const MANUAL_DISPATCH_STATUSES = ["draft", "scheduled", "failed", "sent"];

const _STATUS_CONFLICT_MESSAGES = {
  running: "Esta campanha já está sendo enviada. Aguarde e confira o status antes de tentar de novo.",
  sent: "Esta campanha já foi enviada. Atualize a lista e use \"Reenviar\" se quiser enviar de novo.",
  failed: "O último envio desta campanha falhou. Atualize a lista antes de tentar de novo.",
  scheduled: "Esta campanha ainda não foi enviada. Atualize a lista antes de tentar de novo.",
  draft: "Esta campanha ainda é um rascunho. Atualize a lista antes de tentar de novo.",
};

const _conflict = (status) =>
  Object.assign(
    new Error(_STATUS_CONFLICT_MESSAGES[status] || "O status atual da campanha não permite o disparo."),
    { status: 409, campaign_status: status },
  );

// Resolve quais status o disparo aceita. `expectedStatus` (opcional, enviado
// pelo cliente) restringe ao status que a tela mostrava: se outro aparelho já
// mudou a campanha, o disparo é recusado em vez de repetir o envio.
const _resolveAllowedStatuses = ({ allowedStatuses, expectedStatus } = {}) => {
  const base = Array.isArray(allowedStatuses) && allowedStatuses.length ? allowedStatuses : MANUAL_DISPATCH_STATUSES;
  if (expectedStatus === undefined || expectedStatus === null || expectedStatus === "") return base;
  const expected = String(expectedStatus);
  if (!MANUAL_DISPATCH_STATUSES.includes(expected)) {
    throw Object.assign(new Error("Status esperado inválido para o disparo."), { status: 400 });
  }
  return base.includes(expected) ? [expected] : [];
};

// Transição atômica para 'running'. Lança 404 (não existe) ou 409 (status não
// permite / outro disparo já ganhou a corrida).
const _claimCampaign = async (campaignId, allowedStatuses) => {
  if (allowedStatuses.length) {
    const res = await pool.query(
      `UPDATE campaigns
          SET status = 'running', fired_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND status = ANY($2::text[])
        RETURNING id`,
      [campaignId, allowedStatuses],
    );
    if (res.rows[0]) return;
  }
  const cur = await pool.query("SELECT status FROM campaigns WHERE id = $1", [campaignId]);
  if (!cur.rows[0]) throw Object.assign(new Error("Campanha não encontrada."), { status: 404 });
  throw _conflict(cur.rows[0].status);
};

const _markFailed = (campaignId) =>
  pool
    .query("UPDATE campaigns SET status = 'failed', updated_at = NOW() WHERE id = $1 AND status = 'running'", [campaignId])
    .catch((e) => console.error(`[campaigns] não foi possível marcar falha id=${campaignId}: ${e.message}`));

// Depois da trava: resolve o público, grava campaign_clients e monta o payload
// do n8n. Nada é enviado aqui.
const _prepareDispatch = async (campaignId) => {
  const campRes = await pool.query(
    `SELECT ca.*, comp.name AS company_name
       FROM campaigns ca JOIN companies comp ON comp.id = ca.company_id
      WHERE ca.id = $1`,
    [campaignId],
  );
  const campaign = campRes.rows[0];
  if (!campaign) throw Object.assign(new Error("Campanha não encontrada."), { status: 404 });

  // Resolve e grava os clientes (dedup); para 'selected' já estão gravados.
  const clients = await _resolveAudienceClients(campaign);
  if (campaign.audience_type !== "selected") {
    for (const c of clients) {
      await pool.query(
        `INSERT INTO campaign_clients (campaign_id, client_id)
         VALUES ($1,$2) ON CONFLICT (campaign_id, client_id) DO NOTHING`,
        [campaign.id, c.id],
      );
    }
  }

  // Lê os campaign_clients já com o id da linha (a IA reporta por esse id).
  // Opt-out/desativado vale também para 'selected' e reenvios.
  const eligible = await _eligibleClientsSql("c");
  const targetRes = await pool.query(
    `SELECT cc.id AS campaign_client_id, c.id AS client_id, c.name, c.phone
       FROM campaign_clients cc JOIN clients c ON c.id = cc.client_id
      WHERE cc.campaign_id = $1 AND c.company_id = $2${eligible}`,
    [campaign.id, campaign.company_id],
  );
  // Garante o DDI 55 no telefone antes de enviar ao n8n (Evolution exige o número completo).
  const targets = targetRes.rows.map((t) => ({ ...t, phone: _normalizeBrazilPhone(t.phone) }));

  const prodRes = await pool.query(
    `SELECT cp.menu_item_id, mi.name, cp.discount_type, cp.discount_value, cp.price, cp.final_price
       FROM campaign_products cp JOIN menu_items mi ON mi.id = cp.menu_item_id
      WHERE cp.campaign_id = $1`,
    [campaign.id],
  );

  // Instância da Evolution da empresa (preferindo uma conexão ativa) — o n8n usa
  // isso para saber por qual número/instância disparar as mensagens.
  const connRes = await pool.query(
    `SELECT instance_name
       FROM connections
      WHERE company_id = $1
      ORDER BY (status IS NOT NULL AND status NOT IN ('disconnected', 'error')) DESC, id DESC
      LIMIT 1`,
    [campaign.company_id],
  );
  const instanceName = connRes.rows[0]?.instance_name || null;

  let combo = null;
  if (campaign.promotion_id && (await comboAvailable())) {
    const comboRes = await pool.query(`SELECT ${await _comboSelectSql("ca")} FROM campaigns ca WHERE ca.id = $1`, [campaign.id]);
    combo = comboRes.rows[0]?.combo || null;
  }

  const hasSlug = await columnExists("companies", "slug");
  const linkRes = await pool.query(`SELECT uuid${hasSlug ? ", slug" : ""} FROM companies WHERE id = $1`, [campaign.company_id]);
  const orderLink = campaignOrderLink(
    { slug: linkRes.rows[0]?.slug, uuid: linkRes.rows[0]?.uuid, companyId: campaign.company_id },
    campaign.id,
  );

  // Variáveis ({cliente}, {loja}, {link}…): cada cliente recebe título/texto
  // já preenchidos; o texto geral (campaign.*) leva as variáveis da loja e
  // remove as do cliente, para nunca chegar "{cliente}" literal no WhatsApp.
  const sharedVars = msgVars.campaignSharedVars({ companyName: campaign.company_name, orderLink });
  const blankClientVars = Object.fromEntries(msgVars.CAMPAIGN_CLIENT_VARIABLES.map((k) => [k, ""]));
  const recipients = targets.map((t) => {
    const vars = { ...sharedVars, ...msgVars.campaignClientVars(t) };
    return {
      ...t,
      title: msgVars.renderMessage(campaign.title, vars),
      description: msgVars.renderMessage(campaign.description, vars),
    };
  });

  const payload = {
    event: "campaign_run",
    campaign: {
      id: campaign.id,
      title: msgVars.renderMessage(campaign.title, { ...sharedVars, ...blankClientVars }),
      description: msgVars.renderMessage(campaign.description, { ...sharedVars, ...blankClientVars }),
      // Texto original, com as variáveis, para quem quiser montar por cliente.
      title_template: campaign.title,
      description_template: campaign.description,
      image_url: campaign.image_url,
      image_mimetype: campaign.image_url ? mimeFromUrl(campaign.image_url) : null,
      period: campaign.period,
      audience_type: campaign.audience_type,
      audience_filter: campaign.audience_type === "segment" ? audienceRules.normalizeAudienceFilter(campaign.audience_filter) : null,
      scheduled_date: campaign.scheduled_date,
      schedule_type: campaign.schedule_type,
      // Link do cardápio com ?campanha=<id> para incluir na mensagem: pedidos
      // por ele contam nos resultados da campanha (mesmo sem desconto).
      order_link: orderLink,
      ref_param: "campanha",
    },
    company: { id: campaign.company_id, name: campaign.company_name, instance: instanceName },
    products: prodRes.rows,
    // Combo "leve X + Y por R$ Z" (null quando a campanha não tem combo).
    combo,
    // Cada cliente traz title/description já com as variáveis preenchidas.
    clients: recipients,
    report_url: "/api/campaigns/webhook/report",
  };

  await pool.query("UPDATE campaigns SET clients_count = $2, updated_at = NOW() WHERE id = $1", [campaign.id, targets.length]);
  return { campaign, payload, clientsCount: targets.length };
};

// Chama o n8n e grava o resultado ('sent' / 'failed').
const _sendPrepared = async ({ campaign, payload, clientsCount }) => {
  try {
    await _postWebhook(payload);
    await pool.query("UPDATE campaigns SET status = 'sent', updated_at = NOW() WHERE id = $1", [campaign.id]);
    console.log(`[campaigns] disparada id=${campaign.id} clientes=${clientsCount}`);
  } catch (err) {
    await _markFailed(campaign.id);
    console.error(`[campaigns] falha ao disparar id=${campaign.id}: ${err.message}`);
    throw err;
  }
};

// Trava + prepara. Se a preparação falhar, a campanha não fica presa em 'running'.
const _claimAndPrepare = async (campaignId, opts) => {
  const allowed = _resolveAllowedStatuses(opts);
  await _claimCampaign(campaignId, allowed);
  try {
    return await _prepareDispatch(campaignId);
  } catch (err) {
    await _markFailed(campaignId);
    throw err;
  }
};

// Disparo completo, aguardando o n8n. Usado pelo cron (allowedStatuses:
// ['scheduled']) e pelo "Agora" da criação.
const dispatchCampaign = async (campaignId, opts = {}) => {
  const prepared = await _claimAndPrepare(campaignId, opts);
  await _sendPrepared(prepared);
  return { id: prepared.campaign.id, clients_count: prepared.clientsCount };
};

// Disparo manual (POST /campaigns/:id/dispatch): trava e prepara de forma
// síncrona e responde logo; a chamada ao n8n (até 15 s) segue em segundo plano.
// O cliente acompanha o resultado pelo status ('running' → 'sent' / 'failed').
const startDispatch = async (campaignId, opts = {}) => {
  const prepared = await _claimAndPrepare(campaignId, opts);
  const done = _sendPrepared(prepared).catch(() => {}); // erro já logado e gravado como 'failed'
  return { id: prepared.campaign.id, status: "running", clients_count: prepared.clientsCount, done };
};

// Callback do n8n: atualiza status/mensagem/horário de envio por cliente.
const reportFromWebhook = async (items) => {
  const list = Array.isArray(items) ? items : [];
  let updated = 0;
  for (const it of list) {
    const ccId = Number(it.campaign_client_id);
    if (!ccId) continue;
    const status = ["pending", "sent", "failed", "responded"].includes(it.status) ? it.status : "sent";
    const responded = it.responded === true || status === "responded";
    await pool.query(
      `UPDATE campaign_clients
          SET status = $2,
              responded = $3,
              message = COALESCE($4, message),
              sent_at = COALESCE($5, sent_at, NOW()),
              responded_at = CASE WHEN $3 THEN NOW() ELSE responded_at END
        WHERE id = $1`,
      [ccId, status, responded, it.message || null, it.sent_at || null],
    );
    updated += 1;
  }
  return { updated };
};

// ─── Preços ativos (desconto real no carrinho) ────────────────────────────────
// Mapa menu_item_id -> { final_price, price, discount_percent } dos produtos com
// campanha disparada e ainda válida. Se o mesmo produto está em mais de uma
// campanha, escolhe o menor preço (melhor para o cliente).
const getActivePricesMap = async (companyId) => {
  const map = new Map();
  try {
    const res = await pool.query(
      `SELECT cp.menu_item_id,
              MIN(cp.final_price) AS final_price,
              MAX(cp.price)       AS price
         FROM campaign_products cp
         JOIN campaigns ca ON ca.id = cp.campaign_id
        WHERE ca.company_id = $1
          AND ca.status IN ('running', 'sent')
          AND (ca.discount_valid_until IS NULL OR ca.discount_valid_until >= NOW())
        GROUP BY cp.menu_item_id`,
      [companyId],
    );
    for (const r of res.rows) {
      const price = Number(r.price ?? 0);
      const finalPrice = Number(r.final_price ?? 0);
      const pct = price > 0 ? Number((100 * (1 - finalPrice / price)).toFixed(2)) : 0;
      map.set(Number(r.menu_item_id), { final_price: finalPrice, price, discount_percent: pct });
    }
  } catch (err) {
    // Antes de rodar a migration as tabelas não existem — nunca quebrar o fluxo
    // público por causa disso.
    console.error(`[campaigns] getActivePricesMap falhou (migration pendente?): ${err.message}`);
  }
  return map;
};

// ─── Cron: campanhas programadas vencidas ─────────────────────────────────────
// Janela de início por período (o n8n/IA distribui os envios ao longo dela).
const _periodStartHour = (period) => {
  if (period === "afternoon") return 12;
  if (period === "evening") return 18;
  return 8; // morning ou sem período
};

// Fuso de referência do negócio (BRT, UTC-3, sem horário de verão desde 2019).
// A janela por período (08/12/18h) é sempre no horário local de Brasília — o
// servidor de produção costuma rodar em UTC, então NÃO podemos usar
// `new Date().getHours()`/`CURRENT_DATE`, que seguem o timezone do servidor e
// disparariam a campanha adiantada (ex.: 09h BRT = 12h UTC = janela "tarde").
const CAMPAIGN_TZ = "America/Sao_Paulo";
// Offset fixo de Brasília (UTC-3, sem horário de verão desde 2019). Usado ao gravar
// timestamps "de parede" (ex.: fim do dia da validade do desconto) para que o
// instante fique correto mesmo com o Postgres/servidor em UTC. Ver _computeValidUntil.
const BRT_UTC_OFFSET = "-03:00";

// Data (YYYY-MM-DD) e hora (0-23) atuais no fuso de Brasília, independentes do
// timezone do processo Node.
const _brazilNow = () => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: CAMPAIGN_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) };
};

// Retorna campanhas 'scheduled' cuja data+janela já começou (no fuso de Brasília).
const findDueCampaigns = async () => {
  // `scheduled_date` vem como texto 'YYYY-MM-DD' (data-calendário escolhida pelo
  // comerciante), evitando a ambiguidade de fuso do parse de DATE pelo driver.
  const res = await pool.query(
    `SELECT id, period, to_char(scheduled_date, 'YYYY-MM-DD') AS scheduled_date FROM campaigns
      WHERE status = 'scheduled' AND schedule_type = 'scheduled' AND scheduled_date IS NOT NULL
      ORDER BY scheduled_date ASC`,
  );
  const { date: today, hour } = _brazilNow();
  return res.rows.filter((r) => {
    const d = r.scheduled_date; // 'YYYY-MM-DD' — comparação lexicográfica é válida
    if (d < today) return true; // dias passados: dispara já
    if (d > today) return false; // futuro: ainda não
    return hour >= _periodStartHour(r.period); // hoje: respeita a janela do período
  });
};

module.exports = {
  findByCompany,
  find,
  audiencePreview,
  create,
  update,
  remove,
  dispatchCampaign,
  startDispatch,
  MANUAL_DISPATCH_STATUSES,
  reportFromWebhook,
  findDueCampaigns,
  getActivePricesMap,
  segmentAudienceAvailable,
  birthDateAvailable,
  comboAvailable,
  comboGateSql,
  campaignOrderLink,
  AUDIENCE_TYPES,
};
