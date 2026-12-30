const test = require("node:test");
const assert = require("node:assert/strict");
const service = require("../services/clientsService");
const overview = require("../services/adminCompaniesOverviewService");
const routes = require("../src/routes");
const { authorizeCompanyParam } = require("../src/middlewares/authorize");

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

test("rota GET /clients/company/:id/map existe e é autenticada", () => {
  const layer = routes.stack.find((l) => l.route?.path === "/clients/company/:id/map" && l.route.methods.get);
  assert.ok(layer);
  assert.ok(layer.route.stack.length >= 3);
  assert.equal(typeof authorizeCompanyParam, "function");
});

test("mapa de clientes: só coordenadas válidas, respeita busca/filtro e devolve a loja", async () => {
  const db = fakeDb([
    ["FROM user_addresses", {
      rows: [
        { id: 1, name: "Ana", phone: "27999", total_orders: 3, total_spent: 90, latitude: -20.19, longitude: -40.26, street: "Rua A", number: "10", city: "Serra", state: "ES" },
        { id: 2, name: "Zero", latitude: 0, longitude: 0 },
        { id: 3, name: "Inválido", latitude: 200, longitude: -40 },
      ],
    }],
    ["FROM company_addresses", { rows: [{ name: "Loja", latitude: -20.2, longitude: -40.3 }] }],
  ]);
  const out = await service.findMapPoints(7, " ana ", "recurring", db);
  const [sql, params] = db.calls[0];
  assert.deepEqual(params, [7, "%ana%"]);
  assert.match(sql, /total_orders, 0\) > 1/);
  assert.match(sql, /deleted_at IS NULL/);
  assert.equal(out.clients.length, 1);
  assert.equal(out.clients[0].address.street, "Rua A");
  assert.equal(out.clients[0].total_spent, 90);
  assert.deepEqual(out.store, { name: "Loja", latitude: -20.2, longitude: -40.3 });
});

test("mapa de clientes: loja sem coordenadas vira null", async () => {
  const db = fakeDb([["FROM company_addresses", { rows: [{ name: "Loja", latitude: null, longitude: null }] }]]);
  const out = await service.findMapPoints(7, "", "all", db);
  assert.equal(out.store, null);
  assert.deepEqual(out.clients, []);
});

test("visão geral de empresas inclui a localização do endereço principal", async () => {
  const db = fakeDb([
    ["WITH period AS", {
      rows: [
        { id: 1, name: "A", orders: 0, revenue: 0, latitude: "-20.1", longitude: "-40.2", city: "Serra", state: "ES" },
        { id: 2, name: "B", orders: 0, revenue: 0, latitude: null, longitude: null },
      ],
    }],
  ]);
  const out = await overview.listCompanies({}, db);
  assert.match(db.calls[0][0], /company_addresses/);
  assert.deepEqual(out.companies[0].location, {
    latitude: -20.1, longitude: -40.2, street: null, number: null, neighborhood: null, city: "Serra", state: "ES",
  });
  assert.equal(out.companies[1].location, null);
});
