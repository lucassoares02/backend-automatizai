const test = require("node:test");
const assert = require("node:assert/strict");

process.env.URL_N8N = "https://n8n.exemplo.test/api/v1/";
process.env.WEBHOOK_N8N_USER = "usuario";
process.env.WEBHOOK_N8N_PASS = "senha";
const { forwardConnectionUpdate } = require("../services/connectionAlertService");

const withFetch = async (handler, fn) => {
  const original = global.fetch;
  global.fetch = handler;
  try {
    await fn();
  } finally {
    global.fetch = original;
  }
};

test("queda do WhatsApp é repassada ao n8n com autenticação", async () => {
  const calls = [];
  await withFetch(async (url, options) => { calls.push({ url, options }); return { ok: true }; }, async () => {
    assert.equal(await forwardConnectionUpdate("loja-1", { state: "close", statusReason: 401 }), true);
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://n8n.exemplo.test/webhook/whatsapp-conexao");
  assert.equal(calls[0].options.headers.Authorization, `Basic ${Buffer.from("usuario:senha").toString("base64")}`);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    event: "connection.update", instance: "loja-1", data: { state: "close", statusReason: 401 },
  });
});

test("estado intermediário não é repassado", async () => {
  await withFetch(async () => assert.fail("não deveria chamar o n8n"), async () => {
    assert.equal(await forwardConnectionUpdate("loja-1", { state: "connecting" }), false);
  });
});

test("falha do n8n tenta de novo e nunca lança", async () => {
  let calls = 0;
  await withFetch(async () => { calls++; return { ok: false, status: 503 }; }, async () => {
    assert.equal(await forwardConnectionUpdate("loja-1", { state: "open" }, { retryDelays: [1, 1] }), false);
  });
  assert.equal(calls, 3);
});

test("erro de rede também é tratado sem lançar", async () => {
  let calls = 0;
  await withFetch(async () => { calls++; throw new Error("ECONNREFUSED"); }, async () => {
    assert.equal(await forwardConnectionUpdate("loja-1", { state: "refused" }, { retryDelays: [1] }), false);
  });
  assert.equal(calls, 2);
});

test("sem credenciais no ambiente não chama o n8n", async () => {
  const user = process.env.WEBHOOK_N8N_USER;
  delete process.env.WEBHOOK_N8N_USER;
  try {
    await withFetch(async () => assert.fail("não deveria chamar o n8n"), async () => {
      assert.equal(await forwardConnectionUpdate("loja-1", { state: "close" }), false);
    });
  } finally {
    process.env.WEBHOOK_N8N_USER = user;
  }
});
