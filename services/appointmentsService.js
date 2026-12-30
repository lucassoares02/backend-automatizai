// Agenda do painel (Fase 3 do agendamento): visão por dia/semana, encaixe
// manual, remarcação pela loja (com revalidação do horário), "não compareceu",
// detalhes do agendamento no pedido e os atalhos usados pela IA de atendimento
// (n8n, via x-api-key).
//
// A loja não segue a antecedência mínima nem o limite de dias da agenda
// pública. Com `force` ela também pode encaixar fora da jornada do
// profissional — mas nunca sobre outro agendamento ativo.

const pool = require("../db");
const bookingService = require("./bookingService");
const subscriptionBookingService = require("./subscriptionBookingService");
const identityService = require("./identityService");
const orderWebhookService = require("./orderWebhookService");
const { columnExists, tableExists } = require("../helpers/schema");
const { subscriptionFilter } = require("../helpers/subscriptionFilter");
const { generateUniqueOrderTag } = require("../helpers/orderTag");
const { normalizePhone } = require("../helpers/phone");
const slots = require("../helpers/bookingSlots");
const ordersService = require("./ordersService");

const {
  error: _error,
  ensureSchema: _ensureSchema,
  loadProfessionals: _loadProfessionals,
  loadAgenda: _loadAgenda,
  loadOpeningHours: _loadOpeningHours,
  computeSlots: _computeSlots,
  rangeFor: _rangeFor,
  resolveSlot: _resolveSlot,
  releaseHolds: _releaseHolds,
  cancelReleasedOrders: _cancelReleasedOrders,
  parseStartsAt: _parseStartsAt,
  durationFor: _durationFor,
  priceFor: _priceFor,
  revalidateSubscription: _revalidateSubscription,
  ACTIVE_STATUSES,
  MAX_DAYS_PER_REQUEST,
} = bookingService._internal;

const MAX_AGENDA_DAYS = 31;
const NO_SHOW_REASON = "Cliente não compareceu";
const MAX_PHOTOS = 20;
const ALLOWED_PHOTO_MIME = ["image/jpeg", "image/jpg", "image/png", "image/webp"];

const _company = async (companyId, db = pool) => {
  const company = await bookingService.loadCompanySettings(companyId, db);
  if (!company) throw _error(404, "Empresa não encontrada.");
  return company;
};

const _positiveInt = (value) => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const _appointmentActionError = (status, message, code) =>
  Object.assign(new Error(message), { status, ...(code ? { code } : {}) });

/** Regra compartilhada entre a loja autenticada e o link do profissional. */
const reopenAppointmentRecord = async (appointment, actor = "loja") => {
  if (!appointment) return null;
  if (appointment.status === "in_progress") {
    return { id: appointment.id, status: "in_progress", already: true };
  }
  if (appointment.status !== "done") {
    throw _appointmentActionError(409, "Somente atendimentos concluídos podem ser reabertos.", "invalid_status");
  }
  try {
    await pool.query(
      `UPDATE appointments SET status = 'in_progress', updated_at = NOW()
       WHERE id = $1 AND status = 'done'`,
      [appointment.id],
    );
  } catch (error) {
    if (error?.code === "23P01") {
      throw _appointmentActionError(409, "O horário deste atendimento já foi ocupado por outro agendamento.", "slot_taken");
    }
    throw error;
  }
  await ordersService.updateStatus(
    appointment.order_id,
    3,
    actor === "profissional" ? "Atendimento reaberto pelo profissional" : "Atendimento reaberto pela loja",
  );
  return { id: appointment.id, status: "in_progress", already: false };
};

const reopenAppointment = async (appointmentId) => {
  const row = (await pool.query(
    `SELECT id, order_id, status FROM appointments WHERE id = $1 LIMIT 1`,
    [appointmentId],
  )).rows[0];
  if (!row) return null;
  return reopenAppointmentRecord(row, "loja");
};

const _photosEnabled = () => tableExists("appointment_photos");

const addAppointmentPhoto = async (appointment, companyId, file, upload, professionalId = null, uploadedByUserId = null) => {
  if (!(await _photosEnabled())) {
    throw _appointmentActionError(503, "Fotos ainda não habilitadas: a migração do banco está pendente.", "photos_unavailable");
  }
  if (!appointment || !["pending", "confirmed", "in_progress", "done"].includes(appointment.status)) {
    throw _appointmentActionError(409, "Não é possível adicionar fotos a este atendimento.", "invalid_status");
  }
  const mime = String(file?.mimetype || "").toLowerCase();
  if (!ALLOWED_PHOTO_MIME.includes(mime)) {
    throw _appointmentActionError(400, "Formato não suportado. Use JPG, PNG ou WEBP.", "invalid_file");
  }
  const count = await pool.query("SELECT COUNT(*)::int AS n FROM appointment_photos WHERE appointment_id = $1", [appointment.id]);
  if (Number(count.rows[0]?.n || 0) >= MAX_PHOTOS) {
    throw _appointmentActionError(409, `Limite de ${MAX_PHOTOS} fotos por atendimento.`, "photo_limit");
  }
  const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
  const filename = `appointments/${companyId}/${appointment.id}/${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`;
  const { url } = await upload(file.buffer, filename, mime, file.originalname);
  // Auditoria de quem enviou pela loja (coluna opcional — DB_CHANGES_NEEDED.md).
  const userId = _positiveInt(uploadedByUserId);
  const withUploader = userId != null && (await columnExists("appointment_photos", "uploaded_by_user_id"));
  const inserted = withUploader
    ? await pool.query(
        `INSERT INTO appointment_photos (appointment_id, company_id, professional_id, url, uploaded_by_user_id)
         VALUES ($1, $2, $3, $4, $5) RETURNING id, url, created_at`,
        [appointment.id, companyId, professionalId, url, userId],
      )
    : await pool.query(
        `INSERT INTO appointment_photos (appointment_id, company_id, professional_id, url)
         VALUES ($1, $2, $3, $4) RETURNING id, url, created_at`,
        [appointment.id, companyId, professionalId, url],
      );
  return inserted.rows[0];
};

const addPhotoForStore = async (appointmentId, companyId, file, upload, uploadedByUserId = null) => {
  const appointment = (await pool.query(
    "SELECT id, status FROM appointments WHERE id = $1 AND company_id = $2 LIMIT 1",
    [appointmentId, companyId],
  )).rows[0];
  if (!appointment) return null;
  return addAppointmentPhoto(appointment, companyId, file, upload, null, uploadedByUserId);
};

