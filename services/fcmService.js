// Envio de push pelo Firebase Cloud Messaging (API HTTP v1).
//
// Credencial: conta de serviço do projeto Firebase, por UMA destas envs:
//   FIREBASE_SERVICE_ACCOUNT_JSON  → conteúdo do JSON (texto puro ou base64)
//   FIREBASE_SERVICE_ACCOUNT_PATH  → caminho do arquivo .json no servidor
// Opcional: FIREBASE_PROJECT_ID (padrão: project_id da conta de serviço).
//
// Sem credencial o serviço fica desligado (isConfigured() = false) e nenhum
// push é enviado — o resto da API segue normal.
const fs = require("fs");
const { GoogleAuth } = require("google-auth-library");

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const TIMEOUT_MS = 10000;

let _state; // { projectId, auth } | null (sem credencial)

const _parseCredentials = () => {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim();
  const path = (process.env.FIREBASE_SERVICE_ACCOUNT_PATH || "").trim();
  let text = null;
  if (raw) {
    text = raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
  } else if (path) {
    text = fs.readFileSync(path, "utf8");
  }
  if (!text) return null;
  const json = JSON.parse(text);
  if (!json.client_email || !json.private_key) {
    throw new Error("conta de serviço sem client_email/private_key");
  }
  return json;
};

const _load = () => {
  if (_state !== undefined) return _state;
  try {
    const credentials = _parseCredentials();
    if (!credentials) {
      _state = null;
    } else {
      const projectId = (process.env.FIREBASE_PROJECT_ID || credentials.project_id || "").trim();
      if (!projectId) throw new Error("FIREBASE_PROJECT_ID ausente");
      _state = { projectId, auth: new GoogleAuth({ credentials, scopes: [SCOPE] }) };
    }
  } catch (err) {
    console.error(`[push] Credencial do Firebase inválida: ${err.message}`);
    _state = null;
  }
  return _state;
};

const isConfigured = () => _load() !== null;

/** Só para testes: troca/limpa a configuração carregada. */
const _setStateForTests = (state) => {
  _state = state;
};

/** Token que o FCM não aceita mais (app desinstalado, logout, token trocado). */
const _isInvalidToken = (status, error) => {
  const codes = (error?.details || []).map((d) => d?.errorCode).filter(Boolean);
  if (codes.includes("UNREGISTERED") || status === 404) return true;
  return status === 400 && /registration token/i.test(error?.message || "");
};

/**
 * Envia [message] (objeto `message` da API v1, sem o `token`) para [token].
 * Nunca lança: devolve { ok, invalidToken, error }.
 */
const sendToToken = async (token, message) => {
  const state = _load();
  if (!state) return { ok: false, invalidToken: false, error: "not_configured" };
  try {
    const client = await state.auth.getClient();
    const res = await client.request({
      url: `https://fcm.googleapis.com/v1/projects/${state.projectId}/messages:send`,
      method: "POST",
      data: { message: { ...message, token } },
      timeout: TIMEOUT_MS,
      validateStatus: () => true,
    });
    if (res.status >= 200 && res.status < 300) return { ok: true, invalidToken: false };
    const error = res.data?.error;
    return {
      ok: false,
      invalidToken: _isInvalidToken(res.status, error),
      error: `HTTP ${res.status}: ${error?.message || "erro desconhecido"}`,
    };
  } catch (err) {
    const status = err?.response?.status;
    const error = err?.response?.data?.error;
    return {
      ok: false,
      invalidToken: status ? _isInvalidToken(status, error) : false,
      error: err.message,
    };
  }
};

module.exports = { isConfigured, sendToToken, _isInvalidToken, _setStateForTests };
