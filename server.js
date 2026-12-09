// server.js — Servidor do Reforma na Mão
// API REST em JSON para o aplicativo de celular (e para a versão do Muse sincronizar).
// Sem dependências externas no modo SQLite: só Node.js. O pacote "pg" só é usado
// quando DATABASE_URL existe (Postgres na hospedagem).
//
// Como rodar local:  node server.js        (usa data/reforma-na-mao.db)
// Como rodar na nuvem: DATABASE_URL=postgres://... node server.js
// Porta: variável PORT (padrão 3000).
//
// Autenticação: cada empresa se cadastra com e-mail + senha e recebe um token
// (Authorization: Bearer <token>). Todos os dados são filtrados por empresa_id:
// uma empresa nunca enxerga os dados da outra.
//
// Valores de dinheiro sempre em CENTAVOS (R$ 10,50 = 1050). Datas AAAA-MM-DD.

const http = require('node:http');
const crypto = require('node:crypto');
const db = require('./db');

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const BODY_LIMIT = 10 * 1024 * 1024; // 10 MB (fotos em base64 cabem aqui)
const TOKEN_DIAS = 30;

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

function agoraIso() {
  return new Date().toISOString();
}

function hojeStr() {
  return new Date().toISOString().slice(0, 10);
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function erro(res, status, mensagem) {
  send(res, status, { ok: false, erro: mensagem });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > BODY_LIMIT) {
        reject(new Error('corpo muito grande (limite de 10 MB)'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const text = await readBody(req);
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('JSON inválido'), { status: 400 });
  }
}

// Validação simples (mesmas regras do app no Muse).
const RE_DATA = /^\d{4}-\d{2}-\d{2}$/;
const RE_MES = /^\d{4}-\d{2}$/;
const FORMAS = ['pix', 'boleto', 'cartao', 'a_vista'];
const STATUS_OBRA = ['andamento', 'pausada', 'concluida', 'cancelada'];
const CATEGORIAS = ['material', 'mao_de_obra', 'equipamento', 'transporte', 'comissao', 'outro'];
const BOLETO_OPCOES = ['entrada_15_30_45', 'entrada_30_60_90', '15_30_45'];
const MOMENTOS = ['antes', 'durante', 'depois'];

function reqStr(v, campo, min = 1, max = 200) {
  if (typeof v !== 'string' || v.trim().length < min || v.length > max) {
    throw Object.assign(new Error(`campo "${campo}" inválido`), { status: 400 });
  }
  return v.trim();
}
function optStr(v, campo, max = 200) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string' || v.length > max) {
    throw Object.assign(new Error(`campo "${campo}" inválido`), { status: 400 });
  }
  return v.trim();
}
function reqInt(v, campo, min = 0, max = 99999999999) {
  if (!Number.isInteger(v) || v < min || v > max) {
    throw Object.assign(new Error(`campo "${campo}" inválido`), { status: 400 });
  }
  return v;
}
function optInt(v, campo, min = 0, max = 99999999999) {
  if (v === null || v === undefined) return null;
  return reqInt(v, campo, min, max);
}
function reqData(v, campo) {
  if (typeof v !== 'string' || !RE_DATA.test(v)) {
    throw Object.assign(new Error(`campo "${campo}" precisa ser uma data AAAA-MM-DD`), { status: 400 });
  }
  return v;
}
function optData(v, campo) {
  if (v === null || v === undefined || v === '') return null;
  return reqData(v, campo);
}
function reqEnum(v, campo, lista) {
  if (!lista.includes(v)) {
    throw Object.assign(new Error(`campo "${campo}" precisa ser um de: ${lista.join(', ')}`), { status: 400 });
  }
  return v;
}

// Soma uma quantidade de meses a uma data AAAA-MM-DD (para parcelas de cartão).
function somarMeses(dataStr, meses) {
  const [a, m, d] = dataStr.split('-').map(Number);
  const dt = new Date(Date.UTC(a, m - 1 + meses, d));
  return dt.toISOString().slice(0, 10);
}

// Soma dias a uma data AAAA-MM-DD (para parcelas de boleto).
function somarDias(dataStr, dias) {
  const dt = new Date(dataStr + 'T00:00:00Z');
  dt.setUTCDate(dt.getUTCDate() + dias);
  return dt.toISOString().slice(0, 10);
}

// Divide um valor em centavos em N partes iguais (o resto vai para as primeiras).
function dividirCentavos(total, n) {
  const base = Math.floor(total / n);
  const resto = total - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < resto ? 1 : 0));
}

// ---------------------------------------------------------------------------
// Autenticação — senha com scrypt + token aleatório guardado no banco.
// ---------------------------------------------------------------------------

function hashSenha(senha, salt) {
  return crypto.scryptSync(senha, salt, 64).toString('hex');
}

function novoToken() {
  return crypto.randomBytes(32).toString('hex');
}

// Limite simples contra tentativa de senha: 20 tentativas por IP a cada 15 min.
const tentativasLogin = new Map();
function loginBloqueado(ip) {
  const agora = Date.now();
  const reg = tentativasLogin.get(ip);
  if (!reg) return false;
  if (agora - reg.inicio > 15 * 60 * 1000) {
    tentativasLogin.delete(ip);
    return false;
  }
  return reg.count >= 20;
}
function registrarTentativa(ip) {
  const agora = Date.now();
  const reg = tentativasLogin.get(ip);
  if (!reg || agora - reg.inicio > 15 * 60 * 1000) {
    tentativasLogin.set(ip, { inicio: agora, count: 1 });
  } else {
    reg.count += 1;
  }
}

// Devolve o id da empresa dona do token, ou null.
async function empresaDoToken(req) {
  const auth = req.headers.authorization || '';
  const m = auth.match(/^Bearer\s+(.+)$/);
  if (!m) return null;
  const sessao = await db.get(
    'SELECT empresa_id, expira_em FROM sessoes WHERE token = ?',
    [m[1]]
  );
  if (!sessao) return null;
  if (new Date(sessao.expira_em).getTime() < Date.now()) return null;
  return sessao.empresa_id;
}

async function exigirAuth(req, res) {
  const empresaId = await empresaDoToken(req);
  if (!empresaId) {
    erro(res, 401, 'não autenticado — envie Authorization: Bearer <token>');
    return null;
  }
  return empresaId;
}

// Busca uma obra da empresa (ou responde 404).
async function obraDaEmpresa(empresaId, obraId) {
  return db.get('SELECT * FROM obras WHERE id = ? AND empresa_id = ?', [obraId, empresaId]);
}

function publicEmpresa(e) {
  if (!e) return null;
  return {
    id: e.id,
    nome: e.nome,
    email: e.email,
    telefone: e.telefone,
    endereco: e.endereco,
    cep: e.cep,
    numero: e.numero,
    documento: e.documento,
    chave_pix: e.chave_pix,
    formas_pagamento: db.parseJson(e.formas_pagamento, ['pix']),
    boleto_opcoes: db.parseJson(e.boleto_opcoes, ['entrada_15_30_45']),
    cartao_max_parcelas: e.cartao_max_parcelas,
    pagamento_detalhes: e.pagamento_detalhes,
    tem_logo: !!e.logo_base64,
    criado_em: e.criado_em,
  };
}

function publicObra(o) {
  return {
    id: o.id,
    nome: o.nome,
    cliente: o.cliente,
    telefone: o.telefone,
    endereco: o.endereco,
    orcamento_centavos: o.orcamento_centavos,
    status: o.status,
    data_inicio: o.data_inicio,
    previsao_fim: o.previsao_fim,
    notas: o.notas,
    observacao: o.observacao,
    formas_pagamento: db.parseJson(o.formas_pagamento, null),
    boleto_opcao: o.boleto_opcao,
    cartao_parcelas: o.cartao_parcelas,
    tem_portal: !!o.portal_token,
    criado_em: o.criado_em,
    atualizado_em: o.atualizado_em,
  };
}

// ---------------------------------------------------------------------------
// Regras de negócio (iguais às do app no Muse)
// ---------------------------------------------------------------------------

// Totais de uma obra: gasto, recebido, saldo, progresso das tarefas.
async function totaisObra(empresaId, obraId) {
  const d = await db.get(
    'SELECT COALESCE(SUM(valor_centavos),0) AS t FROM despesas WHERE obra_id = ? AND empresa_id = ?',
    [obraId, empresaId]
  );
  const r = await db.get(
    'SELECT COALESCE(SUM(valor_centavos),0) AS t FROM recebimentos WHERE obra_id = ? AND empresa_id = ?',
    [obraId, empresaId]
  );
  const t = await db.get(
    'SELECT COUNT(*) AS total, COALESCE(SUM(feita),0) AS feitas FROM tarefas WHERE obra_id = ? AND empresa_id = ?',
    [obraId, empresaId]
  );
  const gasto = d.t;
  const recebido = r.t;
  const totalTarefas = t.total;
  const feitas = t.feitas;
  return {
    gasto_centavos: gasto,
    recebido_centavos: recebido,
    progresso: totalTarefas ? Math.round((feitas / totalTarefas) * 100) : 0,
    tarefas_total: totalTarefas,
    tarefas_feitas: feitas,
  };
}

// Totais de mão de obra terceirizada de uma obra: valor combinado, já pago e a pagar.
// O que já foi pago vira despesa de mão de obra (o pagamento cria a despesa),
// então o gasto da obra já inclui o pago; o a pagar é o que ainda falta e
// desconta do "pode gastar" da obra.
async function totaisTerceirizados(empresaId, obraId) {
  const rows = await db.all(
    `SELECT t.id, t.nome, t.telefone, t.servico, t.valor_combinado_centavos,
            COALESCE(SUM(p.valor_centavos),0) AS pago_centavos
     FROM terceirizados t LEFT JOIN pagamentos_terceirizado p ON p.terceirizado_id = t.id
     WHERE t.obra_id = ? AND t.empresa_id = ?
     GROUP BY t.id, t.nome, t.telefone, t.servico, t.valor_combinado_centavos
     ORDER BY t.id`,
    [obraId, empresaId]
  );
  let combinado = 0;
  let pago = 0;
  const lista = rows.map((r) => {
    const pagoCent = r.pago_centavos;
    const aPagar = Math.max(0, r.valor_combinado_centavos - pagoCent);
    combinado += r.valor_combinado_centavos;
    pago += pagoCent;
    return {
      id: r.id, nome: r.nome, telefone: r.telefone, servico: r.servico,
      valor_combinado_centavos: r.valor_combinado_centavos,
      pago_centavos: pagoCent, a_pagar_centavos: aPagar,
    };
  });
  return { terceirizados: lista, combinado_centavos: combinado, pago_centavos: pago, a_pagar_centavos: Math.max(0, combinado - pago) };
}

// Totais de comissões de uma obra: quem indicou, percentual (5% a 50%) e valor.
// O valor em reais é calculado do LUCRO da obra, não do valor total:
//   lucro = orçamento − gastos (sem contar comissões) − valores a pagar de terceirizados.
// Ex.: obra de R$ 12.000, pedreiro cobra R$ 10.000, lucro de R$ 2.000;
// comissão de 10% = R$ 200. O que já foi pago vira despesa de comissão; o
// a pagar desconta do "pode gastar" da obra, igual ao terceirizado.
async function totaisComissoes(empresaId, obraId) {
  const obra = await db.get('SELECT orcamento_centavos FROM obras WHERE id = ? AND empresa_id = ?', [obraId, empresaId]);
  const orcamento = obra ? obra.orcamento_centavos : 0;
  const gastoSemComissao = await db.get(
    `SELECT COALESCE(SUM(valor_centavos),0) AS t FROM despesas
     WHERE obra_id = ? AND empresa_id = ? AND categoria <> 'comissao'`,
    [obraId, empresaId]
  );
  const tt = await totaisTerceirizados(empresaId, obraId);
  const baseLucro = Math.max(0, orcamento - gastoSemComissao.t - tt.a_pagar_centavos);
  const rows = await db.all(
    `SELECT c.id, c.nome, c.telefone, c.percentual_centesimos,
            COALESCE(SUM(p.valor_centavos),0) AS pago_centavos
     FROM comissoes c LEFT JOIN pagamentos_comissao p ON p.comissao_id = c.id
     WHERE c.obra_id = ? AND c.empresa_id = ?
     GROUP BY c.id, c.nome, c.telefone, c.percentual_centesimos
     ORDER BY c.id`,
    [obraId, empresaId]
  );
  let combinado = 0;
  let pago = 0;
  const lista = rows.map((r) => {
    const valorCent = Math.round((baseLucro * r.percentual_centesimos) / 10000);
    const pagoCent = r.pago_centavos;
    const aPagar = Math.max(0, valorCent - pagoCent);
    combinado += valorCent;
    pago += pagoCent;
    return {
      id: r.id, nome: r.nome, telefone: r.telefone, percentual_centesimos: r.percentual_centesimos,
      valor_centavos: valorCent, pago_centavos: pagoCent, a_pagar_centavos: aPagar,
    };
  });
  return { comissoes: lista, combinado_centavos: combinado, pago_centavos: pago, a_pagar_centavos: Math.max(0, combinado - pago), base_lucro_centavos: baseLucro };
}

