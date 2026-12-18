const multer = require("multer");
const service = require("../services/menuImportService");
const jobs = require("../services/menuImportJobs");

const MAX_URL_LENGTH = 2048;
const IMAGE_MIME_TYPES = ["image/jpeg", "image/jpg", "image/png", "image/webp"];
const ALLOWED_MIME_TYPES = ["application/pdf", ...IMAGE_MIME_TYPES];
const MAX_PDF_BYTES = 50 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES = 20;
// Merchant id do iFood (UUID no formato atual); aceita só letras, números e hífen.
const MERCHANT_ID_PATTERN = /^[A-Za-z0-9-]{1,128}$/;

const _upload = multer({
  storage: multer.memoryStorage(),
  // O multer aplica um único teto; o limite menor das imagens é conferido em `upload`.
  // O +1 é porque ele recusa o arquivo ao atingir o teto, e 50 MB exatos são permitidos.
  limits: { fileSize: MAX_PDF_BYTES + 1 },
  fileFilter: (_req, file, cb) => {
    // `file`: um PDF (ou uma imagem, por compatibilidade); `images`: só imagens.
    const allowed = file.fieldname === "images" ? IMAGE_MIME_TYPES : ALLOWED_MIME_TYPES;
    if (allowed.includes(file.mimetype)) return cb(null, true);
    const error = new Error(
      file.fieldname === "images" ? "Formato não suportado. Use JPG, PNG ou WEBP." : "Formato não suportado. Use PDF, JPG, PNG ou WEBP.",
    );
    error.code = "INVALID_FILE";
    return cb(error);
  },
});

// Traduz os erros do multer em respostas 4xx (o handler global devolveria 500).
const upload = (req, res, next) => {
  _upload.fields([
    { name: "file", maxCount: 1 },
    { name: "images", maxCount: MAX_IMAGES },
  ])(req, res, (error) => {
    if (!error) {
      req.file = req.files?.file?.[0];
      req.images = req.files?.images || [];
      const all = [...(req.file ? [req.file] : []), ...req.images];
      if (all.some((f) => f.mimetype !== "application/pdf" && f.size > MAX_IMAGE_BYTES)) {
        return res.status(413).json({ error: "FILE_TOO_LARGE", message: "Cada imagem deve ter no máximo 10 MB." });
      }
      return next();
    }
    if (error.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ error: "FILE_TOO_LARGE", message: "O arquivo deve ter no máximo 50 MB." });
    }
    if (error.code === "LIMIT_FILE_COUNT" || error.code === "LIMIT_UNEXPECTED_FILE") {
      return res.status(400).json({ error: "TOO_MANY_FILES", message: `Envie no máximo ${MAX_IMAGES} imagens por vez.` });
    }
    if (error.code === "INVALID_FILE") {
      return res.status(400).json({ error: "INVALID_FILE", message: error.message });
    }
    return res.status(400).json({ error: "INVALID_UPLOAD", message: "Não foi possível ler o arquivo enviado." });
  });
};

