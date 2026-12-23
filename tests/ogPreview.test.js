const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const pool = require("../db");
const {
  DEFAULT_OG,
  buildOgValues,
  escapeHtml,
  normalizeHost,
  normalizePath,
  renderOgTemplate,
  resolveStoreKey,
} = require("../helpers/ogHtml");

const TEMPLATE = [
  "<title>__OG_TITLE__</title>",
  '<meta name="description" content="__OG_DESC__">',
  '<meta property="og:title" content="__OG_TITLE__">',
  '<meta property="og:url" content="__OG_URL__">',
  '<meta property="og:image" content="__OG_IMAGE__">',
].join("\n");

test("escapeHtml cobre texto e atributo", () => {
  assert.equal(escapeHtml(`<b>"Zé" & 'Cia'</b>`), "&lt;b&gt;&quot;Zé&quot; &amp; &#39;Cia&#39;&lt;/b&gt;");
});

test("resolveStoreKey: subdomínio, reservados e /order/<chave>", () => {
  assert.equal(resolveStoreKey("moncou.arbian.com.br", "/"), "moncou");
  assert.equal(resolveStoreKey("dash.arbian.com.br", "/"), null);
  assert.equal(resolveStoreKey("www.arbian.com.br", "/"), null);
  assert.equal(resolveStoreKey("arbian.com.br", "/"), null);
  assert.equal(resolveStoreKey("a.b.arbian.com.br", "/"), null);
  assert.equal(resolveStoreKey("evil.com", "/order/moncou"), null);
  assert.equal(resolveStoreKey("dash.arbian.com.br", "/order/Moncou?produto=x"), "moncou");
  assert.equal(
    resolveStoreKey("dash.arbian.com.br", "/order/0b9d6f9e-6f1a-4a51-9a3b-1f1f1f1f1f1f"),
    "0b9d6f9e-6f1a-4a51-9a3b-1f1f1f1f1f1f",
  );
  // Path tem prioridade sobre o subdomínio.
  assert.equal(resolveStoreKey("loja-a.arbian.com.br", "/order/loja-b"), "loja-b");
  // Chave inválida no path cai no subdomínio.
  assert.equal(resolveStoreKey("loja-a.arbian.com.br", "/order/%3Cscript%3E"), "loja-a");
});

test("normalizeHost / normalizePath rejeitam lixo", () => {
  assert.equal(normalizeHost("Moncou.Arbian.com.br:443"), "moncou.arbian.com.br");
  assert.equal(normalizeHost('x"><script>'), null);
  assert.equal(normalizePath("//evil.com/x"), "/");
  assert.equal(normalizePath("http://evil.com"), "/");
  assert.equal(normalizePath("/order/x?produto=y"), "/order/x?produto=y");
});

test("sem loja usa a identidade do Arbian, com a URL pedida", () => {
  const v = buildOgValues({ store: null, host: "naoexiste.arbian.com.br", path: "/" });
  assert.equal(v.title, DEFAULT_OG.title);
  assert.equal(v.image, DEFAULT_OG.image);
  assert.equal(v.url, "https://naoexiste.arbian.com.br/");
  assert.equal(buildOgValues({ store: null, host: "evil.com", path: "/" }).url, DEFAULT_OG.url);
});

test("loja sem logo_og cai na imagem do Arbian; descrição vazia ganha texto padrão", () => {
  const v = buildOgValues({
    store: { name: "Moncou", description: "  ", logo_url: "https://x/logo.png", logo_og_url: null },
    host: "moncou.arbian.com.br",
    path: "/",
  });
  assert.equal(v.title, "Moncou");
  assert.equal(v.image, DEFAULT_OG.image);
  assert.match(v.description, /Moncou/);
});

test("render escapa nome/descrição maliciosos e não interpreta $&", () => {
  const values = buildOgValues({
    store: {
      name: `Loja "X" <script>alert(1)</script> $& $1`,
      description: `Desc com "aspas" e <img src=x onerror=alert(1)>`,
      logo_og_url: "https://files.arbian.com.br/b/companies/logos/og/1/abc_logo_og.jpg",
    },
    host: "loja.arbian.com.br",
    path: '/order/loja?q="><script>',
  });
  const html = renderOgTemplate(TEMPLATE, values);
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes("Loja &quot;X&quot; &lt;script&gt;"));
  assert.ok(html.includes("$&amp; $1"));
  assert.ok(html.includes("&quot;&gt;&lt;script&gt;"));
  assert.ok(!html.includes("__OG_"));
  assert.ok(html.includes('content="https://files.arbian.com.br/b/companies/logos/og/1/abc_logo_og.jpg"'));
});

