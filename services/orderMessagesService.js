const pool = require("../db");

const listMessages = async (orderId) => {
  const result = await pool.query(
    `SELECT id, order_id, company_id, sender_type, sender_name, message, is_read, created_at
     FROM order_messages
     WHERE order_id = $1
     ORDER BY created_at ASC`,
    [orderId],
  );
  return result.rows;
};

const verifyOrderPhone = async (orderId, phone) => {
  const result = await pool.query(
    `SELECT o.id FROM orders o
     JOIN clients c ON c.id = o.client_id
     WHERE o.id = $1 AND c.phone = $2`,
    [orderId, phone],
  );
  return result.rows.length > 0;
};

const getOrderCompanyId = async (orderId) => {
  const result = await pool.query("SELECT company_id FROM orders WHERE id = $1", [orderId]);
  return result.rows[0]?.company_id ?? null;
};

const sendCustomerMessage = async (orderId, companyId, senderName, message) => {
  const result = await pool.query(
    `INSERT INTO order_messages (order_id, company_id, sender_type, sender_name, message)
     VALUES ($1, $2, 'customer', $3, $4)
     RETURNING *`,
    [orderId, companyId, senderName, message],
  );
  return result.rows[0];
};

const sendCompanyMessage = async (orderId, companyId, senderName, message) => {
  const result = await pool.query(
    `INSERT INTO order_messages (order_id, company_id, sender_type, sender_name, message, is_read)
     VALUES ($1, $2, 'company', $3, $4, true)
     RETURNING *`,
    [orderId, companyId, senderName, message],
  );
  return result.rows[0];
};

const markAsRead = async (orderId, companyId) => {
  await pool.query(
    `UPDATE order_messages
     SET is_read = true
     WHERE order_id = $1 AND company_id = $2 AND sender_type = 'customer' AND is_read = false`,
    [orderId, companyId],
  );
};

// Conversas com mensagens do cliente ainda não lidas pela loja (sino do
// Portal e aviso no app). Uma linha por pedido, com a última mensagem e, nos
// negócios de serviços, o agendamento para abrir a conversa direto na Agenda.
const UNREAD_LIMIT_MAX = 50;

const listUnreadConversations = async (companyId, { limit = 20 } = {}) => {
  const bounded = Math.max(1, Math.min(Number(limit) || 20, UNREAD_LIMIT_MAX));
  const result = await pool.query(
    `WITH unread AS (
       SELECT m.order_id, COUNT(*)::int AS unread_count, MAX(m.id) AS last_id
         FROM order_messages m
         JOIN orders o ON o.id = m.order_id
        WHERE o.company_id = $1 AND m.sender_type = 'customer' AND m.is_read = false
        GROUP BY m.order_id
        ORDER BY MAX(m.id) DESC
        LIMIT $2
     ), totals AS (
       SELECT COUNT(*)::int AS messages, COUNT(DISTINCT m.order_id)::int AS conversations
         FROM order_messages m
         JOIN orders o ON o.id = m.order_id
        WHERE o.company_id = $1 AND m.sender_type = 'customer' AND m.is_read = false
     )
     SELECT u.order_id, u.unread_count, lm.id AS message_id, lm.message, lm.sender_name,
            lm.created_at, o.tag AS order_tag, o.uuid AS order_uuid, o.status AS order_status,
            c.name AS client_name, a.id AS appointment_id, a.starts_at, mi.name AS service_name,
            t.messages AS total_messages, t.conversations AS total_conversations
       FROM unread u
       JOIN order_messages lm ON lm.id = u.last_id
       JOIN orders o ON o.id = u.order_id
       CROSS JOIN totals t
       LEFT JOIN clients c ON c.id = o.client_id
       LEFT JOIN LATERAL (
         SELECT ap.id, ap.starts_at, ap.menu_item_id FROM appointments ap
          WHERE ap.order_id = o.id ORDER BY ap.starts_at ASC LIMIT 1
       ) a ON true
       LEFT JOIN menu_items mi ON mi.id = a.menu_item_id
      ORDER BY lm.id DESC`,
    [Number(companyId), bounded],
  );
  const first = result.rows[0];
  return {
    unread_messages: first ? Number(first.total_messages) : 0,
    unread_conversations: first ? Number(first.total_conversations) : 0,
    conversations: result.rows.map((r) => ({
      order_id: Number(r.order_id),
      order_tag: r.order_tag,
      order_uuid: r.order_uuid,
      order_status: r.order_status != null ? Number(r.order_status) : null,
      client_name: r.client_name,
      unread_count: Number(r.unread_count),
      appointment_id: r.appointment_id != null ? Number(r.appointment_id) : null,
      starts_at: r.starts_at,
      service_name: r.service_name,
      last_message: {
        id: Number(r.message_id),
        message: r.message,
        sender_name: r.sender_name,
        created_at: r.created_at,
      },
    })),
  };
};

module.exports = {
  listUnreadConversations,
  listMessages,
  verifyOrderPhone,
  getOrderCompanyId,
  sendCustomerMessage,
  sendCompanyMessage,
  markAsRead,
};
