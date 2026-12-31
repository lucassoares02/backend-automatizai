// Notificações push do app mobile (Firebase Cloud Messaging).
//
// Eventos enviados hoje:
//   - novo pedido (entrou em "Aguardando"/"Confirmado")  → type new_order
//     (lojas de serviços: novo agendamento                → type new_appointment)
//   - mensagem do cliente no chat do pedido              → type order_message
//   - cliente remarcou o agendamento                     → type appointment_rescheduled
//     (appointmentRescheduleAlertService, id appointment_rescheduled:<id>:<n>)
//   - cliente cancelou o pedido/agendamento              → type order_canceled
//     (orderCustomerCancelAlertService, id order_canceled_by_customer:<pedido>)
//
// Dois caminhos levam ao envio, sempre idempotentes por `event_key`
// (tabela push_notification_events, ON CONFLICT DO NOTHING):
//   1. gancho imediato — orderWebhookService.notifyAwaitingOrder e o envio de
//      mensagem pelo cliente (orderMessagesController.publicSend);
//   2. varredura a cada SWEEP_INTERVAL_MS — pega pedidos/mensagens gravados
//      fora da API (ex.: n8n inserindo direto no banco).
//
// O contrato do payload `data` está em mobile/lib/core/push/push_message.dart.
// Sem Firebase configurado (fcmService.isConfigured() = false) ou sem as
// tabelas (DB_CHANGES_NEEDED.md #41), nada é enviado e nada quebra.
const pool = require("../db");
const fcm = require("./fcmService");
const { tableExists } = require("../helpers/schema");

const SWEEP_INTERVAL_MS = Number(process.env.PUSH_SWEEP_INTERVAL_MS) || 20000;
const PLATFORMS = new Set(["android", "ios"]);
const NEW_ORDER_STATUSES = [1, 2];
const MESSAGE_PREVIEW_MAX = 180;
const TIMEZONE = "America/Sao_Paulo";

// Canais Android (criados pelo app em local_notifications_gateway.dart). O
// Android não muda o som de um canal existente: os canais com som próprio
// ganharam o sufixo _v2 (os antigos são apagados pelo app).
const CHANNELS = {
  new_order: "arb_new_orders_v2",
  new_appointment: "arb_new_appointments_v2",
  order_message: "arb_order_messages_v2",
  appointment_rescheduled: "arb_appointment_changes_v2",
  order_canceled: "arb_order_cancellations",
};

// Som próprio por tipo (mobile/android/app/src/main/res/raw e
// mobile/ios/Runner/Sounds). Mensagem do cliente ≠ pedido; o resto usa o
// som padrão.
const SOUNDS = {
  new_order: "arb_new_order",
  new_appointment: "arb_new_order",
  appointment_rescheduled: "arb_new_order",
  order_canceled: "arb_new_order",
  order_message: "arb_new_message",
};

const _ready = async () =>
  fcm.isConfigured() &&
  (await tableExists("push_tokens")) &&
  (await tableExists("push_notification_events"));

// ─── Tokens ──────────────────────────────────────────────────────────────────

const _normalizePlatform = (value) => {
  const platform = String(value || "").trim().toLowerCase();
  return PLATFORMS.has(platform) ? platform : "unknown";
};

/** Associa o token do aparelho ao usuário e à empresa ativa (upsert). */
const registerToken = async ({ userId, companyId, token, platform }) => {
  const result = await pool.query(
    `INSERT INTO push_tokens (token, user_id, company_id, platform)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (token) DO UPDATE
       SET user_id = EXCLUDED.user_id,
           company_id = EXCLUDED.company_id,
           platform = EXCLUDED.platform,
           updated_at = now()
     RETURNING id, company_id, platform`,
    [token, Number(userId), Number(companyId), _normalizePlatform(platform)],
  );
  return result.rows[0];
};

/** Remove o token (logout). Quem tem o token pode removê-lo. */
const unregisterToken = async (token) => {
  const result = await pool.query("DELETE FROM push_tokens WHERE token = $1", [token]);
  return result.rowCount > 0;
};

