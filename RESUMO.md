# Resumo — o servidor do Obras e Reformas

## O que é o servidor

É o "cofre" do aplicativo. Hoje o aplicativo de celular guarda os dados só
enquanto está aberto — fechou, apagou. Com o servidor, tudo o que você
cadastrar fica guardado para sempre: clientes, obras, orçamentos, despesas,
recebimentos, parcelas, equipe, diário com fotos, agenda e o resto. E é ele
que faz o aplicativo da loja e a versão do Muse mostrarem as mesmas obras.

## O que já está pronto

- O código do servidor, testado no computador: cadastra empresa, cria obra,
  monta orçamento, lança despesa, gera parcelas, marca como pago, mostra
  totais e o relatório de lucro — 21 testes passaram, mais 17 conferências
  de boleto, extras, diárias, agenda e segurança (uma empresa não vê os
  dados da outra).
- O guia de como colocar ele na internet de graça (no `README.md`).

## O que ainda falta o Luis fazer

1. **Criar a conta grátis do banco (Supabase)** — é onde os dados ficam
   guardados. Conta grátis, sem cartão. Eu guio passo a passo.
2. **Criar a conta grátis do servidor (Render)** — é onde o servidor fica
   ligado na internet. Conta grátis, sem cartão. Eu guio passo a passo.
3. **Criar a conta de desenvolvedor do Google Play** — US$ 25, paga uma
   vez só. É o que permite publicar o aplicativo na loja. Eu guio passo
   a passo.

Nada disso precisa de pagamento agora: o banco e o servidor começam de
graça. Só o Google Play cobra os US$ 25, quando for publicar.

## Quanto custa depois

- Servidor: US$ 0 no começo. Quando crescer, US$ 7 por mês (e o banco US$ 25
  por mês, só se precisar de mais espaço).
- É **um valor único por mês, não é por cliente**: com 1 cliente ou 100
  clientes, o servidor custa o mesmo.
- Google Play: US$ 25 uma vez só. Apple: US$ 99 por ano (só se lançar lá).

## O que o servidor NÃO faz

- Não aparece para o cliente: ele só guarda os dados. O aplicativo continua
  sendo o Obras e Reformas, sem o nome do Muse.
- Não envia WhatsApp nem Pix sozinho: o aplicativo continua abrindo o
  WhatsApp com a mensagem pronta, como já faz hoje.
- Não gera o PDF: o aplicativo continua gerando o PDF no celular.
- Não sincroniza sozinho com a versão do Muse: o servidor já está pronto
  para isso, mas ligar as duas versões é o próximo passo, depois que o
  servidor estiver na internet.
