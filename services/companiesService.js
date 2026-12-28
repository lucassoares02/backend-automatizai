const pool = require("../db");
const { resolveOpenStatus, scheduleOpenAt, manualUntil } = require("../helpers/openStatus");
const { DEFAULT_TIMEZONE } = require("../helpers/bookingSlots");
const { columnExists } = require("../helpers/schema");

// Lista TODAS as lojas (uso do admin do sistema no switcher do header).
// A tabela `companies` usa a coluna `name` como nome da loja (não existe
// `nome_fantasia`/`razao_social`/`cnpj`). O CompaniesModel do Portal lê `name`.
const findAllCompanies = async () => {
  const result = await pool.query(
    `SELECT id, name, business_segment, logo_url, banner_url, description, brand_color
       FROM companies
      ORDER BY name ASC NULLS LAST`,
  );
  return result.rows;
};

const find = async (id) => {
  const result = await pool.query(
    `SELECT
       c.*,
       cp.max_distance_meters_delivery,
       cp.kilometer_price,
       cp.max_distance_meters_free_delivery,
       cp.min_price_order,
       cp.min_tax_delivery,
       cp.accepts_orders_outside_delivery_area
     FROM companies c
     JOIN user_companies uc ON uc.company_id = c.id
     LEFT JOIN LATERAL (
       SELECT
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
       WHERE company_id = c.id
       ORDER BY id DESC
       LIMIT 1
     ) cp ON true
     WHERE uc.user_id = $1`,
    [id],
  );
  return result.rows || null;
};

const findId = async (id, company) => {
  const result = await pool.query(
    `SELECT
       c.*,
       cp.max_distance_meters_delivery,
       cp.kilometer_price,
       cp.max_distance_meters_free_delivery,
       cp.min_price_order,
       cp.min_tax_delivery,
       cp.accepts_orders_outside_delivery_area
     FROM companies c
     LEFT JOIN LATERAL (
       SELECT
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
       WHERE company_id = c.id
       ORDER BY id DESC
       LIMIT 1
     ) cp ON true
     WHERE c.id = $1`,
    [company],
  );
  return result.rows || null;
};

// const findProvidersCity = async (company) => {
//   const result = await pool.query(
//     "SELECT DISTINCT c.* FROM companies c JOIN routes r ON r.company_id = c.id JOIN route_cities rc ON rc.route_id = r.id JOIN companies c2 ON c2.codigo_municipio_ibge = rc.city_id WHERE c2.id = $1",
//     [company]
//   );
//   return result.rows || null;
// };

const findProvidersCity = async (company) => {
  const result = await pool.query(
    "SELECT c.*, MAX(o.id) AS order_id FROM companies c JOIN routes r ON r.company_id = c.id JOIN route_cities rc ON rc.route_id = r.id JOIN companies c2 ON c2.codigo_municipio_ibge = rc.city_id LEFT JOIN orders o ON o.supplier_id = c.id AND o.company_id = c2.id AND o.status = 'DRAFT' WHERE c2.id = $1 GROUP BY c.id;",
    [company],
  );
  return result.rows || null;
};

// update company
const update = async (company) => {
  const result = await pool.query("update companies set nome_fantasia = $1 where id = $2 RETURNING *", [company.nome_fantasia, company.id]);
  return result.rows[0];
};

const findOpeningHours = async (companyId) => {
  const result = await pool.query(
    `SELECT weekday, opens_at, closes_at, is_closed
       FROM company_opening_hours WHERE company_id = $1`,
    [companyId],
  );
  return result.rows;
};

// companies.manual_open_until (DB_CHANGES_NEEDED.md) é opcional: sem a coluna,
// a exceção expira só pela regra "o horário chegou ao mesmo estado".
const _hasManualUntil = () => columnExists("companies", "manual_open_until");

const _findOpenState = async (companyId) => {
  const untilCol = (await _hasManualUntil()) ? "manual_open_until" : "NULL::timestamptz AS manual_open_until";
  const result = await pool.query(
    `SELECT id, manual_open, ${untilCol}, COALESCE(timezone, $2) AS timezone FROM companies WHERE id = $1`,
    [companyId, DEFAULT_TIMEZONE],
  );
  return result.rows[0] || null;
};