/** Aparelhos de usuários ainda vinculados à empresa (ou admins do sistema). */
const _tokensForCompany = async (companyId) => {
  const result = await pool.query(
    `SELECT pt.token, pt.platform
       FROM push_tokens pt
       JOIN users u ON u.id = pt.user_id
      WHERE pt.company_id = $1
        AND (
          u.is_system_admin IS TRUE
          OR EXISTS (
            SELECT 1 FROM user_companies uc
             WHERE uc.user_id = pt.user_id AND uc.company_id = pt.company_id
          )
        )`,
    [Number(companyId)],
  );
  return result.rows;
};

// ─── Envio ───────────────────────────────────────────────────────────────────

/** Reserva o evento; devolve false se outro caminho/instância já enviou. */
const _claim = async (eventKey, companyId) => {
  const result = await pool.query(
    `INSERT INTO push_notification_events (event_key, company_id)
     VALUES ($1, $2)
     ON CONFLICT (event_key) DO NOTHING
     RETURNING event_key`,
    [eventKey, Number(companyId)],
  );
  return result.rowCount > 0;
};

/** Monta a mensagem da API v1 do FCM (sem o token). */
const buildFcmMessage = ({ type, key, title, body, companyId, orderId, appointmentId, route }) => {
  const channelId = CHANNELS[type] || "arb_general";
  const sound = SOUNDS[type];
  const data = {
    type,
    id: key,
    title,
    body,
    company_id: String(companyId),
  };
  if (orderId) data.order_id = String(orderId);
  if (appointmentId) data.appointment_id = String(appointmentId);
  if (route) data.route = route;
  return {
    notification: { title, body },
    data,
    android: {
      priority: "HIGH",
      notification: {
        channel_id: channelId,
        icon: "ic_stat_arbian",
        color: "#F4511E",
        // Android < 8 usa este campo; do 8 em diante vale o som do canal.
        sound: sound || "default",
        // Mesmo `tag` = um reenvio substitui o aviso em vez de duplicar.
        tag: key,
      },
    },
    apns: {
      headers: { "apns-priority": "10" },
      payload: {
        aps: {
          sound: sound ? `${sound}.wav` : "default",
          "thread-id": channelId,
          "interruption-level": "time-sensitive",
        },
      },
    },
  };
};

const _sendToCompany = async (companyId, message) => {
  const devices = await _tokensForCompany(companyId);
  let sent = 0;
  for (const device of devices) {
    const result = await fcm.sendToToken(device.token, message);
    if (result.ok) {
      sent += 1;
    } else if (result.invalidToken) {
      await unregisterToken(device.token).catch(() => {});
    } else {
      console.warn(`[push] Falha ao enviar (empresa ${companyId}): ${result.error}`);
    }
  }
  return sent;
};

// ─── Formatação ──────────────────────────────────────────────────────────────

const _currency = (value) =>
  new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(Number(value) || 0);

