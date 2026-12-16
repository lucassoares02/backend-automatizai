const { tableExists } = require("../helpers/schema");
const svc = require("../services/pushNotificationsService");

const TOKEN_MAX = 4096;

const _validToken = (value) =>
  typeof value === "string" && value.trim().length > 0 && value.length <= TOKEN_MAX;

const _tableMissing = (res) =>
  res.status(503).json({
    error: "Notificações push ainda não habilitadas no banco (tabela push_tokens).",
    code: "TABLE_MISSING",
  });

/**
 * POST /push-tokens { company_id, token, platform }
 * Registra o aparelho do usuário logado para a empresa ativa no app.
 */
const register = async (req, res) => {
  try {
    if (req.isService || !req.user?.id) {
      return res.status(403).json({ error: "Somente usuários podem registrar aparelhos." });
    }
    const { token, platform } = req.body || {};
    const companyId = Number(req.authorizedCompanyId ?? req.body?.company_id);
    if (!_validToken(token)) return res.status(400).json({ error: "token inválido" });
    if (!Number.isSafeInteger(companyId) || companyId <= 0) {
      return res.status(400).json({ error: "company_id inválido" });
    }
    if (!(await tableExists("push_tokens"))) return _tableMissing(res);
    const row = await svc.registerToken({
      userId: req.user.id,
      companyId,
      token: token.trim(),
      platform,
    });
    res.status(201).json(row);
  } catch (err) {
    console.error("register push token:", err);
    res.status(500).json({ error: "Falha ao registrar o aparelho." });
  }
};

/**
 * POST /push-tokens/unregister { token }
 * Sem login: no logout o app já perdeu o JWT, e quem tem o token é o próprio
 * aparelho. Remover só deixa de enviar avisos para ele.
 */
const unregister = async (req, res) => {
  try {
    const { token } = req.body || {};
    if (!_validToken(token)) return res.status(400).json({ error: "token inválido" });
    if (!(await tableExists("push_tokens"))) return res.json({ removed: false });
    const removed = await svc.unregisterToken(token.trim());
    res.json({ removed });
  } catch (err) {
    console.error("unregister push token:", err);
    res.status(500).json({ error: "Falha ao remover o aparelho." });
  }
};

module.exports = { register, unregister };
