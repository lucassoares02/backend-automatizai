process.on("uncaughtException", (err) => {
  console.error("🔥 Uncaught Exception:");
  console.error(err.stack || err);
});

process.on("unhandledRejection", (reason) => {
  console.error("🔥 Unhandled Rejection:");
  console.error(reason?.stack || reason);
});

require("dotenv").config();
const express = require("express");
const app = express();
const cors = require("cors");
const routes = require("./src/routes");
const swagger = require("./src/swagger");
const watchdogService = require("./services/watchdogService");
const cartAbandonmentService = require("./services/cartAbandonmentService");
const storeScheduleService = require("./services/storeScheduleService");
const pushNotificationsService = require("./services/pushNotificationsService");
const campaignSchedulerService = require("./services/campaignSchedulerService");
const messageQueueService = require("./services/messageQueueService");
const pagarmeReconciliationService = require("./services/pagarmeReconciliationService");
const subscriptionReconciliationService = require("./services/subscriptionReconciliationService");
const bookingHoldService = require("./services/bookingHoldService");
const appointmentReminderService = require("./services/appointmentReminderService");
const customerCreditJobService = require("./services/customerCreditJobService");
const releasesService = require("./services/releasesService");
const db = require("./db");
const { verifyMailer } = require("./services/mailerService");

// Em produção, os slots blue-green atendem HTTP sem iniciar jobs. Um processo
// singleton separado mantém os agendadores ativos. "all" preserva o modo atual
// para desenvolvimento e ambientes ainda sem a configuração blue-green.
const SERVICE_ROLE = String(process.env.API_SERVICE_ROLE || "all").toLowerCase();
if (!["all", "http", "jobs"].includes(SERVICE_ROLE)) {
  throw new Error(`API_SERVICE_ROLE inválido: ${SERVICE_ROLE}`);
}

// Só confie em cabeçalhos de proxy quando a infraestrutura foi declarada.
// Exemplos: TRUST_PROXY=1 ou TRUST_PROXY=loopback.
if (process.env.TRUST_PROXY) {
  const configured = /^\d+$/.test(process.env.TRUST_PROXY)
    ? Number(process.env.TRUST_PROXY)
    : process.env.TRUST_PROXY;
  app.set("trust proxy", configured);
}

// ─── CORS ────────────────────────────────────────────────────────────────────
// Allowlist a partir das variáveis de ambiente. Se nenhuma origem for configurada,
// mantém o comportamento permissivo anterior (evita quebrar ambientes ainda não
// ajustados), mas o recomendado em produção é definir ORIGIN/ALLOWED_ORIGIN.
const allowedOrigins = [process.env.ORIGIN, process.env.ALLOWED_ORIGIN]
  .filter(Boolean)
  .flatMap((v) => v.split(",").map((s) => s.trim()))
  .filter(Boolean);
const isProduction = ["production", "prod"].includes(
  String(process.env.NODE_ENV || process.env.ENVIROMENT || "").toLowerCase(),
);

// Cada entrada da allowlist vira um matcher. Origens sem '*' casam por igualdade
// exata (comportamento anterior). Entradas com '*' viram um padrão: cada '*'
// representa UM único nível de subdomínio ([^.]+) e todo o resto é escapado —
// inclusive os pontos, para que "https://evilarbian.com.br" NÃO case com
// "https://*.arbian.com.br". A resposta continua ecoando a origem exata que
// casou (a lib `cors` reflete o header Origin), nunca '*'.
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const buildOriginMatcher = (pattern) => {
  if (!pattern.includes("*")) return (origin) => origin === pattern;
  const source = pattern.split("*").map(escapeRegExp).join("[^.]+");
  const re = new RegExp(`^${source}$`);
  return (origin) => re.test(origin);
};
const originMatchers = allowedOrigins.map(buildOriginMatcher);

