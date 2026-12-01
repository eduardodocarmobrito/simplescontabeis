// Open Finance / Conciliação bancária — camada de provedor + geração de OFX + regras de conciliação.
//
// Desenho: o escritório NÃO é participante do Open Finance no BC. Consome um AGREGADOR já autorizado
// (Pluggy, Belvo, Klavi…) que, sob consentimento do cliente, entrega saldos e extratos por API. Aqui
// isolamos isso atrás de uma interface `OpenFinanceProvider`, com duas implementações:
//   - MockProvider (sandbox): gera extratos realistas de PJ, determinísticos por empresa+competência,
//     pra testar TODO o fluxo (conectar → puxar → conciliar → exportar) SEM credencial nem custo.
//   - PluggyProvider: adaptador real; ativa sozinho quando PLUGGY_CLIENT_ID/PLUGGY_CLIENT_SECRET
//     estiverem no ambiente. Enquanto não houver chave, cai no Mock — nada no resto do código muda.
//
// A conciliação casa cada transação do extrato com o que já temos no sistema (NF-e, honorários,
// lançamentos) — essa é a vantagem sobre o Open Finance "de fora": o dado de casamento já está aqui.

import type { OfxTransacao } from "./ofx";
export type { OfxTransacao };

export interface OFContaBancaria {
  idExterno: string; // id da conta no agregador (ou sintético no mock)
  banco: string; // nome do banco
  bankId: string; // código Febraban (ISPB/ção curta) — vai no OFX como BANKID
  numero: string; // agência/conta mascarada
  tipo: "CHECKING" | "SAVINGS";
}
export interface OFConsentimento {
  consentId: string;
  status: "ativo" | "revogado" | "expirado";
  validadeAte: string; // ISO date
  contas: OFContaBancaria[];
}
export interface OpenFinanceProvider {
  nome: string;
  modo: "sandbox" | "producao";
  // Cria (ou simula) um consentimento do cliente e devolve as contas autorizadas. opts.bancoId =
  // código Febraban do banco escolhido (BANCOS_OPEN_FINANCE); sem ele, demo com banco qualquer.
  criarConsentimento(empresa: { id: number; nome: string; cnpj: string | null }, opts?: { bancoId?: string }): Promise<OFConsentimento>;
  // Puxa as transações de uma conta num intervalo [dataDe, dataAte] (YYYY-MM-DD).
  listarTransacoes(args: { empresaId: number; conta: OFContaBancaria; dataDe: string; dataAte: string }): Promise<OfxTransacao[]>;
}

