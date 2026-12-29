const service = require("../services/campaignsService");
const suggestionService = require("../services/campaignSuggestionService");
const resultsService = require("../services/campaignResultsService");
const { resolveCompanyId } = require("../src/middlewares/authorize");

// Corpo de erro padrão do módulo; `code` (ex.: SCHEMA_OUTDATED) quando houver.
const _errorBody = (error, fallback) => ({ error: error.message || fallback, ...(error.code && typeof error.code === "string" && error.status ? { code: error.code } : {}) });

const findByCompany = async (req, res) => {
  try {
    const companyId = Number(req.params.companyId);
    const rows = await service.findByCompany(companyId);
    return res.status(200).json(rows);
  } catch (error) {
    console.error("Campaigns list error:", error.message);
    return res.status(error.status || 500).json({ error: error.message || "Falha ao listar campanhas" });
  }
};

const suggest = async (req, res) => {
  try {
    const companyId = Number(req.params.companyId);
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const result = await suggestionService.suggestCampaigns(companyId, {
      goal: body.goal,
      exclude_keys: body.exclude_keys,
    });
    // Campos da 1ª sugestão no topo mantêm o contrato antigo (app mobile);
    // `suggestions` traz a lista completa (até 3).
    return res.status(200).json({ ...result.suggestions[0], goal: result.goal, suggestions: result.suggestions });
  } catch (error) {
    console.error("Campaign suggestion error:", error.message);
    return res.status(error.status || 500).json({ error: error.message || "Falha ao sugerir campanha" });
  }
};

const find = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const companyId = resolveCompanyId(req);
    const row = await service.find(id, companyId);
    if (!row) return res.status(404).json({ error: "Campanha não encontrada" });
    return res.status(200).json(row);
  } catch (error) {
    console.error("Campaign get error:", error.message);
    return res.status(error.status || 500).json({ error: error.message || "Falha ao obter campanha" });
  }
};

// Resultados da campanha: pedidos atribuídos, faturamento, ticket médio,
// conversão, desconto concedido e ROI estimado (ficha técnica).
const results = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const companyId = resolveCompanyId(req);
    const row = await resultsService.getCampaignResults(id, companyId);
    return res.status(200).json(row);
  } catch (error) {
    console.error("Campaign results error:", error.message);
    return res.status(error.status || 500).json({ error: error.message || "Falha ao carregar resultados" });
  }
};

const audiencePreview = async (req, res) => {
  try {
    const companyId = Number(req.params.companyId);
    const result = await service.audiencePreview(companyId, {
      audience_type: req.query.audience_type,
      audience_limit: req.query.audience_limit,
      inactive_days: req.query.inactive_days,
      client_ids: req.query.client_ids ? String(req.query.client_ids).split(",").map(Number) : [],
      // Público "Segmento": JSON em texto (?audience_filter={"segment":"loyal"}).
      audience_filter: req.query.audience_filter,
    });
    return res.status(200).json(result);
  } catch (error) {
    console.error("Campaign audience preview error:", error.message);
    return res.status(error.status || 500).json(_errorBody(error, "Falha ao calcular público"));
  }
};

const create = async (req, res) => {
  try {
    const result = await service.create(req.body);
    return res.status(201).json(result);
  } catch (error) {
    console.error("Campaign create error:", error.message);
    return res.status(error.status || 500).json(_errorBody(error, "Falha ao criar campanha"));
  }
};

const update = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const companyId = resolveCompanyId(req);
    const result = await service.update(id, companyId, req.body);
    return res.status(200).json(result);
  } catch (error) {
    console.error("Campaign update error:", error.message);
    return res.status(error.status || 500).json(_errorBody(error, "Falha ao atualizar campanha"));
  }
};

const dispatch = async (req, res) => {
  try {
    const id = Number(req.params.id);
    // Opcional: status que a tela mostrava. Se a campanha mudou (outro aparelho,
    // cron), o disparo é recusado com 409 em vez de repetir o envio.
    const expectedStatus = req.body?.expected_status ?? req.query.expected_status;
    // 202: a campanha já está travada em 'running'; o n8n é chamado em segundo
    // plano e o resultado aparece no status ('sent' / 'failed').
    const { done, ...result } = await service.startDispatch(id, { expectedStatus });
    return res.status(202).json(result);
  } catch (error) {
    console.error("Campaign dispatch error:", error.message);
    return res.status(error.status || 500).json({ error: error.message || "Falha ao disparar campanha" });
  }
};

const remove = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const companyId = resolveCompanyId(req);
    const result = await service.remove(id, companyId);
    return res.status(200).json(result);
  } catch (error) {
    console.error("Campaign delete error:", error.message);
    return res.status(error.status || 500).json({ error: error.message || "Falha ao remover campanha" });
  }
};

// Callback do n8n (Basic Auth com WEBHOOK_N8N_USER/PASS). Atualiza os
// campaign_clients com o status/mensagem/horário de envio decididos pela IA.
const webhookReport = async (req, res) => {
  const auth = req.headers["authorization"] || "";
  const expected = `Basic ${Buffer.from(
    `${process.env.WEBHOOK_N8N_USER}:${process.env.WEBHOOK_N8N_PASS}`,
  ).toString("base64")}`;
  if (auth !== expected) {
    return res.status(401).json({ error: "Não autorizado" });
  }
  try {
    const items = Array.isArray(req.body) ? req.body : req.body.items;
    const result = await service.reportFromWebhook(items);
    return res.status(200).json(result);
  } catch (error) {
    console.error("Campaign webhook report error:", error.message);
    return res.status(500).json({ error: "Falha ao processar report" });
  }
};

module.exports = { findByCompany, suggest, find, results, audiencePreview, create, update, dispatch, remove, webhookReport };
