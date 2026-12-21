const service = require("../services/menu_itemsService");
const { companyScopedBody } = require("../src/middlewares/authorize");
const { canManageSubscriptions } = require("../helpers/subscriptionItem");
const minio = require("./minioController");
const multer = require("multer");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ["image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif"];
    allowed.includes(file.mimetype) ? cb(null, true) : cb(new Error("Tipo de arquivo não suportado"));
  },
});

/**
 * Get all MenuItems
 */
const findAll = async (req, res) => {
  try {
    const data = await service.findAll();
    return res.status(200).json(data);
  } catch (error) {
    console.error("Error fetching MenuItems:", error);
    return res.status(500).json({ error: "Failed to fetch MenuItems" });
  }
};

/**
 * Get MenuItems by ID
 */
const find = async (req, res) => {
  const { id } = req.params;
  if (!id || isNaN(id)) {
    return res.status(400).json({ error: "Invalid ID" });
  }
  try {
    const item = await service.find(id);
    if (!item) return res.status(404).json({ error: "MenuItems not found" });
    return res.status(200).json(item);
  } catch (error) {
    console.error("Error fetching MenuItems by ID:", error);
    return res.status(500).json({ error: "Failed to fetch MenuItems" });
  }
};

/**
 * Get MenuItems by Company ID
 */
const findByCompany = async (req, res) => {
  const { id } = req.params;
  if (!id || isNaN(id)) {
    return res.status(400).json({ error: "Invalid ID" });
  }
  try {
    const item = await service.findByCompany(id);
    if (!item) return res.status(404).json({ error: "MenuItems not found" });
    return res.status(200).json(item);
  } catch (error) {
    console.error("Error fetching MenuItems by ID:", error);
    return res.status(500).json({ error: "Failed to fetch MenuItems" });
  }
};

/**
 * Create new MenuItems
 */
const create = async (req, res) => {
  const menu_items = req.body;
  if (!menu_items || Object.keys(menu_items).length === 0) {
    return res.status(400).json({ error: "Invalid request body" });
  }
  try {
    const newItem = await service.create(companyScopedBody(req), {
      allowSubscriptions: canManageSubscriptions(req),
    });
    return res.status(201).json(newItem);
  } catch (error) {
    console.error("Error creating MenuItems:", error);
    return res.status(error.status || 500).json({ error: error.message || "Failed to create MenuItems" });
  }
};

/**
 * Update MenuItems
 */
const update = async (req, res) => {
  const menu_items = req.body;
  const { id } = menu_items;
  if (!id || isNaN(id)) {
    return res.status(400).json({ error: "Invalid ID" });
  }
  try {
    const updated = await service.update(
      { ...companyScopedBody(req), id: parseInt(id) },
      { allowSubscriptions: canManageSubscriptions(req) },
    );
    if (!updated) return res.status(404).json({ error: "MenuItems not found" });
    return res.status(200).json(updated);
  } catch (error) {
    console.error("Error updating MenuItems:", error);
    return res.status(error.status || 500).json({ error: error.message || "Failed to update MenuItems" });
  }
};

/**
 * Delete MenuItems
 */
const remove = async (req, res) => {
  const { id } = req.params;
  if (!id || isNaN(id)) {
    return res.status(400).json({ error: "Invalid ID" });
  }
  try {
    const deleted = await service.remove(id);
    if (!deleted) return res.status(404).json({ error: "MenuItems not found" });
    return res.status(200).json({ message: "MenuItems deleted", data: deleted });
  } catch (error) {
    if (error.status === 409) {
      return res.status(409).json({ error: error.message, message: error.message, code: error.code });
    }
    console.error("Error deleting MenuItems:", error);
    return res.status(500).json({ error: "Failed to delete MenuItems" });
  }
};

/**
 * Duplicate MenuItems (com galeria, adicionais e profissionais)
 */
const duplicate = async (req, res) => {
  const { id } = req.params;
  if (!id || isNaN(id)) {
    return res.status(400).json({ error: "Invalid ID" });
  }
  try {
    const copy = await service.duplicate(id, { allowSubscriptions: canManageSubscriptions(req) });
    if (!copy) return res.status(404).json({ error: "MenuItems not found" });
    return res.status(201).json(copy);
  } catch (error) {
    console.error("Error duplicating MenuItems:", error);
    return res.status(error.status || 500).json({ error: error.message || "Failed to duplicate MenuItems" });
  }
};

/**
 * Upload image to MinIO and return the public URL
 */
const uploadImage = async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Nenhuma imagem enviada" });

  const { buffer, originalname, mimetype } = req.file;
  const ext = originalname.split(".").pop().toLowerCase();
  const filename = `menu_items/${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`;

  try {
    const { url } = await minio.uploadFile(buffer, filename, mimetype);
    return res.status(200).json({ success: true, url });
  } catch (error) {
    console.error("Error uploading menu item image:", error);
    return res.status(500).json({ error: "Falha ao fazer upload da imagem" });
  }
};

module.exports = { findAll, find, findByCompany, create, update, remove, duplicate, uploadImage, upload };
