const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const service = require("../services/releasesService");
const routes = require("../src/routes");
const { requireSystemAdminUser } = require("../src/middlewares/authorize");

const fakeDb = (handlers) => {
  const calls = [];
  return {
    calls,
    query: async (sql, params) => {
      calls.push([sql, params]);
      for (const [match, reply] of handlers) {
        if (sql.includes(match)) {
          if (reply instanceof Error) throw reply;
          return typeof reply === "function" ? reply(params) : reply;
        }
      }
      throw new Error(`SQL inesperado: ${sql}`);
    },
  };
};

const writeManifest = (content) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "releases-")), "releases.json");
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
};

test("todas as rotas /admin/releases exigem admin do sistema autenticado por usuário", () => {
  const layers = routes.stack.filter((l) => l.route?.path?.startsWith("/admin/releases"));
  assert.equal(layers.length, 6);
  for (const layer of layers) {
    const handles = layer.route.stack.map((s) => s.handle);
    assert.ok(handles.includes(requireSystemAdminUser), layer.route.path);
  }
});

test("o releases.json versionado é válido e tem keys únicas", () => {
  const raw = JSON.parse(fs.readFileSync(service.MANIFEST_PATH, "utf8"));
  const entries = service.readManifest();
  assert.ok(entries.length > 0);
  assert.equal(entries.length, raw.length, "toda entrada do releases.json precisa ser válida");
});

test("manifesto ignora entradas inválidas ou repetidas e mantém as válidas", () => {
  const file = writeManifest([
    { key: "2026-12-15-ok", title: "  Novo recurso ", description: "Detalhes", scopes: ["Portal", "portal", "api"], released_at: "2026-12-15" },
    { key: "2026-12-15-ok", title: "Repetida", description: "x" },
    { key: "X", title: "Key inválida", description: "x" },
    { key: "2026-12-15-sem-titulo", title: "", description: "x" },
    { key: "2026-12-15-data-ruim", title: "t", description: "d", released_at: "ontem" },
  ]);
  const entries = service.readManifest(file);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].title, "Novo recurso");
  assert.deepEqual(entries[0].scopes, ["portal", "api"]);
  assert.equal(entries[0].released_at.toISOString().slice(0, 10), "2026-12-15");
});

test("manifesto ausente não quebra a importação", () => {
  assert.deepEqual(service.readManifest(path.join(os.tmpdir(), "nao-existe-releases.json")), []);
});

test("importação usa ON CONFLICT e conta só as novas", async () => {
  let n = 0;
  const db = fakeDb([["INSERT INTO releases", () => ({ rows: n++ === 0 ? [{ id: 1 }] : [] })]]);
  const entries = [
    { key: "a-1", title: "A", description: "a", scopes: [], released_at: null },
    { key: "b-2", title: "B", description: "b", scopes: [], released_at: null },
  ];
  const out = await service.syncFromManifest({ db, entries });
  assert.deepEqual(out, { total: 2, inserted: 1 });
  assert.ok(db.calls.every(([sql]) => sql.includes("ON CONFLICT (source_key) WHERE source_key IS NOT NULL DO NOTHING")));
  assert.equal(db.calls[0][1][4], "a-1");
});

test("listagem sem a tabela responde TABLE_MISSING e tenta importar de novo depois", async () => {
  service._resetSyncForTests();
  const missing = Object.assign(new Error("relation \"releases\" does not exist"), { code: "42P01" });
  const db = fakeDb([["INSERT INTO releases", missing], ["FROM releases", missing]]);
  await assert.rejects(service.list(db), { code: "TABLE_MISSING" });

  const ok = fakeDb([
    ["INSERT INTO releases", { rows: [] }],
    ["FROM releases", { rows: [{ id: 1, title: "A" }] }],
  ]);
  const rows = await service.list(ok);
  assert.deepEqual(rows, [{ id: 1, title: "A", image_url: null, image_urls: [] }]);
  assert.ok(ok.calls.some(([sql]) => sql.includes("INSERT INTO releases")), "deve reimportar após a falha");
  assert.ok(ok.calls.some(([sql]) => sql.includes("deleted_at IS NULL")));
  service._resetSyncForTests();
});

