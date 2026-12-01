const pool = require("../db");
const { columnExists } = require("../helpers/schema");

// Formas de pagamento online que a LOJA aceita pela Pagar.me (Pix e/ou cartão
// de crédito). É um controle interno do Arbian — independente do que a
// Pagar.me libera para o recebedor — e define o que o cliente vê e consegue
// usar no link de pagamento (cardápio público, tracking e troca de forma).
//
// Colunas: companies.pagarme_pix_enabled / companies.pagarme_card_enabled
// (migration em DB_CHANGES_NEEDED.md). Até a migration rodar, os dois métodos
// valem como ativos (comportamento anterior) e salvar a escolha é recusado (503).

const METHODS = ["pix", "card"];
const COLUMN = { pix: "pagarme_pix_enabled", card: "pagarme_card_enabled" };
const ALL_ACCEPTED = Object.freeze({ pix: true, card: true });

const _err = (message, status, code) => Object.assign(new Error(message), { status, code });

const isConfigurable = async () =>
  (await Promise.all(Object.values(COLUMN).map((c) => columnExists("companies", c)))).every(Boolean);

// Linha ausente/coluna nula conta como aceito (default da coluna é TRUE). Nunca
// devolve os dois desligados: o banco impede, mas um dado inconsistente não
// pode sumir com o pagamento online da loja sem aviso.
const normalize = (row) => {
  const pix = row?.pix !== false;
  const card = row?.card !== false;
  if (!pix && !card) return { ...ALL_ACCEPTED };
  return { pix, card };
};

/** { pix, card } aceitos pela loja. Tolerante à migration pendente. */
const getAcceptedMethods = async (companyId, db = pool) => {
  if (!(await isConfigurable())) return { ...ALL_ACCEPTED };
  const r = await db.query(
    `SELECT pagarme_pix_enabled AS pix, pagarme_card_enabled AS card
     FROM companies WHERE id = $1`,
    [Number(companyId)],
  );
  return normalize(r.rows[0]);
};

/** Configuração para a tela do comerciante: { pix, card, configurable }. */
const getSettings = async (companyId) => {
  const configurable = await isConfigurable();
  const methods = configurable ? await getAcceptedMethods(companyId) : { ...ALL_ACCEPTED };
  return { ...methods, configurable };
};

/** Salva a escolha. Exige ao menos um método ativo. */
const updateSettings = async (companyId, { pix, card } = {}) => {
  if (typeof pix !== "boolean" || typeof card !== "boolean") {
    throw _err("Informe pix e card como verdadeiro ou falso.", 400);
  }
  if (!pix && !card) {
    throw _err("Mantenha ao menos uma forma de pagamento online ativa.", 400, "no_method_enabled");
  }
  if (!(await isConfigurable())) {
    throw _err(
      "A escolha das formas de pagamento online ainda não está disponível. Tente novamente mais tarde.",
      503,
      "migration_pending",
    );
  }
  const r = await pool.query(
    `UPDATE companies
     SET pagarme_pix_enabled = $2, pagarme_card_enabled = $3
     WHERE id = $1
     RETURNING pagarme_pix_enabled AS pix, pagarme_card_enabled AS card`,
    [Number(companyId), pix, card],
  );
  if (!r.rows[0]) throw _err("Empresa não encontrada.", 404);
  return { ...normalize(r.rows[0]), configurable: true };
};

const methodLabel = (method) => (method === "pix" ? "Pix" : "cartão de crédito");

/** Lança 409 quando a loja desativou o método online informado. */
const assertMethodAccepted = async (companyId, method, db = pool) => {
  if (!METHODS.includes(method)) return;
  const accepted = await getAcceptedMethods(companyId, db);
  if (accepted[method] !== true) {
    throw _err(
      `Este estabelecimento não aceita pagamento online com ${methodLabel(method)}.`,
      409,
      "online_method_disabled",
    );
  }
};

/**
 * Sub-método online efetivo de um novo pedido: valida o escolhido e, sem
 * escolha, usa o único aceito (com os dois aceitos mantém null — o cliente
 * escolhe na tela de pagamento).
 */
const resolveOnlineMethod = async (companyId, requested, db = pool) => {
  const accepted = await getAcceptedMethods(companyId, db);
  if (METHODS.includes(requested)) {
    if (accepted[requested] !== true) {
      throw _err(
        `Este estabelecimento não aceita pagamento online com ${methodLabel(requested)}.`,
        409,
        "online_method_disabled",
      );
    }
    return requested;
  }
  if (accepted.pix && !accepted.card) return "pix";
  if (accepted.card && !accepted.pix) return "card";
  return null;
};

module.exports = {
  getAcceptedMethods,
  getSettings,
  updateSettings,
  assertMethodAccepted,
  resolveOnlineMethod,
  _testing: { normalize },
};
