const axios = require("axios");
const pool = require("../db");
const productOptionsService = require("./productOptionsService");
const purchaseGoalsService = require("./purchaseGoalsService");
const stripeService = require("./stripeService");
const pagarmeService = require("./pagarmeService");
const pagarmeAcceptedMethodsService = require("./pagarmeAcceptedMethodsService");
const ordersService = require("./ordersService");
const orderWebhookService = require("./orderWebhookService");
const orderAutoAcceptService = require("./orderAutoAcceptService");
const campaignsService = require("./campaignsService");
const campaignResultsService = require("./campaignResultsService");
const couponsService = require("./couponsService");
const identityService = require("./identityService");
const reviewsService = require("./reviewsService");
const bookingService = require("./bookingService");
const { normalizePhone } = require("../helpers/phone");
const { loadIncludedBenefits } = require("../helpers/subscriptionEntitlements");
const { generateUniqueOrderTag } = require("../helpers/orderTag");
const { columnExists, tableExists } = require("../helpers/schema");
const { parseBirthDate, withBirthDate } = require("../helpers/birthDate");
const changeForHelpers = require("../helpers/changeFor");
const { resolveOpenStatus } = require("../helpers/openStatus");
const {
  DEFAULT_TIMEZONE,
  resolveTimezone,
  localDate,
  zonedTimeToUtc,
  addDays: addCalendarDays,
} = require("../helpers/bookingSlots");
const { subscriptionFilter } = require("../helpers/subscriptionFilter");
const { subscriptionsReleasedFor, publicSubscriptionPlan } = require("../helpers/subscriptionItem");
const { assertIdsBelongToCompany } = require("../helpers/tenantOwnership");
const { UUID_RE: _UUID_RE } = require("../helpers/companySlug");
const {
  hasStockControlSchema: _hasStockControlSchema,
  reserveStock: _reserveStock,
} = require("../helpers/stockReservation");

const MAPS_KEY = process.env.GOOGLE_API_KEY;

const toNumber = (value) => {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};


const _hasPreorderSchema = async () => {
  const [preorderOnly, leadDays] = await Promise.all([
    columnExists("menu_items", "preorder_only"),
    columnExists("menu_items", "preorder_lead_days"),
  ]);
  return preorderOnly && leadDays;
};

const _serviceSchemaColumns = async () => {
  const [itemType, durationMinutes, bufferMinutes, priceType] = await Promise.all(
    ["item_type", "duration_minutes", "buffer_minutes", "price_type"].map((c) => columnExists("menu_items", c)),
  );
  return { itemType, durationMinutes, bufferMinutes, priceType };
};

const _hasServiceSchema = async () => {
  const cols = await _serviceSchemaColumns();
  return Object.values(cols).every(Boolean);
};

const _hasProfessionalsSchema = async () => {
  const [professionals, links] = await Promise.all([tableExists("professionals"), tableExists("professional_services")]);
  return professionals && links;
};

// Capa do item: image_url ou, sem ela, a 1ª foto da galeria (itens importados
// antes da correção que passou a gravar a capa ficaram só com a galeria).
const _coverSelect = (hasImages) => (hasImages
  ? `COALESCE(NULLIF(mi.image_url, ''), (SELECT img.url FROM menu_item_images img
       WHERE img.menu_item_id = mi.id ORDER BY img.position, img.id LIMIT 1)) AS image_url`
  : "mi.image_url");

// Vitrine de assinaturas (Fase 3). Só aparece com a liberação geral
// (SUBSCRIPTIONS_RELEASED=true) ou com a loja em SUBSCRIPTIONS_PREVIEW_COMPANY_IDS,
// a migration aplicada e o recebedor da loja ativo — sem ele a contratação
// seria recusada.
const _listPublicSubscriptions = async (companyId, { pagarmeEnabled, hasImages }) => {
  if (!pagarmeEnabled || !subscriptionsReleasedFor(companyId)) return [];
  if (!(await columnExists("menu_items", "subscription_enabled"))) return [];
  const itemType = await columnExists("menu_items", "item_type");
  const r = await pool.query(
    `SELECT mi.id, mi.name, mi.description, mi.price, ${_coverSelect(hasImages)},
            ${itemType ? "mi.item_type" : "'product'::text AS item_type"},
            ${hasImages
    ? `COALESCE((SELECT json_agg(img.url ORDER BY img.position, img.id)
                 FROM menu_item_images img WHERE img.menu_item_id = mi.id), '[]'::json) AS images,`
    : "'[]'::json AS images,"}
            mi.subscription_interval, mi.subscription_duration_cycles, mi.subscription_usage_limit,
            EXISTS(SELECT 1 FROM product_option_groups pog WHERE pog.product_id = mi.id) AS has_options
       FROM menu_items mi
      WHERE mi.company_id = $1 AND mi.available = true AND mi.deleted_at IS NULL
        AND mi.subscription_enabled = true
      ORDER BY COALESCE(mi.display_order, mi.id)`,
    [companyId],
  );
  return r.rows.map(publicSubscriptionPlan).filter(Boolean);
};

const _getPreorderRequirement = async (companyId, menuItemIds, promotionIds) => {
  if (!(await _hasPreorderSchema())) return null;
  const result = await pool.query(
    `SELECT mi.id, mi.name
     FROM menu_items mi
     WHERE mi.company_id = $1
       AND mi.preorder_only = true
       AND (
         mi.id = ANY($2::int[])
         OR EXISTS (
           SELECT 1
           FROM promotion_items pi
           JOIN promotions p ON p.id = pi.promotion_id
           WHERE pi.menu_item_id = mi.id
             AND p.company_id = $1
             AND p.id = ANY($3::int[])
         )
       )
     ORDER BY mi.id
     LIMIT 1`,
    [companyId, menuItemIds, promotionIds],
  );
  const item = result.rows[0];
  if (!item) return null;
  // Encomenda só obriga o agendamento; a antecedência é a da loja ("A partir
  // de"), validada abaixo junto com a janela. preorder_lead_days não vale mais.
  return { itemName: item.name };
};

const _collectStockRequirements = (items) => {
  const requiredByItem = new Map();
  const add = (menuItemId, quantity) => {
    const id = Number(menuItemId);
    const qty = Number(quantity);
    if (!Number.isInteger(id) || id <= 0) return;
    if (!Number.isInteger(qty) || qty <= 0) {
      throw Object.assign(new Error("A quantidade de cada produto deve ser um número inteiro maior que zero."), {
        status: 400,
      });
    }
    requiredByItem.set(id, (requiredByItem.get(id) || 0) + qty);
  };

  for (const item of items) {
    if (item.menu_item_id != null) {
      add(item.menu_item_id, item.quantity);
      continue;
    }
    // Compatibilidade com o payload de combo não expandido: cada subitem usa a
    // quantidade configurada no combo multiplicada pela quantidade do combo.
    if (item.promotion_id && Array.isArray(item.promotion_items)) {
      const comboQuantity = Number(item.quantity ?? 1);
      if (!Number.isInteger(comboQuantity) || comboQuantity <= 0) {
        throw Object.assign(new Error("A quantidade do combo deve ser maior que zero."), {
          status: 400,
        });
      }
      for (const sub of item.promotion_items) {
        add(sub?.menu_item_id, Number(sub?.quantity ?? 1) * comboQuantity);
      }
    }
  }
  return requiredByItem;
};


const _buildAddressLine = (row) => {
  if (!row) return null;
  const parts = [];
  const street = row.street || null;
  const number = row.number || null;
  if (street) {
    parts.push(number ? `${street}, ${number}` : street);
  }
  if (row.neighborhood) parts.push(row.neighborhood);
  if (row.city) parts.push(row.city);
  if (row.state) parts.push(row.state);
  if (row.zip_code) parts.push(row.zip_code);
  return parts.length ? parts.join(", ") : null;
};