const _isValidUrl = (value) => {
  if (value.length > MAX_URL_LENGTH) return false;
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

// ─── POST /menu-import ──────────────────────────────────────────────────────

// multer entrega o nome do arquivo em latin1; os acentos vêm em UTF-8.
const _utf8Name = (file) => ({ ...file, originalname: Buffer.from(file.originalname, "latin1").toString("utf8") });

// Origens aceitas (exatamente uma): `file` (PDF), `images` (várias imagens),
// `url` (cardápio publicado) ou `merchant_id` (loja no iFood).
const importMenu = async (req, res) => {
  const companyId = parseInt(req.body?.company_id, 10);
  const url = (req.body?.url || "").toString().trim();
  const merchantId = (req.body?.merchant_id || "").toString().trim();
  const file = req.file ? _utf8Name(req.file) : null;
  const images = (req.images || []).map(_utf8Name);

  if (!companyId || Number.isNaN(companyId)) {
    return res.status(400).json({ error: "INVALID_COMPANY", message: "Empresa inválida." });
  }
  const sources = [Boolean(file), images.length > 0, Boolean(url), Boolean(merchantId)].filter(Boolean).length;
  if (sources !== 1) {
    return res.status(400).json({
      error: "INVALID_SOURCE",
      message: "Envie um PDF, imagens, uma URL ou o merchant id do iFood (apenas um).",
    });
  }
  if (images.length > MAX_IMAGES) {
    return res.status(400).json({ error: "TOO_MANY_FILES", message: `Envie no máximo ${MAX_IMAGES} imagens por vez.` });
  }
  if (url && !_isValidUrl(url)) {
    return res.status(400).json({ error: "INVALID_URL", message: "Informe uma URL válida, começando com http:// ou https://." });
  }
  if (merchantId && !MERCHANT_ID_PATTERN.test(merchantId)) {
    return res.status(400).json({ error: "INVALID_MERCHANT", message: "Informe um merchant id do iFood válido." });
  }

  const run = () => _extract({ companyId, url, file, images, merchantId });

  // `async=true`: responde 202 na hora e o app acompanha em GET /menu-import/jobs/:jobId.
  // A extração leva minutos e os proxies cortam a conexão antes (nginx: 60 s).
  // Sem o campo (versões antigas do app) a resposta continua síncrona.
  if (_isTrue(req.body?.async)) {
    const job = jobs.start({ companyId, userId: req.user?.id }, run);
    return res.status(202).json({ job_id: job.id, job_status: job.status, poll_after_ms: POLL_AFTER_MS });
  }

  const { httpStatus, body } = await run();
  return res.status(httpStatus).json(body);
};

const POLL_AFTER_MS = 3000;

const _isTrue = (value) => value === true || ["true", "1"].includes(String(value ?? "").trim().toLowerCase());

// Chama o extrator e devolve `{ httpStatus, body }` (mesma resposta nos modos síncrono e job).
const _extract = async ({ companyId, url, file, images, merchantId }) => {
  let result;
  try {
    result = await service.sendToWebhook({ companyId, url, file, images, merchantId });
  } catch (error) {
    console.error("Falha ao extrair cardápio no webhook:", error.message);
    if (["UNSUPPORTED_VERSION", "COMPANY_MISMATCH", "INVALID_PACKAGE"].includes(error.code)) {
      return { httpStatus: 502, body: { error: error.code, message: "O extrator devolveu um formato inesperado. Tente novamente." } };
    }
    const timedOut = error.name === "TimeoutError" || error.name === "AbortError";
    return {
      httpStatus: 502,
      body: {
        error: timedOut ? "WEBHOOK_TIMEOUT" : "WEBHOOK_FAILED",
        message: timedOut
          ? "A leitura do cardápio demorou demais. Tente com um arquivo menor ou menos páginas."
          : "Não foi possível ler o cardápio. Tente novamente.",
      },
    };
  }

  // 422: nada aproveitável; o motivo vem em review.issues.
  if (result.status === 422) {
    const issue = (result.pack.review?.issues || [])[0];
    return {
      httpStatus: 422,
      body: {
        error: "NO_MENU",
        code: issue?.code || null,
        message: issue?.message || "Não encontramos um cardápio nessa origem.",
        pack: result.pack,
      },
    };
  }

  try {
    const context = await service.buildPreviewContext(companyId, result.pack);
    return { httpStatus: 200, body: { success: true, pack: result.pack, context } };
  } catch (error) {
    console.error("Falha ao montar a prévia da importação:", error.message);
    return { httpStatus: 200, body: { success: true, pack: result.pack, context: null } };
  }
};

// ─── GET /menu-import/jobs/:jobId ──────────────────────────────────────────
// Em andamento: 200 `{ job_status: "processing" }`. Pronto: o status e o corpo
// que a rota síncrona daria, com `job_status: "done"`. 404: job inexistente,
// expirado, perdido num reinício da API ou de empresa sem vínculo.

const getJob = (req, res) => {
  const job = jobs.get(req.params.jobId);
  const allowed =
    job &&
    (req.isSystemAdmin ||
      req.isService ||
      (Array.isArray(req.userCompanies) ? req.userCompanies : []).map(Number).includes(job.companyId));
  if (!allowed) {
    return res.status(404).json({
      error: "JOB_NOT_FOUND",
      job_status: "missing",
      message: "A leitura do cardápio foi interrompida. Envie de novo.",
    });
  }
  if (job.status !== "done") {
    return res.status(200).json({
      job_id: job.id,
      job_status: "processing",
      elapsed_ms: Date.now() - job.createdAt,
      poll_after_ms: POLL_AFTER_MS,
    });
  }
  return res.status(job.httpStatus).json({ ...job.body, job_id: job.id, job_status: "done" });
};

// ─── POST /menu-import/confirm ─────────────────────────────────────────────
// Recebe o pacote já conferido pelo dono e grava tudo numa transação.

const confirmImport = async (req, res) => {
  const companyId = Number(req.body?.company_id);
  const pack = req.body?.pack;
  if (!Number.isInteger(companyId) || companyId <= 0) {
    return res.status(400).json({ error: "INVALID_COMPANY", message: "Empresa inválida." });
  }

  try {
    const summary = await service.applyPackage(companyId, pack, { applyCompany: req.body?.apply_company !== false });
    return res.status(200).json({ success: true, ...summary });
  } catch (error) {
    if (["UNSUPPORTED_VERSION", "COMPANY_MISMATCH", "INVALID_PACKAGE"].includes(error.code)) {
      return res.status(400).json({ error: error.code, message: error.message });
    }
    if (error.status && error.status < 500) {
      return res.status(error.status).json({ error: error.code, message: error.message, ref: error.ref ?? null });
    }
    console.error("Falha ao gravar a importação de cardápio:", error);
    return res.status(500).json({ error: "IMPORT_FAILED", message: "Não foi possível importar o cardápio. Nada foi gravado." });
  }
};

module.exports = { upload, importMenu, getJob, confirmImport };
