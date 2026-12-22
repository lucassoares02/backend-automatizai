#!/bin/bash

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

dry_run=0
if [[ "${1:-}" == "--dry-run" ]]; then
    dry_run=1
elif [[ $# -gt 0 ]]; then
    echo "Uso: $0 [--dry-run]" >&2
    exit 2
fi

if [[ "$(git branch --show-current)" != main ]]; then
    echo "Faça o deploy a partir da branch main." >&2
    exit 1
fi

# Do not silently omit pending credential files: stop so the operator can
# review them, while leaving both the worktree and index untouched.
pending_paths=()
while IFS= read -r -d '' path; do
    pending_paths+=("$path")
done < <(git diff --name-only --diff-filter=ACDMRTUXB HEAD -z)
while IFS= read -r -d '' path; do
    pending_paths+=("$path")
done < <(git ls-files --others --exclude-standard -z)

is_sensitive_path() {
    local name=${1##*/}
    case "${name,,}" in
        .env|.env.*|*.pem|*.key|*.p12|*.pfx|id_rsa|id_ed25519|*service_account*.json|*firebase*adminsdk*.json|*credentials*.json|*credential*.json|*secret*.json)
            return 0
            ;;
        *)
            return 1
            ;;
    esac
}

for path in "${pending_paths[@]}"; do
    if is_sensitive_path "$path"; then
        echo "Deploy cancelado: há arquivo local de credencial ou .env pendente: $path" >&2
        echo "Revise-o e remova-o do conjunto de alterações antes de tentar novamente." >&2
        exit 1
    fi
done

if [[ "$dry_run" == 1 ]]; then
    echo "Validação concluída para a branch main. Arquivos de credencial/.env não serão incluídos."
    git status --short
    echo "Modo --dry-run: nenhum arquivo foi registrado, enviado ou publicado."
    exit 0
fi

if [[ -n "$(git status --porcelain)" ]]; then
    echo "Revisando e registrando alterações locais permitidas..."
    if [[ ${#pending_paths[@]} -gt 0 ]]; then
        pathspecs=()
        for path in "${pending_paths[@]}"; do
            pathspecs+=(":(literal)$path")
        done
        git add -A -- "${pathspecs[@]}"
    fi
    if ! git diff --cached --quiet; then
        git diff --cached --stat
        git commit -m "chore(deploy): registrar alterações locais"
    fi
fi

echo "🚀 Enviando para o Git..."
git push origin main

echo "🔐 Conectando ao servidor..."
ssh -x root@147.93.12.83 "cd /opt/arbian && git -C api/backend-automatizai pull --ff-only && ./api/backend-automatizai/deploy/blue-green/deploy.sh"

echo "✅ Deploy concluído!"

echo ""
