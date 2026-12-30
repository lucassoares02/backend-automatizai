const test = require("node:test");
const assert = require("node:assert/strict");
const vars = require("../helpers/messageVariables");
const releases = require("../services/releasesService");

test("renderMessage troca variáveis e preserva quebras de linha", () => {
  const out = vars.renderMessage("Olá {cliente}!\n\nPeça em {link}", { cliente: "Ana", link: "https://x" });
  assert.equal(out, "Olá Ana!\n\nPeça em https://x");
});

test("renderMessage some com variável vazia sem deixar espaço sobrando", () => {
  assert.equal(vars.renderMessage("Olá {cliente}! Tudo bem?", { cliente: "" }), "Olá! Tudo bem?");
  assert.equal(vars.renderMessage("{primeiro_nome}, aproveite", { primeiro_nome: "" }), "aproveite");
  assert.equal(vars.renderMessage("Oi {desconhecida}", {}), "Oi {desconhecida}");
  assert.equal(vars.renderMessage(null, {}), null);
});

test("variáveis do cliente da campanha usam o primeiro nome", () => {
  assert.deepEqual(vars.campaignClientVars({ name: "  Maria  Souza " }), { cliente: "Maria  Souza", primeiro_nome: "Maria" });
});

test("aviso da release preenche {titulo}, {data} e {link}", () => {
  const body = releases.buildCustomerNoticePayload({
    id: 1,
    title: "Novidade",
    description: "{titulo} chegou em {data}. Veja em {link}",
    released_at: "2026-12-30T15:00:00Z",
  });
  assert.equal(body.release.description, "Novidade chegou em 30/12/2026. Veja em https://dash.arbian.com.br");
});
