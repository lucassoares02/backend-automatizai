const service = require("../services/customerCreditService");

const _fail = (res, error, fallback) => {
  if (!error.status || error.status >= 500) console.error(`${fallback}:`, error);
  return res
    .status(error.status || 500)
    .json({ error: error.status ? error.message : fallback, ...(error.code ? { code: error.code } : {}) });
};

const _validId = (value) => /^\d+$/.test(String(value ?? ""));

// ─── Loja (autenticado) ─────────────────────────────────────────────────────

// GET /no-show-policy/company/:companyId
const getPolicy = async (req, res) => {
  const { companyId } = req.params;
  if (!_validId(companyId)) return res.status(400).json({ error: "Invalid company ID" });
  try {
    return res.status(200).json(await service.getCompanyPolicy(Number(companyId)));
  } catch (error) {
    return _fail(res, error, "Failed to fetch no-show policy");
  }
};

// PUT /no-show-policy { company_id, retention_percent }
const updatePolicy = async (req, res) => {
  const { company_id: companyId, retention_percent: retention } = req.body || {};
  if (!_validId(companyId)) return res.status(400).json({ error: "Invalid company ID" });
  try {
    return res.status(200).json(await service.updateCompanyPolicy(Number(companyId), { retention_percent: retention }));
  } catch (error) {
    return _fail(res, error, "Failed to update no-show policy");
  }
};

// GET /customer-credits/company/:companyId?status=open|active|used|refunded|refund_failed|refund_pending
const listForCompany = async (req, res) => {
  const { companyId } = req.params;
  if (!_validId(companyId)) return res.status(400).json({ error: "Invalid company ID" });
  const status = req.query.status ? String(req.query.status) : null;
  const allowed = [null, "open", "active", "used", "refund_pending", "refunded", "refund_failed"];
  if (!allowed.includes(status)) return res.status(400).json({ error: "Invalid status" });
  try {
    return res.status(200).json(await service.listForCompany(Number(companyId), { status }));
  } catch (error) {
    return _fail(res, error, "Failed to list customer credits");
  }
};

// GET /customer-credits/:id
const getForCompany = async (req, res) => {
  const { id } = req.params;
  if (!_validId(id)) return res.status(400).json({ error: "Invalid ID" });
  try {
    return res.status(200).json(await service.getForCompany(Number(id)));
  } catch (error) {
    return _fail(res, error, "Failed to fetch customer credit");
  }
};

// POST /customer-credits/:id/refund { retention_percent? } — só igual ou menor que a do pedido
const refundForCompany = async (req, res) => {
  const { id } = req.params;
  if (!_validId(id)) return res.status(400).json({ error: "Invalid ID" });
  try {
    const result = await service.refundCredit(Number(id), {
      requestedBy: "store",
      retentionPercent: req.body?.retention_percent ?? null,
      allowFailedRetry: true,
    });
    return res.status(200).json(result);
  } catch (error) {
    return _fail(res, error, "Failed to refund customer credit");
  }
};

// PATCH /customer-credits/:id { expires_at?, retention_percent? } — ajuste só a favor do cliente
const adjust = async (req, res) => {
  const { id } = req.params;
  if (!_validId(id)) return res.status(400).json({ error: "Invalid ID" });
  try {
    const userId = req.user?.id || null;
    return res.status(200).json(await service.adjust(Number(id), req.body || {}, userId));
  } catch (error) {
    return _fail(res, error, "Failed to adjust customer credit");
  }
};

// ─── Cliente (público) ──────────────────────────────────────────────────────

// GET /public/credits/:token
const getPublic = async (req, res) => {
  try {
    return res.status(200).json(await service.getPublic(req.params.token));
  } catch (error) {
    return _fail(res, error, "Failed to fetch credit");
  }
};

// POST /public/credits/:token/refund
const requestPublicRefund = async (req, res) => {
  try {
    return res.status(200).json(await service.requestPublicRefund(req.params.token));
  } catch (error) {
    return _fail(res, error, "Failed to refund credit");
  }
};

// GET /public/company/:companyId/credits?client_id=&phone=
const availableForClient = async (req, res) => {
  const { companyId } = req.params;
  const clientId = req.query.client_id;
  if (!_validId(companyId) || !_validId(clientId)) {
    return res.status(400).json({ error: "company_id e client_id são obrigatórios." });
  }
  try {
    return res.status(200).json(
      await service.availableForClient({
        companyId: Number(companyId),
        clientId: Number(clientId),
        phone: req.query.phone ? String(req.query.phone) : "",
      }),
    );
  } catch (error) {
    return _fail(res, error, "Failed to fetch credits");
  }
};

module.exports = {
  getPolicy,
  updatePolicy,
  listForCompany,
  getForCompany,
  refundForCompany,
  adjust,
  getPublic,
  requestPublicRefund,
  availableForClient,
};