// Quando a obra tem itens no orçamento, o total passa a ser a soma dos itens.
// Sem itens, o valor manual é mantido.
async function recalcOrcamento(empresaId, obraId) {
  const row = await db.get(
    'SELECT COUNT(*) AS n, COALESCE(SUM(quantidade_centesimos * valor_unit_centavos / 100),0) AS soma FROM orcamento_itens WHERE obra_id = ? AND empresa_id = ?',
    [obraId, empresaId]
  );
  if (row.n > 0) {
    // quantidade_centesimos guarda a quantidade x100 (ex.: 2,5 m² = 250).
    const total = Math.round(row.soma);
    await db.exec('UPDATE obras SET orcamento_centavos = ?, atualizado_em = ? WHERE id = ? AND empresa_id = ?', [total, agoraIso(), obraId, empresaId]);
    return total;
  }
  return null;
}

// Monta as parcelas do Financeiro a partir da forma de pagamento da obra.
// - Pix / à vista: pagamento único no valor total, vencendo na data base.
// - Cartão: N parcelas iguais, vencendo mês a mês a partir da data base.
// - Boleto 15/30/45: 3 parcelas iguais vencendo em 15, 30 e 45 dias.
// - Boleto entrada + 15/30/45 (ou 30/60/90): entrada de 25% na data base e o resto
//   em 3 parcelas iguais nos prazos. (A entrada de 25% é a regra deste servidor;
//   para mudar o percentual, altere ENTRADA_BOLETO_PCT abaixo.)
// Não deixa refazer o plano enquanto houver parcela paga.
const ENTRADA_BOLETO_PCT = 25;

async function gerarParcelas(empresaId, obraId, forma, dataBase, boletoOpcao, cartaoParcelas) {
  const obra = await obraDaEmpresa(empresaId, obraId);
  if (!obra) return { erro: 'obra não encontrada', status: 404 };

  const pagas = await db.get(
    "SELECT COUNT(*) AS n FROM parcelas WHERE obra_id = ? AND empresa_id = ? AND status = 'paga'",
    [obraId, empresaId]
  );
  if (pagas.n > 0) {
    return { erro: 'não dá para refazer o plano: já existe parcela paga', status: 400 };
  }

  const total = obra.orcamento_centavos;
  let lista = []; // {numero, descricao, valor_centavos, vencimento}

  if (forma === 'pix' || forma === 'a_vista') {
    lista = [{ numero: 1, descricao: 'Pagamento único', valor_centavos: total, vencimento: dataBase }];
  } else if (forma === 'cartao') {
    const n = cartaoParcelas || 1;
    const partes = dividirCentavos(total, n);
    lista = partes.map((v, i) => ({
      numero: i + 1,
      descricao: `Parcela ${i + 1}/${n}`,
      valor_centavos: v,
      vencimento: somarMeses(dataBase, i),
    }));
  } else if (forma === 'boleto') {
    if (boletoOpcao === '15_30_45') {
      const partes = dividirCentavos(total, 3);
      lista = partes.map((v, i) => ({
        numero: i + 1,
        descricao: `Parcela ${i + 1}/3`,
        valor_centavos: v,
        vencimento: somarDias(dataBase, [15, 30, 45][i]),
      }));
    } else {
      const prazos = boletoOpcao === 'entrada_30_60_90' ? [30, 60, 90] : [15, 30, 45];
      const entrada = Math.round((total * ENTRADA_BOLETO_PCT) / 100);
      const resto = dividirCentavos(total - entrada, 3);
      lista = [{ numero: 1, descricao: 'Entrada', valor_centavos: entrada, vencimento: dataBase }];
      resto.forEach((v, i) => lista.push({
        numero: i + 2,
        descricao: `Parcela ${i + 1}/3`,
        valor_centavos: v,
        vencimento: somarDias(dataBase, prazos[i]),
      }));
    }
  }

  await db.exec('DELETE FROM parcelas WHERE obra_id = ? AND empresa_id = ?', [obraId, empresaId]);
  for (const p of lista) {
    await db.exec(
      'INSERT INTO parcelas (empresa_id, obra_id, numero, descricao, valor_centavos, vencimento, forma_pagamento, status) VALUES (?,?,?,?,?,?,?,?)',
      [empresaId, obraId, p.numero, p.descricao, p.valor_centavos, p.vencimento, forma, 'pendente']
    );
  }
  // Guarda a escolha da obra para o PDF e o WhatsApp.
  await db.exec(
    'UPDATE obras SET formas_pagamento = ?, boleto_opcao = ?, cartao_parcelas = ?, atualizado_em = ? WHERE id = ? AND empresa_id = ?',
    [JSON.stringify([forma]), boletoOpcao || null, cartaoParcelas || null, agoraIso(), obraId, empresaId]
  );
  const parcelas = await db.all(
    'SELECT * FROM parcelas WHERE obra_id = ? AND empresa_id = ? ORDER BY numero',
    [obraId, empresaId]
  );
  return { parcelas };
}

// ---------------------------------------------------------------------------
// Rotas: autenticação e empresa
// ---------------------------------------------------------------------------

async function rotaAuthRegistrar(req, res) {
  const b = await readJson(req);
  const nome = reqStr(b.nome, 'nome', 1, 120);
  const email = reqStr(b.email, 'email', 3, 120).toLowerCase();
  const senha = reqStr(b.senha, 'senha', 6, 100);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return erro(res, 400, 'e-mail inválido');
  }
  const existe = await db.get('SELECT id FROM empresas WHERE email = ?', [email]);
  if (existe) return erro(res, 400, 'já existe uma empresa com esse e-mail');
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashSenha(senha, salt);
  const id = await db.insertReturningId(
    'INSERT INTO empresas (nome, email, senha_hash, senha_salt, telefone, criado_em) VALUES (?,?,?,?,?,?) RETURNING id',
    [nome, email, hash, salt, optStr(b.telefone, 'telefone', 30), agoraIso()]
  );
  const token = novoToken();
  const expira = new Date(Date.now() + TOKEN_DIAS * 86400000).toISOString();
  await db.exec('INSERT INTO sessoes (empresa_id, token, criado_em, expira_em) VALUES (?,?,?,?)', [id, token, agoraIso(), expira]);
  const empresa = await db.get('SELECT * FROM empresas WHERE id = ?', [id]);
  send(res, 201, { ok: true, token, empresa: publicEmpresa(empresa) });
}

async function rotaAuthEntrar(req, res, ip) {
  if (loginBloqueado(ip)) {
    return erro(res, 429, 'muitas tentativas — espere 15 minutos');
  }
  const b = await readJson(req);
  const email = reqStr(b.email, 'email', 3, 120).toLowerCase();
  const senha = reqStr(b.senha, 'senha', 1, 100);
  const empresa = await db.get('SELECT * FROM empresas WHERE email = ?', [email]);
  if (!empresa || hashSenha(senha, empresa.senha_salt) !== empresa.senha_hash) {
    registrarTentativa(ip);
    return erro(res, 401, 'e-mail ou senha incorretos');
  }
  const token = novoToken();
  const expira = new Date(Date.now() + TOKEN_DIAS * 86400000).toISOString();
  await db.exec('INSERT INTO sessoes (empresa_id, token, criado_em, expira_em) VALUES (?,?,?,?)', [empresa.id, token, agoraIso(), expira]);
  send(res, 200, { ok: true, token, empresa: publicEmpresa(empresa) });
}

async function rotaAuthSair(req, res) {
  const auth = req.headers.authorization || '';
  const m = auth.match(/^Bearer\s+(.+)$/);
  if (m) await db.exec('DELETE FROM sessoes WHERE token = ?', [m[1]]);
  send(res, 200, { ok: true });
}

async function rotaGetEmpresa(req, res) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const empresa = await db.get('SELECT * FROM empresas WHERE id = ?', [empresaId]);
  send(res, 200, { ok: true, empresa: publicEmpresa(empresa) });
}

async function rotaSaveEmpresa(req, res) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const b = await readJson(req);
  const nome = reqStr(b.nome, 'nome', 1, 120);
  const formas = Array.isArray(b.formas_pagamento) ? b.formas_pagamento : ['pix'];
  for (const f of formas) reqEnum(f, 'formas_pagamento', FORMAS);
  const boletos = Array.isArray(b.boleto_opcoes) ? b.boleto_opcoes : ['entrada_15_30_45'];
  for (const o of boletos) reqEnum(o, 'boleto_opcoes', BOLETO_OPCOES);
  const cartaoMax = reqInt(b.cartao_max_parcelas ?? 12, 'cartao_max_parcelas', 1, 12);
  await db.exec(
    `UPDATE empresas SET nome=?, telefone=?, endereco=?, cep=?, numero=?, documento=?,
     chave_pix=?, formas_pagamento=?, boleto_opcoes=?, cartao_max_parcelas=?, pagamento_detalhes=?
     WHERE id=?`,
    [
      nome,
      optStr(b.telefone, 'telefone', 30),
      optStr(b.endereco, 'endereco', 200),
      optStr(b.cep, 'cep', 10),
      optStr(b.numero, 'numero', 20),
      optStr(b.documento, 'documento', 20),
      optStr(b.chave_pix, 'chave_pix', 140),
      JSON.stringify(formas),
      JSON.stringify(boletos),
      cartaoMax,
      optStr(b.pagamento_detalhes, 'pagamento_detalhes', 300),
      empresaId,
    ]
  );
  const empresa = await db.get('SELECT * FROM empresas WHERE id = ?', [empresaId]);
  send(res, 200, { ok: true, empresa: publicEmpresa(empresa) });
}

async function rotaSetLogo(req, res) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const b = await readJson(req);
  const dataBase64 = reqStr(b.data_base64 || b.dataBase64, 'data_base64', 1, 2800000);
  const mime = reqStr(b.mime_type || b.mimeType || 'image/jpeg', 'mime_type', 1, 50);
  if (!mime.startsWith('image/')) return erro(res, 400, 'a logo precisa ser uma imagem');
  await db.exec('UPDATE empresas SET logo_base64 = ?, logo_mime = ? WHERE id = ?', [dataBase64, mime, empresaId]);
  send(res, 200, { ok: true });
}

async function rotaRemoveLogo(req, res) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  await db.exec('UPDATE empresas SET logo_base64 = NULL, logo_mime = NULL WHERE id = ?', [empresaId]);
  send(res, 200, { ok: true });
}

async function rotaGetLogo(req, res) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const empresa = await db.get('SELECT logo_base64, logo_mime FROM empresas WHERE id = ?', [empresaId]);
  if (!empresa || !empresa.logo_base64) return erro(res, 404, 'a empresa não tem logo');
  send(res, 200, { ok: true, data_base64: empresa.logo_base64, mime_type: empresa.logo_mime });
}

// ---------------------------------------------------------------------------
// Rotas: obras
// ---------------------------------------------------------------------------

async function rotaListObras(req, res) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const obras = await db.all(
    'SELECT * FROM obras WHERE empresa_id = ? ORDER BY criado_em DESC',
    [empresaId]
  );
  const out = [];
  for (const o of obras) {
    const t = await totaisObra(empresaId, o.id);
    const falta = o.orcamento_centavos - t.recebido_centavos;
    out.push({
      ...publicObra(o),
      gasto_centavos: t.gasto_centavos,
      recebido_centavos: t.recebido_centavos,
      falta_receber_centavos: falta < 0 ? 0 : falta,
      saldo_centavos: t.recebido_centavos - t.gasto_centavos,
      progresso: t.progresso,
      tarefas_total: t.tarefas_total,
      tarefas_feitas: t.tarefas_feitas,
      pode_gastar_centavos: o.orcamento_centavos - t.gasto_centavos,
    });
  }
  send(res, 200, { ok: true, obras: out });
}

