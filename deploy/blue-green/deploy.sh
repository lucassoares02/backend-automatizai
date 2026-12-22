#!/usr/bin/env bash

# Executado manualmente no host depois que o overlay Compose e o upstream Nginx
# forem instalados. Este arquivo não faz parte do deploy-prod.sh atual.
set -Eeuo pipefail

ROOT=/opt/arbian
API_REPO="$ROOT/api/backend-automatizai"
COMPOSE_BASE="$ROOT/docker-compose.yml"
COMPOSE_OVERLAY="$API_REPO/deploy/blue-green/compose.override.yml"
UPSTREAM_FILE=/etc/nginx/conf.d/api-active-upstream.conf

cd "$ROOT"
if [[ ! -f "$COMPOSE_BASE" || ! -f "$COMPOSE_OVERLAY" || ! -f "$UPSTREAM_FILE" ]]; then
  echo "Configuração blue-green ausente. Consulte deploy/blue-green/README.md." >&2
  exit 1
fi

compose() {
  docker compose -f "$COMPOSE_BASE" -f "$COMPOSE_OVERLAY" "$@"
}

if grep -q 'server 127\.0\.0\.1:3100;' "$UPSTREAM_FILE"; then
  old_service=api
  new_service=api-green
  new_port=3101
else
  old_service=api-green
  new_service=api
  new_port=3100
fi

image_tag=$(git -C "$API_REPO" rev-parse --short=12 HEAD)
echo "Preparando $new_service com a imagem arbian-api:$image_tag..."

API_IMAGE_TAG="$image_tag" compose build "$new_service"
API_IMAGE_TAG="$image_tag" compose up -d --no-deps "$new_service"

container_name=api-arbian
if [[ "$new_service" == api-green ]]; then
  container_name=api-arbian-green
fi

echo "Aguardando healthcheck de $container_name..."
ready=0
for _ in $(seq 1 60); do
  status=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}missing{{end}}' "$container_name" 2>/dev/null || true)
  if [[ "$status" == healthy ]]; then
    ready=1
    break
  fi
  if [[ "$status" == unhealthy ]]; then
    docker logs --tail 80 "$container_name" >&2 || true
    echo "A nova instância ficou unhealthy; tráfego permanece no slot antigo." >&2
    exit 1
  fi
  sleep 2
done
if [[ "$ready" != 1 ]]; then
  docker logs --tail 80 "$container_name" >&2 || true
  echo "Timeout aguardando a nova instância; tráfego permanece no slot antigo." >&2
  exit 1
fi

tmp_file=$(mktemp /etc/nginx/conf.d/.api-active-upstream.XXXXXX)
old_file=$(mktemp /etc/nginx/conf.d/.api-active-upstream-rollback.XXXXXX)
cp "$UPSTREAM_FILE" "$old_file"
cat > "$tmp_file" <<EOF
upstream arbian_api_active {
    server 127.0.0.1:$new_port;
    keepalive 32;
}
EOF
install -o root -g root -m 0644 "$tmp_file" "$UPSTREAM_FILE"
rm -f "$tmp_file"

if ! nginx -t; then
  install -o root -g root -m 0644 "$old_file" "$UPSTREAM_FILE"
  rm -f "$old_file"
  echo "Configuração Nginx inválida; upstream anterior restaurado." >&2
  exit 1
fi
if ! systemctl reload nginx; then
  install -o root -g root -m 0644 "$old_file" "$UPSTREAM_FILE"
  nginx -t && systemctl reload nginx || true
  rm -f "$old_file"
  echo "Falha no reload; upstream anterior restaurado." >&2
  exit 1
fi
rm -f "$old_file"

echo "Tráfego encaminhado para $new_service; drenando conexões antigas..."
sleep 10
compose stop "$old_service"

# Há um único worker de jobs. O worker antigo só é substituído depois que a
# API nova está servindo e o worker associado ao processo antigo foi parado.
compose stop api-jobs || true
API_IMAGE_TAG="$image_tag" compose up -d --no-deps --force-recreate api-jobs
if [[ "$(docker inspect --format '{{.State.Status}}' api-arbian-jobs 2>/dev/null || true)" != running ]]; then
  echo "O container de jobs não iniciou corretamente." >&2
  exit 1
fi

echo "Deploy blue-green concluído: $new_service ativo na porta $new_port."
