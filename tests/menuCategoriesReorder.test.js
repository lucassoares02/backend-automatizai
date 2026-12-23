const test = require("node:test");
const assert = require("node:assert/strict");
const service = require("../services/menu_categoriesService");

const fakeDb = (handlers) => {
  const calls = [];
  return {
    calls,
    query: async (sql, params) => {
      calls.push([sql, params]);
      for (const [match, reply] of handlers) {
        if (sql.includes(match)) return typeof reply === "function" ? reply(params) : reply;
      }
      throw new Error(`SQL inesperado: ${sql}`);
    },
  };
};

const owned = (ids) => ["SELECT id FROM menu_categories", { rows: ids.map((id) => ({ id })) }];

test("reordena na ordem enviada e devolve a lista ativa", async () => {
  const list = [{ id: 3 }, { id: 1 }, { id: 2 }];
  const db = fakeDb([
    owned([1, 2, 3]),
    ["UPDATE menu_categories", { rowCount: 3 }],
    ["COALESCE(active, true)", { rows: list }],
  ]);
  const out = await service.reorder(7, ["3", 1, 2], db);
  assert.deepEqual(out, list);
  const update = db.calls.find(([sql]) => sql.includes("UPDATE menu_categories"));
  assert.deepEqual(update[1], [7, [3, 1, 2]]);
  assert.match(update[0], /mc\.company_id = \$1/);
});

test("recusa categoria de outra empresa sem gravar", async () => {
  const db = fakeDb([owned([1, 2])]);
  await assert.rejects(service.reorder(7, [1, 2, 99], db), { statusCode: 400 });
  assert.ok(!db.calls.some(([sql]) => sql.includes("UPDATE")));
});

test("recusa lista vazia, inválida ou com repetidos", async () => {
  const db = fakeDb([]);
  await assert.rejects(service.reorder(7, [], db), { statusCode: 400 });
  await assert.rejects(service.reorder(7, undefined, db), { statusCode: 400 });
  await assert.rejects(service.reorder(7, [1, "x"], db), { statusCode: 400 });
  await assert.rejects(service.reorder(7, [1, 1], db), { statusCode: 400 });
  assert.equal(db.calls.length, 0);
});