async function rotaCreateObra(req, res) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const b = await readJson(req);
  const nome = reqStr(b.nome, 'nome', 1, 120);
  const cliente = reqStr(b.cliente, 'cliente', 1, 120);
  const orcamento = reqInt(b.orcamento_centavos ?? b.orcamentoCentavos ?? 0, 'orcamento_centavos', 0);
  const status = reqEnum(b.status || 'andamento', 'status', STATUS_OBRA);
  const id = await db.insertReturningId(
    `INSERT INTO obras (empresa_id, nome, cliente, telefone, endereco, orcamento_centavos, status,
     data_inicio, previsao_fim, notas, criado_em, atualizado_em)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`,
    [
      empresaId, nome, cliente,
      optStr(b.telefone, 'telefone', 30),
      optStr(b.endereco, 'endereco', 200),
      orcamento, status,
      optData(b.data_inicio ?? b.dataInicio, 'data_inicio'),
      optData(b.previsao_fim ?? b.previsaoFim, 'previsao_fim'),
      optStr(b.notas, 'notas', 2000),
      agoraIso(), agoraIso(),
    ]
  );
  const obra = await db.get('SELECT * FROM obras WHERE id = ?', [id]);
  send(res, 201, { ok: true, obra: publicObra(obra) });
}

async function rotaGetObra(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const obra = await obraDaEmpresa(empresaId, obraId);
  if (!obra) return erro(res, 404, 'obra não encontrada');
  const [itens, despesas, recebimentos, tarefas, fotos, materiais, medicoes, extras, parcelas, diarias, pagamentosTerc, pagamentosCom] = await Promise.all([
    db.all('SELECT * FROM orcamento_itens WHERE obra_id = ? AND empresa_id = ? ORDER BY id', [obraId, empresaId]),
    db.all('SELECT * FROM despesas WHERE obra_id = ? AND empresa_id = ? ORDER BY data DESC, id DESC', [obraId, empresaId]),
    db.all('SELECT * FROM recebimentos WHERE obra_id = ? AND empresa_id = ? ORDER BY data DESC, id DESC', [obraId, empresaId]),
    db.all('SELECT * FROM tarefas WHERE obra_id = ? AND empresa_id = ? ORDER BY id', [obraId, empresaId]),
    db.all('SELECT id, tarefa_id, momento, legenda, mime_type, criado_em FROM obra_fotos WHERE obra_id = ? AND empresa_id = ? ORDER BY criado_em DESC', [obraId, empresaId]),
    db.all('SELECT * FROM materiais WHERE obra_id = ? AND empresa_id = ? ORDER BY id', [obraId, empresaId]),
    db.all('SELECT * FROM medicoes WHERE obra_id = ? AND empresa_id = ? ORDER BY id', [obraId, empresaId]),
    db.all('SELECT * FROM extras WHERE obra_id = ? AND empresa_id = ? ORDER BY id', [obraId, empresaId]),
    db.all('SELECT * FROM parcelas WHERE obra_id = ? AND empresa_id = ? ORDER BY numero', [obraId, empresaId]),
    db.all('SELECT d.*, e.nome AS pessoa_nome, e.diaria_centavos FROM diarias d JOIN equipe e ON e.id = d.pessoa_id WHERE d.obra_id = ? AND d.empresa_id = ? ORDER BY d.data DESC', [obraId, empresaId]),
    db.all('SELECT p.*, t.nome AS terceirizado_nome, t.servico AS terceirizado_servico FROM pagamentos_terceirizado p JOIN terceirizados t ON t.id = p.terceirizado_id WHERE p.obra_id = ? AND p.empresa_id = ? ORDER BY p.data DESC, p.id DESC', [obraId, empresaId]),
    db.all('SELECT p.*, c.nome AS comissao_nome FROM pagamentos_comissao p JOIN comissoes c ON c.id = p.comissao_id WHERE p.obra_id = ? AND p.empresa_id = ? ORDER BY p.data DESC, p.id DESC', [obraId, empresaId]),
  ]);
  const t = await totaisObra(empresaId, obraId);
  const tt = await totaisTerceirizados(empresaId, obraId);
  const tc = await totaisComissoes(empresaId, obraId);
  send(res, 200, {
    ok: true,
    obra: { ...publicObra(obra), ...t, falta_receber_centavos: Math.max(0, obra.orcamento_centavos - t.recebido_centavos), pode_gastar_centavos: obra.orcamento_centavos - t.gasto_centavos - tt.a_pagar_centavos - tc.a_pagar_centavos, mao_obra_combinado_centavos: tt.combinado_centavos, mao_obra_pago_centavos: tt.pago_centavos, mao_obra_a_pagar_centavos: tt.a_pagar_centavos, comissao_combinado_centavos: tc.combinado_centavos, comissao_pago_centavos: tc.pago_centavos, comissao_a_pagar_centavos: tc.a_pagar_centavos, lucro_base_comissao_centavos: tc.base_lucro_centavos },
    itens, despesas, recebimentos, tarefas, fotos, materiais, medicoes, extras, parcelas, diarias,
    terceirizados: tt.terceirizados, pagamentos_terceirizado: pagamentosTerc,
    comissoes: tc.comissoes, pagamentos_comissao: pagamentosCom,
  });
}

async function rotaUpdateObra(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const obra = await obraDaEmpresa(empresaId, obraId);
  if (!obra) return erro(res, 404, 'obra não encontrada');
  const b = await readJson(req);
  const campos = [];
  const vals = [];
  const set = (col, v) => { campos.push(`${col} = ?`); vals.push(v); };
  if (b.nome !== undefined) set('nome', reqStr(b.nome, 'nome', 1, 120));
  if (b.cliente !== undefined) set('cliente', reqStr(b.cliente, 'cliente', 1, 120));
  if (b.telefone !== undefined) set('telefone', optStr(b.telefone, 'telefone', 30));
  if (b.endereco !== undefined) set('endereco', optStr(b.endereco, 'endereco', 200));
  if (b.data_inicio !== undefined || b.dataInicio !== undefined) set('data_inicio', optData(b.data_inicio ?? b.dataInicio, 'data_inicio'));
  if (b.previsao_fim !== undefined || b.previsaoFim !== undefined) set('previsao_fim', optData(b.previsao_fim ?? b.previsaoFim, 'previsao_fim'));
  if (b.notas !== undefined) set('notas', optStr(b.notas, 'notas', 2000));
  if (campos.length === 0) return erro(res, 400, 'nada para atualizar');
  set('atualizado_em', agoraIso());
  vals.push(obraId, empresaId);
  await db.exec(`UPDATE obras SET ${campos.join(', ')} WHERE id = ? AND empresa_id = ?`, vals);
  const atual = await db.get('SELECT * FROM obras WHERE id = ?', [obraId]);
  send(res, 200, { ok: true, obra: publicObra(atual) });
}

async function rotaDeleteObra(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const obra = await obraDaEmpresa(empresaId, obraId);
  if (!obra) return erro(res, 404, 'obra não encontrada');
  // As tabelas filhas somem junto (ON DELETE CASCADE).
  await db.exec('DELETE FROM obras WHERE id = ? AND empresa_id = ?', [obraId, empresaId]);
  send(res, 200, { ok: true });
}

async function rotaUpdateObraStatus(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const obra = await obraDaEmpresa(empresaId, obraId);
  if (!obra) return erro(res, 404, 'obra não encontrada');
  const b = await readJson(req);
  const status = reqEnum(b.status, 'status', STATUS_OBRA);
  await db.exec('UPDATE obras SET status = ?, atualizado_em = ? WHERE id = ? AND empresa_id = ?', [status, agoraIso(), obraId, empresaId]);
  send(res, 200, { ok: true, status });
}

async function rotaUpdateOrcamento(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const obra = await obraDaEmpresa(empresaId, obraId);
  if (!obra) return erro(res, 404, 'obra não encontrada');
  const b = await readJson(req);
  const valor = reqInt(b.orcamento_centavos ?? b.orcamentoCentavos, 'orcamento_centavos', 0);
  await db.exec('UPDATE obras SET orcamento_centavos = ?, atualizado_em = ? WHERE id = ? AND empresa_id = ?', [valor, agoraIso(), obraId, empresaId]);
  send(res, 200, { ok: true, orcamento_centavos: valor });
}

async function rotaUpdateObservacao(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const obra = await obraDaEmpresa(empresaId, obraId);
  if (!obra) return erro(res, 404, 'obra não encontrada');
  const b = await readJson(req);
  const obs = optStr(b.observacao, 'observacao', 2000);
  await db.exec('UPDATE obras SET observacao = ?, atualizado_em = ? WHERE id = ? AND empresa_id = ?', [obs, agoraIso(), obraId, empresaId]);
  send(res, 200, { ok: true });
}

async function rotaSaveObraPagamento(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const obra = await obraDaEmpresa(empresaId, obraId);
  if (!obra) return erro(res, 404, 'obra não encontrada');
  const b = await readJson(req);
  const formas = Array.isArray(b.formas_pagamento) ? b.formas_pagamento : null;
  if (formas) for (const f of formas) reqEnum(f, 'formas_pagamento', FORMAS);
  const boletoOpcao = b.boleto_opcao ?? b.boletoOpcao ?? null;
  if (boletoOpcao) reqEnum(boletoOpcao, 'boleto_opcao', BOLETO_OPCOES);
  const cartaoParcelas = optInt(b.cartao_parcelas ?? b.cartaoParcelas, 'cartao_parcelas', 1, 12);
  await db.exec(
    'UPDATE obras SET formas_pagamento = ?, boleto_opcao = ?, cartao_parcelas = ?, atualizado_em = ? WHERE id = ? AND empresa_id = ?',
    [formas ? JSON.stringify(formas) : null, boletoOpcao, cartaoParcelas, agoraIso(), obraId, empresaId]
  );
  send(res, 200, { ok: true });
}

// ---------------------------------------------------------------------------
// Filhos da obra: itens do orçamento, despesas, recebimentos, tarefas, fotos,
// materiais, medições e extras.
// ---------------------------------------------------------------------------

async function rotaAddItem(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  if (!await obraDaEmpresa(empresaId, obraId)) return erro(res, 404, 'obra não encontrada');
  const b = await readJson(req);
  const id = await db.insertReturningId(
    'INSERT INTO orcamento_itens (empresa_id, obra_id, descricao, quantidade_centesimos, unidade, valor_unit_centavos) VALUES (?,?,?,?,?,?) RETURNING id',
    [
      empresaId, obraId,
      reqStr(b.descricao, 'descricao', 1, 200),
      reqInt(b.quantidade_centesimos ?? b.quantidadeCentesimos, 'quantidade_centesimos', 1, 100000000),
      optStr(b.unidade, 'unidade', 20),
      reqInt(b.valor_unit_centavos ?? b.valorUnitCentavos, 'valor_unit_centavos', 0),
    ]
  );
  const total = await recalcOrcamento(empresaId, obraId);
  send(res, 201, { ok: true, id, orcamento_centavos: total });
}

async function rotaUpdateItemQtd(req, res, obraId, itemId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const b = await readJson(req);
  const qtd = reqInt(b.quantidade_centesimos ?? b.quantidadeCentesimos, 'quantidade_centesimos', 1, 100000000);
  const r = await db.run(
    'UPDATE orcamento_itens SET quantidade_centesimos = ? WHERE id = ? AND obra_id = ? AND empresa_id = ?',
    [qtd, itemId, obraId, empresaId]
  );
  if (r.changes === 0) return erro(res, 404, 'item não encontrado');
  const total = await recalcOrcamento(empresaId, obraId);
  send(res, 200, { ok: true, orcamento_centavos: total });
}

async function rotaDeleteItem(req, res, obraId, itemId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const r = await db.run(
    'DELETE FROM orcamento_itens WHERE id = ? AND obra_id = ? AND empresa_id = ?',
    [itemId, obraId, empresaId]
  );
  if (r.changes === 0) return erro(res, 404, 'item não encontrado');
  const total = await recalcOrcamento(empresaId, obraId);
  send(res, 200, { ok: true, orcamento_centavos: total });
}

async function rotaAddDespesa(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  if (!await obraDaEmpresa(empresaId, obraId)) return erro(res, 404, 'obra não encontrada');
  const b = await readJson(req);
  const id = await db.insertReturningId(
    'INSERT INTO despesas (empresa_id, obra_id, descricao, categoria, valor_centavos, data) VALUES (?,?,?,?,?,?) RETURNING id',
    [
      empresaId, obraId,
      reqStr(b.descricao, 'descricao', 1, 200),
      reqEnum(b.categoria, 'categoria', CATEGORIAS),
      reqInt(b.valor_centavos ?? b.valorCentavos, 'valor_centavos', 1),
      reqData(b.data, 'data'),
    ]
  );
  send(res, 201, { ok: true, id });
}

async function rotaDeleteDespesa(req, res, obraId, despesaId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const r = await db.run('DELETE FROM despesas WHERE id = ? AND obra_id = ? AND empresa_id = ?', [despesaId, obraId, empresaId]);
  if (r.changes === 0) return erro(res, 404, 'despesa não encontrada');
  send(res, 200, { ok: true });
}

