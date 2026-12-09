// db.js — Camada de dados do Reforma na Mão
// Dois motores, mesma API:
//   - SQLite (padrão): arquivo local data/reforma-na-mao.db, via node:sqlite (sem dependências).
//     Ideal para rodar no computador e testar. Não precisa instalar nada.
//   - Postgres (quando a variável DATABASE_URL existe): usado na hospedagem (ex.: Supabase gratuito).
//     O disco dos planos gratuitos de hospedagem de app some quando o serviço reinicia, por isso
//     em produção o banco precisa ser um Postgres externo — os dados ficam salvos de verdade.
//
// Convenções (iguais às do app no Muse):
//   - Valores de dinheiro sempre em CENTAVOS (inteiros). R$ 10,50 = 1050.
//   - Datas no formato AAAA-MM-DD. Mês no formato AAAA-MM.
//   - Listas (formas de pagamento, opções de boleto) guardadas como JSON em texto.
//   - Flags (feita, paga, comprado...) como 0/1, nunca boolean — funciona igual nos dois bancos.

const fs = require('node:fs');
const path = require('node:path');

const usePostgres = !!process.env.DATABASE_URL;
let sqliteDb = null;
let pgPool = null;

function isPostgres() {
  return usePostgres;
}

// Converte os placeholders "?" (SQLite) para "$1, $2..." (Postgres).
function toPgPlaceholders(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => '$' + (++i));
}

function initSqlite() {
  const { DatabaseSync } = require('node:sqlite');
  const dir = path.join(__dirname, 'data');
  fs.mkdirSync(dir, { recursive: true });
  const file = process.env.SQLITE_FILE || path.join(dir, 'reforma-na-mao.db');
  sqliteDb = new DatabaseSync(file);
  sqliteDb.exec('PRAGMA journal_mode = WAL;');
  sqliteDb.exec('PRAGMA foreign_keys = ON;');
  return sqliteDb;
}

async function initPostgres() {
  // Carregado só quando DATABASE_URL existe, para o modo SQLite não precisar de nada.
  const pg = require('pg');
  // No Postgres, SUM() e COUNT() devolvem BIGINT e divisões devolvem NUMERIC,
  // e o driver 'pg' entrega esses tipos como texto. Sem isso o servidor
  // devolveria "33334" (texto) em vez de 33334 (número), e somas como
  // recebido += "33334" virariam "033334". Por isso convertemos para número.
  pg.types.setTypeParser(20, (v) => parseInt(v, 10)); // int8
  pg.types.setTypeParser(1700, (v) => parseFloat(v)); // numeric
  const { Pool } = pg;
  pgPool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
    max: 5,
  });
  await pgPool.query('SELECT 1');
  return pgPool;
}

async function init() {
  if (usePostgres) {
    await initPostgres();
  } else {
    initSqlite();
  }
  await createSchema();
}

// Executa SQL sem retorno (CREATE, INSERT sem RETURNING, UPDATE, DELETE).
async function exec(sql, params = []) {
  if (usePostgres) {
    await pgPool.query(toPgPlaceholders(sql), params);
    return;
  }
  sqliteDb.prepare(sql).run(...params);
}

// SELECT que retorna várias linhas.
async function all(sql, params = []) {
  if (usePostgres) {
    const r = await pgPool.query(toPgPlaceholders(sql), params);
    return r.rows;
  }
  return sqliteDb.prepare(sql).all(...params);
}

// SELECT que retorna uma linha (ou null).
async function get(sql, params = []) {
  const rows = await all(sql, params);
  return rows.length ? rows[0] : null;
}

// INSERT/UPDATE/DELETE com retorno. Para INSERT use sempre "... RETURNING id".
// Retorna { id, changes }.
async function run(sql, params = []) {
  if (usePostgres) {
    const r = await pgPool.query(toPgPlaceholders(sql), params);
    const row = r.rows && r.rows[0];
    return { id: row ? row.id : null, changes: r.rowCount };
  }
  const info = sqliteDb.prepare(sql).run(...params);
  return { id: Number(info.lastInsertRowid) || null, changes: info.changes };
}

