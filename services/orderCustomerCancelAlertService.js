// Aviso à loja quando o CLIENTE cancela o pedido pelo detalhe do pedido
// (POST /public/orders/:id/cancel → publicService.cancelPublicOrder).
//
// Dois canais, ambos best-effort (nunca derrubam o cancelamento):
//   - central de avisos da loja (merchant_notifications, tipo
//     order_canceled_by_customer) → sino do Portal e Avisos do app;
//   - push FCM (type order_canceled) → abre o pedido (ou o agendamento).
//
// Chave do evento: order_canceled_by_customer:<pedido> — um pedido só é
// cancelado uma vez, então repetir a chamada não duplica.
const pool = require("../db");
const merchantNotifications = require("./merchantNotificationsService");
const pushNotifications = require("./pushNotificationsService");

const REASON_MAX = 160;

const _clean = (value) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text || null;
};

const _truncate = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const _currency = (value) =>
  new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(Number(value) || 0);

/**
 * Título/mensagem do aviso (exportado para testes).
 * `isServices` = pedido é um agendamento (loja de serviços).
 */
const describe = ({ orderId, tag, clientName, total, serviceName, isServices, reason, refunded, refundPending }) => {
  const client = _clean(clientName);
  const label = _clean(tag) ? String(tag).trim() : `#${orderId}`;
  const service = _clean(serviceName);
  const why = _clean(reason);

  const title = isServices ? "Agendamento cancelado pelo cliente" : `Pedido ${label} cancelado pelo cliente`;
  const what = isServices ? (service ? `o agendamento de ${service}` : "o agendamento") : `o pedido ${label}`;
  let message = `${client || "O cliente"} cancelou ${what}.`;
  if (why) message += ` Motivo: “${_truncate(why, REASON_MAX)}”.`;
  if (refunded) message += " O pagamento online foi estornado.";
  else if (refundPending) message += " O estorno do pagamento online está pendente.";

  const pushBody = [
    client,
    isServices ? service : _currency(total),
    why ? `Motivo: ${_truncate(why, 80)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return { title, message, pushBody: pushBody || message };
};

const _load = async (orderId) => {
  const result = await pool.query(
    `SELECT o.id, o.company_id, o.tag, o.total, c.name AS client_name,
            co.business_segment, a.id AS appointment_id, mi.name AS service_name
       FROM orders o
       JOIN companies co ON co.id = o.company_id
       LEFT JOIN clients c ON c.id = o.client_id
       LEFT JOIN LATERAL (
         SELECT ap.id, ap.menu_item_id FROM appointments ap
          WHERE ap.order_id = o.id ORDER BY ap.starts_at ASC LIMIT 1
       ) a ON true
       LEFT JOIN menu_items mi ON mi.id = a.menu_item_id
      WHERE o.id = $1`,
    [Number(orderId)],
  );
  return result.rows[0] || null;
};

/**
 * Chamado depois que o cliente cancelou o pedido (status 6). Nunca lança.
 */
const notifyCustomerCancel = async ({ orderId, reason, refunded = false, refundPending = false }) => {
  try {
    const row = await _load(orderId);
    if (!row) return false;
    const isServices =
      Boolean(row.appointment_id) || String(row.business_segment || "").trim().toLowerCase() === "servicos";
    const text = describe({
      orderId: row.id,
      tag: row.tag,
      clientName: row.client_name,
      total: row.total,
      serviceName: row.service_name,
      isServices,
      reason,
      refunded,
      refundPending,
    });
    const eventKey = `order_canceled_by_customer:${row.id}`;
    await Promise.all([
      merchantNotifications.notify({
        companyId: row.company_id,
        type: merchantNotifications.TYPES.ORDER_CANCELED_BY_CUSTOMER,
        title: text.title,
        message: text.message,
        orderId: row.id,
        eventKey,
      }),
      pushNotifications.notifyOrderCanceledByCustomer({
        key: eventKey,
        companyId: row.company_id,
        orderId: row.id,
        appointmentId: row.appointment_id,
        title: text.title,
        body: text.pushBody,
      }),
    ]);
    return true;
  } catch (err) {
    console.error(`[cancelamento] aviso à loja falhou. pedido=${orderId} erro=${err.message}`);
    return false;
  }
};

module.exports = { describe, notifyCustomerCancel };