async function rotaAddRecebimento(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  if (!await obraDaEmpresa(empresaId, obraId)) return erro(res, 404, 'obra não encontrada');
  const b = await readJson(req);
  const forma = b.forma_pagamento ?? b.formaPagamento ?? null;
  if (forma) reqEnum(forma, 'forma_pagamento', FORMAS);
  const id = await db.insertReturningId(
    'INSERT INTO recebimentos (empresa_id, obra_id, valor_centavos, data, descricao, forma_pagamento) VALUES (?,?,?,?,?,?) RETURNING id',
    [
      empresaId, obraId,
      reqInt(b.valor_centavos ?? b.valorCentavos, 'valor_centavos', 1),
      reqData(b.data, 'data'),
      optStr(b.descricao, 'descricao', 200),
      forma,
    ]
  );
  send(res, 201, { ok: true, id });
}

async function rotaDeleteRecebimento(req, res, obraId, recId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const rec = await db.get('SELECT * FROM recebimentos WHERE id = ? AND obra_id = ? AND empresa_id = ?', [recId, obraId, empresaId]);
  if (!rec) return erro(res, 404, 'recebimento não encontrado');
  if (rec.parcela_id) return erro(res, 400, 'recebimento de parcela: use "desfazer parcela paga"');
  await db.exec('DELETE FROM recebimentos WHERE id = ?', [recId]);
  send(res, 200, { ok: true });
}

async function rotaAddTarefa(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  if (!await obraDaEmpresa(empresaId, obraId)) return erro(res, 404, 'obra não encontrada');
  const b = await readJson(req);
  const id = await db.insertReturningId(
    'INSERT INTO tarefas (empresa_id, obra_id, titulo, feita, criado_em) VALUES (?,?,?,?,?) RETURNING id',
    [empresaId, obraId, reqStr(b.titulo, 'titulo', 1, 200), 0, agoraIso()]
  );
  send(res, 201, { ok: true, id });
}

async function rotaToggleTarefa(req, res, obraId, tarefaId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const t = await db.get('SELECT * FROM tarefas WHERE id = ? AND obra_id = ? AND empresa_id = ?', [tarefaId, obraId, empresaId]);
  if (!t) return erro(res, 404, 'tarefa não encontrada');
  const feita = t.feita ? 0 : 1;
  await db.exec('UPDATE tarefas SET feita = ? WHERE id = ?', [feita, tarefaId]);
  send(res, 200, { ok: true, feita });
}

async function rotaDeleteTarefa(req, res, obraId, tarefaId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const r = await db.run('DELETE FROM tarefas WHERE id = ? AND obra_id = ? AND empresa_id = ?', [tarefaId, obraId, empresaId]);
  if (r.changes === 0) return erro(res, 404, 'tarefa não encontrada');
  send(res, 200, { ok: true });
}

async function rotaAddFoto(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  if (!await obraDaEmpresa(empresaId, obraId)) return erro(res, 404, 'obra não encontrada');
  const b = await readJson(req);
  const dataBase64 = reqStr(b.data_base64 || b.dataBase64, 'data_base64', 1, 2800000);
  const mime = reqStr(b.mime_type || b.mimeType, 'mime_type', 1, 50);
  const momento = reqEnum(b.momento, 'momento', MOMENTOS);
  const tarefaId = optInt(b.tarefa_id ?? b.tarefaId, 'tarefa_id', 1);
  const id = await db.insertReturningId(
    'INSERT INTO obra_fotos (empresa_id, obra_id, tarefa_id, momento, legenda, mime_type, data_base64, criado_em) VALUES (?,?,?,?,?,?,?,?) RETURNING id',
    [empresaId, obraId, tarefaId, momento, optStr(b.legenda, 'legenda', 200), mime, dataBase64, agoraIso()]
  );
  send(res, 201, { ok: true, id });
}

async function rotaGetFoto(req, res, obraId, fotoId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const f = await db.get('SELECT * FROM obra_fotos WHERE id = ? AND obra_id = ? AND empresa_id = ?', [fotoId, obraId, empresaId]);
  if (!f) return erro(res, 404, 'foto não encontrada');
  send(res, 200, { ok: true, foto: f });
}

async function rotaDeleteFoto(req, res, obraId, fotoId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const r = await db.run('DELETE FROM obra_fotos WHERE id = ? AND obra_id = ? AND empresa_id = ?', [fotoId, obraId, empresaId]);
  if (r.changes === 0) return erro(res, 404, 'foto não encontrada');
  send(res, 200, { ok: true });
}

async function rotaAddMaterial(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  if (!await obraDaEmpresa(empresaId, obraId)) return erro(res, 404, 'obra não encontrada');
  const b = await readJson(req);
  const id = await db.insertReturningId(
    'INSERT INTO materiais (empresa_id, obra_id, tarefa_id, nome, quantidade_centesimos, unidade, comprado) VALUES (?,?,?,?,?,?,?) RETURNING id',
    [
      empresaId, obraId,
      optInt(b.tarefa_id ?? b.tarefaId, 'tarefa_id', 1),
      reqStr(b.nome, 'nome', 1, 200),
      reqInt(b.quantidade_centesimos ?? b.quantidadeCentesimos, 'quantidade_centesimos', 1, 100000000),
      optStr(b.unidade, 'unidade', 20),
      0,
    ]
  );
  send(res, 201, { ok: true, id });
}

async function rotaToggleMaterial(req, res, obraId, matId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const m = await db.get('SELECT * FROM materiais WHERE id = ? AND obra_id = ? AND empresa_id = ?', [matId, obraId, empresaId]);
  if (!m) return erro(res, 404, 'material não encontrado');
  const comprado = m.comprado ? 0 : 1;
  await db.exec('UPDATE materiais SET comprado = ? WHERE id = ?', [comprado, matId]);
  send(res, 200, { ok: true, comprado });
}

async function rotaDeleteMaterial(req, res, obraId, matId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const r = await db.run('DELETE FROM materiais WHERE id = ? AND obra_id = ? AND empresa_id = ?', [matId, obraId, empresaId]);
  if (r.changes === 0) return erro(res, 404, 'material não encontrado');
  send(res, 200, { ok: true });
}

async function rotaAddMedicao(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  if (!await obraDaEmpresa(empresaId, obraId)) return erro(res, 404, 'obra não encontrada');
  const b = await readJson(req);
  const id = await db.insertReturningId(
    'INSERT INTO medicoes (empresa_id, obra_id, tarefa_id, descricao, valor_centavos, vencimento, recebida) VALUES (?,?,?,?,?,?,?) RETURNING id',
    [
      empresaId, obraId,
      optInt(b.tarefa_id ?? b.tarefaId, 'tarefa_id', 1),
      reqStr(b.descricao, 'descricao', 1, 200),
      reqInt(b.valor_centavos ?? b.valorCentavos, 'valor_centavos', 0),
      optData(b.vencimento, 'vencimento'),
      0,
    ]
  );
  send(res, 201, { ok: true, id });
}

async function rotaMarcarMedicaoRecebida(req, res, obraId, medId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const med = await db.get('SELECT * FROM medicoes WHERE id = ? AND obra_id = ? AND empresa_id = ?', [medId, obraId, empresaId]);
  if (!med) return erro(res, 404, 'medição não encontrada');
  if (med.recebida) return erro(res, 400, 'medição já recebida');
  const b = await readJson(req).catch(() => ({}));
  const data = b.data ? reqData(b.data, 'data') : hojeStr();
  await db.exec('UPDATE medicoes SET recebida = 1, data_recebimento = ? WHERE id = ?', [data, medId]);
  const recId = await db.insertReturningId(
    'INSERT INTO recebimentos (empresa_id, obra_id, valor_centavos, data, descricao, forma_pagamento) VALUES (?,?,?,?,?,?) RETURNING id',
    [empresaId, obraId, med.valor_centavos, data, `Medição: ${med.descricao}`, 'pix']
  );
  send(res, 200, { ok: true, recebimento_id: recId });
}

async function rotaDeleteMedicao(req, res, obraId, medId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const med = await db.get('SELECT * FROM medicoes WHERE id = ? AND obra_id = ? AND empresa_id = ?', [medId, obraId, empresaId]);
  if (!med) return erro(res, 404, 'medição não encontrada');
  if (med.recebida) return erro(res, 400, 'medição já recebida — não dá para apagar');
  await db.exec('DELETE FROM medicoes WHERE id = ?', [medId]);
  send(res, 200, { ok: true });
}

async function rotaAddExtra(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  if (!await obraDaEmpresa(empresaId, obraId)) return erro(res, 404, 'obra não encontrada');
  const b = await readJson(req);
  const id = await db.insertReturningId(
    'INSERT INTO extras (empresa_id, obra_id, descricao, valor_centavos, status) VALUES (?,?,?,?,?) RETURNING id',
    [empresaId, obraId, reqStr(b.descricao, 'descricao', 1, 200), reqInt(b.valor_centavos ?? b.valorCentavos, 'valor_centavos', 1), 'aguardando']
  );
  send(res, 201, { ok: true, id });
}

async function rotaAprovarExtra(req, res, obraId, extraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const extra = await db.get("SELECT * FROM extras WHERE id = ? AND obra_id = ? AND empresa_id = ? AND status = 'aguardando'", [extraId, obraId, empresaId]);
  if (!extra) return erro(res, 404, 'extra não encontrado ou já respondido');
  const obra = await obraDaEmpresa(empresaId, obraId);
  // Se a obra tinha valor total manual (sem itens), preserva o original como item.
  const nItens = await db.get('SELECT COUNT(*) AS n FROM orcamento_itens WHERE obra_id = ? AND empresa_id = ?', [obraId, empresaId]);
  if (nItens.n === 0 && obra.orcamento_centavos > 0) {
    await db.exec(
      'INSERT INTO orcamento_itens (empresa_id, obra_id, descricao, quantidade_centesimos, unidade, valor_unit_centavos) VALUES (?,?,?,?,?,?)',
      [empresaId, obraId, 'Orçamento original', 100, 'un', obra.orcamento_centavos]
    );
  }
  await db.exec(
    'INSERT INTO orcamento_itens (empresa_id, obra_id, descricao, quantidade_centesimos, unidade, valor_unit_centavos) VALUES (?,?,?,?,?,?)',
    [empresaId, obraId, `Extra: ${extra.descricao}`, 100, 'un', extra.valor_centavos]
  );
  await db.exec("UPDATE extras SET status = 'aprovado' WHERE id = ?", [extraId]);
  const total = await recalcOrcamento(empresaId, obraId);
  send(res, 200, { ok: true, orcamento_centavos: total });
}

async function rotaRecusarExtra(req, res, obraId, extraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const r = await db.run(
    "UPDATE extras SET status = 'recusado' WHERE id = ? AND obra_id = ? AND empresa_id = ? AND status = 'aguardando'",
    [extraId, obraId, empresaId]
  );
  if (r.changes === 0) return erro(res, 404, 'extra não encontrado ou já respondido');
  send(res, 200, { ok: true });
}

async function rotaDeleteExtra(req, res, obraId, extraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const r = await db.run(
    "DELETE FROM extras WHERE id = ? AND obra_id = ? AND empresa_id = ? AND status = 'aguardando'",
    [extraId, obraId, empresaId]
  );
  if (r.changes === 0) return erro(res, 404, 'extra não encontrado ou já aprovado/recusado');
  send(res, 200, { ok: true });
}

// ---------------------------------------------------------------------------
// Rotas: Financeiro (parcelas)
// ---------------------------------------------------------------------------

async function rotaListFinanceiro(req, res) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const parcelas = await db.all(
    `SELECT p.*, o.nome AS obra_nome, o.cliente AS obra_cliente, o.status AS obra_status
     FROM parcelas p JOIN obras o ON o.id = p.obra_id
     WHERE p.empresa_id = ? ORDER BY p.vencimento, p.numero`,
    [empresaId]
  );
  const tot = await db.get(
    `SELECT
       COALESCE(SUM(CASE WHEN status='paga' THEN valor_centavos ELSE 0 END),0) AS recebido,
       COALESCE(SUM(CASE WHEN status='pendente' AND vencimento < ? THEN valor_centavos ELSE 0 END),0) AS vencido,
       COALESCE(SUM(CASE WHEN status='pendente' AND vencimento >= ? THEN valor_centavos ELSE 0 END),0) AS a_receber
     FROM parcelas WHERE empresa_id = ?`,
    [hojeStr(), hojeStr(), empresaId]
  );
  send(res, 200, { ok: true, parcelas, totais: tot });
}

