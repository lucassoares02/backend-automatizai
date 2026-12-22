const multer = require("multer");
const service = require("../services/releasesService");
const minio = require("./minioController");

// Releases do sistema. Somente admin do sistema autenticado por usuário
// (rotas protegidas por requireSystemAdminUser).

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ["image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif"];
    allowed.includes(file.mimetype) ? cb(null, true) : cb(new Error("Tipo de arquivo não suportado"));
  },
});

const STATUS_BY_CODE = {
  INVALID_TITLE: 400,
  INVALID_DESCRIPTION: 400,
  INVALID_IMAGE: 400,
  INVALID_SCOPES: 400,
  INVALID_DATE: 400,
  NOTHING_TO_UPDATE: 400,
  NOT_FOUND: 404,
  TABLE_MISSING: 503,
  SCHEMA_OUTDATED: 503,
};

const _parseId = (value) => (typeof value === "string" && /^\d+$/.test(value) ? Number(value) : null);

const _fail = (res, error, fallback) => {
  const status = STATUS_BY_CODE[error.code];
  if (status) return res.status(status).json({ success: false, code: error.code, error: error.message });
  console.error(fallback, error);
  return res.status(500).json({ success: false, error: fallback });
};

const list = async (req, res) => {
  try {
    return res.status(200).json({ success: true, data: await service.list() });
  } catch (error) {
    return _fail(res, error, "Falha ao listar as releases");
  }
};

const create = async (req, res) => {
  try {
    const release = await service.create(req.body, req.user?.id);
    console.log(`[releases] Release ${release.id} criada por ${req.user?.id}`);
    return res.status(201).json({ success: true, data: release });
  } catch (error) {
    return _fail(res, error, "Falha ao criar a release");
  }
};

const update = async (req, res) => {
  const id = _parseId(req.params.id);
  if (!id) return res.status(400).json({ success: false, error: "Release inválida" });
  try {
    return res.status(200).json({ success: true, data: await service.update(id, req.body) });
  } catch (error) {
    return _fail(res, error, "Falha ao salvar a release");
  }
};

const remove = async (req, res) => {
  const id = _parseId(req.params.id);
  if (!id) return res.status(400).json({ success: false, error: "Release inválida" });
  try {
    await service.remove(id);
    console.log(`[releases] Release ${id} excluída por ${req.user?.id}`);
    return res.status(200).json({ success: true });
  } catch (error) {
    return _fail(res, error, "Falha ao excluir a release");
  }
};

const sendToCustomers = async (req, res) => {
  const id = _parseId(req.params.id);
  if (!id) return res.status(400).json({ success: false, error: "Release inválida" });
  try {
    await service.sendToCustomers(id);
    return res.status(200).json({ success: true });
  } catch (error) {
    if (error.code === "NOT_FOUND") {
      return res.status(404).json({ success: false, error: error.message });
    }
    console.error("Falha ao enviar aviso da release aos clientes:", error.message);
    return res.status(error.status || 500).json({ success: false, error: error.message });
  }
};

// Foto da release → MinIO (pasta releases/). Devolve a URL pública.
const uploadImage = async (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, error: "Nenhuma imagem enviada" });
  const { buffer, originalname, mimetype } = req.file;
  const ext = (originalname.split(".").pop() || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "") || "jpg";
  const filename = `releases/${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`;
  try {
    const { url } = await minio.uploadFile(buffer, filename, mimetype);
    return res.status(200).json({ success: true, url });
  } catch (error) {
    console.error("Error uploading release image:", error);
    return res.status(500).json({ success: false, error: "Falha ao fazer upload da imagem" });
  }
};

module.exports = { list, create, update, remove, sendToCustomers, uploadImage, upload };
