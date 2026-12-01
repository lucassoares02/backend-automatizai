const test = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../db");

// Banco falso: colunas novas existem e a loja guarda { pix, card } em memória.
let columnsMigrated = true;
let row;
let updates;

pool.query = async (sql, params = []) => {
  if (sql.includes("information_schema.columns")) {
    return columnsMigrated ? { rows: [{}], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  if (sql.includes("UPDATE companies")) {
    updates.push(params);
    row = { pix: params[1], card: params[2] };
    return { rows: [row], rowCount: 1 };
  }
  if (sql.includes("pagarme_pix_enabled AS pix")) return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
  return { rows: [], rowCount: 0 };
};

const service = require("../services/pagarmeAcceptedMethodsService");

const reset = (r = { pix: true, card: true }) => {
  row = r;
  updates = [];
  columnsMigrated = true;
};

test("sem configuração salva, Pix e cartão valem como aceitos", async () => {
  reset(undefined);
  assert.deepEqual(await service.getAcceptedMethods(1), { pix: true, card: true });
});

test("só Pix ativo: cartão é recusado com 409 e Pix passa", async () => {
  reset({ pix: true, card: false });
  await service.assertMethodAccepted(1, "pix");
  await assert.rejects(service.assertMethodAccepted(1, "card"), (e) => e.status === 409 && e.code === "online_method_disabled");
});

test("só cartão ativo: Pix é recusado", async () => {
  reset({ pix: false, card: true });
  await assert.rejects(service.assertMethodAccepted(1, "pix"), (e) => e.status === 409);
  await service.assertMethodAccepted(1, "card");
});

test("novo pedido sem escolha usa o único método aceito", async () => {
  reset({ pix: true, card: false });
  assert.equal(await service.resolveOnlineMethod(1, undefined), "pix");
  reset({ pix: false, card: true });
  assert.equal(await service.resolveOnlineMethod(1, null), "card");
  reset({ pix: true, card: true });
  assert.equal(await service.resolveOnlineMethod(1, undefined), null);
  assert.equal(await service.resolveOnlineMethod(1, "card"), "card");
});

test("novo pedido com método desativado é recusado", async () => {
  reset({ pix: false, card: true });
  await assert.rejects(service.resolveOnlineMethod(1, "pix"), (e) => e.status === 409);
});

test("salvar exige ao menos um método e grava a escolha", async () => {
  reset();
  await assert.rejects(service.updateSettings(1, { pix: false, card: false }), (e) => e.status === 400);
  await assert.rejects(service.updateSettings(1, { pix: "sim", card: true }), (e) => e.status === 400);
  const saved = await service.updateSettings(1, { pix: false, card: true });
  assert.deepEqual(saved, { pix: false, card: true, configurable: true });
  assert.deepEqual(updates[0], [1, false, true]);
});

test("dado inconsistente (os dois desligados) não some com o pagamento online", () => {
  assert.deepEqual(service._testing.normalize({ pix: false, card: false }), { pix: true, card: true });
});
