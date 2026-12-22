# Deploy blue-green da API

Esta configuração é uma proposta versionada. Ela **não é aplicada pelo deploy atual** e não deve ser copiada para o host até a revisão e aprovação do usuário.

## Como a troca funciona

- `api` atende HTTP na porta local `3100` e `api-green` na `3101`.
- O overlay herda do serviço `api` original do `/opt/arbian/docker-compose.yml`, mantendo contexto de build, arquivo de ambiente, dependências e volume `/portal`.
- A imagem recebe uma tag baseada no commit. O deploy constrói o slot inativo, espera o healthcheck `GET /api/` e só então troca o upstream do Nginx.
- Depois da troca e de um período de drenagem, o slot anterior é parado. O container antigo permanece disponível para rollback manual.
- `api-jobs` executa os schedulers e timers como processo único, sem porta HTTP. Os dois slots web usam `API_SERVICE_ROLE=http`.

## Pré-requisitos para uma futura aplicação

1. Fazer backup de `/opt/arbian/docker-compose.yml`, do vhost de `api.arbian.com.br` e do snippet `arbian-og-proxy.conf`.
2. Mesclar `compose.override.yml` com o Compose existente e revisar a configuração resolvida com `docker compose config`.
3. Copiar `deploy/nginx/api-active-upstream.conf` para `/etc/nginx/conf.d/api-active-upstream.conf`. Para a configuração atual, o conteúdo inicial aponta para a porta `3100`:

   ```nginx
   upstream arbian_api_active {
       server 127.0.0.1:3100;
       keepalive 32;
   }
   ```

4. Alterar os dois destinos Nginx que hoje apontam diretamente para `127.0.0.1:3100` para `proxy_pass http://arbian_api_active;`: o vhost `api.arbian.com.br` e o snippet de preview Open Graph. O arquivo versionado `../nginx/arbian-og-proxy.conf` já usa esse upstream.
5. Rodar `nginx -t` e confirmar que o upstream inicial ainda aponta para a API atual.
6. Fazer a migração inicial: iniciar `api-green`, aguardar healthcheck, trocar o upstream, parar `api` (que até então ainda executa jobs) e iniciar `api-jobs`. Isso pode causar uma pequena pausa nos jobs agendados, mas mantém o tráfego HTTP atendido pelo slot novo.
7. Só depois da migração inicial, usar `./deploy-prod.sh` a partir da raiz do repositório da API (ou o botão de deploy do Agent HQ). O script exige a branch `main`, verifica os arquivos locais pendentes, bloqueia `.env` e arquivos de credencial, registra as demais alterações em um commit e então envia `main`, atualiza o checkout remoto e chama este `deploy.sh`. Nada é descartado. Para validar apenas as regras locais sem registrar, enviar ou publicar, execute `./deploy-prod.sh --dry-run`.

## Rollback

Antes de reutilizar um slot parado para outro deploy, o container do slot anterior continua guardado. Para voltar, iniciar esse container, aguardar sua prontidão e restaurar o upstream para a porta correspondente, validando com `nginx -t` antes de recarregar o Nginx. O processo `api-jobs` deve continuar na versão atual ou ser revertido separadamente se a versão anterior da API exigir compatibilidade específica.

## Limites conhecidos

- O worker antigo é parado antes do novo ser recriado para impedir jobs duplicados. Pode haver um intervalo curto sem execução de schedulers; o tráfego HTTP continua disponível.
- O healthcheck valida que o Express responde em `/api/`, mas não comprova todas as integrações externas.
- Um schema incompatível entre versões pode impedir rollback; blue-green não substitui migrações compatíveis com a versão anterior.
