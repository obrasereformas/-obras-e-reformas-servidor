# Obras e Reformas — Servidor

Servidor (API) do aplicativo **Obras e Reformas**. É ele que guarda os dados de
verdade: obras, clientes, orçamentos, despesas, recebimentos, parcelas,
equipe, diário de obra, agenda e o resto. Sem ele, o aplicativo de celular
só guarda os dados enquanto está aberto. Com ele, tudo fica salvo e o
aplicativo da loja e a versão do Muse passam a mostrar as mesmas obras.

- **Linguagem:** Node.js (sem dependências no modo local; só o pacote `pg`
  para Postgres, usado na hospedagem).
- **Banco:** SQLite (arquivo local, para testar no computador) ou Postgres
  (na hospedagem — obrigatório para valer, porque o disco do plano gratuito
  do Render some quando o serviço reinicia).
- **Valores de dinheiro:** sempre em **centavos** (R$ 10,50 = `1050`).
- **Datas:** `AAAA-MM-DD`. Mês: `AAAA-MM`.

## Arquivos

| Arquivo | O que é |
|---|---|
| `server.js` | O servidor inteiro: rotas, regras e autenticação |
| `db.js` | Banco de dados (SQLite ou Postgres) e as tabelas |
| `package.json` | Nome, scripts e a dependência `pg` |
| `render.yaml` | Cria o serviço no Render com 1 clique (Blueprint) |
| `.env.example` | Modelo de configuração (copiar para `.env`) |
| `test.js` | Teste rápido: cadastra empresa, obra, parcelas e confere tudo |
| `README.md` | Este arquivo |
| `RESUMO.md` | Explicação simples para o Luis |

## Rodar no computador

Pré-requisito: Node.js 22 ou mais novo.

```bash
cd reforma-na-mao-servidor
npm install
node server.js
# Obras e Reformas — servidor no ar em http://0.0.0.0:3000 (banco: sqlite)
```

O banco local é o arquivo `data/reforma-na-mao.db`, criado sozinho. Para
testar tudo de uma vez (com o servidor rodando):

```bash
node test.js
# ... 21 testes PASS/FAIL ... TUDO CERTO.
```

Para apontar para um Postgres local ou remoto:

```bash
DATABASE_URL=postgres://usuario:senha@host:5432/banco node server.js
```

## Autenticação

Cada empresa se cadastra com **e-mail + senha** e recebe um **token**.
Toda chamada (exceto cadastro, login e os links públicos) precisa enviar:

```
Authorization: Bearer <token>
```

Uma empresa só enxerga os próprios dados. O token dura 30 dias. Senhas são
guardadas com scrypt (nunca em texto claro). O login bloqueia depois de 20
tentativas erradas em 15 minutos.

## API

Base: `https://SEU-SERVIDOR/` (local: `http://localhost:3000`).

### Saúde

| Método | Rota | Para que |
|---|---|---|
| GET | `/` | Diz que o servidor está no ar |
| GET | `/api/saude` | Saúde + qual banco está em uso |

### Conta da empresa

| Método | Rota | Corpo / resposta |
|---|---|---|
| POST | `/api/auth/registrar` | `{nome, email, senha, telefone?}` → `{token, empresa}` |
| POST | `/api/auth/entrar` | `{email, senha}` → `{token, empresa}` |
| POST | `/api/auth/sair` | Apaga o token |
| GET | `/api/empresa` | Dados da empresa |
| PUT | `/api/empresa` | Salva empresa: `nome, telefone, endereco, cep, numero, documento, chave_pix, formas_pagamento[], boleto_opcoes[], cartao_max_parcelas, pagamento_detalhes` |
| POST | `/api/empresa/logo` | `{data_base64, mime_type}` — logo em JPEG/PNG base64 |
| DELETE | `/api/empresa/logo` | Remove a logo |
| GET | `/api/empresa/logo` | Devolve a logo em base64 |
| POST | `/api/empresa/cartao/gerar` | Gera o link público do cartão digital → `{token}` |
| POST | `/api/empresa/cartao/revogar` | Desliga o link do cartão |

### Obras

