// Conciliação de FORNECEDORES: Balancete (PDF do Domínio) × planilha de contas a pagar do financeiro do
// cliente (Excel) × Razão analítico (PDF do Domínio, opcional).
//
//   1) lerBalancete(pdf)  — contas pelo texto com COORDENADAS (pdf-parse/pdf.js), como em dominio-comparativo.ts.
//   2) lerPlanilhaFinanceiro(xls) — títulos (Nº Doc, Faturamento, Vencimento, Credor/Devedor, Baixa, Saída...).
//   3) lerRazao(pdf) — lançamentos por conta (data, número, histórico, débito, crédito).
//   4) conciliarFornecedores(...) — saldo atual de cada conta de fornecedor × o que a planilha tem em aberto
//      NA DATA FINAL DO BALANCETE (faturado até a data e não baixado até ela). Com o razão, aponta os
//      lançamentos/títulos que não casam.
//
// Calibrado em 2026-12-09 com o balancete 11/2026 e a planilha "Total de contas a pagar" da MSM Agropecuária
// (soma das contas lidas = total do grupo FORNECEDORES; A. Ilkiu: 76,80 + 64,01 = 140,81 nos dois lados).
// O leiaute do razão veio de um razão do Domínio de outra empresa — a análise com razão ainda não foi
// conferida com um razão da própria MSM.

interface Item { s: string; x: number; r: number; y: number } // x = esquerda, r = direita, y = baseline (do topo)

const MONEY = /^\d{1,3}(\.\d{3})*,\d{2}[DC]?$/;
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const soDig = (s: any) => String(s ?? "").replace(/\D/g, "");
const dataIso = (br: string) => { const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(br || "").trim()); return m ? `${m[3]}-${m[2]}-${m[1]}` : ""; };
const valorAbs = (s: string) => Number(String(s).replace(/[DC]$/, "").replace(/\./g, "").replace(",", "."));
// Saldo com sinal: credor positivo (é o natural de fornecedor), devedor negativo.
const saldoCredor = (s: string) => (/D$/.test(s) ? -1 : 1) * valorAbs(s);
const limpaNome = (s: string) => String(s || "").replace(/&amp;|\bamp;/g, "&").replace(/\s+/g, " ").trim();

async function itensDoPdf(pdf: Buffer): Promise<Item[][]> {
  const pdfParse = require("pdf-parse");
  const paginas: Item[][] = [];
  await pdfParse(pdf, {
    pagerender: async (p: any) => {
      const [x0, y0, , y1] = p.view;
      const alt = y1 - y0;
      const tc = await p.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false });
      paginas.push(
        tc.items
          .filter((it: any) => it.str && it.str.trim())
          .map((it: any) => { const x = it.transform[4] - x0; return { s: it.str.trim(), x, r: x + (it.width || 0), y: alt - (it.transform[5] - y0) }; })
      );
      return "";
    },
  });
  return paginas;
}
// Agrupa por linha (mesma altura, tolerância 2pt), de cima pra baixo e da esquerda pra direita.
function linhasDe(itens: Item[]): Item[][] {
  const porLinha: Item[][] = [];
  for (const it of [...itens].sort((a, b) => a.y - b.y)) {
    const l = porLinha.find((g) => Math.abs(g[0].y - it.y) <= 2);
    if (l) l.push(it); else porLinha.push([it]);
  }
  porLinha.forEach((l) => l.sort((a, b) => a.x - b.x));
  return porLinha.sort((a, b) => a[0].y - b[0].y);
}
function cabecalhoDominio(paginas: Item[][]): { empresaNome: string; cnpj: string; periodoDe: string | null; periodoAte: string | null } {
  const topo = linhasDe(paginas[0] || []).slice(0, 6);
  const depois = (rot: RegExp) => { const l = topo.find((x) => x.some((i) => rot.test(i.s))); return l ? l.filter((i) => !rot.test(i.s) && i.x > 30 && i.x < 400).map((i) => i.s).join(" ") : ""; };
  const todo = topo.flat().map((i) => i.s).join(" ");
  const cnpj = /\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}|\d{3}\.\d{3}\.\d{3}-\d{2}/.exec(todo);
  const per = /(\d{2}\/\d{2}\/\d{4})\s*(?:-|a|at[ée])\s*(\d{2}\/\d{2}\/\d{4})/i.exec(todo);
  return { empresaNome: limpaNome(depois(/^Empresa:?$/i)), cnpj: cnpj ? soDig(cnpj[0]) : "", periodoDe: per ? dataIso(per[1]) : null, periodoAte: per ? dataIso(per[2]) : null };
}

// ---------------------------------------------------------------- 1) Balancete
export interface ContaBalancete { codigo: string; classificacao: string; nome: string; saldoAnterior: number; debito: number; credito: number; saldoAtual: number; analitica: boolean }
export interface Balancete { empresaNome: string; cnpj: string; periodoDe: string | null; periodoAte: string | null; contas: ContaBalancete[]; avisos: string[] }

export async function lerBalancete(pdf: Buffer): Promise<Balancete> {
  const paginas = await itensDoPdf(pdf);
  if (!paginas.some((p) => p.some((i) => /^BALANCETE/i.test(i.s)))) throw new Error('O PDF do balancete não parece ser o "Balancete" do Domínio (não achei o título).');
  const cab = cabecalhoDominio(paginas);
  const avisos: string[] = [];
  const contas: (ContaBalancete & { pag: number; y: number })[] = [];
  paginas.forEach((itens, pag) => {
    const linhas = linhasDe(itens);
    const hAnt = linhas.flat().find((i) => /^Saldo Anterior$/i.test(i.s));
    const xValores = hAnt ? hAnt.x - 30 : 300;
    for (const l of linhas) {
      // O Domínio repete o nome da conta em texto "fantasma" na margem (x < 5) — fora.
      const txt = l.filter((i) => i.x >= 5);
      const vals = txt.filter((i) => MONEY.test(i.s) && i.x > xValores);
      if (vals.length < 4) {
        // Continuação do nome da conta (descrição quebrada em duas linhas).
        const cont = txt.filter((i) => i.x > 100 && i.x < xValores + 30 && !MONEY.test(i.s));
        const ult = contas[contas.length - 1];
        if (cont.length && !txt.some((i) => i.x < 100) && ult && ult.pag === pag && l[0].y - ult.y > 0 && l[0].y - ult.y < 14) ult.nome = limpaNome(ult.nome + " " + cont.map((i) => i.s).join(" "));
        continue;
      }
      const esq = txt.filter((i) => i.x < 100).map((i) => i.s).join(" ").split(/\s+/).filter(Boolean);
      if (esq.length < 2 || !/^\d+$/.test(esq[0]) || !/^\d+(\.\d+)*$/.test(esq[1])) continue;
      const [ant, deb, cred, atual] = vals.slice(-4);
      contas.push({
        codigo: esq[0], classificacao: esq[1], nome: limpaNome(txt.filter((i) => i.x >= 100 && i.x < xValores + 30 && !MONEY.test(i.s)).map((i) => i.s).join(" ")),
        saldoAnterior: r2(saldoCredor(ant.s)), debito: valorAbs(deb.s), credito: valorAbs(cred.s), saldoAtual: r2(saldoCredor(atual.s)), analitica: true, pag, y: l[0].y,
      });
    }
  });
  if (!contas.length) throw new Error("Não consegui ler nenhuma conta do balancete. Gere o PDF de novo no Domínio (Balancete) e tente outra vez.");
  for (const c of contas) c.analitica = !contas.some((o) => o !== c && o.classificacao.startsWith(c.classificacao + "."));
  return { ...cab, contas: contas.map(({ pag, y, ...c }) => c), avisos };
}

// ---------------------------------------------------------------- 2) Planilha do financeiro
export interface TituloPlanilha { linha: number; doc: string; faturamento: string | null; vencimento: string | null; nome: string; baixa: string | null; conta: string; historico: string; parcela: string; valor: number }
export interface PlanilhaFinanceiro { titulo: string; periodoTexto: string; emissaoTexto: string; titulos: TituloPlanilha[]; entradas: number; avisos: string[] }

