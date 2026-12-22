const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const script = fs.readFileSync(path.resolve(__dirname, '..', 'deploy-prod.sh'), 'utf8');

test('deploy mantém a exigência da branch main antes de qualquer publicação', () => {
  const branchCheck = script.indexOf('git branch --show-current');
  const push = script.indexOf('git push origin main');

  assert.notEqual(branchCheck, -1);
  assert.ok(push > branchCheck);
  assert.match(script, /Faça o deploy a partir da branch main/);
});

test('deploy bloqueia arquivos .env e de credencial antes de registrá-los', () => {
  const sensitiveCheck = script.indexOf('for path in "${pending_paths[@]}"');
  const gitAdd = script.indexOf('git add -A');

  assert.match(script, /\.env\|\.env\.\*/);
  assert.match(script, /\*service_account\*\.json/);
  assert.ok(sensitiveCheck !== -1 && gitAdd > sensitiveCheck);
});

test('dry-run valida sem registrar, enviar ou publicar', () => {
  const dryRun = script.indexOf('if [[ "$dry_run" == 1 ]]');
  const gitAdd = script.indexOf('git add -A');
  const push = script.indexOf('git push origin main');

  assert.ok(dryRun !== -1 && gitAdd > dryRun);
  assert.match(script.slice(dryRun, gitAdd), /exit 0/);
  assert.ok(push > gitAdd);
});