// Aceita slug, UUID público ou id numérico (retrocompatível com os links
// antigos `/order?company={id}`).
const _COMPANY_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const getCompanyPublicMenu = async (companyRef, customer = {}) => {
  const ref = String(companyRef).trim();
  const byUuid = _UUID_RE.test(ref);
  const byId = /^\d+$/.test(ref);
  const hasCompanySlug = await columnExists("companies", "slug");
  const normalizedSlugRef = ref.toLowerCase();
  const bySlug =
    !byUuid &&
    !byId &&
    hasCompanySlug &&
    _COMPANY_SLUG_RE.test(normalizedSlugRef);
  if (!byUuid && !byId && !bySlug) return null;
  const slugSelect = hasCompanySlug ? "slug," : "NULL::text AS slug,";
  const lookupColumn = byUuid ? "uuid" : byId ? "id" : "slug";
  // accepts_scheduling pode não ter sido migrada; sem a coluna devolve false.
  const hasScheduling = await columnExists("companies", "accepts_scheduling");
  const schedulingCol = hasScheduling ? "accepts_scheduling," : "false AS accepts_scheduling,";
  const hasEstimatedPrepTime = await columnExists("companies", "estimated_prep_time_minutes");
  const estimatedPrepTimeCol = hasEstimatedPrepTime
    ? "COALESCE(estimated_prep_time_minutes, 40) AS estimated_prep_time_minutes,"
    : "40 AS estimated_prep_time_minutes,";
  // Janela de agendamento (min/max dias) — fallback 0/7 sem a coluna migrada.
  const hasSchedWindow = await columnExists("companies", "scheduling_min_days");
  const schedWindowCols = hasSchedWindow
    ? "COALESCE(scheduling_min_days, 0) AS scheduling_min_days, COALESCE(scheduling_max_days, 7) AS scheduling_max_days,"
    : "0 AS scheduling_min_days, 7 AS scheduling_max_days,";
  // Só dias abertos (true, padrão) vs todos os dias (false) — fallback true.
  const hasOpenDaysOnly = await columnExists("companies", "scheduling_open_days_only");
  const openDaysOnlyCol = hasOpenDaysOnly
    ? "COALESCE(scheduling_open_days_only, true) AS scheduling_open_days_only,"
    : "true AS scheduling_open_days_only,";
  // Antecedência mínima em horas (alternativa aos dias) — fallback 0.
  const hasSchedMinHours = await columnExists("companies", "scheduling_min_hours");
  const schedMinHoursCol = hasSchedMinHours
    ? "COALESCE(scheduling_min_hours, 0) AS scheduling_min_hours,"
    : "0 AS scheduling_min_hours,";
  const hasManualUntil = await columnExists("companies", "manual_open_until");
  const manualUntilCol = hasManualUntil ? "manual_open_until," : "NULL::timestamptz AS manual_open_until,";
  const companyRes = await pool.query(
    `SELECT id, uuid, ${slugSelect} name, description, phone, status, manual_open, ${manualUntilCol}
            COALESCE(timezone, '${DEFAULT_TIMEZONE}') AS timezone,
            logo_url, banner_url, brand_color,
            accepts_delivery, accepts_pickup, ${schedulingCol}
            ${estimatedPrepTimeCol}
            ${schedWindowCols}
            ${openDaysOnlyCol}
            ${schedMinHoursCol}
            cuisine_type, dietary_restrictions, custom_dietary_restrictions,
            stripe_account_id, stripe_charges_enabled,
            pagarme_recipient_id, pagarme_charges_enabled
     FROM companies WHERE ${lookupColumn} = $1`,
    [bySlug ? normalizedSlugRef : ref],
  );
  const company = companyRes.rows[0];
  if (!company) return null;

  // A partir daqui todas as subconsultas usam o id numérico resolvido.
  const companyId = company.id;

  // Self-heal do status Stripe: a conta está conectada mas ainda marcada como
  // não habilitada localmente. Isso acontece quando o webhook `account.updated`
  // não chegou (ex.: ambiente sem endpoint público / localhost). Sincroniza sob
  // demanda com a Stripe — só ocorre enquanto a conta está pendente; assim que
  // `charges_enabled` vira true, a coluna é persistida e esta chamada não repete.
  let stripeEnabled = company.stripe_charges_enabled === true;
  if (!stripeEnabled && company.stripe_account_id) {
    try {
      const status = await stripeService.refreshAccountStatus(companyId);
      stripeEnabled = status.charges_enabled === true;
    } catch (_) {
      // Falha ao sincronizar com a Stripe não deve derrubar o menu público.
    }
  }

  // Pagar.me (provedor online atual — substitui a Stripe). Mesmo self-heal: se o
  // recebedor existe mas ainda não está marcado como habilitado localmente,
  // sincroniza sob demanda com o Pagar.me.
  let pagarmeEnabled = company.pagarme_charges_enabled === true;
  if (!pagarmeEnabled && company.pagarme_recipient_id) {
    try {
      const status = await pagarmeService.refreshRecipientStatus(companyId);
      pagarmeEnabled = status.charges_enabled === true;
    } catch (_) {
      // Falha ao sincronizar com o Pagar.me não deve derrubar o menu público.
    }
  }

  const hoursRes = await pool.query(
    "SELECT weekday, opens_at, closes_at, is_closed FROM company_opening_hours WHERE company_id = $1 ORDER BY weekday",
    [companyId],
  );

  // Mesma regra do header/dashboard: fuso da empresa, turnos que viram a
  // madrugada e exceção manual que expira na virada do horário.
  const openStatus = resolveOpenStatus(
    hoursRes.rows,
    company.manual_open,
    new Date(),
    company.timezone,
    company.manual_open_until,
  );
  const isOpen = openStatus.is_open;
  company.manual_open = openStatus.manual_open;
  delete company.manual_open_until;

  // Selos do produto: só seleciona a coluna se ela já existir (a migration em
  // DB_CHANGES_NEEDED.md pode não ter sido aplicada). Sem ela, devolve array vazio.
  const [hasItemSelos, hasStockControl, hasPreorder, hasServices, hasImages, hasProfessionals] = await Promise.all([
    columnExists("menu_items", "dietary_restrictions"),
    _hasStockControlSchema(),
    _hasPreorderSchema(),
    _serviceSchemaColumns(),
    tableExists("menu_item_images"),
    _hasProfessionalsSchema(),
  ]);
  const selosSelect = hasItemSelos
    ? "mi.dietary_restrictions,"
    : "NULL::text[] AS dietary_restrictions,";
  const stockSelect = hasStockControl
    ? `COALESCE(mi.stock_unlimited, true) AS stock_unlimited,
       CASE WHEN COALESCE(mi.stock_unlimited, true) THEN NULL ELSE mi.stock_quantity END AS stock_quantity,
       CASE WHEN COALESCE(mi.stock_unlimited, true) THEN NULL ELSE mi.low_stock_threshold END AS low_stock_threshold,`
    : `true AS stock_unlimited,
       NULL::integer AS stock_quantity,
       NULL::integer AS low_stock_threshold,`;
  const preorderSelect = hasPreorder
    ? `COALESCE(mi.preorder_only, false) AS preorder_only,
       mi.preorder_lead_days,`
    : `false AS preorder_only,
       NULL::integer AS preorder_lead_days,`;

  // Galeria (capa continua em image_url) e campos de serviço.
  const imagesSelect = hasImages
    ? `COALESCE((SELECT json_agg(img.url ORDER BY img.position, img.id)
                 FROM menu_item_images img WHERE img.menu_item_id = mi.id), '[]'::json) AS images,`
    : `'[]'::json AS images,`;
  const serviceSelect = [
    hasServices.itemType ? "mi.item_type" : "'product'::text AS item_type",
    hasServices.durationMinutes ? "mi.duration_minutes" : "NULL::integer AS duration_minutes",
    hasServices.bufferMinutes ? "mi.buffer_minutes" : "0 AS buffer_minutes",
    hasServices.priceType ? "mi.price_type" : "'fixed'::text AS price_type",
  ].join(", ") + ",";

  const menuRes = await pool.query(
    `SELECT mi.id, mi.name, mi.description, mi.price, ${_coverSelect(hasImages)}, mi.category_id,
            mi.prep_time_minutes, mi.featured, ${stockSelect} ${selosSelect} ${preorderSelect}
            ${imagesSelect} ${serviceSelect}
            mc.name AS category_name, mc.sort_order AS cat_sort,
            EXISTS(
              SELECT 1 FROM product_option_groups pog
              WHERE pog.product_id = mi.id
            ) AS has_options,
            COALESCE((
              SELECT SUM(oi.quantity)
              FROM order_items oi
              JOIN orders o2 ON o2.id = oi.order_id
              WHERE oi.menu_item_id = mi.id
                AND o2.company_id = mi.company_id
                AND o2.status NOT IN (6, 7)
            ), 0) AS sales_count
     FROM menu_items mi
     LEFT JOIN menu_categories mc ON mc.id = mi.category_id
     WHERE mi.company_id = $1 AND mi.available = true AND mi.deleted_at IS NULL
       ${await subscriptionFilter("mi")}
     ORDER BY COALESCE(mc.sort_order, 9999), mc.id NULLS LAST, COALESCE(mi.display_order, mi.id)`,
    [companyId],
  );

  const includedBenefits = await loadIncludedBenefits(pool, {
    companyId,
    customerUserId: customer.customerUserId,
    clientId: customer.clientId,
    phone: customer.phone,
  });

  // Desconto de campanha ativo: aplica o preço promocional (final_price) no menu
  // público para o cliente ver, mantendo o preço original para o "de/por".
  const activeCampaignPrices = await campaignsService.getActivePricesMap(companyId);
  for (const item of menuRes.rows) {
    const camp = activeCampaignPrices.get(Number(item.id));
    if (camp && camp.final_price < Number(item.price ?? 0)) {
      item.original_price = Number(item.price ?? 0);
      item.campaign_price = camp.final_price;
      item.campaign_discount_percent = camp.discount_percent;
      item.price = camp.final_price; // preço efetivo exibido/cobrado
    }
    const availableBenefits = includedBenefits.get(Number(item.id)) || [];
    const remaining = availableBenefits.reduce((sum, benefit) => sum + benefit.remaining, 0);
    item.regular_price = Number(item.price ?? 0);
    item.free_quantity_remaining = remaining;
    if (remaining > 0) {
      item.original_price ??= Number(item.price ?? 0);
      item.price = 0;
      item.subscription_included = true;
    }
  }

  // Serviços não vão para o carrinho: saem das categorias e voltam em
  // `services`, com os profissionais. São agendados por POST /public/bookings.
  const productRows = menuRes.rows.filter((item) => item.item_type !== "service");
  const services = menuRes.rows.filter((item) => item.item_type === "service");
  if (services.length && hasProfessionals) {
    const profRes = await pool.query(
      `SELECT ps.menu_item_id, p.id, p.name, p.photo_url, p.bio,
              ps.price_override, ps.duration_override
       FROM professional_services ps
       JOIN professionals p ON p.id = ps.professional_id AND p.active = TRUE
       WHERE p.company_id = $1 AND ps.menu_item_id = ANY($2::int[])
       ORDER BY p.name`,
      [companyId, services.map((item) => item.id)],
    );
    const byItem = new Map();
    for (const row of profRes.rows) {
      const { menu_item_id: itemId, ...professional } = row;
      if (!byItem.has(itemId)) byItem.set(itemId, []);
      byItem.get(itemId).push(professional);
    }
    for (const item of services) item.professionals = byItem.get(item.id) || [];
  } else {
    for (const item of services) item.professionals = [];
  }
  // Produtos sugeridos por serviço ("Leve junto"), na ordem definida no painel,
  // com o desconto (%) de cada um — só exibição; o agendamento recalcula.
  if (services.length && (await tableExists("service_related_products"))) {
    const hasDiscount = await columnExists("service_related_products", "discount_percent");
    const relRes = await pool.query(
      `SELECT service_id, array_agg(product_id ORDER BY position, product_id) AS ids,
              ${hasDiscount
                ? "json_object_agg(product_id::text, COALESCE(discount_percent, 0))"
                : "'{}'::json"} AS discounts
       FROM service_related_products
       WHERE service_id = ANY($1::int[])
       GROUP BY service_id`,
      [services.map((item) => item.id)],
    );
    const byService = new Map(relRes.rows.map((r) => [r.service_id, r]));
    for (const item of services) {
      const rel = byService.get(item.id);
      item.related_product_ids = rel?.ids || [];
      item.related_product_discounts = Object.fromEntries(
        Object.entries(rel?.discounts || {})
          .map(([id, pct]) => [id, Number(pct)])
          .filter(([, pct]) => pct > 0),
      );
    }
  } else {
    for (const item of services) {
      item.related_product_ids = [];
      item.related_product_discounts = {};
    }
  }

  const subscriptions = await _listPublicSubscriptions(companyId, { pagarmeEnabled, hasImages });
  const pagarmeAcceptedMethods = pagarmeEnabled
    ? await pagarmeAcceptedMethodsService.getAcceptedMethods(companyId)
    : { pix: false, card: false };

  const categoriesMap = new Map();
  const uncategorized = [];

  for (const item of productRows) {
    if (item.category_id) {
      if (!categoriesMap.has(item.category_id)) {
        categoriesMap.set(item.category_id, { id: item.category_id, name: item.category_name, items: [] });
      }
      categoriesMap.get(item.category_id).items.push(item);
    } else {
      uncategorized.push(item);
    }
  }

  const promotionPreorderFields = hasPreorder
    ? `'preorder_only', COALESCE(mi.preorder_only, false),
                  'preorder_lead_days', mi.preorder_lead_days,`
    : `'preorder_only', false,
                  'preorder_lead_days', NULL,`;
  // Combo exclusivo de campanha só aparece enquanto o desconto dela vale.
  const comboGate = await campaignsService.comboGateSql("p");
  const promotionsRes = await pool.query(
    `SELECT p.id, p.name, p.description, p.image_url, p.active,
            p.original_price, p.discount_percent, p.final_price,
            COALESCE(
              json_agg(
                json_build_object(
                  'id', pi.id,
                  'menu_item_id', pi.menu_item_id,
                  'quantity', pi.quantity,
                  'name', mi.name,
                  'price', mi.price,
                  'image_url', mi.image_url,
                  'subtotal', (COALESCE(mi.price, 0) * pi.quantity),
                  ${promotionPreorderFields}
                  'has_options', EXISTS (
                    SELECT 1 FROM product_option_groups pog WHERE pog.product_id = pi.menu_item_id
                  )
                )
                ORDER BY pi.id
              ) FILTER (WHERE pi.id IS NOT NULL),
              '[]'
            ) AS items
     FROM promotions p
     LEFT JOIN promotion_items pi ON pi.promotion_id = p.id
     LEFT JOIN menu_items mi ON mi.id = pi.menu_item_id
     WHERE p.company_id = $1 AND p.active = true${comboGate}
     GROUP BY p.id
     ORDER BY p.updated_at DESC, p.id DESC`,
    [companyId],
  );

  const paymentMethodsRes = await pool.query(
    `SELECT id, type, label, description, active
     FROM payment_methods
     WHERE company_id = $1 AND active = true
     ORDER BY id`,
    [companyId],
  );

  const prefsRes = await pool.query(
    `SELECT
       max_distance_meters_delivery,
       kilometer_price,
       max_distance_meters_free_delivery,
       min_price_order,
       min_tax_delivery,
       COALESCE(
         (to_jsonb(company_preferences)->>'accepts_orders_outside_delivery_area')::boolean,
         false
       ) AS accepts_orders_outside_delivery_area
     FROM company_preferences
     WHERE company_id = $1
     ORDER BY id DESC
     LIMIT 1`,
    [companyId],
  );

  const companyAddressRes = await pool.query(
    `SELECT
       street, number, neighborhood, city, state, zip_code,
       latitude, longitude
     FROM company_addresses
     WHERE company_id = $1
     ORDER BY id DESC
     LIMIT 1`,
    [companyId],
  );

  const companyAddress = companyAddressRes.rows[0] || null;
  const companyAddressText = _buildAddressLine(companyAddress);
  const companyLat = toNumber(companyAddress?.latitude);
  const companyLng = toNumber(companyAddress?.longitude);

  // Regras de agenda (fuso, janela, cancelamento) para o fluxo de serviços.
  const booking = services.length
    ? await bookingService.publicBookingInfo(companyId)
    : { enabled: false };

  return {
    company,
    is_open: isOpen,
    // Próxima abertura/fechamento e fuso da loja: o cardápio calcula e exibe
    // horários no fuso da empresa, não no do navegador.
    next_change_at: openStatus.next_change_at,
    timezone: openStatus.timezone,
    utc_offset_minutes: openStatus.utc_offset_minutes,
    opening_hours: hoursRes.rows,
    categories: Array.from(categoriesMap.values()),
    uncategorized,
    services,
    // Assinaturas (Fase 3): vendidas só como assinatura, fora do carrinho.
    subscriptions,
    booking,
    promotions: promotionsRes.rows,
    payment_methods: paymentMethodsRes.rows,
    // Pagamento online via Stripe (contas conectadas). Mantido por compat.; o
    // provedor ativo passou a ser o Pagar.me.
    stripe: {
      enabled: stripeEnabled,
      publishable_key: stripeEnabled ? (process.env.STRIPE_PUBLISHABLE_KEY || null) : null,
    },
    // Pagamento online via Pagar.me (recebedores + split). `enabled` reflete se o
    // recebedor da loja está ativo. `public_key` (pk_...) é usada no cliente para
    // tokenizar o cartão (pagarme.js) sem expor a secret key.
    pagarme: {
      enabled: pagarmeEnabled,
      // Formas online aceitas pela loja (controle interno do Arbian): o
      // checkout só mostra/aceita as ativas.
      accepted_methods: pagarmeAcceptedMethods,
      public_key: pagarmeEnabled ? (process.env.PAGARME_PUBLIC_KEY || null) : null,
      saved_cards_enabled: pagarmeEnabled && pagarmeService.savedCardsAvailable(),
      three_ds_enabled: pagarmeEnabled && pagarmeService.threeDsAvailable(),
      // Nome exibido na fatura do cartão (env PAGARME_STATEMENT_DESCRIPTOR, com
      // fallback para o nome da loja). O cliente usa no payload 3DS, dentro de
      // credit_card.statement_descriptor, alinhado à cobrança feita no servidor.
      statement_descriptor: pagarmeEnabled ? pagarmeService.statementDescriptor(company.name) : null,
    },
    company_preferences: prefsRes.rows[0] || null,
    company_address: companyAddress
      ? {
          ...companyAddress,
          latitude: companyLat,
          longitude: companyLng,
          formatted_address: companyAddressText,
        }
      : null,
  };
};

