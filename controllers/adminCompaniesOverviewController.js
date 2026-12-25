const service = require("../services/adminCompaniesOverviewService");

// Visão geral (faturamento e pedidos) de todas as empresas. Somente admin do
// sistema autenticado por usuário (rotas protegidas por requireSystemAdminUser).

const _parseId = (value) => (typeof value === "string" && /^\d+$/.test(value) ? Number(value) : null);

const _fail = (res, error, fallback) => {
  if (error.code === "INVALID_RANGE") {
    return res.status(400).json({ success: false, code: error.code, error: error.message });
  }
  if (error.code === "STORE_NOT_FOUND") {
    return res.status(404).json({ success: false, code: error.code, error: error.message });
  }
  console.error(fallback, error);
  return res.status(500).json({ success: false, error: fallback });
};

const list = async (req, res) => {
  try {
    const data = await service.listCompanies({ from: req.query.from, to: req.query.to });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return _fail(res, error, "Falha ao carregar as empresas");
  }
};

const detail = async (req, res) => {
  const companyId = _parseId(req.params.companyId);
  if (!companyId) return res.status(400).json({ success: false, error: "Empresa inválida" });
  try {
    const data = await service.getCompanyDetail(companyId, { from: req.query.from, to: req.query.to });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return _fail(res, error, "Falha ao carregar os detalhes da empresa");
  }
};

module.exports = { list, detail };
