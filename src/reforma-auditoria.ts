// Auditoria da Reforma Tributária (IBS/CBS) nas NF-e de ENTRADA de um cliente: lê cada XML recebido
// item a item, confere o grupo IBSCBS contra o leiaute oficial e a tabela oficial de cClassTrib, valida
// NCM x cClassTrib na API pública da Calculadora de Tributos (RFB/CGIBS), classifica o regime de IBS/CBS
// de cada fornecedor e calcula o crédito aproveitável x o crédito de referência (o que o cliente tomaria
// se o fornecedor emitisse no regime regular), apontando evidências e o preenchimento esperado.
//
// Fontes (pesquisadas e conferidas em nov/2026):
//  - (revisado em 30/12/2026: cobrança adiada p/ 01/03/2027 — STF ADIs 8.053/8.071 e Comunicado Conjunto
//    RFB/CGIBS de 24/12/2026; NT 2025.002 v1.60: rejeições em 22/03/2027 e vItem em 26/04/2027)
//  - NT 2025.002-RTC v1.53 (NF-e/NFC-e IBS/CBS/IS) — grupo UB12 (IBSCBS), regras UB12-10, UB14-10/20/25,
//    UB16-10 (base de cálculo), UB18/UB37/UB56 (alíquotas), UB28 (pAliqEfet), totais W34+.
//  - NT 2026.005 v1.00 (Simples Nacional) — emit/tpRegimeIBSCBS (C21a) e IBSCBS/gTribSN (UB115a).
//  - IT 2025.002 v1.71 — Tabelas de Classificação do IBS e da CBS (cClassTrib/CST), embarcada em
//    reforma-tabelas/cclasstrib-ibscbs.json.
//  - LC 214/2025: arts. 343, 344, 346 e 347 (alíquotas de transição), 41 §3º e 47 §9º (Simples Nacional:
//    crédito do adquirente limitado ao valor pago no regime único, salvo opção pelo regime regular).
//  - API Calculadora de Tributos: consumo.tributos.gov.br/.../dados-abertos/classificacoes-tributarias/ncm-aplicavel
import { XMLParser } from "fast-xml-parser";
import * as path from "path";
import * as fs from "fs";
import { classificarOperacao, resumirOperacaoNota, Natureza } from "./cfop-operacao";

const parser = new XMLParser({ attributeNamePrefix: "@_", textNodeName: "value", ignoreAttributes: false, parseAttributeValue: false, parseTagValue: false, trimValues: true });

interface ClassTrib {
  cClassTrib: string; cst: string; nome: string; descricao: string; artigoLC: string; tipoAliquota: string; pRedIBS: number; pRedCBS: number;
  indTribRegular: boolean; indCredPresOper: boolean; indMono: boolean; iniVig: string | null; fimVig: string | null; indNFe: boolean; indNFCe: boolean;
  anexo: string | null;
  // Vindos da lista oficial da Calculadora (atualizada a cada 15 dias): false = classificação veda o
  // crédito do adquirente; foraDaListaOficial = saiu da lista vigente na última atualização.
  creditoAdquirenteCbs?: boolean; creditoAdquirenteIbs?: boolean; foraDaListaOficial?: boolean; vinculadaNcm?: boolean;
}
// Base embarcada: IT 2025.002 v1.71 (planilha oficial) + retrato dos NCM vigentes. Em produção, o
// servidor baixa de novo da API oficial a cada 15 dias e chama aplicarTabelasOficiais() (ver server.ts).
const TABELA = JSON.parse(fs.readFileSync(path.join(__dirname, "reforma-tabelas", "cclasstrib-ibscbs.json"), "utf8")) as {
  fonte: string; cclasstrib: ClassTrib[]; cst: { cst: string; descricao: string; gIBSCBS: boolean; gIBSCBSMono: boolean; gRed: boolean; gDif: boolean }[];
};
const NCM_BASE = JSON.parse(fs.readFileSync(path.join(__dirname, "reforma-tabelas", "ncm-vigentes.json"), "utf8")) as { fonte: string; data: string; ncms: [string, string][] };
// "anexo" válido é só 1..15 (Anexos da LC 214); a planilha oficial traz lixo em alguns (ex.: 81971, 90281,
// 91721 — datas do Excel), que faziam a auditoria consultar NCM × anexo inexistente e acusar NCM_FORA_ANEXO.
const anexoValido = (a: any) => (/^(?:[1-9]|1[0-5])$/.test(String(a ?? "").trim()) ? String(a).trim() : null);
const CLASS = new Map<string, ClassTrib>(TABELA.cclasstrib.map((c) => [c.cClassTrib, { ...c, anexo: anexoValido(c.anexo) }]));
const CSTS = new Map(TABELA.cst.map((c) => [c.cst, c]));
// A API devolve a descrição com marcação HTML (ex.: "<i>pellets</i>", "cm<sup>2</sup>") — guarda só o texto.
const textoNcm = (s: any) => String(s || "").replace(/<sup>(\d+)<\/sup>/gi, "$1").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
let NCM_VIGENTES = new Map<string, string>(NCM_BASE.ncms.map(([c, d]) => [c, textoNcm(d)]));
export const VERSAO_TABELAS = { cClassTrib: TABELA.fonte, ncm: `${NCM_BASE.fonte} (${NCM_BASE.data})`, atualizadoEm: null as string | null };
export const FONTE_TABELA = TABELA.fonte;
export function infoCClassTrib(c: string) { return CLASS.get(c) || null; }
export function descricaoNcm(ncm: string) { return NCM_VIGENTES.get(ncm) || null; }
export function ncmVigenteHoje(ncm: string) { return NCM_VIGENTES.has(ncm); }

// Aplica as listas oficiais baixadas da Calculadora de Tributos (RFB/CGIBS). Só troca o que veio
// íntegro (listas vazias/curtas são ignoradas — melhor ficar com a versão anterior do que zerar).
export function aplicarTabelasOficiais(d: { data: string; classes?: any[]; situacoes?: any[]; ncms?: any[] }) {
  const mudancas: string[] = [];
  if (Array.isArray(d.ncms) && d.ncms.length > 5000) {
    const novo = new Map<string, string>(d.ncms.filter((x) => /^\d{8}$/.test(x?.ncm)).map((x) => [x.ncm, textoNcm(x.descricao)]));
    const sairam = [...NCM_VIGENTES.keys()].filter((k) => !novo.has(k)).length, entraram = [...novo.keys()].filter((k) => !NCM_VIGENTES.has(k)).length;
    if (sairam || entraram) mudancas.push(`NCM: ${entraram} novo(s), ${sairam} extinto(s)`);
    NCM_VIGENTES = novo;
    VERSAO_TABELAS.ncm = `Calculadora de Tributos RFB/CGIBS — ncm/vigentes (${d.data})`;
  }
  if (Array.isArray(d.classes) && d.classes.length > 100) {
    const cstDe = new Map<string, string>();
    for (const sit of Array.isArray(d.situacoes) ? d.situacoes : []) for (const c of sit?.classificacoesTributarias || []) cstDe.set(String(c.codigo), String(sit.codigo).padStart(3, "0"));
    const vistos = new Set<string>();
    for (const c of d.classes) {
      const cod = String(c?.codigo || "").padStart(6, "0");
      if (!/^\d{6}$/.test(cod)) continue;
      vistos.add(cod);
      const atual = CLASS.get(cod);
      const pRedIBS = Number(c.percentualReducaoIbsUf) || 0, pRedCBS = Number(c.percentualReducaoCbs) || 0;
      if (atual && (atual.pRedIBS !== pRedIBS || atual.pRedCBS !== pRedCBS)) mudancas.push(`cClassTrib ${cod}: redução ${atual.pRedCBS}% → ${pRedCBS}%`);
      const base: ClassTrib = atual || {
        cClassTrib: cod, cst: cstDe.get(cod) || cod.slice(0, 3), nome: String(c.descricao || ""), descricao: String(c.descricao || ""), artigoLC: "", tipoAliquota: String(c.tipoAliquota || ""),
        pRedIBS, pRedCBS, indTribRegular: false, indCredPresOper: false, indMono: false, iniVig: d.data, fimVig: null,
        indNFe: (c.tiposDfeClassificacao || []).some((t: any) => Number(t.tipo) === 55), indNFCe: (c.tiposDfeClassificacao || []).some((t: any) => Number(t.tipo) === 65), anexo: null,
      };
      if (!atual) mudancas.push(`cClassTrib ${cod} novo na lista oficial`);
      CLASS.set(cod, { ...base, pRedIBS, pRedCBS, creditoAdquirenteCbs: c.indicaApropriacaoCreditoAdquirenteCbs !== false, creditoAdquirenteIbs: c.indicaApropriacaoCreditoAdquirenteIbs !== false, vinculadaNcm: /NCM/.test(String(c.nomenclatura || "")), foraDaListaOficial: false });
    }
    for (const [cod, c] of CLASS) if (!vistos.has(cod) && !c.foraDaListaOficial) { c.foraDaListaOficial = true; mudancas.push(`cClassTrib ${cod} saiu da lista vigente`); }
  }
  VERSAO_TABELAS.atualizadoEm = d.data;
  return mudancas;
}

// Alíquotas nominais oficiais por ano (LC 214/2025). CBS de 2027/2028 = referência − 0,1 p.p. (art. 347).
// CBS de 2027: o Senado fixou a alíquota de REFERÊNCIA em 10,5% (PRS 76/2026, aprovado em 09/12/2026 — Resolução
// nº 61, de 10/12/2026, DOU de 11/12/2026); a alíquota cobrada em 2027 é 10,4% (referência − 0,1 p.p.). Antes
// disso o módulo usava a estimativa do TCU (11,3% − 0,1 = 11,2%). A Calculadora da Receita ainda respondia "não
// encontrada" para 2027 em 14/12/2026; quando ela publicar, o robô de regras confere (e avisa se vier diferente).
// O nome "ESTIMADA" ficou por compatibilidade: hoje o valor é o oficial. 2028 ainda não tem referência fixada —
// as projeções continuam usando a de 2027.
export const CBS_2027_REFERENCIA = 10.5;
export const CBS_2027_FONTE = "Resolução do Senado Federal nº 61/2026 (referência de 10,5% − 0,1 p.p., LC 214/2025, art. 347)";
export let CBS_2027_ESTIMADA = 10.4;
export let CBS_2027_OFICIAL = true;
type AliquotasAno = { pCBS: number | null; pIBSUF: number; pIBSMun: number };
function aliquotasPadrao(ano: number): AliquotasAno | null {
  if (ano === 2026) return { pCBS: 0.9, pIBSUF: 0.1, pIBSMun: 0 };
  if (ano === 2027) return { pCBS: Math.round((CBS_2027_REFERENCIA - 0.1) * 100) / 100, pIBSUF: 0.05, pIBSMun: 0.05 };
  if (ano === 2028) return { pCBS: null, pIBSUF: 0.05, pIBSMun: 0.05 };
  return null;
}
// Alíquotas confirmadas na API oficial (dados-abertos/aliquota-uniao|uf|municipio), por ano. O que a API não
// informar fica no padrão da LC 214 acima.
const ALIQ_OFICIAIS = new Map<number, AliquotasAno>();
let avisouReferencia2027 = false;
export const ALIQUOTAS_FONTE: Record<number, { pCBS: number | null; pIBSUF: number; pIBSMun: number; oficial: boolean; conferidoEm: string | null }> = {};
function aliquotasAno(ano: number): AliquotasAno | null {
  return ALIQ_OFICIAIS.get(ano) || aliquotasPadrao(ano);
}
// Aplica o que a API oficial respondeu. Devolve as mudanças em texto (pro histórico do robô de regras).
export function definirAliquotasOficiais(lista: { ano: number; pCBS: number | null; pIBSUF: number | null; pIBSMun: number | null; conferidoEm?: string }[]): string[] {
  const mudancas: string[] = [];
  const pct = (v: number | null) => (v == null ? "—" : String(v).replace(".", ",") + "%");
  for (const bruto of lista) {
    // A Calculadora chama o campo de "alíquota de referência". Se para 2027 ela devolver a referência do Senado
    // (10,5%), a alíquota do documento continua sendo 10,4% (− 0,1 p.p. em 2027 e 2028). Interpretação nossa,
    // registrada no histórico do robô quando acontecer.
    const a = { ...bruto };
    if (a.ano === 2027 && a.pCBS === CBS_2027_REFERENCIA) {
      a.pCBS = Math.round((CBS_2027_REFERENCIA - 0.1) * 100) / 100;
      if (!avisouReferencia2027) { avisouReferencia2027 = true; mudancas.push(`Calculadora oficial publicou a CBS de 2027 como referência de ${pct(CBS_2027_REFERENCIA)}; o módulo aplica ${pct(a.pCBS)} (referência − 0,1 p.p., LC 214, art. 347)`); }
    }
    const padrao = aliquotasPadrao(a.ano) || { pCBS: null, pIBSUF: 0, pIBSMun: 0 };
    const atual = aliquotasAno(a.ano) || padrao;
    const nova: AliquotasAno = { pCBS: a.pCBS != null ? a.pCBS : padrao.pCBS, pIBSUF: a.pIBSUF != null ? a.pIBSUF : padrao.pIBSUF, pIBSMun: a.pIBSMun != null ? a.pIBSMun : padrao.pIBSMun };
    const naApi = a.pCBS != null || a.pIBSUF != null;
    const oficial = naApi || a.ano === 2027; // 2027: CBS fixada por resolução do Senado, IBS pelo art. 344 da LC 214
    if (naApi && (nova.pCBS !== atual.pCBS || nova.pIBSUF !== atual.pIBSUF || nova.pIBSMun !== atual.pIBSMun))
      mudancas.push(`Alíquotas de ${a.ano}: CBS ${pct(atual.pCBS)} → ${pct(nova.pCBS)}, IBS estadual ${pct(atual.pIBSUF)} → ${pct(nova.pIBSUF)}, IBS municipal ${pct(atual.pIBSMun)} → ${pct(nova.pIBSMun)}`);
    if (naApi) ALIQ_OFICIAIS.set(a.ano, nova);
    ALIQUOTAS_FONTE[a.ano] = { ...nova, oficial, conferidoEm: a.conferidoEm || null };
    if (a.ano === 2027 && a.pCBS != null) {
      if (CBS_2027_ESTIMADA !== a.pCBS) mudancas.push(`CBS de 2027 na Calculadora oficial: ${pct(a.pCBS)} — diferente do que o módulo usava (${pct(CBS_2027_ESTIMADA)}, pela resolução do Senado); passou a valer a da Calculadora`);
      CBS_2027_ESTIMADA = a.pCBS; CBS_2027_OFICIAL = true;
    }
  }
  return mudancas;
}
// Obrigação legal de destacar o grupo IBSCBS no regime regular (Ato Conjunto RFB/CGIBS nº 4/2026).
const INICIO_OBRIGACAO_REGULAR = "2026-08-03";
// Campos do Simples Nacional na NF-e (NT 2026.005) entram em produção em 16/11/2026.
const INICIO_CAMPOS_SN = "2026-11-16";
// Início da COBRANÇA de CBS/IBS (e do IS; fim de PIS/COFINS e IPI zero): adiado de 01/01 para 01/03/2027 —
// acordo homologado no STF (ADIs 8.053 e 8.071, 21/12/2026) e Comunicado Conjunto RFB/CGIBS de 24/12/2026.
// De 01/01 a 28/02/2027 o destaque já é com as alíquotas de 2027 (CBS 10,4% + IBS 0,1%), mas segue como TESTE:
// sem recolhimento e sem crédito de CBS/IBS (o crédito do bimestre é de PIS/COFINS, aproveitável na CBS a partir
// de março). Simples Nacional "puro" fica dispensado de destacar até 28/02/2027.
export const INICIO_COBRANCA = "2027-03-01";
// NT 2025.002 v1.60 (04/12/2026): a SEFAZ passa a rejeitar pelas novas regras de validação (inclui UB12-10,
// grupo IBSCBS ausente) em 22/03/2027; vItem obrigatório com o grupo IBSCBS em 26/04/2027.
export const INICIO_REJEICAO_SEFAZ = "2027-03-22";
const INICIO_VITEM = "2027-04-26";
const ddmmaaaa = (iso: string) => iso.slice(0, 10).split("-").reverse().join("/");