const _geocodeAddress = async (addressLine) => {
  if (!MAPS_KEY || !addressLine) return null;
  try {
    const { data } = await axios.get("https://maps.googleapis.com/maps/api/geocode/json", {
      params: {
        address: addressLine,
        key: MAPS_KEY,
        language: "pt-BR",
        region: "br",
      },
    });
    const loc = data?.results?.[0]?.geometry?.location;
    if (loc && Number.isFinite(loc.lat) && Number.isFinite(loc.lng)) {
      return { lat: loc.lat, lng: loc.lng };
    }
    return null;
  } catch (_) {
    return null;
  }
};

const calculatePublicDeliveryFee = async ({ company_id, destination_lat, destination_lng }) => {
  const companyAddressRes = await pool.query(
    `SELECT id, latitude, longitude, street, number, neighborhood, city, state, zip_code
     FROM company_addresses
     WHERE company_id = $1
     ORDER BY id DESC
     LIMIT 1`,
    [company_id],
  );
  const prefsRes = await pool.query(
    `SELECT
       max_distance_meters_delivery,
       kilometer_price,
       max_distance_meters_free_delivery,
       min_price_order,
       min_tax_delivery,
       COALESCE(
         (to_jsonb(company_preferences)->>'accepts_orders_outside_delivery_area')::boolean,
         false
       ) AS accepts_orders_outside_delivery_area
     FROM company_preferences
     WHERE company_id = $1
     ORDER BY id DESC
     LIMIT 1`,
    [company_id],
  );

  const companyAddress = companyAddressRes.rows[0] || null;
  const prefs = prefsRes.rows[0] || {};
  if (!companyAddress) {
    return {
      ok: false,
      reason: "company_address_missing",
      message: "Endereço da empresa não configurado.",
    };
  }

  let originLat = toNumber(companyAddress.latitude);
  let originLng = toNumber(companyAddress.longitude);

  // Fallback: geocodificar o endereço da empresa se lat/lng não estão salvos
  if (originLat === null || originLng === null) {
    const addressLine = _buildAddressLine(companyAddress);
    const geo = await _geocodeAddress(addressLine);
    if (geo) {
      originLat = geo.lat;
      originLng = geo.lng;
      // Persistir para próximas chamadas
      try {
        await pool.query(`UPDATE company_addresses SET latitude = $1, longitude = $2 WHERE id = $3`, [originLat, originLng, companyAddress.id]);
      } catch (_) {
        // não-fatal: usamos o valor geocoded em memória mesmo se o UPDATE falhar
      }
    }
  }

  const destLat = toNumber(destination_lat);
  const destLng = toNumber(destination_lng);
  if (originLat === null || originLng === null || destLat === null || destLng === null) {
    return {
      ok: false,
      reason: "invalid_coordinates",
      message: "Não foi possível localizar o endereço da empresa. Confira o cadastro do endereço com CEP e número.",
    };
  }
  if (!MAPS_KEY) {
    return {
      ok: false,
      reason: "maps_key_missing",
      message: "Google API key não configurada.",
    };
  }

  const { data } = await axios.get("https://maps.googleapis.com/maps/api/distancematrix/json", {
    params: {
      origins: `${originLat},${originLng}`,
      destinations: `${destLat},${destLng}`,
      key: MAPS_KEY,
      language: "pt-BR",
      units: "metric",
    },
  });

  console.log(data);

  const element = data?.rows?.[0]?.elements?.[0];
  if (!element || element.status !== "OK") {
    return {
      ok: false,
      reason: "distance_not_found",
      message: "Não foi possível calcular a distância de entrega.",
    };
  }

  const distanceMeters = toNumber(element.distance?.value) ?? 0;
  const distanceKm = distanceMeters / 1000;
  const kilometerPrice = toNumber(prefs.kilometer_price) ?? 0;
  const maxDistance = toNumber(prefs.max_distance_meters_delivery);
  const freeDistance = toNumber(prefs.max_distance_meters_free_delivery);
  const minTax = toNumber(prefs.min_tax_delivery) ?? 0;

  const exceedsMax = maxDistance !== null && distanceMeters > maxDistance;
  const acceptsOutsideArea = prefs.accepts_orders_outside_delivery_area === true;
  const deliveryFeePendingAgreement = exceedsMax && acceptsOutsideArea;
  const isFree = freeDistance !== null && distanceMeters <= freeDistance;
  let deliveryFee = 0;
  if (!isFree && !deliveryFeePendingAgreement) {
    deliveryFee = distanceKm * kilometerPrice;
    if (minTax > 0) {
      deliveryFee = Math.max(minTax, deliveryFee);
    }
  }

  return {
    ok: !exceedsMax || acceptsOutsideArea,
    reason: exceedsMax ? "distance_exceeded" : null,
    message: deliveryFeePendingAgreement
      ? "Endereço fora da área de entrega. O frete será combinado pelo WhatsApp."
      : exceedsMax
        ? "Endereço fora da área de entrega."
        : null,
    distance_meters: distanceMeters,
    distance_text: element.distance?.text || `${distanceKm.toFixed(1)} km`,
    duration_text: element.duration?.text || null,
    delivery_fee: Number(deliveryFee.toFixed(2)),
    is_free_delivery: isFree && !deliveryFeePendingAgreement,
    outside_delivery_area: exceedsMax,
    delivery_fee_pending_agreement: deliveryFeePendingAgreement,
    max_distance_meters_delivery: maxDistance,
    max_distance_meters_free_delivery: freeDistance,
    kilometer_price: kilometerPrice,
    min_tax_delivery: minTax,
    min_price_order: toNumber(prefs.min_price_order),
  };
};

// Busca mínima do cliente por telefone. Devolve nome + e-mail + CPF salvos para
// pré-preencher o checkout/pagamento e evitar redigitar. É o mesmo nível de
// confiança dos endereços salvos (GET /public/addresses?phone=), que também
// resolvem por telefone. E-mail vem de user_identifiers; CPF de clients.document
// (ambos salvos no pagamento).
const _clientEmailSubquery = `(
  SELECT ui.value_norm FROM user_identifiers ui
  WHERE ui.user_id = cl.user_id AND ui.type = 'email' AND ui.revoked_at IS NULL
  ORDER BY ui.verified_at DESC NULLS LAST, ui.last_seen_at DESC NULLS LAST, ui.id DESC
  LIMIT 1
) AS email`;

// Só diz SE o aniversário já foi informado (o checkout não pergunta de novo);
// a data em si não é exposta a quem só sabe o telefone.
const _hasBirthDateSql = async () =>
  (await columnExists("clients", "birth_date")) ? "(cl.birth_date IS NOT NULL) AS has_birth_date" : "NULL::boolean AS has_birth_date";

const findClientByPhone = async (phone, companyId) => {
  const norm = normalizePhone(phone);
  const hasBirthDate = await _hasBirthDateSql();
  if (!norm) {
    // Telefone fora do padrão: cai no match exato (retrocompatível).
    const r = await pool.query(
      `SELECT cl.id, cl.company_id, cl.name, cl.phone, cl.document, ${_clientEmailSubquery}, ${hasBirthDate}
       FROM clients cl
       WHERE cl.phone = $1 AND cl.company_id = $2 AND cl.deactivated_at IS NULL
       ORDER BY (cl.user_id IS NOT NULL) DESC, cl.id ASC
       LIMIT 1`,
      [phone, companyId],
    );
    return r.rows[0] || null;
  }
  const result = await pool.query(
    `SELECT cl.id, cl.company_id, cl.name, cl.phone, cl.document, ${_clientEmailSubquery}, ${hasBirthDate}
     FROM clients cl
     WHERE cl.company_id = $2 AND cl.deactivated_at IS NULL
       AND normalize_phone(cl.phone) = $1
     ORDER BY (cl.user_id IS NOT NULL) DESC, cl.id ASC
     LIMIT 1`,
    [norm, companyId],
  );
  return result.rows[0] || null;
};

// Cadastro no fluxo público: NÃO cria mais um client por endereço.
// Resolve a identidade global pelo telefone e devolve o client (company_id, user_id)
// — criando-o só se ainda não existir. O endereço, quando enviado, é salvo na
// camada global (user_addresses), nunca em clients.
// Aniversário opcional informado no checkout (clients.birth_date). No cadastro
// público só preenche quando ainda está vazio (quem só sabe o telefone não
// sobrescreve o que já existe). Sem a coluna, ignora.
const _fillPublicBirthDate = async (client, rawBirthDate, { overwrite = false } = {}) => {
  const value = parseBirthDate(rawBirthDate, { strict: true });
  if (!client?.id || !value || !(await columnExists("clients", "birth_date"))) return client;
  const r = await pool.query(
    `UPDATE clients SET birth_date = $2
      WHERE id = $1${overwrite ? "" : " AND birth_date IS NULL"}
      RETURNING to_char(birth_date, 'YYYY-MM-DD') AS birth_date`,
    [client.id, value],
  );
  return r.rows[0] ? { ...client, birth_date: r.rows[0].birth_date } : client;
};

