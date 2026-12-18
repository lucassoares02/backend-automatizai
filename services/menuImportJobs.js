const crypto = require("crypto");

// Leituras de cardápio em andamento (em memória). A extração no n8n pode levar
// muitos minutos, mais que os proxies entre o app e a API aguardam uma resposta
// (o nginx corta em 60 s). Por isso o envio devolve 202 com um `job_id` na hora
// e o app consulta `GET /menu-import/jobs/:jobId` até o resultado sair.
//
// Se a API reiniciar, os jobs se perdem e a consulta devolve 404: o app trata
// como falha real e pede para enviar de novo (nada foi gravado até o confirm).

// Resultado pronto fica disponível por 1 h; um job nunca passa do timeout do
// webhook, mas o teto evita vazamento se a promessa nunca resolver.
const FINISHED_TTL_MS = 60 * 60 * 1000;
const MAX_AGE_MS = 2 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;

const jobs = new Map();

const _sweep = (now = Date.now()) => {
  for (const [id, job] of jobs) {
    const expired = job.status === "done" ? now - job.finishedAt > FINISHED_TTL_MS : now - job.createdAt > MAX_AGE_MS;
    if (expired) jobs.delete(id);
  }
};

setInterval(_sweep, SWEEP_INTERVAL_MS).unref();

// Inicia [run] em segundo plano. [run] deve resolver `{ httpStatus, body }` —
// a mesma resposta que a rota síncrona daria. Uma exceção vira 500.
const start = ({ companyId, userId }, run) => {
  const id = crypto.randomUUID();
  const job = { id, companyId: Number(companyId), userId: userId ?? null, status: "processing", createdAt: Date.now() };
  jobs.set(id, job);
  Promise.resolve()
    .then(run)
    .then(
      (result) => Object.assign(job, { httpStatus: result.httpStatus, body: result.body }),
      (error) => {
        console.error("Falha inesperada na leitura do cardápio:", error);
        Object.assign(job, {
          httpStatus: 500,
          body: { error: "IMPORT_FAILED", message: "Não foi possível ler o cardápio. Tente novamente." },
        });
      },
    )
    .finally(() => Object.assign(job, { status: "done", finishedAt: Date.now() }));
  return job;
};

const get = (id) => jobs.get(String(id)) || null;

module.exports = { start, get, _sweep, _jobs: jobs };