const n = (v: any) => (v != null && v !== "" && !isNaN(Number(v)) ? Number(v) : 0);
const arr = (v: any) => (Array.isArray(v) ? v : v != null ? [v] : []);
const r2 = (v: number) => Math.round(v * 100) / 100;
const primeiroFilho = (g: any) => (g && typeof g === "object" ? (Object.values(g)[0] as any) || {} : {});
function achar(obj: any, chave: string): any {
  if (!obj || typeof obj !== "object") return undefined;
  if (chave in obj) return obj[chave];
  for (const v of Object.values(obj)) {
    const r = achar(v, chave);
    if (r !== undefined) return r;
  }
  return undefined;
}

export interface GrupoTrib { p: number; pRed: number | null; pAliqEfet: number | null; vDif: number; vDevTrib: number; v: number; temDif: boolean }
export interface ItemRT {
  nItem: number; cProd: string; xProd: string; ncm: string; cfop: string;
  vProd: number; baseFormula: number;
  temIBSCBS: boolean; cst: string | null; cClassTrib: string | null; vBC: number;
  uf: GrupoTrib | null; mun: GrupoTrib | null; cbs: GrupoTrib | null;
  temTribRegular: boolean; temMono: boolean; temCredPres: boolean;
  sn: { pIBSSN: number; vIBSSN: number; pCBSSN: number; vCBSSN: number } | null;
  combustivelMono: boolean;
  cstIcms: string | null; // CST/CSOSN do ICMS (51 = diferido)
  valorItem: number; // valor do item na nota (vProd − vDesc + frete/seguro/outras + ST + IPI) — peso na natureza da operação
  temVItem?: boolean; // det/vItem (NT 2025.002 v1.60: obrigatório com o grupo IBSCBS a partir de 26/04/2027)
  vIS?: number; // Imposto Seletivo destacado no item (imposto/IS/vIS)
}
export interface NotaRT {
  docId: number; chave: string; numero: string; serie: string; dhEmi: string; mod: string; finNFe: number;
  emitCnpj: string; emitNome: string; emitUF: string; crt: number | null; tpRegimeIBSCBS: string | null;
  destDoc: string; destNome: string; destUF: string; // destinatário (usado na auditoria das notas de SAÍDA)
  destMun?: string; // código IBGE do município do destinatário (cMun) — exigido pela Calculadora oficial
  // 0 = nota de ENTRADA (do ponto de vista de quem emitiu — ex.: CFOP 1101 "Compra para industrialização"),
  // 1 = nota de SAÍDA (venda normal). Achado real (2026-11-23): numa nota de entrada, quem emite é o
  // COMPRADOR (ex.: frigorífico comprando gado) e o campo <dest> é o VENDEDOR (ex.: produtor rural pessoa
  // física, que não emite a própria nota) — os papéis ficam invertidos em relação ao <emit>/<dest> de uma
  // venda normal. Sem isso, uma venda de produtor rural documentada por nota de entrada do comprador cai
  // como se fosse uma COMPRA do produtor rural na auditoria.
  tpNF: number;
  natOp: string; // natureza da operação (texto do emitente) — decide o CFOP genérico x949
  visao?: "destinatario" | "emitente"; // lado da empresa auditada (entradas = destinatário; saídas = emitente)
  vNF: number; itens: ItemRT[];
  tot: { vBC: number; vIBS: number; vCBS: number; vIBSSN: number; vCBSSN: number; temGrupo: boolean };
}

function lerGrupo(g: any): GrupoTrib | null {
  if (!g || typeof g !== "object") return null;
  const p = n(g.pIBSUF ?? g.pIBSMun ?? g.pCBS);
  const v = n(g.vIBSUF ?? g.vIBSMun ?? g.vCBS);
  return {
    p, v,
    pRed: g.gRed ? n(g.gRed.pRedAliq) : null,
    pAliqEfet: g.gRed ? n(g.gRed.pAliqEfet) : null,
    vDif: g.gDif ? n(g.gDif.vDif) : 0,
    vDevTrib: g.gDevTrib ? n(g.gDevTrib.vDevTrib) : 0,
    temDif: !!g.gDif,
  };
}

export function lerNotaReforma(docId: number, xml: string): NotaRT | null {
  let j: any;
  try { j = parser.parse(xml); } catch { return null; }
  const inf = j?.nfeProc?.NFe?.infNFe || j?.NFe?.infNFe;
  if (!inf) return lerCteReforma(docId, j);
  const ide = inf.ide || {}, emit = inf.emit || {};
  // Nota que abate o ICMS desonerado do preço sem marcar indDeduzDeson: o total denuncia (vNF = soma − vICMSDeson).
  const totN = inf.total?.ICMSTot || {};
  const somaSemDeson = n(totN.vProd) - n(totN.vDesc) + n(totN.vST) + n(totN.vFCPST) + n(totN.vFrete) + n(totN.vSeg) + n(totN.vOutro) + n(totN.vII) + n(totN.vIPI) + n(totN.vIPIDevol);
  const desonAbatidoNoTotal = n(totN.vICMSDeson) > 0.05 && Math.abs(n(totN.vNF) - (somaSemDeson - n(totN.vICMSDeson))) < 0.05;
  const itens: ItemRT[] = arr(inf.det).map((d: any, i: number) => {
    const prod = d.prod || {}, imp = d.imposto || {};
    const icms = primeiroFilho(imp.ICMS);
    const ufDest = imp.ICMSUFDest || {};
    const vPIS = n(primeiroFilho(imp.PIS).vPIS), vCOFINS = n(primeiroFilho(imp.COFINS).vCOFINS);
    // Base de cálculo oficial (NT 2025.002, regra UB16-10): vProd + vServ + vFrete + vSeg + vOutro + vII
    // − vDesc − vPIS − vCOFINS − vICMS − vICMSUFDest − vFCP − vFCPUFDest − vICMSMono − vISSQN + vIS.
    // ICMS desonerado abatido do preço (indDeduzDeson = 1): o vNF já sai menor, o comprador paga o valor sem esse
    // ICMS — funciona como desconto incondicional (LC 214/2025, art. 12, § 2º), então sai da base também. Sem isso
    // a auditoria acusava "base fora da fórmula" e "destaque a menor" em nota certa (insumo agro isento de ICMS).
    const vDesonDeduzido = Number(icms.indDeduzDeson) === 1 || desonAbatidoNoTotal ? n(icms.vICMSDeson) : 0;
    const baseFormula = r2(
      n(prod.vProd) + n(prod.vFrete) + n(prod.vSeg) + n(prod.vOutro) + n(imp.II?.vII)
      - n(prod.vDesc) - vDesonDeduzido - vPIS - vCOFINS - n(icms.vICMS) - n(ufDest.vICMSUFDest) - n(icms.vFCP) - n(ufDest.vFCPUFDest)
      - n(icms.vICMSMono) - n(imp.ISSQN?.vISSQN) + n(imp.IS?.vIS)
    );
    const ib = imp.IBSCBS;
    const g = ib?.gIBSCBS;
    const sn = ib ? achar(ib, "gTribSN") : undefined;
    return {
      nItem: Number(d["@_nItem"]) || i + 1,
      cProd: String(prod.cProd || ""), xProd: String(prod.xProd || ""), ncm: String(prod.NCM || ""), cfop: String(prod.CFOP || ""),
      vProd: n(prod.vProd), baseFormula,
      temIBSCBS: !!ib,
      cst: ib?.CST != null ? String(ib.CST).padStart(3, "0") : null,
      cClassTrib: ib?.cClassTrib != null ? String(ib.cClassTrib).padStart(6, "0") : null,
      vBC: n(g?.vBC),
      uf: lerGrupo(g?.gIBSUF), mun: lerGrupo(g?.gIBSMun), cbs: lerGrupo(g?.gCBS),
      temTribRegular: !!(ib && achar(ib, "gTribRegular")),
      temMono: !!(ib && ib.gIBSCBSMono),
      temCredPres: !!(ib && (achar(ib, "gCredPresOper") || achar(ib, "gCredPresIBSZFM"))),
      sn: sn ? { pIBSSN: n(sn.gIBSSN?.pIBSSN), vIBSSN: n(sn.gIBSSN?.vIBSSN), pCBSSN: n(sn.gCBSSN?.pCBSSN), vCBSSN: n(sn.gCBSSN?.vCBSSN) } : null,
      combustivelMono: !!(prod.comb && prod.comb.cProdANP),
      cstIcms: icms.CST != null ? String(icms.CST) : icms.CSOSN != null ? String(icms.CSOSN) : null,
      valorItem: r2(n(prod.vProd) - n(prod.vDesc) + n(prod.vFrete) + n(prod.vSeg) + n(prod.vOutro) + n(icms.vICMSST) + n(icms.vFCPST) + n(imp.IPI?.IPITrib?.vIPI)),
      temVItem: d.vItem != null && String(d.vItem) !== "",
      vIS: n(imp.IS?.vIS),
    };
  });
  const t = inf.total?.IBSCBSTot;
  const tSN = t ? achar(t, "gTribSN") : undefined;
  return {
    docId, chave: String(inf["@_Id"] || "").replace(/^NFe/, ""), numero: String(ide.nNF || ""), serie: String(ide.serie || ""),
    dhEmi: String(ide.dhEmi || "").slice(0, 10), mod: String(ide.mod || "55"), finNFe: n(ide.finNFe) || 1,
    // Default 1 (saída) se o campo vier ausente/malformado — é o caso comum; só vira 0 com o valor
    // explícito da nota, pra nunca esconder uma compra de verdade por dado faltando.
    tpNF: ide.tpNF != null && String(ide.tpNF) !== "" ? n(ide.tpNF) : 1,
    emitCnpj: String(emit.CNPJ || emit.CPF || ""), emitNome: String(emit.xNome || ""), emitUF: String(emit.enderEmit?.UF || ""),
    destDoc: String(inf.dest?.CNPJ || inf.dest?.CPF || ""), destNome: String(inf.dest?.xNome || ""), destUF: String(inf.dest?.enderDest?.UF || ""), destMun: String(inf.dest?.enderDest?.cMun || ""),
    crt: emit.CRT != null ? Number(emit.CRT) : null, tpRegimeIBSCBS: emit.tpRegimeIBSCBS != null ? String(emit.tpRegimeIBSCBS) : null,
    natOp: String(ide.natOp || "").trim(),
    vNF: n(inf.total?.ICMSTot?.vNF), itens,
    tot: {
      temGrupo: !!t, vBC: n(t?.vBCIBSCBS), vIBS: n(t?.gIBS?.vIBS) || n(t?.gIBS?.gIBSUF?.vIBSUF) + n(t?.gIBS?.gIBSMun?.vIBSMun), vCBS: n(t?.gCBS?.vCBS),
      vIBSSN: n(tSN?.vIBSSN), vCBSSN: n(tSN?.vCBSSN),
    },
  };
}

// CT-e (modelo 57): o IBS/CBS vem num grupo único da prestação (<imp><IBSCBS>, NT 2025.001 do CT-e), sem
// itens e sem NCM — vira uma nota de 1 "item" (o frete), pra passar pelas mesmas regras de CST/cClassTrib,
// alíquota e base. Base esperada: valor da prestação (vTPrest) − ICMS (LC 214, art. 12 §2º, na transição).
// Destinatário (pra auditoria de saída) = o TOMADOR do serviço (toma3/toma4).
function lerCteReforma(docId: number, j: any): NotaRT | null {
  const inf = j?.cteProc?.CTe?.infCte || j?.CTe?.infCte;
  if (!inf) return null;
  const ide = inf.ide || {}, emit = inf.emit || {}, imp = inf.imp || {};
  const icms = primeiroFilho(imp.ICMS);
  const vICMS = n(icms.vICMS ?? icms.vICMSOutraUF);
  const vTPrest = n(inf.vPrest?.vTPrest);
  const toma3 = ide.toma3?.toma != null ? String(ide.toma3.toma) : null;
  const toma = toma3 === "0" ? inf.rem : toma3 === "1" ? inf.exped : toma3 === "2" ? inf.receb : toma3 === "3" ? inf.dest : ide.toma4 || inf.dest || {};
  const enderToma = toma?.enderToma || toma?.enderReme || toma?.enderExped || toma?.enderReceb || toma?.enderDest || {};
  const ib = imp.IBSCBS;
  const g = ib?.gIBSCBS;
  const sn = ib ? achar(ib, "gTribSN") : undefined;
  const item: ItemRT = {
    nItem: 1, cProd: "FRETE", xProd: `Prestação de serviço de transporte (CT-e ${ide.nCT || ""})`, ncm: "", cfop: String(ide.CFOP || ""),
    vProd: vTPrest, baseFormula: r2(vTPrest - vICMS), cstIcms: null, valorItem: vTPrest,
    temIBSCBS: !!ib,
    cst: ib?.CST != null ? String(ib.CST).padStart(3, "0") : null,
    cClassTrib: ib?.cClassTrib != null ? String(ib.cClassTrib).padStart(6, "0") : null,
    vBC: n(g?.vBC),
    uf: lerGrupo(g?.gIBSUF), mun: lerGrupo(g?.gIBSMun), cbs: lerGrupo(g?.gCBS),
    temTribRegular: !!(ib && achar(ib, "gTribRegular")),
    temMono: false,
    temCredPres: !!(ib && (achar(ib, "gCredPresOper") || achar(ib, "gCredPresIBSZFM"))),
    sn: sn ? { pIBSSN: n(sn.gIBSSN?.pIBSSN), vIBSSN: n(sn.gIBSSN?.vIBSSN), pCBSSN: n(sn.gCBSSN?.pCBSSN), vCBSSN: n(sn.gCBSSN?.vCBSSN) } : null,
    combustivelMono: false,
  };
  const tpCTe = n(ide.tpCTe);
  return {
    docId, chave: String(inf["@_Id"] || "").replace(/^CTe/, ""), numero: String(ide.nCT || ""), serie: String(ide.serie || ""),
    dhEmi: String(ide.dhEmi || "").slice(0, 10), mod: "57", finNFe: tpCTe === 1 ? 2 : 1, // CT-e complementar ~ NF-e complementar
    tpNF: 1, // CT-e não tem a ambiguidade entrada/saída da NF-e (papéis já vêm de emit/toma) — mantém como estava
    emitCnpj: String(emit.CNPJ || emit.CPF || ""), emitNome: String(emit.xNome || ""), emitUF: String(emit.enderEmit?.UF || ""),
    destDoc: String(toma?.CNPJ || toma?.CPF || ""), destNome: String(toma?.xNome || ""), destUF: String(enderToma.UF || ""),
    crt: emit.CRT != null ? Number(emit.CRT) : null, tpRegimeIBSCBS: emit.tpRegimeIBSCBS != null ? String(emit.tpRegimeIBSCBS) : null,
    natOp: String(ide.natOp || "").trim(),
    vNF: vTPrest, itens: [item],
    // CT-e não tem bloco de totais separado: o próprio grupo da prestação é o total (sem regra de soma).
    tot: { temGrupo: false, vBC: n(g?.vBC), vIBS: n(g?.vIBS) || n(g?.gIBSUF?.vIBSUF) + n(g?.gIBSMun?.vIBSMun), vCBS: n(g?.gCBS?.vCBS), vIBSSN: n(sn?.gIBSSN?.vIBSSN), vCBSSN: n(sn?.gCBSSN?.vCBSSN) },
  };
}

