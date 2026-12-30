// Variáveis de mensagem ({nome}) usadas nos textos enviados aos clientes.
// Mesma dinâmica da "Notificação por etapa": o comerciante escreve {cliente},
// {loja}… e a API troca pelo valor real antes de enviar ao n8n.
//
// Mantenha as listas em sincronia com o Portal
// (portal/lib/shared/widgets/message_variables.dart) e o app
// (mobile/lib/shared/widgets/message_variables.dart).

/** Variáveis aceitas no título/texto da campanha. */
const CAMPAIGN_VARIABLES = Object.freeze(["cliente", "primeiro_nome", "loja", "link"]);
/** Variáveis que dependem de cada cliente (resolvidas por destinatário). */
const CAMPAIGN_CLIENT_VARIABLES = Object.freeze(["cliente", "primeiro_nome"]);
/** Variáveis aceitas no título/descrição da release (aviso aos clientes). */
const RELEASE_VARIABLES = Object.freeze(["titulo", "data", "link"]);

// Link do painel enviado no aviso das releases (clientes da Arbian).
const PORTAL_URL = "https://dash.arbian.com.br";

const firstName = (name) => String(name ?? "").trim().split(/\s+/)[0] || "";

/**
 * Troca as variáveis do texto. Variáveis desconhecidas ficam como estão; as
 * conhecidas sem valor somem sem deixar espaço duplo nem espaço antes de
 * pontuação ("Olá {cliente}!" sem nome → "Olá!"). Quebras de linha são
 * preservadas.
 */
const renderMessage = (template, vars = {}) => {
  if (template == null) return template;
  const text = String(template);
  if (!text.includes("{")) return text;
  return Object.entries(vars)
    .reduce((acc, [key, value]) => acc.replaceAll(`{${key}}`, value == null ? "" : String(value)), text)
    .split("\n")
    .map((line) =>
      line
        .replace(/[ \t]{2,}/g, " ")
        .replace(/[ \t]+([!?.,;:])/g, "$1")
        .replace(/^[ \t]*[,;:][ \t]*/, "")
        .trim(),
    )
    .join("\n")
    .trim();
};

/** Valores comuns a todos os destinatários da campanha. */
const campaignSharedVars = ({ companyName, orderLink }) => ({
  loja: companyName ?? "",
  link: orderLink ?? "",
});

/** Valores de um cliente específico da campanha. */
const campaignClientVars = (client) => ({
  cliente: String(client?.name ?? "").trim(),
  primeiro_nome: firstName(client?.name),
});

/** "dd/mm/aaaa" de uma data (Date ou string ISO); vazio se inválida. */
const formatDateBr = (value) => {
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(d);
};

const releaseVars = (release) => ({
  titulo: String(release?.title ?? "").trim(),
  data: formatDateBr(release?.released_at),
  link: PORTAL_URL,
});

module.exports = {
  CAMPAIGN_VARIABLES,
  CAMPAIGN_CLIENT_VARIABLES,
  RELEASE_VARIABLES,
  renderMessage,
  campaignSharedVars,
  campaignClientVars,
  releaseVars,
  firstName,
  formatDateBr,
};