async function rotaGerarParcelas(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const b = await readJson(req);
  const forma = reqEnum(b.forma, 'forma', FORMAS);
  const dataBase = reqData(b.data_base ?? b.dataBase, 'data_base');
  const boletoOpcao = b.boleto_opcao ?? b.boletoOpcao ?? null;
  if (boletoOpcao) reqEnum(boletoOpcao, 'boleto_opcao', BOLETO_OPCOES);
  const cartaoParcelas = optInt(b.cartao_parcelas ?? b.cartaoParcelas, 'cartao_parcelas', 1, 12);
  const r = await gerarParcelas(empresaId, obraId, forma, dataBase, boletoOpcao, cartaoParcelas);
  if (r.erro) return erro(res, r.status, r.erro);
  send(res, 200, { ok: true, parcelas: r.parcelas });
}

async function rotaMarcarParcelaPaga(req, res, parcelaId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const p = await db.get('SELECT * FROM parcelas WHERE id = ? AND empresa_id = ?', [parcelaId, empresaId]);
  if (!p) return erro(res, 404, 'parcela não encontrada');
  if (p.status === 'paga') return erro(res, 400, 'parcela já está paga');
  const b = await readJson(req).catch(() => ({}));
  const data = b.data ? reqData(b.data, 'data') : hojeStr();
  const obra = await db.get('SELECT nome FROM obras WHERE id = ?', [p.obra_id]);
  const recId = await db.insertReturningId(
    'INSERT INTO recebimentos (empresa_id, obra_id, valor_centavos, data, descricao, forma_pagamento, parcela_id) VALUES (?,?,?,?,?,?,?) RETURNING id',
    [empresaId, p.obra_id, p.valor_centavos, data, `Parcela ${p.numero} — ${obra ? obra.nome : ''}`.trim(), p.forma_pagamento, p.id]
  );
  await db.exec("UPDATE parcelas SET status = 'paga', recebimento_id = ? WHERE id = ?", [recId, parcelaId]);
  send(res, 200, { ok: true, recebimento_id: recId });
}

async function rotaDesfazerParcelaPaga(req, res, parcelaId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const p = await db.get('SELECT * FROM parcelas WHERE id = ? AND empresa_id = ?', [parcelaId, empresaId]);
  if (!p) return erro(res, 404, 'parcela não encontrada');
  if (p.status !== 'paga') return erro(res, 400, 'parcela não está paga');
  if (p.recebimento_id) await db.exec('DELETE FROM recebimentos WHERE id = ?', [p.recebimento_id]);
  await db.exec("UPDATE parcelas SET status = 'pendente', recebimento_id = NULL WHERE id = ?", [parcelaId]);
  send(res, 200, { ok: true });
}

async function rotaUpdateParcela(req, res, parcelaId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const p = await db.get('SELECT * FROM parcelas WHERE id = ? AND empresa_id = ?', [parcelaId, empresaId]);
  if (!p) return erro(res, 404, 'parcela não encontrada');
  const b = await readJson(req);
  const campos = [];
  const vals = [];
  if (b.valor_centavos !== undefined || b.valorCentavos !== undefined) {
    const v = reqInt(b.valor_centavos ?? b.valorCentavos, 'valor_centavos', 1);
    campos.push('valor_centavos = ?'); vals.push(v);
    if (p.status === 'paga' && p.recebimento_id) {
      await db.exec('UPDATE recebimentos SET valor_centavos = ? WHERE id = ?', [v, p.recebimento_id]);
    }
  }
  if (b.vencimento !== undefined) {
    campos.push('vencimento = ?'); vals.push(reqData(b.vencimento, 'vencimento'));
  }
  if (campos.length === 0) return erro(res, 400, 'nada para atualizar');
  vals.push(parcelaId);
  await db.exec(`UPDATE parcelas SET ${campos.join(', ')} WHERE id = ?`, vals);
  send(res, 200, { ok: true });
}

// ---------------------------------------------------------------------------
// Rotas: equipe e diárias, catálogo, compromissos/agenda, relatório, totais
// ---------------------------------------------------------------------------

async function rotaListEquipe(req, res) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const equipe = await db.all('SELECT * FROM equipe WHERE empresa_id = ? ORDER BY nome', [empresaId]);
  send(res, 200, { ok: true, equipe });
}

async function rotaAddPessoa(req, res) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const b = await readJson(req);
  const id = await db.insertReturningId(
    'INSERT INTO equipe (empresa_id, nome, diaria_centavos) VALUES (?,?,?) RETURNING id',
    [empresaId, reqStr(b.nome, 'nome', 1, 120), reqInt(b.diaria_centavos ?? b.diariaCentavos, 'diaria_centavos', 1)]
  );
  send(res, 201, { ok: true, id });
}

async function rotaDeletePessoa(req, res, pessoaId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const r = await db.run('DELETE FROM equipe WHERE id = ? AND empresa_id = ?', [pessoaId, empresaId]);
  if (r.changes === 0) return erro(res, 404, 'pessoa não encontrada');
  send(res, 200, { ok: true });
}

async function rotaAddDiaria(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  if (!await obraDaEmpresa(empresaId, obraId)) return erro(res, 404, 'obra não encontrada');
  const b = await readJson(req);
  const pessoaId = reqInt(b.pessoa_id ?? b.pessoaId, 'pessoa_id', 1);
  const pessoa = await db.get('SELECT * FROM equipe WHERE id = ? AND empresa_id = ?', [pessoaId, empresaId]);
  if (!pessoa) return erro(res, 404, 'pessoa não encontrada');
  const tipo = reqEnum(b.tipo || 'inteira', 'tipo', ['inteira', 'meia']);
  const id = await db.insertReturningId(
    'INSERT INTO diarias (empresa_id, obra_id, pessoa_id, data, tipo, paga) VALUES (?,?,?,?,?,?) RETURNING id',
    [empresaId, obraId, pessoaId, reqData(b.data, 'data'), tipo, 0]
  );
  send(res, 201, { ok: true, id });
}

async function rotaDeleteDiaria(req, res, obraId, diariaId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const r = await db.run(
    'DELETE FROM diarias WHERE id = ? AND obra_id = ? AND empresa_id = ? AND paga = 0',
    [diariaId, obraId, empresaId]
  );
  if (r.changes === 0) return erro(res, 404, 'diária não encontrada ou já paga');
  send(res, 200, { ok: true });
}

async function rotaPagarDiarias(req, res, obraId, pessoaId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const pessoa = await db.get('SELECT * FROM equipe WHERE id = ? AND empresa_id = ?', [pessoaId, empresaId]);
  if (!pessoa) return erro(res, 404, 'pessoa não encontrada');
  const pendentes = await db.all(
    'SELECT * FROM diarias WHERE obra_id = ? AND pessoa_id = ? AND empresa_id = ? AND paga = 0',
    [obraId, pessoaId, empresaId]
  );
  if (pendentes.length === 0) return erro(res, 400, 'não há diárias pendentes');
  let total = 0;
  for (const d of pendentes) total += d.tipo === 'meia' ? Math.round(pessoa.diaria_centavos / 2) : pessoa.diaria_centavos;
  await db.exec(
    'INSERT INTO despesas (empresa_id, obra_id, descricao, categoria, valor_centavos, data) VALUES (?,?,?,?,?,?)',
    [empresaId, obraId, `Diárias — ${pessoa.nome} (${pendentes.length})`, 'mao_de_obra', total, hojeStr()]
  );
  await db.exec(
    'UPDATE diarias SET paga = 1 WHERE obra_id = ? AND pessoa_id = ? AND empresa_id = ? AND paga = 0',
    [obraId, pessoaId, empresaId]
  );
  send(res, 200, { ok: true, total_centavos: total, diarias: pendentes.length });
}

// ---------------------------------------------------------------------------
// Mão de obra terceirizada: o empreiteiro combina um valor com o terceirizado
// (ex.: pedreiro) e vai pagando aos poucos. Cada pagamento vira despesa de
// mão de obra, então o gasto e o lucro da obra ficam certos sem lançar duas
// vezes. O valor combinado que ainda não foi pago desconta do "pode gastar".
// Na tela de Despesas, ao lançar uma despesa de mão de obra o aplicativo pode
// escolher o terceirizado — nesse caso ele registra o pagamento aqui, e não
// uma despesa solta.
// ---------------------------------------------------------------------------

async function rotaAddTerceirizado(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  if (!await obraDaEmpresa(empresaId, obraId)) return erro(res, 404, 'obra não encontrada');
  const b = await readJson(req);
  const id = await db.insertReturningId(
    'INSERT INTO terceirizados (empresa_id, obra_id, nome, telefone, servico, valor_combinado_centavos, criado_em) VALUES (?,?,?,?,?,?,?) RETURNING id',
    [
      empresaId, obraId,
      reqStr(b.nome, 'nome', 1, 120),
      optStr(b.telefone, 'telefone', 30),
      reqStr(b.servico, 'servico', 1, 120),
      reqInt(b.valor_combinado_centavos ?? b.valorCombinadoCentavos, 'valor_combinado_centavos', 1),
      agoraIso(),
    ]
  );
  send(res, 201, { ok: true, id });
}

async function rotaUpdateTerceirizado(req, res, obraId, tercId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const terc = await db.get('SELECT * FROM terceirizados WHERE id = ? AND obra_id = ? AND empresa_id = ?', [tercId, obraId, empresaId]);
  if (!terc) return erro(res, 404, 'terceirizado não encontrado');
  const b = await readJson(req);
  const campos = [];
  const vals = [];
  const set = (col, v) => { campos.push(`${col} = ?`); vals.push(v); };
  if (b.nome !== undefined) set('nome', reqStr(b.nome, 'nome', 1, 120));
  if (b.telefone !== undefined) set('telefone', optStr(b.telefone, 'telefone', 30));
  if (b.servico !== undefined) set('servico', reqStr(b.servico, 'servico', 1, 120));
  if (b.valor_combinado_centavos !== undefined || b.valorCombinadoCentavos !== undefined) {
    const novo = reqInt(b.valor_combinado_centavos ?? b.valorCombinadoCentavos, 'valor_combinado_centavos', 1);
    const pago = await db.get('SELECT COALESCE(SUM(valor_centavos),0) AS t FROM pagamentos_terceirizado WHERE terceirizado_id = ?', [tercId]);
    if (novo < pago.t) return erro(res, 400, 'valor combinado não pode ser menor que o já pago');
    set('valor_combinado_centavos', novo);
  }
  if (campos.length === 0) return erro(res, 400, 'nada para atualizar');
  vals.push(tercId, obraId, empresaId);
  await db.exec(`UPDATE terceirizados SET ${campos.join(', ')} WHERE id = ? AND obra_id = ? AND empresa_id = ?`, vals);
  send(res, 200, { ok: true });
}

async function rotaDeleteTerceirizado(req, res, obraId, tercId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const terc = await db.get('SELECT * FROM terceirizados WHERE id = ? AND obra_id = ? AND empresa_id = ?', [tercId, obraId, empresaId]);
  if (!terc) return erro(res, 404, 'terceirizado não encontrado');
  const pago = await db.get('SELECT COUNT(*) AS n FROM pagamentos_terceirizado WHERE terceirizado_id = ?', [tercId]);
  if (pago.n > 0) return erro(res, 400, 'terceirizado já tem pagamentos e não pode ser excluído');
  await db.exec('DELETE FROM terceirizados WHERE id = ? AND obra_id = ? AND empresa_id = ?', [tercId, obraId, empresaId]);
  send(res, 200, { ok: true });
}

async function rotaAddPagamentoTerceirizado(req, res, obraId, tercId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const terc = await db.get('SELECT * FROM terceirizados WHERE id = ? AND obra_id = ? AND empresa_id = ?', [tercId, obraId, empresaId]);
  if (!terc) return erro(res, 404, 'terceirizado não encontrado');
  const b = await readJson(req);
  const valor = reqInt(b.valor_centavos ?? b.valorCentavos, 'valor_centavos', 1);
  const data = reqData(b.data, 'data');
  const forma = b.forma_pagamento || b.formaPagamento ? reqEnum(b.forma_pagamento ?? b.formaPagamento, 'forma_pagamento', FORMAS) : null;
  const pago = await db.get('SELECT COALESCE(SUM(valor_centavos),0) AS t FROM pagamentos_terceirizado WHERE terceirizado_id = ?', [tercId]);
  const aPagar = terc.valor_combinado_centavos - pago.t;
  if (valor > aPagar) return erro(res, 400, 'pagamento maior que o valor a pagar');
  const despesaId = await db.insertReturningId(
    'INSERT INTO despesas (empresa_id, obra_id, descricao, categoria, valor_centavos, data) VALUES (?,?,?,?,?,?) RETURNING id',
    [empresaId, obraId, `Mão de obra — ${terc.nome} (${terc.servico})`, 'mao_de_obra', valor, data]
  );
  const id = await db.insertReturningId(
    'INSERT INTO pagamentos_terceirizado (empresa_id, obra_id, terceirizado_id, valor_centavos, data, forma_pagamento, observacao, despesa_id, criado_em) VALUES (?,?,?,?,?,?,?,?,?) RETURNING id',
    [empresaId, obraId, tercId, valor, data, forma, optStr(b.observacao, 'observacao', 500), despesaId, agoraIso()]
  );
  send(res, 201, { ok: true, id, despesa_id: despesaId, a_pagar_centavos: aPagar - valor });
}