// Regime de IBS/CBS do fornecedor, como a NF-e informa (CRT + tpRegimeIBSCBS + gTribSN).
export type RegimeFornecedor = "regular" | "sn_regular" | "sn_dentro" | "sn_indefinido" | "mei" | "pf" | "desconhecido";
export const REGIME_FORNECEDOR_LABEL: Record<RegimeFornecedor, string> = {
  regular: "Regime normal",
  sn_regular: "Simples — IBS/CBS por fora (regime regular)",
  sn_dentro: "Simples — IBS/CBS dentro do DAS",
  sn_indefinido: "Simples — regime de IBS/CBS não informado",
  mei: "MEI",
  pf: "Produtor rural / pessoa física",
  desconhecido: "Não identificado",
};
// Simples que DESTACOU IBS/CBS por fora (grupo gIBSCBS com CBS em todos os itens) sem informar o regime
// (sem tpRegimeIBSCBS e sem gTribSN). O XML prova o destaque, não a opção formal — decisão do usuário
// (2026-11-30): tratar como "Simples: por fora (regime a confirmar)", contar o crédito destacado e pedir a
// confirmação na notificação. Exige TODOS os itens com o grupo (nota mista continua "não informado").
export function simplesPorForaAConfirmar(nota: NotaRT): boolean {
  if (nota.emitCnpj.replace(/\D/g, "").length === 11) return false;
  if (nota.crt !== 1 && nota.crt !== 2) return false;
  if (nota.tpRegimeIBSCBS === "1") return false;
  if (nota.itens.some((i) => i.sn) || nota.tot.vIBSSN > 0 || nota.tot.vCBSSN > 0) return false;
  return nota.itens.length > 0 && nota.itens.every((i) => i.temIBSCBS && !!i.cbs) && nota.itens.some((i) => (i.cbs?.v || 0) + (i.uf?.v || 0) + (i.mun?.v || 0) > 0);
}
export function regimeFornecedor(nota: NotaRT): RegimeFornecedor {
  // Emitente com CPF (NF-e de produtor rural pessoa física): não contribuinte, não destaca IBS/CBS —
  // não é "regime normal" mesmo com CRT 3 na nota.
  if (nota.emitCnpj.replace(/\D/g, "").length === 11) return "pf";
  if (nota.crt === 3) return "regular";
  if (nota.crt === 4) return "mei";
  if (nota.crt === 1 || nota.crt === 2) {
    if (nota.tpRegimeIBSCBS === "1") return "sn_regular";
    if (nota.itens.some((i) => i.sn) || nota.tot.vIBSSN > 0 || nota.tot.vCBSSN > 0) return "sn_dentro";
    if (simplesPorForaAConfirmar(nota)) return "sn_regular"; // por fora, regime a confirmar (ver regimeAConfirmar)
    return "sn_indefinido";
  }
  return "desconhecido";
}

export type Severidade = "alta" | "media" | "baixa" | "info";
export interface Achado {
  regra: string; severidade: Severidade; titulo: string; detalhe: string;
  evidencia: string; // tags/valores do XML que comprovam
  esperado?: string; // como o fornecedor deveria ter emitido
  recomendacao: string; nItem?: number; valor?: number;
  produto?: string; ncm?: string; cfop?: string; fundamento?: string;
}
// Validação oficial NCM x cClassTrib: true/false, ou undefined enquanto a API ainda não respondeu.
export type ConsultaNcm = (cClassTrib: string, ncm: string, ano: number) => boolean | undefined;
// NCM existia na nomenclatura na data da emissão? (consulta oficial dados-abertos/ncm por data)
export type ConsultaVigenciaNcm = (ncm: string, data: string) => boolean | undefined;

const fmt = (v: number, casas = 2) => v.toLocaleString("pt-BR", { minimumFractionDigits: casas, maximumFractionDigits: casas });
// Valores dentro de trechos de XML (evidência / "como deveria emitir") saem como no XML: ponto decimal.
const fx = (v: number, casas = 2) => v.toFixed(casas);
const CFOP_VENDA = /^[56](101|102|103|104|105|106|109|110|111|113|114|115|116|117|118|119|120|122|123|124|125|401|402|403|405|651|652|653|654|655|656)$/;
// CFOPs de remessa/movimentação SEM contraprestação (transferência entre estabelecimentos do mesmo
// contribuinte, industrialização/depósito/demonstração/conserto por conta de terceiro, consignação,
// bonificação/doação/amostra grátis — tabela oficial de CFOP, família 151/152 e 901-921) — achado real
// (2026-11-23): o GRUPO_AUSENTE sugeria sempre CST 000/cClassTrib 000001 (tributação integral) como "o
// jeito certo de emitir", mas pra essas operações o certo é CST 410 (não incidência — LC 214/2025, art.
// 4º a 9º), não tributação integral. 949 ("outra saída não especificada") fica de fora de propósito —
// é catch-all demais pra presumir que não é venda disfarçada.
const CFOP_NAO_ONEROSO = /^[1256](151|152|90[1-9]|91[0-9]|92[01])$/;
const CFOP_TRANSFERENCIA = /^[1256](151|152)$/;
// cClassTrib que, pela própria definição na tabela oficial (IT 2025.002), só existem porque o
// FORNECEDOR é não contribuinte do IBS/CBS — não é uma redução/benefício que alguém "esqueceu" de
// aplicar, é o preenchimento correto pra quem nunca vai destacar imposto nenhum: 410014 produtor rural
// pessoa física (LC 214/2025, art. 164), 410015 transportador autônomo pessoa física (art. 169).
const CCLASSTRIB_NAO_CONTRIBUINTE = new Set(["410014", "410015"]);

function xmlEsperado(cst: string, cClassTrib: string, vBC: number, a: { pCBS: number | null; pIBSUF: number; pIBSMun: number }, pRedIBS: number, pRedCBS: number) {
  const ef = (p: number, red: number) => p * (1 - red / 100);
  const pUF = ef(a.pIBSUF, pRedIBS), pMun = ef(a.pIBSMun, pRedIBS), pCBS = a.pCBS == null ? null : ef(a.pCBS, pRedCBS);
  const vUF = r2((vBC * pUF) / 100), vMun = r2((vBC * pMun) / 100);
  const red = (p: number, r: number) => (r ? `<gRed><pRedAliq>${fx(r, 4)}</pRedAliq><pAliqEfet>${fx(ef(p, r), 4)}</pAliqEfet></gRed>` : "");
  return `<IBSCBS><CST>${cst}</CST><cClassTrib>${cClassTrib}</cClassTrib><gIBSCBS><vBC>${fx(vBC)}</vBC>` +
    `<gIBSUF><pIBSUF>${fx(a.pIBSUF, 4)}</pIBSUF>${red(a.pIBSUF, pRedIBS)}<vIBSUF>${fx(vUF)}</vIBSUF></gIBSUF>` +
    `<gIBSMun><pIBSMun>${fx(a.pIBSMun, 4)}</pIBSMun>${red(a.pIBSMun, pRedIBS)}<vIBSMun>${fx(vMun)}</vIBSMun></gIBSMun>` +
    `<vIBS>${fx(vUF + vMun)}</vIBS>` +
    (pCBS == null ? `<gCBS><pCBS>(alíquota de referência do ano)</pCBS>…</gCBS>` : `<gCBS><pCBS>${fx(a.pCBS!, 4)}</pCBS>${red(a.pCBS!, pRedCBS)}<vCBS>${fx(r2((vBC * pCBS) / 100))}</vCBS></gCBS>`) +
    `</gIBSCBS></IBSCBS>`;
}

export interface ResultadoNota {
  nota: NotaRT; regime: RegimeFornecedor; achados: Achado[];
  regimeAConfirmar: boolean; // Simples que destacou por fora sem informar o regime (tpRegimeIBSCBS)
  // Crédito (R$): destacado aproveitável, de referência (se fosse regime regular) no ano da nota e
  // projetado para 2027 (CBS estimada), e o que fica em risco de glosa por erro do fornecedor.
  credito: { aproveitavel: number; referencia: number; risco: number; perdaEstrutural: number; perdaErro: number; perdaErro2027: number; referencia2027: number; aproveitavel2027: number; devido: number; destacadoConferido: number; destacadoSemRegra: number; devidoIndefinido: number; itensDivergentes: number; itensArredondamento: number; baseDiferidaAgro: number; destacadoMenor: number; destacadoMenor2027: number; cbsAproveitavel: number; cbsRisco: number; itensCalculoOficial: number; itensCalculoPendente: number; devidoOficial: number };
  // Natureza da operação pelo CFOP (cfop-operacao.ts): quanto da nota é compra/venda de verdade (onerosa)
  // e quanto é remessa, transferência, parceria, devolução, bonificação… (não entra em compras nem em crédito).
  valorOneroso: number; natureza: Natureza; naturezas: Partial<Record<Natureza, number>>; icmsDiferido: boolean;
  // Memória de cálculo do crédito 2027 (uma linha por item) — somada por fornecedor na tela/relatório.
  memoria2027: LinhaMemoria2027[];
  itensConformes: number;
}
export interface LinhaMemoria2027 { situacao: string; reducao: string; base: number; aliq: number; ref: number; aprov: number }

