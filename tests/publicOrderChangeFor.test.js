// Troco no pagamento em dinheiro: valor opcional, precisa ser maior que o total.
const test = require("node:test");
const assert = require("node:assert/strict");
const { _parseChangeFor, _assertChangeForCoversTotal } = require("../services/publicService");

test("troco vazio ou zero significa sem troco", () => {
  assert.equal(_parseChangeFor(null), null);
  assert.equal(_parseChangeFor(""), null);
  assert.equal(_parseChangeFor(0), null);
});

test("aceita número ou texto com vírgula", () => {
  assert.equal(_parseChangeFor(50), 50);
  assert.equal(_parseChangeFor("50,5"), 50.5);
});

test("recusa valores inválidos", () => {
  assert.throws(() => _parseChangeFor("abc"), /troco inválido/);
  assert.throws(() => _parseChangeFor(-1), /troco inválido/);
  assert.throws(() => _parseChangeFor(1e9), /troco inválido/);
});

test("troco precisa ser maior que o total", () => {
  assert.doesNotThrow(() => _assertChangeForCoversTotal(50, 45.99));
  assert.doesNotThrow(() => _assertChangeForCoversTotal(null, 45.99));
  assert.throws(() => _assertChangeForCoversTotal(45.99, 45.99), /R\$ 45,99/);
  assert.throws(() => _assertChangeForCoversTotal(40, 1045.99), /R\$ 1\.045,99/);
});
