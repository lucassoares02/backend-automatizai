const test = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../db");
const fcm = require("../services/fcmService");
const push = require("../services/pushNotificationsService");

const originalQuery = pool.query;
const originalSend = fcm.sendToToken;
const originalConfigured = fcm.isConfigured;

const ORDER_ROW = {
  id: 321,
  company_id: 14,
  status: 1,
  tag: null,
  total: "57.9",
  delivery_type: true,
  scheduled_for: null,
  client_name: "Ana",
  business_segment: "alimentacao",
  appointment_id: null,
  starts_at: null,
};

/** Banco fake: tabelas existem; `claimed` simula eventos já enviados. */
const fakeDb = ({ claimed = new Set(), tokens = [], order = ORDER_ROW, message = null } = {}) => {
  const calls = [];
  pool.query = async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes("to_regclass")) return { rows: [{ name: params[0] }] };
    if (sql.startsWith("INSERT INTO push_notification_events")) {
      if (claimed.has(params[0])) return { rows: [], rowCount: 0 };
      claimed.add(params[0]);
      return { rows: [{ event_key: params[0] }], rowCount: 1 };
    }
    if (sql.includes("FROM push_tokens pt")) return { rows: tokens, rowCount: tokens.length };
    if (sql.startsWith("DELETE FROM push_tokens")) return { rows: [], rowCount: 1 };
    if (sql.includes("FROM order_messages m")) return { rows: message ? [message] : [], rowCount: message ? 1 : 0 };
    if (sql.includes("FROM orders o")) return { rows: order ? [order] : [], rowCount: order ? 1 : 0 };
    return { rows: [], rowCount: 0 };
  };
  return calls;
};

test.afterEach(() => {
  pool.query = originalQuery;
  fcm.sendToToken = originalSend;
  fcm.isConfigured = originalConfigured;
  push._resetForTests();
});

test("sem Firebase configurado nada é consultado nem enviado", async () => {
  fcm.isConfigured = () => false;
  const calls = fakeDb();
  assert.equal(await push.notifyNewOrder(321), false);
  assert.equal(await push.notifyOrderMessage(9), false);
  assert.equal(calls.length, 0);
});

test("novo pedido: envia uma vez para cada aparelho, com o contrato do app", async () => {
  fcm.isConfigured = () => true;
  const sent = [];
  fcm.sendToToken = async (token, message) => {
    sent.push({ token, message });
    return { ok: true };
  };
  const claimed = new Set();
  fakeDb({ claimed, tokens: [{ token: "t1" }, { token: "t2" }] });

  assert.equal(await push.notifyNewOrder(321), true);
  // Segundo disparo (varredura ou outra instância) não repete.
  assert.equal(await push.notifyNewOrder(321), false);

  assert.deepEqual(sent.map((s) => s.token), ["t1", "t2"]);
  const { message } = sent[0];
  assert.equal(message.data.type, "new_order");
  assert.equal(message.data.id, "order:321");
  assert.equal(message.data.order_id, "321");
  assert.equal(message.data.company_id, "14");
  assert.equal(message.data.route, "/orders/321");
  assert.equal(message.notification.title, "Novo pedido #321");
  assert.match(message.notification.body, /^Ana · R\$\s?57,90 · Entrega$/);
  assert.equal(message.android.notification.channel_id, "arb_new_orders_v2");
  assert.equal(message.android.notification.sound, "arb_new_order");
  assert.equal(message.apns.payload.aps.sound, "arb_new_order.wav");
  assert.equal(message.android.notification.tag, "order:321");
  for (const value of Object.values(message.data)) assert.equal(typeof value, "string");
});

test("pedido aguardando pagamento (status 10) não avisa", async () => {
  fcm.isConfigured = () => true;
  let sends = 0;
  fcm.sendToToken = async () => {
    sends += 1;
    return { ok: true };
  };
  const calls = fakeDb({ tokens: [{ token: "t1" }], order: { ...ORDER_ROW, status: 10 } });
  assert.equal(await push.notifyNewOrder(321), false);
  assert.equal(sends, 0);
  assert.ok(!calls.some((c) => c.sql.startsWith("INSERT INTO push_notification_events")));
});

