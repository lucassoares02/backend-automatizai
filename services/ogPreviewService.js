// Preview de link (Open Graph) do cardápio. O crawler do WhatsApp não executa
// JS, então o nginx manda `/`, `/index.html` e as rotas do app (fallback do
// try_files) para cá; devolvemos o index.html do build com as tags da loja.
// JS/wasm/fontes/imagens continuam estáticos no nginx.
//
// Template: `index.og.html` gerado pelo portal/build-web.sh (com os marcadores
// __OG_*__), lido de PORTAL_WEB_DIR. Fica em memória e é relido quando o arquivo
// muda (cada deploy do portal troca o ?v=<build> do index).

const fs = require("fs");
const path = require("path");
const pool = require("../db");
const cache = require("../helpers/cache");
const { columnExists } = require("../helpers/schema");
const { UUID_RE } = require("../helpers/companySlug");
const { buildOgValues, renderOgTemplate, resolveStoreKey } = require("../helpers/ogHtml");
const logoOg = require("./logoOgService");

const STORE_CACHE_TTL_SECONDS = 60;
const TEMPLATE_CHECK_INTERVAL_MS = 5000;

const templatePath = () =>
  path.join(
    process.env.PORTAL_WEB_DIR || path.resolve(__dirname, "../../portal/build/web"),
    "index.og.html",
  );

let template = null; // { html, mtimeMs, checkedAt, file }

/** Template em memória; null se o arquivo não existir (o nginx serve o estático). */
const loadTemplate = async () => {
  const file = templatePath();
  const now = Date.now();
  if (template && template.file === file && now - template.checkedAt < TEMPLATE_CHECK_INTERVAL_MS) {
    return template.html;
  }
  try {
    const stat = await fs.promises.stat(file);
    if (!template || template.file !== file || template.mtimeMs !== stat.mtimeMs) {
      const html = await fs.promises.readFile(file, "utf8");
      template = { html, mtimeMs: stat.mtimeMs, checkedAt: now, file };
    } else {
      template.checkedAt = now;
    }
    return template.html;
  } catch (err) {
    if (!template || template.file !== file) {
      console.warn(`[og] Template indisponível (${file}): ${err.message}`);
    }
    template = null;
    return null;
  }
};

/** Empresa pela chave da URL (slug, uuid ou id), com cache curto. */
const findStore = async (key) => {
  if (!key) return null;
  const cacheKey = `og:store:${key}`;
  const cached = await cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const hasSlug = await columnExists("companies", "slug");
  const hasOg = await columnExists("companies", "logo_og_url");
  const conditions = [];
  const params = [];
  if (hasSlug) {
    params.push(key);
    conditions.push(`slug = $${params.length}`);
  }
  if (UUID_RE.test(key)) {
    params.push(key);
    conditions.push(`uuid = $${params.length}::uuid`);
  }
  if (/^\d{1,9}$/.test(key)) {
    params.push(Number(key));
    conditions.push(`id = $${params.length}`);
  }
  let store = null;
  if (conditions.length > 0) {
    const { rows } = await pool.query(
      `SELECT id, name, description, logo_url,
              ${hasOg ? "logo_og_url" : "NULL::text AS logo_og_url"}
         FROM companies
        WHERE ${conditions.join(" OR ")}
        ORDER BY id
        LIMIT 1`,
      params,
    );
    store = rows[0] || null;
  }
  // Guarda também o "não existe" para subdomínio aleatório não bater no banco.
  await cache.set(cacheKey, store, STORE_CACHE_TTL_SECONDS);
  return store;
};

/**
 * HTML do index com as tags preenchidas, ou null se o template não existir.
 * `host`/`path` já normalizados pelo controller.
 */
const renderIndex = async ({ host, path: reqPath }) => {
  const html = await loadTemplate();
  if (html == null) return null;

  let store = null;
  try {
    store = await findStore(resolveStoreKey(host, reqPath));
  } catch (err) {
    // Banco fora: ainda servimos o app com a identidade do Arbian.
    console.warn(`[og] Falha ao buscar a loja: ${err.message}`);
  }
  // Loja com logo e sem a versão de preview em dia (logo salva por outro
  // caminho, antes desta feature ou com desenho antigo): gera em segundo plano
  // para os próximos acessos.
  const logoUrl = String(store?.logo_url ?? "").trim();
  if (logoUrl && !logoOg.isUpToDate(store.id, logoUrl, store.logo_og_url)) {
    logoOg.syncInBackground(store.id, { respectCooldown: true });
  }
  return renderOgTemplate(html, buildOgValues({ store, host, path: reqPath }));
};

module.exports = { renderIndex, findStore, loadTemplate };