const addPhotoForProfessional = (appointment, companyId, professionalId, file, upload) =>
  addAppointmentPhoto(appointment, companyId, file, upload, professionalId);

const removePhotoForStore = async (appointmentId, companyId, photoId) => {
  if (!(await _photosEnabled())) {
    throw _appointmentActionError(503, "Fotos ainda não habilitadas: a migração do banco está pendente.", "photos_unavailable");
  }
  const id = _positiveInt(photoId);
  if (!id) throw _appointmentActionError(400, "Foto inválida.", "invalid_photo");
  const result = await pool.query(
    `DELETE FROM appointment_photos p USING appointments a
     WHERE p.id = $1 AND p.appointment_id = $2 AND p.company_id = $3
       AND a.id = p.appointment_id AND a.company_id = $3
     RETURNING p.id`,
    [id, appointmentId, companyId],
  );
  return result.rows[0] ? { id, removed: true } : null;
};

const removePhotoForProfessional = (appointmentId, companyId, photoId) =>
  removePhotoForStore(appointmentId, companyId, photoId);

// Serviço para uso da LOJA: aceita serviço pausado (o agendamento já existe).
const _loadServiceAny = async (db, companyId, serviceId) => {
  const result = await db.query(
    `SELECT id, name, price, duration_minutes, buffer_minutes, price_type, image_url
     FROM menu_items
     WHERE id = $1 AND company_id = $2 AND item_type = 'service' AND deleted_at IS NULL`,
    [serviceId, companyId],
  );
  return result.rows[0] || null;
};

// Profissional para encaixe forçado: precisa ser da empresa, mas não
// necessariamente executar o serviço (o dono decide).
const _loadProfessionalForce = async (db, companyId, serviceId, professionalId) => {
  const result = await db.query(
    `SELECT p.id, p.name, p.photo_url, ps.price_override, ps.duration_override
     FROM professionals p
     LEFT JOIN professional_services ps ON ps.professional_id = p.id AND ps.menu_item_id = $2
     WHERE p.id = $3 AND p.company_id = $1
     FOR UPDATE OF p`,
    [companyId, serviceId, professionalId],
  );
  return result.rows[0] || null;
};

// Encaixe fora da jornada: só confere colisão com agendamentos ativos.
const _forcedSlot = async (db, { service, professional, startsAt, excludeAppointmentId = null }) => {
  const duration = _durationFor(service, professional);
  if (!duration) throw _error(400, "Defina a duração do serviço antes de agendar.");
  const endsAt = new Date(startsAt.getTime() + duration * 60000);
  const blockedUntil = new Date(endsAt.getTime() + (Number(service.buffer_minutes) || 0) * 60000);
  const clash = await db.query(
    `SELECT 1 FROM appointments
     WHERE professional_id = $1 AND status = ANY($2::text[])
       AND starts_at < $4 AND blocked_until > $3
       AND ($5::int IS NULL OR id <> $5)
     LIMIT 1`,
    [professional.id, ACTIVE_STATUSES, startsAt, blockedUntil, excludeAppointmentId],
  );
  if (clash.rows[0]) {
    throw _error(409, "Esse horário colide com outro agendamento do profissional.", "BOOKING_SLOT_TAKEN");
  }
  return { professional, slot: { time: null, startsAt, endsAt, blockedUntil } };
};

const _UNAVAILABLE_MESSAGES = {
  busy: "Esse profissional já tem outro agendamento nesse horário.",
  time_off: "Esse profissional está de folga/bloqueado nesse horário.",
  outside_hours: "Esse horário está fora da jornada do profissional.",
  invalid: "Defina a duração do serviço antes de agendar.",
};

// Disponibilidade dos profissionais no instante EXATO (sem a grade de slots):
// jornada ∩ abertura da loja, folgas e colisões, ignorando o próprio
// agendamento. Retorna Map<professionalId, resultado do checkStartAt>.
const _availabilityAt = async (db, { company, service, professionals, startsAt, excludeAppointmentId = null }) => {
  const out = new Map();
  if (!professionals.length) return out;
  const date = slots.localDate(startsAt, company.timezone);
  const { from, to } = _rangeFor(company, date, date);
  const [agenda, openingHours] = await Promise.all([
    _loadAgenda(db, professionals.map((p) => Number(p.id)), from, to, { excludeAppointmentId }),
    _loadOpeningHours(db, company.id),
  ]);
  for (const professional of professionals) {
    const id = Number(professional.id);
    out.set(
      id,
      slots.checkStartAt({
        startsAt,
        timezone: company.timezone,
        openingHours,
        workingHours: agenda.hours.get(id) || [],
        durationMinutes: _durationFor(service, professional),
        bufferMinutes: Number(service.buffer_minutes) || 0,
        busy: agenda.busy.get(id) || [],
        timeOff: agenda.timeOff.get(id) || [],
      }),
    );
  }
  return out;
};

// Valida o horário exato para UM profissional (já travado na transação).
const _exactSlot = async (db, { company, service, professional, startsAt, excludeAppointmentId }) => {
  const check = (
    await _availabilityAt(db, { company, service, professionals: [professional], startsAt, excludeAppointmentId })
  ).get(Number(professional.id));
  if (!check.ok) {
    if (check.reason === "invalid") throw _error(400, _UNAVAILABLE_MESSAGES.invalid);
    throw _error(409, _UNAVAILABLE_MESSAGES[check.reason], "BOOKING_SLOT_TAKEN");
  }
  return { professional, slot: { time: null, startsAt, endsAt: check.endsAt, blockedUntil: check.blockedUntil } };
};

const _reminderResetSql = async () => {
  const [r24, r2] = await Promise.all([
    columnExists("appointments", "reminder_24h_sent_at"),
    columnExists("appointments", "reminder_2h_sent_at"),
  ]);
  return [r24 ? ", reminder_24h_sent_at = NULL" : "", r2 ? ", reminder_2h_sent_at = NULL" : ""].join("");
};

// ─── Agenda (dia/semana) ─────────────────────────────────────────────────────

const _dateRange = (company, from, to) => {
  const today = slots.localDate(new Date(), company.timezone);
  const first = slots.parseDate(from) ? String(from) : today;
  let last = slots.parseDate(to) ? String(to) : first;
  if (last < first) last = first;
  if (slots.addDays(first, MAX_AGENDA_DAYS - 1) < last) last = slots.addDays(first, MAX_AGENDA_DAYS - 1);
  return { first, last };
};