// ---------------------------------------------------------------------------------------------------
// Sandbox: gerador determinístico de extrato de PJ.
// ---------------------------------------------------------------------------------------------------
// Bancos oferecidos ao conectar (código Febraban = BANKID no OFX). No sandbox o usuário escolhe qual
// simular; em produção (Pluggy) o mesmo código mapeia o conector/instituição no Open Finance.
export const BANCOS_OPEN_FINANCE: { banco: string; bankId: string }[] = [
  { banco: "Banco do Brasil", bankId: "001" },
  { banco: "Caixa Econômica Federal", bankId: "104" },
  { banco: "Bradesco", bankId: "237" },
  { banco: "Itaú Unibanco", bankId: "341" },
  { banco: "Santander", bankId: "033" },
  { banco: "Sicoob", bankId: "756" },
  { banco: "Sicredi", bankId: "748" },
  { banco: "Cresol", bankId: "133" },
  { banco: "Banco Inter", bankId: "077" },
  { banco: "Banrisul", bankId: "041" },
  { banco: "Nubank", bankId: "260" },
  { banco: "BTG Pactual", bankId: "208" },
];
const BANCOS_MOCK = BANCOS_OPEN_FINANCE;
// PRNG determinístico (mulberry32) a partir de uma semente numérica — mesmo extrato toda vez.
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function semente(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function diasNoMes(ano: number, mes: number): number { return new Date(ano, mes, 0).getDate(); }

const CONTRAPARTES_RECEITA = ["COMERCIAL BOA IDEIA LTDA", "AGRO FORTE DISTRIBUIDORA", "SUPERMERCADO UNIAO", "TRANSPORTES RAPIDO SA", "POSTO CENTRAL COMBUSTIVEIS", "CLIENTE PESSOA FISICA"];
const CONTRAPARTES_DESPESA = ["ENERGISA PARA", "CLARO S.A.", "SANEAMENTO MUNICIPAL", "FORNECEDOR INSUMOS LTDA", "ALUGUEL IMOVEL COMERCIAL", "FOLHA DE PAGAMENTO"];

// Gera um extrato realista de PJ pra (empresa, mês). Mistura PIX/TED de entrada, pagamentos (DARF,
// FGTS, boletos, folha), tarifas e uma transferência entre contas. Valores e datas pseudo-aleatórios
// mas estáveis por semente (empresaId + conta + competência).
export function gerarExtratoSandbox(args: { empresaId: number; conta: OFContaBancaria; dataDe: string; dataAte: string }): OfxTransacao[] {
  const { empresaId, conta, dataDe, dataAte } = args;
  const ano = Number(dataDe.slice(0, 4)), mes = Number(dataDe.slice(5, 7));
  const rnd = prng(semente(`${empresaId}|${conta.idExterno}|${dataDe}`));
  const dim = diasNoMes(ano, mes);
  const pick = <T,>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)];
  const valor = (min: number, max: number) => Math.round((min + rnd() * (max - min)) * 100) / 100;
  const dia = () => String(Math.min(dim, 1 + Math.floor(rnd() * dim))).padStart(2, "0");
  const dataAleatoria = () => `${ano}-${String(mes).padStart(2, "0")}-${dia()}`;
  const tx: OfxTransacao[] = [];
  let seq = 0;
  const add = (v: number, descricao: string, tipoOfx: string, data?: string) => {
    const d = data || dataAleatoria();
    tx.push({ fitid: `MOCK${empresaId}${conta.idExterno}${dataDe.replace(/-/g, "")}${String(++seq).padStart(3, "0")}`, data: d, valor: v, descricao, tipoOfx });
  };
  const nReceitas = 4 + Math.floor(rnd() * 6);
  for (let i = 0; i < nReceitas; i++) add(valor(250, 9800), `PIX RECEBIDO - ${pick(CONTRAPARTES_RECEITA)}`, "PIX");
  const nDespesas = 3 + Math.floor(rnd() * 5);
  for (let i = 0; i < nDespesas; i++) add(-valor(120, 4200), `PAGAMENTO - ${pick(CONTRAPARTES_DESPESA)}`, "XFER");
  // Tributos e encargos típicos do mês.
  add(-valor(300, 2500), "PAGAMENTO DARF", "DEBIT");
  add(-valor(200, 1800), "FGTS DIGITAL - GUIA", "DEBIT");
  if (rnd() > 0.4) add(-valor(90, 900), "DAS SIMPLES NACIONAL", "DEBIT");
  // Tarifas bancárias.
  add(-valor(8, 65), "TARIFA PACOTE DE SERVICOS", "FEE");
  if (rnd() > 0.5) add(-valor(2, 15), "TARIFA PIX", "FEE");
  // Transferência entre contas da mesma empresa (pra testar a detecção).
  const t = valor(1000, 5000);
  add(-t, "TRANSFERENCIA ENTRE CONTAS PROPRIAS", "XFER");
  tx.sort((a, b) => a.data.localeCompare(b.data));
  // Respeita o intervalo pedido.
  return tx.filter((x) => x.data >= dataDe && x.data <= dataAte);
}