const createPublicClient = async (data) => {
  // Valida a data antes de criar qualquer cadastro.
  parseBirthDate(data.birth_date, { strict: true });
  const client = await _createPublicClient(data);
  return _fillPublicBirthDate(client, data.birth_date);
};

const _createPublicClient = async ({ company_id, name, phone, street, number, complement, neighborhood, city, state, zip_code, latitude, longitude, authenticated_user_id }) => {
  if (authenticated_user_id) {
    const { client, userId } = await identityService.resolveClientForUser({
      companyId: Number(company_id),
      userId: authenticated_user_id,
      phone: phone ? String(phone) : null,
      name: name ? String(name) : null,
    });
    if (street) {
      try {
        await identityService.createAddress(userId, {
          label: "Casa", street, number, complement, neighborhood,
          city, state, zip: zip_code, latitude, longitude,
        });
      } catch (e) {
        console.error("createPublicClient: falha ao salvar endereço do usuário autenticado:", e.message);
      }
    }
    return client;
  }
  if (!phone) {
    // Sem telefone não há como resolver identidade; mantém client "solto" (raro).
    const r = await pool.query(
      `INSERT INTO clients (company_id, name, phone) VALUES ($1, $2, NULL) RETURNING *`,
      [company_id, name ?? "Cliente"],
    );
    return r.rows[0];
  }

  const { client, userId } = await identityService.resolveClientByPhone({
    companyId: Number(company_id),
    phone: String(phone),
    name: name ? String(name) : null,
  });

  // Se veio endereço junto do cadastro, persiste como endereço salvo do usuário.
  if (street) {
    try {
      await identityService.createAddress(userId, {
        label: "Casa", street, number, complement, neighborhood,
        city, state, zip: zip_code, latitude, longitude,
      });
    } catch (e) {
      console.error("createPublicClient: falha ao salvar endereço do usuário:", e.message);
    }
  }
  return client;
};

const updatePublicClient = async ({ id, name, phone, birth_date }) => {
  parseBirthDate(birth_date, { strict: true });
  // Prova de posse: o cliente só pode editar o próprio cadastro provando conhecer
  // o telefone atualmente registrado (o app público sempre envia o telefone do
  // próprio cliente). Impede IDOR — editar o cadastro de outro cliente por id.
  // Endereço saiu de clients (FASE E) → é gerido por /public/addresses (user_addresses).
  const normalized = _normalizePhone(phone);
  if (!normalized) return { _forbidden: true };

  const result = await pool.query(
    `UPDATE clients
     SET name = $2, phone = $3, updated_at = NOW()
     WHERE id = $1
       AND normalize_phone(COALESCE(phone, '')) = $4
     RETURNING *`,
    // $3: salva o telefone canônico (com 55). $4: compara de forma canônica
    // (funciona quer o telefone salvo esteja com ou sem 55).
    [id, name, normalized, normalized],
  );
  // Nenhuma linha → id inexistente OU telefone não confere (acesso negado).
  if (!result.rows[0]) return { _forbidden: true };
  return _fillPublicBirthDate(withBirthDate(result.rows[0]), birth_date, { overwrite: true });
};

// Snapshot imutável para a cobrança: um pedido não pode trocar de endereço quando
// o cliente altera sua agenda de endereços depois do checkout.
const _deliveryAddressSnapshot = (value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const text = (field, limit) => {
    const raw = String(value[field] ?? "").trim();
    return raw ? raw.slice(0, limit) : null;
  };
  const snapshot = {
    street: text("street", 255),
    number: text("number", 32),
    complement: text("complement", 128),
    neighborhood: text("neighborhood", 128),
    city: text("city", 100),
    state: text("state", 2)?.toUpperCase() || null,
    zip: String(value.zip ?? value.zip_code ?? "").replace(/\D/g, "").slice(0, 8) || null,
  };
  return snapshot.street && snapshot.city && snapshot.state && snapshot.zip ? snapshot : null;
};

// Troco no dinheiro: regras compartilhadas com o "Novo pedido" do painel.
const _brl = changeForHelpers.brl;
const _parseChangeFor = changeForHelpers.parseChangeFor;
const _assertChangeForCoversTotal = changeForHelpers.assertChangeForCoversTotal;