test("criação valida título, descrição e URL da imagem", async () => {
  await assert.rejects(service.create({ title: "", description: "d" }, 1, fakeDb([])), { code: "INVALID_TITLE" });
  await assert.rejects(service.create({ title: "t", description: " " }, 1, fakeDb([])), { code: "INVALID_DESCRIPTION" });
  await assert.rejects(
    service.create({ title: "t", description: "d", image_url: "javascript:alert(1)" }, 1, fakeDb([])),
    { code: "INVALID_IMAGE" },
  );

  const db = fakeDb([
    ["INSERT INTO releases", { rows: [{ id: 9 }] }],
    ["FROM releases", { rows: [{ id: 9, source: "manual" }] }],
  ]);
  const out = await service.create({ title: "T", description: "D", image_url: "https://files.x/r.png" }, 3, db);
  assert.equal(out.id, 9);
  const insert = db.calls.find(([sql]) => sql.includes("INSERT INTO releases"));
  assert.deepEqual(insert[1], ["T", "D", "https://files.x/r.png", [], null, 3]);
});

test("edição altera só os campos enviados e permite remover a foto", async () => {
  const db = fakeDb([
    ["UPDATE releases", { rows: [{ id: 4 }] }],
    ["FROM releases", { rows: [{ id: 4 }] }],
  ]);
  await service.update(4, { image_url: null }, db);
  const [sql, params] = db.calls.find(([s]) => s.includes("UPDATE releases"));
  assert.match(sql, /SET image_url = \$1, updated_at = now\(\)/);
  assert.deepEqual(params, [null, 4]);

  await assert.rejects(service.update(4, {}, fakeDb([])), { code: "NOTHING_TO_UPDATE" });
  await assert.rejects(
    service.update(5, { title: "x" }, fakeDb([["UPDATE releases", { rows: [] }]])),
    { code: "NOT_FOUND" },
  );
});

test("exclusão é lógica (deleted_at) para a release automática não voltar", async () => {
  const db = fakeDb([["UPDATE releases SET deleted_at", { rows: [{ id: 2 }] }]]);
  await service.remove(2, db);
  assert.equal(db.calls.length, 1);
  await assert.rejects(service.remove(3, fakeDb([["UPDATE releases SET deleted_at", { rows: [] }]])), { code: "NOT_FOUND" });
});

test("envio aos clientes chama o webhook com os dados e imagem da release", async () => {
  const prevUser = process.env.WEBHOOK_N8N_USER;
  const prevPass = process.env.WEBHOOK_N8N_PASS;
  process.env.WEBHOOK_N8N_USER = "campaign-user";
  process.env.WEBHOOK_N8N_PASS = "campaign-pass";
  try {
  const db = fakeDb([[
    "FROM releases",
    { rows: [{ id: 7, title: "Novidade", description: "Detalhes", image_url: "https://cdn.test/release.png", scopes: ["portal"], released_at: "2026-12-22" }] },
  ]]);
  let request;
  const result = await service.sendToCustomers(7, {
    db,
    fetcher: async (url, options) => {
      request = { url, options };
      return { ok: true, status: 200 };
    },
  });
  assert.deepEqual(result, { sent: true, releaseId: 7 });
  assert.equal(request.url, "https://n8n.arbian.com.br/webhook/avisos-clientes");
  assert.equal(request.options.method, "POST");
  assert.equal(request.options.headers.Authorization, `Basic ${Buffer.from("campaign-user:campaign-pass").toString("base64")}`);
  assert.deepEqual(JSON.parse(request.options.body), {
    release: {
      id: 7,
      title: "Novidade",
      description: "Detalhes",
      image_url: "https://cdn.test/release.png",
      image_mimetype: "image/png",
      images: [{ url: "https://cdn.test/release.png", mimetype: "image/png" }],
    },
  });
  } finally {
    if (prevUser === undefined) delete process.env.WEBHOOK_N8N_USER; else process.env.WEBHOOK_N8N_USER = prevUser;
    if (prevPass === undefined) delete process.env.WEBHOOK_N8N_PASS; else process.env.WEBHOOK_N8N_PASS = prevPass;
  }
});

