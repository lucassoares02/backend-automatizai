// Deriva o mimetype de uma imagem a partir da extensão da URL.
// O n8n/Evolution usa isso para enviar o arquivo com o Content-Type correto.
const IMAGE_MIME_BY_EXT = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
};

const mimeFromUrl = (url) => {
  if (!url) return null;
  // Remove querystring/hash antes de extrair a extensão.
  const clean = String(url).split(/[?#]/)[0];
  const ext = clean.split(".").pop().toLowerCase();
  return IMAGE_MIME_BY_EXT[ext] || "application/octet-stream";
};

module.exports = { mimeFromUrl };
