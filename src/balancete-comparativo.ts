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

export function analisarRazao(rz: ContaRazao, conta: ContaBalancete, titulos: TituloItem[], inicioRazao: string): AnaliseRazao {
  const lancs = rz.lancamentos.map((l) => ({ ...l, marca: "" }));
  const creditos = lancs.filter((l) => l.credito > 0), debitos = lancs.filter((l) => l.debito > 0);
  // Uma nota pode entrar em mais de um lançamento (produtos + frete, dois CFOPs): o que se paga é a soma deles.
  type Grupo = { nota: string; data: string; lancs: typeof lancs; total: number; restante: number; parcela: number; nParc: number; pagas: number; parciais: number; ultimoPgto: string; conjunto?: boolean };
  const grupos: Grupo[] = [];
  for (const c of creditos) {
    const g = c.nota ? grupos.find((x) => x.nota === c.nota) : undefined;
    if (g) { g.lancs.push(c); g.total = r2(g.total + c.credito); g.restante = g.total; }
    else grupos.push({ nota: c.nota, data: c.data, lancs: [c], total: c.credito, restante: c.credito, parcela: 0, nParc: 0, pagas: 0, parciais: 0, ultimoPgto: "" });
  }
  // 0) Um documento do financeiro pode juntar duas ou mais notas do mesmo dia (peças + mão de obra) e parcelar a soma.
  //    A planilha só traz as parcelas em aberto ("2/2" de R$ 400,00 → documento de R$ 800,00): quando nenhuma nota
  //    sozinha vale o total do documento e existe uma única combinação de notas da mesma data (± 3 dias) que soma
  //    esse total, elas passam a ser tratadas como uma só — e os pagamentos das parcelas casam com o conjunto.
  {
    const diasEntre = (a: string, b: string | null) => (b ? Math.abs(Date.parse(a) - Date.parse(b)) / 86400000 : 9999);
    const porDoc = new Map<string, TituloItem[]>();
    for (const t of titulos) { const m = /^(\d+)\s*\/\s*(\d+)$/.exec(t.parcela || ""); if (t.doc && m && Number(m[2]) >= 2 && (t.faturamento || "") >= inicioRazao) porDoc.set(t.doc, [...(porDoc.get(t.doc) || []), t]); }
    const totaisDoc = [...porDoc.values()].map((ts) => ({ ts, total: r2((Number(/\/\s*(\d+)$/.exec(ts[0].parcela)![1]) * ts.reduce((a, t) => a + t.valor, 0)) / ts.length) }));
    for (const { ts, total } of totaisDoc) {
      const viz = grupos.filter((g) => diasEntre(g.data, ts[0].faturamento) <= 3);
      if (viz.length < 2 || viz.length > 14 || viz.some((g) => Math.abs(g.total - total) <= 0.05)) continue;
      const achados: Grupo[][] = [];
      const busca = (ini: number, escolhidos: Grupo[], soma: number) => {
        if (achados.length > 1) return;
        if (escolhidos.length >= 2 && Math.abs(soma - total) <= 0.05) { achados.push([...escolhidos]); return; }
        if (escolhidos.length === 4 || soma > total + 0.05) return;
        for (let k = ini; k < viz.length; k++) busca(k + 1, [...escolhidos, viz[k]], r2(soma + viz[k].total));
      };
      busca(0, [], 0);
      if (achados.length !== 1) continue;
      const [base, ...resto] = achados[0];
      for (const g of resto) { base.lancs.push(...g.lancs); base.total = r2(base.total + g.total); grupos.splice(grupos.indexOf(g), 1); }
      base.nota = achados[0].map((g, k) => (k === 0 ? g.nota : g.nota) || `lanç. ${g.lancs[0].numero || "s/nº"}`).join(" e ");
      base.restante = base.total; base.conjunto = true;
    }
  }
  const refG = (g: Grupo) => (g.conjunto ? " das notas " + g.nota : g.nota ? " da nota " + g.nota : ` do lançamento ${g.lancs[0].numero || "s/nº"}`);
  const baixa = (g: Grupo, d: (typeof lancs)[number], marca: string) => { g.restante = r2(g.restante - d.debito); if (g.restante < 0.011) g.restante = 0; g.ultimoPgto = d.data; d.marca = marca; };
  // 1) Pagamentos na ordem em que aconteceram. Cada um procura, nesta ordem: a nota citada no próprio histórico;
  //    a nota cujo saldo é exatamente o valor pago (primeiro a que já vinha sendo paga em parcelas, depois a mais
  //    antiga); a próxima parcela de uma nota parcelada; ou a 1ª parcela de uma nota que vale N × o valor pago.
  const emOrdem = [...debitos].sort((a, b) => (a.data < b.data ? -1 : a.data > b.data ? 1 : 0));
  for (const d of emOrdem) {
    const cand = grupos.filter((g) => g.restante > 0.009 && g.data <= d.data);
    const citada = d.nota ? cand.find((g) => g.nota === d.nota && d.debito <= g.restante + 0.011) : undefined;
    if (citada) { if (!perto(citada.restante, d.debito)) citada.parciais++; baixa(citada, d, `pagamento${refG(citada)} (citada no histórico)`); continue; }
    const exatas = cand.filter((g) => perto(g.restante, d.debito));
    const exata = exatas.find((g) => g.restante < g.total - 0.009) || exatas[0];
    if (exata) {
      if (exata.parcela) { exata.pagas++; baixa(exata, d, `parcela ${exata.pagas}/${exata.nParc}${refG(exata)}`); }
      else baixa(exata, d, `pagamento${refG(exata)}`);
      continue;
    }
    const emCurso = cand.find((g) => g.parcela && perto(g.parcela, d.debito) && g.restante >= d.debito - 0.011);
    if (emCurso) { emCurso.pagas++; baixa(emCurso, d, `parcela ${emCurso.pagas}/${emCurso.nParc}${refG(emCurso)}`); continue; }
    const nova = cand.find((g) => { if (!perto(g.restante, g.total)) return false; const n = Math.round(g.total / d.debito); return n >= 2 && n <= 36 && Math.abs(n * d.debito - g.total) <= 0.05; });
    if (nova) { nova.parcela = d.debito; nova.nParc = Math.round(nova.total / d.debito); nova.pagas = 1; baixa(nova, d, `parcela 1/${nova.nParc}${refG(nova)}`); continue; }
    // Duas ou três notas do mesmo dia (peças + serviço) cobradas juntas: o pagamento é 1/N da soma delas. Só quando
    // existe uma única combinação possível.
    const intactas = cand.filter((g) => perto(g.restante, g.total) && !g.conjunto);
    const combos: { gs: Grupo[]; n: number }[] = [];
    for (let a = 0; a < intactas.length && combos.length < 2; a++) for (let b = a + 1; b < intactas.length && combos.length < 2; b++) {
      if (intactas[a].data !== intactas[b].data) continue;
      const tenta = (gs: Grupo[]) => { const t = r2(gs.reduce((x, g) => x + g.total, 0)); const n = Math.round(t / d.debito); if (n >= 1 && n <= 12 && Math.abs(n * d.debito - t) <= 0.05) combos.push({ gs, n }); };
      tenta([intactas[a], intactas[b]]);
      for (let c = b + 1; c < intactas.length; c++) if (intactas[c].data === intactas[a].data) tenta([intactas[a], intactas[b], intactas[c]]);
    }
    if (combos.length === 1) {
      const { gs, n } = combos[0]; const [base, ...resto] = gs;
      const nomes = gs.map((g) => g.nota || `lanç. ${g.lancs[0].numero || "s/nº"}`).join(" e ");
      for (const g of resto) { base.lancs.push(...g.lancs); base.total = r2(base.total + g.total); grupos.splice(grupos.indexOf(g), 1); }
      base.nota = nomes; base.restante = base.total; base.conjunto = true;
      if (n === 1) baixa(base, d, `pagamento${refG(base)}`);
      else { base.parcela = d.debito; base.nParc = n; base.pagas = 1; baixa(base, d, `parcela 1/${n}${refG(base)}`); }
    }
  }
  // 1b) Parcela paga antes de a nota ser lançada (até 45 dias): pagamento que sobrou com o valor da parcela de uma
  //     nota parcelada que ainda tem saldo.
  for (const d of emOrdem.filter((x) => !x.marca)) {
    const g = grupos.find((x) => x.parcela && perto(x.parcela, d.debito) && x.restante >= d.debito - 0.011 && d.data < x.data && (Date.parse(x.data) - Date.parse(d.data)) / 86400000 <= 45);
    if (g) { g.pagas++; baixa(g, d, `parcela${refG(g)}, paga antes do lançamento da nota`); }
  }
  // 2) Nota paga com diferença pequena (juros, desconto, retenção): um débito a até 5 dias da nota e a até 0,5% do valor.
  const dias = (a: string, b: string | null) => (b ? Math.abs(Date.parse(a) - Date.parse(b)) / 86400000 : 9999);
  const comDiferenca: { g: Grupo; d: LancRazao; dif: number }[] = [];
  for (const g of grupos.filter((x) => perto(x.restante, x.total))) {
    const d = debitos.filter((x) => !x.marca && dias(g.data, x.data) <= 5 && Math.abs(x.debito - g.total) <= g.total * 0.005).sort((a, b) => Math.abs(a.debito - g.total) - Math.abs(b.debito - g.total))[0];
    if (!d) continue;
    const dif = r2(g.total - d.debito);
    if (perto(dif, 0)) { baixa(g, d, `pagamento${refG(g)}`); continue; } // mesmo valor, pago poucos dias antes de a nota ser lançada
    d.marca = `pagamento${refG(g)} com diferença de R$ ${fmt(dif)}`;
    g.lancs.forEach((c) => (c.marca = `paga em ${fmtData(d.data)} com diferença de R$ ${fmt(dif)}`));
    g.restante = 0; g.ultimoPgto = d.data; comDiferenca.push({ g, d, dif });
  }
  // 3) Pagamentos sem nota identificada (valor que junta várias notas, pagamento por conta, cheque): quitam primeiro
  //    o saldo que vinha de antes; o que passar disso abate as notas em aberto, da mais antiga para a mais nova. Assim
  //    o que resta em aberto nas notas é exatamente o saldo da conta. Só se aplica quando as notas comportam o excedente.
  let anteriorQuitado = false;
  if (rz.saldoAnterior !== null && rz.saldoAnterior > -0.011) {
    const livres = emOrdem.filter((x) => !x.marca);
    let excedente = r2(livres.reduce((a, d) => a + d.debito, 0) - Math.max(0, rz.saldoAnterior));
    const ultima = livres.length ? livres[livres.length - 1].data : "";
    const cabe = (gs: Grupo[]) => r2(gs.reduce((a, g) => a + g.restante, 0)) >= excedente - 0.011;
    const todas = grupos.filter((g) => g.restante > 0.009).sort((a, b) => (a.data < b.data ? -1 : a.data > b.data ? 1 : 0));
    const ateUltima = todas.filter((g) => g.data <= ultima);
    const abertas = cabe(ateUltima) ? ateUltima : todas; // de preferência só notas anteriores ao último pagamento
    if (livres.length && excedente > 0.009 && cabe(abertas)) {
      const tocadas: Grupo[] = [];
      for (const g of abertas) {
        if (excedente < 0.011) break;
        const usa = Math.min(g.restante, excedente);
        g.restante = r2(g.restante - usa); if (g.restante < 0.011) g.restante = 0;
        excedente = r2(excedente - usa); g.ultimoPgto = ultima; g.parciais++; tocadas.push(g);
      }
      const refs = tocadas.map((g) => g.nota || `lançamento ${g.lancs[0].numero || "s/nº"}`).join(", ");
      for (const d of livres) d.marca = rz.saldoAnterior > 0.009 ? `pagamento sem nota identificada: abatido do saldo anterior e da(s) nota(s) ${refs}` : `pagamento sem nota identificada: abatido da(s) nota(s) ${refs}`;
      anteriorQuitado = true;
    }
  }
  for (const g of grupos) {
    if (g.lancs.some((c) => c.marca)) continue;
    const pago = r2(g.total - g.restante);
    let txt = "";
    if (g.restante < 0.011) txt = g.nParc && !g.parciais ? `paga em ${g.nParc} parcelas de R$ ${fmt(g.parcela)}` : g.parciais ? `quitada até ${fmtData(g.ultimoPgto)}` : `paga em ${fmtData(g.ultimoPgto)}`;
    else if (pago > 0.009) txt = g.nParc && !g.parciais ? `${g.pagas} de ${g.nParc} parcelas de R$ ${fmt(g.parcela)} pagas — resta R$ ${fmt(g.restante)}` : `paga em parte (R$ ${fmt(pago)}) — resta R$ ${fmt(g.restante)}`;
    if (txt) g.lancs.forEach((c) => (c.marca = txt));
  }
  const emAberto = grupos.filter((g) => g.restante > 0.009);
  const debSoltos = debitos.filter((d) => !d.marca);
  const abertos = titulos.filter((t) => t.aberto);
  const doPeriodo = abertos.filter((t) => (t.faturamento || "") >= inicioRazao), antigos = abertos.filter((t) => (t.faturamento || "") < inicioRazao);
  const usados = new Set<TituloItem>();
  const valorDiferente: { g: Grupo; resta: number; naPlanilha: number; n: number; docs?: string }[] = [];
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
  // 3b) O que sobrou dos dois lados e fecha no total: notas pagas em parte × parcelas em aberto da planilha. Com o
  //     total igual não há pendência; com diferença pequena (até 0,5%), a pendência é só essa diferença.
  let difTotal: { contab: number; plan: number; notas: string } | null = null;
  {
    const gs = emAberto.filter((g) => g.restante > 0.009), ts = doPeriodo.filter((t) => !usados.has(t));
    const a = r2(gs.reduce((x, g) => x + g.restante, 0)), b = somaT(ts);
    if (gs.length && ts.length && Math.abs(a - b) <= Math.max(0.011, b * 0.005)) {
      const notas = gs.map((g) => g.nota || `lançamento ${g.lancs[0].numero || "s/nº"}`).join(", ");
      if (!perto(a, b)) difTotal = { contab: a, plan: b, notas };
      for (const g of gs) casa(g, [], `confere no total com ${ts.length} título(s) da planilha (R$ ${fmt(b)})`);
      ts.forEach((t) => usados.add(t));
    }
  }
  // 3c) Nota em aberto e título em aberto da mesma data (± 3 dias) com valores diferentes: é a mesma compra, lançada
  //     com outro valor no financeiro — uma ocorrência só (a diferença), e não duas. Só quando não há outra nota
  //     em aberto disputando esses títulos.
  {
    const gs = emAberto.filter((g) => g.restante > 0.009);
    for (const g of gs) {
      const ts = doPeriodo.filter((t) => !usados.has(t) && dias(g.data, t.faturamento) <= 3);
      if (!ts.length || gs.some((o) => o !== g && o.restante > 0.009 && ts.some((t) => dias(o.data, t.faturamento) <= 3))) continue;
      const naPlanilha = somaT(ts), resta = g.restante, docs = [...new Set(ts.map((t) => t.doc || "s/nº"))].join(", ");
      casa(g, ts, `doc ${docs} da planilha com valor diferente: R$ ${fmt(naPlanilha)} (contabilidade: R$ ${fmt(resta)})`);
      valorDiferente.push({ g, resta, naPlanilha, n: ts.length, docs });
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
  const contabAnt = rz.saldoAnterior === null ? null : anteriorQuitado ? 0 : r2(rz.saldoAnterior - debSoltos.reduce((a, l) => a + l.debito, 0));
  const planAnt = somaT(antigos);
  const pontos: PontoRazao[] = [];
  const resumo = { push: (texto: string, tipo: TipoPonto, ref: string, data: string | null, valor: number) => { pontos.push({ tipo, ref, data, valor: r2(valor), texto }); } };
  for (const g of semTitulo) {
    const c = g.lancs[0];
    resumo.push(`${g.nota ? (g.conjunto ? "Notas " : "Nota ") + g.nota : "Lançamento " + (c.numero || "s/nº")} de ${fmtData(g.data)}, R$ ${fmt(g.total)}${perto(g.restante, g.total) ? "" : `, paga em parte (R$ ${fmt(g.total - g.restante)}), resta R$ ${fmt(g.restante)}`}: em aberto na contabilidade e a planilha não tem título em aberto desse valor — conferir se já foi paga e falta a baixa na contabilidade (lançamento ${g.lancs.map((x) => x.numero || "s/nº").join(", ")}).`, "so_contabilidade", g.nota ? (g.conjunto ? "Notas " : "Nota ") + g.nota : "Lançamento " + (c.numero || "s/nº"), g.data, g.restante);
  }
  for (const v of valorDiferente.filter((x) => x.docs)) resumo.push(`${v.g.nota ? (v.g.conjunto ? "Notas " : "Nota ") + v.g.nota : "Lançamento " + (v.g.lancs[0].numero || "s/nº")} de ${fmtData(v.g.data)}: em aberto na contabilidade por R$ ${fmt(v.resta)} e na planilha por R$ ${fmt(v.naPlanilha)} (doc ${v.docs}, mesma data) — diferença de R$ ${fmt(v.resta - v.naPlanilha)}: conferir o valor do título no financeiro, ou se parte da nota foi paga ou lançada em outro fornecedor.`, "valor_diferente", v.g.nota ? "Nota " + v.g.nota : "Lançamento " + (v.g.lancs[0].numero || "s/nº"), v.g.data, v.resta - v.naPlanilha);
  for (const v of valorDiferente.filter((x) => !x.docs)) resumo.push(`Nota ${v.g.nota} de ${fmtData(v.g.data)}: na contabilidade resta R$ ${fmt(v.resta)} e a planilha tem ${v.n} título(s) do doc ${v.g.nota} em aberto somando R$ ${fmt(v.naPlanilha)} — diferença de R$ ${fmt(v.resta - v.naPlanilha)} (parcela paga sem baixa na contabilidade, ou baixada a mais).`, "valor_diferente", "Nota " + v.g.nota, v.g.data, v.resta - v.naPlanilha);
  if (difTotal) resumo.push(`Nota(s) ${difTotal.notas}: na contabilidade resta R$ ${fmt(difTotal.contab)} e os títulos em aberto na planilha somam R$ ${fmt(difTotal.plan)} — diferença de R$ ${fmt(difTotal.contab - difTotal.plan)} (arredondamento de parcelas, juros ou desconto).`, "valor_diferente", "Nota(s) " + difTotal.notas, null, difTotal.contab - difTotal.plan);
  if (comDiferenca.length) resumo.push(`${comDiferenca.length} nota(s) paga(s) com valor diferente do lançado (${comDiferenca.map((x) => `${x.g.nota ? "nota " + x.g.nota : "lançamento " + (x.g.lancs[0].numero || "s/nº")}: R$ ${fmt(x.dif)}`).join("; ")}) — a diferença somada, R$ ${fmt(comDiferenca.reduce((a, x) => a + x.dif, 0))}, fica no saldo da conta até ser ajustada (juros, desconto ou retenção).`, "paga_com_diferenca", `${comDiferenca.length} nota(s)`, null, comDiferenca.reduce((a, x) => a + x.dif, 0));
  for (const t of titulosSoPlanilha) resumo.push(`Título doc ${t.doc || "s/nº"} de ${fmtData(t.faturamento)}, R$ ${fmt(t.valor)} (${t.historico || "sem histórico"}): em aberto na planilha e sem nota em aberto desse valor no razão — conferir se a nota foi lançada.`, "so_planilha", "Doc " + (t.doc || "s/nº"), t.faturamento, t.valor);
  // Com o saldo da conta igual ao em aberto da planilha, esse pagamento foi de saldo anterior: não é pendência.
  if (!perto(conta.saldoAtual, somaT(abertos))) for (const p of pagos) resumo.push(`Pagamento de R$ ${fmt(p.lanc.debito)} em ${fmtData(p.lanc.data)} (lançamento ${p.lanc.numero || "s/nº"}): a planilha ainda mostra em aberto o título doc ${p.titulo.doc || "s/nº"} desse valor.`, "pago_contabilidade", "Doc " + (p.titulo.doc || "s/nº"), p.lanc.data, p.lanc.debito);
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

// Refaz a análise do razão de uma análise já gravada (os lançamentos ficam guardados no resultado), para que
// correções na regra de casamento valham também para as análises antigas, sem reenviar os arquivos.
// Título lançado no financeiro em nome de outro credor (ex.: "ADIANTAMENTO CERCAS - NF 72926 AGROMINA", no nome do
// empreiteiro) que cita no histórico o número de uma nota de fornecedor: passa a contar no fornecedor dono da nota.
// Só quando o dono é inequívoco: um único fornecedor tem essa nota no razão; havendo mais de um, o que tiver o nome
// citado no histórico; senão, o que tiver a nota na mesma data (± 3 dias). Sem isso, o título fica onde está.
const NF_NO_HISTORICO = /\bNFS?-?E?[\s.\-:ºº°]*(?:N[º°o.]*\s*)?0*(\d{2,9})\b/i;
function correlacionarTitulosPorNota(r: ResultadoFornecedores): void {
  const donos = new Map<string, { item: ItemFornecedor; data: string; total: number }[]>();
  for (const i of r.itens) {
    if (!i.conta || !i.razao || !Array.isArray(i.razao.lancamentos)) continue;
    const porNota = new Map<string, { data: string; total: number }>();
    for (const l of i.razao.lancamentos) if (l.credito > 0 && l.nota) { const e = porNota.get(l.nota) || { data: l.data, total: 0 }; e.total = r2(e.total + l.credito); porNota.set(l.nota, e); }
    for (const [nota, e] of porNota) donos.set(nota, [...(donos.get(nota) || []), { item: i, ...e }]);
  }
  const diasEntre = (a: string, b: string | null) => (b ? Math.abs(Date.parse(a) - Date.parse(b)) / 86400000 : 9999);
  const tokens = (s: string) => semAcento(s.toUpperCase()).replace(/[^A-Z0-9 ]/g, " ").split(/\s+/).filter((t) => t.length >= 4 && !STOP_NOME.has(t) && !/^\d+$/.test(t));
  const mexidos = new Map<ItemFornecedor, Set<string>>();
  const origens = new Set<ItemFornecedor>();
  for (const x of [...r.itens]) {
    if (!x.planilha) continue;
    for (const t of [...x.planilha.titulos]) {
      if (!t.aberto) continue;
      const m = NF_NO_HISTORICO.exec(t.historico || "");
      if (!m) continue;
      let cands = (donos.get(m[1]) || []).filter((c) => c.total >= t.valor - 0.011);
      if (cands.some((c) => c.item === x)) continue; // a nota é do próprio credor do título
      if (cands.length > 1) { const resto = tokens((t.historico || "").slice(m.index + m[0].length)); const porNome = cands.filter((c) => tokens(c.item.nome).some((k) => resto.includes(k))); if (porNome.length) cands = porNome; }
      if (cands.length > 1) cands = cands.filter((c) => diasEntre(c.data, t.faturamento) <= 3);
      if (cands.length !== 1) continue;
      const y = cands[0].item;
      x.planilha.titulos.splice(x.planilha.titulos.indexOf(t), 1);
      const credor = x.planilha.nomes[0] || x.nome;
      if (!y.planilha) y.planilha = { nomes: [], aberto: 0, faturadoDepois: 0, titulos: [] };
      y.planilha.titulos.push({ ...t, historico: `${t.historico} (no financeiro em nome de ${credor})` });
      mexidos.set(y, (mexidos.get(y) || new Set()).add(credor)); origens.add(x);
    }
  }
  if (!mexidos.size) return;
  const soma = (ts: TituloItem[]) => r2(ts.filter((t) => t.aberto).reduce((a, t) => a + t.valor, 0));
  const refaz = (i: ItemFornecedor, credores: Set<string> | null) => {
    const aberto = i.planilha ? soma(i.planilha.titulos) : 0;
    if (i.planilha) i.planilha.aberto = aberto;
    i.abertoPlanilha = aberto; i.diferenca = r2(i.saldoBalancete - aberto);
    if (!i.conta) { i.motivo = i.motivo; return; }
    i.situacao = perto(i.diferenca, 0) ? "ok" : i.planilha && i.planilha.titulos.length ? "divergente" : "so_balancete";
    let motivo = i.situacao === "ok" ? "" : i.situacao === "so_balancete" ? i.motivo : i.diferenca > 0 ? `A contabilidade tem R$ ${fmt(i.diferenca)} a mais em aberto do que a planilha.` : `A planilha tem R$ ${fmt(-i.diferenca)} a mais em aberto do que a contabilidade.`;
    if (credores) motivo += `${motivo ? " " : ""}Considerados os títulos lançados no financeiro em nome de ${[...credores].join(", ")}, identificados pelo número da nota no histórico.`;
    i.motivo = motivo;
  };
  for (const [y, credores] of mexidos) refaz(y, credores);
  for (const x of origens) if (!mexidos.has(x)) refaz(x, null);
  r.itens = r.itens.filter((i) => i.conta || i.abertoPlanilha > 0.009); // credor só do financeiro que ficou sem título em aberto
  const ordem: Record<SituacaoFornecedor, number> = { divergente: 0, so_balancete: 1, so_planilha: 2, ok: 3 };
  r.itens.sort((a, b) => ordem[a.situacao] - ordem[b.situacao] || Math.abs(b.diferenca) - Math.abs(a.diferenca) || a.nome.localeCompare(b.nome));
  const n = (s: SituacaoFornecedor) => r.itens.filter((i) => i.situacao === s).length;
  r.totais = { ...r.totais, conferem: n("ok"), divergentes: n("divergente"), soBalancete: n("so_balancete"), soPlanilha: n("so_planilha") };
}

export function reanalisarFornecedores(r: ResultadoFornecedores): ResultadoFornecedores {
  const inicio = r.razaoPeriodo?.de || r.periodo.de || r.dataCorte.slice(0, 8) + "01";
  try { correlacionarTitulosPorNota(r); } catch { /* mantém como gravado */ }
  for (const i of r.itens) {
    if (!i.razao || !i.conta || !Array.isArray(i.razao.lancamentos)) continue;
    try {
      const lancs: LancRazao[] = i.razao.lancamentos.map((l) => ({ data: l.data, numero: l.numero, contrapartida: l.contrapartida, historico: l.historico, debito: l.debito, credito: l.credito, nota: l.nota }));
      i.razao = analisarRazao({ codigo: i.conta.codigo, classificacao: i.conta.classificacao, nome: i.conta.nome, saldoAnterior: i.razao.saldoAnterior, lancamentos: lancs }, i.conta, i.planilha ? i.planilha.titulos : [], inicio);
    } catch { /* mantém a análise gravada */ }
  }
  return r;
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

// Texto de constatação gravado na análise, no tom de documento do escritório (sem travessão no meio da frase).
const txtDoc = (s: any) => escH(String(s ?? "").replace(/\s+—\s+/g, ": "));
const SITUACAO_DOC: Record<SituacaoFornecedor, string> = { ok: "Confere", divergente: "Saldo divergente", so_balancete: "Somente no balancete", so_planilha: "Somente no financeiro" };

// Relatório em A4 retrato no papel timbrado do escritório (mesmo padrão dos demais relatórios: imagem de fundo
// + tabela com cabeçalho/rodapé vazios reservando o espaço do timbrado em toda página).
export function relatorioFornecedoresHtml(r: ResultadoFornecedores, escopo: EscopoRelatorio, cnpjFmt: string, rodape: string, timbrado: string | null = null): string {
  const pend = r.itens.filter((i) => i.situacao !== "ok"), oks = r.itens.filter((i) => i.situacao === "ok");
  const t = r.totais;
  const linhaResumo = (i: ItemFornecedor) => `<tr><td>${escH(i.conta ? i.conta.codigo : "")}</td><td>${escH(i.nome)}${i.nomeAproximado && i.planilha ? `<div class="obs">No financeiro: ${escH(i.planilha.nomes.join("; "))}</div>` : ""}</td><td>${SITUACAO_DOC[i.situacao]}</td>
    <td class="n">${i.conta ? saldoTxt(i.saldoBalancete) : ""}</td><td class="n">${i.planilha ? fmt(i.abertoPlanilha) : ""}</td><td class="n"><b>${fmt(i.diferenca)}</b></td></tr>`;
  const tabelaResumo = (lista: ItemFornecedor[]) => {
    const sb = r2(lista.reduce((a, i) => a + (i.conta ? i.saldoBalancete : 0), 0)), sp = r2(lista.reduce((a, i) => a + (i.planilha ? i.abertoPlanilha : 0), 0));
    return `<table class="rep"><colgroup><col style="width:8%"><col style="width:36%"><col style="width:17%"><col style="width:13%"><col style="width:13%"><col style="width:13%"></colgroup>
    <thead><tr><th>Conta</th><th>Fornecedor</th><th>Situação</th><th class="n">Balancete</th><th class="n">Financeiro</th><th class="n">Diferença</th></tr></thead><tbody>${lista.map(linhaResumo).join("")}
    <tr class="tot"><td colspan="3">Total (${lista.length})</td><td class="n">${saldoTxt(sb)}</td><td class="n">${fmt(sp)}</td><td class="n">${fmt(r2(sb - sp))}</td></tr></tbody></table>`;
  };
  const bloco = (i: ItemFornecedor, idx: number) => {
    const oc = ocorrenciasDe(i);
    const abertos = i.planilha ? i.planilha.titulos.filter((x) => x.aberto) : [];
    return `<div class="forn"><div class="forn-head">${idx + 1}. ${escH(i.nome)}${i.conta ? ` <span class="ct">Conta ${escH(i.conta.codigo)} (${escH(i.conta.classificacao)})</span>` : ""}</div>
      <table class="rep nums"><tr><td>Situação: <b>${SITUACAO_DOC[i.situacao]}</b></td><td>Saldo no balancete: <b>${i.conta ? saldoTxt(i.saldoBalancete) : "não consta"}</b></td><td>Em aberto no financeiro: <b>${i.planilha ? fmt(i.abertoPlanilha) : "não consta"}</b></td><td>Diferença: <b>${fmt(i.diferenca)}</b></td></tr></table>
      ${i.planilha && i.nomeAproximado ? `<p class="obs">Nome no controle financeiro: ${escH(i.planilha.nomes.join("; "))}.</p>` : ""}
      ${i.motivo ? `<p class="obs">${txtDoc(i.motivo)}</p>` : ""}
      ${oc.length ? `<div class="sub">Lançamentos a verificar</div><table class="rep"><colgroup><col style="width:24%"><col style="width:12%"><col style="width:10%"><col style="width:12%"><col style="width:42%"></colgroup><thead><tr><th>Ocorrência</th><th>Documento</th><th>Data</th><th class="n">Valor</th><th>Observação</th></tr></thead><tbody>
        ${oc.map((o) => `<tr><td>${txtDoc(o.tipo)}</td><td>${escH(o.ref === "—" ? "" : o.ref)}</td><td style="white-space:nowrap;">${o.data ? fmtData(o.data) : ""}</td><td class="n">${fmt(o.valor)}</td><td>${txtDoc(o.texto)}</td></tr>`).join("")}</tbody></table>` : ""}
      ${abertos.length ? `<div class="sub">Títulos em aberto no controle financeiro em ${fmtData(r.dataCorte)}</div><table class="rep"><colgroup><col style="width:15%"><col style="width:12%"><col style="width:12%"><col style="width:47%"><col style="width:14%"></colgroup><thead><tr><th>Documento</th><th>Faturamento</th><th>Vencimento</th><th>Histórico</th><th class="n">Valor</th></tr></thead><tbody>
        ${abertos.map((x) => `<tr><td>${escH(x.doc || "")}${x.parcela ? ` (${escH(x.parcela)})` : ""}</td><td>${x.faturamento ? fmtData(x.faturamento) : ""}</td><td>${x.vencimento ? fmtData(x.vencimento) : ""}</td><td>${escH(x.historico || "")}</td><td class="n">${fmt(x.valor)}</td></tr>`).join("")}
        <tr class="tot"><td colspan="4">Total em aberto</td><td class="n">${fmt(i.abertoPlanilha)}</td></tr></tbody></table>` : ""}</div>`;
  };
  const conclusao = pend.length
    ? `Dos ${r.itens.length} fornecedores analisados, ${t.conferem} apresentam saldo contábil igual ao valor em aberto no controle financeiro e ${pend.length} apresentam pendência: ${t.divergentes} com saldo divergente, ${t.soBalancete} com saldo somente no balancete e ${t.soPlanilha} com títulos em aberto somente no controle financeiro.`
    : `O saldo de fornecedores do balancete confere com o controle financeiro nos ${t.conferem} fornecedores analisados.`;
  let sec = 0;
  const h2 = (txt: string) => `<h2>${++sec}. ${txt}</h2>`;
  const corpo = `
  <h1>Conciliação de Fornecedores</h1>
  <p class="subt">Balancete contábil x controle financeiro de contas a pagar${escopo === "completo" ? "" : " (pendências)"}</p>
  <table class="id">
    <tr><td>Empresa</td><td><b>${escH(r.empresaNome)}</b></td><td>CNPJ</td><td>${escH(cnpjFmt)}</td></tr>
    <tr><td>Balancete</td><td>${fmtData(r.periodo.de)} a ${fmtData(r.periodo.ate)}</td><td>Posição em</td><td><b>${fmtData(r.dataCorte)}</b></td></tr>
    <tr><td>Controle financeiro</td><td>${[r.planilha.titulo, r.planilha.emissaoTexto, r.planilha.periodoTexto].filter(Boolean).map(escH).join(". ")}. ${r.planilha.titulos} títulos a pagar.</td><td>Razão</td><td>${r.temRazao && r.razaoPeriodo ? `${fmtData(r.razaoPeriodo.de)} a ${fmtData(r.razaoPeriodo.ate)}` : "Não apresentado"}</td></tr>
  </table>
  ${h2("Resumo")}
  <table class="rep res">
    <tr><td>Saldo da conta de fornecedores no balancete</td><td class="n">${fmt(t.balancete)}</td></tr>
    <tr><td>Títulos em aberto no controle financeiro em ${fmtData(r.dataCorte)}</td><td class="n">${fmt(t.planilhaAberto)}</td></tr>
    <tr class="tot"><td>Diferença (balancete menos financeiro)</td><td class="n">${fmt(t.diferenca)}</td></tr>
  </table>
  <p>${conclusao}</p>
  ${r.avisos.length ? `<p class="obs"><b>Observações sobre os arquivos recebidos:</b> ${r.avisos.map(txtDoc).join(" ")}</p>` : ""}
  <p class="obs">Critério: considera-se em aberto o título faturado até ${fmtData(r.dataCorte)} e não baixado até essa data. Saldo seguido de "D" indica saldo devedor na contabilidade. Valores em reais.</p>
  ${pend.length ? `${h2("Fornecedores com pendência")}${tabelaResumo(pend)}${h2("Detalhamento por fornecedor")}${pend.map(bloco).join("")}` : ""}
  ${escopo === "completo" ? `${h2("Fornecedores conferidos")}${oks.length ? tabelaResumo(oks) : "<p>Nenhum fornecedor com saldo conferido.</p>"}` : ""}
  <p class="rod">${txtDoc(rodape)}</p>`;
  const bg = timbrado ? `<img class="bg" src="${timbrado}">` : "";
  return `<!doctype html><html><head><meta charset="utf-8"><title>Conciliação de Fornecedores</title><style>
  @page { size: A4; margin: ${timbrado ? "0" : "16mm 14mm"}; }
  html, body { margin: 0; padding: 0; }
  body { font-family: Arial, Helvetica, sans-serif; color: #222; font-size: 9.5px; line-height: 1.4; }
  .bg { position: fixed; top: 0; left: 0; width: 210mm; height: 297mm; z-index: -1; }
  table.layout { width: ${timbrado ? "210mm" : "100%"}; border-collapse: collapse; }
  table.layout > thead td, table.layout > tfoot td, table.layout > tbody > tr > td.corpo { border: none; padding: 0; }
  .espaco-topo { height: ${timbrado ? "48mm" : "0"}; } .espaco-rodape { height: ${timbrado ? "38mm" : "0"}; }
  td.corpo { padding: 0 ${timbrado ? "20mm" : "0"} !important; vertical-align: top; }
  h1 { font-size: 14px; text-align: center; text-transform: uppercase; letter-spacing: .4px; margin: 0 0 2px; color: #222; }
  .subt { text-align: center; margin: 0 0 10px; color: #444; font-size: 10px; }
  h2 { font-size: 10.5px; text-transform: uppercase; margin: 14px 0 5px; padding-bottom: 2px; border-bottom: 1px solid #555; color: #222; break-after: avoid; }
  p { margin: 4px 0; text-align: justify; }
  table.id { width: 100%; border-collapse: collapse; margin: 0 0 4px; }
  table.id td { border: 1px solid #9a9a9a; padding: 3px 6px; vertical-align: top; }
  table.id td:nth-child(odd) { width: 15%; background: #f1f1f1; font-weight: bold; white-space: nowrap; } table.id td:nth-child(2) { width: 47%; }
  table.rep { border-collapse: collapse; width: 100%; table-layout: fixed; margin: 3px 0 6px; }
  table.rep th, table.rep td { border: 1px solid #9a9a9a; padding: 2.5px 5px; vertical-align: top; overflow-wrap: break-word; font-size: 8.6px; }
  table.rep th { background: #f1f1f1; text-align: left; font-weight: bold; }
  table.rep tr { break-inside: avoid; } table.rep thead { display: table-header-group; }
  table.rep tr.tot td { font-weight: bold; background: #f7f7f7; }
  table.res { width: 70%; } table.res td { font-size: 9.5px; } table.res td.n { width: 28%; }
  table.nums td { border: none; padding: 1px 8px 1px 0; font-size: 9px; }
  .n { text-align: right !important; white-space: nowrap; }
  .obs { color: #333; font-size: 8.8px; } td .obs { font-size: 8px; color: #444; }
  .sub { font-weight: bold; margin-top: 5px; font-size: 8.8px; break-after: avoid; }
  .forn { margin: 0 0 10px; }
  .forn-head { font-weight: bold; font-size: 10px; border-bottom: 1px solid #9a9a9a; padding-bottom: 2px; margin-bottom: 3px; break-after: avoid; }
  .forn-head .ct { font-weight: normal; font-size: 8.8px; color: #444; margin-left: 6px; }
  .rod { margin-top: 14px; color: #555; font-size: 8px; text-align: left; }
  </style></head><body>${bg}<table class="layout"><thead><tr><td class="espaco-topo"></td></tr></thead><tfoot><tr><td class="espaco-rodape"></td></tr></tfoot><tbody><tr><td class="corpo">${corpo}</td></tr></tbody></table></body></html>`;
}

export async function gerarPdfFornecedores(html: string): Promise<Buffer> {
  const { chromium } = require("playwright");
  const browser = await chromium.launch();
  try {
    // Mesma blindagem dos outros PDFs: JS desligado e rede bloqueada (só data:/about: passam).
    const page = await browser.newPage({ javaScriptEnabled: false });
    await page.route("**/*", (route: any) => {
      const url = route.request().url();
      if (url.startsWith("data:") || url === "about:blank") return route.continue();
      return route.abort();
    });
    await page.setContent(html, { waitUntil: "networkidle" });
    return (await page.pdf({ format: "A4", printBackground: true, preferCSSPageSize: true })) as Buffer;
  } finally {
    await browser.close();
  }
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
