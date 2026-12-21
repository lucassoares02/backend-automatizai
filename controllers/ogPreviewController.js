const service = require("../services/ogPreviewService");
const { isPlatformHost, normalizeHost, normalizePath } = require("../helpers/ogHtml");

/**
 * GET /api/og/index-html — chamado pelo nginx (não pelo app) para `/`,
 * `/index.html` e rotas do Flutter. O nginx repassa o Host original e o caminho
 * pedido em X-Original-URI. Erro → 503 e o nginx serve o index.html estático.
 */
const render = async (req, res) => {
  try {
    // O nginx sobrescreve o Host com o original ($host); X-Forwarded-Host só vale
    // se algum proxy no meio tiver trocado o Host por um interno.
    let host = normalizeHost(req.headers.host);
    if (!isPlatformHost(host)) host = normalizeHost(req.headers["x-forwarded-host"]);
    const reqPath = normalizePath(req.headers["x-original-uri"] || "/");
    const html = await service.renderIndex({ host, path: reqPath });
    if (html == null) return res.status(503).json({ error: "Template indisponível" });
    res.set("Content-Type", "text/html; charset=utf-8");
    res.set("Cache-Control", "no-cache");
    return res.status(200).send(html);
  } catch (error) {
    console.error("Error rendering OG index:", error);
    return res.status(503).json({ error: "Template indisponível" });
  }
};

module.exports = { render };