const createPublicOrder = async (data) => {
  const { company_id, notes, items, scheduled_for } = data;
  // O corpo pode trazer o id como string; a conferência de dono e a gravação usam o mesmo número.
  const client_id = Number(data.client_id);
  const payment_method_id = data.payment_method_id == null ? null : Number(data.payment_method_id);
  // A rota aceita pedido sem login, então os ids do corpo sempre passam por aqui.
  await assertIdsBelongToCompany(
    "clients",
    [client_id],
    company_id,
    "Atualize sua identificação antes de finalizar este pedido.",
  );
  await assertIdsBelongToCompany(
    "payment_methods",
    [payment_method_id],
    company_id,
    "Forma de pagamento indisponível.",
  );
  if (data.authenticated_user_id) {
    const owner = await pool.query(
      `SELECT 1 FROM clients
       WHERE id = $1 AND company_id = $2 AND user_id = $3 AND deactivated_at IS NULL
       LIMIT 1`,
      [client_id, company_id, data.authenticated_user_id],
    );
    if (!owner.rows[0]) {
      throw Object.assign(
        new Error("Atualize sua identificação antes de finalizar este pedido."),
        { status: 403 },
      );
    }
  }
  // Provedor de pagamento online ('pagarme' | 'stripe'). Gravado já na criação
  // para que o pedido nasça com "pagamento pendente" e o cliente pague online.
  const ONLINE_PROVIDERS = ["pagarme", "stripe"];
  const payment_provider = ONLINE_PROVIDERS.includes(data.payment_provider) ? data.payment_provider : null;

  // Troco só vale para dinheiro (payment_methods.type = 4) sem provedor online.
  let change_for = null;
  const requestedChangeFor = _parseChangeFor(data.change_for);
  if (requestedChangeFor != null && !payment_provider && payment_method_id) {
    const pmTypeRes = await pool.query(
      "SELECT type FROM payment_methods WHERE id = $1 AND company_id = $2",
      [payment_method_id, company_id],
    );
    if (String(pmTypeRes.rows[0]?.type ?? "") === "4") change_for = requestedChangeFor;
  }

  // Tipo de entrega — coluna BOOLEAN no DB (TRUE = entrega, FALSE = retirada).
  // O payload da API público continua aceitando "delivery" | "pickup".
  const isPickup = data.delivery_type === "pickup" || data.delivery_type === false;
  const delivery_type_bool = !isPickup; // TRUE = delivery

  // Garante que o método escolhido é aceito pela empresa.
  const acceptsRes = await pool.query(
    "SELECT accepts_delivery, accepts_pickup FROM companies WHERE id = $1",
    [company_id],
  );
  const accepts = acceptsRes.rows[0];
  if (accepts) {
    if (isPickup && accepts.accepts_pickup === false) {
      throw new Error("Esta empresa não aceita pedidos para retirada.");
    }
    if (!isPickup && accepts.accepts_delivery === false) {
      throw new Error("Esta empresa não aceita pedidos para entrega.");
    }
  }

  const menuItemIds = [
    ...new Set(items.map((i) => i.menu_item_id).filter(Boolean).map(Number)),
  ];
  const promotionIds = [
    ...new Set(items.map((i) => i.promotion_id).filter(Boolean).map(Number)),
  ];
  const preorderRequirement = await _getPreorderRequirement(
    company_id,
    menuItemIds,
    promotionIds,
  );
  if (preorderRequirement && !scheduled_for) {
    throw Object.assign(
      new Error(
        `"${preorderRequirement.itemName}" é vendido somente sob encomenda. Escolha uma data de agendamento.`,
      ),
      { status: 400, code: "PREORDER_SCHEDULE_REQUIRED" },
    );
  }

  // Agendamento: quando enviado, valida contra a janela [hoje+min, hoje+max]
  // configurada pela empresa (defaults 0/7 sem a coluna migrada). A checagem é
  // por DIA e com 1 dia de tolerância nas pontas para não rejeitar por diferença
  // de fuso — a UI (calendário) é quem restringe finamente os dias/horários.
  if (scheduled_for) {
    const when = new Date(scheduled_for);
    if (isNaN(when.getTime())) {
      throw new Error("Data de agendamento inválida.");
    }
    const now = new Date();
    if (preorderRequirement) {
      if (when <= now) {
        throw Object.assign(
          new Error("Escolha um horário futuro para a encomenda."),
          { status: 400, code: "PREORDER_SCHEDULE_INVALID" },
        );
      }
    }
    let minDays = 0;
    let maxDays = 7;
    if (await columnExists("companies", "scheduling_min_days")) {
      const w = await pool.query(
        "SELECT COALESCE(scheduling_min_days, 0) AS min, COALESCE(scheduling_max_days, 7) AS max FROM companies WHERE id = $1",
        [company_id],
      );
      if (w.rows[0]) {
        minDays = Number(w.rows[0].min);
        maxDays = Number(w.rows[0].max);
      }
    }
    // Início do dia local DA EMPRESA (não do servidor, que roda em UTC).
    const tzRes = await pool.query("SELECT COALESCE(timezone, $2) AS timezone FROM companies WHERE id = $1", [
      company_id,
      DEFAULT_TIMEZONE,
    ]);
    const companyTz = resolveTimezone(tzRes.rows[0]?.timezone);
    const todayLocal = localDate(new Date(), companyTz);
    const dayStart = (offset) => zonedTimeToUtc(addCalendarDays(todayLocal, offset), 0, companyTz);
    let minHours = 0;
    if (await columnExists("companies", "scheduling_min_hours")) {
      const h = await pool.query(
        "SELECT COALESCE(scheduling_min_hours, 0) AS min_hours FROM companies WHERE id = $1",
        [company_id],
      );
      if (h.rows[0]) minHours = Math.max(0, Number(h.rows[0].min_hours) || 0);
    }
    // Antecedência em horas pode empurrar o último dia da janela.
    const minHoursDayOffset = minHours > 0
      ? Math.round(
          (zonedTimeToUtc(localDate(Date.now() + minHours * 3600000, companyTz), 0, companyTz).getTime() -
            dayStart(0).getTime()) /
            86400000,
        )
      : 0;
    maxDays = Math.max(maxDays, minDays, minHoursDayOffset);
    const lower = dayStart(minDays - 1); // tolerância de 1 dia
    const upper = dayStart(maxDays + 2); // +1 dia de tolerância além do fim do dia
    // Horas: tolerância de 1h (relógio do cliente / tempo até finalizar).
    const lowerByHours = new Date(Date.now() + (minHours - 1) * 3600000);
    if (when < lower || when >= upper || (minHours > 0 && when < lowerByHours)) {
      throw new Error("A data de agendamento está fora do período permitido pela loja.");
    }
  }

  // Em retirada: zera taxa e ignora endereço (snapshot vazio).
  // A taxa nunca pode ser negativa (clamp), evitando "desconto" via taxa.
  const delivery_address = isPickup ? null : (data.delivery_address ?? null);
  const delivery_address_snapshot = isPickup ? null : _deliveryAddressSnapshot(data.delivery_address_snapshot);
  let delivery_fee_pending_agreement = false;
  let delivery_distance_meters = null;
  if (!isPickup && data.delivery_fee_pending_agreement === true) {
    const quote = await calculatePublicDeliveryFee({
      company_id,
      destination_lat: data.delivery_lat,
      destination_lng: data.delivery_lng,
    });
    if (quote.delivery_fee_pending_agreement !== true) {
      throw Object.assign(
        new Error(
          quote.message ||
            "Não foi possível confirmar o frete a combinar para este endereço.",
        ),
        { status: 400 },
      );
    }
    delivery_fee_pending_agreement = true;
    delivery_distance_meters = Math.round(Number(quote.distance_meters));
  }
  const delivery_fee = isPickup || delivery_fee_pending_agreement
    ? 0
    : Math.max(0, Number(data.delivery_fee ?? 0));

  // ─── Preços autoritativos do servidor ───────────────────────────────────────
  // NUNCA confiar no `unit_price` enviado pelo cliente. Buscamos o preço real de
  // cada produto (menu_items.price) e de cada combo (promotions.final_price)
  // diretamente no banco, restritos à empresa do pedido. Isso impede fraude de
  // preço (comprar por centavos) sem alterar o payload da API pública.
  const hasStockControl = await _hasStockControlSchema();
  const menuPriceById = new Map();
  // Preço "cheio" (sem campanha) por item — usado para ratear o desconto do combo
  // proporcionalmente, coerente com como `promotions.original_price` foi calculado.
  const rawMenuPriceById = new Map();
  if (menuItemIds.length) {
    // Preço autoritativo com desconto de campanha aplicado quando ativo — é isso
    // que faz o desconto "valer de verdade" no valor cobrado do cliente.
    const activeCampaignPrices = await campaignsService.getActivePricesMap(company_id);
    // Serviços não entram no carrinho (agendamento é outro fluxo).
    const serviceFilter = (await columnExists("menu_items", "item_type")) ? "AND item_type <> 'service'" : "";
    // Item de assinatura só é vendido pelo checkout de assinaturas.
    const subFilter = await subscriptionFilter();
    const r = await pool.query(
      `SELECT id, price
       FROM menu_items
       WHERE company_id = $1
         AND id = ANY($2::int[])
         AND available = true
         AND deleted_at IS NULL
         ${serviceFilter}
         ${subFilter}`,
      [company_id, menuItemIds],
    );
    for (const row of r.rows) {
      const base = Number(row.price ?? 0);
      const camp = activeCampaignPrices.get(Number(row.id));
      rawMenuPriceById.set(Number(row.id), base);
      menuPriceById.set(
        Number(row.id),
        camp ? Math.min(base, camp.final_price) : base,
      );
    }
  }
  // Combo: guarda final_price E original_price para ratear o desconto entre os
  // itens do combo (o final_price é o preço do COMBO INTEIRO, não de cada item).
  // Só combos ativos (e, se for combo de campanha, dentro da validade do
  // desconto). `itemIds` impede aplicar o preço do combo a um produto que não
  // faz parte dele.
  const promoInfoById = new Map();
  if (promotionIds.length) {
    const comboGate = await campaignsService.comboGateSql("p");
    const r = await pool.query(
      `SELECT p.id, p.final_price, p.original_price,
              COALESCE(array_agg(pi.menu_item_id) FILTER (WHERE pi.menu_item_id IS NOT NULL), '{}') AS item_ids
         FROM promotions p
         LEFT JOIN promotion_items pi ON pi.promotion_id = p.id
        WHERE p.company_id = $1 AND p.id = ANY($2::int[]) AND p.active = true${comboGate}
        GROUP BY p.id`,
      [company_id, promotionIds],
    );
    for (const row of r.rows) {
      promoInfoById.set(Number(row.id), {
        final: Number(row.final_price ?? 0),
        original: Number(row.original_price ?? 0),
        itemIds: new Set((row.item_ids || []).map(Number)),
      });
    }
  }

  // Validate purchase goal discounts the client is asking for
  const goalRequests = items
    .filter((it) => it.menu_item_id && it.purchase_goal_id)
    .map((it) => ({ menu_item_id: it.menu_item_id, purchase_goal_id: it.purchase_goal_id }));
  const goalMap = await purchaseGoalsService.validateGoalDiscounts(company_id, goalRequests);

  // Validate & enrich items with options snapshots + goal discount
  const enrichedItems = [];
  for (const item of items) {
    let optionsSnapshot = [];
    let extraPerUnit = 0;
    if (item.menu_item_id && Array.isArray(item.options) && item.options.length > 0) {
      const result = await productOptionsService.validateSelections(item.menu_item_id, item.options);
      optionsSnapshot = result.snapshot;
      extraPerUnit = result.extraTotalPerUnit;
    } else if (item.menu_item_id) {
      // Garante obrigatórios mesmo se cliente não enviou nada
      await productOptionsService.validateSelections(item.menu_item_id, []);
    }

    // Combos: valida e captura as opções de cada item interno do combo. As
    // opções obrigatórias dos sub-itens são exigidas aqui (validateSelections
    // lança se faltarem). O preço do combo permanece o promocional (as opções
    // dos sub-itens não somam preço extra ao combo).
    let comboOptions = [];
    if (item.promotion_id && Array.isArray(item.promotion_items)) {
      for (const sub of item.promotion_items) {
        if (!sub || !sub.menu_item_id) continue;
        const subSelections = Array.isArray(sub.options) ? sub.options : [];
        const result = await productOptionsService.validateSelections(sub.menu_item_id, subSelections);
        if (result.snapshot.length > 0) {
          comboOptions.push({ menu_item_id: sub.menu_item_id, snapshot: result.snapshot });
        }
      }
    }

    const qty = Number(item.quantity ?? 1);
    if (!Number.isInteger(qty) || qty <= 0) {
      throw Object.assign(
        new Error("A quantidade de cada produto deve ser um número inteiro maior que zero."),
        { status: 400 },
      );
    }

    // Preço base resolvido no servidor (ignora o unit_price do cliente).
    let baseUnit;
    if (item.promotion_id) {
      const promoInfo = promoInfoById.get(Number(item.promotion_id));
      if (!promoInfo) {
        throw Object.assign(new Error("Este combo não está mais disponível. Remova-o do carrinho e tente de novo."), { status: 400 });
      }
      if (item.menu_item_id != null && !promoInfo.itemIds.has(Number(item.menu_item_id))) {
        throw Object.assign(new Error("Produto não faz parte deste combo."), { status: 400 });
      }
      if (item.menu_item_id != null) {
        // Combo no formato EXPANDIDO (um pedido-item por produto do combo): o
        // final_price é o preço do combo INTEIRO, então rateamos entre os itens
        // proporcionalmente ao preço cheio de cada um. Assim a soma do grupo é o
        // preço do combo (× quantidade), e não o preço do combo em CADA item.
        // Peso = preço do servidor; cai para o unit_price enviado só como
        // PROPORÇÃO (o total do grupo é fixado pelo ratio, sem risco de fraude).
        const weight = rawMenuPriceById.has(Number(item.menu_item_id))
          ? rawMenuPriceById.get(Number(item.menu_item_id))
          : Number(item.unit_price ?? 0);
        const ratio = promoInfo.original > 0 ? promoInfo.final / promoInfo.original : 1;
        baseUnit = Number((weight * ratio).toFixed(2));
      } else {
        // Combo em LINHA ÚNICA (sem menu_item_id): cobra o preço do combo.
        baseUnit = promoInfo.final;
      }
    } else if (item.menu_item_id) {
      if (!menuPriceById.has(Number(item.menu_item_id))) {
        throw new Error("Item inválido para esta empresa.");
      }
      baseUnit = menuPriceById.get(Number(item.menu_item_id));
    } else {
      throw new Error("Item de pedido sem referência de produto.");
    }

    const goalInfo = goalMap.get(Number(item.menu_item_id));

    let goalDiscountPct = null;
    let goalDiscountPerUnit = 0;
    let goalId = null;
    if (goalInfo && goalInfo.percentage > 0) {
      goalDiscountPct = goalInfo.percentage;
      goalId = goalInfo.goalId;
      // Aplica desconto somente sobre o preço base do produto (não sobre os adicionais)
      goalDiscountPerUnit = Number((baseUnit * (goalDiscountPct / 100)).toFixed(2));
    }

    const finalUnit = Number((baseUnit + extraPerUnit - goalDiscountPerUnit).toFixed(2));
    const subtotal = Number((finalUnit * qty).toFixed(2));
    const goalDiscountAmount = goalDiscountPerUnit > 0 ? Number((goalDiscountPerUnit * qty).toFixed(2)) : null;

    enrichedItems.push({
      ...item,
      unit_price: finalUnit,
      base_unit_price: baseUnit,
      subtotal,
      _options_snapshot: optionsSnapshot,
      _combo_options: comboOptions,
      _purchase_goal_id: goalId,
      _goal_discount_percentage: goalDiscountPct,
      _goal_discount_amount: goalDiscountAmount,
      _extra_per_unit: extraPerUnit,
      _goal_discount_per_unit: goalDiscountPerUnit,
      subscription_id: null,
    });
  }

  const couponCode = data.coupon_code ? String(data.coupon_code).trim() : null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const benefitsByItem = await loadIncludedBenefits(client, {
      companyId: company_id,
      customerUserId: data.authenticated_user_id || null,
      clientId: client_id,
      itemIds: menuItemIds,
      lock: true,
    });
    const remainingByItem = new Map(
      Array.from(benefitsByItem, ([itemId, benefits]) => [
        itemId,
        benefits.map((benefit) => ({ ...benefit })),
      ]),
    );
    const allocatedItems = [];
    for (const item of enrichedItems) {
      const itemId = Number(item.menu_item_id);
      const benefits = !item.promotion_id ? remainingByItem.get(itemId) || [] : [];
      let freeQuantity = 0;
      for (const benefit of benefits) {
        const quantity = Math.min(Number(item.quantity) - freeQuantity, benefit.remaining);
        if (quantity <= 0) continue;
        benefit.remaining -= quantity;
        freeQuantity += quantity;
        allocatedItems.push({
          ...item,
          quantity,
          unit_price: Number(item._extra_per_unit.toFixed(2)),
          subtotal: Number((item._extra_per_unit * quantity).toFixed(2)),
          _purchase_goal_id: null,
          _goal_discount_percentage: null,
          _goal_discount_amount: null,
          subscription_id: benefit.subscriptionId,
        });
        if (freeQuantity >= Number(item.quantity)) break;
      }
      const paidQuantity = Number(item.quantity) - freeQuantity;
      if (paidQuantity > 0) {
        allocatedItems.push({
          ...item,
          quantity: paidQuantity,
          subtotal: Number((item.unit_price * paidQuantity).toFixed(2)),
          _goal_discount_amount: item._goal_discount_per_unit > 0
            ? Number((item._goal_discount_per_unit * paidQuantity).toFixed(2))
            : null,
          subscription_id: null,
        });
      }
    }
    enrichedItems.splice(0, enrichedItems.length, ...allocatedItems);

  const subtotalOrder = enrichedItems.reduce((sum, i) => sum + Number(i.subtotal), 0);
  // Desconto total: somatório dos descontos por item (goals) + desconto manual eventual
  const goalsDiscount = enrichedItems.reduce(
    (sum, i) => sum + Number(i._goal_discount_amount || 0),
    0,
  );
  // Descontos arbitrários enviados pelo cliente são ignorados. Apenas os
  // descontos de metas (goals), validados no servidor, são aplicados — eles já
  // estão embutidos no subtotal por item via goalDiscountPerUnit.
  const manualDiscount = 0;
  const discount = Number((goalsDiscount + manualDiscount).toFixed(2));

  // Taxa de serviço: valor fixo cobrado do cliente SOMENTE em pagamento online
  // (Pagar.me/Stripe). Receita da plataforma — decidida no servidor (não confia no
  // client). Entra no total (é o que o cliente vê e o que o provedor cobra) e é
  // guardada em orders.service_fee. No split/application_fee é retida pela plataforma.
  const SERVICE_FEE_AMOUNT = Number(process.env.PUBLIC_SERVICE_FEE_AMOUNT ?? 1.49);
  const service_fee = payment_provider ? Number(SERVICE_FEE_AMOUNT.toFixed(2)) : 0;

  const totalBeforeCoupon = Number(
    (subtotalOrder + delivery_fee - manualDiscount + service_fee).toFixed(2),
  );
    const tag = await generateUniqueOrderTag(client);

    const stockRequirements = hasStockControl
      ? _collectStockRequirements(enrichedItems)
      : new Map();
    const stockReserved = stockRequirements.size > 0;
    const stockReservationItems = stockReserved
      ? Array.from(stockRequirements, ([menu_item_id, quantity]) => ({
          menu_item_id,
          quantity,
        }))
      : null;
    if (stockReserved) {
      await _reserveStock(client, company_id, stockRequirements);
    }

    // Cupom de desconto: revalida e incrementa o uso atomicamente dentro da
    // transação. Se o cupom ficou inválido, lança erro 400 e faz ROLLBACK.
    // O desconto incide sobre o subtotal dos produtos.
    let couponId = null;
    let couponDiscount = 0;
    if (couponCode) {
      const redeemed = await couponsService.redeemForOrder(client, {
        companyId: company_id,
        code: couponCode,
        clientId: client_id,
        subtotal: subtotalOrder,
        deliveryFee: delivery_fee,
        items: enrichedItems.map((i) => ({
          menu_item_id: i.menu_item_id ?? null,
          subtotal: Number(i.subtotal || 0),
        })),
      });
      couponId = redeemed.coupon_id;
      couponDiscount = redeemed.discount;
    }
    const total = Number((totalBeforeCoupon - couponDiscount).toFixed(2));
    _assertChangeForCoversTotal(change_for, total);
    const hasChangeFor = await columnExists("orders", "change_for");
    // Sem a coluna (migração pendente), o troco vai nas observações do pedido
    // para a loja não perder a informação.
    const changeForNote = change_for != null && !hasChangeFor
      ? `Troco para ${_brl(change_for)}`
      : null;
    const orderNotes = changeForNote
      ? [notes ? String(notes).trim() : "", changeForNote].filter(Boolean).join(" — ")
      : notes ?? null;
    const hasCouponCols =
      (await columnExists("orders", "coupon_id")) &&
      (await columnExists("orders", "coupon_discount"));
    // Status inicial: pedidos com pagamento online nascem em "Pagamento Pendente"
    // (10) e só vão para "Aguardando" (1) quando o pagamento é confirmado. Pedidos
    // sem provedor online (dinheiro/na entrega) começam direto em "Aguardando".
    const initialStatus = payment_provider ? 10 : 1;
    // Sub-método online escolhido pelo cliente ('pix' | 'card'). Só faz sentido
    // quando há provedor online; caso contrário fica NULL.
    // Pagar.me: respeita as formas online aceitas pela loja (Pix e/ou cartão);
    // método desativado é recusado e, com um só aceito, ele já fica gravado.
    const onlineMethod = payment_provider === "pagarme"
      ? await pagarmeAcceptedMethodsService.resolveOnlineMethod(company_id, data.online_payment_method, client)
      : payment_provider && ["pix", "card"].includes(data.online_payment_method)
        ? data.online_payment_method
        : null;
    const hasDeliverySnapshot = await columnExists("orders", "delivery_address_snapshot");
    const hasDeliveryFeeAgreement = await columnExists(
      "orders",
      "delivery_fee_pending_agreement",
    );
    const hasDeliveryDistance = await columnExists(
      "orders",
      "delivery_distance_meters",
    );
    const orderParams = [
      company_id,
      client_id,
      orderNotes,
      subtotalOrder,
      delivery_fee,
      discount,
      total,
      payment_method_id ?? null,
      delivery_address,
      delivery_type_bool,
      scheduled_for ?? null,
      tag,
      payment_provider,
      service_fee,
      onlineMethod,
    ];
    let optionalColumns = "";
    let optionalPlaceholders = "";
    if (hasDeliverySnapshot) {
      orderParams.push(
        delivery_address_snapshot
          ? JSON.stringify(delivery_address_snapshot)
          : null,
      );
      optionalColumns += ", delivery_address_snapshot";
      optionalPlaceholders += `, $${orderParams.length}::jsonb`;
    }
    if (hasDeliveryFeeAgreement) {
      orderParams.push(delivery_fee_pending_agreement);
      optionalColumns += ", delivery_fee_pending_agreement";
      optionalPlaceholders += `, $${orderParams.length}`;
    }
    if (hasDeliveryDistance) {
      orderParams.push(delivery_distance_meters);
      optionalColumns += ", delivery_distance_meters";
      optionalPlaceholders += `, $${orderParams.length}`;
    }
    if (hasChangeFor) {
      orderParams.push(change_for);
      optionalColumns += ", change_for";
      optionalPlaceholders += `, $${orderParams.length}`;
    }
    if (hasCouponCols) {
      orderParams.push(couponId);
      optionalColumns += ", coupon_id";
      optionalPlaceholders += `, $${orderParams.length}`;
      orderParams.push(couponDiscount);
      optionalColumns += ", coupon_discount";
      optionalPlaceholders += `, $${orderParams.length}`;
    }
    if (hasStockControl) {
      orderParams.push(stockReserved);
      optionalColumns += ", stock_reserved";
      optionalPlaceholders += `, $${orderParams.length}`;
      orderParams.push(stockReservationItems ? JSON.stringify(stockReservationItems) : null);
      optionalColumns += ", stock_reservation_items";
      optionalPlaceholders += `, $${orderParams.length}::jsonb`;
    }
    const orderRes = await client.query(
      `INSERT INTO orders (
         company_id, client_id, status, notes, subtotal, delivery_fee, discount, total,
         payment_method_id, delivery_address, delivery_type, scheduled_for, tag, payment_provider,
         service_fee, online_payment_method${optionalColumns}
       )
       VALUES ($1, $2, ${initialStatus}, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15${optionalPlaceholders}) RETURNING *`,
      orderParams,
    );
    const order = orderRes.rows[0];

    // Histórico de uso do cupom (best-effort, dentro da mesma transação).
    if (couponId) {
      await couponsService.recordRedemption(client, {
        couponId,
        orderId: order.id,
        clientId: client_id,
        discount: couponDiscount,
      });
    }

    const hasSubscriptionOrderItems = await columnExists("order_items", "subscription_id");
    for (const item of enrichedItems) {
      const columns = "order_id, menu_item_id, item_name, quantity, item_price, subtotal, notes, promotion_id, promotion_group_key, purchase_goal_id, goal_discount_percentage, goal_discount_amount";
      const insertColumns = hasSubscriptionOrderItems ? `${columns}, subscription_id` : columns;
      const placeholders = hasSubscriptionOrderItems
        ? "$1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13"
        : "$1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12";
      const itemRes = await client.query(
        `INSERT INTO order_items (${insertColumns}) VALUES (${placeholders}) RETURNING id`,
        [
          order.id,
          item.menu_item_id ?? null,
          item.name,
          item.quantity,
          item.unit_price,
          item.subtotal,
          item.notes ?? null,
          item.promotion_id ?? null,
          item.promotion_group_key ?? null,
          item._purchase_goal_id ?? null,
          item._goal_discount_percentage ?? null,
          item._goal_discount_amount ?? null,
          ...(hasSubscriptionOrderItems ? [item.subscription_id ?? null] : []),
        ],
      );
      const orderItemId = itemRes.rows[0].id;

      for (const opt of item._options_snapshot || []) {
        await client.query(
          `INSERT INTO order_item_options
             (order_item_id, menu_item_id, group_id, group_name, option_id, option_name, additional_price, quantity)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            orderItemId,
            item.menu_item_id ?? null,
            opt.group_id ?? null,
            opt.group_name,
            opt.option_id ?? null,
            opt.option_name,
            Number(opt.additional_price ?? 0),
            Math.max(1, Number(opt.quantity ?? 1)),
          ],
        );
      }

      // Combos: persiste as opções de cada item interno, atribuídas ao sub-item
      // via menu_item_id (o order_item do combo tem menu_item_id nulo).
      for (const combo of item._combo_options || []) {
        for (const opt of combo.snapshot || []) {
          await client.query(
            `INSERT INTO order_item_options
               (order_item_id, menu_item_id, group_id, group_name, option_id, option_name, additional_price, quantity)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [
              orderItemId,
              combo.menu_item_id ?? null,
              opt.group_id ?? null,
              opt.group_name,
              opt.option_id ?? null,
              opt.option_name,
              Number(opt.additional_price ?? 0),
              Math.max(1, Number(opt.quantity ?? 1)),
            ],
          );
        }
      }
    }

    await client.query("INSERT INTO order_status_history (order_id, status) VALUES ($1, $2)", [order.id, String(initialStatus)]);
    await client.query("COMMIT");
    // Campanha que trouxe o pedido (link ?campanha= ou preço de campanha, só
    // para quem estava no público). Best-effort: nunca derruba o pedido.
    await campaignResultsService.attributeOrder(order.id, { campaignRef: data.campaign_ref });
    if (initialStatus === 1) {
      // Métodos presenciais entram direto em "Aguardando".
      orderWebhookService.notifyAwaitingOrder(order.id);
      // Dinheiro pode ser aceito/recusado automaticamente, conforme a loja.
      orderAutoAcceptService.applyToOrder(order.id);
    }
    return order;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
};