async function rotaDeletePagamentoTerceirizado(req, res, obraId, tercId, pagId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const pag = await db.get('SELECT * FROM pagamentos_terceirizado WHERE id = ? AND terceirizado_id = ? AND obra_id = ? AND empresa_id = ?', [pagId, tercId, obraId, empresaId]);
  if (!pag) return erro(res, 404, 'pagamento não encontrado');
  if (pag.despesa_id) await db.exec('DELETE FROM despesas WHERE id = ? AND empresa_id = ?', [pag.despesa_id, empresaId]);
  await db.exec('DELETE FROM pagamentos_terceirizado WHERE id = ? AND empresa_id = ?', [pagId, empresaId]);
  send(res, 200, { ok: true });
}

// ---------------------------------------------------------------------------
// Comissões: alguém indica um serviço e recebe de 5% a 50% do orçamento da
// obra. O valor em reais é calculado do orçamento atual. Cada pagamento vira
// despesa de comissão, e o a pagar desconta do "pode gastar", como o
// terceirizado.
// ---------------------------------------------------------------------------

// Percentual em centésimos: 5% = 500, 50% = 5000.
function reqPercentual(v, campo) {
  return reqInt(v, campo, 500, 5000);
}

async function rotaAddComissao(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  if (!await obraDaEmpresa(empresaId, obraId)) return erro(res, 404, 'obra não encontrada');
  const b = await readJson(req);
  const id = await db.insertReturningId(
    'INSERT INTO comissoes (empresa_id, obra_id, nome, telefone, percentual_centesimos, criado_em) VALUES (?,?,?,?,?,?) RETURNING id',
    [
      empresaId, obraId,
      reqStr(b.nome, 'nome', 1, 120),
      optStr(b.telefone, 'telefone', 30),
      reqPercentual(b.percentual_centesimos ?? b.percentualCentesimos, 'percentual_centesimos'),
      agoraIso(),
    ]
  );
  send(res, 201, { ok: true, id });
}

async function rotaUpdateComissao(req, res, obraId, comId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const com = await db.get('SELECT * FROM comissoes WHERE id = ? AND obra_id = ? AND empresa_id = ?', [comId, obraId, empresaId]);
  if (!com) return erro(res, 404, 'comissão não encontrada');
  const b = await readJson(req);
  const campos = [];
  const vals = [];
  const set = (col, v) => { campos.push(`${col} = ?`); vals.push(v); };
  if (b.nome !== undefined) set('nome', reqStr(b.nome, 'nome', 1, 120));
  if (b.telefone !== undefined) set('telefone', optStr(b.telefone, 'telefone', 30));
  if (b.percentual_centesimos !== undefined || b.percentualCentesimos !== undefined) {
    const novo = reqPercentual(b.percentual_centesimos ?? b.percentualCentesimos, 'percentual_centesimos');
    const tc = await totaisComissoes(empresaId, obraId);
    const pago = await db.get('SELECT COALESCE(SUM(valor_centavos),0) AS t FROM pagamentos_comissao WHERE comissao_id = ?', [comId]);
    const novoValor = Math.round((tc.base_lucro_centavos * novo) / 10000);
    if (novoValor < pago.t) return erro(res, 400, 'percentual não pode deixar o valor abaixo do já pago');
    set('percentual_centesimos', novo);
  }
  if (campos.length === 0) return erro(res, 400, 'nada para atualizar');
  vals.push(comId, obraId, empresaId);
  await db.exec(`UPDATE comissoes SET ${campos.join(', ')} WHERE id = ? AND obra_id = ? AND empresa_id = ?`, vals);
  send(res, 200, { ok: true });
}

async function rotaDeleteComissao(req, res, obraId, comId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const com = await db.get('SELECT * FROM comissoes WHERE id = ? AND obra_id = ? AND empresa_id = ?', [comId, obraId, empresaId]);
  if (!com) return erro(res, 404, 'comissão não encontrada');
  const pago = await db.get('SELECT COUNT(*) AS n FROM pagamentos_comissao WHERE comissao_id = ?', [comId]);
  if (pago.n > 0) return erro(res, 400, 'comissão já tem pagamentos e não pode ser excluída');
  await db.exec('DELETE FROM comissoes WHERE id = ? AND obra_id = ? AND empresa_id = ?', [comId, obraId, empresaId]);
  send(res, 200, { ok: true });
}

async function rotaAddPagamentoComissao(req, res, obraId, comId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const com = await db.get('SELECT * FROM comissoes WHERE id = ? AND obra_id = ? AND empresa_id = ?', [comId, obraId, empresaId]);
  if (!com) return erro(res, 404, 'comissão não encontrada');
  const b = await readJson(req);
  const valor = reqInt(b.valor_centavos ?? b.valorCentavos, 'valor_centavos', 1);
  const data = reqData(b.data, 'data');
  const forma = b.forma_pagamento || b.formaPagamento ? reqEnum(b.forma_pagamento ?? b.formaPagamento, 'forma_pagamento', FORMAS) : null;
  const tc = await totaisComissoes(empresaId, obraId);
  const item = tc.comissoes.find((c) => c.id === comId);
  const aPagar = item ? item.a_pagar_centavos : 0;
  if (valor > aPagar) return erro(res, 400, 'pagamento maior que o valor a pagar');
  const despesaId = await db.insertReturningId(
    'INSERT INTO despesas (empresa_id, obra_id, descricao, categoria, valor_centavos, data) VALUES (?,?,?,?,?,?) RETURNING id',
    [empresaId, obraId, `Comissão — ${com.nome}`, 'comissao', valor, data]
  );
  const id = await db.insertReturningId(
    'INSERT INTO pagamentos_comissao (empresa_id, obra_id, comissao_id, valor_centavos, data, forma_pagamento, observacao, despesa_id, criado_em) VALUES (?,?,?,?,?,?,?,?,?) RETURNING id',
    [empresaId, obraId, comId, valor, data, forma, optStr(b.observacao, 'observacao', 500), despesaId, agoraIso()]
  );
  send(res, 201, { ok: true, id, despesa_id: despesaId, a_pagar_centavos: aPagar - valor });
}

async function rotaDeletePagamentoComissao(req, res, obraId, comId, pagId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const pag = await db.get('SELECT * FROM pagamentos_comissao WHERE id = ? AND comissao_id = ? AND obra_id = ? AND empresa_id = ?', [pagId, comId, obraId, empresaId]);
  if (!pag) return erro(res, 404, 'pagamento não encontrado');
  if (pag.despesa_id) await db.exec('DELETE FROM despesas WHERE id = ? AND empresa_id = ?', [pag.despesa_id, empresaId]);
  await db.exec('DELETE FROM pagamentos_comissao WHERE id = ? AND empresa_id = ?', [pagId, empresaId]);
  send(res, 200, { ok: true });
}

async function rotaListCatalogo(req, res) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const itens = await db.all('SELECT * FROM servicos_catalogo WHERE empresa_id = ? ORDER BY descricao', [empresaId]);
  send(res, 200, { ok: true, catalogo: itens });
}

async function rotaAddCatalogo(req, res) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const b = await readJson(req);
  const id = await db.insertReturningId(
    'INSERT INTO servicos_catalogo (empresa_id, descricao, valor_unit_centavos, unidade) VALUES (?,?,?,?) RETURNING id',
    [
      empresaId,
      reqStr(b.descricao, 'descricao', 1, 200),
      reqInt(b.valor_unit_centavos ?? b.valorUnitCentavos, 'valor_unit_centavos', 0),
      optStr(b.unidade, 'unidade', 20),
    ]
  );
  send(res, 201, { ok: true, id });
}

async function rotaDeleteCatalogo(req, res, itemId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const r = await db.run('DELETE FROM servicos_catalogo WHERE id = ? AND empresa_id = ?', [itemId, empresaId]);
  if (r.changes === 0) return erro(res, 404, 'serviço não encontrado');
  send(res, 200, { ok: true });
}

async function rotaListAgenda(req, res, url) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const inicio = url.searchParams.get('inicio') || hojeStr().slice(0, 7) + '-01';
  const fim = url.searchParams.get('fim') || somarMeses(inicio, 1);
  const compromissos = await db.all(
    `SELECT c.*, o.nome AS obra_nome FROM compromissos c LEFT JOIN obras o ON o.id = c.obra_id
     WHERE c.empresa_id = ? AND c.data >= ? AND c.data <= ? ORDER BY c.data, c.hora`,
    [empresaId, inicio, fim]
  );
  const parcelas = await db.all(
    `SELECT p.*, o.nome AS obra_nome, o.cliente AS obra_cliente FROM parcelas p JOIN obras o ON o.id = p.obra_id
     WHERE p.empresa_id = ? AND p.vencimento >= ? AND p.vencimento <= ? ORDER BY p.vencimento`,
    [empresaId, inicio, fim]
  );
  const obras = await db.all(
    `SELECT id, nome, cliente, data_inicio, previsao_fim, status FROM obras
     WHERE empresa_id = ? AND ((data_inicio >= ? AND data_inicio <= ?) OR (previsao_fim >= ? AND previsao_fim <= ?))`,
    [empresaId, inicio, fim, inicio, fim]
  );
  send(res, 200, { ok: true, inicio, fim, compromissos, parcelas, obras });
}

async function rotaAddCompromisso(req, res) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const b = await readJson(req);
  const obraId = optInt(b.obra_id ?? b.obraId, 'obra_id', 1);
  if (obraId && !await obraDaEmpresa(empresaId, obraId)) return erro(res, 404, 'obra não encontrada');
  const id = await db.insertReturningId(
    'INSERT INTO compromissos (empresa_id, obra_id, titulo, data, hora, tipo, criado_em) VALUES (?,?,?,?,?,?,?) RETURNING id',
    [
      empresaId, obraId,
      reqStr(b.titulo, 'titulo', 1, 200),
      reqData(b.data, 'data'),
      optStr(b.hora, 'hora', 5),
      optStr(b.tipo, 'tipo', 50),
      agoraIso(),
    ]
  );
  send(res, 201, { ok: true, id });
}

async function rotaUpdateCompromisso(req, res, compId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const b = await readJson(req);
  const campos = [];
  const vals = [];
  if (b.titulo !== undefined) { campos.push('titulo = ?'); vals.push(reqStr(b.titulo, 'titulo', 1, 200)); }
  if (b.data !== undefined) { campos.push('data = ?'); vals.push(reqData(b.data, 'data')); }
  if (b.hora !== undefined) { campos.push('hora = ?'); vals.push(optStr(b.hora, 'hora', 5)); }
  if (b.tipo !== undefined) { campos.push('tipo = ?'); vals.push(optStr(b.tipo, 'tipo', 50)); }
  if (b.obra_id !== undefined || b.obraId !== undefined) {
    const obraId = optInt(b.obra_id ?? b.obraId, 'obra_id', 1);
    if (obraId && !await obraDaEmpresa(empresaId, obraId)) return erro(res, 404, 'obra não encontrada');
    campos.push('obra_id = ?'); vals.push(obraId);
  }
  if (campos.length === 0) return erro(res, 400, 'nada para atualizar');
  vals.push(compId, empresaId);
  const r = await db.run(`UPDATE compromissos SET ${campos.join(', ')} WHERE id = ? AND empresa_id = ?`, vals);
  if (r.changes === 0) return erro(res, 404, 'compromisso não encontrado');
  send(res, 200, { ok: true });
}

async function rotaDeleteCompromisso(req, res, compId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const r = await db.run('DELETE FROM compromissos WHERE id = ? AND empresa_id = ?', [compId, empresaId]);
  if (r.changes === 0) return erro(res, 404, 'compromisso não encontrado');
  send(res, 200, { ok: true });
}

