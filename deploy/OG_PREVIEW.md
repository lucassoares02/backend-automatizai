# Preview de link (Open Graph) por loja

O crawler do WhatsApp (e do Facebook, Telegram etc.) não executa JavaScript: lê só
o `<head>` do HTML cru. Por isso as tags `og:*` saem prontas do servidor.

## Como funciona

```
navegador/crawler ──► nginx (*.arbian.com.br, dash.arbian.com.br)
   /, /index.html, rotas do app ──► API  GET /api/og/index-html  (Host + X-Original-URI)
   arquivos que existem (js, wasm, fontes, imagens) ──► estáticos em /opt/arbian/portal
```

- `portal/build-web.sh` gera `build/web/index.og.html` (template com `__OG_TITLE__`,
  `__OG_DESC__`, `__OG_URL__`, `__OG_IMAGE__`) e preenche o `index.html` estático com a
  identidade do Arbian. Esse estático é o fallback se a API cair.
- A API (`services/ogPreviewService.js`) lê o template de `PORTAL_WEB_DIR` (em memória;
  relê quando o arquivo muda), descobre a loja por `/order/<slug|uuid|id>` ou pelo
  subdomínio, busca nome/descrição/`logo_og_url` (cache de 60 s no Redis, ou em memória),
  faz escape HTML e devolve com `Cache-Control: no-cache`.
- Loja inexistente, subdomínio reservado (`dash`, `www`, `portal`) ou loja sem
  `logo_og_url` → identidade/imagem do Arbian (`https://dash.arbian.com.br/og-arbian.jpg`).
- `logo_og.jpg` (`services/logoOgService.js`): JPEG baseline 400x400, fundo branco, < 100 KB,
  em `companies/logos/og/<id>/<hash>_logo_og.jpg` no MinIO. Gerada ao salvar a empresa,
  no primeiro preview de uma loja que ainda não a tem, ou pelo script de backfill.
  Logos fora do nosso MinIO (ex.: importadas do iFood) só são baixadas pelo script com
  `--allow-external` (a API não busca URLs arbitrárias, para evitar SSRF).

## Deploy (ordem)

1. **Banco:** aplicar a entrada "Preview de link (Open Graph)" do `DB_CHANGES_NEEDED.md`
   (`companies.logo_og_url`). Sem ela tudo funciona, mas a imagem é sempre a do Arbian.
2. **API — `/opt/arbian/docker-compose.yml`**, serviço `api`:
   ```yaml
   api:
     # ...
     volumes:
       - ./portal:/portal:ro        # template index.og.html do build do portal
   ```
   e no `.env` da API (`/opt/arbian/api/backend-automatizai/.env`):
   ```env
   PORTAL_WEB_DIR=/portal
   REDIS_URL=redis://redis:6379
   ```
   Monte o **diretório** (não o arquivo): o `rsync` do deploy do portal troca o arquivo e
   um bind mount de arquivo único continuaria vendo o antigo.
   Depois: `api/deploy-prod.sh` (rebuild instala `sharp` e `redis`).
3. **Portal:** `cd portal && ./linux-portal.sh` (roda o `build-web.sh` e faz rsync de
   `build/web/`, incluindo `index.og.html` e `og-arbian.jpg`).
4. **Teste antes do nginx:**
   ```bash
   curl -s -H "Host: monchou.arbian.com.br" -H "X-Original-URI: /" \
     http://127.0.0.1:3100/api/og/index-html | grep -i 'og:'
   ```
5. **nginx:** substituir `/etc/nginx/snippets/flutter-web.conf` por
   `deploy/nginx/flutter-web.conf` e copiar `deploy/nginx/arbian-og-proxy.conf` para
   `/etc/nginx/snippets/` (faça backup do atual). `nginx -t && systemctl reload nginx`.
   O mesmo snippet é usado por `dash.arbian.com.br` e `*.arbian.com.br`.
   Se a API responder erro/timeout (5 s), o nginx serve o `index.html` estático.
6. **Backfill das logos:** `docker exec api-arbian node tools/backfill-logo-og.js --dry-run`,
   depois sem `--dry-run` (e `--allow-external` para as logos de fora do MinIO).

## Validação

```bash
curl -s -A "WhatsApp/2.23" https://monchou.arbian.com.br | grep -i 'og:'
curl -s -A "WhatsApp/2.23" https://naoexiste-xyz.arbian.com.br | grep -i 'og:'   # Arbian
curl -sI "$(curl -s https://monchou.arbian.com.br | grep -o 'og:image" content="[^"]*' | cut -d'"' -f3)"
```

O WhatsApp guarda o preview em cache por URL. Para ver uma mudança no mesmo link, teste
com um parâmetro novo (`https://loja.arbian.com.br/?v=2`) ou use o
[Sharing Debugger da Meta](https://developers.facebook.com/tools/debug/) → "Scrape Again".
