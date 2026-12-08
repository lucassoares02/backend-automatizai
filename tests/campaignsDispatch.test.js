const test = require("node:test");
const assert = require("node:assert/strict");
const pool = require("../db");
const service = require("../services/campaignsService");
const scheduler = require("../services/campaignSchedulerService");
const controller = require("../controllers/campaignsController");

// Banco em memória: só o necessário para o fluxo de disparo. O UPDATE com
// `status = ANY(...)` é avaliado de forma síncrona, como a linha travada no
// Postgres — quem chega depois já vê 'running'.
let campaigns;
let webhookCalls;
let webhookBehavior;
let queries;

const originalQuery = pool.query;
const originalConnect = pool.connect;
const originalFetch = global.fetch;

const respond = async (sql, params = []) => {
  queries.push({ sql, params });
  if (/SET status = 'running'/.test(sql)) {
    const row = campaigns.get(Number(params[0]));
    if (row && params[1].includes(row.status)) {
      row.status = "running";
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }
  if (/SELECT status FROM campaigns WHERE id = \$1/.test(sql)) {
    const row = campaigns.get(Number(params[0]));
    return { rows: row ? [{ status: row.status }] : [], rowCount: row ? 1 : 0 };
  }
  if (/FROM campaigns ca JOIN companies comp/.test(sql)) {
    const row = campaigns.get(Number(params[0]));
    return { rows: row ? [{ ...row, company_name: "Loja" }] : [], rowCount: row ? 1 : 0 };
  }
  if (/FROM campaign_clients cc JOIN clients c/.test(sql)) {
    return { rows: [{ campaign_client_id: 1, client_id: 10, name: "Ana", phone: "11999990000" }], rowCount: 1 };
  }
  if (/SET status = 'sent'/.test(sql)) {
    campaigns.get(Number(params[0])).status = "sent";
    return { rows: [], rowCount: 1 };
  }
  if (/SET status = 'failed'/.test(sql)) {
    const row = campaigns.get(Number(params[0]));
    if (row.status === "running") row.status = "failed";
    return { rows: [], rowCount: 1 };
  }
  if (/SELECT \* FROM campaigns WHERE id = \$1 AND company_id = \$2/.test(sql)) {
    const row = campaigns.get(Number(params[0]));
    return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
  }
  return { rows: [], rowCount: 0 };
};

const reset = (status = "scheduled") => {
  campaigns = new Map([
    [
      7,
      {
        id: 7,
        company_id: 3,
        title: "Promo",
        audience_type: "selected",
        schedule_type: "scheduled",
        scheduled_date: "2026-12-01",
        period: "morning",
        status,
      },
    ],
  ]);
  webhookCalls = [];
  webhookBehavior = "ok";
  queries = [];
};

pool.query = respond;
pool.connect = async () => ({ query: respond, release() {} });
global.fetch = async (url, init) => {
  webhookCalls.push(JSON.parse(init.body));
  // Simula a latência do n8n para as chamadas concorrentes se sobreporem.
  await new Promise((r) => setTimeout(r, 5));
  if (webhookBehavior === "fail") return { ok: false, status: 500, text: async () => "erro" };
  return { ok: true, status: 200, text: async () => "" };
};

test.after(() => {
  pool.query = originalQuery;
  pool.connect = originalConnect;
  global.fetch = originalFetch;
});

const fakeRes = () => {
  const res = { statusCode: null, body: null };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
};

test("disparos concorrentes (manual + cron + outro aparelho) enviam uma única vez", async () => {
  reset("scheduled");
  const results = await Promise.allSettled([
    service.dispatchCampaign(7),
    service.dispatchCampaign(7, { allowedStatuses: ["scheduled"] }),
    service.startDispatch(7, { expectedStatus: "scheduled" }).then(async (r) => {
      await r.done;
      return r;
    }),
  ]);
  assert.equal(webhookCalls.length, 1);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(rejected.length, 2);
  for (const r of rejected) assert.equal(r.reason.status, 409);
  assert.equal(campaigns.get(7).status, "sent");
});

test("POST /dispatch duplo (toque duplo) gera um envio e um 409 com mensagem em PT-BR", async () => {
  reset("scheduled");
  const first = fakeRes();
  const second = fakeRes();
  await Promise.all([
    controller.dispatch({ params: { id: "7" }, query: {}, body: {} }, first),
    controller.dispatch({ params: { id: "7" }, query: {}, body: {} }, second),
  ]);
  const codes = [first.statusCode, second.statusCode].sort();
  assert.deepEqual(codes, [202, 409]);
  const ok = first.statusCode === 202 ? first : second;
  const conflict = first.statusCode === 409 ? first : second;
  assert.deepEqual(ok.body, { id: 7, status: "running", clients_count: 1 });
  assert.match(conflict.body.error, /já está sendo enviada/);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(webhookCalls.length, 1);
  assert.equal(campaigns.get(7).status, "sent");
});

test("responde 202 antes do n8n concluir; falha no n8n vira 'failed'", async () => {
  reset("failed");
  webhookBehavior = "fail";
  const res = fakeRes();
  await controller.dispatch({ params: { id: "7" }, query: {}, body: {} }, res);
  assert.equal(res.statusCode, 202);
  assert.equal(campaigns.get(7).status, "running");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(campaigns.get(7).status, "failed");
  assert.equal(webhookCalls.length, 1);
});

test("409 quando o status não permite: 'running' nunca é disparada de novo", async () => {
  reset("running");
  await assert.rejects(service.startDispatch(7), (err) => err.status === 409 && /já está sendo enviada/.test(err.message));
  assert.equal(webhookCalls.length, 0);
});

test("409 quando expected_status não confere (tela desatualizada)", async () => {
  reset("sent");
  const res = fakeRes();
  await controller.dispatch({ params: { id: "7" }, query: { expected_status: "scheduled" }, body: {} }, res);
  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /já foi enviada/);
  assert.equal(webhookCalls.length, 0);
  assert.equal(campaigns.get(7).status, "sent");
});

