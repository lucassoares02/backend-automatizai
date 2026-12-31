const test = require("node:test");
const assert = require("node:assert/strict");
const alerts = require("../services/orderCustomerCancelAlertService");
const push = require("../services/pushNotificationsService");

test("pedido de comida: título com o número e motivo na mensagem", () => {
  const text = alerts.describe({
    orderId: 123,
    tag: "A12",
    clientName: "Maria",
    total: 42.5,
    isServices: false,
    reason: "Demorou demais",
  });
  assert.equal(text.title, "Pedido A12 cancelado pelo cliente");
  assert.equal(text.message, "Maria cancelou o pedido A12. Motivo: “Demorou demais”.");
  assert.match(text.pushBody, /^Maria · R\$\s?42,50 · Motivo: Demorou demais$/);
});

test("agendamento: cita o serviço e o estorno", () => {
  const text = alerts.describe({
    orderId: 9,
    clientName: " ",
    serviceName: "Corte",
    isServices: true,
    refunded: true,
  });
  assert.equal(text.title, "Agendamento cancelado pelo cliente");
  assert.equal(text.message, "O cliente cancelou o agendamento de Corte. O pagamento online foi estornado.");
  assert.equal(text.pushBody, "Corte");
});

test("sem tag usa #id e avisa estorno pendente", () => {
  const text = alerts.describe({ orderId: 77, clientName: "João", isServices: false, refundPending: true });
  assert.equal(text.title, "Pedido #77 cancelado pelo cliente");
  assert.match(text.message, /estorno do pagamento online está pendente\.$/);
});

test("push de cancelamento usa canal próprio e abre o pedido", () => {
  const message = push.buildFcmMessage({
    type: "order_canceled",
    key: "order_canceled_by_customer:123",
    title: "Pedido #123 cancelado pelo cliente",
    body: "Maria",
    companyId: 25,
    orderId: 123,
    route: "/orders/123",
  });
  assert.equal(message.android.notification.channel_id, "arb_order_cancellations");
  assert.equal(message.data.type, "order_canceled");
  assert.equal(message.data.route, "/orders/123");
});
