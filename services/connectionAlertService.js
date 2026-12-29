const { n8nUrlWebhook } = require("./evolutionService");

const WEBHOOK_PATH = "whatsapp-conexao";
const FETCH_TIMEOUT_MS = 15000;
const RETRY_DELAYS_MS = [2000, 10000];

// Só o que muda a situação da loja. "connecting" é etapa intermediária.
const FORWARDED_STATES = new Set(["open", "close", "refused"]);

const _wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Repassa ao n8n a mudança de conexão do WhatsApp da loja. O fluxo de lá
 * confirma a queda, evita aviso repetido e fala com o dono pelo número do Arbian.
 * Best-effort: nunca lança, para não afetar o webhook da Evolution.
 */
const forwardConnectionUpdate = async (instance, data, { retryDelays = RETRY_DELAYS_MS } = {}) => {
  try {
    const state = String(data?.state ?? "").toLowerCase();
    if (!instance || !FORWARDED_STATES.has(state)) return false;

    const user = process.env.WEBHOOK_N8N_USER;
    const pass = process.env.WEBHOOK_N8N_PASS;
    if (!user || !pass) {
      console.error(`Erro ao enviar webhook ${WEBHOOK_PATH}: WEBHOOK_N8N_USER/WEBHOOK_N8N_PASS não configurados no ambiente da API.`);
      return false;
    }
    const credentials = `${user}:${pass}`;
    const request = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${Buffer.from(credentials).toString("base64")}`,
      },
      body: JSON.stringify({
        event: "connection.update",
        instance,
        data: { state, statusReason: data?.statusReason ?? null },
      }),
    };

    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(`${n8nUrlWebhook}${WEBHOOK_PATH}`, {
          ...request,
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return true;
      } catch (err) {
        if (attempt >= retryDelays.length) {
          console.error(`Erro ao enviar webhook ${WEBHOOK_PATH}. instance=${instance} state=${state} erro=${err.message}`);
          return false;
        }
        await _wait(retryDelays[attempt]);
      }
    }
  } catch (err) {
    console.error(`Erro inesperado no webhook ${WEBHOOK_PATH}. instance=${instance} erro=${err.message}`);
    return false;
  }
};

module.exports = { forwardConnectionUpdate };
