const test = require("node:test");
const assert = require("node:assert/strict");
const service = require("../services/adminCompaniesOverviewService");
const routes = require("../src/routes");
const { requireSystemAdminUser } = require("../src/middlewares/authorize");

// Banco falso: responde por trecho de SQL e registra as chamadas.
const fakeDb = (handlers) => {
  const calls = [];
  return {
    calls,
    query: async (sql, params) => {
      calls.push([sql, params]);
      for (const [match, reply] of handlers) {
        if (sql.includes(match)) return typeof reply === "function" ? reply(params) : reply;
      }
      return { rows: [] };
    },
  };
};

test("rotas /admin/companies/*/overview exigem admin do sistema autenticado por usuário", () => {
  const layers = routes.stack.filter((l) => /^\/admin\/companies.*overview$/.test(l.route?.path || ""));
  assert.equal(layers.length, 2);
  for (const layer of layers) {
    const handles = layer.route.stack.map((s) => s.handle);
    assert.ok(handles.includes(requireSystemAdminUser), layer.route.path);
  }
});

test("período: vazio = histórico; parcial, inválido ou invertido é recusado", () => {
  assert.deepEqual(service.normalizeRange(undefined, undefined), { from: null, to: null });
  assert.deepEqual(service.normalizeRange("2026-12-01", "2026-12-25"), { from: "2026-12-01", to: "2026-12-25" });
  for (const [f, t] of [["2026-12-01", undefined], ["2026-02-30", "2026-03-01"], ["2026-12-25", "2026-12-01"], ["x", "y"]]) {
    assert.throws(() => service.normalizeRange(f, t), { code: "INVALID_RANGE" });
  }
});

test("lista soma totais, calcula ticket médio e exclui cancelado/aguardando pagamento do faturamento", async () => {
  const db = fakeDb([
    ["WITH period AS", {
      rows: [
        { id: 1, name: "A", status: true, orders: 4, revenue: 200, online_revenue: 50, cancelled: 1, awaiting_payment: 2, total_all: 7, users_count: 1 },
        { id: 2, name: "B", active: false, orders: 0, revenue: 0, online_revenue: 0, cancelled: 0, awaiting_payment: 0, total_all: 0, users_count: 0 },
      ],
    }],
  ]);
  const out = await service.listCompanies({ from: "2026-12-01", to: "2026-12-25" }, db);
  const [sql, params] = db.calls[0];
  assert.match(sql, /NOT IN \(6, 7, 10\)/);
  assert.match(sql, /BETWEEN \$1::date AND \$2::date/);
  assert.deepEqual(params, ["2026-12-01", "2026-12-25"]);
  assert.equal(out.companies[0].avg_ticket, 50);
  assert.equal(out.companies[1].avg_ticket, 0);
  assert.equal(out.companies[1].active, false);
  assert.deepEqual(
    { ...out.totals },
    { companies: 2, companies_with_orders: 1, orders: 4, revenue: 200, online_revenue: 50, cancelled: 1, awaiting_payment: 2, avg_ticket: 50 },
  );
});

test("lista sem período não filtra por data", async () => {
  const db = fakeDb([["WITH period AS", { rows: [] }]]);
  await service.listCompanies({}, db);
  const [sql, params] = db.calls[0];
  assert.doesNotMatch(sql, /BETWEEN/);
  assert.deepEqual(params, []);
});

test("detalhe de empresa inexistente lança STORE_NOT_FOUND sem outras consultas", async () => {
  const db = fakeDb([["FROM companies WHERE id", { rows: [] }]]);
  await assert.rejects(service.getCompanyDetail(9, {}, db), { code: "STORE_NOT_FOUND" });
  assert.equal(db.calls.length, 1);
});

test("detalhe monta resumo e usa série diária com período e mensal sem período", async () => {
  const handlers = [
    ["FROM companies WHERE id", { rows: [{ id: 7, name: "Loja", status: null }] }],
    ["AS awaiting_payment_amount", { rows: [{ orders: 2, revenue: 100, online_revenue: 30, cancelled: 1, total_all: 4 }] }],
  ];
  let db = fakeDb(handlers);
  const out = await service.getCompanyDetail(7, { from: "2026-12-01", to: "2026-12-07" }, db);
  assert.equal(out.chart_granularity, "day");
  assert.ok(db.calls.some(([sql]) => sql.includes("generate_series($2::date, $3::date")));
  assert.equal(out.company.active, true);
  assert.equal(out.summary.avg_ticket, 50);
  assert.equal(out.summary.offline_revenue, 70);
  assert.equal(out.summary.cancellation_rate, 25);
  for (const [, params] of db.calls.slice(1)) assert.equal(params[0], 7);

  db = fakeDb(handlers);
  const all = await service.getCompanyDetail(7, {}, db);
  assert.equal(all.chart_granularity, "month");
  assert.ok(!db.calls.some(([sql]) => sql.includes("generate_series")));
});