| Método | Rota | Para que |
|---|---|---|
| GET | `/api/obras` | Lista obras com totais (gasto, recebido, falta receber, saldo, progresso, quanto ainda pode gastar) |
| POST | `/api/obras` | Cria obra: `nome, cliente, orcamento_centavos, status, telefone?, endereco?, data_inicio?, previsao_fim?, notas?` |
| GET | `/api/obras/:id` | Obra completa: itens, despesas, recebimentos, tarefas, fotos (sem o arquivo), materiais, medições, extras, parcelas, diárias |
| PUT | `/api/obras/:id` | Atualiza nome, cliente, telefone, endereço, datas e notas |
| DELETE | `/api/obras/:id` | Apaga a obra e tudo que é dela |
| PATCH | `/api/obras/:id/status` | `{status}` — andamento, pausada, concluída, cancelada |
| PATCH | `/api/obras/:id/orcamento` | `{orcamento_centavos}` — valor total manual |
| PATCH | `/api/obras/:id/observacao` | `{observacao}` — descrição dos serviços do PDF/WhatsApp |
| PATCH | `/api/obras/:id/pagamento` | Formas de pagamento só desta obra: `formas_pagamento[], boleto_opcao, cartao_parcelas` |

### Filhos da obra

| Método | Rota | Para que |
|---|---|---|
| POST | `/api/obras/:id/itens` | Item do orçamento: `descricao, quantidade_centesimos, unidade?, valor_unit_centavos`. A quantidade vai x100 (2,5 m² = 2500). O total do orçamento vira a soma dos itens |
| PATCH | `/api/obras/:id/itens/:itemId/quantidade` | Ajusta a quantidade e recalcula o total |
| DELETE | `/api/obras/:id/itens/:itemId` | Apaga o item e recalcula o total |
| POST | `/api/obras/:id/despesas` | `descricao, categoria (material, mao_de_obra, equipamento, transporte, outro), valor_centavos, data` |
| DELETE | `/api/obras/:id/despesas/:id` | Apaga a despesa |
| POST | `/api/obras/:id/recebimentos` | `valor_centavos, data, descricao?, forma_pagamento?` |
| DELETE | `/api/obras/:id/recebimentos/:id` | Apaga o recebimento (não vale para recebimento de parcela) |
| POST | `/api/obras/:id/tarefas` | `{titulo}` |
| PATCH | `/api/obras/:id/tarefas/:id/toggle` | Marca/desmarca como feita |
| DELETE | `/api/obras/:id/tarefas/:id` | Apaga a tarefa |
| POST | `/api/obras/:id/fotos` | Foto do diário: `data_base64, mime_type, momento (antes, durante, depois), legenda?, tarefa_id?` |
| GET | `/api/obras/:id/fotos/:id` | Uma foto com o arquivo em base64 |
| DELETE | `/api/obras/:id/fotos/:id` | Apaga a foto |
| POST | `/api/obras/:id/materiais` | `nome, quantidade_centesimos, unidade?, tarefa_id?` |
| PATCH | `/api/obras/:id/materiais/:id/toggle` | Marca/desmarca como comprado |
| DELETE | `/api/obras/:id/materiais/:id` | Apaga o material |
| POST | `/api/obras/:id/medicoes` | `descricao, valor_centavos, vencimento?, tarefa_id?` |
| POST | `/api/obras/:id/medicoes/:id/recebida` | `{data?}` — marca como recebida e lança o recebimento |
| DELETE | `/api/obras/:id/medicoes/:id` | Apaga a medição pendente |
| POST | `/api/obras/:id/extras` | `descricao, valor_centavos` — fica aguardando o cliente |
| POST | `/api/obras/:id/extras/:id/aprovar` | Aprova: vira item do orçamento (se o total era manual, ele vira o item "Orçamento original" antes) |
| POST | `/api/obras/:id/extras/:id/recusar` | Recusa o extra |
| DELETE | `/api/obras/:id/extras/:id` | Apaga o extra aguardando |

### Mão de obra terceirizada

O empreiteiro combina um valor com o terceirizado (ex.: pedreiro) e vai pagando aos poucos. O valor combinado que ainda não foi pago desconta do "pode gastar" da obra. Cada pagamento vira despesa de mão de obra, então o gasto e o lucro ficam certos sem lançar duas vezes. Na tela de Despesas, ao lançar uma despesa de mão de obra o aplicativo pode escolher o terceirizado — nesse caso ele registra o pagamento aqui, e não uma despesa solta.

