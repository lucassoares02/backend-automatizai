const fs = require("fs");
const msgVars = require("../helpers/messageVariables");
const path = require("path");
const pool = require("../db");
const { mimeFromUrl } = require("../helpers/imageMime");

// Releases do sistema (novidades implementadas), visíveis só para o admin do
// sistema em Minha Conta → Configurações → Releases.
//
// Duas origens:
//  - 'auto'   → registradas ao desenvolver um recurso, no arquivo
//               api/releases/releases.json (versionado junto com o código).
//               A API importa as entradas novas (pela "key") na primeira
//               listagem de cada processo. Edições/exclusões feitas no portal
//               são preservadas: a importação nunca sobrescreve.
//  - 'manual' → criadas pelo admin no portal.

const MANIFEST_PATH = path.join(__dirname, "..", "releases", "releases.json");
const CUSTOMER_NOTICE_WEBHOOK = "https://n8n.arbian.com.br/webhook/avisos-clientes";

const _webhookAuthHeader = () => {
  const user = process.env.WEBHOOK_N8N_USER;
  const pass = process.env.WEBHOOK_N8N_PASS;
  if (!user || !pass) return null;
  return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
};

// Todas as fotos vão dentro de "release": image_url (capa) e images
// (url + mimetype, em ordem). Nada de imagens fora do objeto release.
const buildCustomerNoticePayload = (release) => {
  const imageUrls = _imageList(release);
  const first = imageUrls[0] ?? null;
  // Variáveis {titulo}, {data} e {link} são preenchidas antes de enviar.
  const vars = msgVars.releaseVars(release);
  return {
    release: {
      id: release.id,
      title: msgVars.renderMessage(release.title, vars),
      description: msgVars.renderMessage(release.description, vars),
      image_url: first,
      image_mimetype: first ? mimeFromUrl(first) : null,
      images: imageUrls.map((url) => ({ url, mimetype: mimeFromUrl(url) })),
    },
  };
};

const TITLE_MAX = 160;
const DESCRIPTION_MAX = 20000;
const IMAGE_URL_MAX = 1000;
// O fluxo de avisos do WhatsApp envia no máximo 5 imagens por aviso.
const IMAGES_MAX = 5;
const SCOPES_MAX = 10;
const KEY_RE = /^[a-z0-9][a-z0-9._-]{2,119}$/;

const _error = (code, message) => Object.assign(new Error(message), { code });

// 42P01 = tabela inexistente; 42703 = coluna inexistente (tabela criada com uma
// versão antiga do DB_CHANGES_NEEDED.md, ex.: sem deleted_at).
const _missingTable = (error) => {
  if (error?.code === "42P01") return _error("TABLE_MISSING", "Tabela releases ainda não criada no banco");
  if (error?.code === "42703") {
    return _error("SCHEMA_OUTDATED", "Tabela releases desatualizada no banco (veja DB_CHANGES_NEEDED.md)");
  }
  return error;
};

const _text = (value) => (typeof value === "string" ? value.trim() : "");

const _parseDate = (value) => {
  if (value === undefined || value === null || value === "") return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
};

const _normalizeScopes = (value) => {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return undefined;
  const scopes = [...new Set(value.map(_text).filter(Boolean).map((s) => s.toLowerCase().slice(0, 30)))];
  return scopes.length > SCOPES_MAX ? undefined : scopes;
};

const _validateImageUrl = (value) => {
  if (value === null || value === "") return null;
  const url = _text(value);
  if (!/^https:\/\/\S+$/i.test(url) || url.length > IMAGE_URL_MAX) {
    throw _error("INVALID_IMAGE", "URL da imagem inválida");
  }
  return url;
};

const _validateImageUrls = (value) => {
  if (value === null) return [];
  if (!Array.isArray(value)) throw _error("INVALID_IMAGE", "Lista de imagens inválida");
  const urls = [...new Set(value.filter((v) => v !== null && v !== "").map(_validateImageUrl))];
  if (urls.length > IMAGES_MAX) throw _error("INVALID_IMAGE", `Envie no máximo ${IMAGES_MAX} fotos`);
  return urls;
};

