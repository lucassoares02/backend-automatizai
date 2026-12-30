const test = require("node:test");
const assert = require("node:assert/strict");
const bookingService = require("../services/bookingService");

const { customerRules } = bookingService._internal;
const startsAt = new Date("2027-01-10T15:00:00Z");
const appointment = { status: "confirmed", starts_at: startsAt.toISOString(), menu_item_id: 7 };
const company = { cancelWindow: 24 };
const hoursBefore = (h) => new Date(startsAt.getTime() - h * 3600000);

test("cliente reagenda até 2h antes, mesmo fora do prazo de cancelamento", () => {
  const rules = customerRules(appointment, company, 2, hoursBefore(3));
  assert.equal(rules.can_cancel, false);
  assert.equal(rules.can_reschedule, true);
  assert.equal(rules.reschedule_min_hours, 2);
  assert.equal(rules.reschedule_deadline, hoursBefore(2).toISOString());
});

test("menos de 2h antes não permite reagendar", () => {
  const rules = customerRules(appointment, company, 2, hoursBefore(1.5));
  assert.equal(rules.can_reschedule, false);
});

test("pedido cancelado ou agendamento sem serviço não reagenda", () => {
  assert.equal(customerRules(appointment, company, 6, hoursBefore(5)).can_reschedule, false);
  assert.equal(
    customerRules({ ...appointment, menu_item_id: null }, company, 2, hoursBefore(5)).can_reschedule,
    false,
  );
});
