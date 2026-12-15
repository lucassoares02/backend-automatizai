const service = require("../services/appointmentsService");
const minio = require("./minioController");

const _fail = (res, error, fallback) => {
  if (!error.status || error.status >= 500) console.error(`${fallback}:`, error);
  return res
    .status(error.status || 500)
    .json({ error: error.status ? error.message : fallback, ...(error.code ? { code: error.code } : {}) });
};

const _validId = (value) => /^\d+$/.test(String(value ?? ""));

// GET /appointments/company/:companyId?from=YYYY-MM-DD&to=YYYY-MM-DD&include_cancelled=true
const listAgenda = async (req, res) => {
  const { companyId } = req.params;
  if (!_validId(companyId)) return res.status(400).json({ error: "Invalid company ID" });
  try {
    const data = await service.listAgenda(companyId, {
      from: req.query.from ? String(req.query.from) : null,
      to: req.query.to ? String(req.query.to) : null,
      includeCancelled: String(req.query.include_cancelled || "") === "true",
    });
    return res.status(200).json(data);
  } catch (error) {
    return _fail(res, error, "Failed to fetch agenda");
  }
};

// GET /appointments/company/:companyId/availability?service_id&professional_id&date&days&exclude_appointment_id
const availability = async (req, res) => {
  const { companyId } = req.params;
  if (!_validId(companyId) || !_validId(req.query.service_id)) {
    return res.status(400).json({ error: "Serviço inválido." });
  }
  try {
    const data = await service.adminAvailability(companyId, {
      serviceId: Number(req.query.service_id),
      professionalId: req.query.professional_id ? String(req.query.professional_id) : null,
      date: req.query.date ? String(req.query.date) : null,
      days: req.query.days,
      excludeAppointmentId: req.query.exclude_appointment_id,
    });
    return res.status(200).json(data);
  } catch (error) {
    return _fail(res, error, "Failed to fetch availability");
  }
};

// POST /appointments — encaixe manual pela loja
const create = async (req, res) => {
  try {
    return res.status(201).json(await service.createManualBooking(req.body || {}));
  } catch (error) {
    return _fail(res, error, "Failed to create appointment");
  }
};

// PATCH /appointments/:id/reschedule { starts_at?, professional_id?, force? }
const reschedule = async (req, res) => {
  const { id } = req.params;
  if (!_validId(id)) return res.status(400).json({ error: "Invalid ID" });
  const { starts_at, professional_id, force, notify } = req.body || {};
  if (!starts_at && (professional_id == null || professional_id === "")) {
    return res.status(400).json({ error: "Informe o novo horário ou profissional." });
  }
  try {
    const data = await service.rescheduleByStore(id, {
      startsAt: starts_at || null,
      professionalId: professional_id ?? null,
      force: force === true,
      notify: notify !== false,
    });
    return res.status(200).json(data);
  } catch (error) {
    return _fail(res, error, "Failed to reschedule appointment");
  }
};

// GET /appointments/:id/professionals?starts_at — quem está livre para assumir
const professionalOptions = async (req, res) => {
  const { id } = req.params;
  if (!_validId(id)) return res.status(400).json({ error: "Invalid ID" });
  try {
    const data = await service.professionalOptions(id, {
      startsAt: req.query.starts_at ? String(req.query.starts_at) : null,
    });
    return res.status(200).json(data);
  } catch (error) {
    return _fail(res, error, "Failed to fetch professionals");
  }
};

// GET /orders/:id/appointment
const findByOrder = async (req, res) => {
  const { id } = req.params;
  if (!_validId(id)) return res.status(400).json({ error: "Invalid ID" });
  try {
    const data = await service.getOrderAppointment(Number(id));
    if (!data) return res.status(404).json({ error: "Este pedido não tem agendamento." });
    return res.status(200).json(data);
  } catch (error) {
    return _fail(res, error, "Failed to fetch appointment");
  }
};

// PATCH /orders/:id/no-show
const noShow = async (req, res) => {
  const { id } = req.params;
  if (!_validId(id)) return res.status(400).json({ error: "Invalid ID" });
  try {
    const actor = req.user?.id ? `user:${req.user.id}` : "system";
    return res.status(200).json(await service.markNoShow(Number(id), { actor }));
  } catch (error) {
    return _fail(res, error, "Failed to mark no-show");
  }
};

