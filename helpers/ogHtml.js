// Funções puras do preview de link (Open Graph) do cardápio. O serviço
// (services/ogPreviewService.js) cuida de banco/cache/arquivo; aqui fica só o que
// dá para testar sem infraestrutura: escape, resolução da loja e substituição.

const ROOT_DOMAIN = "arbian.com.br";
// Hosts da plataforma que nunca são loja (mesma lista do redirect do portal e de
// RESERVED_COMPANY_SLUGS em companiessssService).
const RESERVED_SUBDOMAINS = new Set(["portal", "www", "dash"]);

const DEFAULT_OG = Object.freeze({
  title: "Arbian",
  description: "Seu cardápio digital! Faça seu pedido online.",
  url: "https://dash.arbian.com.br/",
  image: "https://dash.arbian.com.br/og-arbian.jpg",
});

const TITLE_MAX = 80;
const DESCRIPTION_MAX = 200;

/** Escape para texto e valores de atributo HTML (nome/descrição vêm do comerciante). */
const escapeHtml = (value) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** Colapsa espaços/quebras de linha e corta em `max` caracteres (com reticências). */
const clip = (value, max) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
};

/** Host normalizado (minúsculo, sem porta) ou null se tiver caracteres inválidos. */
const normalizeHost = (raw) => {
  const host = String(raw ?? "").split(",")[0].trim().toLowerCase().replace(/:\d+$/, "");
  if (!host || host.length > 253 || !/^[a-z0-9.-]+$/.test(host)) return null;
  return host;
};

const isPlatformHost = (host) => host === ROOT_DOMAIN || host?.endsWith(`.${ROOT_DOMAIN}`);

/** Caminho da requisição original (header do nginx), só se for um path seguro. */
const normalizePath = (raw) => {
  const path = String(raw ?? "/");
  if (!path.startsWith("/") || path.startsWith("//") || path.length > 2000) return "/";
  return path;
};

/**
 * Qual loja a URL aponta. Prioridade:
 *   1. `/order/<slug|uuid|id>` (links de produto e o dash.arbian.com.br/order/...);
 *   2. subdomínio `<slug>.arbian.com.br` (exceto os reservados).
 * Retorna a chave em minúsculas, ou null quando não há loja na URL.
 */
const resolveStoreKey = (host, path) => {
  if (!isPlatformHost(host)) return null;
  const match = /^\/order\/([^/?#]+)/i.exec(path || "");
  if (match) {
    let key;
    try {
      key = decodeURIComponent(match[1]).trim().toLowerCase();
    } catch (_) {
      key = "";
    }
    if (/^[a-z0-9-]{1,120}$/.test(key)) return key;
  }
  const labels = host.split(".");
  if (labels.length !== ROOT_DOMAIN.split(".").length + 1) return null;
  const sub = labels[0];
  if (RESERVED_SUBDOMAINS.has(sub) || !/^[a-z0-9-]{1,120}$/.test(sub)) return null;
  return sub;
};

/**
 * Valores finais das tags (ainda sem escape). `store` = linha da empresa ou null.
 */
const buildOgValues = ({ store, host, path }) => {
  let urlPath = normalizePath(path);
  if (urlPath === "/index.html") urlPath = "/";
  const url = isPlatformHost(host) ? `https://${host}${urlPath}` : DEFAULT_OG.url;
  if (!store || !String(store.name ?? "").trim()) return { ...DEFAULT_OG, url };
  const title = clip(store.name, TITLE_MAX);
  const description =
    clip(store.description, DESCRIPTION_MAX) ||
    clip(`Faça seu pedido online no cardápio digital de ${title}.`, DESCRIPTION_MAX);
  return { title, description, url, image: store.logo_og_url || DEFAULT_OG.image };
};

/**
 * Troca os marcadores __OG_*__ do template. split/join em vez de replace() para
 * que `$&`, `$1` etc. num nome de loja não sejam interpretados.
 */
const renderOgTemplate = (template, values) => {
  const map = {
    __OG_TITLE__: values.title,
    __OG_DESC__: values.description,
    __OG_URL__: values.url,
    __OG_IMAGE__: values.image,
  };
  let html = template;
  for (const [marker, value] of Object.entries(map)) {
    html = html.split(marker).join(escapeHtml(value));
  }
  return html;
};

module.exports = {
  DEFAULT_OG,
  RESERVED_SUBDOMAINS,
  buildOgValues,
  clip,
  escapeHtml,
  isPlatformHost,
  normalizeHost,
  normalizePath,
  renderOgTemplate,
  resolveStoreKey,
};