export class MockProvider implements OpenFinanceProvider {
  nome = "Sandbox (dados de teste)";
  modo = "sandbox" as const;
  async criarConsentimento(empresa: { id: number; nome: string; cnpj: string | null }, opts?: { bancoId?: string }): Promise<OFConsentimento> {
    const escolhido = opts?.bancoId ? BANCOS_OPEN_FINANCE.find((b) => b.bankId === opts.bancoId) : null;
    const validade = new Date(); validade.setMonth(validade.getMonth() + 12);
    const validadeAte = validade.toISOString().slice(0, 10);
    // Banco escolhido: UMA conexão/conta nesse banco (o usuário pode conectar vários, um por vez).
    if (escolhido) {
      const rnd = prng(semente(`consent|${empresa.id}|${escolhido.bankId}`));
      const n = 10000 + Math.floor(rnd() * 89999);
      const contas: OFContaBancaria[] = [
        { idExterno: `acc${empresa.id}-${escolhido.bankId}`, banco: escolhido.banco, bankId: escolhido.bankId, numero: `0001 / ${n}-${empresa.id % 10}`, tipo: "CHECKING" },
      ];
      return { consentId: `mock-consent-${empresa.id}-${escolhido.bankId}-${Date.now()}`, status: "ativo", validadeAte, contas };
    }
    // Sem banco escolhido (demo): 1–2 contas num banco qualquer.
    const rnd = prng(semente(`consent|${empresa.id}`));
    const b1 = BANCOS_MOCK[Math.floor(rnd() * BANCOS_MOCK.length)];
    const contas: OFContaBancaria[] = [
      { idExterno: `acc${empresa.id}a`, banco: b1.banco, bankId: b1.bankId, numero: `0001 / ${10000 + (empresa.id % 90000)}-${empresa.id % 10}`, tipo: "CHECKING" },
    ];
    if (rnd() > 0.5) {
      const b2 = BANCOS_MOCK[(Math.floor(rnd() * BANCOS_MOCK.length) + 1) % BANCOS_MOCK.length];
      contas.push({ idExterno: `acc${empresa.id}b`, banco: b2.banco, bankId: b2.bankId, numero: `0001 / ${20000 + (empresa.id % 90000)}-${(empresa.id + 1) % 10}`, tipo: "CHECKING" });
    }
    return { consentId: `mock-consent-${empresa.id}-${Date.now()}`, status: "ativo", validadeAte, contas };
  }
  async listarTransacoes(args: { empresaId: number; conta: OFContaBancaria; dataDe: string; dataAte: string }): Promise<OfxTransacao[]> {
    return gerarExtratoSandbox(args);
  }
}

