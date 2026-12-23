const service = require("../services/menu_categoriesService");
const { companyScopedBody } = require("../src/middlewares/authorize");

/**
 * Get all MenuCategories
 */
const findAll = async (req, res) => {
  try {
    const data = await service.findAll();
    return res.status(200).json(data);
  } catch (error) {
    console.error("Error fetching MenuCategories:", error);
    return res.status(500).json({ error: "Failed to fetch MenuCategories" });
  }
};

/**
 * Get MenuCategories by ID
 */
const find = async (req, res) => {
  const { id } = req.params;
  if (!id || isNaN(id)) {
    return res.status(400).json({ error: "Invalid ID" });
  }
  try {
    const item = await service.find(id);
    if (!item) return res.status(404).json({ error: "MenuCategories not found" });
    return res.status(200).json(item);
  } catch (error) {
    console.error("Error fetching MenuCategories by ID:", error);
    return res.status(500).json({ error: "Failed to fetch MenuCategories" });
  }
};

/**
 * Create new MenuCategories
 */
const findByCompany = async (req, res) => {
  const { companyId } = req.params;
  if (!companyId || isNaN(companyId)) {
    return res.status(400).json({ error: "Invalid companyId" });
  }
  try {
    const data = await service.findByCompany(Number(companyId));
    return res.status(200).json(data);
  } catch (error) {
    console.error("Error fetching MenuCategories by company:", error);
    return res.status(500).json({ error: "Failed to fetch MenuCategories" });
  }
};

const create = async (req, res) => {
  const menu_categories = req.body;
  if (!menu_categories || Object.keys(menu_categories).length === 0) {
    return res.status(400).json({ error: "Invalid request body" });
  }
  try {
    const newItem = await service.create(companyScopedBody(req));
    return res.status(201).json(newItem);
  } catch (error) {
    console.error("Error creating MenuCategories:", error);
    const status = error.statusCode || 500;
    return res
      .status(status)
      .json({ error: error.message || "Failed to create MenuCategories" });
  }
};

/**
 * Update MenuCategories
 */
const update = async (req, res) => {
  const { id } = req.params;
  const menu_categories = req.body;
  if (!id || isNaN(id)) {
    return res.status(400).json({ error: "Invalid ID" });
  }
  try {
    const updated = await service.update({ ...companyScopedBody(req), id: parseInt(id) });
    if (!updated) return res.status(404).json({ error: "MenuCategories not found" });
    return res.status(200).json(updated);
  } catch (error) {
    console.error("Error updating MenuCategories:", error);
    return res.status(500).json({ error: "Failed to update MenuCategories" });
  }
};

/**
 * Delete MenuCategories
 */
const remove = async (req, res) => {
  const { id } = req.params;
  if (!id || isNaN(id)) {
    return res.status(400).json({ error: "Invalid ID" });
  }
  try {
    const deleted = await service.remove(id);
    if (!deleted) return res.status(404).json({ error: "MenuCategories not found" });
    return res.status(200).json({ message: "MenuCategories deleted", data: deleted });
  } catch (error) {
    console.error("Error deleting MenuCategories:", error);
    return res.status(500).json({ error: "Failed to delete MenuCategories" });
  }
};

/**
 * Reordena as categorias da empresa (arrastar em "Gerenciar categorias").
 * Corpo: { ids: [3, 1, 2] } — primeira = topo do cardápio.
 */
const reorder = async (req, res) => {
  const { companyId } = req.params;
  if (!companyId || isNaN(companyId)) {
    return res.status(400).json({ error: "Invalid companyId" });
  }
  try {
    const data = await service.reorder(Number(companyId), req.body?.ids);
    return res.status(200).json(data);
  } catch (error) {
    const status = error.statusCode || 500;
    if (status >= 500) console.error("Error reordering MenuCategories:", error);
    return res
      .status(status)
      .json({ error: status >= 500 ? "Não foi possível salvar a ordem das categorias." : error.message });
  }
};

module.exports = { findAll, findByCompany, find, create, update, remove, reorder };