test("título e descrição longos são cortados", () => {
  const v = buildOgValues({
    store: { name: "N".repeat(300), description: "D".repeat(500) },
    host: "x.arbian.com.br",
    path: "/",
  });
  assert.ok(v.title.length <= 80);
  assert.ok(v.description.length <= 200);
});

test("renderOgJpeg: PNG transparente vira JPEG 400x400 baseline, fundo branco, < 100 KB", async () => {
  const sharp = require("sharp");
  const { renderOgJpeg } = require("../services/logoOgService");
  // Logo larga e transparente (o caso que vira fundo preto no WhatsApp).
  const source = await sharp({
    create: { width: 1200, height: 300, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .composite([{
      input: Buffer.from('<svg width="1200" height="300"><rect x="100" y="100" width="1000" height="100" fill="#F4511E"/></svg>'),
    }])
    .png()
    .toBuffer();

  const jpeg = await renderOgJpeg(source);
  const meta = await sharp(jpeg).metadata();
  assert.equal(meta.format, "jpeg");
  assert.equal(meta.width, 400);
  assert.equal(meta.height, 400);
  assert.equal(meta.hasAlpha, false);
  assert.equal(meta.isProgressive, false);
  assert.ok(jpeg.length < 100 * 1024, `tamanho ${jpeg.length}`);
  // Canto (área transparente na origem) tem que ser branco, não preto.
  const { data } = await sharp(jpeg).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  assert.ok(data[0] > 240 && data[1] > 240 && data[2] > 240, `canto ${[...data]}`);
});

const pixel = async (jpeg, left, top) => {
  const sharp = require("sharp");
  const { data } = await sharp(jpeg).extract({ left, top, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
  return [...data];
};
const near = (a, b, tol = 12) => a.every((v, i) => Math.abs(v - b[i]) <= tol);

test("renderOgJpeg: logo quadrada ocupa a imagem toda, sem borda branca", async () => {
  const sharp = require("sharp");
  const { renderOgJpeg } = require("../services/logoOgService");
  const source = await sharp({ create: { width: 800, height: 800, channels: 3, background: { r: 20, g: 40, b: 160 } } })
    .png()
    .toBuffer();
  const jpeg = await renderOgJpeg(source);
  for (const [x, y] of [[0, 0], [399, 0], [0, 399], [399, 399], [2, 200]]) {
    const px = await pixel(jpeg, x, y);
    assert.ok(near(px, [20, 40, 160]), `pixel ${x},${y} = ${px}`);
  }
});

test("renderOgJpeg: logo larga de fundo sólido estende a própria cor nas faixas", async () => {
  const sharp = require("sharp");
  const { renderOgJpeg } = require("../services/logoOgService");
  const source = await sharp({ create: { width: 1200, height: 400, channels: 3, background: { r: 200, g: 30, b: 30 } } })
    .composite([{ input: Buffer.from('<svg width="1200" height="400"><rect x="300" y="100" width="600" height="200" fill="#FFFFFF"/></svg>') }])
    .png()
    .toBuffer();
  const jpeg = await renderOgJpeg(source);
  const px = await pixel(jpeg, 200, 5); // faixa de cima
  assert.ok(near(px, [200, 30, 30]), `faixa ${px}`);
});

test("renderOgJpeg: foto ruidosa grande ainda fica < 100 KB", async () => {
  const sharp = require("sharp");
  const { renderOgJpeg } = require("../services/logoOgService");
  const raw = Buffer.alloc(800 * 800 * 3);
  for (let i = 0; i < raw.length; i++) raw[i] = Math.floor(Math.random() * 256);
  const source = await sharp(raw, { raw: { width: 800, height: 800, channels: 3 } }).png().toBuffer();
  const jpeg = await renderOgJpeg(source);
  assert.ok(jpeg.length < 100 * 1024, `tamanho ${jpeg.length}`);
});

test("logo_og: chave versionada pela logo, detecção de em dia e URL do MinIO", () => {
  const { isUpToDate, minioKeyFromUrl, ogObjectKey } = require("../services/logoOgService");
  const key = ogObjectKey(7, "https://x/logo-a.png");
  assert.match(key, /^companies\/logos\/og\/7\/[0-9a-f]{12}_v\d+_logo_og\.jpg$/);
  assert.notEqual(key, ogObjectKey(7, "https://x/logo-b.png"));
  assert.equal(isUpToDate(7, "https://x/logo-a.png", `https://h/b/${key}`), true);
  assert.equal(isUpToDate(7, "https://x/logo-b.png", `https://h/b/${key}`), false);
  assert.equal(isUpToDate(7, "https://x/logo-a.png", null), false);

  const saved = { e: process.env.MINIO_ENDPOINT, b: process.env.MINIO_BUCKET };
  process.env.MINIO_ENDPOINT = "files.arbian.com.br";
  process.env.MINIO_BUCKET = "bucket";
  try {
    assert.equal(minioKeyFromUrl("https://files.arbian.com.br/bucket/companies/logos/1.png"), "companies/logos/1.png");
    assert.equal(minioKeyFromUrl("https://static.ifood.com.br/logo.png"), null);
    assert.equal(minioKeyFromUrl("https://files.arbian.com.br/outro-bucket/a.png"), null);
    assert.equal(minioKeyFromUrl("https://files.arbian.com.br/bucket/../segredo"), null);
  } finally {
    if (saved.e === undefined) delete process.env.MINIO_ENDPOINT; else process.env.MINIO_ENDPOINT = saved.e;
    if (saved.b === undefined) delete process.env.MINIO_BUCKET; else process.env.MINIO_BUCKET = saved.b;
  }
});

test("ogPreviewService: template do build + loja do banco (com cache) e fallback", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-"));
  fs.writeFileSync(path.join(dir, "index.og.html"), TEMPLATE);
  const savedDir = process.env.PORTAL_WEB_DIR;
  const savedRedis = process.env.REDIS_URL;
  process.env.PORTAL_WEB_DIR = dir;
  delete process.env.REDIS_URL;

  const originalQuery = pool.query;
  const companyQueries = [];
  pool.query = async (sql, params) => {
    if (sql.includes("information_schema")) return { rowCount: 1, rows: [{}] };
    if (sql.includes("FROM companies")) {
      companyQueries.push(params);
      if (params[0] === "moncou") {
        return {
          rows: [{
            id: 1,
            name: 'Moncou "Café" <b>',
            description: "Doces e cafés",
            logo_url: "https://files.arbian.com.br/b/companies/logos/1.png",
            // Já em dia com a logo atual (senão dispara a regeração em segundo plano).
            logo_og_url: `https://files.arbian.com.br/b/${require("../services/logoOgService").ogObjectKey(1, "https://files.arbian.com.br/b/companies/logos/1.png")}`,
          }],
        };
      }
      return { rows: [] };
    }
    throw new Error(`query inesperada: ${sql}`);
  };
  t.after(() => {
    pool.query = originalQuery;
    if (savedDir === undefined) delete process.env.PORTAL_WEB_DIR; else process.env.PORTAL_WEB_DIR = savedDir;
    if (savedRedis !== undefined) process.env.REDIS_URL = savedRedis;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const service = require("../services/ogPreviewService");
  const html = await service.renderIndex({ host: "moncou.arbian.com.br", path: "/" });
  assert.ok(html.includes("<title>Moncou &quot;Café&quot; &lt;b&gt;</title>"));
  assert.ok(html.includes('content="Doces e cafés"'));
  assert.ok(html.includes('content="https://moncou.arbian.com.br/"'));
  assert.ok(html.includes("_logo_og.jpg"));

  // Segunda chamada vem do cache (sem nova query).
  await service.renderIndex({ host: "moncou.arbian.com.br", path: "/" });
  assert.equal(companyQueries.length, 1);

  const fallback = await service.renderIndex({ host: "naoexiste.arbian.com.br", path: "/" });
  assert.ok(fallback.includes(`<title>${DEFAULT_OG.title}</title>`));
  assert.ok(fallback.includes(DEFAULT_OG.image));

  // Banco fora do ar: ainda responde com o Arbian.
  pool.query = async (sql) => {
    if (sql.includes("information_schema")) return { rowCount: 1, rows: [{}] };
    throw new Error("ECONNREFUSED");
  };
  const offline = await service.renderIndex({ host: "outra.arbian.com.br", path: "/" });
  assert.ok(offline.includes(DEFAULT_OG.image));
});
