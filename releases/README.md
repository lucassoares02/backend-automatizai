# Releases automáticas

`releases.json` é o registro das releases (o que foi implementado) exibidas para
o admin do sistema em **Minha Conta → Configurações → Releases** do Portal.

**Ao concluir o desenvolvimento de um recurso** (API, Portal, Mobile, landing…),
acrescente uma entrada no FIM do array:

```json
{
  "key": "2026-12-15-nome-curto-do-recurso",
  "title": "Título curto, voltado ao usuário (até 160 caracteres)",
  "description": "O que mudou e onde encontrar. Pode ter várias linhas e tópicos com \"- \".",
  "scopes": ["api", "portal"],
  "released_at": "2026-12-15"
}
```

Regras:

- `key` é única e nunca muda (minúsculas, números, `.`, `_`, `-`; 3–120
  caracteres). Use `AAAA-MM-DD-slug`.
- `title` e `description` são obrigatórios; escreva em PT-BR, para o admin
  (sem detalhes técnicos internos, tokens ou dados de clientes).
- `scopes` é opcional (`api`, `portal`, `mobile`, `landing`, `n8n`…).
- `released_at` é opcional (data `AAAA-MM-DD`); sem ela vale a data da importação.
- Correções pequenas podem ser agrupadas numa única release.

Como funciona: a API importa as entradas novas (pela `key`) ao subir e na
primeira listagem. A importação nunca sobrescreve: edições, fotos e exclusões
feitas pelo admin no Portal são preservadas. Entradas inválidas são ignoradas
com aviso no log. Tabela: `releases` (ver `DB_CHANGES_NEEDED.md`).