// Fotos da release em ordem: image_urls (coluna nova) ou, sem ela, image_url.
const _imageList = (row) => {
  const list = Array.isArray(row?.image_urls) ? row.image_urls.filter(Boolean) : [];
  if (list.length) return list;
  return row?.image_url ? [row.image_url] : [];
};

const _present = (row) => {
  if (!row) return row;
  const imageUrls = _imageList(row);
  return { ...row, image_url: imageUrls[0] ?? null, image_urls: imageUrls };
};

// Valida o corpo de criação (partial=false) ou edição (partial=true) e devolve
// somente os campos aceitos.
const validateInput = (body, { partial = false } = {}) => {
  const input = body && typeof body === "object" ? body : {};
  const out = {};

  if (!partial || input.title !== undefined) {
    const title = _text(input.title);
    if (!title) throw _error("INVALID_TITLE", "Informe o título");
    if (title.length > TITLE_MAX) throw _error("INVALID_TITLE", `Título com mais de ${TITLE_MAX} caracteres`);
    out.title = title;
  }
  if (!partial || input.description !== undefined) {
    const description = _text(input.description);
    if (!description) throw _error("INVALID_DESCRIPTION", "Informe a descrição");
    if (description.length > DESCRIPTION_MAX) throw _error("INVALID_DESCRIPTION", "Descrição muito longa");
    out.description = description;
  }
  // image_urls (lista, ordem de exibição) tem prioridade; image_url (uma foto)
  // continua aceito por compatibilidade. A 1ª foto é sempre a "capa" (image_url).
  if (input.image_urls !== undefined) {
    out.image_urls = _validateImageUrls(input.image_urls);
    out.image_url = out.image_urls[0] ?? null;
  } else if (input.image_url !== undefined) {
    out.image_url = _validateImageUrl(input.image_url);
    out.image_urls = out.image_url ? [out.image_url] : [];
  }
  if (input.scopes !== undefined) {
    const scopes = _normalizeScopes(input.scopes);
    if (scopes === undefined) throw _error("INVALID_SCOPES", "Áreas inválidas");
    out.scopes = scopes;
  }
  if (input.released_at !== undefined) {
    const date = _parseDate(input.released_at);
    if (!date) throw _error("INVALID_DATE", "Data da release inválida");
    out.released_at = date;
  }
  if (partial && Object.keys(out).length === 0) throw _error("NOTHING_TO_UPDATE", "Nada para alterar");
  return out;
};

// ─── Importação automática (api/releases/releases.json) ─────────────────────

// Lê e valida o manifesto. Entradas inválidas são ignoradas com aviso (um erro
// de digitação não pode derrubar a importação das demais).
const readManifest = (filePath = MANIFEST_PATH) => {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const parsed = JSON.parse(raw);
  const list = Array.isArray(parsed) ? parsed : parsed?.releases;
  if (!Array.isArray(list)) return [];

  const seen = new Set();
  const entries = [];
  for (const item of list) {
    const key = _text(item?.key);
    try {
      if (!KEY_RE.test(key)) throw _error("INVALID_KEY", "key inválida");
      if (seen.has(key)) throw _error("DUPLICATED_KEY", "key repetida");
      const data = validateInput(item);
      const releasedAt = _parseDate(item.released_at);
      if (releasedAt === undefined) throw _error("INVALID_DATE", "released_at inválido");
      seen.add(key);
      entries.push({ key, ...data, released_at: releasedAt });
    } catch (error) {
      console.warn(`[releases] Entrada ignorada em releases.json (${key || "sem key"}): ${error.message}`);
    }
  }
  return entries;
};

