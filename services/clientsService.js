const pool = require("../db");
const identityService = require("./identityService");
const reviewsService = require("./reviewsService");
const { n8nUrlWebhook } = require("./evolutionService");
const { columnExists } = require("../helpers/schema");
const { parseBirthDate, withBirthDate } = require("../helpers/birthDate");

// Aniversário (clients.birth_date, opcional — DB_CHANGES_NEEDED.md "Aniversário
// do cliente"). `undefined` = não mexe; vazio = apaga. Sem a coluna, ignora.
const _saveBirthDate = async (id, raw) => {
  if (raw === undefined) return;
  const value = parseBirthDate(raw, { strict: true });
  if (!(await columnExists("clients", "birth_date"))) return;
  await pool.query("UPDATE clients SET birth_date = $2 WHERE id = $1", [id, value]);
};

// Filtros da lista de clientes (mesmas regras na lista e no mapa).
const _listFilter = (filter) => {
  let filterWhere = "";
  let orderBy = "COALESCE(os.total_orders, 0) DESC, c.name ASC";
  switch (filter) {
    case "recurring":  filterWhere = "AND COALESCE(os.total_orders, 0) > 1"; break;
    case "new":        filterWhere = "AND c.created_at >= NOW() - INTERVAL '30 days'"; break;
    case "inactive":   filterWhere = "AND (os.last_order_at IS NULL OR os.last_order_at < NOW() - INTERVAL '60 days')"; break;
    case "high_value": filterWhere = "AND COALESCE(os.total_orders, 0) > 0"; orderBy = "COALESCE(os.total_spent, 0) DESC"; break;
  }
  return { filterWhere, orderBy };
};

const findAllWithStats = async (companyId, search = "", filter = "all") => {
  const searchParam = search.trim() ? `%${search.trim()}%` : "";
  const { filterWhere, orderBy } = _listFilter(filter);

  const query = `
    WITH order_stats AS (
      SELECT
        o.client_id,
        COUNT(o.id)::int                                                              AS total_orders,
        COALESCE(SUM(CASE WHEN o.status NOT IN (6,7) THEN o.total ELSE 0 END),0)::float  AS total_spent,
        COALESCE(AVG(CASE WHEN o.status NOT IN (6,7) THEN o.total END), 0)::float        AS avg_ticket,
        COALESCE(MAX(CASE WHEN o.status NOT IN (6,7) THEN o.total END), 0)::float        AS max_order,
        MAX(o.created_at)                                                              AS last_order_at,
        MIN(o.created_at)                                                              AS first_order_at,
        COUNT(CASE WHEN o.status IN (6,7) THEN 1 END)::int                             AS cancelled_orders
      FROM orders o
      WHERE o.company_id = $1
      GROUP BY o.client_id
    )
    SELECT
      c.*,
      COALESCE(os.total_orders, 0)::int     AS total_orders,
      COALESCE(os.total_spent, 0)::float    AS total_spent,
      COALESCE(os.avg_ticket, 0)::float     AS avg_ticket,
      COALESCE(os.max_order, 0)::float      AS max_order,
      os.last_order_at,
      os.first_order_at,
      COALESCE(os.cancelled_orders, 0)::int AS cancelled_orders
    FROM clients c
    LEFT JOIN order_stats os ON os.client_id = c.id
    WHERE c.company_id = $1
      AND ($2 = '' OR c.name ILIKE $2 OR c.phone ILIKE $2)
      ${filterWhere}
    ORDER BY ${orderBy}
    LIMIT 200
  `;
  const result = await pool.query(query, [companyId, searchParam]);
  return result.rows.map(withBirthDate);
};

// Coordenada válida (finita, dentro do globo) ou null.
const _coord = (v, limit) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && Math.abs(n) <= limit ? n : null;
};

const MAP_POINTS_LIMIT = 2000;

/**
 * Pontos do mapa de clientes: só quem tem endereço com coordenadas (o padrão;
 * sem ele, o mais recente). Respeita busca e filtro da lista. Também devolve a
 * localização da loja para servir de referência no mapa.
 * Retorna { store, clients[] }.
 */