const semAcento = (s: any) => String(s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().trim();
export function lerPlanilhaFinanceiro(buf: Buffer): PlanilhaFinanceiro {
  const XLSX: any = require("xlsx");
  let wb: any;
  try { wb = XLSX.read(buf, { type: "buffer", cellDates: false }); }
  catch { throw new Error("Não consegui abrir a planilha do financeiro — envie o arquivo do Excel (.xls, .xlsx ou .xlt)."); }
  const dataDe = (v: any): string | null => {
    if (v == null || v === "") return null;
    if (typeof v === "number") { const d = XLSX.SSF.parse_date_code(v); return d && d.y > 1990 ? `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}` : null; }
    if (v instanceof Date) return new Date(v.getTime() + 12 * 3600_000).toISOString().slice(0, 10);
    return dataIso(String(v).slice(0, 10)) || (/^\d{4}-\d{2}-\d{2}/.test(String(v)) ? String(v).slice(0, 10) : null);
  };
  const numDe = (v: any): number => {
    if (typeof v === "number") return v;
    const s = String(v ?? "").trim();
    if (!s) return 0;
    const n = Number(/,\d{1,2}$/.test(s) ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, ""));
    return Number.isFinite(n) ? n : 0;
  };
  for (const nomeAba of wb.SheetNames) {
    const rows: any[][] = XLSX.utils.sheet_to_json(wb.Sheets[nomeAba], { header: 1, raw: true, defval: null });
    const iCab = rows.findIndex((r) => { const c = (r || []).map(semAcento); return c.some((x) => /CREDOR|FORNECEDOR/.test(x)) && c.some((x) => /^VENC/.test(x)); });
    if (iCab < 0) continue;
    const cab = rows[iCab].map(semAcento);
    const col = (re: RegExp) => cab.findIndex((x) => re.test(x));
    const c = {
      doc: col(/^N\S{0,2}\s*DOC|^DOCUMENTO|^NUMERO/), fat: col(/^FATURAMENTO|^EMISSAO|^DATA$/), venc: col(/^VENC/), nome: col(/CREDOR|FORNECEDOR/), baixa: col(/^BAIXA|^PAGAMENTO|^PAGTO|^DATA PAG/),
      conta: col(/^CONTA/), hist: col(/^HIST/), parc: col(/^PARC/), ent: col(/^ENTRADA/), sai: col(/^SAIDA|^VALOR/),
    };
    if (c.sai < 0) throw new Error('A planilha do financeiro não tem a coluna "Saída" (valor a pagar).');
    const topo = rows.slice(0, iCab).map((r) => (r || []).filter((x) => x != null).map(String));
    const acha = (re: RegExp) => { const l = topo.find((r) => r.some((x) => re.test(x))); return l ? l.join(" ").replace(/\s+/g, " ").trim() : ""; };
    const avisos: string[] = [];
    const titulos: TituloPlanilha[] = [];
    let entradas = 0, semFat = 0;
    rows.slice(iCab + 1).forEach((r, k) => {
      if (!r) return;
      const nome = String(r[c.nome] ?? "").replace(/\s+/g, " ").trim();
      if (!nome || /^SALDO INICIAL|^TOTAL/i.test(nome) || r.some((x) => typeof x === "string" && /^Total Geral/i.test(x))) return;
      const sai = Math.abs(numDe(r[c.sai]));
      if (c.ent >= 0 && numDe(r[c.ent]) && !sai) { entradas++; return; }
      if (!sai) return;
      const fat = c.fat >= 0 ? dataDe(r[c.fat]) : null;
      if (!fat) semFat++;
      titulos.push({
        linha: iCab + 2 + k, doc: String(r[c.doc] ?? "").trim(), faturamento: fat, vencimento: dataDe(r[c.venc]), nome, baixa: c.baixa >= 0 ? dataDe(r[c.baixa]) : null,
        conta: String(r[c.conta] ?? "").trim(), historico: String(r[c.hist] ?? "").replace(/\s+/g, " ").trim(), parcela: String(r[c.parc] ?? "").trim().replace(/^-$/, ""), valor: r2(sai),
      });
    });
    if (!titulos.length) throw new Error("A planilha do financeiro não tem nenhum título a pagar (coluna Saída vazia).");
    if (c.baixa < 0) avisos.push('A planilha não tem a coluna "Baixa" — todo título foi considerado em aberto.');
    if (semFat) avisos.push(`${semFat} título(s) da planilha estão sem data de faturamento — foram tratados como faturados antes da data do balancete.`);
    return { titulo: acha(/EXTRATO|CONTAS A PAGAR|RELAT/i) || nomeAba, periodoTexto: acha(/^Per[ií]odo/i), emissaoTexto: acha(/^Emiss[aã]o/i), titulos, entradas, avisos };
  }
  throw new Error('Não achei na planilha o cabeçalho com as colunas "Credor/Devedor" e "Vencimento" — envie o relatório de contas a pagar do financeiro.');
}

// ---------------------------------------------------------------- 3) Razão
export interface LancRazao { data: string; numero: string; contrapartida: string; historico: string; debito: number; credito: number; nota: string }
export interface ContaRazao { codigo: string; classificacao: string; nome: string; saldoAnterior: number | null; lancamentos: LancRazao[] }
export interface Razao { empresaNome: string; cnpj: string; periodoDe: string | null; periodoAte: string | null; contas: ContaRazao[]; avisos: string[] }

// Número da nota citado no histórico ("NF 1234", "NFE Nº 1234", "NOTA 1234", "DOC. 1234").
const notaDoHistorico = (h: string): string => { const m = /\b(?:NFS?-?E?|N\.?\s?F\.?|NOTA(?:\s+FISCAL)?|DOC(?:UMENTO)?|DUPL(?:ICATA)?|CTE|CT-E)\.?\s*(?:N[º°o.]*\s*)?:?\s*0*(\d{1,9})\b/i.exec(h || ""); return m ? m[1] : ""; };

