// test.js — Teste rápido do servidor (roda com: node test.js)
// Sobe contra um servidor já rodando em http://localhost:3000 (ou $BASE_URL).
// Usa um e-mail novo a cada execução para não bater com cadastros anteriores.
const BASE = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');

let falhas = 0;
function ok(nome, cond, detalhe) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${nome}${cond ? '' : '  -> ' + JSON.stringify(detalhe)}`);
  if (!cond) falhas++;
}

async function call(method, path, body, token) {
  const r = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* corpo não-JSON */ }
  return { status: r.status, json, text };
}

(async () => {
  const email = `teste+${Date.now()}@exemplo.com`;

  let r = await call('GET', '/api/saude');
  ok('saúde responde', r.status === 200 && r.json && r.json.ok === true, r);

  r = await call('POST', '/api/auth/registrar', { nome: 'Empresa Teste', email, senha: 'senha123' });
  ok('registrar empresa', r.status === 201 && r.json.token, r);
  const token = r.json.token;

  r = await call('GET', '/api/empresa', undefined, token);
  ok('ler empresa', r.status === 200 && r.json.empresa.email === email, r);

  r = await call('PUT', '/api/empresa', {
    nome: 'Empresa Teste', telefone: '47999999999', documento: '12.345.678/0001-90',
    chave_pix: 'teste@exemplo.com', formas_pagamento: ['pix', 'boleto', 'cartao', 'a_vista'],
    boleto_opcoes: ['entrada_15_30_45'], cartao_max_parcelas: 12,
  }, token);
  ok('salvar empresa', r.status === 200 && r.json.empresa.chave_pix === 'teste@exemplo.com', r);

  r = await call('POST', '/api/obras', {
    nome: 'Obra Teste', cliente: 'Cliente Teste', telefone: '47988888888',
    orcamento_centavos: 1000000, status: 'andamento', data_inicio: '2026-12-09', previsao_fim: '2027-02-01',
  }, token);
  ok('criar obra', r.status === 201 && r.json.obra && r.json.obra.id, r);
  const obraId = r.json.obra.id;

  r = await call('POST', `/api/obras/${obraId}/itens`, {
    descricao: 'Pintura da sala', quantidade_centesimos: 2000, unidade: 'm2', valor_unit_centavos: 5000,
  }, token);
  ok('adicionar item ao orçamento', r.status === 201, r);
  ok('total do orçamento virou soma dos itens (20 m² x R$ 50 = R$ 1.000)', r.json.orcamento_centavos === 100000, r);

  r = await call('POST', `/api/obras/${obraId}/despesas`, {
    descricao: 'Tinta branca', categoria: 'material', valor_centavos: 50000, data: '2026-12-09',
  }, token);
  ok('lançar despesa', r.status === 201, r);

  r = await call('POST', `/api/obras/${obraId}/tarefas`, { titulo: 'Preparar paredes' }, token);
  ok('adicionar tarefa', r.status === 201, r);
  const tarefaId = r.json.id;
  r = await call('PATCH', `/api/obras/${obraId}/tarefas/${tarefaId}/toggle`, undefined, token);
  ok('marcar tarefa como feita', r.status === 200 && r.json.feita === 1, r);

  r = await call('POST', `/api/obras/${obraId}/parcelas/gerar`, {
    forma: 'cartao', data_base: '2026-12-10', cartao_parcelas: 3,
  }, token);
  ok('gerar 3 parcelas de cartão', r.status === 200 && r.json.parcelas && r.json.parcelas.length === 3, r);
  const parcelaId = r.json.parcelas[0].id;
  ok('parcelas somam o orçamento', r.json.parcelas.reduce((s, p) => s + p.valor_centavos, 0) === 100000, r);

  r = await call('POST', `/api/parcelas/${parcelaId}/pagar`, { data: '2026-12-10' }, token);
  ok('marcar parcela como paga', r.status === 200 && r.json.recebimento_id, r);

  r = await call('GET', `/api/obras/${obraId}`, undefined, token);
  ok('ler obra com detalhe', r.status === 200 && r.json.obra.recebido_centavos > 0, r);
  ok('recebido da obra bate com a parcela paga', r.json.obra.recebido_centavos === r.json.parcelas[0].valor_centavos, r);

  r = await call('GET', '/api/totais', undefined, token);
  ok('totais gerais', r.status === 200 && r.json.orcado_centavos === 100000 && r.json.gasto_centavos === 50000, r);

  // Mão de obra terceirizada: combina valor, paga aos poucos, vira despesa.
  r = await call('POST', `/api/obras/${obraId}/terceirizados`, {
    nome: 'João', telefone: '47977777777', servico: 'Pedreiro', valor_combinado_centavos: 30000,
  }, token);
  ok('cadastrar terceirizado', r.status === 201 && r.json.id, r);
  const tercId = r.json.id;

  r = await call('GET', `/api/obras/${obraId}`, undefined, token);
  ok('valor combinado desconta do pode gastar', r.json.obra.mao_obra_combinado_centavos === 30000 && r.json.obra.mao_obra_a_pagar_centavos === 30000 && r.json.obra.pode_gastar_centavos === 20000, r);
  ok('obra lista o terceirizado', r.json.terceirizados.length === 1 && r.json.terceirizados[0].pago_centavos === 0, r);

  r = await call('POST', `/api/obras/${obraId}/terceirizados/${tercId}/pagamentos`, {
    valor_centavos: 10000, data: '2026-12-10', forma_pagamento: 'pix',
  }, token);
  ok('pagar parte ao terceirizado', r.status === 201 && r.json.a_pagar_centavos === 20000, r);
  const pagTercId = r.json.id;

  r = await call('GET', `/api/obras/${obraId}`, undefined, token);
  ok('pagamento virou despesa de mão de obra', r.json.obra.gasto_centavos === 60000 && r.json.despesas.some((d) => d.categoria === 'mao_de_obra' && d.valor_centavos === 10000), r);
  ok('pago e a pagar do terceirizado', r.json.obra.mao_obra_pago_centavos === 10000 && r.json.obra.mao_obra_a_pagar_centavos === 20000 && r.json.obra.pode_gastar_centavos === 20000, r);

  r = await call('POST', `/api/obras/${obraId}/terceirizados/${tercId}/pagamentos`, {
    valor_centavos: 25000, data: '2026-12-10', forma_pagamento: 'pix',
  }, token);
  ok('não deixa pagar mais que o a pagar', r.status === 400, r);

  r = await call('PUT', `/api/obras/${obraId}/terceirizados/${tercId}`, { valor_combinado_centavos: 5000 }, token);
  ok('não deixa baixar o combinado abaixo do já pago', r.status === 400, r);

  r = await call('PUT', `/api/obras/${obraId}/terceirizados/${tercId}`, { valor_combinado_centavos: 40000 }, token);
  ok('aumentar o valor combinado', r.status === 200, r);

  r = await call('DELETE', `/api/obras/${obraId}/terceirizados/${tercId}/pagamentos/${pagTercId}`, undefined, token);
  ok('desfazer pagamento ao terceirizado', r.status === 200, r);

  r = await call('GET', `/api/obras/${obraId}`, undefined, token);
  ok('desfazer pagamento estorna a despesa', r.json.obra.gasto_centavos === 50000 && r.json.obra.mao_obra_pago_centavos === 0 && r.json.obra.mao_obra_a_pagar_centavos === 40000, r);

  r = await call('DELETE', `/api/obras/${obraId}/terceirizados/${tercId}`, undefined, token);
  ok('excluir terceirizado sem pagamentos', r.status === 200, r);

  r = await call('GET', '/api/totais', undefined, token);
  ok('totais incluem a pagar de mão de obra', r.status === 200 && r.json.mao_obra_a_pagar_centavos === 0, r);

  // Comissões: quem indica recebe de 5% a 50% do LUCRO da obra
  // (orçamento − gastos sem comissão − a pagar de terceirizados), não do total.
  r = await call('POST', `/api/obras/${obraId}/comissoes`, {
    nome: 'Carlos', telefone: '47966666666', percentual_centesimos: 1000,
  }, token);
  ok('cadastrar comissão de 10%', r.status === 201 && r.json.id, r);
  const comId = r.json.id;

  r = await call('GET', `/api/obras/${obraId}`, undefined, token);
  ok('comissão é 10% do lucro (R$ 1.000 − R$ 500 = R$ 500)', r.json.obra.comissao_combinado_centavos === 5000 && r.json.obra.comissao_a_pagar_centavos === 5000 && r.json.obra.pode_gastar_centavos === 45000 && r.json.obra.lucro_base_comissao_centavos === 50000, r);
  ok('obra lista a comissão', r.json.comissoes.length === 1 && r.json.comissoes[0].valor_centavos === 5000 && r.json.comissoes[0].pago_centavos === 0, r);

  r = await call('POST', `/api/obras/${obraId}/terceirizados`, {
    nome: 'João 2', servico: 'Pedreiro', valor_combinado_centavos: 20000,
  }, token);
  ok('terceirizado para testar a base do lucro', r.status === 201 && r.json.id, r);
  const terc2Id = r.json.id;

  r = await call('GET', `/api/obras/${obraId}`, undefined, token);
  ok('a pagar do terceirizado reduz o lucro base da comissão', r.json.obra.comissao_combinado_centavos === 3000 && r.json.obra.comissao_a_pagar_centavos === 3000 && r.json.obra.pode_gastar_centavos === 27000, r);

  r = await call('DELETE', `/api/obras/${obraId}/terceirizados/${terc2Id}`, undefined, token);
  ok('remover o terceirizado do teste', r.status === 200, r);

  r = await call('POST', `/api/obras/${obraId}/comissoes/${comId}/pagamentos`, {
    valor_centavos: 4000, data: '2026-12-10', forma_pagamento: 'pix',
  }, token);
  ok('pagar parte da comissão', r.status === 201 && r.json.a_pagar_centavos === 1000, r);
  const pagComId = r.json.id;

  r = await call('GET', `/api/obras/${obraId}`, undefined, token);
  ok('pagamento da comissão virou despesa', r.json.obra.gasto_centavos === 54000 && r.json.despesas.some((d) => d.categoria === 'comissao' && d.valor_centavos === 4000), r);
  ok('pago e a pagar da comissão', r.json.obra.comissao_pago_centavos === 4000 && r.json.obra.comissao_a_pagar_centavos === 1000 && r.json.obra.pode_gastar_centavos === 45000, r);

  r = await call('POST', `/api/obras/${obraId}/comissoes/${comId}/pagamentos`, {
    valor_centavos: 7000, data: '2026-12-10', forma_pagamento: 'pix',
  }, token);
  ok('não deixa pagar comissão além do a pagar', r.status === 400, r);

  r = await call('PUT', `/api/obras/${obraId}/comissoes/${comId}`, { percentual_centesimos: 6000 }, token);
  ok('não aceita comissão de 60%', r.status === 400, r);

  r = await call('PUT', `/api/obras/${obraId}/comissoes/${comId}`, { percentual_centesimos: 2000 }, token);
  ok('mudar comissão para 20%', r.status === 200, r);

  r = await call('DELETE', `/api/obras/${obraId}/comissoes/${comId}/pagamentos/${pagComId}`, undefined, token);
  ok('desfazer pagamento da comissão', r.status === 200, r);

  r = await call('GET', `/api/obras/${obraId}`, undefined, token);
  ok('desfazer pagamento estorna a despesa de comissão', r.json.obra.gasto_centavos === 50000 && r.json.obra.comissao_pago_centavos === 0 && r.json.obra.comissao_a_pagar_centavos === 10000, r);

  r = await call('DELETE', `/api/obras/${obraId}/comissoes/${comId}`, undefined, token);
  ok('excluir comissão sem pagamentos', r.status === 200, r);

  r = await call('GET', '/api/totais', undefined, token);
  ok('totais incluem a pagar de comissão', r.status === 200 && r.json.comissao_a_pagar_centavos === 0, r);

  r = await call('GET', '/api/relatorio/lucro?mes=2026-12', undefined, token);
  ok('relatório de lucro do mês', r.status === 200 && r.json.por_obra.length === 1, r);

  r = await call('GET', '/api/financeiro', undefined, token);
  ok('financeiro geral lista parcelas', r.status === 200 && r.json.parcelas.length === 3, r);

  r = await call('POST', `/api/obras/${obraId}/portal/gerar`, undefined, token);
  ok('gerar link do portal do cliente', r.status === 200 && r.json.token, r);
  const portalToken = r.json.token;
  r = await call('GET', `/api/public/portal/${portalToken}`);
  ok('portal público abre sem login', r.status === 200 && r.json.obra && r.json.obra.nome === 'Obra Teste', r);

  r = await call('GET', '/api/obras', undefined, 'token-invalido');
  ok('sem token não entra', r.status === 401, r);

  console.log(falhas === 0 ? '\nTUDO CERTO.' : `\n${falhas} FALHA(S).`);
  process.exit(falhas === 0 ? 0 : 1);
})().catch((e) => {
  console.error('ERRO no teste:', e.message);
  process.exit(1);
});