const findMapPoints = async (companyId, search = "", filter = "all", db = pool) => {
  const searchParam = search.trim() ? `%${search.trim()}%` : "";
  const { filterWhere, orderBy } = _listFilter(filter);

  const result = await db.query(`
    WITH order_stats AS (
      SELECT
        o.client_id,
        COUNT(o.id)::int                                                                 AS total_orders,
        COALESCE(SUM(CASE WHEN o.status NOT IN (6,7) THEN o.total ELSE 0 END),0)::float  AS total_spent,
        MAX(o.created_at)                                                                AS last_order_at
      FROM orders o
      WHERE o.company_id = $1
      GROUP BY o.client_id
    )
    SELECT
      c.id, c.name, c.phone,
      COALESCE(os.total_orders, 0)::int  AS total_orders,
      COALESCE(os.total_spent, 0)::float AS total_spent,
      os.last_order_at,
      ua.latitude, ua.longitude, ua.street, ua.number, ua.complement,
      ua.neighborhood, ua.city, ua.state
    FROM clients c
    LEFT JOIN order_stats os ON os.client_id = c.id
    JOIN LATERAL (
      SELECT a.latitude::float AS latitude, a.longitude::float AS longitude,
             a.street, a.number, a.complement, a.neighborhood, a.city, a.state
        FROM user_addresses a
       WHERE a.user_id = c.user_id
         AND a.deleted_at IS NULL
         AND a.latitude IS NOT NULL AND a.longitude IS NOT NULL
       ORDER BY a.is_default DESC NULLS LAST, a.created_at DESC NULLS LAST, a.id DESC
       LIMIT 1
    ) ua ON TRUE
    WHERE c.company_id = $1
      AND c.user_id IS NOT NULL
      AND ($2 = '' OR c.name ILIKE $2 OR c.phone ILIKE $2)
      ${filterWhere}
    ORDER BY ${orderBy}
    LIMIT ${MAP_POINTS_LIMIT}
  `, [companyId, searchParam]);

  const clients = [];
  for (const r of result.rows) {
    const latitude = _coord(r.latitude, 90);
    const longitude = _coord(r.longitude, 180);
    if (latitude === null || longitude === null || (latitude === 0 && longitude === 0)) continue;
    clients.push({
      id: r.id,
      name: r.name,
      phone: r.phone,
      total_orders: Number(r.total_orders) || 0,
      total_spent: Number(r.total_spent) || 0,
      last_order_at: r.last_order_at,
      latitude,
      longitude,
      address: {
        street: r.street || null,
        number: r.number || null,
        complement: r.complement || null,
        neighborhood: r.neighborhood || null,
        city: r.city || null,
        state: r.state || null,
      },
    });
  }

  const storeRes = await db.query(`
    SELECT c.name, a.latitude::float AS latitude, a.longitude::float AS longitude
      FROM companies c
      LEFT JOIN LATERAL (
        SELECT latitude, longitude FROM company_addresses
         WHERE company_id = c.id AND latitude IS NOT NULL AND longitude IS NOT NULL
         ORDER BY is_main DESC NULLS LAST, id DESC LIMIT 1
      ) a ON TRUE
     WHERE c.id = $1
  `, [companyId]);
  const s = storeRes.rows[0];
  const sLat = _coord(s?.latitude, 90);
  const sLng = _coord(s?.longitude, 180);
  const store = sLat !== null && sLng !== null && !(sLat === 0 && sLng === 0)
    ? { name: s.name || null, latitude: sLat, longitude: sLng }
    : null;

  return { store, clients };
};

const getSummary = async (companyId) => {
  const result = await pool.query(`
    WITH client_stats AS (
      SELECT
        c.id,
        c.created_at                                                                           AS client_created_at,
        COUNT(o.id)::int                                                                       AS order_count,
        COALESCE(SUM(CASE WHEN o.status NOT IN (6,7) THEN o.total ELSE 0 END), 0)::float      AS total_spent,
        MAX(o.created_at)                                                                      AS last_order_at
      FROM clients c
      LEFT JOIN orders o ON o.client_id = c.id AND o.company_id = $1
      WHERE c.company_id = $1
      GROUP BY c.id
    )
    SELECT
      COUNT(*)::int                                                                        AS total_clients,
      COUNT(*) FILTER (WHERE last_order_at >= NOW() - INTERVAL '30 days')::int            AS active_clients,
      COUNT(*) FILTER (WHERE client_created_at >= date_trunc('month', CURRENT_DATE))::int AS new_this_month,
      COUNT(*) FILTER (WHERE order_count > 1)::int                                        AS recurring_clients,
      COALESCE(AVG(NULLIF(total_spent, 0)), 0)::float                                     AS avg_spent_per_client
    FROM client_stats
  `, [companyId]);
  return result.rows[0];
};