export async function lerRazao(pdf: Buffer): Promise<Razao> {
  const paginas = await itensDoPdf(pdf);
  if (!paginas.some((p) => p.some((i) => /^RAZ[ÃA]O/i.test(i.s)))) throw new Error('O PDF do razão não parece ser o "Razão" do Domínio (não achei o título).');
  const cab = cabecalhoDominio(paginas);
  const contas: ContaRazao[] = [];
  const porCodigo = new Map<string, ContaRazao>();
  let atual: ContaRazao | null = null;
  let ultimo: LancRazao | null = null;
  for (const itens of paginas) {
    const linhas = linhasDe(itens);
    const hDeb = linhas.flat().find((i) => /^D[ée]bito$/i.test(i.s)), hCred = linhas.flat().find((i) => /^Cr[ée]dito$/i.test(i.s));
    const hHist = linhas.flat().find((i) => /^Contrapartida/i.test(i.s));
    if (!hDeb || !hCred) continue;
    const xHist = hHist ? hHist.x : 80.6;
    for (const l of linhas) {
      if (l.some((i) => i.s === "Conta:")) {
        const cod = l.find((i) => /^\d+$/.test(i.s) && i.x > 30 && i.x < 75);
        const cls = l.find((i) => /^\d+(\.\d+)+$/.test(i.s));
        if (!cod) continue;
        atual = porCodigo.get(cod.s) || null;
        if (!atual) {
          atual = { codigo: cod.s, classificacao: cls ? cls.s : "", nome: limpaNome(l.filter((i) => i.x > (cls ? cls.r : cod.r) + 5).map((i) => i.s).join(" ")), saldoAnterior: null, lancamentos: [] };
          porCodigo.set(cod.s, atual); contas.push(atual);
        }
        ultimo = null;
        continue;
      }
      if (!atual) continue;
      if (l.some((i) => /^SALDO ANTERIOR$/i.test(i.s))) {
        const v = l.filter((i) => MONEY.test(i.s)).pop();
        if (v && atual.saldoAnterior === null) atual.saldoAnterior = r2(saldoCredor(v.s));
        continue;
      }
      if (l.some((i) => /^Total d[oa]/i.test(i.s) || /^Contrapartida/i.test(i.s))) { continue; }
      const dt = l.find((i) => /^\d{2}\/\d{2}\/\d{4}$/.test(i.s) && i.x < 40);
      // Linhas sombreadas repetem o texto deslocado; a coluna do histórico é a que começa em xHist.
      const hist = l.filter((i) => Math.abs(i.x - xHist) <= 2.5 && !MONEY.test(i.s)).map((i) => i.s).join(" ");
      if (dt) {
        const numero = l.find((i) => /^\d+$/.test(i.s) && i.x > 40 && i.r <= xHist - 1);
        const naColuna = (h: Item) => l.find((i) => MONEY.test(i.s) && !/[DC]$/.test(i.s) && Math.abs(i.r - h.r) <= 6);
        const deb = naColuna(hDeb), cred = naColuna(hCred);
        ultimo = { data: dataIso(dt.s), numero: numero ? numero.s : "", contrapartida: limpaNome(hist), historico: "", debito: deb ? valorAbs(deb.s) : 0, credito: cred ? valorAbs(cred.s) : 0, nota: "" };
        atual.lancamentos.push(ultimo);
      } else if (ultimo && hist && !/^Hist[óo]rico$/i.test(hist)) {
        ultimo.historico = limpaNome(ultimo.historico + " " + hist);
      }
    }
  }
  if (!contas.length) throw new Error("Não consegui ler nenhuma conta do razão. Gere o PDF de novo no Domínio (Razão) e tente outra vez.");
  for (const c of contas) for (const x of c.lancamentos) x.nota = notaDoHistorico(`${x.contrapartida} ${x.historico}`);
  return { ...cab, contas, avisos: [] };
}

// ---------------------------------------------------------------- 4) Conciliação
const STOP_NOME = new Set(["LTDA", "LTD", "ME", "MEI", "EPP", "EIRELI", "SA", "CIA", "DE", "DA", "DO", "DAS", "DOS", "E", "COMERCIO", "COMER", "COM", "PARA", "P", "SERVICOS", "SERV", "PRODUTOS", "PROD"]);
function nucleo(s: string): string {
  return semAcento(limpaNome(s)).replace(/\bS\s*\/\s*A\b/g, "SA").replace(/[^A-Z0-9 ]/g, " ").split(/\s+/).filter((t) => t && !STOP_NOME.has(t) && !/^\d{9,}$/.test(t)).join(""); // CPF/CNPJ colado no nome não conta
}
function dice(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return 0;
  const bi = (s: string) => { const m = new Map<string, number>(); for (let i = 0; i < s.length - 1; i++) { const k = s.slice(i, i + 2); m.set(k, (m.get(k) || 0) + 1); } return m; };
  const A = bi(a), B = bi(b);
  let inter = 0;
  for (const [k, n] of A) inter += Math.min(n, B.get(k) || 0);
  return (2 * inter) / (a.length - 1 + (b.length - 1));
}
// Variações de um nome: inteiro, sem o apelido depois do último " - " e sem o "(...)" do fim.
const variantes = (s: string): string[] => { const n = limpaNome(s); const v = [n]; const i = n.lastIndexOf(" - "); if (i > 3) v.push(n.slice(0, i)); const p = n.indexOf(" ("); if (p > 3) v.push(n.slice(0, p)); return [...new Set(v.map(nucleo).filter((x) => x.length >= 3))]; };
export function semelhancaNome(a: string, b: string): number {
  let melhor = 0;
  const va = variantes(a), vb = variantes(b);
  va.forEach((x, i) => vb.forEach((y, j) => {
    const peso = i === 0 && j === 0 ? 1 : 0.98;
    let s = x === y ? 1 : dice(x, y);
    const menor = Math.min(x.length, y.length), maior = Math.max(x.length, y.length);
    if (s < 1 && menor >= 10 && menor / maior >= 0.6 && (x.startsWith(y) || y.startsWith(x))) s = Math.max(s, 0.95);
    melhor = Math.max(melhor, s * peso);
  }));
  return melhor;
}
const LIMIAR_NOME = 0.82;

export type SituacaoFornecedor = "ok" | "divergente" | "so_balancete" | "so_planilha";
export interface TituloItem extends TituloPlanilha { aberto: boolean; motivoFora: string }
export interface AnaliseRazao {
  saldoAnterior: number | null; totalDebito: number; totalCredito: number; saldoFinal: number | null; bateComBalancete: boolean;
  lancamentos: (LancRazao & { marca: string })[];
  notasSoContabilidade: LancRazao[];    // crédito do período em aberto na contabilidade, sem título em aberto na planilha
  titulosSoPlanilha: TituloItem[];      // título do período em aberto na planilha, sem crédito no razão
  pagosNaContabilidade: { lanc: LancRazao; titulo: TituloItem }[]; // débito no razão com o mesmo valor de um título ainda aberto na planilha
  anteriores: { contabilidade: number | null; planilha: number; diferenca: number | null };
  resumo: string[];
  pontos: PontoRazao[];                 // o mesmo do resumo, estruturado (tipo, documento, data, valor) — alimenta os relatórios
}
export type TipoPonto = "so_contabilidade" | "so_planilha" | "valor_diferente" | "paga_com_diferenca" | "pago_contabilidade" | "pagamento_sem_nota" | "saldo_anterior";
export interface PontoRazao { tipo: TipoPonto; ref: string; data: string | null; valor: number; texto: string }
export const ROTULO_PONTO: Record<TipoPonto, string> = {
  so_contabilidade: "Consta na contabilidade, não consta na planilha do financeiro",
  so_planilha: "Consta na planilha do financeiro, não consta na contabilidade",
  valor_diferente: "Valor em aberto diferente entre contabilidade e planilha",
  paga_com_diferenca: "Paga com valor diferente do lançado",
  pago_contabilidade: "Baixado na contabilidade, em aberto na planilha do financeiro",
  pagamento_sem_nota: "Pagamento sem nota correspondente no razão",
  saldo_anterior: "Diferença no saldo anterior ao razão",
};
export interface ItemFornecedor {
  situacao: SituacaoFornecedor; nome: string; saldoDevedor: boolean; nomeAproximado: boolean;
  conta: ContaBalancete | null; adiantamento: { conta: string; saldo: number } | null;
  planilha: { nomes: string[]; aberto: number; faturadoDepois: number; titulos: TituloItem[] } | null;
  saldoBalancete: number; abertoPlanilha: number; diferenca: number; motivo: string;
  razao: AnaliseRazao | null;
}
export interface ResultadoFornecedores {
  empresaNome: string; cnpj: string; periodo: { de: string | null; ate: string | null }; dataCorte: string;
  grupo: { classificacao: string; nome: string; saldo: number } | null;
  planilha: { titulo: string; periodoTexto: string; emissaoTexto: string; titulos: number; entradas: number };
  temRazao: boolean; razaoPeriodo: { de: string | null; ate: string | null } | null;
  totais: { balancete: number; planilhaAberto: number; diferenca: number; conferem: number; divergentes: number; soBalancete: number; soPlanilha: number };
  avisos: string[]; itens: ItemFornecedor[];
}

const fmt = (n: number) => (Number(n) || 0).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtData = (iso: string | null) => (iso && /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10).split("-").reverse().join("/") : "—");
const perto = (a: number, b: number) => Math.abs(a - b) <= 0.011;