// Troca o submétodo de um pedido online antes que qualquer cobrança fique ativa.
// Cartão e PIX têm a mesma taxa de serviço, então o total do pedido não muda.
// Nunca permitimos a troca depois de uma cobrança criada, pois um PIX pendente ou
// uma transação em análise pode ser confirmado pelo provedor a qualquer momento.
const changePendingOnlinePaymentMethod = async ({
  orderId,
  companyId,
  clientId,
  onlinePaymentMethod,
  paymentMethodId,
}) => {
  // Duas modalidades de troca:
  //  1) entre sub-métodos ONLINE (card <-> pix), mantendo Pagar.me e a taxa.
  //  2) para um método OFFLINE cadastrado (dinheiro/vale/transferência): abandona
  //     o provedor online, remove a taxa de serviço e devolve o pedido ao fluxo
  //     presencial ("Aguardando"), pago na entrega/retirada.
  const wantsOffline = paymentMethodId != null && paymentMethodId !== "";
  const method = String(onlinePaymentMethod || "").trim().toLowerCase();
  if (!wantsOffline && !["card", "pix"].includes(method)) {
    throw Object.assign(new Error("Escolha cartão ou PIX para continuar."), { status: 400 });
  }
  if (!(await tableExists("payment_attempts"))) {
    throw Object.assign(new Error("A troca de pagamento está indisponível no momento."), { status: 503 });
  }

  const hasChangeForCol = await columnExists("orders", "change_for");
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const orderRes = await db.query(
      `SELECT id, company_id, client_id, status, payment_status, payment_provider,
              online_payment_method, pagarme_charge_id, service_fee, total,
              COALESCE(
                (to_jsonb(o)->>'delivery_fee_pending_agreement')::boolean,
                false
              ) AS delivery_fee_pending_agreement,
              (to_jsonb(o)->>'delivery_fee_agreement_confirmed_at')::timestamptz
                AS delivery_fee_agreement_confirmed_at
       FROM orders o
       WHERE o.id = $1
       FOR UPDATE`,
      [Number(orderId)],
    );
    const order = orderRes.rows[0];
    if (!order || Number(order.company_id) !== Number(companyId) || Number(order.client_id) !== Number(clientId)) {
      throw Object.assign(new Error("Pedido não encontrado."), { status: 404 });
    }
    const settled = ["paid", "refunded", "refund_pending", "chargedback"].includes(String(order.payment_status || ""));
    // Online pendente (Pagar.me, status 10) pode trocar de sub-método ou migrar
    // para presencial. Pedido presencial (sem provedor) pode trocar de forma
    // enquanto ainda estiver ativo — pagamento presencial só acontece na
    // entrega/retirada, então vale até estar "Pronto p/ retirada" (8). Estados
    // terminais (5,6,7,9) ficam de fora.
    const ACTIVE_OFFLINE_STATUSES = [1, 2, 3, 4, 8];
    const changeableOnline = order.payment_provider === "pagarme" && Number(order.status) === 10;
    const changeableOffline = !order.payment_provider && ACTIVE_OFFLINE_STATUSES.includes(Number(order.status));
    if ((!changeableOnline && !changeableOffline) || settled) {
      throw Object.assign(new Error("Este pedido não pode mais ter a forma de pagamento alterada."), { status: 409 });
    }
    // Pedido totalmente pago com crédito (sem forma nem provedor): nada a pagar.
    const nothingToPay = !order.payment_provider &&
      Number(order.total || 0) - Number(order.service_fee || 0) <= 0;
    if (nothingToPay) {
      throw Object.assign(new Error("Este pedido já está pago com crédito."), { status: 409 });
    }
    if (
      order.delivery_fee_pending_agreement === true &&
      !order.delivery_fee_agreement_confirmed_at
    ) {
      throw Object.assign(
        new Error("A forma de pagamento será liberada depois que o frete for definido."),
        { status: 409 },
      );
    }
    // Troca para cartão/PIX só para formas online que a loja aceita.
    if (!wantsOffline) {
      await pagarmeAcceptedMethodsService.assertMethodAccepted(order.company_id, method, db);
    }

    const activeAttempt = await db.query(
      `SELECT id
       FROM payment_attempts
       WHERE order_id = $1
         AND provider = 'pagarme'
         AND method <> 'refund'
         AND status IN ('processing', 'pending', 'review_required')
         AND (method <> 'pix' OR expires_at IS NULL OR expires_at > now())
       LIMIT 1
       FOR UPDATE`,
      [order.id],
    );
    if (order.pagarme_charge_id || activeAttempt.rows[0]) {
      throw Object.assign(
        new Error("Já existe uma cobrança em andamento para este pedido. Aguarde a confirmação antes de trocar a forma de pagamento."),
        { status: 409 },
      );
    }

    if (wantsOffline) {
      // Valida o método offline: precisa existir, ser da empresa e estar ativo.
      const pmRes = await db.query(
        `SELECT id FROM payment_methods
         WHERE id = $1 AND company_id = $2 AND active = true`,
        [Number(paymentMethodId), Number(companyId)],
      );
      if (!pmRes.rows[0]) {
        throw Object.assign(new Error("Forma de pagamento indisponível."), { status: 400 });
      }

      if (changeableOffline) {
        // Presencial -> presencial: só troca o método. O pedido já não tem taxa
        // de serviço nem provedor; mantém o status atual (não regride o fluxo).
        // O troco informado valia para a forma anterior: a troca limpa o valor.
        const swapped = await db.query(
          `UPDATE orders
           SET payment_method_id = $2, updated_at = now()${hasChangeForCol ? ", change_for = NULL" : ""}
           WHERE id = $1
           RETURNING id, payment_method_id, total`,
          [order.id, Number(paymentMethodId)],
        );
        await db.query("COMMIT");
        return swapped.rows[0];
      }

      // Online -> presencial: abandona o provedor online, remove a taxa de
      // serviço, recalcula o total e devolve o pedido a "Aguardando" (1).
      const currentFee = Number(order.service_fee || 0);
      const newTotal = Number((Number(order.total || 0) - currentFee).toFixed(2));
      const updated = await db.query(
        `UPDATE orders
         SET payment_provider = NULL,
             online_payment_method = NULL,
             payment_method_id = $2,
             service_fee = 0,
             total = $3,
             payment_status = 'pending',
             status = 1,
             updated_at = now()
         WHERE id = $1
         RETURNING id, payment_method_id, total`,
        [order.id, Number(paymentMethodId), newTotal],
      );
      // Serviço: a reserva deixa de esperar o pagamento ('hold' sem prazo).
      await bookingService.releaseHoldForOfflinePayment(db, order.id);
      await db.query(
        "INSERT INTO order_status_history (order_id, status) VALUES ($1, $2)",
        [order.id, "1"],
      );
      await db.query("COMMIT");
      // A troca para um método presencial libera o pedido imediatamente.
      orderWebhookService.notifyAwaitingOrder(order.id);
      orderAutoAcceptService.applyToOrder(order.id);
      return updated.rows[0];
    }

    if (changeableOffline) {
      // Presencial -> online: só faz sentido antes de a loja confirmar (status 1),
      // pois recoloca o pedido em "Pagamento pendente". Vale também para
      // serviços: com o aceite automático o agendamento sai de 1 para 2 logo
      // após criado, e um pedido já confirmado pela loja não regride para 10.
      if (Number(order.status) !== 1) {
        throw Object.assign(
          new Error("Para pagar online, troque a forma antes de a loja confirmar o pedido."),
          { status: 409 },
        );
      }
      // Presencial -> online: passa a exigir pagamento pelo provedor. A taxa de
      // serviço (que só existe no online) volta ao total e o pedido entra em
      // "Pagamento pendente" (status 10), aguardando cartão/PIX.
      const SERVICE_FEE_AMOUNT = Number(process.env.PUBLIC_SERVICE_FEE_AMOUNT ?? 1.49);
      const fee = Number(SERVICE_FEE_AMOUNT.toFixed(2));
      const newTotal = Number((Number(order.total || 0) + fee).toFixed(2));
      const promoted = await db.query(
        `UPDATE orders
         SET payment_provider = 'pagarme',${hasChangeForCol ? " change_for = NULL," : ""}
             online_payment_method = $2,
             payment_method_id = NULL,
             service_fee = $3,
             total = $4,
             payment_status = 'pending',
             status = 10,
             updated_at = now()
         WHERE id = $1
         RETURNING id, online_payment_method, total`,
        [order.id, method, fee, newTotal],
      );
      // Serviço: o horário passa a depender do pagamento ('hold' com prazo),
      // senão o cron nunca o libera se o cliente não pagar.
      await bookingService.holdForOnlinePayment(db, order.id);
      await db.query(
        "INSERT INTO order_status_history (order_id, status) VALUES ($1, $2)",
        [order.id, "10"],
      );
      await db.query("COMMIT");
      return promoted.rows[0];
    }

    const updated = await db.query(
      `UPDATE orders
       SET online_payment_method = $2, updated_at = now()
       WHERE id = $1
       RETURNING id, online_payment_method, total`,
      [order.id, method],
    );
    await db.query("COMMIT");
    return updated.rows[0];
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
};