| Método | Rota | Para que |
|---|---|---|
| POST | `/api/obras/:id/terceirizados` | Cadastra: `nome, servico, valor_combinado_centavos, telefone?` |
| PUT | `/api/obras/:id/terceirizados/:id` | Edita nome, telefone, serviço e valor combinado (não deixa baixar abaixo do já pago) |
| DELETE | `/api/obras/:id/terceirizados/:id` | Exclui (só sem pagamentos) |
| POST | `/api/obras/:id/terceirizados/:id/pagamentos` | Registra pagamento: `valor_centavos, data, forma_pagamento?, observacao?` — cria a despesa de mão de obra. Não deixa pagar mais que o a pagar |
| DELETE | `/api/obras/:id/terceirizados/:id/pagamentos/:id` | Desfaz o pagamento e estorna a despesa |

`GET /api/obras/:id` devolve `terceirizados[]` (cada um com `pago_centavos` e `a_pagar_centavos`), `pagamentos_terceirizado[]`, e na obra `mao_obra_combinado_centavos`, `mao_obra_pago_centavos` e `mao_obra_a_pagar_centavos`. `GET /api/totais` inclui `mao_obra_a_pagar_centavos` de todas as obras.

### Comissões

Alguém indica um serviço e recebe de 5% a 50% do LUCRO da obra, não do valor total: lucro = orçamento − gastos (sem contar comissões) − valores a pagar de terceirizados. Ex.: obra de R$ 12.000, pedreiro cobra R$ 10.000, lucro de R$ 2.000; comissão de 10% = R$ 200. Cada pagamento vira despesa de comissão, e o a pagar desconta do "pode gastar", como o terceirizado.

| Método | Rota | Para que |
|---|---|---|
| POST | `/api/obras/:id/comissoes` | Cadastra: `nome, percentual_centesimos (500 a 5000), telefone?` |
| PUT | `/api/obras/:id/comissoes/:id` | Edita nome, telefone e percentual (não deixa o valor ficar abaixo do já pago) |
| DELETE | `/api/obras/:id/comissoes/:id` | Exclui (só sem pagamentos) |
| POST | `/api/obras/:id/comissoes/:id/pagamentos` | Registra pagamento: `valor_centavos, data, forma_pagamento?, observacao?` — cria a despesa de comissão. Não deixa pagar mais que o a pagar |
| DELETE | `/api/obras/:id/comissoes/:id/pagamentos/:id` | Desfaz o pagamento e estorna a despesa |

`GET /api/obras/:id` devolve `comissoes[]` (cada uma com `valor_centavos`, `pago_centavos` e `a_pagar_centavos`), `pagamentos_comissao[]`, e na obra `comissao_combinado_centavos`, `comissao_pago_centavos` e `comissao_a_pagar_centavos`. `GET /api/totais` inclui `comissao_a_pagar_centavos` de todas as obras. A categoria `comissao` também vale para despesas lançadas à mão.

### Financeiro (parcelas)

| Método | Rota | Para que |
|---|---|---|
| GET | `/api/financeiro` | Parcelas de todas as obras + totais (recebido, vencido, a receber) |
| POST | `/api/obras/:id/parcelas/gerar` | `{forma, data_base, boleto_opcao?, cartao_parcelas?}` — monta o plano (ver regras abaixo) |
| POST | `/api/parcelas/:id/pagar` | `{data?}` — marca como paga e lança o recebimento |
| POST | `/api/parcelas/:id/desfazer` | Desfaz o pagamento (apaga o recebimento) |
| PATCH | `/api/parcelas/:id` | Edita valor e vencimento (se paga, o recebimento acompanha) |

**Regras das parcelas (iguais às do app no Muse):**

- Pix e à vista: pagamento único no valor total, vencendo na data base.
- Cartão: N parcelas iguais (de 1x a 12x), vencendo mês a mês.
- Boleto `15_30_45`: 3 parcelas iguais em 15, 30 e 45 dias.
- Boleto `entrada_15_30_45` ou `entrada_30_60_90`: entrada de **25%** na data
  base e o resto em 3 parcelas iguais nos prazos. Para mudar os 25%, altere
  `ENTRADA_BOLETO_PCT` no `server.js`.