function analisarRazao(rz: ContaRazao, conta: ContaBalancete, titulos: TituloItem[], inicioRazao: string): AnaliseRazao {
  const lancs = rz.lancamentos.map((l) => ({ ...l, marca: "" }));
  const creditos = lancs.filter((l) => l.credito > 0), debitos = lancs.filter((l) => l.debito > 0);
  // 1) Nota lançada e paga de uma vez: débito com o mesmo valor de um crédito anterior (ou do mesmo dia).
  for (const d of debitos) {
    const c = creditos.find((x) => !x.marca && perto(x.credito, d.debito) && x.data <= d.data);
    if (c) { c.marca = `paga em ${fmtData(d.data)}`; d.marca = `pagamento${c.nota ? " da nota " + c.nota : ""} (lançamento ${c.numero || "s/nº"})`; }
  }
  // 2) Nota paga em parcelas iguais: a nota (créditos com o mesmo número) vale N × o valor de débitos repetidos depois dela.
  type Grupo = { nota: string; data: string; lancs: typeof lancs; total: number; restante: number };
  const grupos: Grupo[] = [];
  for (const c of creditos.filter((x) => !x.marca)) {
    const g = c.nota ? grupos.find((x) => x.nota === c.nota) : undefined;
    if (g) { g.lancs.push(c); g.total = r2(g.total + c.credito); g.restante = g.total; }
    else grupos.push({ nota: c.nota, data: c.data, lancs: [c], total: c.credito, restante: c.credito });
  }
  for (const g of grupos) {
    const livres = debitos.filter((d) => !d.marca && d.data >= g.data);
    for (const v of [...new Set(livres.map((d) => d.debito))].sort((a, b) => b - a)) {
      const n = Math.round(g.total / v);
      if (n < 2 || n > 36 || Math.abs(n * v - g.total) > 0.05) continue;
      const pagas = livres.filter((d) => perto(d.debito, v)).slice(0, n);
      pagas.forEach((d, k) => (d.marca = `parcela ${k + 1}/${n}${g.nota ? " da nota " + g.nota : ""}`));
      g.restante = r2(g.total - pagas.length * v);
      const txt = pagas.length === n ? `paga em ${n} parcelas de R$ ${fmt(v)}` : `${pagas.length} de ${n} parcelas de R$ ${fmt(v)} pagas — resta R$ ${fmt(g.restante)}`;
      g.lancs.forEach((c) => (c.marca = txt));
      break;
    }
  }
  // 2b) Nota paga com diferença pequena (juros, desconto, retenção): um débito a até 5 dias da nota e a até 0,5% do valor.
  const dias = (a: string, b: string | null) => (b ? Math.abs(Date.parse(a) - Date.parse(b)) / 86400000 : 9999);
  const comDiferenca: { g: Grupo; d: LancRazao; dif: number }[] = [];
  for (const g of grupos.filter((x) => perto(x.restante, x.total))) {
    const d = debitos.filter((x) => !x.marca && dias(g.data, x.data) <= 5 && Math.abs(x.debito - g.total) <= g.total * 0.005).sort((a, b) => Math.abs(a.debito - g.total) - Math.abs(b.debito - g.total))[0];
    if (!d) continue;
    const dif = r2(g.total - d.debito);
    d.marca = `pagamento${g.nota ? " da nota " + g.nota : ""} com diferença de R$ ${fmt(dif)}`;
    g.lancs.forEach((c) => (c.marca = `paga em ${fmtData(d.data)} com diferença de R$ ${fmt(dif)}`));
    g.restante = 0; comDiferenca.push({ g, d, dif });
  }
  const emAberto = grupos.filter((g) => g.restante > 0.009);
  const debSoltos = debitos.filter((d) => !d.marca);
  const abertos = titulos.filter((t) => t.aberto);
  const doPeriodo = abertos.filter((t) => (t.faturamento || "") >= inicioRazao), antigos = abertos.filter((t) => (t.faturamento || "") < inicioRazao);
  const usados = new Set<TituloItem>();
  const valorDiferente: { g: Grupo; resta: number; naPlanilha: number; n: number }[] = [];
  const somaT = (ts: TituloItem[]) => r2(ts.reduce((a, t) => a + t.valor, 0));
  const casa = (g: Grupo, ts: TituloItem[], como: string) => { ts.forEach((t) => usados.add(t)); g.lancs.forEach((c) => (c.marca = (c.marca ? c.marca + "; " : "") + `em aberto — ${como}`)); g.restante = 0; };
  // 3) Nota em aberto × título em aberto da planilha: um título do mesmo valor (data mais próxima); as parcelas de
  //    um mesmo documento; ou os títulos faturados na mesma data (± 3 dias) que somam o valor.
  for (const g of emAberto) {
    const livres = doPeriodo.filter((t) => !usados.has(t));
    const um = livres.filter((t) => perto(t.valor, g.restante)).sort((a, b) => dias(g.data, a.faturamento) - dias(g.data, b.faturamento))[0];
    if (um) { casa(g, [um], `título doc ${um.doc || "s/nº"} da planilha`); continue; }
    const porDoc = new Map<string, TituloItem[]>();
    for (const t of livres) if (t.doc) porDoc.set(t.doc, [...(porDoc.get(t.doc) || []), t]);
    const parcelas = [...porDoc.values()].find((x) => x.length > 1 && perto(somaT(x), g.restante));
    if (parcelas) { casa(g, parcelas, `${parcelas.length} parcelas do doc ${parcelas[0].doc} da planilha`); continue; }
    const vizinhos = livres.filter((t) => dias(g.data, t.faturamento) <= 3);
    if (vizinhos.length > 1 && perto(somaT(vizinhos), g.restante)) { casa(g, vizinhos, `títulos doc ${vizinhos.map((t) => t.doc || "s/nº").join(", ")} da planilha`); continue; }
    // O financeiro usa o número da nota como Nº Doc: mesma nota, valores diferentes — aponta a diferença.
    const mesmaNota = g.nota ? livres.filter((t) => t.doc === g.nota) : [];
    if (mesmaNota.length) {
      const naPlanilha = somaT(mesmaNota), resta = g.restante;
      casa(g, mesmaNota, `doc ${g.nota} da planilha com ${mesmaNota.length} título(s) = R$ ${fmt(naPlanilha)} (contabilidade: R$ ${fmt(resta)})`);
      valorDiferente.push({ g, resta, naPlanilha, n: mesmaNota.length });
    }
  }
  const semTitulo = emAberto.filter((g) => g.restante > 0.009);
  semTitulo.forEach((g) => g.lancs.forEach((c) => (c.marca = (c.marca ? c.marca + "; " : "") + "em aberto na contabilidade, sem título em aberto na planilha")));
  const notasSoContabilidade = semTitulo.flatMap((g) => g.lancs);
  const titulosSoPlanilha = doPeriodo.filter((t) => !usados.has(t));
  // 4) Pagamento solto na contabilidade com o valor de um título que a planilha ainda mostra em aberto.
  const pagos: { lanc: LancRazao; titulo: TituloItem }[] = [];
  for (const d of debSoltos) {
    const t = [...antigos, ...titulosSoPlanilha].find((x) => perto(x.valor, d.debito) && !pagos.some((p) => p.titulo === x));
    if (t) { pagos.push({ lanc: d, titulo: t }); d.marca = `pagamento — mas o título doc ${t.doc || "s/nº"} segue em aberto na planilha`; }
    else d.marca = "pagamento sem nota correspondente neste razão (saldo anterior, adiantamento ou lançamento na conta errada)";
  }
  const totalDebito = r2(debitos.reduce((a, l) => a + l.debito, 0)), totalCredito = r2(creditos.reduce((a, l) => a + l.credito, 0));
  const saldoFinal = rz.saldoAnterior === null ? null : r2(rz.saldoAnterior + totalCredito - totalDebito);
  const contabAnt = rz.saldoAnterior === null ? null : r2(rz.saldoAnterior - debSoltos.reduce((a, l) => a + l.debito, 0));
  const planAnt = somaT(antigos);
  const pontos: PontoRazao[] = [];
  const resumo = { push: (texto: string, tipo: TipoPonto, ref: string, data: string | null, valor: number) => { pontos.push({ tipo, ref, data, valor: r2(valor), texto }); } };
  for (const g of semTitulo) {
    const c = g.lancs[0];
    resumo.push(`${g.nota ? "Nota " + g.nota : "Lançamento " + (c.numero || "s/nº")} de ${fmtData(g.data)}, R$ ${fmt(g.total)}${perto(g.restante, g.total) ? "" : ` (resta R$ ${fmt(g.restante)})`}: em aberto na contabilidade e a planilha não tem título em aberto desse valor — conferir se já foi paga e falta a baixa na contabilidade (lançamento ${g.lancs.map((x) => x.numero || "s/nº").join(", ")}).`, "so_contabilidade", g.nota ? "Nota " + g.nota : "Lançamento " + (c.numero || "s/nº"), g.data, g.restante);
  }
  for (const v of valorDiferente) resumo.push(`Nota ${v.g.nota} de ${fmtData(v.g.data)}: na contabilidade resta R$ ${fmt(v.resta)} e a planilha tem ${v.n} título(s) do doc ${v.g.nota} em aberto somando R$ ${fmt(v.naPlanilha)} — diferença de R$ ${fmt(v.resta - v.naPlanilha)} (parcela paga sem baixa na contabilidade, ou baixada a mais).`, "valor_diferente", "Nota " + v.g.nota, v.g.data, v.resta - v.naPlanilha);
  if (comDiferenca.length) resumo.push(`${comDiferenca.length} nota(s) paga(s) com valor diferente do lançado (${comDiferenca.map((x) => `${x.g.nota ? "nota " + x.g.nota : "lançamento " + (x.g.lancs[0].numero || "s/nº")}: R$ ${fmt(x.dif)}`).join("; ")}) — a diferença somada, R$ ${fmt(comDiferenca.reduce((a, x) => a + x.dif, 0))}, fica no saldo da conta até ser ajustada (juros, desconto ou retenção).`, "paga_com_diferenca", `${comDiferenca.length} nota(s)`, null, comDiferenca.reduce((a, x) => a + x.dif, 0));
  for (const t of titulosSoPlanilha) resumo.push(`Título doc ${t.doc || "s/nº"} de ${fmtData(t.faturamento)}, R$ ${fmt(t.valor)} (${t.historico || "sem histórico"}): em aberto na planilha e sem nota em aberto desse valor no razão — conferir se a nota foi lançada.`, "so_planilha", "Doc " + (t.doc || "s/nº"), t.faturamento, t.valor);
  for (const p of pagos) resumo.push(`Pagamento de R$ ${fmt(p.lanc.debito)} em ${fmtData(p.lanc.data)} (lançamento ${p.lanc.numero || "s/nº"}): a planilha ainda mostra em aberto o título doc ${p.titulo.doc || "s/nº"} desse valor.`, "pago_contabilidade", "Doc " + (p.titulo.doc || "s/nº"), p.lanc.data, p.lanc.debito);
  const soltos = debSoltos.filter((d) => !pagos.some((p) => p.lanc === d));
  if (soltos.length && rz.saldoAnterior !== null && r2(soltos.reduce((a, d) => a + d.debito, 0)) > rz.saldoAnterior + 0.009) {
    resumo.push(`Há ${soltos.length} pagamento(s) sem nota correspondente somando R$ ${fmt(soltos.reduce((a, d) => a + d.debito, 0))}, mais do que o saldo que vinha de antes (R$ ${fmt(rz.saldoAnterior)}) — conferir os lançamentos ${soltos.slice(0, 12).map((d) => d.numero || "s/nº").join(", ")}${soltos.length > 12 ? "…" : ""}.`, "pagamento_sem_nota", `${soltos.length} lançamento(s)`, null, soltos.reduce((a, d) => a + d.debito, 0));
  } else if (contabAnt !== null && !perto(contabAnt, planAnt)) {
    resumo.push(`Saldo de antes de ${fmtData(inicioRazao)}: a contabilidade ficou com R$ ${fmt(contabAnt)} e a planilha tem R$ ${fmt(planAnt)} em títulos faturados antes dessa data — diferença de R$ ${fmt(contabAnt - planAnt)}, que vem de antes deste razão.`, "saldo_anterior", "Saldo anterior", inicioRazao, contabAnt - planAnt);
  }
  return {
    saldoAnterior: rz.saldoAnterior, totalDebito, totalCredito, saldoFinal, bateComBalancete: saldoFinal !== null && perto(saldoFinal, conta.saldoAtual),
    lancamentos: lancs, notasSoContabilidade, titulosSoPlanilha, pagosNaContabilidade: pagos,
    anteriores: { contabilidade: contabAnt, planilha: planAnt, diferenca: contabAnt === null ? null : r2(contabAnt - planAnt) }, resumo: pontos.map((x) => x.texto), pontos,
  };
}