const corsOptions = {
  origin(origin, callback) {
    // Requisições sem Origin (curl, apps mobile, webhooks server-to-server) são
    // permitidas; a proteção de CORS é relevante apenas para navegadores.
    if (!origin) return callback(null, true);
    if (allowedOrigins.length === 0 && !isProduction) return callback(null, true);
    if (allowedOrigins.length === 0) return callback(new Error("CORS não configurado para produção"));
    if (originMatchers.some((match) => match(origin))) return callback(null, true);
    return callback(new Error("Not allowed by CORS"));
  },
  credentials: true,
  allowedHeaders: ["Content-Type", "Authorization"],
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
};

app.use(cors(corsOptions));
app.options(/^\/.*$/, cors(corsOptions));

// Webhook Stripe precisa do corpo RAW para validar a assinatura. Precisa vir
// ANTES do express.json (o body-parser marca req._body e o json seguinte pula).
app.use("/api/stripe/webhook", express.raw({ type: "*/*" }));
app.use("/api/pagarme/webhook", express.raw({ type: "*/*", limit: "256kb" }));

// Limite de tamanho de corpo — mitiga DoS por payload grande. Uploads de imagem
// usam multer (limite próprio em cada controller), não passam por aqui.
// O pacote do cardápio importado (centenas de produtos) passa do limite geral.
app.use("/api/menu-import/confirm", express.json({ limit: "5mb" }));
app.use(express.urlencoded({ extended: true, limit: "256kb" }));
app.use(express.json({ limit: "256kb" }));

// Documentação Swagger/OpenAPI (/api/docs e /api/docs.json).
swagger.mount(app);

app.use("/api/", routes);

// 👇 middleware de erro SEMPRE no final
app.use((err, req, res, next) => {
  console.error("🚨 Express Error:");
  console.error(err.stack || err);

  const status = err.status || 500;
  // Não vazar detalhes internos em 5xx; mensagens de 4xx (validação) são seguras.
  const message = status >= 500 ? "Erro interno do servidor" : err.message || "Requisição inválida";

  res.status(status).json({ success: false, message });
});

let server = null;

const startBackgroundJobs = () => {
  watchdogService.start();
  cartAbandonmentService.start();
  campaignSchedulerService.start();
  messageQueueService.start();
  pagarmeReconciliationService.start();
  subscriptionReconciliationService.start();
  bookingHoldService.start();
  appointmentReminderService.start();
  customerCreditJobService.start();
  storeScheduleService.start();
  pushNotificationsService.start();
  // Importa as releases novas de releases/releases.json (best-effort; sem a
  // tabela só registra aviso e tenta de novo na primeira listagem).
  releasesService.ensureSynced().catch((err) => console.warn(`[releases] Importação adiada: ${err.message}`));
};

if (SERVICE_ROLE !== "http") {
  console.log(`⚙️ Iniciando serviços de background (role=${SERVICE_ROLE})`);
  startBackgroundJobs();
}

// Checa o SMTP (Resend) na subida só para registrar nos logs se o envio de
// e-mail está pronto; uma falha aqui não impede a API de iniciar.
if (process.env.NODE_ENV !== "test") {
  verifyMailer().catch(() => {});
}

if (SERVICE_ROLE !== "jobs") {
  const PORT = process.env.PORT || 3003;
  server = app.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT} (role=${SERVICE_ROLE})`);
  });
  server.on("error", (err) => {
    console.error("❌ Server startup error:");
    console.error(err);
  });
}

let shuttingDown = false;
const shutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] Recebido ${signal}; drenando a instância.`);

  const timeout = setTimeout(() => {
    console.error("[shutdown] Prazo de encerramento excedido.");
    server?.closeAllConnections();
    process.exit(1);
  }, 20_000);
  timeout.unref();

  try {
    if (server) {
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
    await db.end();
    clearTimeout(timeout);
    process.exit(0);
  } catch (err) {
    console.error("[shutdown] Falha ao encerrar a API:", err);
    process.exit(1);
  }
};

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
