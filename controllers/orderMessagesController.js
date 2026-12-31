const svc = require("../services/orderMessagesService");
const pushNotifications = require("../services/pushNotificationsService");
const minio = require("./minioController");
const crypto = require("node:crypto");
const multer = require("multer");

const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const supported = ["image/jpeg", "image/png", "image/webp", "image/gif"];
    if (supported.includes(file.mimetype)) return cb(null, true);
    const error = new Error("Envie uma imagem JPG, PNG, WebP ou GIF.");
    error.code = "INVALID_FILE";
    return cb(error);
  },
});
const upload = (req, res, next) => {
  uploadMiddleware.single("image")(req, res, (error) => {
    if (!error) return next();
    if (error.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ error: "A foto deve ter no máximo 10 MB." });
    }
    return res.status(400).json({ error: error.message || "Não foi possível ler a foto." });
  });
};

const publicList = async (req, res) => {
  try {
    const orderId = parseInt(req.params.orderId);
    const { phone } = req.query;
    if (!phone) return res.status(400).json({ error: "phone required" });

    const allowed = await svc.verifyOrderPhone(orderId, phone);
    if (!allowed) return res.status(403).json({ error: "forbidden" });

    const messages = await svc.listMessages(orderId);
    res.json(messages);
  } catch (err) {
    console.error("publicList messages:", err);
    res.status(500).json({ error: err.message });
  }
};

const publicSend = async (req, res) => {
  try {
    const orderId = parseInt(req.params.orderId);
    const { phone, message, sender_name } = req.body;
    if (!phone || !message) return res.status(400).json({ error: "phone and message required" });
    if (message.length > 2000) return res.status(400).json({ error: "message too long" });

    const allowed = await svc.verifyOrderPhone(orderId, phone);
    if (!allowed) return res.status(403).json({ error: "forbidden" });

    const companyId = await svc.getOrderCompanyId(orderId);
    if (!companyId) return res.status(404).json({ error: "order not found" });

    const msg = await svc.sendCustomerMessage(orderId, companyId, sender_name || "Cliente", message);
    res.status(201).json(msg);
    // Push para o app da loja (best-effort, depois de responder ao cliente).
    pushNotifications.notifyOrderMessage(msg?.id).catch(() => {});
  } catch (err) {
    console.error("publicSend message:", err);
    res.status(500).json({ error: err.message });
  }
};

const publicUploadPhoto = async (req, res) => {
  try {
    const orderId = Number(req.params.orderId);
    const phone = String(req.body?.phone || "").trim();
    if (!Number.isInteger(orderId) || orderId <= 0) {
      return res.status(400).json({ error: "Pedido inválido." });
    }
    if (!phone) return res.status(400).json({ error: "Informe o telefone." });
    if (!req.file) return res.status(400).json({ error: "Nenhuma imagem enviada." });

    const verified = await svc.verifyOrderPhone(orderId, phone);
    if (!verified) return res.status(403).json({ error: "forbidden" });

    const ext = ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" })[req.file.mimetype];
    const filename = `order_messages/${orderId}/${Date.now()}_${crypto.randomUUID()}.${ext}`;
    const { url } = await minio.uploadFile(req.file.buffer, filename, req.file.mimetype);
    return res.status(201).json({ url });
  } catch (err) {
    console.error("publicUploadPhoto order message:", err);
    return res.status(500).json({ error: "Não foi possível enviar a foto." });
  }
};

const adminList = async (req, res) => {
  try {
    const orderId = parseInt(req.params.orderId);
    const messages = await svc.listMessages(orderId);
    res.json(messages);
  } catch (err) {
    console.error("adminList messages:", err);
    res.status(500).json({ error: err.message });
  }
};

const adminSend = async (req, res) => {
  try {
    const orderId = parseInt(req.params.orderId);
    const { message, sender_name } = req.body;
    if (!message) return res.status(400).json({ error: "message required" });
    if (message.length > 2000) return res.status(400).json({ error: "message too long" });

    const companyId = await svc.getOrderCompanyId(orderId);
    if (!companyId) return res.status(404).json({ error: "order not found" });

    const msg = await svc.sendCompanyMessage(orderId, companyId, sender_name || "Empresa", message);
    res.status(201).json(msg);
  } catch (err) {
    console.error("adminSend message:", err);
    res.status(500).json({ error: err.message });
  }
};

const markRead = async (req, res) => {
  try {
    const orderId = parseInt(req.params.orderId);
    const companyId = await svc.getOrderCompanyId(orderId);
    if (!companyId) return res.status(404).json({ error: "order not found" });

    await svc.markAsRead(orderId, companyId);
    res.json({ ok: true });
  } catch (err) {
    console.error("markRead messages:", err);
    res.status(500).json({ error: err.message });
  }
};

const unreadByCompany = async (req, res) => {
  try {
    const companyId = parseInt(req.params.companyId);
    if (!companyId) return res.status(400).json({ error: "Invalid company ID" });
    const data = await svc.listUnreadConversations(companyId, { limit: req.query.limit });
    res.json(data);
  } catch (err) {
    console.error("unreadByCompany messages:", err);
    res.status(500).json({ error: err.message });
  }
};

module.exports = { upload, unreadByCompany, publicList, publicSend, publicUploadPhoto, adminList, adminSend, markRead };