const _agendaAppointmentSelect = async () => {
  const [hasCoupon, hasSubscription] = await Promise.all([
    columnExists("orders", "coupon_discount"),
    columnExists("orders", "subscription_id"),
  ]);
  return `
    SELECT a.id, a.order_id, a.status, a.starts_at, a.ends_at, a.blocked_until, a.hold_expires_at,
           a.professional_id, a.menu_item_id, a.rescheduled_count, a.cancel_reason,
           mi.name AS service_name, mi.image_url AS service_image_url,
           o.tag AS order_tag, o.uuid AS order_uuid, o.status AS order_status, o.total, o.service_fee,
           o.payment_provider, o.payment_status, o.online_payment_method, o.notes,
           ${hasCoupon ? "o.coupon_discount" : "0 AS coupon_discount"},
           ${hasSubscription ? "o.subscription_id" : "NULL::bigint AS subscription_id"},
           pm.label AS payment_method_label,
           c.id AS client_id, c.name AS client_name, c.phone AS client_phone,
           (SELECT COUNT(*)::int FROM order_messages m
             WHERE m.order_id = o.id AND m.sender_type = 'customer' AND m.is_read = false) AS unread_messages_count
    FROM appointments a
    JOIN orders o ON o.id = a.order_id
    JOIN clients c ON c.id = o.client_id
    LEFT JOIN menu_items mi ON mi.id = a.menu_item_id
    LEFT JOIN payment_methods pm ON pm.id = o.payment_method_id`;
};

// Pedidos só com produtos (sem agendamento): o negócio de serviços não tem a
// tela de Pedidos, então eles entram na agenda pelo horário agendado ou, sem
// agendamento, pelo horário em que foram feitos. `orders.created_at` é
// timestamp sem fuso guardando o relógio em UTC (ver ordersService).
const _productOrdersInRange = async (companyId, rangeStart, rangeEnd, includeCancelled, db = pool) => {
  const hasItemSubscription = await columnExists("order_items", "subscription_id");
  const refTime = "COALESCE(o.scheduled_for, o.created_at AT TIME ZONE 'UTC')";
  const res = await db.query(
    `SELECT o.id, o.tag, o.uuid, o.status, o.delivery_type, o.scheduled_for,
            (o.created_at AT TIME ZONE 'UTC') AS created_at,
            o.total, o.notes, o.delivery_address, o.payment_provider, o.payment_status,
            o.online_payment_method, pm.label AS payment_method_label,
            c.id AS client_id, c.name AS client_name, c.phone AS client_phone,
            COALESCE((
              SELECT json_agg(json_build_object(
                       'item_name', oi.item_name, 'menu_item_id', oi.menu_item_id,
                       'quantity', oi.quantity, 'item_price', oi.item_price,
                       'subtotal', oi.subtotal, 'notes', oi.notes, 'image_url', mi.image_url,
                       'options', COALESCE((
                         SELECT json_agg(json_build_object('option_name', oo.option_name, 'quantity', oo.quantity) ORDER BY oo.id)
                         FROM order_item_options oo WHERE oo.order_item_id = oi.id), '[]'::json)
                     ) ORDER BY oi.id)
              FROM order_items oi
              LEFT JOIN menu_items mi ON mi.id = oi.menu_item_id
              WHERE oi.order_id = o.id), '[]'::json) AS items
     FROM orders o
     LEFT JOIN clients c ON c.id = o.client_id
     LEFT JOIN payment_methods pm ON pm.id = o.payment_method_id
     WHERE o.company_id = $1
       AND ${refTime} >= $2 AND ${refTime} < $3
       AND NOT EXISTS (SELECT 1 FROM appointments a WHERE a.order_id = o.id)
       AND EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id)
       ${hasItemSubscription ? "AND NOT EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.subscription_id IS NOT NULL)" : ""}
       ${includeCancelled ? "" : "AND o.status NOT IN (6, 7)"}
     ORDER BY ${refTime}, o.id`,
    [companyId, rangeStart, rangeEnd],
  );
  return res.rows.map(_productOrderRow);
};

const _productOrderRow = (r) => ({
  id: r.id,
  tag: r.tag,
  uuid: r.uuid,
  status: Number(r.status),
  // delivery_type é BOOLEAN no banco: TRUE = entrega, FALSE = retirada.
  delivery_type: r.delivery_type === true ? "delivery" : "pickup",
  scheduled_for: r.scheduled_for,
  created_at: r.created_at,
  total: r.total != null ? Number(r.total) : null,
  notes: r.notes,
  delivery_address: r.delivery_address,
  payment_provider: r.payment_provider,
  payment_status: r.payment_status,
  online_payment_method: r.online_payment_method,
  payment_method_label: r.payment_method_label,
  client_id: r.client_id,
  client_name: r.client_name,
  client_phone: r.client_phone,
  items: Array.isArray(r.items) ? r.items : [],
});

/**
 * GET /appointments/company/:companyId?from&to — agenda do período (datas
 * locais inclusivas, até 31 dias): profissionais com jornada/folgas, os
 * agendamentos e os pedidos só com produtos (`product_orders`). Cancelados
 * só com `include_cancelled=true`.
 */
