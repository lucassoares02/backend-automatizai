const test = require("node:test");
const assert = require("node:assert/strict");

const pool = require("../db");
const service = require("../services/companiessssService");

// "Criar empresa" do admin (POST /companiessss): sem id (a sequence gera),
// grava o business_segment e NÃO cria vínculo em user_companies.
test("create sem id deixa o banco gerar o id, grava segmento e não vincula usuário", async (t) => {
  const calls = [];
  t.mock.method(pool, "query", async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes("information_schema.columns")) return { rows: [{ 1: 1 }], rowCount: 1 };
    if (sql.startsWith("SELECT 1 FROM companies WHERE slug")) return { rows: [] };
    if (sql.includes("INSERT INTO companies")) return { rows: [{ id: 77, name: params[0] }] };
    return { rows: [] };
  });

  const created = await service.create({
    name: "Loja Nova",
    description: "desc",
    phone: "5511999999999",
    business_segment: "servicos",
  });

  assert.equal(created.id, 77);
  const insert = calls.find((c) => c.sql.includes("INSERT INTO companies"));
  assert.ok(insert, "deve inserir a empresa");
  assert.doesNotMatch(insert.sql, /\(id,|, id[,)]/);
  assert.match(insert.sql, /business_segment/);
  assert.ok(insert.params.includes("servicos"));
  assert.equal(calls.some((c) => c.sql.includes("user_companies")), false);
});