const _dateTime = (value) => {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("pt-BR", {
      timeZone: TIMEZONE,
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.day}/${parts.month} às ${parts.hour}:${parts.minute}`;
};

const _truncate = (text, max) => {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

/** Título/corpo do aviso de pedido novo (exportado para testes). */
const describeOrder = (row) => {
  const label = row.tag ? String(row.tag) : `#${row.id}`;
  if (String(row.business_segment || "").trim().toLowerCase() === "servicos") {
    const when = row.starts_at ? _dateTime(row.starts_at) : null;
    const body = [row.client_name, when].filter(Boolean).join(" · ");
    return {
      type: "new_appointment",
      title: "Novo agendamento",
      body: body || `Pedido ${label}`,
      route: row.appointment_id ? `/agenda/${row.appointment_id}` : "/agenda",
    };
  }
  const kind = row.scheduled_for
    ? `Agendado ${_dateTime(row.scheduled_for)}`
    : row.delivery_type === false
      ? "Retirada"
      : "Entrega";
  return {
    type: "new_order",
    title: `Novo pedido ${label}`,
    body: [row.client_name, _currency(row.total), kind].filter(Boolean).join(" · "),
    route: `/orders/${row.id}`,
  };
};

// ─── Eventos ─────────────────────────────────────────────────────────────────

const _ORDER_SELECT = `
  SELECT o.id, o.company_id, o.status, o.tag, o.total, o.delivery_type,
         o.scheduled_for, c.name AS client_name, co.business_segment,
         a.id AS appointment_id, a.starts_at
    FROM orders o
    JOIN companies co ON co.id = o.company_id
    LEFT JOIN clients c ON c.id = o.client_id
    LEFT JOIN LATERAL (
      SELECT ap.id, ap.starts_at FROM appointments ap
       WHERE ap.order_id = o.id ORDER BY ap.starts_at ASC LIMIT 1
    ) a ON true`;

const _pushOrder = async (row) => {
  const key = `order:${row.id}`;
  if (!(await _claim(key, row.company_id))) return false;
  const text = describeOrder(row);
  await _sendToCompany(
    row.company_id,
    buildFcmMessage({
      ...text,
      key,
      companyId: row.company_id,
      orderId: row.id,
      appointmentId: row.appointment_id,
    }),
  );
  return true;
};

/** Pedido que acabou de ficar disponível para a loja. Best-effort. */
const notifyNewOrder = async (orderId) => {
  try {
    if (!(await _ready())) return false;
    const result = await pool.query(`${_ORDER_SELECT} WHERE o.id = $1`, [Number(orderId)]);
    const row = result.rows[0];
    if (!row || !NEW_ORDER_STATUSES.includes(Number(row.status))) return false;
    return await _pushOrder(row);
  } catch (err) {
    console.error(`[push] Novo pedido ${orderId}: ${err.message}`);
    return false;
  }
};

/**
 * Cliente remarcou o agendamento. Texto montado por
 * appointmentRescheduleAlertService; `key` identifica a remarcação. Best-effort.
 */
const notifyAppointmentRescheduled = async ({ key, companyId, orderId, appointmentId, title, body }) => {
  try {
    if (!key || !companyId || !(await _ready())) return false;
    if (!(await _claim(key, companyId))) return false;
    await _sendToCompany(
      companyId,
      buildFcmMessage({
        type: "appointment_rescheduled",
        key,
        title,
        body,
        companyId,
        orderId,
        appointmentId,
        route: appointmentId ? `/agenda/${appointmentId}` : "/agenda",
      }),
    );
    return true;
  } catch (err) {
    console.error(`[push] Remarcação ${key}: ${err.message}`);
    return false;
  }
};

/** Foto do chat (`[[photo]]url\nlegenda`) vira "📷 Foto" + legenda, sem o link. */
const _messagePreview = (message) => {
  const text = String(message || "");
  if (!text.startsWith("[[photo]]")) return text;
  const caption = text.slice(9).split("\n").slice(1).join(" ").trim();
  return caption ? `📷 Foto · ${caption}` : "📷 Foto";
};

/** Título/corpo/rota do aviso de mensagem do cliente (exportado p/ testes). */
const describeMessage = (row) => {
  const label = row.tag ? String(row.tag) : `#${row.order_id}`;
  const sender = _truncate(row.sender_name, 40) || "Cliente";
  const body = `${sender}: ${_truncate(_messagePreview(row.message), MESSAGE_PREVIEW_MAX)}`;
  // Agendamento: a conversa fica no detalhe do agendamento (aba Conversa).
  if (row.appointment_id) {
    return {
      title: row.service_name
        ? `Mensagem no agendamento · ${_truncate(row.service_name, 40)}`
        : `Mensagem no agendamento ${label}`,
      body,
      route: `/agenda/${row.appointment_id}?tab=messages&order=${row.order_id}`,
    };
  }
  return {
    title: `Mensagem no pedido ${label}`,
    body,
    // Abre direto na conversa (apps antigos ignoram o ?tab e abrem o pedido).
    route: `/orders/${row.order_id}?tab=messages`,
  };
};

const _pushMessage = async (row) => {
  const key = `order_message:${row.id}`;
  if (!(await _claim(key, row.company_id))) return false;
  const text = describeMessage(row);
  await _sendToCompany(
    row.company_id,
    buildFcmMessage({
      type: "order_message",
      key,
      ...text,
      companyId: row.company_id,
      orderId: row.order_id,
      appointmentId: row.appointment_id,
    }),
  );
  return true;
};

const _MESSAGE_SELECT = `
  SELECT m.id, m.order_id, m.company_id, m.sender_name, m.message, o.tag,
         a.id AS appointment_id, mi.name AS service_name
    FROM order_messages m
    JOIN orders o ON o.id = m.order_id
    LEFT JOIN LATERAL (
      SELECT ap.id, ap.menu_item_id FROM appointments ap
       WHERE ap.order_id = o.id ORDER BY ap.starts_at ASC LIMIT 1
    ) a ON true
    LEFT JOIN menu_items mi ON mi.id = a.menu_item_id`;

/** Mensagem que o cliente mandou no chat do pedido. Best-effort. */
/**
 * Cliente cancelou o pedido (ou o agendamento) pelo detalhe do pedido. Texto
 * montado por orderCustomerCancelAlertService. Best-effort.
 */
const notifyOrderCanceledByCustomer = async ({ key, companyId, orderId, appointmentId, title, body }) => {
  try {
    if (!key || !companyId || !(await _ready())) return false;
    if (!(await _claim(key, companyId))) return false;
    await _sendToCompany(
      companyId,
      buildFcmMessage({
        type: "order_canceled",
        key,
        title,
        body,
        companyId,
        orderId,
        appointmentId,
        route: appointmentId ? `/agenda/${appointmentId}` : orderId ? `/orders/${orderId}` : null,
      }),
    );
    return true;
  } catch (err) {
    console.error(`[push] Cancelamento ${key}: ${err.message}`);
    return false;
  }
};

const notifyOrderMessage = async (messageId) => {
  try {
    if (!(await _ready())) return false;
    const result = await pool.query(
      `${_MESSAGE_SELECT} WHERE m.id = $1 AND m.sender_type = 'customer'`,
      [Number(messageId)],
    );
    const row = result.rows[0];
    if (!row) return false;
    return await _pushMessage(row);
  } catch (err) {
    console.error(`[push] Mensagem ${messageId}: ${err.message}`);
    return false;
  }
};

// ─── Varredura (pedidos/mensagens gravados fora da API) ─────────────────────

// Só olha registros criados depois que a API subiu: nada de avisar pedidos
// antigos ao fazer deploy.
let _baseline = null;
let _sweeping = false;
let _timer = null;

const _loadBaseline = async () => {
  const result = await pool.query(
    `SELECT (SELECT COALESCE(MAX(id), 0) FROM orders) AS order_id,
            (SELECT COALESCE(MAX(id), 0) FROM order_messages) AS message_id`,
  );
  return {
    orderId: Number(result.rows[0].order_id),
    messageId: Number(result.rows[0].message_id),
  };
};

const sweep = async () => {
  if (_sweeping) return;
  _sweeping = true;
  try {
    if (!(await _ready())) return;
    if (!_baseline) {
      _baseline = await _loadBaseline();
      return;
    }
    const orders = await pool.query(
      `${_ORDER_SELECT}
        WHERE o.id > $1
          AND o.status = ANY($2::int[])
          AND NOT EXISTS (
            SELECT 1 FROM push_notification_events e WHERE e.event_key = 'order:' || o.id
          )
        ORDER BY o.id
        LIMIT 50`,
      [_baseline.orderId, NEW_ORDER_STATUSES],
    );
    for (const row of orders.rows) await _pushOrder(row);

    const messages = await pool.query(
      `${_MESSAGE_SELECT}
        WHERE m.id > $1
          AND m.sender_type = 'customer'
          AND NOT EXISTS (
            SELECT 1 FROM push_notification_events e WHERE e.event_key = 'order_message:' || m.id
          )
        ORDER BY m.id
        LIMIT 50`,
      [_baseline.messageId],
    );
    for (const row of messages.rows) await _pushMessage(row);
  } catch (err) {
    console.error(`[push] Varredura: ${err.message}`);
  } finally {
    _sweeping = false;
  }
};

const start = () => {
  if (_timer) return;
  if (!fcm.isConfigured()) {
    console.log("[push] Firebase não configurado (FIREBASE_SERVICE_ACCOUNT_JSON/PATH): push externo desligado.");
    return;
  }
  console.log("[push] Push externo (FCM) ligado.");
  _timer = setInterval(() => {
    sweep();
  }, SWEEP_INTERVAL_MS);
  _timer.unref?.();
  sweep();
};

module.exports = {
  registerToken,
  unregisterToken,
  notifyNewOrder,
  notifyOrderMessage,
  notifyAppointmentRescheduled,
  notifyOrderCanceledByCustomer,
  sweep,
  start,
  buildFcmMessage,
  describeOrder,
  describeMessage,
  _resetForTests: () => {
    _baseline = null;
    _sweeping = false;
  },
};