async function rotaRelatorioLucro(req, res, url) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const mes = url.searchParams.get('mes') || hojeStr().slice(0, 7);
  if (!RE_MES.test(mes)) return erro(res, 400, 'mês precisa ser AAAA-MM');
  const ini = mes + '-01';
  const fim = somarMeses(ini, 1);
  const obras = await db.all('SELECT id, nome, cliente FROM obras WHERE empresa_id = ? ORDER BY nome', [empresaId]);
  const porObra = [];
  let entrou = 0;
  let saiu = 0;
  for (const o of obras) {
    const e = await db.get(
      'SELECT COALESCE(SUM(valor_centavos),0) AS t FROM recebimentos WHERE obra_id = ? AND empresa_id = ? AND data >= ? AND data < ?',
      [o.id, empresaId, ini, fim]
    );
    const s = await db.get(
      'SELECT COALESCE(SUM(valor_centavos),0) AS t FROM despesas WHERE obra_id = ? AND empresa_id = ? AND data >= ? AND data < ?',
      [o.id, empresaId, ini, fim]
    );
    const ea = await db.get(
      'SELECT COALESCE(SUM(valor_centavos),0) AS t FROM recebimentos WHERE obra_id = ? AND empresa_id = ?',
      [o.id, empresaId]
    );
    const sa = await db.get(
      'SELECT COALESCE(SUM(valor_centavos),0) AS t FROM despesas WHERE obra_id = ? AND empresa_id = ?',
      [o.id, empresaId]
    );
    entrou += e.t;
    saiu += s.t;
    porObra.push({
      obra_id: o.id, obra_nome: o.nome, cliente: o.cliente,
      entrou_centavos: e.t, saiu_centavos: s.t, lucro_centavos: e.t - s.t,
      lucro_acumulado_centavos: ea.t - sa.t,
    });
  }
  send(res, 200, {
    ok: true, mes,
    entrou_centavos: entrou, saiu_centavos: saiu, lucro_centavos: entrou - saiu,
    por_obra: porObra,
  });
}

async function rotaTotais(req, res) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const obras = await db.all('SELECT id, orcamento_centavos FROM obras WHERE empresa_id = ?', [empresaId]);
  let orcado = 0;
  let recebido = 0;
  let gasto = 0;
  let maoObraAPagar = 0;
  let comissaoAPagar = 0;
  for (const o of obras) {
    orcado += o.orcamento_centavos;
    const t = await totaisObra(empresaId, o.id);
    recebido += t.recebido_centavos;
    gasto += t.gasto_centavos;
    const tt = await totaisTerceirizados(empresaId, o.id);
    maoObraAPagar += tt.a_pagar_centavos;
    const tc = await totaisComissoes(empresaId, o.id);
    comissaoAPagar += tc.a_pagar_centavos;
  }
  const fin = await db.get(
    `SELECT
       COALESCE(SUM(CASE WHEN status='pendente' AND vencimento < ? THEN valor_centavos ELSE 0 END),0) AS vencido,
       COALESCE(SUM(CASE WHEN status='pendente' AND vencimento >= ? THEN valor_centavos ELSE 0 END),0) AS a_receber
     FROM parcelas WHERE empresa_id = ?`,
    [hojeStr(), hojeStr(), empresaId]
  );
  send(res, 200, {
    ok: true,
    obras_ativas: obras.length,
    orcado_centavos: orcado,
    recebido_centavos: recebido,
    gasto_centavos: gasto,
    saldo_centavos: recebido - gasto,
    a_receber_centavos: fin.a_receber,
    vencido_centavos: fin.vencido,
    mao_obra_a_pagar_centavos: maoObraAPagar,
    comissao_a_pagar_centavos: comissaoAPagar,
  });
}

async function rotaPortfolio(req, res) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const fotos = await db.all(
    "SELECT obra_id, momento, COUNT(*) AS n FROM obra_fotos WHERE empresa_id = ? AND momento IN ('antes','depois') GROUP BY obra_id, momento",
    [empresaId]
  );
  const porObra = {};
  for (const f of fotos) {
    porObra[f.obra_id] = porObra[f.obra_id] || {};
    porObra[f.obra_id][f.momento] = f.n;
  }
  const ids = Object.keys(porObra).filter((id) => porObra[id].antes && porObra[id].depois);
  const out = [];
  for (const id of ids) {
    const obra = await db.get('SELECT id, nome, cliente FROM obras WHERE id = ? AND empresa_id = ?', [id, empresaId]);
    if (obra) out.push({ obra_id: obra.id, obra_nome: obra.nome, cliente: obra.cliente });
  }
  send(res, 200, { ok: true, portfolio: out });
}

// ---------------------------------------------------------------------------
// Rotas: portal do cliente e cartão digital (links públicos por token)
// ---------------------------------------------------------------------------

async function rotaGerarPortal(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const obra = await obraDaEmpresa(empresaId, obraId);
  if (!obra) return erro(res, 404, 'obra não encontrada');
  const token = novoToken();
  await db.exec('UPDATE obras SET portal_token = ? WHERE id = ? AND empresa_id = ?', [token, obraId, empresaId]);
  send(res, 200, { ok: true, token });
}

async function rotaRevogarPortal(req, res, obraId) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const r = await db.run('UPDATE obras SET portal_token = NULL WHERE id = ? AND empresa_id = ? AND portal_token IS NOT NULL', [obraId, empresaId]);
  if (r.changes === 0) return erro(res, 404, 'obra sem portal ativo');
  send(res, 200, { ok: true });
}

async function rotaGetPortalPublico(req, res, token) {
  const obra = await db.get('SELECT * FROM obras WHERE portal_token = ?', [token]);
  if (!obra) return erro(res, 404, 'link do portal inválido ou revogado');
  const empresa = await db.get('SELECT * FROM empresas WHERE id = ?', [obra.empresa_id]);
  const tarefas = await db.all('SELECT id, titulo, feita FROM tarefas WHERE obra_id = ? ORDER BY id', [obra.id]);
  const fotos = await db.all(
    'SELECT id, tarefa_id, momento, legenda, mime_type, data_base64, criado_em FROM obra_fotos WHERE obra_id = ? ORDER BY criado_em DESC',
    [obra.id]
  );
  const parcelas = await db.all(
    "SELECT id, numero, descricao, valor_centavos, vencimento, forma_pagamento, status FROM parcelas WHERE obra_id = ? ORDER BY numero",
    [obra.id]
  );
  const recebimentos = await db.get(
    'SELECT COALESCE(SUM(valor_centavos),0) AS t FROM recebimentos WHERE obra_id = ?',
    [obra.id]
  );
  const extras = await db.all(
    "SELECT id, descricao, valor_centavos, status FROM extras WHERE obra_id = ? AND status IN ('aguardando','aprovado') ORDER BY id",
    [obra.id]
  );
  const feitas = tarefas.filter((t) => t.feita).length;
  send(res, 200, {
    ok: true,
    empresa: { nome: empresa.nome, telefone: empresa.telefone, chave_pix: empresa.chave_pix, tem_logo: !!empresa.logo_base64 },
    obra: {
      nome: obra.nome, cliente: obra.cliente,
      orcamento_centavos: obra.orcamento_centavos,
      recebido_centavos: recebimentos.t,
      falta_receber_centavos: Math.max(0, obra.orcamento_centavos - recebimentos.t),
      status: obra.status,
      previsao_fim: obra.previsao_fim,
      progresso: tarefas.length ? Math.round((feitas / tarefas.length) * 100) : 0,
    },
    tarefas, fotos, parcelas, extras,
  });
}

async function rotaPortalResponderExtra(req, res, token, extraId) {
  const obra = await db.get('SELECT * FROM obras WHERE portal_token = ?', [token]);
  if (!obra) return erro(res, 404, 'link do portal inválido ou revogado');
  const b = await readJson(req);
  const aprovado = b.aprovado === true;
  const extra = await db.get(
    "SELECT * FROM extras WHERE id = ? AND obra_id = ? AND status = 'aguardando'",
    [extraId, obra.id]
  );
  if (!extra) return erro(res, 404, 'extra não encontrado ou já respondido');
  if (aprovado) {
    const nItens = await db.get('SELECT COUNT(*) AS n FROM orcamento_itens WHERE obra_id = ?', [obra.id]);
    if (nItens.n === 0 && obra.orcamento_centavos > 0) {
      await db.exec(
        'INSERT INTO orcamento_itens (empresa_id, obra_id, descricao, quantidade_centesimos, unidade, valor_unit_centavos) VALUES (?,?,?,?,?,?)',
        [obra.empresa_id, obra.id, 'Orçamento original', 100, 'un', obra.orcamento_centavos]
      );
    }
    await db.exec(
      'INSERT INTO orcamento_itens (empresa_id, obra_id, descricao, quantidade_centesimos, unidade, valor_unit_centavos) VALUES (?,?,?,?,?,?)',
      [obra.empresa_id, obra.id, `Extra: ${extra.descricao}`, 100, 'un', extra.valor_centavos]
    );
    await db.exec("UPDATE extras SET status = 'aprovado' WHERE id = ?", [extraId]);
    await recalcOrcamento(obra.empresa_id, obra.id);
  } else {
    await db.exec("UPDATE extras SET status = 'recusado' WHERE id = ?", [extraId]);
  }
  send(res, 200, { ok: true, aprovado });
}

async function rotaGerarCartao(req, res) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  const token = novoToken();
  await db.exec('UPDATE empresas SET cartao_token = ? WHERE id = ?', [token, empresaId]);
  send(res, 200, { ok: true, token });
}

async function rotaRevogarCartao(req, res) {
  const empresaId = await exigirAuth(req, res);
  if (!empresaId) return;
  await db.exec('UPDATE empresas SET cartao_token = NULL WHERE id = ?', [empresaId]);
  send(res, 200, { ok: true });
}

async function rotaGetCartaoPublico(req, res, token) {
  const empresa = await db.get('SELECT * FROM empresas WHERE cartao_token = ?', [token]);
  if (!empresa) return erro(res, 404, 'link do cartão inválido ou revogado');
  const fotos = await db.all(
    "SELECT obra_id, momento FROM obra_fotos WHERE empresa_id = ? AND momento IN ('antes','depois')",
    [empresa.id]
  );
  const porObra = {};
  for (const f of fotos) {
    porObra[f.obra_id] = porObra[f.obra_id] || {};
    porObra[f.obra_id][f.momento] = true;
  }
  const portfolio = [];
  for (const id of Object.keys(porObra)) {
    if (porObra[id].antes && porObra[id].depois) {
      const obra = await db.get('SELECT id, nome, cliente FROM obras WHERE id = ?', [id]);
      if (obra) portfolio.push({ obra_id: obra.id, obra_nome: obra.nome, cliente: obra.cliente });
    }
  }
  send(res, 200, {
    ok: true,
    empresa: {
      nome: empresa.nome, telefone: empresa.telefone, email: empresa.email,
      endereco: empresa.endereco, chave_pix: empresa.chave_pix, tem_logo: !!empresa.logo_base64,
    },
    portfolio,
  });
}

async function rotaGetPdfPublico(req, res, token) {
  // O token aqui é o do portal da obra: os dados do orçamento para o cliente baixar o PDF.
  const obra = await db.get('SELECT * FROM obras WHERE portal_token = ?', [token]);
  if (!obra) return erro(res, 404, 'link inválido ou revogado');
  const empresa = await db.get('SELECT * FROM empresas WHERE id = ?', [obra.empresa_id]);
  const itens = await db.all('SELECT * FROM orcamento_itens WHERE obra_id = ? ORDER BY id', [obra.id]);
  const recebimentos = await db.get('SELECT COALESCE(SUM(valor_centavos),0) AS t FROM recebimentos WHERE obra_id = ?', [obra.id]);
  send(res, 200, {
    ok: true,
    empresa: publicEmpresa(empresa),
    obra: publicObra(obra),
    itens,
    recebido_centavos: recebimentos.t,
    falta_receber_centavos: Math.max(0, obra.orcamento_centavos - recebimentos.t),
  });
}

// ---------------------------------------------------------------------------
// Roteador
// ---------------------------------------------------------------------------