const listAgenda = async (companyId, { from, to, includeCancelled = false } = {}) => {
  await _ensureSchema();
  const company = await _company(companyId);
  const { first, last } = _dateRange(company, from, to);
  const rangeStart = slots.zonedTimeToUtc(first, 0, company.timezone);
  const rangeEnd = slots.zonedTimeToUtc(slots.addDays(last, 1), 0, company.timezone);

  const statusFilter = includeCancelled ? "" : "AND a.status <> 'cancelled'";
  const appointmentsRes = await pool.query(
    `${await _agendaAppointmentSelect()}
     WHERE a.company_id = $1 AND a.starts_at < $3 AND a.blocked_until > $2 ${statusFilter}
     ORDER BY a.starts_at, a.id`,
    [company.id, rangeStart, rangeEnd],
  );
  const busyIds = [...new Set(appointmentsRes.rows.map((r) => Number(r.professional_id)))];

  const profRes = await pool.query(
    `SELECT p.id, p.name, p.photo_url, p.active,
            COALESCE((SELECT array_agg(ps.menu_item_id ORDER BY ps.menu_item_id)
                      FROM professional_services ps WHERE ps.professional_id = p.id), '{}') AS service_ids
     FROM professionals p
     WHERE p.company_id = $1 AND (p.active = TRUE OR p.id = ANY($2::int[]))
     ORDER BY p.active DESC, p.name, p.id`,
    [company.id, busyIds],
  );
  const ids = profRes.rows.map((p) => Number(p.id));
  const [hoursRes, offRes, openingHours] = await Promise.all([
    pool.query(
      `SELECT id, professional_id, weekday, start_time::text AS start_time, end_time::text AS end_time
       FROM professional_working_hours WHERE professional_id = ANY($1::int[])
       ORDER BY weekday, start_time`,
      [ids],
    ),
    pool.query(
      `SELECT id, professional_id, starts_at, ends_at, reason
       FROM professional_time_off
       WHERE professional_id = ANY($1::int[]) AND starts_at < $3 AND ends_at > $2
       ORDER BY starts_at`,
      [ids, rangeStart, rangeEnd],
    ),
    _loadOpeningHours(pool, company.id),
  ]);

  const byProf = (rows) => {
    const map = new Map();
    for (const row of rows) {
      const k = Number(row.professional_id);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(row);
    }
    return map;
  };
  const hours = byProf(hoursRes.rows);
  const off = byProf(offRes.rows);
  const productOrders = await _productOrdersInRange(company.id, rangeStart, rangeEnd, includeCancelled);

  return {
    timezone: company.timezone,
    from: first,
    to: last,
    step_minutes: company.step,
    opening_hours: openingHours,
    professionals: profRes.rows.map((p) => ({
      id: Number(p.id),
      name: p.name,
      photo_url: p.photo_url,
      active: p.active === true,
      service_ids: (p.service_ids || []).map(Number),
      working_hours: (hours.get(Number(p.id)) || []).map((h) => ({
        weekday: Number(h.weekday),
        start_time: h.start_time,
        end_time: h.end_time,
      })),
      time_off: (off.get(Number(p.id)) || []).map((t) => ({
        id: t.id,
        starts_at: t.starts_at,
        ends_at: t.ends_at,
        reason: t.reason,
      })),
    })),
    appointments: appointmentsRes.rows.map(_agendaRow),
    // Pedidos sem nenhum serviço (só produtos) do período.
    product_orders: productOrders,
  };
};

const _agendaRow = (r) => ({
  id: r.id,
  order_id: r.order_id,
  order_tag: r.order_tag,
  order_uuid: r.order_uuid,
  order_status: Number(r.order_status),
  status: r.status,
  starts_at: r.starts_at,
  ends_at: r.ends_at,
  blocked_until: r.blocked_until,
  hold_expires_at: r.hold_expires_at,
  professional_id: Number(r.professional_id),
  menu_item_id: r.menu_item_id != null ? Number(r.menu_item_id) : null,
  service_name: r.service_name,
  service_image_url: r.service_image_url,
  rescheduled_count: r.rescheduled_count,
  cancel_reason: r.cancel_reason,
  client_id: r.client_id,
  client_name: r.client_name,
  client_phone: r.client_phone,
  total: r.total != null ? Number(r.total) : null,
  service_fee: r.service_fee != null ? Number(r.service_fee) : 0,
  coupon_discount: r.coupon_discount != null ? Number(r.coupon_discount) : 0,
  payment_provider: r.payment_provider,
  payment_status: r.payment_status,
  online_payment_method: r.online_payment_method,
  payment_method_label: r.payment_method_label,
  notes: r.notes,
  // Mensagens do cliente no chat do pedido ainda não lidas pela loja.
  unread_messages_count: Number(r.unread_messages_count) || 0,
  // Agendamento pela assinatura (pedido de valor 0; selo "Assinatura").
  subscription_id: r.subscription_id != null ? Number(r.subscription_id) : null,
});

// ─── Horários livres para a loja ─────────────────────────────────────────────

/**
 * GET /appointments/company/:companyId/availability — como a disponibilidade
 * pública, mas sem antecedência mínima/limite de dias e ignorando o próprio
 * agendamento ao remarcar (`exclude_appointment_id`).
 */
const adminAvailability = async (companyId, { serviceId, professionalId, date, days, excludeAppointmentId }) => {
  await _ensureSchema();
  const company = await _company(companyId);
  const service = await _loadServiceAny(pool, company.id, serviceId);
  if (!service) throw _error(404, "Serviço não encontrado.");
  const onlyId = professionalId && professionalId !== "any" ? _positiveInt(professionalId) : null;
  if (professionalId && professionalId !== "any" && !onlyId) throw _error(400, "Profissional inválido.");
  const professionals = await _loadProfessionals(pool, company.id, service.id, { onlyId });

  const today = slots.localDate(new Date(), company.timezone);
  const first = slots.parseDate(date) ? String(date) : today;
  const count = Math.min(MAX_DAYS_PER_REQUEST, Math.max(1, Number(days) || 1));
  const dates = Array.from({ length: count }, (_, i) => slots.addDays(first, i));

  const response = {
    timezone: company.timezone,
    today,
    service: {
      id: Number(service.id),
      name: service.name,
      duration_minutes: Number(service.duration_minutes) || null,
      buffer_minutes: Number(service.buffer_minutes) || 0,
      price: Number(service.price ?? 0),
    },
    professionals: professionals.map((p) => ({
      id: Number(p.id),
      name: p.name,
      photo_url: p.photo_url,
      price: _priceFor(service, p),
      duration_minutes: _durationFor(service, p),
    })),
    days: dates.map((d) => ({ date: d, weekday: slots.weekdayOf(d), slots: [] })),
  };
  if (!professionals.length) return response;

  const { from, to } = _rangeFor(company, dates[0], dates[dates.length - 1]);
  const [agenda, openingHours] = await Promise.all([
    _loadAgenda(pool, professionals.map((p) => Number(p.id)), from, to, {
      excludeAppointmentId: _positiveInt(excludeAppointmentId),
    }),
    _loadOpeningHours(pool, company.id),
  ]);
  const byDate = _computeSlots({ company, service, professionals, agenda, openingHours, dates, earliest: null });
  response.days = dates.map((d) => ({
    date: d,
    weekday: slots.weekdayOf(d),
    slots: [...byDate.get(d).values()]
      .sort((a, b) => a.startsAt - b.startsAt)
      .map((s) => ({
        time: s.time,
        starts_at: s.startsAt.toISOString(),
        ends_at: s.endsAt.toISOString(),
        professional_ids: s.professionals.map((x) => Number(x.professional.id)),
      })),
  }));
  return response;
};

// ─── Remarcação / troca de profissional pela loja ────────────────────────────

/**
 * PATCH /appointments/:id/reschedule — `starts_at` e/ou `professional_id`.
 * Revalida o horário no servidor (jornada, folgas, colisões). `force` aceita
 * horário fora da jornada desde que não colida com outro agendamento.
 */