// Reduções por anexo (produtos) que podem valer pra um item que veio SEM o grupo IBS/CBS. Sem isso, o
// crédito de referência do item sem destaque saía pela alíquota cheia — achado real (2026-11-24):
// insumos agropecuários (Anexo IX, redução de 60%) sem o grupo contavam 11,3% em vez de 4,52%, e o
// "Em jogo 2027" do fornecedor saía 2,5× maior. O NCM é confirmado na Calculadora oficial (RFB/CGIBS).
// Ordem: primeiro as de 100%, depois as de 60%.
function romano(n: number): string {
  const t: [number, string][] = [[10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"]];
  let r = ""; for (const [v, l] of t) while (n >= v) { r += l; n -= v; }
  return r || String(n);
}
// Memória de cálculo do crédito em jogo em texto (tooltip da tela e relatório do cliente) — valor real das notas do período, sem projeção.
export function textoMemoria2027(m: { meses: number; de: string; ate: string; cbs: number; linhas: any[]; perdaPeriodo: number } | null): string[] {
  if (!m || !m.linhas.length) return [];
  const brl = (v: number) => "R$ " + v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pct = (v: number) => v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + "%";
  const data = (iso: string) => iso.slice(0, 10).split("-").reverse().join("/");
  const it = (n: number) => `${n} ${n === 1 ? "item" : "itens"}`;
  const aliqTxt = (l: any) => `${pct(l.aliq)} (CBS ${pct(m.cbs)} + IBS 0,10%, ${l.reducao})`;
  const out: string[] = [];
  for (const l of m.linhas) {
    if (l.situacao === "com_destaque") out.push(`Com IBS/CBS destacado (${it(l.itens)}): base ${brl(l.base)} — crédito integral de ${brl(l.ref)}, nada em jogo.`);
    else if (l.situacao === "sem_destaque") out.push(`Sem o grupo IBS/CBS na nota (${it(l.itens)}): base ${brl(l.base)} × ${aliqTxt(l)} = ${brl(l.ref)} de crédito que não seria tomado.`);
    else if (l.situacao === "sn_a_confirmar") out.push(`Simples que destacou IBS/CBS por fora sem informar o regime (${it(l.itens)}): base ${brl(l.base)} × ${aliqTxt(l)} = ${brl(l.ref)} de crédito em jogo até o fornecedor confirmar a opção pelo regime regular.`);
    else if (l.situacao === "sn_dentro") out.push(`Simples com IBS/CBS no DAS (${it(l.itens)}): crédito no regime normal ${brl(l.base)} × ${aliqTxt(l)} = ${brl(l.ref)}; crédito permitido pelo Simples ${brl(l.aprov)}; diferença ${brl(l.perda)}.`);
    else out.push(`MEI ou Simples sem regime de IBS/CBS informado (${it(l.itens)}): crédito no regime normal ${brl(l.base)} × ${aliqTxt(l)} = ${brl(l.ref)}; o crédito limitado ao valor pago no DAS não é informado na nota e foi considerado zero.`);
  }
  out.push(`Total em jogo nas notas de ${data(m.de)} a ${data(m.ate)}: ${brl(m.perdaPeriodo)} (valor real das notas, sem projeção).`);
  return out;
}
export const REDUCOES_ANEXO_SEM_GRUPO = ["200003", "200014", "200004", "200007", "200030", "200031", "200033", "200034", "200035", "200038", "200039"];

// Notas em que o grupo IBSCBS é exceção legítima (NT 2025.002, UB12-10).
function grupoDispensado(nota: NotaRT, it: ItemRT) {
  return nota.finNFe === 2 || nota.finNFe === 4 || it.combustivelMono;
}

// Situação da conferência do cálculo de uma classificação na Calculadora oficial (robô de regras):
// "ok"/"ajustada" = o valor devido calculado aqui é o mesmo que a Calculadora da Receita calcula.
export type ConsultaCalculo = (ano: number, cClassTrib: string) => string | undefined;
// Quem é o COMPRADOR (a empresa auditada), pra regra do diferimento dos insumos agropecuários (LC 214, art. 138, §2º):
//  - "regular": contribuinte do regime regular (Lucro Real/Presumido, produtor rural contribuinte) — alínea "a";
//  - "produtor_nao_contribuinte": produtor rural não contribuinte — alínea "b" (parcela usada em bem vendido a
//    adquirente com crédito presumido do art. 168);
//  - "outro": Simples Nacional, MEI etc. — o diferimento NÃO se aplica: o fornecedor tributa com a redução de 60%.
export type AdquirenteRT = "regular" | "produtor_nao_contribuinte" | "outro";
export function auditarNota(nota: NotaRT, consultaNcm: ConsultaNcm, consultaVigencia: ConsultaVigenciaNcm = () => undefined, consultaCalculo: ConsultaCalculo = () => undefined, adquirente: AdquirenteRT = "regular"): ResultadoNota {
  const regime = regimeFornecedor(nota);
  const regimeAConfirmar = simplesPorForaAConfirmar(nota);
  const ano = Number(nota.dhEmi.slice(0, 4)) || new Date().getFullYear();
  const aliq = aliquotasAno(ano);
  const achados: Achado[] = [];
  const cred = { aproveitavel: 0, referencia: 0, risco: 0, perdaEstrutural: 0, perdaErro: 0, perdaErro2027: 0, referencia2027: 0, aproveitavel2027: 0, devido: 0, destacadoConferido: 0, destacadoSemRegra: 0, devidoIndefinido: 0, itensDivergentes: 0, itensArredondamento: 0, baseDiferidaAgro: 0, destacadoMenor: 0, destacadoMenor2027: 0, cbsAproveitavel: 0, cbsRisco: 0, itensCalculoOficial: 0, itensCalculoPendente: 0, devidoOficial: 0 };
  const resumoOp = resumirOperacaoNota(nota.itens.map((i) => ({ cfop: i.cfop, valor: i.valorItem, cstIcms: i.cstIcms })), nota.natOp, nota.finNFe, nota.vNF, nota.visao);
  const memoria2027: LinhaMemoria2027[] = [];
  let itensConformes = 0;
  const add = (a: Achado) => achados.push(a);
  // Simples que destacou por fora sem informar o regime: pede a confirmação (vai na notificação ao fornecedor).
  // Até 15/11/2026 o campo ainda não era obrigatório (baixa); de 16/11 em diante a nota está incompleta (média).
  if (regimeAConfirmar) {
    add({ regra: "SN_REGIME_A_CONFIRMAR", severidade: nota.dhEmi >= INICIO_CAMPOS_SN ? "media" : "baixa", titulo: "Simples Nacional destacou IBS/CBS por fora sem informar o regime",
      detalhe: "Fornecedor do Simples (CRT " + nota.crt + ") destacou IBS/CBS no grupo próprio da nota (por fora do DAS), mas não informou o regime de IBS/CBS (tpRegimeIBSCBS). O destaque está no XML; a opção formal pelo regime regular, não" + (nota.dhEmi >= INICIO_CAMPOS_SN ? " — campo obrigatório desde 16/11/2026 (NT 2026.005)." : " (o campo passou a ser obrigatório em 16/11/2026, NT 2026.005)."),
      evidencia: `<emit><CRT>${nota.crt}</CRT></emit> com <gIBSCBS> destacado e sem <tpRegimeIBSCBS>`,
      esperado: "Se optou pelo regime regular de IBS/CBS: <tpRegimeIBSCBS>1</tpRegimeIBSCBS> junto do destaque. Se recolhe no DAS: informar <gTribSN> no lugar do destaque por fora.",
      recomendacao: "Solicitar ao fornecedor que confirme se optou pelo regime regular de IBS/CBS (recolhimento por fora do DAS) e passe a informar o regime na NF-e. Sem a opção formal, o crédito do adquirente fica limitado ao valor pago no Simples." });
  }

  // Jan–fev/2027: destaque com as alíquotas de 2027, mas ainda em TESTE (cobrança adiada para 01/03/2027).
  if (nota.dhEmi >= "2027-01-01" && nota.dhEmi < INICIO_COBRANCA && nota.itens.some((i) => i.temIBSCBS)) {
    add({ regra: "PERIODO_TESTE_2027", severidade: "info", titulo: "Nota do período de teste (jan–fev/2027)",
      detalhe: `Emitida em ${ddmmaaaa(nota.dhEmi)}: a cobrança de CBS/IBS começa em 01/03/2027 (acordo homologado no STF — ADIs 8.053 e 8.071 — e Comunicado Conjunto RFB/CGIBS de 24/12/2026). Até 28/02/2027 o destaque já usa CBS 10,4% e IBS 0,1%, mas não há recolhimento nem crédito de CBS/IBS; continuam valendo PIS/COFINS e IPI, e o crédito de PIS/COFINS do bimestre pode ser usado na CBS a partir de março.`,
      evidencia: `dhEmi ${nota.dhEmi} < 2027-03-01`,
      recomendacao: "Conferir o destaque normalmente (os erros já valem para corrigir o emissor), mas tomar o crédito do período como PIS/COFINS, não como CBS/IBS." });
  }
  const itensIS = nota.itens.filter((i) => (i.vIS || 0) > 0);
  if (itensIS.length && nota.dhEmi < INICIO_COBRANCA) {
    add({ regra: "IS_ANTES_DA_COBRANCA", severidade: "media", titulo: "Imposto Seletivo destacado antes de 01/03/2027",
      detalhe: `O destaque do Imposto Seletivo só começa em 01/03/2027 (Comunicado Conjunto RFB/CGIBS de 24/12/2026); até lá segue valendo o IPI. Itens: ${itensIS.map((i) => i.nItem).join(", ")}.`,
      evidencia: itensIS.map((i) => `item ${i.nItem}: <vIS>${fx(i.vIS || 0)}</vIS>`).join(" · "),
      recomendacao: "Pedir ao fornecedor a correção do emissor — o vIS também entra somando na base do IBS/CBS e infla o destaque." });
  }

  // ---- Regras do regime do fornecedor (por nota) ----
  if (regime === "sn_indefinido" && nota.dhEmi >= INICIO_CAMPOS_SN) {
    add({ regra: "SN_SEM_REGIME", severidade: nota.dhEmi >= INICIO_COBRANCA ? "media" : "baixa", titulo: "Simples Nacional sem informar o regime de IBS/CBS",
      detalhe: "Fornecedor do Simples (CRT " + nota.crt + ") emitiu sem tpRegimeIBSCBS e sem o grupo gTribSN, obrigatórios a partir de 16/11/2026 (NT 2026.005)." + (nota.dhEmi < INICIO_COBRANCA ? " Até 28/02/2027 o Simples que recolhe no DAS está dispensado de destacar (Comunicado Conjunto RFB/CGIBS de 24/12/2026) — por isso a gravidade é baixa; a partir de 01/03/2027 passa a ser exigido." : ""),
      evidencia: `<emit><CRT>${nota.crt}</CRT></emit> sem <tpRegimeIBSCBS> e sem <gTribSN>`,
      esperado: "Se recolhe IBS/CBS no DAS: informar <gTribSN><gIBSSN><pIBSSN/><vIBSSN/></gIBSSN><gCBSSN><pCBSSN/><vCBSSN/></gCBSSN></gTribSN>. Se optou pelo regime regular: <tpRegimeIBSCBS>1</tpRegimeIBSCBS> e os grupos gIBSUF/gIBSMun/gCBS.",
      recomendacao: "Pedir ao fornecedor a atualização do emissor (NT 2026.005) — sem esses campos o crédito do Simples não fica documentado." });
  }
  if (regime === "sn_regular" && nota.itens.some((i) => i.sn || (i.temIBSCBS && !i.cbs))) {
    add({ regra: "SN_OPCAO_INCONSISTENTE", severidade: "alta", titulo: "Simples optante pelo regime regular com preenchimento incoerente",
      detalhe: "tpRegimeIBSCBS=1 exige os grupos gIBSUF/gIBSMun/gCBS e veda o gTribSN (NT 2026.005).",
      evidencia: `<tpRegimeIBSCBS>1</tpRegimeIBSCBS> com ${nota.itens.some((i) => i.sn) ? "<gTribSN> informado" : "item sem <gCBS>"}`,
      recomendacao: "Solicitar correção: o crédito integral depende do destaque correto no regime regular." });
  }
  if (regime === "pf") {
    add({ regra: "PRODUTOR_RURAL_PF", severidade: "info", titulo: "Compra de produtor rural / pessoa física",
      detalhe: "Emitente pessoa física (CPF): produtor rural não contribuinte não destaca IBS/CBS. Na aquisição de produtor rural não contribuinte o adquirente pode apropriar crédito presumido de IBS/CBS, nos percentuais fixados em ato do Poder Executivo/CGIBS (LC 214/2025, art. 168).",
      evidencia: `<emit><CPF>${nota.emitCnpj}</CPF></emit>`,
      recomendacao: "Não é erro do fornecedor. Avaliar o crédito presumido na apuração do adquirente." });
  }
  if (regime === "mei" && nota.itens.some((i) => i.temIBSCBS)) {
    add({ regra: "MEI_COM_IBSCBS", severidade: "baixa", titulo: "MEI informando grupo IBS/CBS",
      detalhe: "MEI (CRT 4) não informa o grupo IBSCBS — o valor destacado não gera crédito.", evidencia: "<CRT>4</CRT> com <IBSCBS>",
      recomendacao: "Não tomar crédito destas notas; orientar o fornecedor." });
  }

  // ---- Totais da nota ----
  const comGrupo = nota.itens.filter((i) => i.temIBSCBS);
  if (nota.tot.temGrupo && comGrupo.length) {
    const sBC = r2(comGrupo.reduce((a, i) => a + i.vBC, 0));
    const sCBS = r2(comGrupo.reduce((a, i) => a + (i.cbs?.v || 0), 0));
    const sIBS = r2(comGrupo.reduce((a, i) => a + (i.uf?.v || 0) + (i.mun?.v || 0), 0));
    const difs = [["vBCIBSCBS", nota.tot.vBC, sBC], ["vCBS", nota.tot.vCBS, sCBS], ["vIBS", nota.tot.vIBS, sIBS]].filter(([, t, s]) => Math.abs((t as number) - (s as number)) > 0.05);
    if (difs.length && !comGrupo.some((i) => i.temCredPres)) {
      add({ regra: "TOTAL_DIVERGENTE", severidade: "media", titulo: "Total de IBS/CBS diferente da soma dos itens",
        detalhe: "Os totais do grupo IBSCBSTot devem ser a soma dos itens (NT 2025.002, W34 e seguintes).",
        evidencia: difs.map(([k, t, s]) => `${k}: total R$ ${fmt(t as number)} × soma dos itens R$ ${fmt(s as number)}`).join(" · "),
        recomendacao: "Solicitar correção ao fornecedor." });
    }
  }

  // ---- Itens ----
  for (const it of nota.itens) {
    const antes = achados.length;
    let altaNoItem = false;
    const addItem = (a: Achado) => { add({ ...a, nItem: it.nItem, produto: it.xProd, ncm: it.ncm, cfop: it.cfop }); if (a.severidade === "alta") altaNoItem = true; };
    const cls = it.cClassTrib ? CLASS.get(it.cClassTrib) || null : null;
    let pRedIBS = cls && !cls.indTribRegular ? cls.pRedIBS : 0, pRedCBS = cls && !cls.indTribRegular ? cls.pRedCBS : 0;
    const vBCref = it.temIBSCBS && it.vBC > 0 ? it.vBC : Math.max(0, it.baseFormula);
    const ident = `Item ${it.nItem} — ${it.xProd.slice(0, 60)} (NCM ${it.ncm})`;

    // NCM vencido / inexistente na nomenclatura oficial (TEC/NCM) — lista de vigentes da Calculadora,
    // confirmada na data da emissão pela consulta oficial por data.
    if (it.ncm && it.ncm !== "00000000") {
      if (!/^\d{8}$/.test(it.ncm)) {
        addItem({ regra: "NCM_INVALIDO", severidade: "alta", titulo: "NCM em formato inválido", detalhe: `${ident}: o NCM deve ter 8 dígitos.`, evidencia: `<NCM>${it.ncm}</NCM>`, recomendacao: "Solicitar correção — NCM inválido impede validar a tributação do item." });
      } else if (!NCM_VIGENTES.has(it.ncm)) {
        const naEmissao = consultaVigencia(it.ncm, nota.dhEmi);
        if (naEmissao === false) {
          addItem({ regra: "NCM_NAO_VIGENTE", severidade: "alta", titulo: "NCM vencido/inexistente na data da emissão",
            detalhe: `${ident}: o NCM ${it.ncm} não existe na nomenclatura oficial vigente em ${nota.dhEmi.split("-").reverse().join("/")} (consulta à Calculadora de Tributos da RFB). O fornecedor está usando um código extinto — a classificação tributária do item fica sem amparo.`,
            evidencia: `<NCM>${it.ncm}</NCM> · API dados-abertos/ncm (data ${nota.dhEmi}) → 404 "NCM não encontrada"`,
            recomendacao: "Solicitar ao fornecedor a atualização do cadastro do produto para o NCM vigente e a correção da nota (CC-e). Risco de glosa do crédito e de autuação na entrada.", valor: it.vProd });
        } else if (naEmissao === true) {
          addItem({ regra: "NCM_EXTINTO_DEPOIS", severidade: "baixa", titulo: "NCM extinto após a emissão",
            detalhe: `${ident}: o NCM ${it.ncm} era válido na emissão, mas não consta mais da nomenclatura vigente.`,
            evidencia: `<NCM>${it.ncm}</NCM> · fora da lista ncm/vigentes atual`,
            recomendacao: "Avisar o fornecedor para atualizar o cadastro do produto nas próximas notas." });
        }
      }
    }
    if (it.temIBSCBS && !it.temVItem && nota.dhEmi >= INICIO_VITEM && nota.mod === "55") {
      addItem({ regra: "VITEM_AUSENTE", severidade: "baixa", titulo: "Item sem o valor total do item (vItem)", detalhe: `${ident}: com o grupo IBSCBS, o campo vItem é obrigatório desde 26/04/2027 (NT 2025.002 v1.60).`, evidencia: `<det nItem="${it.nItem}"> sem <vItem>`, recomendacao: "Avisar o fornecedor para atualizar o emissor." });
    }
    if (!it.temIBSCBS) {
      if ((regime === "regular" || regime === "sn_regular") && nota.dhEmi >= INICIO_OBRIGACAO_REGULAR && !grupoDispensado(nota, it)) {
        const opAus = classificarOperacao(it.cfop, nota.natOp, nota.finNFe, nota.visao);
        const naoOneroso = CFOP_NAO_ONEROSO.test(it.cfop) || ["remessa", "transferencia", "parceria", "bonificacao"].includes(opAus.natureza);
        const transferencia = CFOP_TRANSFERENCIA.test(it.cfop) || opAus.natureza === "transferencia";
        addItem({ regra: "GRUPO_AUSENTE", severidade: naoOneroso ? "baixa" : (nota.dhEmi >= INICIO_COBRANCA ? "alta" : "media"), titulo: "Item sem o grupo IBS/CBS",
          detalhe: naoOneroso
            ? `${ident}: fornecedor emitiu sem o grupo IBSCBS. CFOP ${it.cfop} é de remessa/movimentação sem contraprestação (não é venda) — pela LC 214/2025 (art. 4º a 9º) normalmente não há incidência de IBS/CBS nesse tipo de operação, mas o grupo com CST 410 (não incidência) ainda é obrigatório no documento desde 03/08/2026 (Ato Conjunto RFB/CGIBS nº 4/2026; NT 2025.002, UB12). ${nota.dhEmi >= INICIO_REJEICAO_SEFAZ ? "A SEFAZ deveria ter rejeitado esta nota (regra UB12-10 em produção desde 22/03/2027, NT 2025.002 v1.60) — confira a autorização." : "A SEFAZ só passa a rejeitar em 22/03/2027 (regra UB12-10, NT 2025.002 v1.60), por isso a nota foi autorizada."}`
            : `${ident}: fornecedor do regime regular emitiu sem o grupo IBSCBS, obrigatório desde 03/08/2026 (Ato Conjunto RFB/CGIBS nº 4/2026; NT 2025.002, UB12). ${nota.dhEmi >= INICIO_REJEICAO_SEFAZ ? "A SEFAZ deveria ter rejeitado esta nota (regra UB12-10 em produção desde 22/03/2027, NT 2025.002 v1.60) — confira a autorização." : "A SEFAZ só passa a rejeitar em 22/03/2027 (regra UB12-10, NT 2025.002 v1.60), por isso a nota foi autorizada."}`,
          evidencia: `<det nItem="${it.nItem}"><imposto> sem <IBSCBS>`,
          esperado: naoOneroso
            ? (transferencia
                ? `<IBSCBS><CST>410</CST><cClassTrib>410002</cClassTrib>…</IBSCBS> — transferência entre estabelecimentos do mesmo contribuinte (LC 214/2025, art. 6º, II; tabela IT 2025.002)`
                : `<IBSCBS><CST>410</CST><cClassTrib>(conforme o motivo da remessa)</cClassTrib>…</IBSCBS> — não incidência (LC 214/2025, art. 4º a 9º). Confirme com o fornecedor o motivo exato pra achar o cClassTrib certo na tabela oficial (ex.: 410001 bonificação, 410003 doação/amostra grátis, 410999 outras operações não onerosas sem previsão específica)`)
            : (aliq ? xmlEsperado("000", "000001", vBCref, aliq, 0, 0) : undefined),
          recomendacao: naoOneroso
            ? "Não é venda — confirme com o fornecedor se a operação é mesmo não onerosa (nesse caso, exigir o grupo com CST 410/cClassTrib 410xxx) ou se há contraprestação disfarçada de remessa (nesse caso o CFOP está errado e a nota deveria ter sido emitida como venda, com CST 000)."
            : (nota.dhEmi >= INICIO_COBRANCA ? "Sem destaque não há crédito documentado de CBS/IBS. Exigir NF-e com o grupo IBSCBS." : "Notificar o fornecedor para adequar o emissor antes de 01/03/2027, quando começa a cobrança e o crédito passa a valer em dinheiro."),
          valor: vBCref });
      }
    } else {
      // CST / cClassTrib x tabela oficial
      if (!it.cst || !CSTS.has(it.cst)) {
        addItem({ regra: "CST_INEXISTENTE", severidade: "alta", titulo: "CST de IBS/CBS inexistente", detalhe: `${ident}: CST ${it.cst} não existe na tabela oficial (IT 2025.002).`, evidencia: `<CST>${it.cst}</CST>`, recomendacao: "Solicitar correção do enquadramento." });
      }
      if (!cls) {
        addItem({ regra: "CCLASSTRIB_INEXISTENTE", severidade: "alta", titulo: "cClassTrib inexistente", detalhe: `${ident}: cClassTrib ${it.cClassTrib} não consta da tabela oficial (IT 2025.002 v1.71).`, evidencia: `<cClassTrib>${it.cClassTrib}</cClassTrib>`, recomendacao: "Solicitar correção — classificação inexistente gera risco de glosa do crédito." });
      } else {
        if (it.cst && cls.cst !== it.cst) {
          addItem({ regra: "CST_X_CCLASSTRIB", severidade: "alta", titulo: "cClassTrib incompatível com o CST", detalhe: `${ident}: o cClassTrib ${cls.cClassTrib} pertence ao CST ${cls.cst}, mas a nota informou CST ${it.cst} (regra UB14-20).`, evidencia: `<CST>${it.cst}</CST><cClassTrib>${it.cClassTrib}</cClassTrib>`, esperado: `<CST>${cls.cst}</CST><cClassTrib>${cls.cClassTrib}</cClassTrib>`, recomendacao: "Solicitar correção do enquadramento." });
        }
        if (cls.foraDaListaOficial && !cls.fimVig) {
          addItem({ regra: "CCLASSTRIB_FORA_LISTA", severidade: "media", titulo: "cClassTrib fora da lista oficial atualizada", detalhe: `${ident}: o cClassTrib ${cls.cClassTrib} não consta mais da lista vigente da Calculadora de Tributos (atualização de ${VERSAO_TABELAS.atualizadoEm || "—"}).`, evidencia: `<cClassTrib>${it.cClassTrib}</cClassTrib>`, recomendacao: "Confirmar com o fornecedor a classificação vigente." });
        }
        if ((cls.iniVig && nota.dhEmi < cls.iniVig) || (cls.fimVig && nota.dhEmi > cls.fimVig)) {
          addItem({ regra: "CCLASSTRIB_FORA_VIGENCIA", severidade: "alta", titulo: "cClassTrib fora da vigência", detalhe: `${ident}: cClassTrib ${cls.cClassTrib} vigente de ${cls.iniVig || "—"} a ${cls.fimVig || "atual"}; nota de ${nota.dhEmi}.`, evidencia: `<cClassTrib>${it.cClassTrib}</cClassTrib> · dhEmi ${nota.dhEmi}`, recomendacao: "Solicitar correção para a classificação vigente." });
        }
        if ((nota.mod === "55" && !cls.indNFe) || (nota.mod === "65" && !cls.indNFCe)) {
          addItem({ regra: "CCLASSTRIB_MODELO", severidade: "media", titulo: "cClassTrib não permitido para NF-e", detalhe: `${ident}: a tabela oficial não admite o cClassTrib ${cls.cClassTrib} no modelo ${nota.mod} (regra UB14-25).`, evidencia: `<mod>${nota.mod}</mod> · <cClassTrib>${it.cClassTrib}</cClassTrib>`, recomendacao: "Solicitar correção." });
        }
        // Redução aplicada a NCM fora do anexo da LC 214 (validação oficial na Calculadora da RFB).
        if (cls.anexo && it.ncm) {
          const ok = consultaNcm(cls.cClassTrib, it.ncm, ano);
          if (ok === false) {
            pRedIBS = 0; pRedCBS = 0; // sem direito à redução: a referência é a alíquota cheia
            addItem({ regra: "NCM_FORA_ANEXO", severidade: "alta", titulo: "NCM não autorizado para a classificação usada",
              detalhe: `${ident}: o fornecedor usou ${cls.cClassTrib} (${cls.nome}${cls.pRedCBS ? `, redução de ${fmt(cls.pRedCBS, 0)}%` : ""}), mas a Calculadora oficial da RFB responde que o NCM ${it.ncm} NÃO está vinculado a essa classificação.`,
              evidencia: `<NCM>${it.ncm}</NCM> · <cClassTrib>${it.cClassTrib}</cClassTrib> · API ncm-aplicavel → valido:false`,
              esperado: aliq ? xmlEsperado("000", "000001", vBCref, aliq, 0, 0) : "<CST>000</CST><cClassTrib>000001</cClassTrib> (tributação integral)",
              recomendacao: "Redução indevida: o crédito destacado é menor que o devido e o fornecedor tem passivo. Solicitar NF-e complementar/correção.", valor: vBCref });
          }
        }
        // Sem incidência (410xxx) numa venda onerosa — EXCETO quando o próprio cClassTrib já diz que o
        // fornecedor é não contribuinte por definição (produtor rural PF art. 164, transportador autônomo
        // PF art. 169 da LC 214/2025): aí CST 410/não-incidência é o preenchimento CORRETO, não erro —
        // achado real (2026-11-23), um produtor rural vendendo pra outro caía como "venda sem incidência"
        // de severidade alta, pedindo pra notificar alguém que não tem nada a corrigir.
        if (cls.cst === "410" && CFOP_VENDA.test(it.cfop) && !CCLASSTRIB_NAO_CONTRIBUINTE.has(cls.cClassTrib)) {
          addItem({ regra: "SEM_INCIDENCIA_EM_VENDA", severidade: "alta", titulo: "Venda classificada como sem incidência", detalhe: `${ident}: CFOP ${it.cfop} (venda) com cClassTrib ${cls.cClassTrib} — ${cls.nome}.`, evidencia: `<CFOP>${it.cfop}</CFOP> · <cClassTrib>${it.cClassTrib}</cClassTrib>`, esperado: aliq ? xmlEsperado("000", "000001", vBCref, aliq, 0, 0) : undefined, recomendacao: "O fornecedor deixou de destacar IBS/CBS numa operação onerosa — sem destaque não há crédito. Solicitar correção.", valor: vBCref });
        }
        // Alíquotas nominais do ano.
        if (aliq && nota.finNFe !== 4) {
          const esperaZero = cls.indTribRegular;
          const checa: [string, GrupoTrib | null, number | null][] = [["pIBSUF", it.uf, esperaZero ? 0 : aliq.pIBSUF], ["pIBSMun", it.mun, esperaZero ? 0 : aliq.pIBSMun], ["pCBS", it.cbs, esperaZero ? 0 : aliq.pCBS]];
          const errados = checa.filter(([, g, e]) => g && e != null && Math.abs(g.p - e) > 0.00005);
          if (errados.length && (regime === "regular" || regime === "sn_regular")) {
            const testeJanFev = nota.dhEmi >= "2027-01-01" && nota.dhEmi < INICIO_COBRANCA;
            addItem({ regra: "ALIQUOTA_DIVERGENTE", severidade: testeJanFev ? "media" : "alta", titulo: "Alíquota de IBS/CBS diferente da vigente",
              detalhe: `${ident}: alíquotas nominais de ${ano} — CBS ${aliq.pCBS ?? "referência"}%, IBS UF ${aliq.pIBSUF}%, IBS Mun ${aliq.pIBSMun}% (LC 214, arts. 343, 344 e 346).` + (testeJanFev ? " Desde 01/01/2027 o destaque deve usar CBS 10,4% e IBS 0,05% + 0,05% (Comunicado Conjunto RFB/CGIBS de 24/12/2026); como a cobrança só começa em 01/03/2027, o erro ainda não custa dinheiro, mas o emissor precisa ser corrigido antes de março." : ""),
              evidencia: errados.map(([k, g]) => `<${k}>${fx(g!.p, 4)}</${k}>`).join(" "),
              esperado: errados.map(([k, , e]) => `<${k}>${fx(e!, 4)}</${k}>`).join(" "),
              recomendacao: "Destaque a maior gera crédito indevido (risco de glosa); a menor, crédito perdido. Solicitar correção.", valor: vBCref });
          }
        }
        // Redução (gRed) coerente com a tabela oficial.
        const grupos: [string, GrupoTrib | null, number][] = [["IBS UF", it.uf, cls.pRedIBS], ["IBS Mun", it.mun, cls.pRedIBS], ["CBS", it.cbs, cls.pRedCBS]];
        for (const [nome, g, pRedTab] of grupos) {
          if (!g || cls.indTribRegular) continue;
          if (pRedTab > 0 && g.pRed == null && g.p > 0) {
            addItem({ regra: "REDUCAO_NAO_INFORMADA", severidade: "alta", titulo: `Redução de alíquota não aplicada (${nome})`, detalhe: `${ident}: o cClassTrib ${cls.cClassTrib} prevê redução de ${fmt(pRedTab, 0)}%, mas o grupo ${nome} veio sem <gRed>.`, evidencia: `cClassTrib ${cls.cClassTrib} (pRed ${fmt(pRedTab, 2)}%) sem <gRed>`, esperado: `<gRed><pRedAliq>${fx(pRedTab, 4)}</pRedAliq><pAliqEfet>${fx(g.p * (1 - pRedTab / 100), 4)}</pAliqEfet></gRed>`, recomendacao: "Solicitar correção." });
          } else if (g.pRed != null) {
            const efet = g.p * (1 - g.pRed / 100);
            if (Math.abs(g.pRed - pRedTab) > 0.005 || (g.pAliqEfet != null && Math.abs(g.pAliqEfet - efet) > 0.0001)) {
              addItem({ regra: "REDUCAO_INCOERENTE", severidade: "alta", titulo: `Redução de alíquota incoerente (${nome})`, detalhe: `${ident}: tabela oficial manda pRedAliq ${fmt(pRedTab, 2)}% para o cClassTrib ${cls.cClassTrib}; pAliqEfet = alíquota × (1 − pRedAliq/100) (regra UB28).`, evidencia: `<pRedAliq>${fx(g.pRed, 4)}</pRedAliq><pAliqEfet>${fx(g.pAliqEfet || 0, 4)}</pAliqEfet>`, esperado: `<pRedAliq>${fx(pRedTab, 4)}</pRedAliq><pAliqEfet>${fx(g.p * (1 - pRedTab / 100), 4)}</pAliqEfet>`, recomendacao: "Solicitar correção." });
            }
          }
        }
        // Valores = vBC × alíquota efetiva − diferimento − devolução (tolerância de R$ 0,02).
        const valErr = grupos.filter(([, g]) => g && Math.abs(r2((it.vBC * (g.pAliqEfet ?? g.p)) / 100 - g.vDif - g.vDevTrib) - g.v) > 0.02);
        if (valErr.length && !it.temCredPres && !it.temMono) {
          addItem({ regra: "VALOR_DIVERGENTE", severidade: "alta", titulo: "Valor de IBS/CBS não bate com base × alíquota", detalhe: `${ident}: v = vBC × alíquota efetiva/100 − vDif − vDevTrib (NT 2025.002, regras de valor).`, evidencia: valErr.map(([nm, g]) => `${nm}: destacado R$ ${fmt(g!.v)} (vBC ${fmt(it.vBC)} × ${fmt(g!.pAliqEfet ?? g!.p, 4)}%)`).join(" · "), esperado: valErr.map(([nm, g]) => `${nm}: R$ ${fmt(r2((it.vBC * (g!.pAliqEfet ?? g!.p)) / 100 - g!.vDif - g!.vDevTrib))}`).join(" · "), recomendacao: "Solicitar correção do valor destacado." });
        }
        // Base de cálculo pela fórmula oficial (UB16-10 — a SEFAZ ainda não valida).
        if (it.vBC > 0 && Math.abs(it.vBC - it.baseFormula) > 0.02 && !it.temMono) {
          addItem({ regra: "BASE_DIVERGENTE", severidade: "media", titulo: "Base de cálculo de IBS/CBS fora da fórmula oficial",
            detalhe: `${ident}: vBC = vProd + vFrete + vSeg + vOutro + vII − vDesc − vPIS − vCOFINS − vICMS − vICMSUFDest − vFCP − vFCPUFDest − vICMSMono − vISSQN + vIS (NT 2025.002, UB16-10); o ICMS desonerado abatido do preço também sai da base. A SEFAZ ainda não rejeita por essa regra, por isso precisa de auditoria.`,
            evidencia: `<vBC>${fx(it.vBC)}</vBC> · fórmula: R$ ${fmt(it.baseFormula)} (diferença R$ ${fmt(it.vBC - it.baseFormula)})`, esperado: `<vBC>${fx(it.baseFormula)}</vBC>`,
            recomendacao: it.vBC < it.baseFormula ? "Base a menor reduz o crédito destacado. Solicitar correção." : "Base a maior infla o crédito — risco de glosa. Solicitar correção.", valor: r2(it.vBC - it.baseFormula) });
        }
        if (it.uf?.temDif || it.cbs?.temDif) {
          addItem({ regra: "DIFERIMENTO", severidade: "info", titulo: "Operação com diferimento", detalhe: `${ident}: parte do IBS/CBS foi diferida (gDif) — o crédito considera só o valor efetivamente destacado.`, evidencia: `vDif IBS UF ${fmt(it.uf?.vDif || 0)} · vDif CBS ${fmt(it.cbs?.vDif || 0)}`, recomendacao: "Conferir o tratamento do crédito sobre a parcela diferida." });
        }
        if (it.temTribRegular) {
          addItem({ regra: "TRIBUTACAO_REGULAR", severidade: "info", titulo: "Tributação regular informada à parte (gTribRegular)", detalhe: `${ident}: operação com suspensão/ZFM — o valor fica em vTribReg*, sem crédito imediato.`, evidencia: "<gTribRegular>", recomendacao: "Acompanhar a conversão em tributação regular." });
        }
      }
    }
    // Redução esquecida: item tributado integralmente cujo NCM é da cesta básica (Anexo I) ou do Anexo VII.
    if (it.cClassTrib === "000001" && /^(0|1|2[0-4])/.test(it.ncm) && it.ncm.length === 8) {
      const a1 = consultaNcm("200003", it.ncm, ano), a7 = a1 ? false : consultaNcm("200034", it.ncm, ano);
      if (a1 || a7) {
        const c = a1 ? "200003" : "200034";
        const ci = CLASS.get(c)!;
        addItem({ regra: "REDUCAO_ESQUECIDA", severidade: "media", titulo: "Produto com direito a alíquota reduzida tributado integralmente",
          detalhe: `${ident}: a Calculadora oficial confirma o NCM ${it.ncm} no ${a1 ? "Anexo I (Cesta Básica Nacional — alíquota zero)" : "Anexo VII (redução de 60%)"}, mas o fornecedor destacou tributação integral (000001).`,
          evidencia: `<cClassTrib>000001</cClassTrib> · API ncm-aplicavel(${c}, ${it.ncm}) → valido:true`,
          esperado: aliq ? xmlEsperado(ci.cst, c, vBCref, aliq, ci.pRedIBS, ci.pRedCBS) : `<CST>${ci.cst}</CST><cClassTrib>${c}</cClassTrib>`,
          recomendacao: "O preço pode estar embutindo tributo maior que o devido. Renegociar o preço líquido com o fornecedor.", valor: vBCref });
      }
    }

    // ---- Crédito do item ----
    // Item sem o grupo IBS/CBS: a referência usa a redução do anexo em que o NCM se enquadra (confirmado
    // na Calculadora oficial); sem enquadramento confirmado, alíquota cheia.
    let agroSemGrupo = false;
    let reducaoTxt = cls && (pRedIBS || pRedCBS) ? `redução de ${fmt(pRedCBS, 0)}% (cClassTrib ${cls.cClassTrib}${cls.anexo && /^\d{1,2}$/.test(String(cls.anexo)) ? `, Anexo ${romano(Number(cls.anexo))}` : ""})` : "alíquota cheia";
    if (!it.temIBSCBS && !cls && /^\d{8}$/.test(it.ncm)) {
      // Primeiro as classificações que o próprio fornecedor usa nesta nota (ex.: insumo agro → Anexo IX).
      const daNota = nota.itens.map((x) => x.cClassTrib || "").filter((c) => REDUCOES_ANEXO_SEM_GRUPO.includes(c));
      for (const c of [...new Set([...daNota, ...REDUCOES_ANEXO_SEM_GRUPO])]) {
        if (consultaNcm(c, it.ncm, ano) !== true) continue;
        const ci = CLASS.get(c);
        if (!ci) continue;
        pRedIBS = ci.pRedIBS; pRedCBS = ci.pRedCBS;
        agroSemGrupo = c === "200038";
        reducaoTxt = `redução de ${fmt(pRedCBS, 0)}% — Anexo ${romano(Number(ci.anexo))}, NCM confirmado na Calculadora RFB`;
        break;
      }
    }
    if (aliq) {
      const pCBSano = aliq.pCBS ?? CBS_2027_ESTIMADA;
      cred.referencia += (vBCref * (pCBSano * (1 - pRedCBS / 100) + (aliq.pIBSUF + aliq.pIBSMun) * (1 - pRedIBS / 100))) / 100;
    }
    // Fora do crédito 2027 (achados da revisão de 2026-11-24 — inflavam o "Em jogo 2027"):
    //  - CFOP sem compra (remessa/retorno de armazém, industrialização, conserto, comodato, bonificação,
    //    demonstração, transferência): não há crédito a tomar;
    //  - devolução (finNFe 4): estorno, não compra de fornecedor;
    //  - combustível monofásico (cProdANP/CST 620): IBS/CBS ad rem, crédito vem pelo grupo monofásico;
    //  - nota de fornecedor regular SEM o grupo emitida antes de 03/08/2026 (grupo ainda não obrigatório);
    //  - fornecedor não identificado (sem CRT) e produtor rural pessoa física.
    const opItem = classificarOperacao(it.cfop, nota.natOp, nota.finNFe, nota.visao);
    const semCompraOp = !opItem.onerosa; // remessa, transferência, parceria, devolução, bonificação, ajuste
    const semCompra = semCompraOp || CFOP_NAO_ONEROSO.test(it.cfop) || nota.finNFe === 4 || it.combustivelMono || /^62/.test(it.cst || "");
    // Insumo agropecuário/aquícola do Anexo IX (fertilizante, semente, defensivo, ração…) vendido por fornecedor do
    // regime regular: o IBS/CBS é DIFERIDO (LC 214, art. 138, §2º — cClassTrib 515001) e operação diferida não dá
    // crédito ao adquirente (art. 49). Não há crédito a tomar nem "crédito em jogo" — pedido do usuário 2026-11-30.
    const insumoAgro = cls?.cClassTrib === "515001" || cls?.cClassTrib === "200038" || agroSemGrupo;
    const agroForRegular = insumoAgro && !semCompra && (regime === "regular" || regime === "sn_regular");
    // O diferimento depende também do COMPRADOR (art. 138, §2º, I): só regime regular ("a") ou produtor rural não
    // contribuinte ("b"). Comprador do Simples/MEI: não há diferimento — a venda é tributada (redução de 60%).
    const diferidoAgro = agroForRegular && adquirente !== "outro";
    if (agroForRegular && adquirente === "outro" && it.cClassTrib === "515001") {
      add({ regra: "INSUMO_AGRO_DIFERIMENTO_INDEVIDO", severidade: "media", nItem: it.nItem, produto: it.xProd, ncm: it.ncm, cfop: it.cfop,
        titulo: "Diferimento de insumo agropecuário aplicado a comprador fora do regime regular",
        detalhe: `${ident}: o fornecedor emitiu com diferimento (cClassTrib 515001), mas o diferimento do art. 138, §2º, da LC 214 só vale quando o comprador é contribuinte do regime regular ou produtor rural não contribuinte. Para comprador do Simples Nacional ou MEI, a venda é tributada com a redução de 60% (cClassTrib 200038).`,
        evidencia: `<cClassTrib>515001</cClassTrib> em venda para comprador fora do regime regular`,
        esperado: "<CST>200</CST><cClassTrib>200038</cClassTrib> com a redução de 60% (LC 214, art. 138, caput)",
        recomendacao: "Avisar o fornecedor para emitir com a tributação reduzida (200038) em vez do diferimento.", valor: vBCref });
    }
    if (diferidoAgro) {
      cred.baseDiferidaAgro += vBCref;
      const tributou = (it.uf?.v || 0) + (it.mun?.v || 0) + (it.cbs?.v || 0) > 0;
      add({ regra: tributou ? "INSUMO_AGRO_SEM_DIFERIMENTO" : "INSUMO_AGRO_DIFERIDO", severidade: "info", nItem: it.nItem, produto: it.xProd, ncm: it.ncm, cfop: it.cfop,
        titulo: tributou ? "Insumo agropecuário tributado sem o diferimento" : "Insumo agropecuário com diferimento — sem crédito a tomar",
        detalhe: tributou
          ? `${ident}: insumo do Anexo IX vendido por fornecedor do regime regular foi tributado (redução de 60%) em vez de sair com diferimento (cClassTrib 515001 — LC 214, art. 138, §2º). O imposto cobrado vira crédito, mas pesa no caixa sem necessidade.`
          : adquirente === "produtor_nao_contribuinte"
          ? `${ident}: insumo agropecuário do Anexo IX comprado de fornecedor do regime regular por produtor rural não contribuinte — o IBS/CBS fica diferido (LC 214, art. 138, §2º, I, "b"), na parcela usada na produção vendida a quem tem direito ao crédito presumido (art. 168). O fornecedor não cobra o imposto nessa venda. Não entra no crédito em jogo.`
          : `${ident}: insumo agropecuário do Anexo IX comprado de fornecedor do regime regular — o IBS/CBS fica diferido (LC 214, art. 138, §2º, I, "a": vale para comprador do regime regular, inclusive indústria, e não só para produtor rural). O fornecedor não cobra o imposto nessa venda, então não há crédito a tomar nem a perder. Não entra no crédito em jogo.`,
        evidencia: `<NCM>${it.ncm}</NCM> · ${it.cClassTrib ? `<cClassTrib>${it.cClassTrib}</cClassTrib>` : "sem o grupo IBSCBS (NCM do Anexo IX confirmado na Calculadora RFB)"}`,
        recomendacao: tributou ? "Pedir ao fornecedor a emissão com diferimento (CST 515 / cClassTrib 515001) nas próximas notas." : "Nada a cobrar do fornecedor quanto ao crédito; conferir apenas se o grupo com CST 515 / cClassTrib 515001 vem informado.", valor: vBCref });
    }
    const antesObrigacao = (regime === "regular" || regime === "sn_regular") && !it.temIBSCBS && nota.dhEmi < INICIO_OBRIGACAO_REGULAR;
    const foraCredito27 = regime === "pf" || regime === "desconhecido" || semCompra || antesObrigacao || diferidoAgro;
    const ref27 = foraCredito27 ? 0 : (vBCref * (CBS_2027_ESTIMADA * (1 - pRedCBS / 100) + 0.1 * (1 - pRedIBS / 100))) / 100;
    cred.referencia2027 += ref27;
    let aprov = 0, aprov27 = 0;
    if (regime === "regular" || regime === "sn_regular") {
      aprov = (it.uf?.v || 0) + (it.mun?.v || 0) + (it.cbs?.v || 0);
      // Simples que destacou por fora SEM informar o regime: o crédito fica EM JOGO até a confirmação — sem a
      // opção formal pelo regime regular, o crédito do adquirente é limitado ao pago no DAS (decisão 2026-11-30).
      aprov27 = regimeAConfirmar ? 0 : it.temIBSCBS ? ref27 : 0; // emitindo certo, toma o crédito integral
    } else if (regime === "sn_dentro" && it.sn) {
      aprov = it.sn.vIBSSN + it.sn.vCBSSN;
      aprov27 = foraCredito27 ? 0 : Math.min(ref27, (vBCref * (it.sn.pIBSSN + it.sn.pCBSSN)) / 100);
    }
    // Classificação que veda o crédito do adquirente (lista oficial: indicaApropriacaoCreditoAdquirente).
    if (cls && aprov > 0 && (cls.creditoAdquirenteCbs === false || cls.creditoAdquirenteIbs === false)) {
      const vedado = (cls.creditoAdquirenteCbs === false ? it.cbs?.v || 0 : 0) + (cls.creditoAdquirenteIbs === false ? (it.uf?.v || 0) + (it.mun?.v || 0) : 0);
      if (vedado > 0) {
        add({ regra: "CREDITO_VEDADO", severidade: "info", nItem: it.nItem, titulo: "Classificação sem direito a crédito pelo adquirente", detalhe: `${ident}: pela lista oficial, o cClassTrib ${cls.cClassTrib} não permite apropriação de crédito pelo adquirente.`, evidencia: `<cClassTrib>${it.cClassTrib}</cClassTrib> · destacado R$ ${fmt(vedado)}`, recomendacao: "Não tomar crédito destes valores.", valor: vedado });
        aprov -= vedado;
      }
    }
    // Doação recebida com CBS destacada: o destaque não gera crédito para quem recebe (Decreto 12.955/2026,
    // art. 6º, §6º, incluído pelo Decreto 13.194, de 02/12/2026). Vale para a CBS — o decreto regulamenta só
    // ela; o IBS destacado segue como estava até o CGIBS editar regra equivalente.
    let cbsDoacaoSemCredito = 0;
    const ehDoacao = /DOAC(AO|OES)/.test(nota.natOp.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase());
    if (nota.visao !== "emitente" && ehDoacao && aprov > 0 && regime !== "sn_dentro" && (it.cbs?.v || 0) > 0 && !(cls && cls.creditoAdquirenteCbs === false)) {
      cbsDoacaoSemCredito = Math.min(aprov, it.cbs?.v || 0);
      add({ regra: "DOACAO_SEM_CREDITO", severidade: "info", nItem: it.nItem, produto: it.xProd, ncm: it.ncm, cfop: it.cfop,
        titulo: "Doação com CBS destacada não gera crédito",
        detalhe: `${ident}: a nota é de doação e veio com CBS destacada. O destaque não dá crédito a quem recebe a doação (regulamento da CBS, Decreto 12.955/2026, art. 6º, §6º, incluído pelo Decreto 13.194/2026).`,
        evidencia: `natureza da operação "${nota.natOp}" · CBS destacada R$ ${fmt(cbsDoacaoSemCredito)}`,
        recomendacao: "Não tomar crédito da CBS desta nota.", valor: cbsDoacaoSemCredito });
      aprov -= cbsDoacaoSemCredito;
    }
    if (altaNoItem && aprov > 0) cred.risco += aprov;
    else cred.aproveitavel += aprov;
    // Parcela só de CBS do mesmo crédito: o RAD (DARF na Receita) recolhe a CBS da nota, não o IBS — a aba RAD
    // mostrava IBS+CBS com rótulo de CBS (reavaliação do módulo, 2026-11-30).
    const cbsItem = aprov > 0 ? Math.min(aprov, regime === "sn_dentro" && it.sn ? it.sn.vCBSSN : cbsDoacaoSemCredito > 0 || (cls && cls.creditoAdquirenteCbs === false) ? 0 : it.cbs?.v || 0) : 0;
    if (altaNoItem && aprov > 0) cred.cbsRisco += cbsItem;
    else cred.cbsAproveitavel += cbsItem;
    cred.aproveitavel2027 += aprov27;
    if (!foraCredito27) {
      const situacao = regimeAConfirmar ? "sn_a_confirmar" : regime === "regular" || regime === "sn_regular" ? (it.temIBSCBS ? "com_destaque" : "sem_destaque") : regime === "sn_dentro" && it.sn ? "sn_dentro" : "sem_credito";
      memoria2027.push({ situacao, reducao: reducaoTxt, base: vBCref, aliq: CBS_2027_ESTIMADA * (1 - pRedCBS / 100) + 0.1 * (1 - pRedIBS / 100), ref: ref27, aprov: aprov27 });
    }
    const refAno = aliq && regime !== "pf" && !diferidoAgro && !semCompraOp ? (vBCref * ((aliq.pCBS ?? CBS_2027_ESTIMADA) * (1 - pRedCBS / 100) + (aliq.pIBSUF + aliq.pIBSMun) * (1 - pRedIBS / 100))) / 100 : 0;
    const perda = Math.max(0, refAno - aprov);
    // "Deveria ser destacado" (tabela de RAD): o IBS/CBS que o fornecedor deveria ter destacado nesta operação pelas
    // regras do ano da emissão, sem projeção. Regime regular: base oficial (UB16-10) × alíquotas do ano com a redução
    // da classificação, menos diferimento/devolução de tributo informados. Zero quando a operação não tem incidência
    // (remessa, transferência, comodato, não contribuinte), quando a tributação vai à parte (gTribRegular) ou quando a
    // nota sem o grupo é anterior à obrigação (03/08/2026). Simples no DAS: base × alíquotas do Simples declaradas no
    // gTribSN. MEI: zero. Devolução, monofásico e fornecedor sem regime de IBS/CBS identificado: não dá para afirmar.
    // Cada tributo (IBS UF, IBS Mun, CBS) arredondado em centavos, como o fornecedor tem de emitir: assim a nota certa
    // bate no centavo. A conferência é item a item e tributo a tributo, sem folga: os itens contados como divergentes
    // explicam toda a diferença mostrada na tela (com folga de 1 centavo, base errada em item pequeno sumia da contagem).
    // Item com a MESMA base e cada tributo a menos de 1 centavo do valor exato é só arredondamento do fornecedor
    // (trunca, ou leva o meio centavo para baixo/par): conta à parte, para a tela não tratar como erro de cálculo.
    // O diferimento é um percentual do imposto: quando a base da nota difere da base certa, o valor diferido
    // acompanha a base (senão um item 100% diferido com base a menor apareceria com imposto "devido" e não pago).
    const exato = (base: number, p: number, pRed: number, g: GrupoTrib | null) => Math.max(0, (base * p * (1 - pRed / 100)) / 100 - (g ? g.vDif * (it.vBC > 0 && base > 0 ? base / it.vBC : 1) + g.vDevTrib : 0));
    // [IBS UF, IBS Mun, CBS]: valor exato pela regra (sem arredondar) e o que foi destacado, tributo a tributo.
    let exatoTrib: number[] | null = null;
    let destTrib = [it.uf?.v || 0, it.mun?.v || 0, it.cbs?.v || 0];
    let mesmaBase = true;
    if (regime === "regular" || regime === "sn_regular") {
      const base = it.baseFormula > 0 ? it.baseFormula : vBCref;
      const pCBSano = aliq ? aliq.pCBS ?? CBS_2027_ESTIMADA : 0;
      mesmaBase = Math.abs(it.vBC - base) < 0.01;
      if (nota.finNFe === 4 || it.combustivelMono || it.temMono || /^62/.test(it.cst || "") || !aliq) exatoTrib = null;
      // CST 410 (sem incidência): certo só fora de venda ou para não contribuinte; numa venda deveria ser a alíquota cheia
      else if (cls && cls.cst === "410") exatoTrib = CFOP_VENDA.test(it.cfop) && !CCLASSTRIB_NAO_CONTRIBUINTE.has(cls.cClassTrib) ? [exato(base, aliq.pIBSUF, 0, null), exato(base, aliq.pIBSMun, 0, null), exato(base, pCBSano, 0, null)] : [0, 0, 0];
      else if (CFOP_NAO_ONEROSO.test(it.cfop) || cls?.indTribRegular || (!it.temIBSCBS && nota.dhEmi < INICIO_OBRIGACAO_REGULAR)) exatoTrib = [0, 0, 0];
      else exatoTrib = [exato(base, aliq.pIBSUF, pRedIBS, it.uf), exato(base, aliq.pIBSMun, pRedIBS, it.mun), exato(base, pCBSano, pRedCBS, it.cbs)];
    } else if (regime === "sn_dentro" && it.sn) {
      exatoTrib = [(vBCref * it.sn.pIBSSN) / 100, 0, (vBCref * it.sn.pCBSSN) / 100];
      destTrib = [it.sn.vIBSSN, 0, it.sn.vCBSSN];
    } else if (regime === "mei") exatoTrib = [0, 0, 0];
    const destacadoItem = destTrib[0] + destTrib[1] + destTrib[2];
    if (exatoTrib === null) { cred.devidoIndefinido++; cred.destacadoSemRegra += destacadoItem; }
    else {
      const devidoTrib = exatoTrib.map(r2);
      cred.devido += devidoTrib[0] + devidoTrib[1] + devidoTrib[2];
      cred.destacadoConferido += destacadoItem;
      // O "devido" deste item é o do CÁLCULO OFICIAL quando a classificação já foi conferida na Calculadora da
      // Receita (mesma alíquota, mesma redução, mesmo valor no centavo) e a base é a da fórmula oficial.
      if (it.temIBSCBS && it.cClassTrib && (regime === "regular" || regime === "sn_regular")) {
        const sit = consultaCalculo(ano, it.cClassTrib);
        if (sit === "ok" || sit === "ajustada") { cred.itensCalculoOficial++; cred.devidoOficial += devidoTrib[0] + devidoTrib[1] + devidoTrib[2]; }
        else cred.itensCalculoPendente++;
      }
      if (devidoTrib.some((d, k) => Math.abs(d - destTrib[k]) > 0.005)) {
        cred.itensDivergentes++;
        const soArredondamento = mesmaBase && exatoTrib.every((e, k) => Math.abs(destTrib[k] - e) < 0.01 - 1e-6);
        if (soArredondamento) cred.itensArredondamento++;
        // Fornecedor que DESTACA, mas MENOS do que a regra manda (base de cálculo menor, alíquota a menor…): o
        // adquirente toma menos crédito do que teria direito. Não é "crédito em jogo" por regime nem "em risco"
        // (pedido 2026-11-30: esse valor não aparecia em coluna nenhuma). Valor no ano da nota e, na mesma
        // proporção, com as alíquotas de 2027 sobre a base certa do item.
        const devidoItem = devidoTrib[0] + devidoTrib[1] + devidoTrib[2];
        if (!soArredondamento && it.temIBSCBS && devidoItem - destacadoItem > 0.005 && !foraCredito27) {
          cred.destacadoMenor += devidoItem - destacadoItem;
          const base27 = it.baseFormula > 0 ? it.baseFormula : vBCref;
          cred.destacadoMenor2027 += ((base27 * (CBS_2027_ESTIMADA * (1 - pRedCBS / 100) + 0.1 * (1 - pRedIBS / 100))) / 100) * ((devidoItem - destacadoItem) / devidoItem);
        }
      }
    }
    // "Crédito não aproveitado (falta de destaque)": só a COMPRA de fornecedor do regime regular que veio
    // SEM o grupo IBS/CBS. Antes entrava também nota com o grupo certo e imposto zero por lei (CST 410 não
    // incidência, 515 diferimento…) e operação que nem é compra (retorno de comodato, transferência,
    // remessa).
    if (regime === "regular" || regime === "sn_regular") { if (!it.temIBSCBS && !foraCredito27) { cred.perdaErro += perda; cred.perdaErro2027 += Math.max(0, ref27 - aprov27); } }
    else cred.perdaEstrutural += perda;
    const novos = achados.slice(antes).filter((a) => a.severidade === "alta" || a.severidade === "media");
    if (!novos.length) itensConformes++;
  }
  for (const k of Object.keys(cred) as (keyof typeof cred)[]) cred[k] = r2(cred[k]);
  return { nota, regime, regimeAConfirmar, achados, credito: cred, memoria2027, itensConformes, valorOneroso: resumoOp.valorOneroso, natureza: resumoOp.natureza, naturezas: resumoOp.naturezas, icmsDiferido: resumoOp.diferido };
}

// Pares (cClassTrib, NCM) que a auditoria precisa validar na API oficial.
// NCMs fora da lista vigente que precisam de confirmação na data da emissão.
export function ncmsParaConfirmarVigencia(notas: NotaRT[]): { ncm: string; data: string }[] {
  const out = new Map<string, { ncm: string; data: string }>();
  for (const nota of notas) for (const it of nota.itens) {
    if (/^\d{8}$/.test(it.ncm) && it.ncm !== "00000000" && !NCM_VIGENTES.has(it.ncm)) out.set(`${it.ncm}|${nota.dhEmi}`, { ncm: it.ncm, data: nota.dhEmi });
  }
  return [...out.values()];
}
// Raiz da API da Calculadora (RFB/CGIBS). Configurável por REFORMA_API_RAIZ: o ambiente beta foi fechado em
// 14/12/2026 para a entrada em produção (jan/2027) e, fechado, devolve a página HTML do "Portal RTC" com HTTP 200.
const API_CALC_RAIZ = (process.env.REFORMA_API_RAIZ || "https://consumo.tributos.gov.br/servico/calcular-tributos-consumo/api/calculadora").replace(/\/+$/, "");
const API_CALCULADORA = `${API_CALC_RAIZ}/dados-abertos`;
// Só aceita JSON: HTML com 200 (portal fora do ar/manutenção) NUNCA pode virar "válido"/"vigente".
async function jsonOficial(r: Response, onde: string): Promise<any> {
  const tipo = String(r.headers.get("content-type") || "");
  if (!/json/i.test(tipo)) throw new Error(`Calculadora RFB fora do ar (devolveu ${tipo.split(";")[0] || "conteúdo"} em vez de dados em ${onde}) — mantidas as regras atuais; o robô tenta de novo sozinho`);
  return r.json();
}
export async function consultarNcmVigenteNaDataApi(ncm: string, data: string): Promise<boolean> {
  const resp = await fetch(`${API_CALCULADORA}/ncm?ncm=${encodeURIComponent(ncm)}&data=${encodeURIComponent(data)}`, { signal: AbortSignal.timeout(20_000), headers: { Accept: "application/json" } });
  if (resp.status === 404) return false;
  if (!resp.ok) throw new Error(`Calculadora RFB respondeu HTTP ${resp.status}`);
  await jsonOficial(resp, "ncm");
  return true;
}
// Listas oficiais completas (atualização a cada 15 dias).
export async function baixarTabelasOficiaisApi(data: string) {
  const get = async (u: string) => { const r = await fetch(`${API_CALCULADORA}/${u}`, { signal: AbortSignal.timeout(90_000), headers: { Accept: "application/json" } }); if (!r.ok) throw new Error(`${u}: HTTP ${r.status}`); return jsonOficial(r, u.split("?")[0]); };
  const [ncms, classes, situacoes] = await Promise.all([get(`ncm/vigentes?data=${data}`), get(`classificacoes-tributarias/cbs-ibs?data=${data}`), get(`situacoes-tributarias/cbs-ibs?data=${data}&siglaDfe=NF-e`)]);
  return { data, ncms, classes, situacoes };
}
export function paresParaValidar(notas: NotaRT[]): { cClassTrib: string; ncm: string; ano: number }[] {
  const out = new Map<string, { cClassTrib: string; ncm: string; ano: number }>();
  const put = (c: string, ncm: string, ano: number) => out.set(`${c}|${ncm}|${ano}`, { cClassTrib: c, ncm, ano });
  for (const nota of notas) {
    const ano = Number(nota.dhEmi.slice(0, 4)) || new Date().getFullYear();
    for (const it of nota.itens) {
      if (!it.ncm || it.ncm.length !== 8) continue;
      const cls = it.cClassTrib ? CLASS.get(it.cClassTrib) : null;
      if (cls?.anexo) put(cls.cClassTrib, it.ncm, ano);
      if (it.cClassTrib === "000001" && /^(0|1|2[0-4])/.test(it.ncm)) { put("200003", it.ncm, ano); put("200034", it.ncm, ano); }
      if (!it.temIBSCBS && !it.cClassTrib) for (const c of REDUCOES_ANEXO_SEM_GRUPO) put(c, it.ncm, ano);
    }
  }
  return [...out.values()];
}

// Consulta oficial: Calculadora de Tributos (RFB/CGIBS), pública e sem autenticação.
export async function consultarNcmAplicavelApi(cClassTrib: string, ncm: string, ano: number): Promise<boolean> {
  const hoje = new Date().toISOString().slice(0, 10);
  const data = `${ano}-12-31` < hoje ? `${ano}-12-31` : hoje;
  const url = `${API_CALCULADORA}/classificacoes-tributarias/ncm-aplicavel?cClassTrib=${encodeURIComponent(cClassTrib)}&ncm=${encodeURIComponent(ncm)}&dataOcorrenciaFatoGerador=${data}`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { Accept: "application/json" } });
  if (!resp.ok) throw new Error(`Calculadora RFB respondeu HTTP ${resp.status}`);
  const j: any = await jsonOficial(resp, "ncm-aplicavel");
  if (typeof j?.valido !== "boolean") throw new Error("Resposta inesperada da Calculadora RFB");
  return j.valido;
}