export function conciliarFornecedores(bal: Balancete, plan: PlanilhaFinanceiro, razao: Razao | null): ResultadoFornecedores {
  const avisos = [...bal.avisos, ...plan.avisos];
  const corte = bal.periodoAte;
  if (!corte) throw new Error("Não achei o período (de/até) no cabeçalho do balancete.");
  const periodoDe = bal.periodoDe || corte.slice(0, 8) + "01";
  // Grupo de fornecedores: a conta sintética do PASSIVO com "FORNECEDOR" no nome mais rasa; as analíticas abaixo dela.
  const grupos = bal.contas.filter((c) => !c.analitica && /^2/.test(c.classificacao) && /FORNECEDOR/i.test(c.nome)).sort((a, b) => a.classificacao.length - b.classificacao.length);
  const grupo = grupos[0] || null;
  if (!grupo) throw new Error('Não achei no balancete o grupo "FORNECEDORES" no passivo.');
  const contas = bal.contas.filter((c) => c.analitica && c.classificacao.startsWith(grupo.classificacao + "."));
  const somaContas = r2(contas.reduce((a, c) => a + c.saldoAtual, 0));
  if (!perto(somaContas, grupo.saldoAtual)) avisos.push(`A soma das contas de fornecedores lidas (R$ ${fmt(somaContas)}) não bate com o total do grupo no balancete (R$ ${fmt(grupo.saldoAtual)}) — alguma conta pode não ter sido lida; conferir na mão.`);
  const adiantamentos = bal.contas.filter((c) => c.analitica && /^1/.test(c.classificacao) && bal.contas.some((g) => !g.analitica && /ADIANT.*FORNEC/i.test(g.nome) && c.classificacao.startsWith(g.classificacao + ".")));

  // Em aberto na data do balancete = faturado até a data e não baixado até ela (baixa depois da data conta como aberto).
  const titulos: TituloItem[] = plan.titulos.map((t) => {
    const depois = !!t.faturamento && t.faturamento > corte;
    const pago = !!t.baixa && t.baixa <= corte;
    return { ...t, aberto: !depois && !pago, motivoFora: depois ? `faturado depois de ${fmtData(corte)}` : pago ? `baixado em ${fmtData(t.baixa)}` : "" };
  });
  const porNome = new Map<string, TituloItem[]>();
  for (const t of titulos) porNome.set(t.nome, [...(porNome.get(t.nome) || []), t]);
  // Cada nome da planilha escolhe a conta mais parecida; vários nomes podem cair na mesma conta (apelidos).
  const daConta = new Map<string, { nomes: string[]; titulos: TituloItem[]; aprox: boolean }>();
  const semConta: { nome: string; titulos: TituloItem[] }[] = [];
  for (const [nome, ts] of porNome) {
    let melhor: ContaBalancete | null = null, nota = 0;
    for (const c of contas) { const s = semelhancaNome(c.nome, nome); if (s > nota) { nota = s; melhor = c; } }
    if (melhor && nota >= LIMIAR_NOME) {
      const e = daConta.get(melhor.codigo) || { nomes: [], titulos: [], aprox: false };
      e.nomes.push(nome); e.titulos.push(...ts); if (nota < 0.97) e.aprox = true;
      daConta.set(melhor.codigo, e);
    } else semConta.push({ nome, titulos: ts });
  }
  const razaoPorCodigo = new Map((razao?.contas || []).map((c) => [c.codigo, c] as [string, ContaRazao]));
  if (razao) {
    if (razao.cnpj && bal.cnpj && razao.cnpj !== bal.cnpj) avisos.push("O razão é de outro CNPJ (não é o da empresa do balancete) — a análise por lançamento pode não fazer sentido.");
    // O razão pode (e é melhor) começar antes do balancete — o ano todo; o que precisa coincidir é a data final.
    if (razao.periodoAte !== bal.periodoAte) avisos.push(`O razão termina em ${fmtData(razao.periodoAte)} e o balancete em ${fmtData(bal.periodoAte)} — gere os dois com a mesma data final, senão os saldos não fecham.`);
    if (!contas.some((c) => razaoPorCodigo.has(c.codigo))) avisos.push("O razão enviado não traz nenhuma das contas de fornecedores do balancete — gere o razão das contas do grupo Fornecedores.");
  }
  const soma = (ts: TituloItem[], f: (t: TituloItem) => boolean) => r2(ts.filter(f).reduce((a, t) => a + t.valor, 0));
  const itens: ItemFornecedor[] = [];
  for (const c of contas) {
    const p = daConta.get(c.codigo) || null;
    const aberto = p ? soma(p.titulos, (t) => t.aberto) : 0;
    if (!p && perto(c.saldoAtual, 0)) continue; // zerada nos dois lados
    const dif = r2(c.saldoAtual - aberto);
    const adto = adiantamentos.find((a) => semelhancaNome(a.nome.replace(/^ADTO\.?\s+FORN\.?\s+|^ADIANTAMENTO\s+(A\s+)?(FORN\S*\s+)?/i, ""), c.nome) >= LIMIAR_NOME) || null;
    const situacao: SituacaoFornecedor = perto(dif, 0) ? "ok" : p && p.titulos.length ? "divergente" : "so_balancete";
    let motivo = "";
    if (situacao === "so_balancete") motivo = c.saldoAtual < 0 ? "Conta com saldo DEVEDOR e nenhum título na planilha — pagamento lançado sem a nota (ou adiantamento) na contabilidade." : "Saldo em aberto na contabilidade e nenhum título desse fornecedor na planilha — já foi pago e falta a baixa, ou o fornecedor está com outro nome na planilha.";
    else if (situacao === "divergente") {
      const igual = p!.titulos.find((t) => perto(t.valor, Math.abs(dif)));
      motivo = dif > 0 ? `A contabilidade tem R$ ${fmt(dif)} a mais em aberto do que a planilha.` : `A planilha tem R$ ${fmt(-dif)} a mais em aberto do que a contabilidade.`;
      if (igual) motivo += ` A diferença é igual ao título doc ${igual.doc || "s/nº"} (${fmtData(igual.faturamento)}${igual.aberto ? ", em aberto" : ", " + igual.motivoFora}).`;
      if (c.saldoAtual < 0) motivo += " A conta está com saldo DEVEDOR na contabilidade.";
    }
    if (adto && !perto(adto.saldoAtual, 0)) motivo += `${motivo ? " " : ""}Há adiantamento a este fornecedor no ativo: R$ ${fmt(-adto.saldoAtual)} (${adto.nome}).`;
    const rz = razaoPorCodigo.get(c.codigo);
    itens.push({
      situacao, nome: c.nome, saldoDevedor: c.saldoAtual < -0.009, nomeAproximado: !!p?.aprox, conta: c,
      adiantamento: adto && !perto(adto.saldoAtual, 0) ? { conta: adto.nome, saldo: r2(-adto.saldoAtual) } : null,
      planilha: p ? { nomes: p.nomes, aberto, faturadoDepois: soma(p.titulos, (t) => !t.aberto && /^faturado/.test(t.motivoFora)), titulos: p.titulos } : null,
      saldoBalancete: c.saldoAtual, abertoPlanilha: aberto, diferenca: dif, motivo,
      razao: rz ? analisarRazao(rz, c, p ? p.titulos : [], razao?.periodoDe || periodoDe) : null,
    });
  }
  for (const s of semConta) {
    const aberto = soma(s.titulos, (t) => t.aberto);
    if (perto(aberto, 0)) continue; // só títulos faturados depois da data (ou já baixados): não é pendência deste balancete
    itens.push({
      situacao: "so_planilha", nome: s.nome, saldoDevedor: false, nomeAproximado: false, conta: null, adiantamento: null,
      planilha: { nomes: [s.nome], aberto, faturadoDepois: soma(s.titulos, (t) => !t.aberto && /^faturado/.test(t.motivoFora)), titulos: s.titulos },
      saldoBalancete: 0, abertoPlanilha: aberto, diferenca: r2(-aberto),
      motivo: "Em aberto na planilha e sem conta de fornecedor com esse nome no balancete — nota não lançada, lançada em outra conta (salários, empreiteiros, sócios) ou com outro nome.",
      razao: null,
    });
  }
  const ordem: Record<SituacaoFornecedor, number> = { divergente: 0, so_balancete: 1, so_planilha: 2, ok: 3 };
  itens.sort((a, b) => ordem[a.situacao] - ordem[b.situacao] || Math.abs(b.diferenca) - Math.abs(a.diferenca) || a.nome.localeCompare(b.nome));
  const planilhaAberto = soma(titulos, (t) => t.aberto);
  const n = (s: SituacaoFornecedor) => itens.filter((i) => i.situacao === s).length;
  return {
    empresaNome: bal.empresaNome, cnpj: bal.cnpj, periodo: { de: bal.periodoDe, ate: bal.periodoAte }, dataCorte: corte,
    grupo: { classificacao: grupo.classificacao, nome: grupo.nome, saldo: grupo.saldoAtual },
    planilha: { titulo: plan.titulo, periodoTexto: plan.periodoTexto, emissaoTexto: plan.emissaoTexto, titulos: plan.titulos.length, entradas: plan.entradas },
    temRazao: !!razao, razaoPeriodo: razao ? { de: razao.periodoDe, ate: razao.periodoAte } : null,
    totais: { balancete: somaContas, planilhaAberto, diferenca: r2(somaContas - planilhaAberto), conferem: n("ok"), divergentes: n("divergente"), soBalancete: n("so_balancete"), soPlanilha: n("so_planilha") },
    avisos, itens,
  };
}