const rescheduleByStore = async (appointmentId, { startsAt: rawStartsAt, professionalId, force = false, notify = true }) => {
  await _ensureSchema();
  const id = _positiveInt(appointmentId);
  if (!id) throw _error(400, "Agendamento inválido.");

  const client = await pool.connect();
  let releasedOrders = [];
  let current;
  let chosen;
  let moved = false;
  try {
    await client.query("BEGIN");
    current = (await client.query("SELECT * FROM appointments WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!current) throw _error(404, "Agendamento não encontrado.");
    if (!ACTIVE_STATUSES.includes(current.status)) {
      throw _error(409, "Só é possível remarcar agendamentos ativos.");
    }
    const startsAt = rawStartsAt ? _parseStartsAt(rawStartsAt) : new Date(current.starts_at);
    const wanted = professionalId != null && professionalId !== "" ? _positiveInt(professionalId) : Number(current.professional_id);
    if (!wanted) throw _error(400, "Profissional inválido.");

    const company = await _company(current.company_id, client);
    const service = current.menu_item_id ? await _loadServiceAny(client, company.id, current.menu_item_id) : null;
    if (!service) throw _error(409, "O serviço deste agendamento não existe mais.");

    if (force) {
      const professional = await _loadProfessionalForce(client, company.id, service.id, wanted);
      if (!professional) throw _error(404, "Profissional não encontrado.");
      releasedOrders = await _releaseHolds(client, [wanted]);
      chosen = await _forcedSlot(client, { service, professional, startsAt, excludeAppointmentId: id });
    } else {
      const professionals = await _loadProfessionals(client, company.id, service.id, { lock: true, onlyId: wanted });
      if (!professionals.length) throw _error(409, "Esse profissional não executa este serviço.");
      releasedOrders = await _releaseHolds(client, [wanted]);
      // Horário exato (a loja pode manter um encaixe fora da grade de slots):
      // jornada, folgas e nenhum outro agendamento ativo do profissional.
      chosen = await _exactSlot(client, {
        company,
        service,
        professional: professionals[0],
        startsAt,
        excludeAppointmentId: id,
      });
    }

    moved = new Date(current.starts_at).getTime() !== chosen.slot.startsAt.getTime();
    // Pela assinatura: a nova data cai num ciclo que precisa ter uso livre.
    if (moved) await _revalidateSubscription(client, { orderId: current.order_id, current, startsAt: chosen.slot.startsAt });
    await client.query(
      `UPDATE appointments
       SET professional_id = $2, starts_at = $3, ends_at = $4, blocked_until = $5,
           rescheduled_count = rescheduled_count + $6, updated_at = NOW()${moved ? await _reminderResetSql() : ""}
       WHERE id = $1`,
      [id, chosen.professional.id, chosen.slot.startsAt, chosen.slot.endsAt, chosen.slot.blockedUntil, moved ? 1 : 0],
    );
    await client.query("UPDATE orders SET scheduled_for = $2, updated_at = NOW() WHERE id = $1", [
      current.order_id,
      chosen.slot.startsAt,
    ]);
    if (current.order_item_id) {
      await client.query("UPDATE order_items SET notes = $2 WHERE id = $1", [
        current.order_item_id,
        `Profissional: ${chosen.professional.name}`,
      ]);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.code === "23P01") {
      throw _error(409, "Esse horário colide com outro agendamento do profissional.", "BOOKING_SLOT_TAKEN");
    }
    throw err;
  } finally {
    client.release();
  }
  _cancelReleasedOrders(releasedOrders);
  // Só a troca de profissional (mesmo horário) não é remarcação para o cliente.
  if (notify && moved) orderWebhookService.notifyAppointmentEvent(current.order_id, "rescheduled");
  return getOrderAppointment(current.order_id);
};

/**
 * GET /appointments/:id/professionals?starts_at — profissionais (ativos, que
 * executam o serviço) LIVRES no horário do agendamento (ou em `starts_at`),
 * sem o atual. Quem está ocupado, de folga ou fora da jornada não entra na
 * lista; `unavailable` traz só a contagem por motivo.
 */
const professionalOptions = async (appointmentId, { startsAt: rawStartsAt = null } = {}) => {
  await _ensureSchema();
  const id = _positiveInt(appointmentId);
  if (!id) throw _error(400, "Agendamento inválido.");
  const current = (await pool.query("SELECT * FROM appointments WHERE id = $1", [id])).rows[0];
  if (!current) throw _error(404, "Agendamento não encontrado.");
  const company = await _company(current.company_id);
  const service = current.menu_item_id ? await _loadServiceAny(pool, company.id, current.menu_item_id) : null;
  if (!service) throw _error(409, "O serviço deste agendamento não existe mais.");
  const startsAt = rawStartsAt ? _parseStartsAt(rawStartsAt) : new Date(current.starts_at);

  const candidates = (await _loadProfessionals(pool, company.id, service.id)).filter(
    (p) => Number(p.id) !== Number(current.professional_id),
  );
  const checks = await _availabilityAt(pool, {
    company,
    service,
    professionals: candidates,
    startsAt,
    excludeAppointmentId: id,
  });
  const unavailable = { busy: 0, time_off: 0, outside_hours: 0 };
  const available = [];
  for (const p of candidates) {
    const check = checks.get(Number(p.id));
    if (check?.ok) {
      available.push({
        id: Number(p.id),
        name: p.name,
        photo_url: p.photo_url,
        price: _priceFor(service, p),
        duration_minutes: _durationFor(service, p),
        ends_at: check.endsAt.toISOString(),
      });
    } else if (check && unavailable[check.reason] != null) {
      unavailable[check.reason] += 1;
    }
  }
  available.sort((a, b) => String(a.name).localeCompare(String(b.name), "pt-BR"));
  return {
    appointment_id: id,
    starts_at: startsAt.toISOString(),
    current_professional_id: Number(current.professional_id),
    professionals: available,
    unavailable,
  };
};

// ─── Encaixe manual (painel) ─────────────────────────────────────────────────

const _resolveClient = async (companyId, data) => {
  const clientId = _positiveInt(data.client_id);
  if (clientId) {
    const found = await pool.query("SELECT id FROM clients WHERE id = $1 AND company_id = $2", [clientId, companyId]);
    if (!found.rows[0]) throw _error(404, "Cliente não encontrado.");
    return clientId;
  }
  const info = data.client || {};
  const name = String(info.name ?? data.client_name ?? "").trim();
  const phone = String(info.phone ?? data.phone ?? "").trim();
  if (phone) {
    if (!normalizePhone(phone)) throw _error(400, "Telefone do cliente inválido.");
    const { client } = await identityService.resolveClientByPhone({ companyId, phone, name: name || null });
    return Number(client.id);
  }
  if (!name) throw _error(400, "Informe o cliente do agendamento.");
  const created = await pool.query(
    "INSERT INTO clients (company_id, name, phone) VALUES ($1, $2, NULL) RETURNING id",
    [companyId, name],
  );
  return Number(created.rows[0].id);
};

/**
 * POST /appointments — encaixe criado pela loja (pagamento no local). Já nasce
 * Confirmado: pedido em 2 e agendamento 'confirmed'.
 */
const createManualBooking = async (data) => {
  await _ensureSchema();
  const companyId = _positiveInt(data.company_id);
  const serviceId = _positiveInt(data.menu_item_id);
  const professionalId = _positiveInt(data.professional_id);
  if (!companyId || !serviceId || !professionalId) {
    throw _error(400, "Escolha o serviço, o profissional e o horário.");
  }
  const startsAt = _parseStartsAt(data.starts_at);
  const force = data.force === true;
  const notes = data.notes ? String(data.notes).trim().slice(0, 500) || null : null;

  let paymentMethodId = null;
  if (data.payment_method_id != null && data.payment_method_id !== "") {
    paymentMethodId = _positiveInt(data.payment_method_id);
    const method = paymentMethodId
      ? await pool.query("SELECT 1 FROM payment_methods WHERE id = $1 AND company_id = $2", [paymentMethodId, companyId])
      : { rows: [] };
    if (!method.rows[0]) throw _error(400, "Forma de pagamento inválida.");
  }

  const company = await _company(companyId);
  const clientId = await _resolveClient(companyId, data);

  const db = await pool.connect();
  let releasedOrders = [];
  let orderId;
  try {
    await db.query("BEGIN");
    const service = await _loadServiceAny(db, companyId, serviceId);
    if (!service) throw _error(404, "Serviço não encontrado.");

    let chosen;
    if (force) {
      const professional = await _loadProfessionalForce(db, companyId, serviceId, professionalId);
      if (!professional) throw _error(404, "Profissional não encontrado.");
      releasedOrders = await _releaseHolds(db, [professionalId]);
      chosen = await _forcedSlot(db, { service, professional, startsAt });
    } else {
      const professionals = await _loadProfessionals(db, companyId, serviceId, { lock: true, onlyId: professionalId });
      if (!professionals.length) throw _error(409, "Esse profissional não executa este serviço.");
      releasedOrders = await _releaseHolds(db, [professionalId]);
      chosen = await _resolveSlot(db, { company, service, professionals, startsAt, admin: true });
    }
    const professional = chosen.professional;

    let unitPrice = _priceFor(service, professional);
    if (data.price != null && data.price !== "" && Number.isFinite(Number(data.price)) && Number(data.price) >= 0) {
      unitPrice = Number(data.price);
    }
    unitPrice = Number(unitPrice.toFixed(2));
    const tag = await generateUniqueOrderTag(db);
    const orderRes = await db.query(
      `INSERT INTO orders (
         company_id, client_id, status, notes, subtotal, delivery_fee, discount, total,
         payment_method_id, delivery_address, delivery_type, scheduled_for, tag
       )
       VALUES ($1, $2, 2, $3, $4, 0, 0, $4, $5, NULL, FALSE, $6, $7)
       RETURNING *`,
      [companyId, clientId, notes, unitPrice, paymentMethodId, chosen.slot.startsAt, tag],
    );
    const order = orderRes.rows[0];
    orderId = order.id;
    const itemRes = await db.query(
      `INSERT INTO order_items (order_id, menu_item_id, item_name, quantity, item_price, subtotal, notes)
       VALUES ($1, $2, $3, 1, $4, $4, $5) RETURNING id`,
      [order.id, service.id, service.name, unitPrice, `Profissional: ${professional.name}`],
    );
    await db.query(
      `INSERT INTO appointments (
         company_id, order_id, order_item_id, menu_item_id, professional_id,
         starts_at, ends_at, blocked_until, status, location_type
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'confirmed', 'on_site')`,
      [
        companyId,
        order.id,
        itemRes.rows[0].id,
        service.id,
        professional.id,
        chosen.slot.startsAt,
        chosen.slot.endsAt,
        chosen.slot.blockedUntil,
      ],
    );
    await db.query("INSERT INTO order_status_history (order_id, status, notes) VALUES ($1, '2', $2)", [
      order.id,
      "Agendamento criado pela loja",
    ]);
    await db.query("COMMIT");
    if (data.notify_customer !== false) orderWebhookService.notifyStatusChange(order, 2);
  } catch (err) {
    await db.query("ROLLBACK");
    if (err.code === "23P01") {
      throw _error(409, "Esse horário colide com outro agendamento do profissional.", "BOOKING_SLOT_TAKEN");
    }
    throw err;
  } finally {
    db.release();
  }
  _cancelReleasedOrders(releasedOrders);
  const ordersService = require("./ordersService");
  return ordersService.find(orderId);
};

// ─── Não compareceu ──────────────────────────────────────────────────────────

/**
 * PATCH /orders/:id/no-show — cancela o pedido e marca o agendamento como
 * no-show. Só depois do horário marcado. Pago online → o valor vira crédito do
 * cliente (customerCreditService) em vez do estorno integral; presencial só
 * registra a falta.
 */
const markNoShow = async (orderId, { actor = "system", now = new Date() } = {}) => {
  await _ensureSchema();
  const appointment = (
    await pool.query("SELECT status, starts_at FROM appointments WHERE order_id = $1 ORDER BY id DESC LIMIT 1", [orderId])
  ).rows[0];
  if (!appointment) throw _error(404, "Este pedido não tem agendamento.");
  if (!ACTIVE_STATUSES.includes(appointment.status)) {
    throw _error(409, "Este agendamento já foi encerrado.");
  }
  if (new Date(appointment.starts_at).getTime() > new Date(now).getTime()) {
    throw _error(409, "Só dá para marcar falta depois do horário do agendamento.", "NO_SHOW_TOO_EARLY");
  }
  const ordersService = require("./ordersService");
  const order = await ordersService.updateStatus(orderId, 6, NO_SHOW_REASON, { appointmentStatus: "no_show", actor });
  if (!order) throw _error(404, "Pedido não encontrado.");
  const saved = await ordersService.find(orderId);
  return saved && order.customer_credit ? { ...saved, customer_credit: order.customer_credit } : saved;
};

/** DELETE /orders/:id/no-show — desfaz a falta marcada por engano. */
const undoNoShow = async (orderId, { userId = null } = {}) => {
  await _ensureSchema();
  const customerCreditService = require("./customerCreditService");
  await customerCreditService.undoNoShow(orderId, userId);
  const ordersService = require("./ordersService");
  return ordersService.find(orderId);
};

// ─── Detalhes do agendamento de um pedido ────────────────────────────────────

/**
 * GET /orders/:id/appointment — agendamento + fotos do serviço + profissionais
 * que podem assumir + histórico do cliente (comparecimentos e no-shows).
 */
const getOrderAppointment = async (orderId) => {
  if (!(await tableExists("appointments"))) return null;
  const row = (
    await pool.query(
      `SELECT a.*, mi.name AS service_name, mi.image_url AS service_image_url, mi.description AS service_description,
              mi.duration_minutes, mi.price AS service_price,
              p.name AS professional_name, p.photo_url AS professional_photo_url, p.phone AS professional_phone,
              o.client_id
       FROM appointments a
       JOIN orders o ON o.id = a.order_id
       LEFT JOIN menu_items mi ON mi.id = a.menu_item_id
       LEFT JOIN professionals p ON p.id = a.professional_id
       WHERE a.order_id = $1
       ORDER BY a.id DESC LIMIT 1`,
      [orderId],
    )
  ).rows[0];
  if (!row) return null;
  const company = await bookingService.loadCompanySettings(row.company_id);
  const subscriptionId = await bookingService.subscriptionIdForOrder(pool, orderId);

  const [images, professionals, stats, history, photos] = await Promise.all([
    (async () => {
      if (!row.menu_item_id || !(await tableExists("menu_item_images"))) return [];
      const res = await pool.query(
        "SELECT url FROM menu_item_images WHERE menu_item_id = $1 ORDER BY position, id",
        [row.menu_item_id],
      );
      return res.rows.map((r) => r.url);
    })(),
    row.menu_item_id
      ? pool.query(
          `SELECT p.id, p.name, p.photo_url, ps.price_override, ps.duration_override
           FROM professional_services ps JOIN professionals p ON p.id = ps.professional_id
           WHERE ps.menu_item_id = $1 AND p.company_id = $2 AND p.active = TRUE
           ORDER BY p.name`,
          [row.menu_item_id, row.company_id],
        )
      : { rows: [] },
    pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE a.status = 'done')::int AS done,
              COUNT(*) FILTER (WHERE a.status = 'no_show')::int AS no_show,
              COUNT(*) FILTER (WHERE a.status = 'cancelled')::int AS cancelled,
              MAX(a.starts_at) FILTER (WHERE a.status = 'done') AS last_visit_at
       FROM appointments a JOIN orders o ON o.id = a.order_id
       WHERE o.client_id = $1 AND a.company_id = $2`,
      [row.client_id, row.company_id],
    ),
    pool.query(
      `SELECT a.id, a.order_id, a.status, a.starts_at, mi.name AS service_name, p.name AS professional_name
       FROM appointments a JOIN orders o ON o.id = a.order_id
       LEFT JOIN menu_items mi ON mi.id = a.menu_item_id
       LEFT JOIN professionals p ON p.id = a.professional_id
       WHERE o.client_id = $1 AND a.company_id = $2 AND a.order_id <> $3
       ORDER BY a.starts_at DESC LIMIT 6`,
      [row.client_id, row.company_id, orderId],
    ),
    // Fotos tiradas pelo profissional na tela pública (/profissional/{token}).
    require("./professionalPortalService").photosForAppointment(row.id),
  ]);

  const coverUrl = row.service_image_url;
  const gallery = images.length ? images : coverUrl ? [coverUrl] : [];
  return {
    id: row.id,
    order_id: row.order_id,
    status: row.status,
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    blocked_until: row.blocked_until,
    hold_expires_at: row.hold_expires_at,
    rescheduled_count: row.rescheduled_count,
    cancel_reason: row.cancel_reason,
    cancelled_at: row.cancelled_at,
    subscription_id: subscriptionId,
    timezone: company?.timezone || slots.DEFAULT_TIMEZONE,
    service: row.menu_item_id
      ? {
          id: Number(row.menu_item_id),
          name: row.service_name,
          description: row.service_description,
          duration_minutes: row.duration_minutes != null ? Number(row.duration_minutes) : null,
          price: row.service_price != null ? Number(row.service_price) : null,
          images: gallery,
        }
      : null,
    professional: {
      id: Number(row.professional_id),
      name: row.professional_name,
      photo_url: row.professional_photo_url,
      phone: row.professional_phone,
    },
    eligible_professionals: professionals.rows.map((p) => ({
      id: Number(p.id),
      name: p.name,
      photo_url: p.photo_url,
    })),
    client_stats: stats.rows[0] || { total: 0, done: 0, no_show: 0, cancelled: 0, last_visit_at: null },
    client_history: history.rows,
    photos,
    photos_enabled: await tableExists("appointment_photos"),
    // Crédito por falta: emitido por este pedido (no-show) e quanto ele usou.
    no_show_credit: await require("./customerCreditService").forOriginOrder(row.order_id),
    credit_used_cents: await require("./customerCreditService").usedByOrder(row.order_id),
  };
};

// ─── IA de atendimento (n8n via x-api-key) ───────────────────────────────────

/**
 * Catálogo de serviços com profissionais, preço e duração (para a IA ofertar).
 * Serviços de assinatura ficam de fora, exceto — com `phone` — os que o
 * cliente assina: entram com `subscription` (uso no ciclo, se pode agendar).
 */
const listServicesForAi = async (companyId, { phone = null } = {}) => {
  await _ensureSchema();
  const company = await _company(companyId);
  let subscriptions = [];
  if (phone) {
    const clientIds = await _clientIdsByPhone(company.id, phone);
    subscriptions = await subscriptionBookingService.listForClients(company.id, clientIds);
  }
  const subscribedIds = [...new Set(subscriptions.map((s) => Number(s.menu_item_id)))];
  const filter = await subscriptionFilter();
  const services = await pool.query(
    `SELECT id, name, description, price, price_type, duration_minutes
     FROM menu_items
     WHERE company_id = $1 AND item_type = 'service' AND available = TRUE AND deleted_at IS NULL
       AND (TRUE ${filter} OR id = ANY($2::int[]))
     ORDER BY name`,
    [company.id, subscribedIds],
  );
  const subscriptionInfo = new Map();
  for (const sub of subscriptions) {
    const key = Number(sub.menu_item_id);
    if (subscriptionInfo.has(key)) continue;
    const summary = await subscriptionBookingService.summaryFor(sub);
    subscriptionInfo.set(key, {
      id: Number(sub.id),
      status: sub.status,
      interval: sub.interval,
      usage_limit: summary?.usage_limit ?? null,
      used_in_cycle: summary?.used_in_cycle ?? 0,
      cycle_start: summary?.cycle_start ?? null,
      cycle_end: summary?.cycle_end ?? null,
      bookable_until: summary?.bookable_until ?? null,
      upcoming_starts_at: summary?.upcoming?.starts_at ?? null,
      can_book: summary?.can_book ?? false,
      blocked_message: summary?.blocked_message ?? null,
    });
  }
  const links = await pool.query(
    `SELECT ps.menu_item_id, p.id, p.name, ps.price_override, ps.duration_override
     FROM professional_services ps JOIN professionals p ON p.id = ps.professional_id
     WHERE p.company_id = $1 AND p.active = TRUE
     ORDER BY p.name`,
    [company.id],
  );
  return {
    timezone: company.timezone,
    min_notice_minutes: company.notice,
    max_days_ahead: company.maxDays,
    cancel_window_hours: company.cancelWindow,
    services: services.rows.map((s) => ({
      id: Number(s.id),
      name: s.name,
      description: s.description,
      price: Number(s.price ?? 0),
      price_type: s.price_type || "fixed",
      duration_minutes: s.duration_minutes != null ? Number(s.duration_minutes) : null,
      professionals: links.rows
        .filter((l) => Number(l.menu_item_id) === Number(s.id))
        .map((l) => ({
          id: Number(l.id),
          name: l.name,
          price: _priceFor(s, l),
          duration_minutes: _durationFor(s, l),
        })),
      // Assinante: agendar não cobra (pedido de valor 0); a API aplica o limite.
      ...(subscriptionInfo.has(Number(s.id)) ? { subscription: subscriptionInfo.get(Number(s.id)) } : {}),
    })),
  };
};

const _clientIdsByPhone = async (companyId, phone) => {
  const normalized = normalizePhone(phone);
  if (!normalized) throw _error(400, "Telefone inválido.");
  const local = normalized.slice(2);
  const res = await pool.query(
    `SELECT id FROM clients
     WHERE company_id = $1 AND regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') IN ($2, $3)`,
    [companyId, normalized, local],
  );
  return res.rows.map((r) => Number(r.id));
};

/** Próximos agendamentos ativos de um telefone (para a IA confirmar/remarcar). */
const upcomingForPhone = async (companyId, phone) => {
  await _ensureSchema();
  const company = await _company(companyId);
  const clientIds = await _clientIdsByPhone(company.id, phone);
  if (!clientIds.length) return { timezone: company.timezone, appointments: [] };
  const res = await pool.query(
    `${await _agendaAppointmentSelect()}
     WHERE a.company_id = $1 AND o.client_id = ANY($2::int[])
       AND a.status = ANY($3::text[]) AND a.ends_at > NOW()
     ORDER BY a.starts_at`,
    [company.id, clientIds, ACTIVE_STATUSES],
  );
  return { timezone: company.timezone, appointments: res.rows.map(_agendaRow) };
};

/**
 * POST /n8n/bookings — a IA agenda pelo WhatsApp seguindo as MESMAS regras do
 * site (antecedência, janela, jornada). Pagamento no local; sem
 * `payment_method_id` usa a primeira forma de pagamento ativa da loja.
 */
const createBookingForAi = async (data) => {
  await _ensureSchema();
  const companyId = _positiveInt(data.company_id);
  if (!companyId) throw _error(400, "company_id inválido.");
  const phone = String(data.phone ?? "").trim();
  let clientId = _positiveInt(data.client_id);
  if (!clientId) {
    if (!phone || !normalizePhone(phone)) throw _error(400, "Informe o telefone do cliente.");
    const name = data.name ? String(data.name).trim() : null;
    const { client } = await identityService.resolveClientByPhone({ companyId, phone, name });
    clientId = Number(client.id);
  }
  // Serviço de assinatura: só para quem assina, sem forma de pagamento.
  const serviceId = _positiveInt(data.menu_item_id);
  const subscriptionService = serviceId && (await columnExists("menu_items", "subscription_enabled"))
    ? (await pool.query(
      "SELECT 1 FROM menu_items WHERE id = $1 AND company_id = $2 AND subscription_enabled = TRUE",
      [serviceId, companyId],
    )).rows[0]
    : null;
  if (subscriptionService) {
    const sub = await subscriptionBookingService.findForClient({ companyId, serviceId, clientId });
    if (!sub) {
      throw _error(409, "Este serviço é só para assinantes e o cliente não tem assinatura ativa dele.", "SUBSCRIPTION_REQUIRED");
    }
    return bookingService.createBookingOrder(
      {
        company_id: companyId,
        client_id: clientId,
        subscription_id: sub.id,
        notes: data.notes,
        booking: {
          menu_item_id: serviceId,
          professional_id: data.professional_id ?? "any",
          starts_at: data.starts_at,
        },
      },
      // A assinatura foi achada pelo próprio cadastro do cliente (não vem do corpo).
      { subscriptionOwner: { clientId, trusted: true } },
    );
  }
  let paymentMethodId = _positiveInt(data.payment_method_id);
  if (!paymentMethodId) {
    const method = await pool.query(
      "SELECT id FROM payment_methods WHERE company_id = $1 AND active = TRUE ORDER BY id LIMIT 1",
      [companyId],
    );
    paymentMethodId = method.rows[0]?.id ?? null;
    if (!paymentMethodId) throw _error(400, "A loja não tem forma de pagamento ativa.");
  }
  return bookingService.createBookingOrder({
    company_id: companyId,
    client_id: clientId,
    payment_method_id: paymentMethodId,
    notes: data.notes,
    coupon_code: data.coupon_code,
    booking: {
      menu_item_id: data.menu_item_id,
      professional_id: data.professional_id ?? "any",
      starts_at: data.starts_at,
    },
  });
};

module.exports = {
  NO_SHOW_REASON,
  listAgenda,
  _productOrdersInRange,
  adminAvailability,
  rescheduleByStore,
  professionalOptions,
  createManualBooking,
  markNoShow,
  undoNoShow,
  reopenAppointment,
  addPhotoForStore,
  removePhotoForStore,
  MAX_PHOTOS,
  _sharedProfessionalActions: {
    reopenAppointmentRecord,
    addPhotoForProfessional,
    removePhotoForProfessional,
  },
  getOrderAppointment,
  listServicesForAi,
  upcomingForPhone,
  createBookingForAi,
};