// ---- "Por que está adequado" ----
// Explicação, classificação e base legal de um item SEM pendência (pedido do usuário 2026-11-30: quando
// estiver adequado, mostrar a explicação, o embasamento legal e a classificação, se houver). A base legal
// da classificação vem do campo artigoLC da tabela oficial (IT 2025.002); o resto são as mesmas normas já
// usadas nas regras da auditoria (nada citado aqui que a auditoria não aplique).
export interface ConformidadeItem { operacao: string; cfop: string; onerosa: boolean; cst: string | null; cClassTrib: string | null; classificacao: string | null; explicacao: string; baseLegal: string[] }
export function conformidadeItem(nota: NotaRT, it: ItemRT, regime: RegimeFornecedor): ConformidadeItem {
  const op = classificarOperacao(it.cfop, nota.natOp, nota.finNFe, nota.visao);
  const cls = it.cClassTrib ? CLASS.get(it.cClassTrib) || null : null;
  const base: string[] = [];
  const partes: string[] = [];
  const lado = nota.visao === "emitente" ? "venda" : "compra";
  // 1) A operação, pelo CFOP.
  if (op.onerosa) partes.push(`Operação onerosa (${op.rotulo.toLowerCase()}, CFOP ${it.cfop}): entra no valor de ${lado}s.`);
  else {
    partes.push(`Operação sem contraprestação (${op.rotulo.split(" (")[0].toLowerCase()}, CFOP ${it.cfop}${nota.natOp ? ` — "${nota.natOp}"` : ""}): não é ${lado}, por isso não entra no valor de ${lado}s nem no crédito.`);
    if (op.natureza === "transferencia") base.push("LC 214/2025, art. 6º, II — não incidência na transferência entre estabelecimentos do mesmo contribuinte");
    else if (op.natureza === "devolucao") base.push("NF-e de devolução (finNFe 4 / CFOP de devolução): anula a operação original, não é nova compra");
    else base.push("LC 214/2025, art. 4º — o IBS e a CBS incidem sobre operações onerosas com bens ou serviços");
  }
  // 2) A classificação tributária informada (ou por que não precisa informar).
  if (it.temIBSCBS && cls) {
    const red = !cls.indTribRegular && (cls.pRedIBS || cls.pRedCBS) ? ` com redução de ${fmt(cls.pRedCBS, 0)}% na alíquota` : it.cst === "000" ? " pela alíquota padrão, sem redução" : "";
    const destacado = (it.uf?.v || 0) + (it.mun?.v || 0) + (it.cbs?.v || 0) + (it.sn ? it.sn.vIBSSN + it.sn.vCBSSN : 0);
    const confere = destacado > 0 ? "A base de cálculo, a alíquota e o valor destacado conferem com a regra oficial" : "Não há IBS/CBS a destacar nesta classificação, e a nota foi emitida assim";
    partes.push(`Classificação informada: CST ${it.cst} / cClassTrib ${it.cClassTrib} — ${String(cls.nome).replace(/\.\s*$/, "")}${red}. ${confere}${/^\d{8}$/.test(it.ncm) && it.ncm !== "00000000" ? `; o NCM ${it.ncm} está vigente` : ""}.`);
    if (cls.artigoLC) {
      // A base legal da própria classificação substitui a genérica do art. 4º (evita repetir o mesmo artigo).
      const gen = base.findIndex((b) => b.startsWith("LC 214/2025, art. 4º"));
      if (gen >= 0 && /^Art\. 4º/.test(cls.artigoLC)) base.splice(gen, 1);
      base.push(`LC 214/2025, ${cls.artigoLC} (base legal do cClassTrib ${it.cClassTrib} na tabela oficial)`);
    } else base.push("LC 214/2025, art. 4º — tributação integral das operações onerosas");
    base.push("IT 2025.002 — Tabela de Classificação Tributária do IBS e da CBS (CST × cClassTrib)");
    base.push("NT 2025.002-RTC — grupo IBSCBS: base de cálculo (UB16-10), alíquotas e valores");
    if (it.cClassTrib === "515001") base.push("LC 214/2025, art. 49 — operação com diferimento não gera crédito ao adquirente");
  } else if (!it.temIBSCBS) {
    if (regime === "mei") { partes.push("Fornecedor MEI: não informa o grupo IBS/CBS e a compra não gera crédito."); base.push("NT 2026.005 — Simples Nacional e MEI no documento fiscal"); }
    else if (regime === "pf") { partes.push("Fornecedor produtor rural pessoa física não contribuinte: não destaca IBS/CBS. O adquirente do regime regular tem direito a crédito presumido."); base.push("LC 214/2025, art. 164 (produtor rural não contribuinte) e art. 168 (crédito presumido do adquirente)"); }
    else if (regime === "sn_dentro" || regime === "sn_indefinido") { partes.push("Fornecedor do Simples Nacional com IBS/CBS recolhidos dentro do DAS: não há destaque por fora, e o crédito fica limitado ao valor pago no Simples."); base.push("LC 214/2025, art. 47, § 9º"); base.push("NT 2026.005 — Simples Nacional no documento fiscal (tpRegimeIBSCBS / gTribSN)"); }
    else if (grupoDispensado(nota, it)) { partes.push(`Grupo IBS/CBS dispensado neste documento (${nota.finNFe === 4 ? "nota de devolução" : nota.finNFe === 2 ? "nota complementar" : "combustível em regime monofásico"}).`); base.push("NT 2025.002-RTC, regra UB12-10 — exceções à obrigatoriedade do grupo IBSCBS"); }
    else if (nota.dhEmi < INICIO_OBRIGACAO_REGULAR) { partes.push("Nota emitida antes de 03/08/2026, quando o grupo IBS/CBS ainda não era obrigatório para o regime regular."); base.push("Ato Conjunto RFB/CGIBS nº 4/2026 — obrigatoriedade do grupo IBSCBS a partir de 03/08/2026"); }
  }
  return { operacao: op.rotulo, cfop: it.cfop, onerosa: op.onerosa, cst: it.cst, cClassTrib: it.cClassTrib, classificacao: cls ? cls.nome : null, explicacao: partes.join(" "), baseLegal: [...new Set(base)] };
}

