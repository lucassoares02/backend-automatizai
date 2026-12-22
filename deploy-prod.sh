#!/bin/bash

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

if [[ "$(git branch --show-current)" != main ]]; then
    echo "Faça o deploy a partir da branch main." >&2
    exit 1
fi
if [[ -n "$(git status --porcelain)" ]]; then
    echo "Há alterações locais pendentes. Revise e registre-as antes do deploy." >&2
    exit 1
fi

echo "🚀 Enviando para o Git..."
git push origin main

echo "🔐 Conectando ao servidor..."
ssh -x root@147.93.12.83 "cd /opt/arbian && git -C api/backend-automatizai pull --ff-only && ./api/backend-automatizai/deploy/blue-green/deploy.sh"

echo "✅ Deploy concluído!"

echo ""
