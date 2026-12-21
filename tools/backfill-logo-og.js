#!/usr/bin/env node
// Gera a `logo_og.jpg` (preview de link no WhatsApp) para lojas que já têm logo.
// Requer a coluna companies.logo_og_url (DB_CHANGES_NEEDED.md) e as variáveis do
// banco e do MinIO. É idempotente: pula quem já está em dia.
//
// Uso (a partir de api/):
//   node tools/backfill-logo-og.js                 # todas as lojas com logo
//   node tools/backfill-logo-og.js --company=25    # só uma loja
//   node tools/backfill-logo-og.js --allow-external  # também baixa logos fora do MinIO (ex.: iFood)
//   node tools/backfill-logo-og.js --force         # regera mesmo as que estão em dia
//   node tools/backfill-logo-og.js --dry-run       # só lista o que faria
// Em produção: docker exec api-arbian node tools/backfill-logo-og.js

require("dotenv").config();
const pool = require("../db");
const { columnExists } = require("../helpers/schema");
const logoOg = require("../services/logoOgService");

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const companyArg = args.find((a) => a.startsWith("--company="));
const companyId = companyArg ? Number(companyArg.split("=")[1]) : null;

const main = async () => {
  if (!(await columnExists("companies", "logo_og_url"))) {
    console.error("❌ Coluna companies.logo_og_url não existe. Aplique a alteração do DB_CHANGES_NEEDED.md antes.");
    process.exitCode = 1;
    return;
  }

  const params = [];
  let where = "logo_url IS NOT NULL AND btrim(logo_url) <> ''";
  if (companyId) {
    params.push(companyId);
    where += ` AND id = $${params.length}`;
  }
  const { rows } = await pool.query(
    `SELECT id, name, logo_url, logo_og_url FROM companies WHERE ${where} ORDER BY id`,
    params,
  );
  console.log(`🔎 ${rows.length} loja(s) com logo.`);

  const totals = {};
  for (const company of rows) {
    const label = `#${company.id} ${company.name}`;
    if (flag("dry-run")) {
      const upToDate = logoOg.isUpToDate(company.id, company.logo_url.trim(), company.logo_og_url);
      const external = !logoOg.minioKeyFromUrl(company.logo_url.trim());
      console.log(`${upToDate ? "✔ em dia " : "→ gerar  "} ${label}${external ? " (logo externa)" : ""}`);
      continue;
    }
    try {
      const result = await logoOg.syncCompany(company.id, {
        allowExternal: flag("allow-external"),
        force: flag("force"),
      });
      totals[result.status] = (totals[result.status] || 0) + 1;
      const extra = result.url ? ` ${result.url}${result.bytes ? ` (${result.bytes} bytes)` : ""}` : "";
      const reason = result.reason === "external_logo" ? " (logo externa; use --allow-external)" : "";
      console.log(`${result.status.padEnd(10)} ${label}${extra}${reason}`);
    } catch (err) {
      totals.error = (totals.error || 0) + 1;
      console.log(`error      ${label}: ${err.message}`);
    }
  }
  if (!flag("dry-run")) console.log("📊", totals);
};

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
