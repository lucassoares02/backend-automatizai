const pool = require("../db");
const { columnExists } = require("../helpers/schema");
const {
  insertWithUniqueCompanySlug,
  slugifyCompanyName,
} = require("../helpers/companySlug");

// Slugs reservados para hosts da plataforma (ver redirect por subdomínio no
// portal). Quando a empresa não tem slug próprio, o padrão é "portal", então
// esses valores não podem ser usados como endereço de um tenant.
const RESERVED_COMPANY_SLUGS = new Set(["portal", "www", "dash"]);

/**
 * Normaliza a lista de restrições alimentares antes de persistir:
 * remove valores não-string, faz trim, descarta vazios e elimina duplicatas
 * ignorando maiúsculas/minúsculas (preservando a primeira ocorrência).
 * Retorna null quando a lista resultante fica vazia.
 */
const normalizeDietaryRestrictions = (value) => {
  if (!Array.isArray(value)) return null;
  const seen = new Set();
  const result = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result.length ? result : null;
};

/**
 * Normaliza o catálogo de personalidades personalizadas da IA antes de
 * persistir em coluna JSONB. Cada item precisa ter `label` e `prompt`
 * (strings não vazias). Retorna uma string JSON pronta para o parâmetro JSONB,
 * ou null quando vazio.
 */
const normalizeAiPersonalities = (value) => {
  if (!Array.isArray(value)) return null;
  const seen = new Set();
  const result = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const label = typeof item.label === "string" ? item.label.trim() : "";
    const prompt = typeof item.prompt === "string" ? item.prompt.trim() : "";
    if (!label || !prompt) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ label, prompt });
  }
  return result.length ? JSON.stringify(result) : null;
};

const normalizeBusinessSegment = (value) => {
  const v = String(value || "").trim().toLowerCase();
  if (v === "servicos") return "servicos";
  if (v === "alimentacao") return "alimentacao";
  return null;
};

/**
 * Get All companies
 */
const findAll = async () => {
  const result = await pool.query("SELECT * FROM companies ORDER BY id");
  return result.rows;
};

const find = async (id) => {
  const result = await pool.query("SELECT * FROM companies WHERE id = $1", [id]);
  return result.rows[0] || null;
};

const create = async (data) => {
  // espera um objeto com propriedades em camelCase (ex: { someField: 'x' })
  // Empresa criada por admin (POST /companiessss) NÃO gera vínculo em
  // user_companies. Sem `id`, deixa o banco gerar pela sequence (enviar NULL
  // explícito violaria o NOT NULL da PK).
  const { id, name, description, status, phone } = data;
  const businessSegment = normalizeBusinessSegment(data.business_segment);
  const hasSlug = await columnExists("companies", "slug");
  const hasBusinessSegment =
    businessSegment !== null && (await columnExists("companies", "business_segment"));

  const buildInsert = (slug) => {
    const fields = { name, description, status, phone };
    if (id !== undefined && id !== null && id !== "") fields.id = id;
    if (slug !== undefined) fields.slug = slug;
    if (hasBusinessSegment) fields.business_segment = businessSegment;
    const columns = Object.keys(fields);
    const placeholders = columns.map((_, i) => `$${i + 1}`);
    return pool.query(
      `INSERT INTO companies (${columns.join(", ")})
       VALUES (${placeholders.join(", ")})
       RETURNING *`,
      Object.values(fields),
    );
  };

  const result = hasSlug
    ? await insertWithUniqueCompanySlug({ db: pool, name, insert: (slug) => buildInsert(slug) })
    : await buildInsert(undefined);
  return result.rows[0];
};

