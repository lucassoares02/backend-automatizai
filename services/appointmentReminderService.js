const cron = require("node-cron");
const pool = require("../db");
const orderWebhookService = require("./orderWebhookService");
const { columnExists, tableExists } = require("../helpers/schema");
const slots = require("../helpers/bookingSlots");

const CRON_EXPRESSION = "*/5 * * * *";
let running = false;

const _hasReminderSchema = async () =>
  (await tableExists("appointments")) &&
  (await columnExists("appointments", "reminder_2h_sent_at"));

const _reminderDueAt = (startsAt, value, unit, timezone, openingHours, createdAt) => {
  const start = new Date(startsAt).getTime();
  const amount = Math.max(1, Math.min(30, Number(value) || 4));
  const desired = start - amount * (unit === "days" ? 24 * 60 : 60) * 60000;
  const created = createdAt ? new Date(createdAt).getTime() : -Infinity;
  const tz = slots.resolveTimezone(timezone);
  const hours = Array.isArray(openingHours) ? openingHours : [];
  // Sem horário cadastrado, preserva o comportamento esperado e envia no
  // instante calculado. Com expediente cadastrado, desloca o envio para o
  // último horário aberto anterior quando o instante cair fora do expediente.
  if (hours.length === 0) return Math.max(desired, created);

  const anchor = Math.max(desired, created);
  const anchorDate = slots.localDate(anchor, tz);
  const openIntervals = (day) => {
    const weekday = slots.weekdayOf(day);
    const intervals = slots.companyDayIntervals(hours, weekday) || [];
    return intervals.map((interval) => {
      const from = slots.zonedTimeToUtc(day, interval.start, tz).getTime();
      return { from, to: slots.zonedTimeToUtc(day, interval.end, tz).getTime() };
    });
  };
  const today = openIntervals(anchorDate);
  if (today.some(({ from, to }) => anchor >= from && anchor <= to)) return anchor;
  if (created > desired) {
    for (let offset = 0; offset <= 8; offset++) {
      const day = slots.addDays(anchorDate, offset);
      const starts = openIntervals(day).map(({ from }) => from).filter((from) => from >= anchor);
      if (starts.length) return Math.min(...starts);
    }
  } else {
    for (let offset = 0; offset <= 8; offset++) {
      const day = slots.addDays(anchorDate, -offset);
      const ends = openIntervals(day).map(({ to }) => to).filter((to) => to <= desired);
      if (ends.length) return Math.max(...ends);
    }
  }
  return Math.max(desired, created);
};

const runOnce = async (now = new Date()) => {
  if (running) return 0;
  running = true;
  let sent = 0;
  try {
    if (!(await _hasReminderSchema())) return 0;
    const hasConfig = (await tableExists("order_status_notifications")) &&
      (await columnExists("order_status_notifications", "reminder_value")) &&
      (await columnExists("order_status_notifications", "reminder_unit"));
    const configJoin = hasConfig
      ? `LEFT JOIN order_status_notifications n
           ON n.company_id = a.company_id AND n.status_id = 203`
      : "";
    const enabledExpr = hasConfig ? "COALESCE(n.enabled, TRUE)" : "TRUE";
    const valueExpr = hasConfig ? "COALESCE(n.reminder_value, 4)" : "4";
    const unitExpr = hasConfig ? "COALESCE(n.reminder_unit, 'hours')" : "'hours'";
    const result = await pool.query(
      `SELECT a.id, a.order_id, a.starts_at, a.created_at, a.reminder_2h_sent_at,
              comp.timezone,
              COALESCE((SELECT json_agg(json_build_object(
                'weekday', h.weekday, 'opens_at', h.opens_at,
                'closes_at', h.closes_at, 'is_closed', h.is_closed
              )) FROM company_opening_hours h WHERE h.company_id = a.company_id), '[]'::json) AS opening_hours,
              ${enabledExpr} AS reminder_enabled,
              ${valueExpr} AS reminder_value,
              ${unitExpr} AS reminder_unit
         FROM appointments a
         JOIN orders o ON o.id = a.order_id
         JOIN companies comp ON comp.id = a.company_id
         ${configJoin}
        WHERE a.status = 'confirmed'
          AND o.status::text NOT IN ('6', '7')
          AND a.starts_at > $1
          AND a.starts_at <= $1::timestamptz + interval '31 days'
          AND a.reminder_2h_sent_at IS NULL
        ORDER BY a.starts_at
        LIMIT 300`,
      [now],
    );
    for (const row of result.rows) {
      if (!row.reminder_enabled) continue;
      const dueAt = _reminderDueAt(
        row.starts_at, row.reminder_value, row.reminder_unit,
        row.timezone, row.opening_hours, row.created_at,
      );
      if (now.getTime() < dueAt || now.getTime() >= new Date(row.starts_at).getTime()) continue;
      const claimed = await pool.query(
        `UPDATE appointments SET reminder_2h_sent_at = NOW()
          WHERE id = $1 AND reminder_2h_sent_at IS NULL RETURNING id`,
        [row.id],
      );
      if (!claimed.rowCount) continue;
      try {
        if (await orderWebhookService.sendAppointmentReminder(row.order_id, "custom")) sent++;
      } catch (err) {
        await pool.query(`UPDATE appointments SET reminder_2h_sent_at = NULL WHERE id = $1`, [row.id]);
        console.error(`[lembretes] falha ao enviar lembrete do pedido ${row.order_id}:`, err.message);
      }
    }
    if (sent > 0) console.log(`[lembretes] ${sent} lembrete(s) de agendamento enviado(s)`);
  } catch (err) {
    console.error("[lembretes] erro no ciclo:", err.message);
  } finally {
    running = false;
  }
  return sent;
};

const start = () => {
  cron.schedule(CRON_EXPRESSION, () => runOnce());
  console.log(`[lembretes] agendador iniciado com expressão "${CRON_EXPRESSION}"`);
};

module.exports = { start, runOnce, _reminderDueAt };