- Não deixa refazer o plano enquanto houver parcela paga.

### Equipe, diárias e catálogo

| Método | Rota | Para que |
|---|---|---|
| GET | `/api/equipe` | Lista a equipe |
| POST | `/api/equipe` | `{nome, diaria_centavos}` |
| DELETE | `/api/equipe/:id` | Apaga a pessoa (e as diárias dela) |
| POST | `/api/obras/:id/diarias` | `{pessoa_id, data, tipo (inteira, meia)}` |
| DELETE | `/api/obras/:id/diarias/:id` | Apaga a diária não paga |
| POST | `/api/obras/:id/diarias/:pessoaId/pagar` | Paga as diárias pendentes e lança o total como despesa de mão de obra (meia diária vale metade) |
| GET | `/api/catalogo` | Serviços frequentes |
| POST | `/api/catalogo` | `{descricao, valor_unit_centavos, unidade?}` |
| DELETE | `/api/catalogo/:id` | Apaga o serviço |

### Agenda, relatório e totais

| Método | Rota | Para que |
|---|---|---|
| GET | `/api/agenda?inicio=AAAA-MM-DD&fim=AAAA-MM-DD` | Compromissos + vencimentos de parcelas + inícios/fins de obras no período |
| POST | `/api/compromissos` | `{titulo, data, hora?, tipo?, obra_id?}` |
| PUT | `/api/compromissos/:id` | Edita o compromisso |
| DELETE | `/api/compromissos/:id` | Apaga o compromisso |
| GET | `/api/relatorio/lucro?mes=AAAA-MM` | Entrou, saiu e lucro do mês, por obra e no total, com lucro acumulado |
| GET | `/api/totais` | Totais gerais: orçado, recebido, gasto, saldo, a receber, vencido |
| GET | `/api/portfolio` | Obras com foto "antes" e "depois" (kit profissional) |

### Portal do cliente e cartão (links públicos, sem login)

| Método | Rota | Para que |
|---|---|---|
| POST | `/api/obras/:id/portal/gerar` | Gera o link do portal da obra → `{token}` |
| POST | `/api/obras/:id/portal/revogar` | Desliga o link |
| GET | `/api/public/portal/:token` | O que o cliente vê: andamento, tarefas, fotos, valores, parcelas e extras (sem custos internos) |
| POST | `/api/public/portal/:token/extra/:id` | `{aprovado: true/false}` — o cliente aprova ou recusa um extra |
| GET | `/api/public/cartao/:token` | Cartão digital público da empresa + portfólio |
| GET | `/api/public/pdf/:token` | Dados do orçamento para o cliente baixar o PDF (o PDF é gerado no celular) |

## Colocar na internet de graça (passo a passo)

O servidor precisa estar na internet para o aplicativo de celular falar com
ele. O caminho gratuito que funciona:

### Passo 1 — Banco de dados gratuito (Supabase)

1. Crie uma conta grátis em https://supabase.com (botão "Start your project",
   pode entrar com a conta do Google).
2. "New project": dê um nome (ex.: `reforma-na-mao`), crie uma senha forte
   para o banco e **anote a senha**.
3. Espere o projeto ficar pronto (1 ou 2 minutos).
4. No menu, vá em **Project Settings > Database > Connection string**,
   escolha **URI** e copie a linha. Ela é mais ou menos assim:
   `postgres://postgres:SUA_SENHA@db.xxxxx.supabase.co:5432/postgres`
   Troque `SUA_SENHA` pela senha que você criou.
5. Guarde essa linha: ela é a `DATABASE_URL`.

Limites do grátis: banco de 500 MB (sobra para milhares de obras) e o projeto
pausa depois de 7 dias sem ninguém usar — volta com 1 clique no painel do
Supabase. Não expira.

### Passo 2 — Servidor gratuito (Render)

1. Crie uma conta grátis em https://render.com (pode entrar com o GitHub
   ou com o Google).
2. Suba o código desta pasta para um repositório no GitHub (conta grátis):
   crie um repositório chamado `reforma-na-mao-servidor` e envie os arquivos
   (`server.js`, `db.js`, `package.json`, `render.yaml`, etc.).