// Limpa a exceção manual vencida (sem desfazer uma nova feita no meio tempo).
const clearManualOpen = async (companyId, previous) => {
  const untilSet = (await _hasManualUntil()) ? ", manual_open_until = NULL" : "";
  await pool.query(`UPDATE companies SET manual_open = NULL${untilSet} WHERE id = $1 AND manual_open = $2`, [
    companyId,
    previous,
  ]);
};

// Exceção manual de aberto/fechado. `manualOpen`: true|false abre/fecha agora;
// null segue o horário. Pedir o mesmo que o horário já diz não é exceção: grava
// null (assim "reabrir" uma loja fechada manualmente volta ao horário). A
// exceção vale até o horário chegar ao mesmo estado (`manual_open_until`).
const setOpenStatus = async (companyId, manualOpen) => {
  const company = await _findOpenState(companyId);
  if (!company) return null;
  const hours = await findOpeningHours(companyId);
  const now = new Date();
  let value = manualOpen;
  if (value !== null && value === scheduleOpenAt(hours, now, company.timezone)) value = null;
  const until = value === null ? null : manualUntil(hours, value, now, company.timezone);
  const hasUntil = await _hasManualUntil();
  const result = await pool.query(
    hasUntil
      ? "UPDATE companies SET manual_open = $1, manual_open_until = $3 WHERE id = $2 RETURNING id, manual_open"
      : "UPDATE companies SET manual_open = $1 WHERE id = $2 RETURNING id, manual_open",
    hasUntil ? [value, companyId, until] : [value, companyId],
  );
  return result.rows[0] || null;
};

// Status atual (aberto/fechado) da loja: horários + exceção manual. Consulta
// leve usada pelo header do portal (sino), sem carregar o dashboard inteiro.
const getOpenStatus = async (companyId) => {
  const [company, hours] = await Promise.all([_findOpenState(companyId), findOpeningHours(companyId)]);
  if (!company) return null;
  const { manual_expired: expired, ...status } = resolveOpenStatus(
    hours,
    company.manual_open,
    new Date(),
    company.timezone,
    company.manual_open_until,
  );
  // A exceção manual já terminou (o horário virou): limpa o campo.
  if (expired) await clearManualOpen(company.id, company.manual_open);
  return { id: company.id, ...status };
};

// Marca o onboarding como concluído (uma única vez). Idempotente: preserva a
// data original se já estiver marcado. Depois disso o portal não exibe mais o
// wizard no dashboard, mesmo que alguma etapa fique incompleta depois.
const markOnboardingCompleted = async (companyId) => {
  const result = await pool.query(
    `UPDATE companies
        SET onboarding_completed_at = COALESCE(onboarding_completed_at, now())
      WHERE id = $1
      RETURNING id, onboarding_completed_at`,
    [companyId],
  );
  return result.rows[0] || null;
};

// Marca que o lojista já viu o card "loja pronta para vender" do app (uma
// única vez, preserva a data original). Fica no servidor para o card não
// voltar depois de reinstalar o app. Sem a coluna (DB_CHANGES_NEEDED.md),
// não faz nada e responde `applied: false`.
const markSetupReadySeen = async (companyId) => {
  if (!(await columnExists("companies", "setup_ready_card_seen_at"))) {
    const exists = await pool.query("SELECT id FROM companies WHERE id = $1", [companyId]);
    return exists.rows[0] ? { id: exists.rows[0].id, applied: false } : null;
  }
  const result = await pool.query(
    `UPDATE companies
        SET setup_ready_card_seen_at = COALESCE(setup_ready_card_seen_at, now())
      WHERE id = $1
      RETURNING id, setup_ready_card_seen_at`,
    [companyId],
  );
  return result.rows[0] ? { ...result.rows[0], applied: true } : null;
};

module.exports = { find, findId, findAllCompanies, findProvidersCity, update, getOpenStatus, setOpenStatus, markOnboardingCompleted, markSetupReadySeen };