const syncFromManifest = async ({ db = pool, entries = readManifest() } = {}) => {
  let inserted = 0;
  for (const e of entries) {
    const result = await db.query(
      `INSERT INTO releases (title, description, image_url, scopes, source, source_key, released_at)
       VALUES ($1, $2, $3, $4, 'auto', $5, COALESCE($6, now()))
       ON CONFLICT (source_key) WHERE source_key IS NOT NULL DO NOTHING
       RETURNING id`,
      [e.title, e.description, e.image_url ?? null, e.scopes ?? [], e.key, e.released_at],
    );
    if (result.rows[0]) inserted += 1;
  }
  return { total: entries.length, inserted };
};

// Importa uma vez por processo; se falhar (ex.: tabela ainda não criada),
// tenta de novo na próxima chamada.
let _syncPromise = null;
const ensureSynced = (db = pool) => {
  if (!_syncPromise) {
    _syncPromise = syncFromManifest({ db })
      .then((result) => {
        if (result.inserted > 0) console.log(`[releases] ${result.inserted} release(s) importada(s) de releases.json`);
        return result;
      })
      .catch((error) => {
        _syncPromise = null;
        throw _missingTable(error);
      });
  }
  return _syncPromise;
};

const _resetSyncForTests = () => {
  _syncPromise = null;
  _imageUrlsColumn = null;
};

// ─── CRUD ───────────────────────────────────────────────────────────────────

// A coluna releases.image_urls (várias fotos) pode ainda não existir no banco
// (DB_CHANGES_NEEDED.md). Sem ela, a API segue com uma foto (image_url).
// O resultado positivo fica em cache; o negativo é reavaliado a cada minuto.
let _imageUrlsColumn = null; // { value, at }
const _hasImageUrlsColumn = async (db) => {
  if (_imageUrlsColumn && (_imageUrlsColumn.value || Date.now() - _imageUrlsColumn.at < 60000)) {
    return _imageUrlsColumn.value;
  }
  let value = false;
  try {
    const result = await db.query(
      `SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'releases' AND column_name = 'image_urls'`,
    );
    value = result.rows.length > 0;
  } catch (_) {
    value = false;
  }
  _imageUrlsColumn = { value, at: Date.now() };
  return value;
};

const _select = (withImages) => `SELECT r.id, r.title, r.description, r.image_url,${withImages ? " r.image_urls," : ""}
                       r.scopes, r.source, r.source_key,
                       r.released_at, r.created_at, r.updated_at, r.created_by_user_id,
                       u.name AS created_by_name
                  FROM releases r
                  LEFT JOIN users u ON u.id = r.created_by_user_id`;

// Sem a coluna nova só cabe uma foto: avisa em vez de descartar as demais.
const _checkImagesFit = (data, withImages) => {
  if (!withImages && (data.image_urls?.length ?? 0) > 1) {
    throw _error(
      "SCHEMA_OUTDATED",
      "Para salvar mais de uma foto, aplique a alteração da tabela releases (veja DB_CHANGES_NEEDED.md)",
    );
  }
};

const list = async (db = pool) => {
  try {
    await ensureSynced(db);
  } catch (error) {
    if (error.code === "TABLE_MISSING" || error.code === "SCHEMA_OUTDATED") throw error;
    // Falha de leitura do manifesto não impede listar o que já está no banco.
    console.error("[releases] Falha ao importar releases.json:", error.message);
  }
  try {
    const withImages = await _hasImageUrlsColumn(db);
    const result = await db.query(
      `${_select(withImages)} WHERE r.deleted_at IS NULL ORDER BY r.released_at DESC, r.id DESC`,
    );
    return result.rows.map(_present);
  } catch (error) {
    throw _missingTable(error);
  }
};

const _findActive = async (db, id) => {
  const withImages = await _hasImageUrlsColumn(db);
  const result = await db.query(`${_select(withImages)} WHERE r.id = $1 AND r.deleted_at IS NULL`, [id]);
  if (!result.rows[0]) throw _error("NOT_FOUND", "Release não encontrada");
  return _present(result.rows[0]);
};