const _PUBLIC_ORDER_SELECT = `
  SELECT
    o.id, o.uuid, o.company_id, o.client_id, o.status, o.notes,
    o.subtotal, o.delivery_fee, o.discount, o.service_fee, o.total,
    o.delivery_address, o.delivery_type, o.tag,
    COALESCE(
      (to_jsonb(o)->>'delivery_fee_pending_agreement')::boolean,
      false
    ) AS delivery_fee_pending_agreement,
    (to_jsonb(o)->>'delivery_fee_agreement_confirmed_at')::timestamptz
      AS delivery_fee_agreement_confirmed_at,
    o.payment_status, o.payment_provider, o.online_payment_method,
    o.scheduled_for, o.created_at, o.updated_at,
    -- Motivo do cancelamento/recusa escrito pela loja (ou pelo cliente): o
    -- acompanhamento mostra ao cliente. Só sai em pedido cancelado/recusado.
    CASE WHEN o.status::text IN ('6', '7') THEN NULLIF(TRIM(o.cancel_reason), '') END AS cancel_reason,
    c.name AS client_name, c.phone AS client_phone,
    co.name AS company_name, co.brand_color, co.logo_url, co.phone AS company_phone,
    (SELECT ca.latitude FROM company_addresses ca WHERE ca.company_id = o.company_id ORDER BY ca.id DESC LIMIT 1) AS company_lat,
    (SELECT ca.longitude FROM company_addresses ca WHERE ca.company_id = o.company_id ORDER BY ca.id DESC LIMIT 1) AS company_lng,
    (
      SELECT NULLIF(TRIM(BOTH ', ' FROM CONCAT_WS(', ',
        NULLIF(TRIM(CONCAT_WS(' ', ca.street, ca.number)), ''),
        NULLIF(ca.neighborhood, ''),
        NULLIF(CONCAT_WS(' / ', NULLIF(ca.city, ''), NULLIF(ca.state, '')), ''),
        NULLIF(CASE WHEN COALESCE(ca.zip_code, '') <> '' THEN 'CEP ' || ca.zip_code END, '')
      )), '')
      FROM company_addresses ca WHERE ca.company_id = o.company_id ORDER BY ca.id DESC LIMIT 1
    ) AS company_address,
    o.payment_method_id,
    (to_jsonb(o)->>'change_for')::numeric AS change_for,
    pm.label AS payment_method_label, pm.type AS payment_method_type,
    COALESCE(
      (
        SELECT json_agg(
          json_build_object(
            'id', oi.id,
            'menu_item_id', oi.menu_item_id,
            'name', oi.item_name,
            'quantity', oi.quantity,
            'unit_price', oi.item_price,
            'subtotal', oi.subtotal,
            'notes', oi.notes,
            'promotion_id', oi.promotion_id,
            'promotion_group_key', oi.promotion_group_key,
            'purchase_goal_id', oi.purchase_goal_id,
            'goal_discount_percentage', oi.goal_discount_percentage,
            'goal_discount_amount', oi.goal_discount_amount,
            'options', COALESCE((
              SELECT json_agg(
                json_build_object(
                  'menu_item_id', oio.menu_item_id,
                  'group_id', oio.group_id,
                  'group_name', oio.group_name,
                  'option_id', oio.option_id,
                  'option_name', oio.option_name,
                  'additional_price', oio.additional_price,
                  'quantity', oio.quantity
                ) ORDER BY oio.id
              ) FROM order_item_options oio WHERE oio.order_item_id = oi.id
            ), '[]'::json)
          )
          ORDER BY oi.id
        )
        FROM order_items oi
        WHERE oi.order_id = o.id
      ),
      '[]'::json
    ) AS items,
    COALESCE(
      (
        SELECT json_agg(
          json_build_object(
            'status', sh.status,
            'notes', sh.notes,
            'created_at', sh.created_at
          )
          ORDER BY sh.created_at
        )
        FROM order_status_history sh
        WHERE sh.order_id = o.id
      ),
      '[]'::json
    ) AS status_history
  FROM orders o
  JOIN clients c ON c.id = o.client_id
  LEFT JOIN companies co ON co.id = o.company_id
  LEFT JOIN payment_methods pm ON pm.id = o.payment_method_id
`;

// Canoniza o telefone para E.164 BR (55 + DDD + número). Fallback para os
// dígitos crus quando o número não é válido (evita null em comparações).
const _normalizePhone = (phone) => normalizePhone(phone) || String(phone || "").replace(/\D/g, "");

// Aceita o UUID público do pedido OU o id numérico (retrocompatível).
const _ORDER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A expiração é um atributo da tentativa PIX, não do pedido. Mantemos o status
// do pedido em "pagamento pendente" para que cliente e estabelecimento decidam
// pelo cancelamento nos fluxos já existentes, mas a interface não deve oferecer
// um QR Code vencido como se ainda pudesse ser pago.
const _getLatestPixExpiration = async (orderId) => {
  if (!(await tableExists("payment_attempts"))) return null;
  const result = await pool.query(
    `SELECT expires_at
     FROM payment_attempts
     WHERE order_id = $1
       AND provider = 'pagarme'
       AND method = 'pix'
       AND expires_at IS NOT NULL
     ORDER BY created_at DESC
     LIMIT 1`,
    [orderId],
  );
  return result.rows[0]?.expires_at || null;
};