test("token inválido é removido; aviso de serviço vira new_appointment", async () => {
  fcm.isConfigured = () => true;
  fcm.sendToToken = async (token) =>
    token === "dead" ? { ok: false, invalidToken: true, error: "UNREGISTERED" } : { ok: true };
  const calls = fakeDb({
    tokens: [{ token: "dead" }, { token: "live" }],
    order: {
      ...ORDER_ROW,
      business_segment: "servicos",
      appointment_id: 88,
      starts_at: "2026-12-16T17:30:00Z",
    },
  });
  assert.equal(await push.notifyNewOrder(321), true);
  const removal = calls.find((c) => c.sql.startsWith("DELETE FROM push_tokens"));
  assert.deepEqual(removal.params, ["dead"]);

  const text = push.describeOrder({
    ...ORDER_ROW,
    business_segment: "servicos",
    appointment_id: 88,
    starts_at: "2026-12-16T17:30:00Z",
  });
  assert.equal(text.type, "new_appointment");
  assert.equal(text.route, "/agenda/88");
  assert.equal(text.body, "Ana · 16/12 às 14:30");
});

test("mensagem do cliente: aviso com prévia do texto e abre o pedido", async () => {
  fcm.isConfigured = () => true;
  const sent = [];
  fcm.sendToToken = async (token, message) => {
    sent.push(message);
    return { ok: true };
  };
  const calls = fakeDb({
    tokens: [{ token: "t1" }],
    message: { id: 9, order_id: 321, company_id: 14, sender_name: "Ana", message: "Pode   tirar a cebola?", tag: "A12" },
  });
  assert.equal(await push.notifyOrderMessage(9), true);
  const select = calls.find((c) => c.sql.includes("FROM order_messages m"));
  assert.match(select.sql, /sender_type = 'customer'/);
  assert.equal(sent[0].data.type, "order_message");
  assert.equal(sent[0].data.id, "order_message:9");
  assert.equal(sent[0].data.route, "/orders/321?tab=messages");
  assert.equal(sent[0].notification.title, "Mensagem no pedido A12");
  assert.equal(sent[0].notification.body, "Ana: Pode tirar a cebola?");
  assert.equal(sent[0].android.notification.channel_id, "arb_order_messages_v2");
  assert.equal(sent[0].android.notification.sound, "arb_new_message");
  assert.equal(sent[0].apns.payload.aps.sound, "arb_new_message.wav");
});

test("varredura: 1ª rodada só marca a linha de base; depois avisa o que é novo", async () => {
  fcm.isConfigured = () => true;
  const sent = [];
  fcm.sendToToken = async (token, message) => {
    sent.push(message.data.id);
    return { ok: true };
  };
  const calls = fakeDb({ tokens: [{ token: "t1" }] });
  const inner = pool.query;
  pool.query = async (sql, params) =>
    sql.includes("MAX(id)") ? { rows: [{ order_id: 300, message_id: 5 }] } : inner(sql, params);

  await push.sweep();
  assert.equal(sent.length, 0);
  await push.sweep();
  assert.deepEqual(sent, ["order:321"]);
  const orderSweep = calls.find((c) => c.sql.includes("o.id > $1"));
  assert.equal(orderSweep.params[0], 300);
});

test("detecção de token inválido do FCM", () => {
  assert.equal(fcm._isInvalidToken(404, {}), true);
  assert.equal(fcm._isInvalidToken(400, { details: [{ errorCode: "UNREGISTERED" }] }), true);
  assert.equal(fcm._isInvalidToken(400, { message: "The registration token is not a valid FCM registration token" }), true);
  assert.equal(fcm._isInvalidToken(400, { message: "Invalid JSON payload" }), false);
  assert.equal(fcm._isInvalidToken(500, {}), false);
});

test("mensagem do cliente num agendamento: abre a conversa na agenda", async () => {
  fcm.isConfigured = () => true;
  const sent = [];
  fcm.sendToToken = async (token, message) => {
    sent.push(message);
    return { ok: true };
  };
  fakeDb({
    tokens: [{ token: "t1" }],
    message: {
      id: 10,
      order_id: 400,
      company_id: 14,
      sender_name: "Bia",
      message: "Posso chegar 10 min antes?",
      tag: null,
      appointment_id: 77,
      service_name: "Corte",
    },
  });
  assert.equal(await push.notifyOrderMessage(10), true);
  assert.equal(sent[0].data.route, "/agenda/77?tab=messages&order=400");
  assert.equal(sent[0].data.appointment_id, "77");
  assert.equal(sent[0].data.order_id, "400");
  assert.equal(sent[0].notification.title, "Mensagem no agendamento · Corte");
  assert.equal(sent[0].notification.body, "Bia: Posso chegar 10 min antes?");
});
