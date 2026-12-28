# Releases automáticas

releases.json registra o que foi entregue. Cada entrada aparece em
_Minha Conta → Configurações → Releases_ e **é enviada aos clientes do Arbian
no WhatsApp**. Escreva title e description como mensagem para o dono do
negócio, não como changelog.

## Quem vai ler

Pequeno empreendedor (delivery, loja de produtos ou serviço com hora marcada),
que lê no celular, entre um pedido e outro, e não entende termos técnicos.

## Quando criar uma release

Crie só se as duas respostas forem "sim":

1. O recurso já está publicado e o cliente consegue usar? (mobile: versão já na loja de apps)
2. O dono do negócio, ou o cliente dele, percebe a diferença?

Não crie para refatoração, infraestrutura, logs, testes, ajuste interno ou tela
só da equipe do Arbian. Na dúvida, não crie e avise quem pediu a tarefa.
Agrupe melhorias pequenas numa única release.

## Formato

Acrescente no FIM do array:

json
{
"key": "AAAA-MM-DD-slug",
"title": "O ganho para o empreendedor",
"description": "Situação dele.\n\nO que dá para fazer agora.\n\nOnde: caminho no Arbian.",
"scopes": ["api", "portal"],
"released_at": "AAAA-MM-DD"
}

- key: única, nunca muda; minúsculas, números, ., \_, -; 3–120 caracteres.
- title e description: obrigatórios, em PT-BR.
- title: meta de até 60 caracteres (limite: 160).
- description: meta de até 400 caracteres, no máximo 3 tópicos com "- ".
- scopes (api, portal, mobile, landing, n8n) e released_at: opcionais.

## Como escrever

1. Comece pela vida dele (pedido, cliente, horário, dinheiro), não pela função.
2. Diga o que ele ganha, depois onde encontrar e se precisa fazer algo.
3. Fale "você". Frases curtas e concretas.
4. Nunca critique o jeito que ele trabalha hoje.
5. Sempre "o Arbian" (masculino).
6. O público é geral: use "sua loja" e "o que você vende". "Cardápio" só em
   recurso exclusivo de comida.
7. Não use: plataforma, sistema, dashboard, painel, automação, bot, IA, agente,
   API, webhook, bug, deploy, otimização. Para o atendimento no WhatsApp, diga
   "responde por você".
8. Não prometa vendas, clientes, faturamento nem ausência de estorno.
9. Afirme só o que foi implementado e conferido. Não invente benefício ou número.
10. Se mudar taxa, cobrança ou prazo, diga o valor, quem paga e desde quando.
11. Correção: se afetou pedido ou dinheiro, diga com clareza o que aconteceu, o
    que já funciona e o que ele precisa conferir.
12. No máximo 1 emoji. Sem saudação nem assinatura.
13. Nunca inclua detalhes internos, tokens ou dados de clientes.

## Exemplo (só o estilo; confira o caminho real)

❌ "Implementado módulo de cupons no Portal"

✅ title: "Dê um desconto para o cliente voltar"
✅ description: "Sabe aquele cliente que comprou uma vez e sumiu?\n\nAgora você
cria um cupom e manda para ele.\n\nOnde: [caminho da tela]."

## Antes de salvar

- Ele entende sem perguntar "o que é isso?"
- A primeira linha interessa a ele?
- Já dá para usar hoje?

## Importação

A API importa entradas novas (pela key) ao subir e na primeira listagem. Nunca
sobrescreve: edições, fotos e exclusões feitas no Portal são preservadas.
Entradas inválidas são ignoradas com aviso no log. Tabela: releases
(ver DB_CHANGES_NEEDED.md).