// ---------------------------------------------------------------- 5) Relatórios (PDF e Excel)
// escopo "pendencias" = só os fornecedores a conferir; "completo" = pendências + os que conferem.
export type EscopoRelatorio = "pendencias" | "completo";
export const ROTULO_SITUACAO_FORN: Record<SituacaoFornecedor, string> = { ok: "Confere", divergente: "Saldo diferente", so_balancete: "Só no balancete", so_planilha: "Só na planilha" };
const escH = (s: any) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const saldoTxt = (v: number) => `${fmt(Math.abs(v))}${v < -0.009 ? " D" : ""}`;
export const rotuloAnalise = (dataCorte: string) => `Análise ${dataCorte.slice(5, 7)}/${dataCorte.slice(0, 4)}`;

// Ocorrências de um fornecedor: os pontos do razão; sem razão, a própria constatação do saldo.
function ocorrenciasDe(i: ItemFornecedor): { tipo: string; ref: string; data: string | null; valor: number; texto: string }[] {
  if (i.razao && i.razao.pontos && i.razao.pontos.length) return i.razao.pontos.map((p) => ({ ...p, tipo: ROTULO_PONTO[p.tipo] || p.tipo }));
  if (i.situacao === "ok") return [];
  const tipo = i.situacao === "so_balancete" ? "Saldo na contabilidade, fornecedor não consta na planilha do financeiro"
    : i.situacao === "so_planilha" ? "Em aberto na planilha do financeiro, fornecedor não consta no balancete" : "Saldo diferente entre contabilidade e planilha";
  return [{ tipo, ref: i.conta ? "Conta " + i.conta.codigo : "—", data: null, valor: i.diferenca, texto: i.motivo }];
}

