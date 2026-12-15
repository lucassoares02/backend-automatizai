const cron = require("node-cron");
const customerCreditService = require("./customerCreditService");

// De hora em hora: reembolsa créditos de falta vencidos (saldo − retenção),
// tenta de novo os estornos que falharam (1x por dia) e manda o lembrete de
// 5 dias antes do vencimento. A troca atômica de status no service garante um
// único estorno mesmo com duas instâncias rodando ao mesmo tempo.
const CRON_EXPRESSION = process.env.CUSTOMER_CREDIT_CRON || "17 * * * *";
let running = false;

const runOnce = async () => {
  if (running) return null;
  running = true;
  try {
    const summary = await customerCreditService.runMaintenance();
    if (summary.expired || summary.retried || summary.reminded) {
      console.log(
        `[credito] vencidos=${summary.expired} novas_tentativas=${summary.retried} lembretes=${summary.reminded} falhas=${summary.failed}`,
      );
    }
    return summary;
  } catch (err) {
    console.error("[credito] falha na rotina de créditos:", err.message);
    return null;
  } finally {
    running = false;
  }
};

const start = () => {
  cron.schedule(CRON_EXPRESSION, runOnce);
};

module.exports = { start, runOnce };