test("reenvio de campanha 'sent' continua aceito (compatível) e com expected_status=sent", async () => {
  reset("sent");
  const res = fakeRes();
  await controller.dispatch({ params: { id: "7" }, query: {}, body: { expected_status: "sent" } }, res);
  assert.equal(res.statusCode, 202);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(webhookCalls.length, 1);
});

test("expected_status inválido responde 400; campanha inexistente responde 404", async () => {
  reset("scheduled");
  const bad = fakeRes();
  await controller.dispatch({ params: { id: "7" }, query: { expected_status: "running" }, body: {} }, bad);
  assert.equal(bad.statusCode, 400);
  const missing = fakeRes();
  await controller.dispatch({ params: { id: "99" }, query: {}, body: {} }, missing);
  assert.equal(missing.statusCode, 404);
  assert.equal(webhookCalls.length, 0);
});

test("cron não dispara campanha que outro processo já disparou (só 'scheduled')", async () => {
  reset("sent");
  await assert.rejects(service.dispatchCampaign(7, { allowedStatuses: ["scheduled"] }), (err) => err.status === 409);
  reset("failed");
  await assert.rejects(service.dispatchCampaign(7, { allowedStatuses: ["scheduled"] }), (err) => err.status === 409);
  assert.equal(webhookCalls.length, 0);
});

test("cron ignora 409 sem derrubar o ciclo", async () => {
  reset("running");
  const originalFindDue = service.findDueCampaigns;
  service.findDueCampaigns = async () => [{ id: 7 }];
  try {
    await scheduler.runOnce();
  } finally {
    service.findDueCampaigns = originalFindDue;
  }
  assert.equal(webhookCalls.length, 0);
  assert.equal(campaigns.get(7).status, "running");
});

test("PATCH com schedule_type 'now' é rejeitado com 400 e não grava nada", async () => {
  reset("scheduled");
  await assert.rejects(
    service.update(7, 3, { title: "Promo", schedule_type: "now" }),
    (err) => err.status === 400 && /Disparar agora/.test(err.message),
  );
  assert.equal(queries.some((q) => /UPDATE campaigns SET/.test(q.sql)), false);
  assert.equal(webhookCalls.length, 0);
});

test("PATCH sem schedule_type em campanha legada 'now' também é rejeitado", async () => {
  reset("scheduled");
  campaigns.get(7).schedule_type = "now";
  campaigns.get(7).scheduled_date = null;
  await assert.rejects(service.update(7, 3, { title: "Promo" }), (err) => err.status === 400);
});

test("PATCH programado sem data é rejeitado com 400", async () => {
  reset("scheduled");
  campaigns.get(7).scheduled_date = null;
  await assert.rejects(
    service.update(7, 3, { title: "Promo", schedule_type: "scheduled" }),
    (err) => err.status === 400 && /Data é obrigatória/.test(err.message),
  );
});

test("PATCH programado com data continua funcionando", async () => {
  reset("scheduled");
  await service.update(7, 3, { title: "Promo", schedule_type: "scheduled", scheduled_date: "2026-12-10", period: "evening" });
  assert.equal(queries.some((q) => /UPDATE campaigns SET/.test(q.sql)), true);
});
