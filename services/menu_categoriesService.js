const pool = require("../db");

/**
 * Get All MenuCategories
 */
const findAll = async () => {
  const result = await pool.query("SELECT * FROM menu_categories ORDER BY company_id, sort_order NULLS LAST, id");
  return result.rows;
};

const findByCompany = async (companyId, db = pool) => {
  const result = await db.query(
    `SELECT * FROM menu_categories
     WHERE company_id = $1 AND COALESCE(active, true) = true
     ORDER BY sort_order NULLS LAST, id`,
    [companyId],
  );
  return result.rows;
};

const find = async (id) => {
  const result = await pool.query("SELECT * FROM menu_categories WHERE id = $1", [id]);
  return result.rows[0] || null;
};

const create = async (data) => {
  const companyId = data.companyId ?? data.company_id ?? null;
  const sortOrder = data.sortOrder ?? data.sort_order ?? null;
  const active = data.active ?? true;
  const name = (data.name ?? '').trim();
  if (!companyId) {
    const err = new Error('company_id é obrigatório');
    err.statusCode = 400;
    throw err;
  }
  if (!name) {
    const err = new Error('name é obrigatório');
    err.statusCode = 400;
    throw err;
  }
  // Reutilizar categoria existente com mesmo nome (case-insensitive) na empresa
  const existing = await pool.query(
    `SELECT * FROM menu_categories
     WHERE company_id = $1 AND LOWER(TRIM(name)) = LOWER($2)
     LIMIT 1`,
    [companyId, name],
  );
  if (existing.rows[0]) return existing.rows[0];
  // Sem ordem informada, a nova categoria vai para o fim da lista.
  const result = await pool.query(
    `INSERT INTO menu_categories (company_id, name, sort_order, active)
     VALUES ($1, $2,
             COALESCE($3::int, (SELECT COALESCE(MAX(sort_order), 0) + 1
                                  FROM menu_categories WHERE company_id = $1)),
             $4)
     RETURNING *`,
    [companyId, name, sortOrder, active],
  );
  return result.rows[0];
};

const update = async (data) => {
  // Aceita camelCase e snake_case (o portal envia company_id/sort_order).
  const id = data.id;
  const companyId = data.companyId ?? data.company_id ?? null;
  // Sem sort_order no corpo, mantém a ordem atual (renomear não reordena).
  const sortOrder = data.sortOrder ?? data.sort_order ?? null;
  const active = data.active ?? true;
  const name = (data.name ?? "").trim();
  if (!companyId) {
    const err = new Error("company_id é obrigatório");
    err.statusCode = 400;
    throw err;
  }
  if (!name) {
    const err = new Error("name é obrigatório");
    err.statusCode = 400;
    throw err;
  }
  const result = await pool.query(
    `UPDATE menu_categories
        SET company_id = $1, name = $2, sort_order = COALESCE($3::int, sort_order), active = $4
      WHERE id = $5 RETURNING *`,
    [companyId, name, sortOrder, active, id]
  );
  return result.rows[0];
};

const remove = async (id) => {
  const result = await pool.query("DELETE FROM menu_categories WHERE id = $1 RETURNING *", [id]);
  return result.rows[0];
};

const _badRequest = (message) => {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
};

/**
 * Reordena as categorias da empresa conforme `ids` (primeira = posição 1).
 * Categorias da empresa fora da lista (ex.: inativas) vão para o fim,
 * mantendo a ordem relativa. Devolve a lista ativa já na nova ordem.
 */
const reorder = async (companyId, rawIds, db = pool) => {
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    throw _badRequest("Informe a lista de categorias (ids).");
  }
  const ids = rawIds.map((v) => Number(v));
  if (ids.some((v) => !Number.isInteger(v) || v <= 0)) {
    throw _badRequest("Lista de categorias inválida.");
  }
  if (new Set(ids).size !== ids.length) {
    throw _badRequest("A lista de categorias tem itens repetidos.");
  }
  const owned = await db.query(
    "SELECT id FROM menu_categories WHERE company_id = $1 AND id = ANY($2::int[])",
    [companyId, ids],
  );
  if (owned.rows.length !== ids.length) {
    throw _badRequest("Categoria não pertence a esta empresa.");
  }
  await db.query(
    `WITH input AS (
       SELECT t.id, t.ord FROM unnest($2::int[]) WITH ORDINALITY AS t(id, ord)
     ), ranked AS (
       SELECT mc.id,
              ROW_NUMBER() OVER (
                ORDER BY (i.ord IS NULL), i.ord, mc.sort_order NULLS LAST, mc.id
              ) AS pos
         FROM menu_categories mc
         LEFT JOIN input i ON i.id = mc.id
        WHERE mc.company_id = $1
     )
     UPDATE menu_categories mc
        SET sort_order = ranked.pos
       FROM ranked
      WHERE mc.id = ranked.id AND mc.company_id = $1`,
    [companyId, ids],
  );
  return findByCompany(companyId, db);
};

module.exports = { findAll, findByCompany, find, create, update, remove, reorder };