// Envia os dados da release ao fluxo de avisos para clientes. O disparo é
// explícito (feito pelo admin no Portal) e inclui a URL da imagem quando houver.
const sendToCustomers = async (id, { db = pool, fetcher = fetch } = {}) => {
  const release = await _findActive(db, id);
  const auth = _webhookAuthHeader();
  if (!auth) {
    throw Object.assign(new Error("A autenticação do webhook n8n não está configurada."), { status: 503 });
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetcher(CUSTOMER_NOTICE_WEBHOOK, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: auth,
      },
      body: JSON.stringify(buildCustomerNoticePayload(release)),
      signal: controller.signal,
    });
    if (!response.ok) {
      // Repassa o motivo devolvido pelo fluxo (ex.: { ok:false, erro:"..." }).
      let detail = "";
      try {
        const raw = typeof response.text === "function" ? await response.text() : "";
        try {
          const parsed = JSON.parse(raw);
          detail = _text(parsed?.erro || parsed?.message || parsed?.error);
        } catch (_) {
          detail = _text(raw);
        }
      } catch (_) {}
      const suffix = detail ? `: ${detail.slice(0, 200)}` : "";
      throw Object.assign(new Error(`Webhook n8n respondeu ${response.status}${suffix}`), { status: 502 });
    }
    return { sent: true, releaseId: release.id };
  } catch (error) {
    if (error.name === "AbortError") {
      throw Object.assign(new Error("Tempo esgotado ao enviar o aviso aos clientes"), { status: 504 });
    }
    if (error.status) throw error;
    throw Object.assign(new Error("Não foi possível enviar o aviso aos clientes"), { status: 502 });
  } finally {
    clearTimeout(timeout);
  }
};

const create = async (body, userId, db = pool) => {
  const data = validateInput(body);
  const withImages = await _hasImageUrlsColumn(db);
  _checkImagesFit(data, withImages);
  try {
    const params = [data.title, data.description, data.image_url ?? null, data.scopes ?? [], data.released_at ?? null, userId ?? null];
    if (withImages) params.push(data.image_urls ?? []);
    const result = await db.query(
      `INSERT INTO releases (title, description, image_url, scopes, source, released_at, created_by_user_id${withImages ? ", image_urls" : ""})
       VALUES ($1, $2, $3, $4, 'manual', COALESCE($5, now()), $6${withImages ? ", $7" : ""})
       RETURNING id`,
      params,
    );
    return await _findActive(db, result.rows[0].id);
  } catch (error) {
    throw _missingTable(error);
  }
};

const UPDATABLE = ["title", "description", "image_url", "image_urls", "scopes", "released_at"];

const update = async (id, body, db = pool) => {
  const data = validateInput(body, { partial: true });
  const withImages = data.image_urls !== undefined ? await _hasImageUrlsColumn(db) : false;
  _checkImagesFit(data, withImages);
  const sets = [];
  const params = [];
  for (const field of UPDATABLE) {
    if (field === "image_urls" && !withImages) continue;
    if (data[field] === undefined) continue;
    params.push(data[field]);
    sets.push(`${field} = $${params.length}`);
  }
  params.push(id);
  try {
    const result = await db.query(
      `UPDATE releases SET ${sets.join(", ")}, updated_at = now()
        WHERE id = $${params.length} AND deleted_at IS NULL
        RETURNING id`,
      params,
    );
    if (!result.rows[0]) throw _error("NOT_FOUND", "Release não encontrada");
    return await _findActive(db, id);
  } catch (error) {
    throw _missingTable(error);
  }
};

// Exclusão lógica: assim uma release automática não volta na próxima importação.
const remove = async (id, db = pool) => {
  try {
    const result = await db.query(
      `UPDATE releases SET deleted_at = now(), updated_at = now()
        WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
      [id],
    );
    if (!result.rows[0]) throw _error("NOT_FOUND", "Release não encontrada");
  } catch (error) {
    throw _missingTable(error);
  }
};

module.exports = {
  MANIFEST_PATH,
  validateInput,
  readManifest,
  syncFromManifest,
  ensureSynced,
  list,
  create,
  update,
  remove,
  sendToCustomers,
  buildCustomerNoticePayload,
  IMAGES_MAX,
  _resetSyncForTests,
};