const getDetails = async (clientId) => {
  const result = await pool.query(`
    WITH client_stats AS (
      SELECT
        o.client_id,
        COUNT(o.id)::int                                                              AS total_orders,
        COALESCE(SUM(CASE WHEN o.status NOT IN (6,7) THEN o.total ELSE 0 END),0)::float  AS total_spent,
        COALESCE(AVG(CASE WHEN o.status NOT IN (6,7) THEN o.total END), 0)::float        AS avg_ticket,
        COALESCE(MAX(CASE WHEN o.status NOT IN (6,7) THEN o.total END), 0)::float        AS max_order,
        MAX(o.created_at)                                                              AS last_order_at,
        MIN(o.created_at)                                                              AS first_order_at,
        COUNT(CASE WHEN o.status IN (6,7) THEN 1 END)::int                             AS cancelled_orders
      FROM orders o
      WHERE o.client_id = $1
      GROUP BY o.client_id
    )
    SELECT
      c.*,
      COALESCE(cs.total_orders, 0)::int     AS total_orders,
      COALESCE(cs.total_spent, 0)::float    AS total_spent,
      COALESCE(cs.avg_ticket, 0)::float     AS avg_ticket,
      COALESCE(cs.max_order, 0)::float      AS max_order,
      cs.last_order_at,
      cs.first_order_at,
      COALESCE(cs.cancelled_orders, 0)::int AS cancelled_orders,
      COALESCE(json_agg(
        json_build_object(
          'id',         o.id,
          'status',     o.status,
          'total',      o.total::float,
          'notes',      o.notes,
          'created_at', o.created_at,
          'items', (
            SELECT COALESCE(json_agg(json_build_object(
              'id',         oi.id,
              'name',       oi.item_name,
              'quantity',   oi.quantity,
              'unit_price', oi.item_price::float,
              'subtotal',   oi.subtotal::float
            ) ORDER BY oi.id), '[]'::json)
            FROM order_items oi WHERE oi.order_id = o.id
          )
        ) ORDER BY o.created_at DESC
      ) FILTER (WHERE o.id IS NOT NULL), '[]'::json) AS orders
    FROM clients c
    LEFT JOIN client_stats cs ON cs.client_id = c.id
    LEFT JOIN orders o ON o.client_id = c.id
    WHERE c.id = $1
    GROUP BY c.id, cs.total_orders, cs.total_spent, cs.avg_ticket, cs.max_order,
             cs.last_order_at, cs.first_order_at, cs.cancelled_orders
  `, [clientId]);
  const row = withBirthDate(result.rows[0] || null);
  if (!row) return null;
  // Avaliações feitas por este cliente (tolerante à ausência da tabela).
  row.reviews = await reviewsService.findByClient(clientId);
  return row;
};

const find = async (id) => {
  const result = await pool.query("SELECT * FROM clients WHERE id = $1", [id]);
  return withBirthDate(result.rows[0] || null);
};

const create = async (data) => {
  const { company_id, name, phone } = data;

  // Sem telefone não há como resolver identidade → client "solto" (user_id NULL).
  // A constraint parcial uq_client_company_user ignora user_id NULL, então é permitido.
  // Endereço NÃO mora mais em clients (removido na FASE E); vive em user_addresses.
  // Valida antes de gravar qualquer coisa.
  parseBirthDate(data.birth_date, { strict: true });
  if (!phone) {
    const result = await pool.query(
      `INSERT INTO clients (company_id, name, phone, note)
       VALUES ($1, $2, NULL, $3) RETURNING *`,
      [company_id, name ?? "Cliente", data.note ?? null],
    );
    await _saveBirthDate(result.rows[0].id, data.birth_date);
    return await find(result.rows[0].id);
  }

  // Resolve/cria a identidade global e o client (company_id, user_id) — o mesmo
  // ponto único usado pelo fluxo público. Se já existir client para essa
  // identidade na empresa, ele é REUTILIZADO (não duplica).
  const { client } = await identityService.resolveClientByPhone({
    companyId: Number(company_id),
    phone: String(phone),
    name: name ? String(name) : null,
  });

  // Aplica os demais campos informados pelo admin sobre o client resolvido.
  return await update({ id: client.id, ...data });
};