// ---------------------------------------------------------------------------------------------------
// Adaptador Pluggy (produção). Ativa quando houver credenciais no ambiente. Mantido como esqueleto
// funcional: a estrutura das chamadas está aqui; ao colocar as chaves e validar os endpoints exatos
// na doc da Pluggy, vira dado real sem mexer no resto do sistema.
// ---------------------------------------------------------------------------------------------------
export function pluggyConfigurado(): boolean {
  return !!(process.env.PLUGGY_CLIENT_ID && process.env.PLUGGY_CLIENT_SECRET);
}
// ---- Cliente da API da Pluggy (https://api.pluggy.ai) ----
// Fluxo real: (1) o servidor troca clientId/clientSecret por uma apiKey (vale 2 h — guardada em memória);
// (2) gera um Connect Token por empresa; (3) a tela abre o widget Pluggy Connect com esse token e o usuário
// autoriza no banco; (4) o widget devolve o ITEM (a conexão) e o servidor lê as contas e os lançamentos.
const PLUGGY_API = "https://api.pluggy.ai";
let pluggyKeyCache: { key: string; ate: number } | null = null;
async function pluggyApiKey(): Promise<string> {
  if (pluggyKeyCache && Date.now() < pluggyKeyCache.ate) return pluggyKeyCache.key;
  const r = await fetch(`${PLUGGY_API}/auth`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clientId: process.env.PLUGGY_CLIENT_ID, clientSecret: process.env.PLUGGY_CLIENT_SECRET }), signal: AbortSignal.timeout(20_000) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.apiKey) throw new Error(`Pluggy recusou a chave (HTTP ${r.status}): ${j.message || "confira PLUGGY_CLIENT_ID/PLUGGY_CLIENT_SECRET"}`);
  pluggyKeyCache = { key: j.apiKey, ate: Date.now() + 100 * 60_000 };
  return j.apiKey;
}
async function pluggy(metodo: string, caminho: string, corpo?: any): Promise<any> {
  const r = await fetch(`${PLUGGY_API}${caminho}`, { method: metodo, headers: { "X-API-KEY": await pluggyApiKey(), "Content-Type": "application/json" }, body: corpo ? JSON.stringify(corpo) : undefined, signal: AbortSignal.timeout(30_000) });
  if (r.status === 401 || r.status === 403) pluggyKeyCache = null;
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Pluggy ${metodo} ${caminho.split("?")[0]} respondeu HTTP ${r.status}: ${j.message || j.codeDescription || "erro"}`);
  return j;
}
// Enquanto a aplicação na Pluggy for de desenvolvimento/trial, só existem os bancos de TESTE dela.
export function pluggyIncluiSandbox(): boolean { return process.env.PLUGGY_SANDBOX === "1"; }
export async function pluggyConnectToken(clientUserId: string, itemId?: string): Promise<string> {
  const j = await pluggy("POST", "/connect_token", { clientUserId, ...(itemId ? { itemId } : {}) });
  if (!j.accessToken) throw new Error("A Pluggy não devolveu o token de conexão.");
  return j.accessToken;
}
export interface PluggyItemInfo { itemId: string; status: string; banco: string; bankId: string; validadeAte: string | null; contas: OFContaBancaria[] }
// Lê a conexão (item) recém-autorizada e as contas bancárias dela (cartão de crédito fica de fora).
export async function pluggyLerItem(itemId: string): Promise<PluggyItemInfo> {
  const item = await pluggy("GET", `/items/${encodeURIComponent(itemId)}`);
  const acc = await pluggy("GET", `/accounts?itemId=${encodeURIComponent(itemId)}`);
  const banco = String(item.connector?.name || "Banco");
  const contas: OFContaBancaria[] = (acc.results || []).filter((a: any) => a.type === "BANK").map((a: any) => {
    // bankData.transferNumber costuma vir "COMPE/AGÊNCIA/CONTA" (ex.: "133/0001/96176-4").
    const tn = String(a.bankData?.transferNumber || "").split("/").map((x: string) => x.trim());
    const bankId = (tn.length >= 3 ? tn[0] : "").replace(/\D/g, "").padStart(3, "0");
    const numero = tn.length >= 3 ? `${tn[1]}/${tn.slice(2).join("/")}` : String(a.number || a.name || a.id);
    return { idExterno: String(a.id), banco, bankId: bankId === "000" ? "" : bankId, numero, tipo: a.subtype === "SAVINGS_ACCOUNT" ? "SAVINGS" as const : "CHECKING" as const };
  });
  return { itemId: String(item.id), status: String(item.status || ""), banco, bankId: contas[0]?.bankId || "", validadeAte: item.consentExpiresAt ? String(item.consentExpiresAt).slice(0, 10) : null, contas };
}
export async function pluggyApagarItem(itemId: string): Promise<void> { await pluggy("DELETE", `/items/${encodeURIComponent(itemId)}`); }
export async function pluggyConectores(filtro = ""): Promise<{ id: number; nome: string; tipo: string; openFinance: boolean }[]> {
  const j = await pluggy("GET", `/connectors?${pluggyIncluiSandbox() ? "sandbox=true&" : ""}${filtro ? "name=" + encodeURIComponent(filtro) : ""}`);
  return (j.results || []).map((c: any) => ({ id: c.id, nome: c.name, tipo: c.type, openFinance: !!c.isOpenFinance }));
}
export class PluggyProvider implements OpenFinanceProvider {
  nome = "Pluggy (Open Finance)";
  modo = "producao" as const;
  // Na Pluggy o consentimento nasce no widget (Pluggy Connect), não numa chamada do servidor — ver pluggyConnectToken/pluggyLerItem.
  async criarConsentimento(): Promise<OFConsentimento> {
    throw new Error("Com a Pluggy, a conta é conectada pela janela de autorização do banco (botão \"Conectar conta\").");
  }
  async listarTransacoes(args: { empresaId: number; conta: OFContaBancaria; dataDe: string; dataAte: string }): Promise<OfxTransacao[]> {
    const out: OfxTransacao[] = [];
    // GET /v2/transactions (paginação por cursor): a resposta traz "next" = query string pronta da próxima página.
    let query = `?accountId=${encodeURIComponent(args.conta.idExterno)}&dateFrom=${args.dataDe}&dateTo=${args.dataAte}`;
    for (let pagina = 1; pagina <= 60 && query; pagina++) {
      const j = await pluggy("GET", `/v2/transactions${query}`);
      for (const t of j.results || []) {
        // A data vem em UTC com hora; o extrato é no horário de Brasília (senão o lançamento das 23h cai no dia seguinte).
        const bruta = String(t.date || "");
        const data = /T/.test(bruta) ? new Date(new Date(bruta).getTime() - 3 * 3600_000).toISOString().slice(0, 10) : bruta.slice(0, 10);
        if (!data || data < args.dataDe || data > args.dataAte) continue;
        const v = Number(t.amount) || 0;
        const debito = v !== 0 ? v < 0 : String(t.type || "").toUpperCase() === "DEBIT";
        out.push({ fitid: String(t.id), data, valor: debito ? -Math.abs(v) : Math.abs(v), descricao: String(t.description || t.descriptionRaw || "").trim(), tipoOfx: debito ? "DEBIT" : "CREDIT" });
      }
      const next = j.next ? String(j.next) : "";
      query = next ? (next.startsWith("?") ? next : "?" + next.replace(/^.*\?/, "")) : "";
    }
    return out;
  }
}

// Provedor ativo: Pluggy quando configurado, senão Sandbox. Deixa o resto do código agnóstico.
export function getProvider(): OpenFinanceProvider {
  return pluggyConfigurado() ? new PluggyProvider() : new MockProvider();
}

// ---------------------------------------------------------------------------------------------------
// Geração de OFX (pra importar no Domínio). Formato OFX 1.0.2 (SGML) — o mais aceito por bancos e
// sistemas contábeis brasileiros, inclusive o módulo de Conciliação Bancária do Domínio.
// ---------------------------------------------------------------------------------------------------
function ofxData(yyyymmdd: string): string { return yyyymmdd.replace(/-/g, "") + "120000[-03:BRT]"; }
function ofxMoney(v: number): string { return v.toFixed(2); }
function ofxEsc(s: string): string { return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

export function gerarOfx(args: { bankId: string; acctId: string; dataInicio: string; dataFim: string; transacoes: OfxTransacao[] }): string {
  const { bankId, acctId, dataInicio, dataFim, transacoes } = args;
  const agora = new Date().toISOString().slice(0, 10);
  const trns = transacoes
    .slice()
    .sort((a, b) => a.data.localeCompare(b.data))
    .map((t) => {
      const tipo = t.valor >= 0 ? "CREDIT" : "DEBIT";
      return `<STMTTRN><TRNTYPE>${tipo}<DTPOSTED>${ofxData(t.data)}<TRNAMT>${ofxMoney(t.valor)}<FITID>${ofxEsc(t.fitid)}<MEMO>${ofxEsc(t.descricao)}</STMTTRN>`;
    })
    .join("\n");
  const saldo = transacoes.reduce((a, t) => a + t.valor, 0);
  // Cabeçalho SGML do OFX 1.0.2 + um único extrato bancário (BANKMSGSRSV1).
  return [
    "OFXHEADER:100",
    "DATA:OFXSGML",
    "VERSION:102",
    "SECURITY:NONE",
    "ENCODING:USASCII",
    "CHARSET:1252",
    "COMPRESSION:NONE",
    "OLDFILEUID:NONE",
    "NEWFILEUID:NONE",
    "",
    "<OFX>",
    "<SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS>",
    `<DTSERVER>${ofxData(agora)}<LANGUAGE>POR</SONRS></SIGNONMSGSRSV1>`,
    "<BANKMSGSRSV1><STMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS>",
    "<STMTRS><CURDEF>BRL>",
    `<BANKACCTFROM><BANKID>${ofxEsc(bankId)}<ACCTID>${ofxEsc(acctId)}<ACCTTYPE>CHECKING</BANKACCTFROM>`,
    `<BANKTRANLIST><DTSTART>${ofxData(dataInicio)}<DTEND>${ofxData(dataFim)}`,
    trns,
    "</BANKTRANLIST>",
    `<LEDGERBAL><BALAMT>${ofxMoney(saldo)}<DTASOF>${ofxData(dataFim)}</LEDGERBAL>`,
    "</STMTRS></STMTTRNRS></BANKMSGSRSV1>",
    "</OFX>",
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------------
// Arquivo de LANÇAMENTOS CONTÁBEIS pra importar na Domínio ("Leiaute Domínio Sistemas com Separador").
// Registro 0000 = identificação da empresa + período; registro 6000 = lançamentos em lote (partida
// dobrada: data | conta débito | conta crédito | valor | cód. histórico | complemento). Campos
// separados por "|", data dd/mm/aaaa, valor com vírgula decimal, CRLF por linha.
// OBS: a ordem dos campos do 6000 segue o leiaute com separador da Domínio; validar com 1 importação
// de teste no Domínio do escritório (se recusar, ajusto pela amostra exportada de lá).
// ---------------------------------------------------------------------------------------------------
export interface LancamentoContabil {
  data: string; // ISO AAAA-MM-DD
  contaDebito: string;
  contaCredito: string;
  valor: number; // sempre positivo no arquivo
  historico: string; // complemento do histórico (texto)
  codHistorico?: string; // código de histórico padrão da Domínio (opcional)
}
export function gerarLancamentosDominio(empresa: { codigo?: string; cnpj?: string }, periodo: { inicio: string; fim: string }, lancs: LancamentoContabil[]): string {
  const dt = (iso: string) => { const [a, m, d] = iso.slice(0, 10).split("-"); return `${d}/${m}/${a}`; };
  const money = (v: number) => Math.abs(v).toFixed(2).replace(".", ",");
  const campo = (s: string) => String(s == null ? "" : s).replace(/[|\r\n]+/g, " ").trim();
  const linhas: string[] = [];
  linhas.push(["0000", campo(empresa.codigo || empresa.cnpj || ""), dt(periodo.inicio), dt(periodo.fim)].join("|"));
  for (const l of lancs) {
    linhas.push(["6000", dt(l.data), campo(l.contaDebito), campo(l.contaCredito), money(l.valor), campo(l.codHistorico || ""), campo(l.historico)].join("|"));
  }
  return linhas.join("\r\n") + "\r\n";
}

// ---------------------------------------------------------------------------------------------------
// LAYOUT APRENDIDO a partir do modelo de importação do Domínio do escritório. Em vez de adivinhar o
// leiaute (que não é público), o usuário importa a planilha-modelo; detectamos delimitador, cabeçalho
// e o papel de cada coluna (data/débito/crédito/valor/histórico/código/fixo/ignorar). O export gera
// EXATAMENTE nesse formato — some o risco de erro na importação. O usuário confere/ajusta o mapeamento.
// ---------------------------------------------------------------------------------------------------
export type PapelColuna = "data" | "debito" | "credito" | "valor" | "historico" | "codHistorico" | "fixo" | "ignorar";
export interface ColunaLayout { papel: PapelColuna; fixo?: string }
export interface LayoutDominio { delimitador: string; temCabecalho: boolean; cabecalho: string[]; colunas: ColunaLayout[] }

const _ehData = (s: string) => /^\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}$/.test(s) || /^\d{4}[\/.\-]\d{1,2}[\/.\-]\d{1,2}$/.test(s);
const _ehNum = (s: string) => /^-?\d{1,3}(\.\d{3})*,\d{2}$/.test(s) || /^-?\d+([.,]\d{1,2})?$/.test(s);
const _ehConta = (s: string) => /^[\d]+([.\-/][\d]+)+$/.test(s) || /^\d{3,}$/.test(s);

// Detecta o layout de um texto colado/arquivo do modelo. Não grava — devolve pro usuário conferir.
export function detectarLayoutDominio(texto: string): { layout: LayoutDominio; colunas: { nome: string; amostra: string; papel: PapelColuna }[]; amostraLinhas: string[][] } | null {
  const linhas = (texto || "").split(/\r?\n/).map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim());
  if (!linhas.length) return null;
  // delimitador: o que mais aparece de forma consistente nas 1ªs linhas
  let delim = ";", melhor = -1;
  for (const d of [";", "\t", "|", ","]) {
    const counts = linhas.slice(0, 6).map((l) => l.split(d).length - 1);
    const min = Math.min(...counts), avg = counts.reduce((a, b) => a + b, 0) / counts.length;
    if (min >= 1 && avg > melhor) { melhor = avg; delim = d; }
  }
  if (melhor < 1) delim = /\s{2,}/.test(linhas[0]) ? "\\s{2,}" : ";";
  const split = (l: string) => (delim === "\\s{2,}" ? l.split(/\s{2,}/) : l.split(delim)).map((c) => c.trim());
  const rows = linhas.map(split);
  const ncol = Math.max(...rows.map((r) => r.length));
  const l0 = rows[0];
  const temCabecalho = l0.every((c) => !_ehData(c) && !_ehNum(c)) && l0.some((c) => /[a-zA-Z]/.test(c));
  const cabecalho = temCabecalho ? l0 : [];
  const dados = temCabecalho ? rows.slice(1) : rows;
  const amostra = dados[0] || [];
  const KEY: [RegExp, PapelColuna][] = [
    [/d[ée]bito|\bdeb\b/i, "debito"], [/cr[ée]dito|\bcred\b/i, "credito"],
    [/valor|montante|vlr/i, "valor"], [/c[óo]d.*hist|hist.*c[óo]d/i, "codHistorico"],
    [/hist[óo]rico|complement|descri|observa/i, "historico"], [/data|\bdt\b|lan[çc]/i, "data"],
  ];
  const usados = new Set<PapelColuna>();
  const colunas: ColunaLayout[] = [];
  const info: { nome: string; amostra: string; papel: PapelColuna }[] = [];
  for (let i = 0; i < ncol; i++) {
    const nome = (temCabecalho && cabecalho[i]) ? cabecalho[i] : "Coluna " + (i + 1);
    const amo = amostra[i] || "";
    const col = dados.map((r) => r[i] || "");
    let papel: PapelColuna = "ignorar", fixo: string | undefined;
    if (temCabecalho) { for (const [re, p] of KEY) { if (re.test(nome) && !usados.has(p)) { papel = p; break; } } }
    // coluna de valor constante (ex.: "6000", "C"/"D") = texto fixo — detecta antes do conteúdo
    if (papel === "ignorar") { const uniq = [...new Set(col.filter(Boolean))]; if (uniq.length === 1 && dados.length > 1) { papel = "fixo"; fixo = uniq[0]; } }
    if (papel === "ignorar") { // por conteúdo
      const nd = col.filter(_ehData).length, nn = col.filter(_ehNum).length, nc = col.filter(_ehConta).length, meta = Math.max(1, col.length / 2);
      if (nd >= meta && !usados.has("data")) papel = "data";
      else if (nc >= meta && !usados.has("debito")) papel = "debito";
      else if (nc >= meta && !usados.has("credito")) papel = "credito";
      else if (nn >= meta && !usados.has("valor")) papel = "valor";
    }
    if (papel !== "ignorar" && papel !== "fixo") usados.add(papel);
    colunas.push(papel === "fixo" ? { papel, fixo } : { papel });
    info.push({ nome, amostra: amo, papel });
  }
  return { layout: { delimitador: delim, temCabecalho, cabecalho, colunas }, colunas: info, amostraLinhas: dados.slice(0, 3) };
}

// Gera o arquivo usando o layout aprendido (uma linha por lançamento, + cabeçalho se houver).
export function gerarLancamentosLayout(layout: LayoutDominio, lancs: LancamentoContabil[]): string {
  const dt = (iso: string) => { const [a, m, d] = iso.slice(0, 10).split("-"); return `${d}/${m}/${a}`; };
  const money = (v: number) => Math.abs(v).toFixed(2).replace(".", ",");
  const sep = layout.delimitador === "\\s{2,}" ? "  " : (layout.delimitador || ";");
  const campo = (s: string) => String(s == null ? "" : s).split(sep).join(" ").replace(/[\r\n]+/g, " ").trim();
  const linhas: string[] = [];
  if (layout.temCabecalho && layout.cabecalho.length) linhas.push(layout.cabecalho.join(sep));
  for (const l of lancs) {
    const cols = layout.colunas.map((c) => {
      switch (c.papel) {
        case "data": return dt(l.data);
        case "debito": return campo(l.contaDebito);
        case "credito": return campo(l.contaCredito);
        case "valor": return money(l.valor);
        case "historico": return campo(l.historico);
        case "codHistorico": return campo(l.codHistorico || "");
        case "fixo": return campo(c.fixo || "");
        default: return "";
      }
    });
    linhas.push(cols.join(sep));
  }
  return linhas.join("\r\n") + "\r\n";
}

// ---------------------------------------------------------------------------------------------------
// Classificação e regras de conciliação (puras — o server faz o acesso ao banco).
// ---------------------------------------------------------------------------------------------------
export type TipoMovimento = "pix" | "ted" | "transferencia_propria" | "tarifa" | "tributo" | "boleto" | "outro";
export function classificarMovimento(descricao: string, tipoOfx: string): TipoMovimento {
  const d = (descricao || "").toUpperCase();
  const t = (tipoOfx || "").toUpperCase();
  if (/ENTRE CONTAS PROPRIAS|TRANSFERENCIA PROPRIA|MESMA TITULARIDADE/.test(d)) return "transferencia_propria";
  if (/TARIFA|CESTA|PACOTE DE SERVICOS|IOF/.test(d)) return "tarifa";
  if (/DARF|DAS |DAS\b|FGTS|GPS|GUIA|INSS|ICMS|ISS /.test(d)) return "tributo";
  if (t === "PIX" || /PIX/.test(d)) return "pix";
  if (/BOLETO|TITULO|COBRANCA/.test(d)) return "boleto";
  if (t === "XFER" || /TED|DOC|TRANSFER/.test(d)) return "ted";
  return "outro";
}

export interface RegraConciliacao {
  padrao: string; // texto/regex procurado no descritivo (case-insensitive)
  contaContabil: string; // conta ou código a lançar
  historico: string; // histórico padrão
}
// Aplica as regras do cliente (primeira que casar vence). Retorna a sugestão de conta/histórico.
export function aplicarRegras(descricao: string, regras: RegraConciliacao[]): RegraConciliacao | null {
  const d = (descricao || "").toLowerCase();
  for (const r of regras) {
    const p = (r.padrao || "").trim().toLowerCase();
    if (!p) continue;
    try { if (new RegExp(p, "i").test(descricao)) return r; } catch { if (d.includes(p)) return r; }
  }
  return null;
}

// Histórico padrão do escritório: despesa = "Pgto Forn " + extrato; recebimento = "Rcbto " + extrato.
export function comporHistorico(valor: number, descricao: string): string {
  const prefixo = valor < 0 ? "Pgto Forn" : "Rcbto";
  return `${prefixo} ${(descricao || "").trim()}`.trim();
}
// Palavra-chave sugerida pra aprender a classificação (token mais "forte" do descritivo, sem ruído).
const PALAVRA_RUIDO = new Set(["PAGAMENTO","PGTO","PAGTO","PIX","RECEBIDO","RCBTO","RECEBIMENTO","TED","DOC","TRANSFERENCIA","TRANSF","TRANSFER","GUIA","PAGO","CREDITO","DEBITO","PARA","POR","REF","REFERENTE","LTDA","EIRELI","EPP","CIA","COM","CONTA","VALOR"]);
export function sugerirPalavraChave(descricao: string): string {
  const norm = (descricao || "").toUpperCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const toks = norm.split(/[^A-Z0-9]+/).filter((t) => t && t.length >= 3 && !PALAVRA_RUIDO.has(t) && !/^\d+$/.test(t));
  return toks[0] || (norm.split(/\s+/).filter(Boolean)[0] || ""); // 1º token significativo (ex.: TARIFA, DAS, ENERGISA)
}
// Parser tolerante do plano de contas exportado/colado da Domínio: cada linha = "codigo<sep>descricao"
// (sep = ; | tab | 2+ espaços). O código é o 1º campo que começa com dígito/ponto; o resto é a conta.
export function parsePlanoContas(texto: string): { codigo: string; descricao: string }[] {
  const out: { codigo: string; descricao: string }[] = [];
  const vistos = new Set<string>();
  for (const linhaRaw of (texto || "").split(/\r?\n/)) {
    const linha = linhaRaw.trim();
    if (!linha) continue;
    let codigo = "", descricao = "";
    const m = linha.match(/^(.*?)[;\t]+(.*)$/) || linha.match(/^(\S+)\s{2,}(.*)$/) || linha.match(/^([\d.\-/]+)\s+(.*)$/);
    if (m) { codigo = m[1].trim(); descricao = m[2].trim(); }
    else { const sp = linha.indexOf(" "); if (sp > 0 && /[\d.]/.test(linha[0])) { codigo = linha.slice(0, sp).trim(); descricao = linha.slice(sp + 1).trim(); } else { codigo = linha; descricao = ""; } }
    if (!codigo) continue;
    const chave = codigo.toUpperCase();
    if (vistos.has(chave)) continue;
    vistos.add(chave);
    out.push({ codigo, descricao });
  }
  return out;
}

// Casamento exato contra candidatos do próprio sistema (NF-e, honorários, lançamentos): mesmo valor
// (tolerância de centavos) e data próxima (janela de dias). Retorna o candidato casado ou null.
export interface CandidatoCasamento { id: string; origem: string; valor: number; data: string; descricao: string }
export function casarExato(tx: OfxTransacao, candidatos: CandidatoCasamento[], janelaDias = 2): CandidatoCasamento | null {
  const alvo = Math.abs(tx.valor);
  const tData = Date.parse(tx.data);
  let melhor: { c: CandidatoCasamento; dist: number } | null = null;
  for (const c of candidatos) {
    if (Math.abs(Math.abs(c.valor) - alvo) > 0.01) continue;
    const dist = Math.abs((Date.parse(c.data) - tData) / 86400000);
    if (dist > janelaDias) continue;
    if (!melhor || dist < melhor.dist) melhor = { c, dist };
  }
  return melhor ? melhor.c : null;
}
