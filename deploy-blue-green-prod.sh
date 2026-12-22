#!/usr/bin/env bash

# Publicação explícita blue-green. Não cria commits e recusa rodar com mudanças
# locais pendentes, para não publicar alterações que ainda não foram revisadas.
set -euo pipefail

API_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(git -C "$API_DIR" rev-parse --show-toplevel)
cd "$REPO_ROOT"

if [[ "$(git branch --show-current)" != main ]]; then
  echo "Faça o deploy a partir da branch main." >&2
  exit 1
fi
if [[ -n "$(git status --porcelain)" ]]; then
  echo "Há mudanças locais pendentes. Revise e registre-as antes do deploy." >&2
  exit 1
fi

git push origin main
ssh -x root@147.93.12.83 \
  "cd /opt/arbian && git -C api/backend-automatizai pull --ff-only && ./api/backend-automatizai/deploy/blue-green/deploy.sh"

echo "Deploy blue-green concluído."