const update = async ({ id, name, phone, note, birth_date }) => {
  // Endereço saiu de clients (FASE E) → só nome/telefone/nota/aniversário aqui.
  parseBirthDate(birth_date, { strict: true });
  const result = await pool.query(
    `UPDATE clients
     SET name = $2, phone = $3, note = $4, updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [id, name, phone ?? null, note ?? null],
  );
  const row = result.rows[0];
  if (!row) return row;
  await _saveBirthDate(id, birth_date);

  // Garante o vínculo de identidade quando há telefone. Só grava user_id se NÃO
  // colidir com a unique (company_id, user_id) — se outro client ativo da empresa
  // já tiver essa identidade, mantém como está (caso de borda do admin).
  if (phone) {
    try {
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        const { userId } = await identityService.resolveUserByPhone(db, String(phone), { name });
        await db.query(
          `UPDATE clients c
             SET user_id = $2
           WHERE c.id = $1
             AND c.user_id IS DISTINCT FROM $2
             AND NOT EXISTS (
               SELECT 1 FROM clients c2
               WHERE c2.company_id = c.company_id AND c2.user_id = $2
                 AND c2.id <> c.id AND c2.deactivated_at IS NULL
             )`,
          [id, userId],
        );
        await db.query("COMMIT");
      } catch (e) {
        await db.query("ROLLBACK");
        throw e;
      } finally {
        db.release();
      }
    } catch (e) {
      // Telefone inválido ou colisão: não bloqueia o update do cadastro.
      console.error("clients.update: falha ao vincular identidade:", e.message);
    }
    return (await find(id)) || withBirthDate(row);
  }

  return await find(id);
};

const remove = async (id) => {
  const result = await pool.query("DELETE FROM clients WHERE id = $1 RETURNING *", [id]);
  return result.rows[0];
};

// Basic Auth do webhook n8n (mesmas credenciais do automatic-update-order).
const _webhookAuthHeader = () => {
  const u = process.env.WEBHOOK_N8N_USER;
  const p = process.env.WEBHOOK_N8N_PASS;
  if (!u && !p) return null;
  return `Basic ${Buffer.from(`${u}:${p}`).toString("base64")}`;
};

// Solicita ao n8n o perfil/bio do cliente. Proxy para o webhook `bio-client`
// (evita CORS no navegador e mantém o host do n8n fora do frontend). Retorna o
// JSON do n8n (que inclui `bio_client`, `perfil_dashboard`, etc.).
//
// IMPORTANTE: o webhook exige Basic Auth (senão responde 401) e espera o corpo
// como um ARRAY [{ client_id, company_id, phone }] — enviar um objeto simples
// faz o workflow do n8n falhar (500 "Error in workflow").
const bioProfile = async (clientId) => {
  const { rows } = await pool.query(
    "SELECT id, company_id, phone FROM clients WHERE id = $1",
    [clientId],
  );
  const client = rows[0];
  if (!client) {
    const e = new Error("Client not found");
    e.status = 404;
    throw e;
  }

  const url = `${n8nUrlWebhook}bio-client`;
  const auth = _webhookAuthHeader();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(auth ? { Authorization: auth } : {}),
      },
      body: JSON.stringify([
        {
          client_id: client.id,
          company_id: client.company_id,
          phone: client.phone,
        },
      ]),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      const e = new Error(
        `Falha ao gerar o perfil do cliente (n8n ${res.status}).`,
      );
      e.status = 502;
      throw e;
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      // n8n pode responder texto puro — devolve num envelope mínimo.
      return { bio_client: text };
    }
    // n8n pode devolver o objeto direto ou dentro de um array — normaliza.
    return Array.isArray(data) ? data[0] || {} : data;
  } catch (err) {
    if (err.name === "AbortError") {
      const e = new Error("Tempo esgotado ao gerar o perfil do cliente.");
      e.status = 504;
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
};

module.exports = { findAllWithStats, findMapPoints, getSummary, getDetails, find, create, update, remove, bioProfile };