const update = async (data) => {
  const {
    id, name, description, status, phone, slug,
    logo_url, brand_color, banner_url,
    ai_name, ai_gender, ai_personality, cuisine_type, dietary_restrictions,
    business_segment,
    custom_dietary_restrictions,
    custom_ai_personalities,
    accepts_delivery,
    accepts_pickup,
    accepts_scheduling,
    scheduling_min_days,
    scheduling_max_days,
    scheduling_min_hours,
    scheduling_open_days_only,
    booking_slot_step_minutes,
    booking_min_notice_minutes,
    estimated_prep_time_minutes,
    booking_max_days_ahead,
    cancel_window_hours,
    booking_requires_approval,
    max_distance_meters_delivery,
    kilometer_price,
    max_distance_meters_free_delivery,
    min_price_order,
    min_tax_delivery,
    accepts_orders_outside_delivery_area,
  } = data;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Coluna accepts_scheduling pode não ter sido migrada ainda — só a inclui no
    // UPDATE quando existe (senão a query quebraria).
    const hasScheduling = await columnExists("companies", "accepts_scheduling");
    const params = [
      id, name, description, status, phone,
      logo_url ?? null, brand_color ?? null, banner_url ?? null,
      ai_name ?? null, ai_gender ?? null, ai_personality ?? null,
      cuisine_type ?? null, normalizeDietaryRestrictions(dietary_restrictions),
      normalizeDietaryRestrictions(custom_dietary_restrictions),
      normalizeAiPersonalities(custom_ai_personalities),
      typeof accepts_delivery === "boolean" ? accepts_delivery : null,
      typeof accepts_pickup === "boolean" ? accepts_pickup : null,
    ];
    let schedulingSet = "";
    if (hasScheduling) {
      params.push(typeof accepts_scheduling === "boolean" ? accepts_scheduling : null);
      schedulingSet = `, accepts_scheduling = COALESCE($${params.length}, accepts_scheduling)`;
    }

    let businessSegmentSet = "";
    if (await columnExists("companies", "business_segment")) {
      params.push(normalizeBusinessSegment(business_segment));
      businessSegmentSet = `, business_segment = COALESCE($${params.length}, business_segment)`;
    }

    // Janela de agendamento (min/max dias) — só quando a coluna existe. Sanitiza:
    // inteiros >= 0 e garante max >= min (troca se vier invertido).
    let schedWindowSet = "";
    const hasSchedWindow = await columnExists("companies", "scheduling_min_days");
    if (hasSchedWindow) {
      let minD = Number.isFinite(Number(scheduling_min_days)) ? Math.max(0, Math.round(Number(scheduling_min_days))) : null;
      let maxD = Number.isFinite(Number(scheduling_max_days)) ? Math.max(0, Math.round(Number(scheduling_max_days))) : null;
      if (minD !== null && maxD !== null && maxD < minD) {
        const t = minD; minD = maxD; maxD = t;
      }
      params.push(minD);
      const minParam = params.length;
      params.push(maxD);
      const maxParam = params.length;
      schedWindowSet =
        `, scheduling_min_days = COALESCE($${minParam}, scheduling_min_days)` +
        `, scheduling_max_days = COALESCE($${maxParam}, scheduling_max_days)`;
    }

    // Antecedência mínima em horas (0 = usa só os dias) — guardado por columnExists.
    let minHoursSet = "";
    if (await columnExists("companies", "scheduling_min_hours")) {
      const minH = Number.isFinite(Number(scheduling_min_hours)) && scheduling_min_hours !== null
        ? Math.min(8760, Math.max(0, Math.round(Number(scheduling_min_hours))))
        : null;
      params.push(minH);
      minHoursSet = `, scheduling_min_hours = COALESCE($${params.length}, scheduling_min_hours)`;
    }

    // Só dias abertos vs todos os dias (boolean) — guardado por columnExists.
    let openDaysOnlySet = "";
    if (await columnExists("companies", "scheduling_open_days_only")) {
      params.push(typeof scheduling_open_days_only === "boolean" ? scheduling_open_days_only : null);
      openDaysOnlySet = `, scheduling_open_days_only = COALESCE($${params.length}, scheduling_open_days_only)`;
    }

    // Estimativa exibida no cardápio público. Zero remove a estimativa.
    let estimatedPrepTimeSet = "";
    if (estimated_prep_time_minutes !== undefined && estimated_prep_time_minutes !== null && estimated_prep_time_minutes !== "" && await columnExists("companies", "estimated_prep_time_minutes")) {
      const minutes = Number(estimated_prep_time_minutes);
      if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
        throw Object.assign(new Error("O tempo estimado deve ficar entre 0 e 1440 minutos."), { status: 400 });
      }
      params.push(minutes);
      estimatedPrepTimeSet = `, estimated_prep_time_minutes = $${params.length}`;
    }

    // Regras da agenda de serviços (Fase 2) — cada coluna só entra quando existe
    // e veio no payload; valores fora da faixa da CHECK constraint são recusados.
    let bookingSet = "";
    const bookingFields = [
      ["booking_slot_step_minutes", booking_slot_step_minutes, 5, 240, "O intervalo entre horários deve ficar entre 5 e 240 minutos."],
      ["booking_min_notice_minutes", booking_min_notice_minutes, 0, 43200, "A antecedência mínima deve ficar entre 0 e 43200 minutos."],
      ["booking_max_days_ahead", booking_max_days_ahead, 1, 365, "A agenda deve abrir entre 1 e 365 dias à frente."],
      ["cancel_window_hours", cancel_window_hours, 0, 720, "O prazo de cancelamento deve ficar entre 0 e 720 horas."],
    ];
    for (const [column, value, min, max, message] of bookingFields) {
      if (value === undefined || value === null || value === "") continue;
      if (!(await columnExists("companies", column))) continue;
      const n = Number(value);
      if (!Number.isInteger(n) || n < min || n > max) {
        throw Object.assign(new Error(message), { status: 400 });
      }
      params.push(n);
      bookingSet += `, ${column} = $${params.length}`;
    }
    // Aceite dos agendamentos: false = automático (padrão), true = manual.
    if (typeof booking_requires_approval === "boolean" && (await columnExists("companies", "booking_requires_approval"))) {
      params.push(booking_requires_approval);
      bookingSet += `, booking_requires_approval = $${params.length}`;
    }

    // Slug público (endereço do subdomínio/cardápio). Só é tocado quando muda:
    // string vazia/null LIMPA o slug (volta ao padrão "portal"); um valor novo é
    // normalizado, barrado se for reservado e validado como único (excluindo a
    // própria empresa). Ignora quando a coluna ainda não existe ou o campo nem
    // veio no payload — assim edições de outros campos não afetam o slug.
    let slugSet = "";
    if (slug !== undefined && (await columnExists("companies", "slug"))) {
      const currentRes = await client.query(
        "SELECT slug FROM companies WHERE id = $1",
        [id],
      );
      const currentSlug = currentRes.rows[0]?.slug ?? null;
      const raw = typeof slug === "string" ? slug.trim() : "";
      const normalized = raw === "" ? null : slugifyCompanyName(raw);

      if (normalized !== currentSlug) {
        if (normalized !== null) {
          if (RESERVED_COMPANY_SLUGS.has(normalized)) {
            throw Object.assign(
              new Error("Este endereço é reservado. Escolha outro."),
              { status: 409 },
            );
          }
          const conflict = await client.query(
            "SELECT 1 FROM companies WHERE slug = $1 AND id <> $2 LIMIT 1",
            [normalized, id],
          );
          if (conflict.rows.length > 0) {
            throw Object.assign(
              new Error("Já existe uma empresa usando este endereço."),
              { status: 409 },
            );
          }
        }
        params.push(normalized);
        slugSet = `, slug = $${params.length}`;
      }
    }

    const companyRes = await client.query(
      `UPDATE companies SET
         name = $2, description = $3, status = $4, phone = $5,
         logo_url = $6, brand_color = $7, banner_url = $8,
         ai_name = $9, ai_gender = $10, ai_personality = $11,
         cuisine_type = $12, dietary_restrictions = $13,
         custom_dietary_restrictions = $14,
         custom_ai_personalities = $15,
         accepts_delivery = COALESCE($16, accepts_delivery),
         accepts_pickup = COALESCE($17, accepts_pickup)${schedulingSet}${businessSegmentSet}${schedWindowSet}${minHoursSet}${openDaysOnlySet}${estimatedPrepTimeSet}${bookingSet}${slugSet}
       WHERE id = $1 RETURNING *`,
      params,
    );

    const prefPayload = {
      max_distance_meters_delivery:
        max_distance_meters_delivery === undefined
          ? null
          : max_distance_meters_delivery,
      kilometer_price: kilometer_price === undefined ? null : kilometer_price,
      max_distance_meters_free_delivery:
        max_distance_meters_free_delivery === undefined
          ? null
          : max_distance_meters_free_delivery,
      min_price_order: min_price_order === undefined ? null : min_price_order,
      min_tax_delivery: min_tax_delivery === undefined ? null : min_tax_delivery,
      accepts_orders_outside_delivery_area:
        typeof accepts_orders_outside_delivery_area === "boolean"
          ? accepts_orders_outside_delivery_area
          : null,
    };

    const hasAnyPreference = Object.values(prefPayload).some((v) => v !== null);
    if (hasAnyPreference) {
      const hasOutsideAreaPreference = await columnExists(
        "company_preferences",
        "accepts_orders_outside_delivery_area",
      );
      const existing = await client.query(
        `SELECT id
         FROM company_preferences
         WHERE company_id = $1
         ORDER BY id DESC
         LIMIT 1`,
        [id],
      );

      if (existing.rows.length > 0) {
        const outsideAreaSet = hasOutsideAreaPreference
          ? ", accepts_orders_outside_delivery_area = COALESCE($7, accepts_orders_outside_delivery_area)"
          : "";
        const preferenceParams = [
          existing.rows[0].id,
          prefPayload.max_distance_meters_delivery,
          prefPayload.kilometer_price,
          prefPayload.max_distance_meters_free_delivery,
          prefPayload.min_price_order,
          prefPayload.min_tax_delivery,
        ];
        if (hasOutsideAreaPreference) {
          preferenceParams.push(prefPayload.accepts_orders_outside_delivery_area);
        }
        await client.query(
          `UPDATE company_preferences SET
             max_distance_meters_delivery = $2,
             kilometer_price = $3,
             max_distance_meters_free_delivery = $4,
             min_price_order = $5,
             min_tax_delivery = $6${outsideAreaSet}
           WHERE id = $1`,
          preferenceParams,
        );
      } else {
        const outsideAreaColumn = hasOutsideAreaPreference
          ? ", accepts_orders_outside_delivery_area"
          : "";
        const outsideAreaPlaceholder = hasOutsideAreaPreference ? ", $7" : "";
        const preferenceParams = [
          id,
          prefPayload.max_distance_meters_delivery,
          prefPayload.kilometer_price,
          prefPayload.max_distance_meters_free_delivery,
          prefPayload.min_price_order,
          prefPayload.min_tax_delivery,
        ];
        if (hasOutsideAreaPreference) {
          preferenceParams.push(
            prefPayload.accepts_orders_outside_delivery_area ?? false,
          );
        }
        await client.query(
          `INSERT INTO company_preferences
             (company_id, max_distance_meters_delivery, kilometer_price, max_distance_meters_free_delivery, min_price_order, min_tax_delivery${outsideAreaColumn})
           VALUES ($1, $2, $3, $4, $5, $6${outsideAreaPlaceholder})`,
          preferenceParams,
        );
      }
    }

    await client.query("COMMIT");
    return companyRes.rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

const remove = async (id) => {
  const result = await pool.query("DELETE FROM companies WHERE id = $1 RETURNING *", [id]);
  return result.rows[0];
};

module.exports = { findAll, find, create, update, remove };