test("envio sem imagem manda image_url e image_mimetype nulos e usa Basic Auth do n8n", async () => {
  const prevUser = process.env.WEBHOOK_N8N_USER;
  const prevPass = process.env.WEBHOOK_N8N_PASS;
  process.env.WEBHOOK_N8N_USER = "u";
  process.env.WEBHOOK_N8N_PASS = "p";
  try {
    const db = fakeDb([[
      "FROM releases",
      { rows: [{ id: 8, title: "Sem foto", description: "Texto", image_url: null, scopes: [], released_at: null }] },
    ]]);
    let request;
    await service.sendToCustomers(8, {
      db,
      fetcher: async (url, options) => {
        request = options;
        return { ok: true, status: 200 };
      },
    });
    assert.equal(request.headers.Authorization, `Basic ${Buffer.from("u:p").toString("base64")}`);
    const body = JSON.parse(request.body);
    assert.deepEqual(Object.keys(body), ["release"]);
    assert.equal(body.release.image_urls, undefined);
    assert.deepEqual(body.release.images, []);
    assert.equal(body.release.image_url, null);
    assert.equal(body.release.image_mimetype, null);
  } finally {
    if (prevUser === undefined) delete process.env.WEBHOOK_N8N_USER; else process.env.WEBHOOK_N8N_USER = prevUser;
    if (prevPass === undefined) delete process.env.WEBHOOK_N8N_PASS; else process.env.WEBHOOK_N8N_PASS = prevPass;
  }
});

test("envio de release inexistente não chama o webhook", async () => {
  let called = false;
  await assert.rejects(
    service.sendToCustomers(99, {
      db: fakeDb([["FROM releases", { rows: [] }]]),
      fetcher: async () => { called = true; return { ok: true, status: 200 }; },
    }),
    { code: "NOT_FOUND" },
  );
  assert.equal(called, false);
});

test("envio sem credenciais configuradas não chama o webhook", async () => {
  const prevUser = process.env.WEBHOOK_N8N_USER;
  const prevPass = process.env.WEBHOOK_N8N_PASS;
  delete process.env.WEBHOOK_N8N_USER;
  delete process.env.WEBHOOK_N8N_PASS;
  let called = false;
  try {
    await assert.rejects(
      service.sendToCustomers(7, {
        db: fakeDb([[
          "FROM releases",
          { rows: [{ id: 7, title: "Novidade", description: "Detalhes", image_url: null }] },
        ]]),
        fetcher: async () => { called = true; return { ok: true, status: 200 }; },
      }),
      { status: 503 },
    );
    assert.equal(called, false);
  } finally {
    if (prevUser !== undefined) process.env.WEBHOOK_N8N_USER = prevUser;
    if (prevPass !== undefined) process.env.WEBHOOK_N8N_PASS = prevPass;
  }
});

test("coluna faltando (tabela desatualizada) responde SCHEMA_OUTDATED, não erro genérico", async () => {
  service._resetSyncForTests();
  const noColumn = Object.assign(new Error('column r.deleted_at does not exist'), { code: "42703" });
  const db = fakeDb([["INSERT INTO releases", { rows: [] }], ["FROM releases", noColumn]]);
  await assert.rejects(service.list(db), { code: "SCHEMA_OUTDATED" });
  service._resetSyncForTests();
});

test("erro do webhook repassa o motivo devolvido pelo n8n", async () => {
  const prevUser = process.env.WEBHOOK_N8N_USER;
  const prevPass = process.env.WEBHOOK_N8N_PASS;
  process.env.WEBHOOK_N8N_USER = "u";
  process.env.WEBHOOK_N8N_PASS = "p";
  try {
    const db = fakeDb([[
      "FROM releases",
      { rows: [{ id: 9, title: "X", description: "Y", image_url: null, scopes: [], released_at: null }] },
    ]]);
    await assert.rejects(
      service.sendToCustomers(9, {
        db,
        fetcher: async () => ({ ok: false, status: 500, text: async () => '{"message":"No Respond to Webhook node found in the workflow"}' }),
      }),
      { status: 502, message: "Webhook n8n respondeu 500: No Respond to Webhook node found in the workflow" },
    );
  } finally {
    if (prevUser === undefined) delete process.env.WEBHOOK_N8N_USER; else process.env.WEBHOOK_N8N_USER = prevUser;
    if (prevPass === undefined) delete process.env.WEBHOOK_N8N_PASS; else process.env.WEBHOOK_N8N_PASS = prevPass;
  }
});