// ---- Robô de regras: versão da base da Receita, alíquotas oficiais e conferência do NOSSO cálculo ----
// Tudo na API pública da Calculadora de Tributos (RFB/CGIBS), sem autenticação. Pedido do usuário (2026-11-30):
// os robôs devem buscar sozinhos as regras novas e o cálculo do sistema tem que bater com o da Receita.
async function getOficial(caminho: string): Promise<any | null> {
  const r = await fetch(`${API_CALC_RAIZ}/${caminho}`, { signal: AbortSignal.timeout(25_000), headers: { Accept: "application/json" } });
  if (r.status === 404) return null; // "não encontrada" (ex.: alíquota de 2027 ainda não publicada)
  if (!r.ok) throw new Error(`Calculadora RFB respondeu HTTP ${r.status} em ${caminho.split("?")[0]}`);
  return jsonOficial(r, caminho.split("?")[0]);
}
// Versão da base de regras da Calculadora (muda quando a Receita publica regra nova).
export async function consultarVersaoRegrasApi(): Promise<{ versaoDb: string; dataVersaoDb: string; descricao: string; versaoApp: string }> {
  const j = await getOficial("dados-abertos/versao");
  if (!j?.versaoDb) throw new Error("Resposta inesperada da Calculadora RFB (versão)");
  return { versaoDb: String(j.versaoDb), dataVersaoDb: String(j.dataVersaoDb || ""), descricao: String(j.descricaoVersaoDb || ""), versaoApp: String(j.versaoApp || "") };
}
// Alíquotas de referência numa data: CBS (União), IBS estadual e IBS municipal. null = ainda não publicada.
export async function consultarAliquotasApi(data: string, codigoUf: number | null, codigoMunicipio: string | null): Promise<{ pCBS: number | null; pIBSUF: number | null; pIBSMun: number | null }> {
  const num = (j: any) => (j && typeof j.aliquotaReferencia === "number" ? j.aliquotaReferencia : null);
  const [u, e, m] = await Promise.all([
    getOficial(`dados-abertos/aliquota-uniao?data=${data}`),
    codigoUf ? getOficial(`dados-abertos/aliquota-uf?codigoUf=${codigoUf}&data=${data}`) : Promise.resolve(null),
    codigoMunicipio ? getOficial(`dados-abertos/aliquota-municipio?codigoMunicipio=${codigoMunicipio}&data=${data}`) : Promise.resolve(null),
  ]);
  return { pCBS: num(u), pIBSUF: num(e), pIBSMun: num(m) };
}
export interface CalculoOficial { vCBS: number; vIBSUF: number; vIBSMun: number; pCBS: number; pIBSUF: number; pIBSMun: number; pRedCBS: number; pRedIBS: number; memoria: string }
// Cálculo OFICIAL de um item (POST regime-geral). erro = a Calculadora recusou (ex.: NCM não vinculada à
// classificação) — devolvido como texto, não como exceção, porque também é um resultado da conferência.
export async function calcularOficialApi(p: { data: string; uf: string; municipio: string; ncm: string; cst: string; cClassTrib: string; base: number }): Promise<{ ok: true; calc: CalculoOficial } | { ok: false; erro: string }> {
  const corpo = { id: "conferencia", versao: "1.0.0", dataHoraEmissao: `${p.data}T12:00:00-03:00`, municipio: Number(p.municipio), uf: p.uf,
    itens: [{ numero: 1, ncm: p.ncm, quantidade: 1, unidade: "UN", cst: p.cst, baseCalculo: p.base, cClassTrib: p.cClassTrib }] };
  const r = await fetch(`${API_CALC_RAIZ}/regime-geral`, { method: "POST", signal: AbortSignal.timeout(30_000), headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(corpo) });
  const j: any = await r.json().catch(() => null);
  if (r.status === 400 || r.status === 422) return { ok: false, erro: String(j?.detail || j?.title || `HTTP ${r.status}`) };
  if (!r.ok || !j?.objetos?.[0]) throw new Error(`Calculadora RFB respondeu HTTP ${r.status} no cálculo`);
  const g = j.objetos[0]?.tribCalc?.IBSCBS?.gIBSCBS || {};
  const mem = j.objetos[0]?.tribCalc?.IBSCBS?.memoriaCalculo || {};
  return { ok: true, calc: {
    vCBS: n(g.gCBS?.vCBS), vIBSUF: n(g.gIBSUF?.vIBSUF), vIBSMun: n(g.gIBSMun?.vIBSMun),
    pCBS: n(g.gCBS?.pCBS), pIBSUF: n(g.gIBSUF?.pIBSUF), pIBSMun: n(g.gIBSMun?.pIBSMun),
    pRedCBS: n(g.gCBS?.gRed?.pRedAliq), pRedIBS: n(g.gIBSUF?.gRed?.pRedAliq), memoria: String(mem.cbs || ""),
  } };
}
// O que o NOSSO motor considera devido para a mesma classificação e base (mesma conta do "Deveria ser
// destacado"). null = classificação sem regra de valor no motor (regime próprio: monofásico, tributação regular…).
export function calcularInterno(cClassTrib: string, ano: number, base: number): { vCBS: number; vIBSUF: number; vIBSMun: number; pRedCBS: number; pRedIBS: number } | null {
  const cls = CLASS.get(cClassTrib), aliq = aliquotasAno(ano);
  if (!cls || !aliq || aliq.pCBS == null || cls.indTribRegular || cls.indMono || /^62/.test(cls.cst)) return null;
  const semImposto = cls.cst === "410" || cls.cst === "510" || cls.cst === "515" || cls.cst === "400" || cls.cst === "550";
  const v = (p: number, red: number) => (semImposto ? 0 : r2((base * p * (1 - red / 100)) / 100));
  return { vCBS: v(aliq.pCBS, cls.pRedCBS), vIBSUF: v(aliq.pIBSUF, cls.pRedIBS), vIBSMun: v(aliq.pIBSMun, cls.pRedIBS), pRedCBS: cls.pRedCBS, pRedIBS: cls.pRedIBS };
}
// "Aprende" com a Calculadora: quando a redução oficial de uma classificação difere da nossa tabela, passa a
// valer a oficial (a Receita é a referência). Devolve o texto da mudança, ou null se já estava igual.
export function ajustarReducaoOficial(cClassTrib: string, pRedIBS: number, pRedCBS: number): string | null {
  const cls = CLASS.get(cClassTrib);
  if (!cls || (cls.pRedIBS === pRedIBS && cls.pRedCBS === pRedCBS)) return null;
  const txt = `cClassTrib ${cClassTrib}: redução ajustada pela Calculadora oficial — CBS ${cls.pRedCBS}% → ${pRedCBS}%, IBS ${cls.pRedIBS}% → ${pRedIBS}%`;
  cls.pRedIBS = pRedIBS; cls.pRedCBS = pRedCBS;
  return txt;
}
// Classificações (com um NCM de exemplo) que aparecem nas notas — o que o robô confere na Calculadora.
export function classificacoesParaConferir(notas: NotaRT[]): { ano: number; cst: string; cClassTrib: string; ncm: string; uf: string; municipio: string }[] {
  const out = new Map<string, { ano: number; cst: string; cClassTrib: string; ncm: string; uf: string; municipio: string }>();
  for (const nota of notas) {
    const ano = Number(nota.dhEmi.slice(0, 4));
    if (!nota.destUF || !/^\d{7}$/.test(nota.destMun || "")) continue;
    for (const it of nota.itens) {
      if (!it.temIBSCBS || !it.cClassTrib || !it.cst || !/^\d{8}$/.test(it.ncm)) continue;
      const k = `${ano}|${it.cClassTrib}`;
      if (!out.has(k)) out.set(k, { ano, cst: it.cst, cClassTrib: it.cClassTrib, ncm: it.ncm, uf: nota.destUF, municipio: nota.destMun! });
    }
  }
  return [...out.values()];
}
