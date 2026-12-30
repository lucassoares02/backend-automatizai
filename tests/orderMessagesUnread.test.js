const test = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../db");
const svc = require("../services/orderMessagesService");

const originalQuery = pool.query;
test.afterEach(() => {
  pool.query = originalQuery;
});

test("conversas não lidas: uma por pedido, com a última mensagem e o agendamento", async () => {
  const calls = [];
  pool.query = async (sql, params) => {
    calls.push({ sql, params });
    return {
      rows: [
        {
          order_id: "400",
          unread_count: 2,
          message_id: "31",
          message: "Posso chegar antes?",
          sender_name: "Bia",
          created_at: "2026-12-30T12:00:00.000Z",
          order_tag: null,
          order_uuid: "u-1",
          order_status: "2",
          client_name: "Bia",
          appointment_id: "77",
          starts_at: "2026-12-31T13:00:00.000Z",
          service_name: "Corte",
          total_messages: 3,
          total_conversations: 2,
        },
      ],
    };
  };
  const data = await svc.listUnreadConversations(14, { limit: 500 });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, [14, 50]);
  assert.match(calls[0].sql, /o\.company_id = \$1/);
  assert.match(calls[0].sql, /sender_type = 'customer' AND m\.is_read = false/);
  assert.equal(data.unread_messages, 3);
  assert.equal(data.unread_conversations, 2);
  assert.deepEqual(data.conversations[0], {
    order_id: 400,
    order_tag: null,
    order_uuid: "u-1",
    order_status: 2,
    client_name: "Bia",
    unread_count: 2,
    appointment_id: 77,
    starts_at: "2026-12-31T13:00:00.000Z",
    service_name: "Corte",
    last_message: { id: 31, message: "Posso chegar antes?", sender_name: "Bia", created_at: "2026-12-30T12:00:00.000Z" },
  });
});

test("conversas não lidas: sem mensagens devolve zeros", async () => {
  pool.query = async () => ({ rows: [] });
  const data = await svc.listUnreadConversations(14);
  assert.deepEqual(data, { unread_messages: 0, unread_conversations: 0, conversations: [] });
});