3. No Render: **New > Web Service** e conecte o repositório. Ou use
   **New > Blueprint** e aponte para o repositório (o arquivo `render.yaml`
   já cria o serviço).
4. Confira: Runtime `Node`, Build Command `npm install`, Start Command
   `node server.js`, plano **Free**.
5. Em **Environment**, crie a variável `DATABASE_URL` e cole a linha do
   Supabase (passo 1).
6. Clique em **Deploy**. Quando terminar, o Render mostra um endereço, por
   exemplo `https://reforma-na-mao-servidor.onrender.com`.
7. Teste no navegador: abra `https://SEU-ENDERECO.onrender.com/api/saude`.
   Tem que aparecer `{"ok":true,"banco":"postgres"}`.
8. Teste completo (no computador, com o servidor da nuvem):
   `BASE_URL=https://SEU-ENDERECO.onrender.com node test.js`

Atenção: no plano gratuito o Render **dorme depois de 15 minutos sem uso**.
A primeira chamada depois de um tempo parado pode demorar uns 50 segundos
para acordar. Isso é normal no grátis — o aplicativo precisa esperar essa
primeira resposta. No plano pago (US$ 7/mês) ele nunca dorme.

### Passo 3 — Ligar o aplicativo de celular no servidor

No aplicativo de celular (o artefato `reforma-na-mao`), troque o endereço
base da API para o endereço do Render (`https://SEU-ENDERECO.onrender.com`).
A partir daí o aplicativo passa a salvar no servidor: fechar o aplicativo
não apaga mais nada, e os dados aparecem em qualquer celular com a mesma
conta da empresa.

### Passo 4 — Sincronizar com a versão do Muse

A versão do Muse (`gerenciador-de-obras`) hoje salva os dados dentro do
Muse. Para as duas mostrarem as mesmas obras, as ações dela precisam chamar
esta mesma API (mesmo endereço, mesmo login da empresa). Isso é uma
adaptação no aplicativo do Muse — o servidor já está pronto para receber
essas chamadas. Não é automático: é o próximo passo depois do deploy.

## Custos

| Item | Para começar | Quando crescer |
|---|---|---|
| Servidor (Render) | US$ 0 (Free; dorme após 15 min parado) | US$ 7/mês (Starter; nunca dorme) |
| Banco (Supabase) | US$ 0 (Free; 500 MB; pausa após 7 dias sem uso) | US$ 25/mês (Pro; 8 GB) |
| Google Play (conta de desenvolvedor) | US$ 25, uma vez só | — |
| Apple (conta de desenvolvedor) | US$ 99/ano (só se for lançar na Apple) | US$ 99/ano |
| Domínio próprio (opcional) | — | ~R$ 40 a 60/ano |

O servidor é **um valor único por mês, não é por cliente**: com 1 cliente ou
100 clientes, o preço do servidor é o mesmo (até o limite do plano). A conta
da loja é separada e é paga uma vez só (Google) ou por ano (Apple).

## Segurança e limites — ler antes de vender

- As senhas usam scrypt e os tokens duram 30 dias. Não existe "ver senha".
- Cada empresa só vê os dados dela (tudo é filtrado por `empresa_id`).
- **Faça backup do banco**: no Supabase gratuito, exporte os dados de vez
  em quando (Table Editor > ... > Export) até ter uma rotina de backup.
- Fotos e logo ficam guardadas em base64 dentro do banco. Funciona para
  começar; quando o uso crescer, o certo é migrar as fotos para um
  armazenamento de arquivos (ex.: Supabase Storage, também gratuito no
  começo).
- O caminho Postgres foi revisado no código, mas o teste automático local
  (`node test.js`) rodou contra SQLite. Depois do deploy, rode o teste
  contra a nuvem (`BASE_URL=... node test.js`) antes de entregar o
  aplicativo aos clientes.
- A entrada do boleto é 25% do orçamento (constante `ENTRADA_BOLETO_PCT`
  no `server.js`). Se o Luis quiser outro percentual, é uma linha só.
- O servidor não gera o PDF do orçamento: ele devolve os dados e o
  aplicativo gera o PDF no celular, como já faz hoje.
- O servidor não envia WhatsApp nem Pix sozinho: ele devolve os dados e o
  aplicativo abre o WhatsApp com a mensagem pronta, como já faz hoje.
