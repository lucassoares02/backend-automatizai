# API Node.js (Express + PostgreSQL)

## Stack atual

- Runtime: Node.js + Express 5
- Banco: PostgreSQL via `pg` (pool em `db.js`)
- Autenticação: JWT (`helpers/jwt.js`) + middleware `src/middlewares/middleware.js` (aceita também API Key de serviço via header `x-api-key` / `N8N_API_KEY`)
- Documentação: Swagger UI em `GET /api/docs` (spec OpenAPI em `GET /api/docs.json`), gerada por introspecção do router em `src/swagger.js` — cobre todas as rotas automaticamente. Desative com `DOCS_ENABLED=false`.
- Hash de senha: `bcrypt` (`helpers/hash.js`)
- Email: Nodemailer (`services/mailerService.js` + `controllers/maillerController.js`)
- Integrações externas: N8N, Evolution, Google Geocoding, MinIO
- Configuração: dotenv (`.env` na raiz)

## Estrutura do projeto

```txt
api/
├── index.js                  # Bootstrap do Express + CORS + /api + error handler global
├── db.js                     # Pool PostgreSQL
├── src/
│   ├── routes.js             # Registro de todas as rotas
│   └── middlewares/
│       └── middleware.js     # authMiddleware (JWT via Authorization: Bearer)
├── controllers/              # Camada HTTP (req/res, validação básica, status code)
├── services/                 # Regras de negócio, SQL e chamadas externas
├── helpers/                  # utilitários (jwt/hash)
└── templates/                # templates auxiliares (ex.: JSON base)
```

## Padrão arquitetural

- Fluxo principal: `route -> controller -> service`
- Controller não deve conter SQL direto; acesso ao banco fica em `services/*`
- Rotas são centralizadas em `src/routes.js` com prefixo `/api`
- Rotas protegidas devem usar `authMiddleware` como segundo argumento

## Rotas implementadas (prefixo `/api`)

- Health: `GET /`
- Auth: `POST /signin`
- Users: `GET /users` (admin do sistema ou serviço), `POST /users` (admin do sistema por JWT)
- Mail: `POST /send-email` (público: "esqueci a senha", só `{ email }`, resposta genérica) e `POST /users/:id/send-access` (admin; envia senha nova). Template em `templates/access_email.html`, link de `PORTAL_APP_URL`
- Register/Companies:
  `POST /register`, `POST /companies/withoutid` (auth), `POST /companies`, `GET /cnpj/:cnpj`
- Companies:
  `GET /companies` (auth), `PATCH /companies` (auth), `GET /companies/:company` (auth), `GET /providers/city/:company` (auth)
- Account: `GET /account` (auth), `PATCH /account` (auth)
- Admin lojas (só admin do sistema por JWT, `requireSystemAdminUser`): `GET /admin/stores`, `GET|POST /admin/stores/:companyId/users` (POST `{ email }` vincula usuário já cadastrado em `user_companies`, relation_type 0; 404 e-mail inexistente, 409 já vinculado), `DELETE /admin/stores/:companyId/users/:userId`, `DELETE /admin/stores/:companyId` (body `{ confirm_name }` = nome exato da loja; exclui a loja e tudo dela numa transação, como `DELETE_COMPANIES.sql`, + usuários exclusivos; depois cancela assinaturas Pagar.me e apaga instância Evolution/workflow n8n em best-effort)
- Admin visão de empresas (só admin do sistema por JWT, `requireSystemAdminUser`, somente leitura): `GET /admin/companies/overview?from&to` (todas as lojas com faturamento/pedidos/ticket/último pedido + totais) e `GET /admin/companies/:companyId/overview?from&to` (detalhe da operação). Sem datas = histórico; faturamento exclui status 6, 7 e 10 (usa `orders.status`). Service `adminCompaniesOverviewService.js`
- Admin releases (só admin do sistema por JWT, `requireSystemAdminUser`): `GET|POST /admin/releases`, `PATCH|DELETE /admin/releases/:id` (exclusão lógica, `deleted_at`), `POST /admin/releases/upload-image` (multipart `image` → MinIO `releases/`). Releases automáticas vêm de `releases/releases.json` (importadas por `key`, sem sobrescrever; ver `releases/README.md`); 503 `TABLE_MISSING` sem a tabela e `SCHEMA_OUTDATED` se faltar coluna (ex.: `deleted_at`)
- Company opening hours (CRUD)
- Menu categories (CRUD)
- Menu items (CRUD + `GET /menu_items/company/:id`)
- Company address: `GET /company/address/:id`, `PATCH /company/address`
- Companiessss (CRUD)
- Payment methods (CRUD + `GET /payment_methods/company/:id`)
- Connections:
  `GET /connections/all/:company`, `GET /connections/:id`, `POST /connections`, `PATCH /connections/:id`, `DELETE /connections/:id/:instance`, `POST /search-address`
