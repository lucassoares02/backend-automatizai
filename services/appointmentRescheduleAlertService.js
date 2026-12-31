// Aviso à loja quando o CLIENTE remarca o agendamento pelo detalhe do pedido
// (POST /public/orders/:id/reschedule).
//
// Dois canais, ambos best-effort (nunca derrubam a remarcação):
//   - central de avisos da loja (merchant_notifications, tipo
//     appointment_rescheduled) → sino do Portal e Avisos do app;
//   - push FCM (type appointment_rescheduled) → abre o detalhe na Agenda.
//
// Chave do evento: appointment_rescheduled:<agendamento>:<rescheduled_count>,
// então cada remarcação gera um aviso e repetir a chamada não duplica.
const pool = require("../db");
const slots = require("../helpers/bookingSlots");
const merchantNotifications = require("./merchantNotificationsService");
const pushNotifications = require("./pushNotificationsService");

const WEEKDAYS = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];

/** "sex, 10/10 às 14:30" no fuso da loja. */
const formatWhen = (value, timezone) => {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const tz = slots.resolveTimezone(timezone);
  const p = slots.zonedParts(date, tz);
  const pad = (n) => String(n).padStart(2, "0");
  const key = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
  return `${WEEKDAYS[slots.weekdayOf(key)]}, ${pad(p.day)}/${pad(p.month)} às ${pad(p.hour)}:${pad(p.minute)}`;
};

const _clean = (value) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text || null;
};

/**
 * Título/mensagem do aviso (exportado para testes).
 * `previousProfessionalName` só entra quando o profissional mudou.
 */
const describe = ({
  clientName,
  serviceName,
  professionalName,
  previousProfessionalName,
  previousStartsAt,
  startsAt,
  timezone,
}) => {
  const client = _clean(clientName) || "O cliente";
  const service = _clean(serviceName);
  const from = previousStartsAt ? formatWhen(previousStartsAt, timezone) : null;
  const to = formatWhen(startsAt, timezone);
  const professional = _clean(professionalName);
  const previousProfessional = _clean(previousProfessionalName);
  const professionalChanged = Boolean(previousProfessional && professional && previousProfessional !== professional);

  const what = service ? `o agendamento de ${service}` : "o agendamento";
  const timeChanged = from && to && from !== to;
  let message;
  if (timeChanged) {
    message = `${client} remarcou ${what} de ${from} para ${to}`;
  } else if (to) {
    message = `${client} alterou ${what} de ${to}`;
  } else {
    message = `${client} remarcou ${what}`;
  }
  if (professionalChanged) {
    message += ` (profissional: ${previousProfessional} → ${professional})`;
  } else if (professional) {
    message += ` com ${professional}`;
  }
  message += ".";

  const pushBody = [_clean(clientName), service, to ? `agora ${to}` : null].filter(Boolean).join(" · ");
  return {
    title: "Agendamento remarcado pelo cliente",
    message,
    pushBody: pushBody || message,
  };
};

const _load = async (appointmentId, previousProfessionalId) => {
  const result = await pool.query(
    `SELECT a.id, a.order_id, a.company_id, a.starts_at, a.rescheduled_count,
            mi.name AS service_name, p.name AS professional_name,
            pp.name AS previous_professional_name,
            c.name AS client_name,
            COALESCE(to_jsonb(comp)->>'timezone', $3) AS timezone
       FROM appointments a
       JOIN companies comp ON comp.id = a.company_id
       JOIN orders o ON o.id = a.order_id
       LEFT JOIN clients c ON c.id = o.client_id
       LEFT JOIN menu_items mi ON mi.id = a.menu_item_id
       LEFT JOIN professionals p ON p.id = a.professional_id
       LEFT JOIN professionals pp ON pp.id = $2
      WHERE a.id = $1`,
    [Number(appointmentId), previousProfessionalId ? Number(previousProfessionalId) : null, slots.DEFAULT_TIMEZONE],
  );
  return result.rows[0] || null;
};

/**
 * Chamado depois do COMMIT da remarcação pelo cliente. Nunca lança.
 * `previous` = linha do agendamento ANTES da remarcação (starts_at, professional_id).
 */
const notifyCustomerReschedule = async ({ appointmentId, previous = {} }) => {
  try {
    const row = await _load(appointmentId, previous.professional_id);
    if (!row) return false;
    const text = describe({
      clientName: row.client_name,
      serviceName: row.service_name,
      professionalName: row.professional_name,
      previousProfessionalName: row.previous_professional_name,
      previousStartsAt: previous.starts_at,
      startsAt: row.starts_at,
      timezone: row.timezone,
    });
    const eventKey = `appointment_rescheduled:${row.id}:${Number(row.rescheduled_count) || 0}`;
    await Promise.all([
      merchantNotifications.notify({
        companyId: row.company_id,
        type: merchantNotifications.TYPES.APPOINTMENT_RESCHEDULED,
        title: text.title,
        message: text.message,
        orderId: row.order_id,
        eventKey,
      }),
      pushNotifications.notifyAppointmentRescheduled({
        key: eventKey,
        companyId: row.company_id,
        orderId: row.order_id,
        appointmentId: row.id,
        title: text.title,
        body: text.pushBody,
      }),
    ]);
    return true;
  } catch (err) {
    console.error(`[reagendamento] aviso à loja falhou. agendamento=${appointmentId} erro=${err.message}`);
    return false;
  }
};

module.exports = { describe, formatWhen, notifyCustomerReschedule };
