// Versão da logo para preview de link (WhatsApp/Facebook): `logo_og.jpg`
// 400x400, fundo branco sólido (logo com transparência viraria fundo preto),
// JPEG baseline < 100 KB, salva no MinIO e guardada em companies.logo_og_url.
//
// O nome do arquivo leva um hash da logo de origem. Assim `syncCompany` sabe se a
// versão salva está em dia sem precisar de coluna extra, e cada logo nova ganha
// URL nova (o WhatsApp guarda o preview por URL de imagem).

const crypto = require("crypto");
const pool = require("../db");
const { columnExists } = require("../helpers/schema");

const SIZE = 400;
const PADDING = 24; // respiro em volta da logo (o WhatsApp corta bordas em alguns layouts)
const MAX_BYTES = 100 * 1024;
const MAX_SOURCE_BYTES = 15 * 1024 * 1024;
const BACKGROUND = { r: 255, g: 255, b: 255, alpha: 1 };
const RETRY_AFTER_FAILURE_MS = 10 * 60 * 1000;

// minioController exige as variáveis do MinIO já no require; carrega só quando usa.
const minio = () => require("../controllers/minioController");

const sourceHash = (logoUrl) =>
  crypto.createHash("sha1").update(String(logoUrl)).digest("hex").slice(0, 12);

const ogObjectKey = (companyId, logoUrl) =>
  `companies/logos/og/${companyId}/${sourceHash(logoUrl)}_logo_og.jpg`;

/** A logo_og_url salva corresponde à logo atual? */
const isUpToDate = (companyId, logoUrl, logoOgUrl) =>
  Boolean(logoOgUrl) && String(logoOgUrl).endsWith(`/${ogObjectKey(companyId, logoUrl)}`);

/**
 * Chave do objeto no nosso MinIO a partir da URL pública
 * (https://<MINIO_ENDPOINT>/<bucket>/<chave>), ou null se a URL for de fora.
 */
const minioKeyFromUrl = (logoUrl) => {
  const { MINIO_ENDPOINT, MINIO_BUCKET } = process.env;
  if (!MINIO_ENDPOINT || !MINIO_BUCKET) return null;
  let url;
  try {
    url = new URL(String(logoUrl));
  } catch (_) {
    return null;
  }
  if (url.hostname.toLowerCase() !== MINIO_ENDPOINT.toLowerCase()) return null;
  const prefix = `/${MINIO_BUCKET}/`;
  if (!url.pathname.startsWith(prefix)) return null;
  const key = decodeURIComponent(url.pathname.slice(prefix.length));
  return key && !key.includes("..") ? key : null;
};

/**
 * Baixa a logo. Do nosso MinIO sempre; de URL externa (ex.: logo vinda do iFood)
 * só com `allowExternal` — usado pelo script manual, nunca em requisição pública,
 * para o servidor não buscar URLs arbitrárias (SSRF).
 */