- Leituras de cardápio, horários, pagamentos, informações e empresa exigem login e vínculo com a empresa; listagens globais são só de admin do sistema. O cardápio público usa `/public/*`.
- Push do app mobile (FCM): `POST /push-tokens` (auth + vínculo; `{ company_id, token, platform }`, upsert por token) e `POST /push-tokens/unregister` (`{ token }`, sem login, usado no logout). Envio em `services/pushNotificationsService.js` (novo pedido via `notifyAwaitingOrder`, mensagem do cliente via `publicSend`, + varredura a cada 20s para pedidos gravados fora da API), idempotente por `push_notification_events`. Credencial em `FIREBASE_SERVICE_ACCOUNT_JSON`/`_PATH`; sem ela fica desligado. Contrato do payload em `mobile/lib/core/push/push_message.dart`
- Additional info:
  `GET /additional_info/company/:id`, `GET /additional_info/:id`, `POST /additional_info`, `PATCH /additional_info/:id`, `DELETE /additional_info/:id`
- Preview de link (Open Graph): `GET /og/index-html` (público, chamado pelo nginx em `/`, `/index.html` e rotas do portal) devolve o `index.og.html` do build com nome/descrição/`logo_og_url` da loja (escape HTML, cache 60 s em Redis/memória). `companies.logo_og_url` (JPEG 400x400 < 100 KB) é gerada por `services/logoOgService.js` ao salvar a empresa e por `tools/backfill-logo-og.js`. Deploy/nginx em `deploy/OG_PREVIEW.md`

## Convenções do código atual

- Tratamento de erro por controller com `try/catch`; retornar `4xx/5xx` com `{ error: string }`
- Não há envelope único obrigatório de resposta; manter o formato já usado no módulo alterado
- Middleware global de erro existe em `index.js` e responde `{ success: false, message }`
- Logs simples via `console.log/console.error` já são padrão no projeto

## Variáveis de ambiente usadas no código

```env
# Core
POSTGRESQL_EXTERNAL_URL=
JWT_SECRET=
ORIGIN=
PORT=
ENVIROMENT=

# N8N / Evolution
URL_N8N=https://n8n.arbian.com.br/api/v1/
TOKEN_N8N=
EVOLUTION_API_URL=
TOKEN_EVOLUTION=

# Email
MAIL_HOST=
MAIL_PORT=
MAIL_SECURE=
MAIL_USER=
MAIL_PASS=
MAIL_FROM=

# Google
GOOGLE_API_KEY=

# MinIO
MINIO_ENDPOINT=
MINIO_ACCESS_KEY=
MINIO_SECRET_KEY=
MINIO_BUCKET=

# Preview de link (Open Graph)
PORTAL_WEB_DIR=   # pasta do build do portal com index.og.html (prod: /portal)
REDIS_URL=        # opcional; sem ele o cache é em memória (prod: redis://redis:6379)
```

### Workflows do n8n

- `URL_N8N` aponta para a API REST v1 e deve terminar em `/api/v1/`; `TOKEN_N8N` autentica operações de consulta, criação e ativação de workflows.
- O endereço-base dos webhooks é derivado de `URL_N8N` em `services/evolutionService.js`, substituindo `/api/v1/` por `/webhook/`.
- A criação automática de fluxos para conexões usa o workflow principal configurado em `services/n8nService.js`. Para um fluxo simples importável e exemplo de webhook, consulte `templates/lucas-teste-integracao.json`.
- Ao configurar outro ambiente, atualize `URL_N8N` no ambiente da API e confira que o host aponta para a instância correta do n8n.

## Checklist para novas features

- Criar `controllers/<recurso>Controller.js`
- Criar `services/<recurso>Service.js`
- Registrar endpoints em `src/routes.js`
- Aplicar `authMiddleware` quando a rota exigir autenticação
- Garantir `try/catch` e códigos HTTP coerentes
- Se houver banco, usar `db.js` apenas na camada de service
- Para upload/armazenamento/remoção de arquivos, reutilizar `controllers/minioController.js` (`uploadFile`, `getFileUrl`, `getPresignedUrl`, `getFile`, `deleteFile`)