const getPublicOrder = async ({ id, phone }) => {
  const ref = String(id).trim();
  const byUuid = _ORDER_UUID_RE.test(ref);

  // Acesso por UUID (não enumerável) dispensa telefone — é o link de rastreio.
  // Acesso por id numérico (enumerável) EXIGE telefone correspondente, para
  // impedir IDOR/enumeração de pedidos e vazamento de PII.
  const reqPhone = _normalizePhone(phone);
  if (!byUuid && !reqPhone) return null;

  const result = await pool.query(
    `${_PUBLIC_ORDER_SELECT} WHERE ${byUuid ? "o.uuid = $1" : "o.id = $1"} LIMIT 1`,
    [ref],
  );
  const row = result.rows[0] || null;
  if (!row) return null;

  // Sempre que um telefone for informado, ele precisa bater com o do pedido.
  if (reqPhone) {
    const rowPhone = _normalizePhone(row.client_phone);
    if (rowPhone !== reqPhone) return null;
  }
  row.payment_expires_at = await _getLatestPixExpiration(row.id);
  // Avaliação já feita (se houver) — para a UI mostrar o estado enviado em vez do
  // formulário. Tolerante à ausência da tabela (retorna null até a migração rodar).
  row.review = await reviewsService.getForOrder(row.id);
  // Pedido de serviço: horário, profissional e regras de cancelar/remarcar.
  row.appointment = await bookingService.getForOrder(row.id, row.status);
  // Falta com crédito: o acompanhamento mostra o crédito e leva à tela dele.
  const customerCreditService = require("./customerCreditService");
  const credit = await customerCreditService.forOriginOrder(row.id).catch(() => null);
  row.no_show_credit = credit
    ? {
        token: credit.token,
        status: credit.status,
        amount_cents: credit.amount_cents,
        balance_cents: credit.balance_cents,
        refund_preview_cents: credit.refund_preview_cents,
        expires_at: credit.expires_at,
      }
    : null;
  return row;
};

const publicOrderClientBelongsToUser = async (clientId, userId) => {
  if (!clientId || !userId) return false;
  const result = await pool.query(
    `SELECT 1
     FROM clients
     WHERE id = $1 AND user_id = $2 AND deactivated_at IS NULL
     LIMIT 1`,
    [clientId, userId],
  );
  return result.rowCount > 0;
};

// Status que o cliente ainda pode cancelar: antes de "Saiu para entrega" (4).
//  1 = aguardando  · 2 = confirmado · 3 = preparando · 10 = pagamento pendente
// Bloqueado a partir de 4 (em entrega), 8 (pronto p/ retirada) e finais (5/6/7/9).
const _CLIENT_CANCELLABLE_STATUSES = [1, 2, 3, 10];

/**
 * Cancelamento do pedido PELO CLIENTE (fluxo público). Valida a posse do pedido
 * (reusa a mesma regra do getPublicOrder: UUID dispensa telefone; id numérico
 * exige telefone correspondente), garante que o pedido ainda não saiu para
 * entrega e, quando houve pagamento ONLINE confirmado via Pagar.me, solicita o
 * estorno antes de marcar o pedido como cancelado (status 6, com o motivo).
 *
 * Retorna { ok, code?, message?, refunded, paidOnline }.
 */
const cancelPublicOrder = async ({ id, phone, reason }) => {
  const order = await getPublicOrder({ id, phone });
  if (!order) return { ok: false, code: 404, message: "Pedido não encontrado." };

  const status = Number(order.status);
  if (status === 6 || status === 7) {
    return { ok: false, code: 409, message: "Este pedido já foi cancelado." };
  }
  // Serviço agendado: o cliente só cancela até cancel_window_hours antes.
  const bookingBlock = await bookingService.customerCancelBlock(order.id, status);
  if (bookingBlock) return { ok: false, code: 409, message: bookingBlock };
  if (!_CLIENT_CANCELLABLE_STATUSES.includes(status)) {
    return {
      ok: false,
      code: 409,
      message: "Este pedido já está em preparo avançado/entrega e não pode mais ser cancelado por aqui. Fale com o estabelecimento.",
    };
  }

  // Estorno: apenas quando houve pagamento ONLINE confirmado via Pagar.me.
  let refunded = false;
  let refundPending = false;
  const paidOnline = order.payment_provider === "pagarme" && order.payment_status === "paid";
  if (paidOnline) {
    // getPublicOrder não expõe o charge id (dado interno) — busca sob demanda.
    const chg = await pool.query("SELECT pagarme_charge_id FROM orders WHERE id = $1", [order.id]);
    const chargeId = chg.rows[0]?.pagarme_charge_id;
    if (chargeId) {
      try {
        const result = await pagarmeService.requestRefundForOrder(order.id, chargeId);
        refunded = result.status === "refunded";
        refundPending = !refunded;
      } catch (err) {
        // O pedido pode ser cancelado, mas o reembolso fica explicitamente em
        // pendência para conciliação operacional, sem prometer que ele ocorreu.
        console.error("Falha ao solicitar estorno Pagar.me (pedido " + order.id + "):", err.message);
        refundPending = true;
        await pool.query("UPDATE orders SET payment_status = 'refund_pending' WHERE id = $1", [order.id]);
      }
    }
  }

  // Marca como cancelado (status 6) com o motivo; dispara webhook + histórico.
  await ordersService.updateStatus(order.id, 6, reason || null);

  // Avisa a loja (central de avisos + push). Fire-and-forget: nunca lança.
  require("./orderCustomerCancelAlertService").notifyCustomerCancel({
    orderId: order.id,
    reason,
    refunded,
    refundPending,
  });

  return { ok: true, refunded, refundPending, paidOnline };
};

const findPublicOrdersByPhone = async ({ company_id, phone }) => {
  const normalized = _normalizePhone(phone);
  if (!normalized) return [];
  const result = await pool.query(
    `${_PUBLIC_ORDER_SELECT}
     WHERE o.company_id = $1
       AND normalize_phone(COALESCE(c.phone, '')) = $2
     ORDER BY o.created_at DESC
     LIMIT 50`,
    [company_id, normalized],
  );
  return result.rows;
};

// Histórico global autenticado: a posse vem do JWT de cliente e não de um dado
// facilmente descoberto como telefone. Inclui pedidos de todas as lojas.
const findPublicOrdersByUserId = async (userId) => {
  const result = await pool.query(
    `${_PUBLIC_ORDER_SELECT}
     WHERE c.user_id = $1 AND c.deactivated_at IS NULL
     ORDER BY o.created_at DESC
     LIMIT 100`,
    [userId],
  );
  await Promise.all(result.rows.map(async (row) => {
    row.payment_expires_at = await _getLatestPixExpiration(row.id);
  }));
  return result.rows;
};

// ─── Marketplace público de restaurantes (/order) ───────────────────────────
// Lista todas as empresas com cardápio publicado, enriquecidas com métricas
// para ranking (pedidos/faturamento), tempo médio de preparo, taxa/pedido
// mínimo e status aberto/fechado. Também devolve promoções ativas para a
// vitrine. Sem autenticação — dados estritamente públicos.
// Vitrine: mesma regra do cardápio (horário no fuso da empresa + exceção manual).
const _isOpenNow = (hours, company, now = new Date()) =>
  resolveOpenStatus(hours, company.manual_open, now, company.timezone, company.manual_open_until).is_open;

const listPublicRestaurants = async () => {
  const hasCompanySlug = await columnExists("companies", "slug");
  const slugSelect = hasCompanySlug ? "c.slug," : "NULL::text AS slug,";
  const manualUntilSelect = (await columnExists("companies", "manual_open_until"))
    ? "c.manual_open_until,"
    : "NULL::timestamptz AS manual_open_until,";
  // Ranking: pedidos válidos (não cancelados/rejeitados) > faturamento > mais
  // recentes — melhor métrica disponível na estrutura atual.
  const restaurantsRes = await pool.query(
    `SELECT c.id, c.uuid, ${slugSelect} c.name, c.description, c.logo_url, c.banner_url, c.brand_color,
            c.cuisine_type, c.manual_open, ${manualUntilSelect}
            COALESCE(c.timezone, '${DEFAULT_TIMEZONE}') AS timezone,
            (SELECT COUNT(*)::int FROM orders o
              WHERE o.company_id = c.id AND o.status NOT IN (6, 7)) AS orders_count,
            (SELECT COALESCE(SUM(o.total), 0)::float FROM orders o
              WHERE o.company_id = c.id AND o.status NOT IN (6, 7)) AS revenue_total,
            (SELECT ROUND(AVG(mi.prep_time_minutes))::int FROM menu_items mi
              WHERE mi.company_id = c.id AND mi.available = true AND mi.deleted_at IS NULL
                AND mi.prep_time_minutes IS NOT NULL AND mi.prep_time_minutes > 0) AS avg_prep_minutes,
            (SELECT COUNT(*)::int FROM menu_items mi
              WHERE mi.company_id = c.id AND mi.available = true AND mi.deleted_at IS NULL) AS items_count,
            (SELECT cp.min_price_order FROM company_preferences cp
              WHERE cp.company_id = c.id ORDER BY cp.id DESC LIMIT 1) AS min_price_order,
            (SELECT cp.min_tax_delivery FROM company_preferences cp
              WHERE cp.company_id = c.id ORDER BY cp.id DESC LIMIT 1) AS min_tax_delivery,
            EXISTS(SELECT 1 FROM promotions p
              WHERE p.company_id = c.id AND p.active = true) AS has_promotions
     FROM companies c
     WHERE EXISTS (SELECT 1 FROM menu_items mi
                   WHERE mi.company_id = c.id AND mi.available = true AND mi.deleted_at IS NULL)
     ORDER BY orders_count DESC, revenue_total DESC, c.id DESC`,
  );
  const restaurants = restaurantsRes.rows;

  // Horários de todas as empresas listadas em uma query só → aberto/fechado.
  const ids = restaurants.map((r) => r.id);
  let hoursByCompany = new Map();
  if (ids.length > 0) {
    const hoursRes = await pool.query(
      `SELECT company_id, weekday, opens_at, closes_at, is_closed
       FROM company_opening_hours WHERE company_id = ANY($1::int[])`,
      [ids],
    );
    hoursByCompany = hoursRes.rows.reduce((map, h) => {
      if (!map.has(h.company_id)) map.set(h.company_id, []);
      map.get(h.company_id).push(h);
      return map;
    }, new Map());
  }

  for (const r of restaurants) {
    r.is_open = _isOpenNow(hoursByCompany.get(r.id) || [], r);
    delete r.manual_open;
    delete r.manual_open_until;
    r.min_price_order = toNumber(r.min_price_order);
    r.min_tax_delivery = toNumber(r.min_tax_delivery);
    r.revenue_total = toNumber(r.revenue_total) ?? 0;
  }

  // Promoções ativas para a vitrine "Promoções imperdíveis".
  const promosRes = await pool.query(
    `SELECT p.id, p.company_id, p.name, p.image_url,
            p.discount_percent, p.original_price, p.final_price,
            c.name AS company_name, c.logo_url AS company_logo
     FROM promotions p
     JOIN companies c ON c.id = p.company_id
     WHERE p.active = true
       AND EXISTS (SELECT 1 FROM menu_items mi
                   WHERE mi.company_id = p.company_id AND mi.available = true AND mi.deleted_at IS NULL)
     ORDER BY p.updated_at DESC NULLS LAST, p.id DESC
     LIMIT 12`,
  );

  return { restaurants, promotions: promosRes.rows };
};

module.exports = {
  getCompanyPublicMenu,
  findClientByPhone,
  createPublicClient,
  updatePublicClient,
  createPublicOrder,
  changePendingOnlinePaymentMethod,
  calculatePublicDeliveryFee,
  getPublicOrder,
  publicOrderClientBelongsToUser,
  cancelPublicOrder,
  findPublicOrdersByPhone,
  findPublicOrdersByUserId,
  listPublicRestaurants,
  // Regras do troco (dinheiro), expostas para testes.
  _parseChangeFor,
  _assertChangeForCoversTotal,
};