const loadSource = async (logoUrl, { allowExternal = false } = {}) => {
  const key = minioKeyFromUrl(logoUrl);
  if (key) return minio().getFile(key);
  if (!allowExternal || !/^https:\/\//i.test(String(logoUrl))) return null;
  const axios = require("axios");
  const res = await axios.get(String(logoUrl), {
    responseType: "arraybuffer",
    timeout: 15_000,
    maxContentLength: MAX_SOURCE_BYTES,
    maxRedirects: 3,
  });
  return Buffer.from(res.data);
};

/** Gera o JPEG 400x400 < 100 KB a partir da imagem original. */
const renderOgJpeg = async (source) => {
  const sharp = require("sharp");
  const inner = SIZE - PADDING * 2;
  const logo = await sharp(source, { failOn: "none", limitInputPixels: 80_000_000 })
    .rotate() // respeita a orientação EXIF de fotos
    .resize(inner, inner, { fit: "contain", background: BACKGROUND })
    .flatten({ background: BACKGROUND })
    .png()
    .toBuffer();

  for (const quality of [80, 70, 60, 50, 40]) {
    const jpeg = await sharp({
      create: { width: SIZE, height: SIZE, channels: 3, background: BACKGROUND },
    })
      .composite([{ input: logo, gravity: "center" }])
      .jpeg({ quality, progressive: false, chromaSubsampling: "4:2:0" })
      .toBuffer();
    if (jpeg.length < MAX_BYTES) return jpeg;
  }
  throw new Error("Não foi possível gerar a imagem de preview com menos de 100 KB.");
};

/**
 * Garante que a empresa tenha a logo_og da logo atual. Retorna
 * { status: "updated" | "up_to_date" | "cleared" | "skipped", url? }.
 */
const syncCompany = async (companyId, options = {}) => {
  if (!(await columnExists("companies", "logo_og_url"))) return { status: "skipped", reason: "no_column" };

  const { rows } = await pool.query(
    "SELECT id, logo_url, logo_og_url FROM companies WHERE id = $1",
    [companyId],
  );
  const company = rows[0];
  if (!company) return { status: "skipped", reason: "not_found" };

  const logoUrl = String(company.logo_url ?? "").trim();
  if (!logoUrl) {
    if (!company.logo_og_url) return { status: "up_to_date" };
    await pool.query(
      "UPDATE companies SET logo_og_url = NULL WHERE id = $1 AND logo_url IS NOT DISTINCT FROM $2",
      [companyId, company.logo_url],
    );
    return { status: "cleared" };
  }
  if (!options.force && isUpToDate(companyId, logoUrl, company.logo_og_url)) {
    return { status: "up_to_date", url: company.logo_og_url };
  }

  const source = await loadSource(logoUrl, options);
  if (!source) return { status: "skipped", reason: "external_logo" };

  const jpeg = await renderOgJpeg(source);
  const { url } = await minio().uploadFile(jpeg, ogObjectKey(companyId, logoUrl), "image/jpeg");

  // Só grava se a logo não mudou enquanto gerávamos (senão a próxima sync refaz).
  await pool.query(
    "UPDATE companies SET logo_og_url = $2 WHERE id = $1 AND logo_url IS NOT DISTINCT FROM $3",
    [companyId, url, company.logo_url],
  );
  return { status: "updated", url, bytes: jpeg.length };
};

// ─── Execução em segundo plano (após salvar a empresa / no preview) ───────────
const running = new Map(); // companyId -> Promise
const failedAt = new Map(); // companyId -> timestamp da última falha

/**
 * Dispara a sync sem bloquear quem chamou. Não roda duas vezes em paralelo para
 * a mesma empresa e, após uma falha, espera alguns minutos antes de tentar de
 * novo (o preview público chama isto a cada acesso de loja sem logo_og).
 */
const syncInBackground = (companyId, { respectCooldown = false } = {}) => {
  const id = Number(companyId);
  if (!Number.isInteger(id) || id <= 0) return;
  if (running.has(id)) return;
  if (respectCooldown && Date.now() - (failedAt.get(id) || 0) < RETRY_AFTER_FAILURE_MS) return;

  const job = syncCompany(id)
    .then((result) => {
      if (result.status === "skipped" && result.reason === "external_logo") failedAt.set(id, Date.now());
      else failedAt.delete(id);
      if (result.status === "updated") console.log(`[logo-og] Empresa ${id}: ${result.url} (${result.bytes} bytes)`);
    })
    .catch((err) => {
      failedAt.set(id, Date.now());
      console.warn(`[logo-og] Falha ao gerar a logo de preview da empresa ${id}: ${err.message}`);
    })
    .finally(() => running.delete(id));
  running.set(id, job);
};

module.exports = {
  isUpToDate,
  minioKeyFromUrl,
  ogObjectKey,
  renderOgJpeg,
  syncCompany,
  syncInBackground,
};