export function relatorioFornecedoresHtml(r: ResultadoFornecedores, escopo: EscopoRelatorio, cnpjFmt: string, rodape: string): string {
  const pend = r.itens.filter((i) => i.situacao !== "ok"), oks = r.itens.filter((i) => i.situacao === "ok");
  const t = r.totais;
  const tag = (s: SituacaoFornecedor) => `<span class="tag t-${s === "ok" ? "ok" : s === "divergente" ? "err" : "warn"}">${escH(ROTULO_SITUACAO_FORN[s])}</span>`;
  const linhaResumo = (i: ItemFornecedor) => `<tr><td>${tag(i.situacao)}</td><td><b>${escH(i.nome)}</b>${i.nomeAproximado && i.planilha ? `<div class="det">Na planilha: ${escH(i.planilha.nomes.join(" · "))}</div>` : ""}</td><td>${escH(i.conta ? i.conta.codigo : "—")}</td>
    <td class="n">${i.conta ? saldoTxt(i.saldoBalancete) : "—"}</td><td class="n">${i.planilha ? fmt(i.abertoPlanilha) : "—"}</td><td class="n ${i.situacao !== "ok" ? "neg" : ""}">${fmt(i.diferenca)}</td></tr>`;
  const tabelaResumo = (lista: ItemFornecedor[]) => `<table class="rep"><colgroup><col style="width:13%"><col style="width:45%"><col style="width:8%"><col style="width:11.5%"><col style="width:11.5%"><col style="width:11%"></colgroup>
    <thead><tr><th>Situação</th><th>Fornecedor</th><th>Conta</th><th class="n">Saldo no balancete</th><th class="n">Em aberto na planilha</th><th class="n">Diferença</th></tr></thead><tbody>${lista.map(linhaResumo).join("")}</tbody></table>`;
  const bloco = (i: ItemFornecedor) => {
    const oc = ocorrenciasDe(i);
    const abertos = i.planilha ? i.planilha.titulos.filter((x) => x.aberto) : [];
    return `<div class="forn"><div class="forn-head"><span><b>${escH(i.nome)}</b>${i.conta ? ` &nbsp;·&nbsp; conta ${escH(i.conta.codigo)} (${escH(i.conta.classificacao)})` : ""}</span>${tag(i.situacao)}</div>
      <div class="nums">Saldo no balancete: <b>${i.conta ? "R$ " + saldoTxt(i.saldoBalancete) : "—"}</b> &nbsp;·&nbsp; Em aberto na planilha: <b>${i.planilha ? "R$ " + fmt(i.abertoPlanilha) : "—"}</b> &nbsp;·&nbsp; Diferença: <b class="neg">R$ ${fmt(i.diferenca)}</b>${i.planilha && i.nomeAproximado ? ` &nbsp;·&nbsp; nome na planilha: ${escH(i.planilha.nomes.join(" · "))}` : ""}</div>
      ${i.motivo ? `<div class="det">${escH(i.motivo)}</div>` : ""}
      ${oc.length ? `<table class="rep"><colgroup><col style="width:25%"><col style="width:11%"><col style="width:8%"><col style="width:10%"><col style="width:46%"></colgroup><thead><tr><th>Ocorrência</th><th>Documento</th><th>Data</th><th class="n">Valor</th><th>Detalhe</th></tr></thead><tbody>
        ${oc.map((o) => `<tr><td><b>${escH(o.tipo)}</b></td><td>${escH(o.ref)}</td><td style="white-space:nowrap;">${o.data ? fmtData(o.data) : "—"}</td><td class="n">${fmt(o.valor)}</td><td>${escH(o.texto)}</td></tr>`).join("")}</tbody></table>` : ""}
      ${abertos.length ? `<div class="sub">Títulos em aberto na planilha do financeiro em ${fmtData(r.dataCorte)}</div><table class="rep"><colgroup><col style="width:13%"><col style="width:10%"><col style="width:10%"><col style="width:10%"><col style="width:45%"><col style="width:12%"></colgroup><thead><tr><th>Nº Doc</th><th>Faturamento</th><th>Vencimento</th><th>Baixa</th><th>Histórico</th><th class="n">Valor</th></tr></thead><tbody>
        ${abertos.map((x) => `<tr><td>${escH(x.doc || "—")}${x.parcela ? ` (${escH(x.parcela)})` : ""}</td><td>${fmtData(x.faturamento)}</td><td>${fmtData(x.vencimento)}</td><td>${fmtData(x.baixa)}</td><td>${escH(x.historico || "—")}</td><td class="n">${fmt(x.valor)}</td></tr>`).join("")}
        <tr><td colspan="5" class="n"><b>Total em aberto</b></td><td class="n"><b>${fmt(i.abertoPlanilha)}</b></td></tr></tbody></table>` : ""}</div>`;
  };
  const status = pend.length
    ? `<div class="st bad">${pend.length} fornecedor(es) com pendência: ${t.divergentes} com saldo diferente, ${t.soBalancete} só no balancete e ${t.soPlanilha} só na planilha do financeiro. ${t.conferem} conferem.</div>`
    : `<div class="st ok">O saldo de fornecedores do balancete confere com a planilha do financeiro. ${t.conferem} fornecedor(es) conferidos.</div>`;
  return `<style>
    body { font-family: 'Helvetica Neue', Arial, sans-serif !important; font-size: 9px; color:#2b2b2b; }
    h1, h2, h3, table, td, th, div, span, p, b { font-family: 'Helvetica Neue', Arial, sans-serif !important; }
    .cab { border-bottom: 2.5px solid #159873; padding-bottom: 7px; margin-bottom: 8px; }
    h1 { font-size: 16px; margin: 0 0 3px; color:#0E6B52; }
    h2 { font-size: 12px; color:#0E6B52; margin: 14px 0 5px; border-left:4px solid #159873; padding-left:7px; }
    .cab p { margin: 1px 0; color:#555; font-size: 9.5px; } .cab p b { color:#222; }
    .st { padding:9px 12px; border-radius:7px; font-weight:700; font-size:11px; margin:8px 0; }
    .st.ok { background:#DFF7EC; color:#0E6B52; border:1px solid #9fe3c6; } .st.bad { background:#fdecec; color:#9b1c1c; border:1px solid #f3c0c0; }
    .cards { display:flex; gap:8px; margin:6px 0 4px; } .card { flex:1; border:1px solid #cdeee1; background:#fbfffd; border-radius:7px; padding:6px 9px; }
    .card .l { font-size:8px; color:#3b8268; text-transform:uppercase; letter-spacing:.3px; } .card .v { font-size:12.5px; font-weight:700; color:#0E6B52; white-space:nowrap; }
    table.rep { border-collapse: collapse; width: 100%; table-layout: fixed; margin: 3px 0 6px; }
    table.rep th, table.rep td { border: 1px solid #cdeee1; padding: 3px 5px; vertical-align: top; overflow-wrap:break-word; font-size: 8.6px; }
    table.rep th { background:#DFF7EC; color:#0E6B52; text-align:left; font-size: 7.6px; font-weight:700; text-transform:uppercase; }
    table.rep tr { page-break-inside: avoid; } .n { text-align:right !important; white-space:nowrap; } .neg { color:#b91c1c; font-weight:700; }
    .tag { display:inline-block; border-radius:9px; padding:1px 7px; font-size:7.8px; font-weight:700; white-space:nowrap; }
    .t-err { background:#fdecec; color:#9b1c1c; } .t-ok { background:#DFF7EC; color:#0E6B52; } .t-warn { background:#fff3d6; color:#7a5a00; }
    .det { color:#444; margin:3px 0; } .sub { font-weight:700; color:#0E6B52; margin-top:5px; font-size:8.5px; }
    .forn { border:1px solid #cdeee1; border-radius:6px; padding:6px 8px; margin:0 0 8px; }
    .forn-head { display:flex; justify-content:space-between; align-items:baseline; background:#DFF7EC; border-left:4px solid #159873; border-radius:3px; padding:4px 8px; font-size:10px; color:#0E6B52; page-break-after: avoid; }
    .nums { margin:4px 0 2px; page-break-after: avoid; }
    .avisos { background:#fff8e6; border:1px solid #f0d58a; border-radius:7px; padding:6px 10px; color:#7a5a00; margin:6px 0; }
    .rod { margin-top:12px; color:#777; font-size:8px; }
  </style>
  <div class="cab">
    <h1>${escH(r.empresaNome)} — Conciliação de Fornecedores: Balancete x Planilha do Financeiro</h1>
    <p><b>CNPJ:</b> ${escH(cnpjFmt)} &nbsp;·&nbsp; <b>Balancete:</b> ${fmtData(r.periodo.de)} a ${fmtData(r.periodo.ate)} &nbsp;·&nbsp; <b>Posição em:</b> ${fmtData(r.dataCorte)} &nbsp;·&nbsp; <b>${escopo === "completo" ? "Relatório completo" : "Relatório de pendências"}</b></p>
    <p><b>Planilha do financeiro:</b> ${escH(r.planilha.titulo)}${r.planilha.emissaoTexto ? " — " + escH(r.planilha.emissaoTexto) : ""}${r.planilha.periodoTexto ? " — " + escH(r.planilha.periodoTexto) : ""}, ${r.planilha.titulos} título(s) a pagar &nbsp;·&nbsp; <b>Razão:</b> ${r.temRazao && r.razaoPeriodo ? `${fmtData(r.razaoPeriodo.de)} a ${fmtData(r.razaoPeriodo.ate)}` : "não enviado"}</p>
  </div>
  ${status}
  ${r.avisos.length ? `<div class="avisos"><b>Leitura dos arquivos:</b><br>${r.avisos.map(escH).join("<br>")}</div>` : ""}
  <div class="cards">
    <div class="card"><div class="l">Fornecedores no balancete</div><div class="v">R$ ${fmt(t.balancete)}</div></div>
    <div class="card"><div class="l">Em aberto na planilha (na data)</div><div class="v">R$ ${fmt(t.planilhaAberto)}</div></div>
    <div class="card"><div class="l">Diferença (balancete − planilha)</div><div class="v" style="color:${Math.abs(t.diferenca) > 0.009 ? "#b91c1c" : "#0E6B52"}">R$ ${fmt(t.diferenca)}</div></div>
    <div class="card"><div class="l">Conferem</div><div class="v">${t.conferem}</div></div>
    <div class="card"><div class="l">A conferir</div><div class="v" style="color:${pend.length ? "#b91c1c" : "#0E6B52"}">${pend.length}</div></div>
  </div>
  <div style="font-size:8.5px; color:#555;">Em aberto na data = título faturado até ${fmtData(r.dataCorte)} e sem baixa até esse dia. Saldo seguido de "D" = saldo devedor na contabilidade. Diferença = saldo no balancete − em aberto na planilha.</div>
  ${pend.length ? `<h2>1. Fornecedores com pendência (${pend.length})</h2>${tabelaResumo(pend)}<h2>2. Detalhe das pendências por fornecedor</h2>${pend.map(bloco).join("")}` : ""}
  ${escopo === "completo" ? `<h2>${pend.length ? "3. " : ""}Fornecedores que conferem (${oks.length})</h2>${oks.length ? tabelaResumo(oks) : '<div class="det">Nenhum fornecedor confere.</div>'}` : ""}
  <div class="rod">${escH(rodape)}</div>`;
}