const rotas = [
  // Saúde (sem autenticação)
  ['GET', /^\/$/, (req, res) => send(res, 200, { ok: true, app: 'reforma-na-mao-servidor', versao: '1.3.0' })],
  ['GET', /^\/api\/saude$/, (req, res) => send(res, 200, { ok: true, banco: db.isPostgres() ? 'postgres' : 'sqlite' })],
  // Auth
  ['POST', /^\/api\/auth\/registrar$/, rotaAuthRegistrar],
  ['POST', /^\/api\/auth\/entrar$/, (req, res) => rotaAuthEntrar(req, res, req.socket.remoteAddress)],
  ['POST', /^\/api\/auth\/sair$/, rotaAuthSair],
  // Empresa
  ['GET', /^\/api\/empresa$/, rotaGetEmpresa],
  ['PUT', /^\/api\/empresa$/, rotaSaveEmpresa],
  ['POST', /^\/api\/empresa\/logo$/, rotaSetLogo],
  ['DELETE', /^\/api\/empresa\/logo$/, rotaRemoveLogo],
  ['GET', /^\/api\/empresa\/logo$/, rotaGetLogo],
  ['POST', /^\/api\/empresa\/cartao\/gerar$/, rotaGerarCartao],
  ['POST', /^\/api\/empresa\/cartao\/revogar$/, rotaRevogarCartao],
  // Obras
  ['GET', /^\/api\/obras$/, rotaListObras],
  ['POST', /^\/api\/obras$/, rotaCreateObra],
  ['GET', /^\/api\/obras\/(\d+)$/, (req, res, m) => rotaGetObra(req, res, Number(m[1]))],
  ['PUT', /^\/api\/obras\/(\d+)$/, (req, res, m) => rotaUpdateObra(req, res, Number(m[1]))],
  ['DELETE', /^\/api\/obras\/(\d+)$/, (req, res, m) => rotaDeleteObra(req, res, Number(m[1]))],
  ['PATCH', /^\/api\/obras\/(\d+)\/status$/, (req, res, m) => rotaUpdateObraStatus(req, res, Number(m[1]))],
  ['PATCH', /^\/api\/obras\/(\d+)\/orcamento$/, (req, res, m) => rotaUpdateOrcamento(req, res, Number(m[1]))],
  ['PATCH', /^\/api\/obras\/(\d+)\/observacao$/, (req, res, m) => rotaUpdateObservacao(req, res, Number(m[1]))],
  ['PATCH', /^\/api\/obras\/(\d+)\/pagamento$/, (req, res, m) => rotaSaveObraPagamento(req, res, Number(m[1]))],
  // Itens do orçamento
  ['POST', /^\/api\/obras\/(\d+)\/itens$/, (req, res, m) => rotaAddItem(req, res, Number(m[1]))],
  ['PATCH', /^\/api\/obras\/(\d+)\/itens\/(\d+)\/quantidade$/, (req, res, m) => rotaUpdateItemQtd(req, res, Number(m[1]), Number(m[2]))],
  ['DELETE', /^\/api\/obras\/(\d+)\/itens\/(\d+)$/, (req, res, m) => rotaDeleteItem(req, res, Number(m[1]), Number(m[2]))],
  // Despesas e recebimentos
  ['POST', /^\/api\/obras\/(\d+)\/despesas$/, (req, res, m) => rotaAddDespesa(req, res, Number(m[1]))],
  ['DELETE', /^\/api\/obras\/(\d+)\/despesas\/(\d+)$/, (req, res, m) => rotaDeleteDespesa(req, res, Number(m[1]), Number(m[2]))],
  ['POST', /^\/api\/obras\/(\d+)\/recebimentos$/, (req, res, m) => rotaAddRecebimento(req, res, Number(m[1]))],
  ['DELETE', /^\/api\/obras\/(\d+)\/recebimentos\/(\d+)$/, (req, res, m) => rotaDeleteRecebimento(req, res, Number(m[1]), Number(m[2]))],
  // Tarefas
  ['POST', /^\/api\/obras\/(\d+)\/tarefas$/, (req, res, m) => rotaAddTarefa(req, res, Number(m[1]))],
  ['PATCH', /^\/api\/obras\/(\d+)\/tarefas\/(\d+)\/toggle$/, (req, res, m) => rotaToggleTarefa(req, res, Number(m[1]), Number(m[2]))],
  ['DELETE', /^\/api\/obras\/(\d+)\/tarefas\/(\d+)$/, (req, res, m) => rotaDeleteTarefa(req, res, Number(m[1]), Number(m[2]))],
  // Fotos
  ['POST', /^\/api\/obras\/(\d+)\/fotos$/, (req, res, m) => rotaAddFoto(req, res, Number(m[1]))],
  ['GET', /^\/api\/obras\/(\d+)\/fotos\/(\d+)$/, (req, res, m) => rotaGetFoto(req, res, Number(m[1]), Number(m[2]))],
  ['DELETE', /^\/api\/obras\/(\d+)\/fotos\/(\d+)$/, (req, res, m) => rotaDeleteFoto(req, res, Number(m[1]), Number(m[2]))],
  // Materiais
  ['POST', /^\/api\/obras\/(\d+)\/materiais$/, (req, res, m) => rotaAddMaterial(req, res, Number(m[1]))],
  ['PATCH', /^\/api\/obras\/(\d+)\/materiais\/(\d+)\/toggle$/, (req, res, m) => rotaToggleMaterial(req, res, Number(m[1]), Number(m[2]))],
  ['DELETE', /^\/api\/obras\/(\d+)\/materiais\/(\d+)$/, (req, res, m) => rotaDeleteMaterial(req, res, Number(m[1]), Number(m[2]))],
  // Medições
  ['POST', /^\/api\/obras\/(\d+)\/medicoes$/, (req, res, m) => rotaAddMedicao(req, res, Number(m[1]))],
  ['POST', /^\/api\/obras\/(\d+)\/medicoes\/(\d+)\/recebida$/, (req, res, m) => rotaMarcarMedicaoRecebida(req, res, Number(m[1]), Number(m[2]))],
  ['DELETE', /^\/api\/obras\/(\d+)\/medicoes\/(\d+)$/, (req, res, m) => rotaDeleteMedicao(req, res, Number(m[1]), Number(m[2]))],
  // Extras
  ['POST', /^\/api\/obras\/(\d+)\/extras$/, (req, res, m) => rotaAddExtra(req, res, Number(m[1]))],
  ['POST', /^\/api\/obras\/(\d+)\/extras\/(\d+)\/aprovar$/, (req, res, m) => rotaAprovarExtra(req, res, Number(m[1]), Number(m[2]))],
  ['POST', /^\/api\/obras\/(\d+)\/extras\/(\d+)\/recusar$/, (req, res, m) => rotaRecusarExtra(req, res, Number(m[1]), Number(m[2]))],
  ['DELETE', /^\/api\/obras\/(\d+)\/extras\/(\d+)$/, (req, res, m) => rotaDeleteExtra(req, res, Number(m[1]), Number(m[2]))],
  // Diárias
  ['POST', /^\/api\/obras\/(\d+)\/diarias$/, (req, res, m) => rotaAddDiaria(req, res, Number(m[1]))],
  ['DELETE', /^\/api\/obras\/(\d+)\/diarias\/(\d+)$/, (req, res, m) => rotaDeleteDiaria(req, res, Number(m[1]), Number(m[2]))],
  ['POST', /^\/api\/obras\/(\d+)\/diarias\/(\d+)\/pagar$/, (req, res, m) => rotaPagarDiarias(req, res, Number(m[1]), Number(m[2]))],
  // Mão de obra terceirizada
  ['POST', /^\/api\/obras\/(\d+)\/terceirizados$/, (req, res, m) => rotaAddTerceirizado(req, res, Number(m[1]))],
  ['PUT', /^\/api\/obras\/(\d+)\/terceirizados\/(\d+)$/, (req, res, m) => rotaUpdateTerceirizado(req, res, Number(m[1]), Number(m[2]))],
  ['DELETE', /^\/api\/obras\/(\d+)\/terceirizados\/(\d+)$/, (req, res, m) => rotaDeleteTerceirizado(req, res, Number(m[1]), Number(m[2]))],
  ['POST', /^\/api\/obras\/(\d+)\/terceirizados\/(\d+)\/pagamentos$/, (req, res, m) => rotaAddPagamentoTerceirizado(req, res, Number(m[1]), Number(m[2]))],
  ['DELETE', /^\/api\/obras\/(\d+)\/terceirizados\/(\d+)\/pagamentos\/(\d+)$/, (req, res, m) => rotaDeletePagamentoTerceirizado(req, res, Number(m[1]), Number(m[2]), Number(m[3]))],
  // Comissões
  ['POST', /^\/api\/obras\/(\d+)\/comissoes$/, (req, res, m) => rotaAddComissao(req, res, Number(m[1]))],
  ['PUT', /^\/api\/obras\/(\d+)\/comissoes\/(\d+)$/, (req, res, m) => rotaUpdateComissao(req, res, Number(m[1]), Number(m[2]))],
  ['DELETE', /^\/api\/obras\/(\d+)\/comissoes\/(\d+)$/, (req, res, m) => rotaDeleteComissao(req, res, Number(m[1]), Number(m[2]))],
  ['POST', /^\/api\/obras\/(\d+)\/comissoes\/(\d+)\/pagamentos$/, (req, res, m) => rotaAddPagamentoComissao(req, res, Number(m[1]), Number(m[2]))],
  ['DELETE', /^\/api\/obras\/(\d+)\/comissoes\/(\d+)\/pagamentos\/(\d+)$/, (req, res, m) => rotaDeletePagamentoComissao(req, res, Number(m[1]), Number(m[2]), Number(m[3]))],
  // Financeiro
  ['GET', /^\/api\/financeiro$/, rotaListFinanceiro],
  ['POST', /^\/api\/obras\/(\d+)\/parcelas\/gerar$/, (req, res, m) => rotaGerarParcelas(req, res, Number(m[1]))],
  ['POST', /^\/api\/parcelas\/(\d+)\/pagar$/, (req, res, m) => rotaMarcarParcelaPaga(req, res, Number(m[1]))],
  ['POST', /^\/api\/parcelas\/(\d+)\/desfazer$/, (req, res, m) => rotaDesfazerParcelaPaga(req, res, Number(m[1]))],
  ['PATCH', /^\/api\/parcelas\/(\d+)$/, (req, res, m) => rotaUpdateParcela(req, res, Number(m[1]))],
  // Equipe e catálogo
  ['GET', /^\/api\/equipe$/, rotaListEquipe],
  ['POST', /^\/api\/equipe$/, rotaAddPessoa],
  ['DELETE', /^\/api\/equipe\/(\d+)$/, (req, res, m) => rotaDeletePessoa(req, res, Number(m[1]))],
  ['GET', /^\/api\/catalogo$/, rotaListCatalogo],
  ['POST', /^\/api\/catalogo$/, rotaAddCatalogo],
  ['DELETE', /^\/api\/catalogo\/(\d+)$/, (req, res, m) => rotaDeleteCatalogo(req, res, Number(m[1]))],
  // Agenda, relatório, totais, portfólio
  ['GET', /^\/api\/agenda$/, (req, res, _, url) => rotaListAgenda(req, res, url)],
  ['POST', /^\/api\/compromissos$/, rotaAddCompromisso],
  ['PUT', /^\/api\/compromissos\/(\d+)$/, (req, res, m) => rotaUpdateCompromisso(req, res, Number(m[1]))],
  ['DELETE', /^\/api\/compromissos\/(\d+)$/, (req, res, m) => rotaDeleteCompromisso(req, res, Number(m[1]))],
  ['GET', /^\/api\/relatorio\/lucro$/, (req, res, _, url) => rotaRelatorioLucro(req, res, url)],
  ['GET', /^\/api\/totais$/, rotaTotais],
  ['GET', /^\/api\/portfolio$/, rotaPortfolio],
  // Portal do cliente (gerenciar) e público
  ['POST', /^\/api\/obras\/(\d+)\/portal\/gerar$/, (req, res, m) => rotaGerarPortal(req, res, Number(m[1]))],
  ['POST', /^\/api\/obras\/(\d+)\/portal\/revogar$/, (req, res, m) => rotaRevogarPortal(req, res, Number(m[1]))],
  ['GET', /^\/api\/public\/portal\/([0-9a-f]{64})$/, (req, res, m) => rotaGetPortalPublico(req, res, m[1])],
  ['POST', /^\/api\/public\/portal\/([0-9a-f]{64})\/extra\/(\d+)$/, (req, res, m) => rotaPortalResponderExtra(req, res, m[1], Number(m[2]))],
  ['GET', /^\/api\/public\/cartao\/([0-9a-f]{64})$/, (req, res, m) => rotaGetCartaoPublico(req, res, m[1])],
  ['GET', /^\/api\/public\/pdf\/([0-9a-f]{64})$/, (req, res, m) => rotaGetPdfPublico(req, res, m[1])],
];

async function tratar(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const caminho = url.pathname.replace(/\/+$/, '') || '/';

  // Pré-voo do CORS (o aplicativo de celular chama de outra origem).
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    });
    res.end();
    return;
  }

  for (const [metodo, padrao, fn] of rotas) {
    if (metodo !== req.method) continue;
    const m = caminho.match(padrao);
    if (!m) continue;
    try {
      await fn(req, res, m, url);
    } catch (e) {
      if (e && e.status) {
        erro(res, e.status, e.message);
      } else {
        console.error('ERRO', req.method, caminho, e);
        erro(res, 500, 'erro interno do servidor');
      }
    }
    return;
  }
  erro(res, 404, 'rota não encontrada');
}

async function main() {
  await db.init();
  const server = http.createServer(tratar);
  server.listen(PORT, HOST, () => {
    console.log(`Obras e Reformas — servidor no ar em http://${HOST}:${PORT} (banco: ${db.isPostgres() ? 'postgres' : 'sqlite'})`);
  });
}

if (require.main === module) {
  main().catch((e) => {
    console.error('Não consegui subir o servidor:', e);
    process.exit(1);
  });
}

module.exports = { tratar };