// INSERT ... RETURNING id — devolve o id da linha criada (igual nos dois bancos).
async function insertReturningId(sql, params = []) {
  if (usePostgres) {
    const r = await pgPool.query(toPgPlaceholders(sql), params);
    return r.rows[0].id;
  }
  const info = sqliteDb.prepare(sql).run(...params);
  return Number(info.lastInsertRowid);
}

function parseJson(text, fallback) {
  if (text === null || text === undefined) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

// ---------------------------------------------------------------------------
// Esquema — as tabelas espelham as ações do app no Muse (gerenciador-de-obras).
// Toda tabela de dados tem empresa_id: cada empresa só enxerga os próprios dados.
// ---------------------------------------------------------------------------

const SCHEMA_SQLITE = `
CREATE TABLE IF NOT EXISTS empresas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nome TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  senha_hash TEXT NOT NULL,
  senha_salt TEXT NOT NULL,
  telefone TEXT,
  endereco TEXT,
  cep TEXT,
  numero TEXT,
  documento TEXT,
  chave_pix TEXT,
  formas_pagamento TEXT NOT NULL DEFAULT '["pix"]',
  boleto_opcoes TEXT NOT NULL DEFAULT '["entrada_15_30_45"]',
  cartao_max_parcelas INTEGER NOT NULL DEFAULT 12,
  pagamento_detalhes TEXT,
  logo_base64 TEXT,
  logo_mime TEXT,
  cartao_token TEXT,
  criado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessoes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  criado_em TEXT NOT NULL,
  expira_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS obras (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  cliente TEXT NOT NULL,
  telefone TEXT,
  endereco TEXT,
  orcamento_centavos INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'andamento',
  data_inicio TEXT,
  previsao_fim TEXT,
  notas TEXT,
  observacao TEXT,
  formas_pagamento TEXT,
  boleto_opcao TEXT,
  cartao_parcelas INTEGER,
  portal_token TEXT,
  criado_em TEXT NOT NULL,
  atualizado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orcamento_itens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  descricao TEXT NOT NULL,
  quantidade_centesimos INTEGER NOT NULL,
  unidade TEXT,
  valor_unit_centavos INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS despesas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  descricao TEXT NOT NULL,
  categoria TEXT NOT NULL,
  valor_centavos INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS recebimentos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  valor_centavos INTEGER NOT NULL,
  data TEXT NOT NULL,
  descricao TEXT,
  forma_pagamento TEXT,
  parcela_id INTEGER
);
CREATE TABLE IF NOT EXISTS tarefas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  titulo TEXT NOT NULL,
  feita INTEGER NOT NULL DEFAULT 0,
  criado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS obra_fotos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  tarefa_id INTEGER,
  momento TEXT NOT NULL,
  legenda TEXT,
  mime_type TEXT NOT NULL,
  data_base64 TEXT NOT NULL,
  criado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS materiais (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  tarefa_id INTEGER,
  nome TEXT NOT NULL,
  quantidade_centesimos INTEGER NOT NULL,
  unidade TEXT,
  comprado INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS medicoes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  tarefa_id INTEGER,
  descricao TEXT NOT NULL,
  valor_centavos INTEGER NOT NULL,
  vencimento TEXT,
  recebida INTEGER NOT NULL DEFAULT 0,
  data_recebimento TEXT
);
CREATE TABLE IF NOT EXISTS extras (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  descricao TEXT NOT NULL,
  valor_centavos INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'aguardando'
);
CREATE TABLE IF NOT EXISTS equipe (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  diaria_centavos INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS diarias (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  pessoa_id INTEGER NOT NULL REFERENCES equipe(id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  tipo TEXT NOT NULL DEFAULT 'inteira',
  paga INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS terceirizados (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  telefone TEXT,
  servico TEXT NOT NULL,
  valor_combinado_centavos INTEGER NOT NULL,
  criado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pagamentos_terceirizado (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  terceirizado_id INTEGER NOT NULL REFERENCES terceirizados(id) ON DELETE CASCADE,
  valor_centavos INTEGER NOT NULL,
  data TEXT NOT NULL,
  forma_pagamento TEXT,
  observacao TEXT,
  despesa_id INTEGER,
  criado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS comissoes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  telefone TEXT,
  percentual_centesimos INTEGER NOT NULL,
  criado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pagamentos_comissao (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  comissao_id INTEGER NOT NULL REFERENCES comissoes(id) ON DELETE CASCADE,
  valor_centavos INTEGER NOT NULL,
  data TEXT NOT NULL,
  forma_pagamento TEXT,
  observacao TEXT,
  despesa_id INTEGER,
  criado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS servicos_catalogo (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  descricao TEXT NOT NULL,
  valor_unit_centavos INTEGER NOT NULL,
  unidade TEXT
);
CREATE TABLE IF NOT EXISTS compromissos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER,
  titulo TEXT NOT NULL,
  data TEXT NOT NULL,
  hora TEXT,
  tipo TEXT,
  criado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS parcelas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  numero INTEGER NOT NULL,
  descricao TEXT NOT NULL,
  valor_centavos INTEGER NOT NULL,
  vencimento TEXT NOT NULL,
  forma_pagamento TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pendente',
  recebimento_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_obras_empresa ON obras(empresa_id);
CREATE INDEX IF NOT EXISTS idx_despesas_obra ON despesas(obra_id);
CREATE INDEX IF NOT EXISTS idx_recebimentos_obra ON recebimentos(obra_id);
CREATE INDEX IF NOT EXISTS idx_parcelas_obra ON parcelas(obra_id);
CREATE INDEX IF NOT EXISTS idx_parcelas_vencimento ON parcelas(vencimento);
CREATE INDEX IF NOT EXISTS idx_terceirizados_obra ON terceirizados(obra_id);
CREATE INDEX IF NOT EXISTS idx_pagamentos_terc ON pagamentos_terceirizado(terceirizado_id);
CREATE INDEX IF NOT EXISTS idx_comissoes_obra ON comissoes(obra_id);
CREATE INDEX IF NOT EXISTS idx_pagamentos_comissao ON pagamentos_comissao(comissao_id);
CREATE INDEX IF NOT EXISTS idx_sessoes_token ON sessoes(token);
CREATE INDEX IF NOT EXISTS idx_obras_portal_token ON obras(portal_token);
CREATE INDEX IF NOT EXISTS idx_empresas_cartao_token ON empresas(cartao_token);
`;

const SCHEMA_POSTGRES = `
CREATE TABLE IF NOT EXISTS empresas (
  id SERIAL PRIMARY KEY,
  nome TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  senha_hash TEXT NOT NULL,
  senha_salt TEXT NOT NULL,
  telefone TEXT,
  endereco TEXT,
  cep TEXT,
  numero TEXT,
  documento TEXT,
  chave_pix TEXT,
  formas_pagamento TEXT NOT NULL DEFAULT '["pix"]',
  boleto_opcoes TEXT NOT NULL DEFAULT '["entrada_15_30_45"]',
  cartao_max_parcelas INTEGER NOT NULL DEFAULT 12,
  pagamento_detalhes TEXT,
  logo_base64 TEXT,
  logo_mime TEXT,
  cartao_token TEXT,
  criado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessoes (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  criado_em TEXT NOT NULL,
  expira_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS obras (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  cliente TEXT NOT NULL,
  telefone TEXT,
  endereco TEXT,
  orcamento_centavos INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'andamento',
  data_inicio TEXT,
  previsao_fim TEXT,
  notas TEXT,
  observacao TEXT,
  formas_pagamento TEXT,
  boleto_opcao TEXT,
  cartao_parcelas INTEGER,
  portal_token TEXT,
  criado_em TEXT NOT NULL,
  atualizado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orcamento_itens (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  descricao TEXT NOT NULL,
  quantidade_centesimos INTEGER NOT NULL,
  unidade TEXT,
  valor_unit_centavos INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS despesas (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  descricao TEXT NOT NULL,
  categoria TEXT NOT NULL,
  valor_centavos INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS recebimentos (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  valor_centavos INTEGER NOT NULL,
  data TEXT NOT NULL,
  descricao TEXT,
  forma_pagamento TEXT,
  parcela_id INTEGER
);
CREATE TABLE IF NOT EXISTS tarefas (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  titulo TEXT NOT NULL,
  feita INTEGER NOT NULL DEFAULT 0,
  criado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS obra_fotos (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  tarefa_id INTEGER,
  momento TEXT NOT NULL,
  legenda TEXT,
  mime_type TEXT NOT NULL,
  data_base64 TEXT NOT NULL,
  criado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS materiais (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  tarefa_id INTEGER,
  nome TEXT NOT NULL,
  quantidade_centesimos INTEGER NOT NULL,
  unidade TEXT,
  comprado INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS medicoes (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  tarefa_id INTEGER,
  descricao TEXT NOT NULL,
  valor_centavos INTEGER NOT NULL,
  vencimento TEXT,
  recebida INTEGER NOT NULL DEFAULT 0,
  data_recebimento TEXT
);
CREATE TABLE IF NOT EXISTS extras (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  descricao TEXT NOT NULL,
  valor_centavos INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'aguardando'
);
CREATE TABLE IF NOT EXISTS equipe (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  diaria_centavos INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS diarias (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  pessoa_id INTEGER NOT NULL REFERENCES equipe(id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  tipo TEXT NOT NULL DEFAULT 'inteira',
  paga INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS terceirizados (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  telefone TEXT,
  servico TEXT NOT NULL,
  valor_combinado_centavos INTEGER NOT NULL,
  criado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pagamentos_terceirizado (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  terceirizado_id INTEGER NOT NULL REFERENCES terceirizados(id) ON DELETE CASCADE,
  valor_centavos INTEGER NOT NULL,
  data TEXT NOT NULL,
  forma_pagamento TEXT,
  observacao TEXT,
  despesa_id INTEGER,
  criado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS comissoes (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  telefone TEXT,
  percentual_centesimos INTEGER NOT NULL,
  criado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pagamentos_comissao (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  comissao_id INTEGER NOT NULL REFERENCES comissoes(id) ON DELETE CASCADE,
  valor_centavos INTEGER NOT NULL,
  data TEXT NOT NULL,
  forma_pagamento TEXT,
  observacao TEXT,
  despesa_id INTEGER,
  criado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS servicos_catalogo (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  descricao TEXT NOT NULL,
  valor_unit_centavos INTEGER NOT NULL,
  unidade TEXT
);
CREATE TABLE IF NOT EXISTS compromissos (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER,
  titulo TEXT NOT NULL,
  data TEXT NOT NULL,
  hora TEXT,
  tipo TEXT,
  criado_em TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS parcelas (
  id SERIAL PRIMARY KEY,
  empresa_id INTEGER NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
  obra_id INTEGER NOT NULL REFERENCES obras(id) ON DELETE CASCADE,
  numero INTEGER NOT NULL,
  descricao TEXT NOT NULL,
  valor_centavos INTEGER NOT NULL,
  vencimento TEXT NOT NULL,
  forma_pagamento TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pendente',
  recebimento_id INTEGER
);
CREATE INDEX IF NOT EXISTS idx_obras_empresa ON obras(empresa_id);
CREATE INDEX IF NOT EXISTS idx_despesas_obra ON despesas(obra_id);
CREATE INDEX IF NOT EXISTS idx_recebimentos_obra ON recebimentos(obra_id);
CREATE INDEX IF NOT EXISTS idx_parcelas_obra ON parcelas(obra_id);
CREATE INDEX IF NOT EXISTS idx_parcelas_vencimento ON parcelas(vencimento);
CREATE INDEX IF NOT EXISTS idx_terceirizados_obra ON terceirizados(obra_id);
CREATE INDEX IF NOT EXISTS idx_pagamentos_terc ON pagamentos_terceirizado(terceirizado_id);
CREATE INDEX IF NOT EXISTS idx_comissoes_obra ON comissoes(obra_id);
CREATE INDEX IF NOT EXISTS idx_pagamentos_comissao ON pagamentos_comissao(comissao_id);
CREATE INDEX IF NOT EXISTS idx_sessoes_token ON sessoes(token);
CREATE INDEX IF NOT EXISTS idx_obras_portal_token ON obras(portal_token);
CREATE INDEX IF NOT EXISTS idx_empresas_cartao_token ON empresas(cartao_token);
`;

async function createSchema() {
  const schema = usePostgres ? SCHEMA_POSTGRES : SCHEMA_SQLITE;
  if (usePostgres) {
    await pgPool.query(schema);
  } else {
    sqliteDb.exec(schema);
  }
}

async function close() {
  if (pgPool) await pgPool.end();
  if (sqliteDb) sqliteDb.close();
}

module.exports = { init, isPostgres, exec, all, get, run, insertReturningId, parseJson, close };
