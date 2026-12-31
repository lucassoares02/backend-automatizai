const test = require("node:test");
const assert = require("node:assert/strict");
const alerts = require("../services/appointmentRescheduleAlertService");
const push = require("../services/pushNotificationsService");

const base = {
  clientName: "Maria",
  serviceName: "Corte",
  professionalName: "João",
  previousProfessionalName: "João",
  previousStartsAt: "2027-01-08T17:30:00Z", // sex 14:30 em São Paulo
  startsAt: "2027-01-09T12:00:00Z", // sáb 09:00
  timezone: "America/Sao_Paulo",
};

test("mensagem traz horário antigo e novo no fuso da loja", () => {
  const text = alerts.describe(base);
  assert.equal(text.title, "Agendamento remarcado pelo cliente");
  assert.equal(
    text.message,
    "Maria remarcou o agendamento de Corte de sex, 08/01 às 14:30 para sáb, 09/01 às 09:00 com João.",
  );
  assert.equal(text.pushBody, "Maria · Corte · agora sáb, 09/01 às 09:00");
});

test("troca de profissional aparece na mensagem", () => {
  const text = alerts.describe({ ...base, professionalName: "Ana" });
  assert.match(text.message, /\(profissional: João → Ana\)\.$/);
});

test("mesmo horário (só profissional) não diz 'de X para X'", () => {
  const text = alerts.describe({ ...base, startsAt: base.previousStartsAt, professionalName: "Ana" });
  assert.equal(
    text.message,
    "Maria alterou o agendamento de Corte de sex, 08/01 às 14:30 (profissional: João → Ana).",
  );
});

test("sem nome do cliente usa 'O cliente'", () => {
  const text = alerts.describe({ ...base, clientName: "  " });
  assert.match(text.message, /^O cliente remarcou/);
  assert.equal(text.pushBody, "Corte · agora sáb, 09/01 às 09:00");
});

test("push de remarcação usa canal próprio e abre o agendamento", () => {
  const message = push.buildFcmMessage({
    type: "appointment_rescheduled",
    key: "appointment_rescheduled:88:2",
    title: "Agendamento remarcado pelo cliente",
    body: "Maria",
    companyId: 25,
    orderId: 123,
    appointmentId: 88,
    route: "/agenda/88",
  });
  assert.equal(message.android.notification.channel_id, "arb_appointment_changes_v2");
  assert.equal(message.data.type, "appointment_rescheduled");
  assert.equal(message.data.route, "/agenda/88");
  assert.equal(message.data.appointment_id, "88");
});