// ─── Várias fotos (releases.image_urls) ─────────────────────────────────────

const withColumn = (handlers) =>
  fakeDb([["information_schema.columns", { rows: [{ "?column?": 1 }] }], ...handlers]);

test("image_urls valida URLs, remove repetidas e limita a quantidade", () => {
  const out = service.validateInput({
    title: "t",
    description: "d",
    image_urls: ["https://a/1.png", "https://a/2.jpg", "https://a/1.png", ""],
  });
  assert.deepEqual(out.image_urls, ["https://a/1.png", "https://a/2.jpg"]);
  assert.equal(out.image_url, "https://a/1.png");
  assert.throws(() => service.validateInput({ title: "t", description: "d", image_urls: ["http://a/1.png"] }), { code: "INVALID_IMAGE" });
  assert.throws(() => service.validateInput({ title: "t", description: "d", image_urls: "https://a/1.png" }), { code: "INVALID_IMAGE" });
  const many = Array.from({ length: service.IMAGES_MAX + 1 }, (_, i) => `https://a/${i}.png`);
  assert.throws(() => service.validateInput({ title: "t", description: "d", image_urls: many }), { code: "INVALID_IMAGE" });
  assert.deepEqual(service.validateInput({ image_urls: [] }, { partial: true }), { image_urls: [], image_url: null });
});

test("criação grava image_urls e a 1ª foto como image_url quando a coluna existe", async () => {
  service._resetSyncForTests();
  const row = { id: 5, title: "T", description: "D", image_url: "https://a/1.png", image_urls: ["https://a/1.png", "https://a/2.png"] };
  const db = withColumn([
    ["INSERT INTO releases", { rows: [{ id: 5 }] }],
    ["FROM releases", { rows: [row] }],
  ]);
  const out = await service.create({ title: "T", description: "D", image_urls: ["https://a/1.png", "https://a/2.png"] }, 3, db);
  const [sql, params] = db.calls.find(([q]) => q.includes("INSERT INTO releases"));
  assert.match(sql, /image_urls\)/);
  assert.equal(params[2], "https://a/1.png");
  assert.deepEqual(params[6], ["https://a/1.png", "https://a/2.png"]);
  assert.deepEqual(out.image_urls, ["https://a/1.png", "https://a/2.png"]);
  service._resetSyncForTests();
});

test("sem a coluna image_urls: 1 foto funciona e várias respondem SCHEMA_OUTDATED", async () => {
  service._resetSyncForTests();
  const db = fakeDb([
    ["information_schema.columns", { rows: [] }],
    ["UPDATE releases", { rows: [{ id: 4 }] }],
    ["FROM releases", { rows: [{ id: 4, title: "T", description: "D", image_url: "https://a/1.png" }] }],
  ]);
  const out = await service.update(4, { image_urls: ["https://a/1.png"] }, db);
  const [sql] = db.calls.find(([q]) => q.includes("UPDATE releases"));
  assert.match(sql, /SET image_url = \$1, updated_at = now\(\)/);
  assert.deepEqual(out.image_urls, ["https://a/1.png"]);
  await assert.rejects(
    service.update(4, { image_urls: ["https://a/1.png", "https://a/2.png"] }, db),
    { code: "SCHEMA_OUTDATED" },
  );
  service._resetSyncForTests();
});

test("aviso aos clientes manda todas as fotos só dentro de release", () => {
  const body = service.buildCustomerNoticePayload({
    id: 1,
    title: "T",
    description: "D",
    image_url: "https://a/1.png",
    image_urls: ["https://a/1.png", "https://a/2.jpg", "https://a/3.webp"],
  });
  assert.equal(body.release.image_url, "https://a/1.png");
  assert.equal(body.release.image_mimetype, "image/png");
  assert.deepEqual(Object.keys(body), ["release"]);
  assert.equal(body.release.image_urls, undefined);
  assert.deepEqual(body.release.images.map((i) => i.url), ["https://a/1.png", "https://a/2.jpg", "https://a/3.webp"]);
  assert.equal(body.release.images[1].mimetype, "image/jpeg");
});