// DELETE /orders/:id/no-show — desfaz a falta (crédito intacto)
const undoNoShow = async (req, res) => {
  const { id } = req.params;
  if (!_validId(id)) return res.status(400).json({ error: "Invalid ID" });
  try {
    return res.status(200).json(await service.undoNoShow(Number(id), { userId: req.user?.id || null }));
  } catch (error) {
    return _fail(res, error, "Failed to undo no-show");
  }
};

// PATCH /appointments/:id/reopen — ação autenticada da loja.
const reopen = async (req, res) => {
  const { id } = req.params;
  if (!_validId(id)) return res.status(400).json({ error: "Invalid ID" });
  try {
    const result = await service.reopenAppointment(Number(id));
    if (!result) return res.status(404).json({ error: "Atendimento não encontrado." });
    return res.status(200).json(result);
  } catch (error) {
    return _fail(res, error, "Failed to reopen appointment");
  }
};

// POST /appointments/:id/photos (multipart "image").
const addPhoto = async (req, res) => {
  const { id } = req.params;
  if (!_validId(id)) return res.status(400).json({ error: "Invalid ID" });
  if (!req.file) return res.status(400).json({ error: "Nenhuma imagem enviada" });
  try {
    const photo = await service.addPhotoForStore(
      Number(id),
      req.authorizedCompanyId,
      req.file,
      (buffer, filename, mime) => minio.uploadFile(buffer, filename, mime),
      req.user?.id,
    );
    if (!photo) return res.status(404).json({ error: "Atendimento não encontrado." });
    return res.status(201).json(photo);
  } catch (error) {
    return _fail(res, error, "Failed to upload appointment photo");
  }
};

// DELETE /appointments/:id/photos/:photoId.
const removePhoto = async (req, res) => {
  const { id, photoId } = req.params;
  if (!_validId(id) || !_validId(photoId)) return res.status(400).json({ error: "Invalid ID" });
  try {
    const result = await service.removePhotoForStore(Number(id), req.authorizedCompanyId, Number(photoId));
    if (!result) return res.status(404).json({ error: "Foto não encontrada." });
    return res.status(200).json(result);
  } catch (error) {
    return _fail(res, error, "Failed to remove appointment photo");
  }
};

// ─── n8n / IA de atendimento (x-api-key) ─────────────────────────────────────

// GET /n8n/company/:companyId/services
const aiServices = async (req, res) => {
  const { companyId } = req.params;
  if (!_validId(companyId)) return res.status(400).json({ error: "Invalid company ID" });
  try {
    // ?phone= inclui os serviços que o cliente assina (agendamento pela assinatura).
    return res.status(200).json(
      await service.listServicesForAi(companyId, { phone: req.query.phone ? String(req.query.phone) : null }),
    );
  } catch (error) {
    return _fail(res, error, "Failed to fetch services");
  }
};

// GET /n8n/company/:companyId/appointments?phone=
const aiUpcoming = async (req, res) => {
  const { companyId } = req.params;
  if (!_validId(companyId)) return res.status(400).json({ error: "Invalid company ID" });
  if (!req.query.phone) return res.status(400).json({ error: "Informe o telefone." });
  try {
    return res.status(200).json(await service.upcomingForPhone(companyId, String(req.query.phone)));
  } catch (error) {
    return _fail(res, error, "Failed to fetch appointments");
  }
};

// POST /n8n/bookings
const aiCreateBooking = async (req, res) => {
  const body = req.body || {};
  if (!_validId(body.company_id) || !_validId(body.menu_item_id) || !body.starts_at) {
    return res.status(400).json({ error: "company_id, menu_item_id e starts_at são obrigatórios." });
  }
  try {
    return res.status(201).json(await service.createBookingForAi(body));
  } catch (error) {
    return _fail(res, error, "Failed to create booking");
  }
};

module.exports = {
  listAgenda,
  availability,
  create,
  reschedule,
  professionalOptions,
  findByOrder,
  noShow,
  undoNoShow,
  reopen,
  addPhoto,
  removePhoto,
  aiServices,
  aiUpcoming,
  aiCreateBooking,
};