export function relatorioFornecedoresXlsx(r: ResultadoFornecedores, escopo: EscopoRelatorio, cnpjFmt: string): Buffer {
  const XLSX: any = require("xlsx");
  const itens = escopo === "completo" ? r.itens : r.itens.filter((i) => i.situacao !== "ok");
  const t = r.totais, d = (iso: string | null) => (iso ? fmtData(iso) : "");
  const wb = XLSX.utils.book_new();
  const aba = (nome: string, linhas: any[][], larguras: number[]) => { const ws = XLSX.utils.aoa_to_sheet(linhas); ws["!cols"] = larguras.map((wch) => ({ wch })); XLSX.utils.book_append_sheet(wb, ws, nome); };
  aba("Resumo", [
    ["Conciliação de Fornecedores — Balancete x Planilha do Financeiro"], [escopo === "completo" ? "Relatório completo" : "Relatório de pendências"], [],
    ["Empresa", r.empresaNome], ["CNPJ", cnpjFmt], ["Balancete", `${fmtData(r.periodo.de)} a ${fmtData(r.periodo.ate)}`], ["Posição em", fmtData(r.dataCorte)],
    ["Planilha do financeiro", [r.planilha.titulo, r.planilha.emissaoTexto, r.planilha.periodoTexto].filter(Boolean).join(" — ")], ["Títulos a pagar na planilha", r.planilha.titulos],
    ["Razão", r.temRazao && r.razaoPeriodo ? `${fmtData(r.razaoPeriodo.de)} a ${fmtData(r.razaoPeriodo.ate)}` : "não enviado"], [],
    ["Fornecedores no balancete", t.balancete], ["Em aberto na planilha (na data)", t.planilhaAberto], ["Diferença (balancete − planilha)", t.diferenca], [],
    ["Conferem", t.conferem], ["Saldo diferente", t.divergentes], ["Só no balancete", t.soBalancete], ["Só na planilha", t.soPlanilha],
    ...(r.avisos.length ? [[], ["Leitura dos arquivos"], ...r.avisos.map((a) => [a])] : []),
  ], [34, 70]);
  aba("Fornecedores", [
    ["Situação", "Fornecedor", "Conta", "Classificação", "Nome na planilha", "Saldo no balancete", "Em aberto na planilha", "Diferença", "Constatação"],
    ...itens.map((i) => [ROTULO_SITUACAO_FORN[i.situacao], i.nome, i.conta ? i.conta.codigo : "", i.conta ? i.conta.classificacao : "", i.planilha ? i.planilha.nomes.join(" · ") : "", i.conta ? i.saldoBalancete : "", i.planilha ? i.abertoPlanilha : "", i.diferenca, i.motivo]),
  ], [16, 46, 8, 16, 40, 18, 20, 14, 100]);
  aba("Ocorrências", [
    ["Fornecedor", "Conta", "Ocorrência", "Documento", "Data", "Valor", "Detalhe"],
    ...itens.flatMap((i) => ocorrenciasDe(i).map((o) => [i.nome, i.conta ? i.conta.codigo : "", o.tipo, o.ref, d(o.data), o.valor, o.texto])),
  ], [46, 8, 56, 18, 12, 14, 120]);
  aba("Títulos da planilha", [
    ["Fornecedor", "Nome na planilha", "Nº Doc", "Parcela", "Faturamento", "Vencimento", "Baixa", "Histórico", "Valor", "Na data do balancete"],
    ...itens.flatMap((i) => (i.planilha ? i.planilha.titulos : []).map((x) => [i.nome, x.nome, x.doc, x.parcela, d(x.faturamento), d(x.vencimento), d(x.baixa), x.historico, x.valor, x.aberto ? "Em aberto" : x.motivoFora])),
  ], [46, 40, 14, 9, 12, 12, 12, 50, 14, 28]);
  if (r.temRazao) aba("Razão", [
    ["Fornecedor", "Conta", "Data", "Lançamento", "Nota", "Histórico", "Débito", "Crédito", "Situação"],
    ...itens.flatMap((i) => (i.razao ? i.razao.lancamentos : []).map((l) => [i.nome, i.conta ? i.conta.codigo : "", d(l.data), l.numero, l.nota, [l.contrapartida, l.historico].filter(Boolean).join(" — "), l.debito || "", l.credito || "", l.marca])),
  ], [46, 8, 12, 12, 12, 70, 14, 14, 70]);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx", compression: true }) as Buffer;
}
