// Identifica o TIPO de um documento recebido no atendimento (WhatsApp) e o setor que cuida dele.
// Tudo aqui é local: regras por palavras + os documentos que a equipe já confirmou ou corrigiu. Nenhum
// conteúdo sai do servidor. Só SUGERE — quem transfere a conversa é sempre uma pessoa.
// Na dúvida (nada encontrado, ou dois setores empatados) devolve setor null, de propósito.

export type SetorDoc = "dprh" | "contabil" | "fiscal";
export interface TipoDocumento {
  id: string;
  nome: string;
  setor: SetorDoc | null;
  /** [expressão, peso] procuradas no conteúdo, no nome do arquivo e na legenda (texto já normalizado). */
  regras: [RegExp, number][];
  /** Apelidos curtos: valem só no nome do arquivo e na legenda (soltos no conteúdo confundiriam). */
  apelido?: RegExp;
}

export const TIPOS_DOCUMENTO: TipoDocumento[] = [
  // ---- Fiscal ----
  { id: "das", nome: "Guia do Simples Nacional (DAS)", setor: "fiscal", apelido: /\b(das|simples nacional|simei)\b/,
    regras: [[/documento de arrecadacao do simples nacional/, 6], [/\bpgdas(-?d)?\b/, 4], [/simples nacional/, 1]] },
  { id: "nfse", nome: "Nota fiscal de serviço (NFS-e)", setor: "fiscal", apelido: /\bnfs-?e?\b/,
    regras: [[/\bdanfse\b/, 6], [/nota fiscal (eletronica )?de servicos?/, 5], [/\bnfs-?e\b/, 3], [/tomador d[eo]s? servicos?/, 2], [/prestador d[eo]s? servicos?/, 2]] },
  { id: "nfe", nome: "Nota fiscal de produto (NF-e)", setor: "fiscal", apelido: /\b(nf-?e?|danfe|notas? fisca(l|is))\b/,
    regras: [[/\bdanfe\b/, 5], [/documento auxiliar da nota fiscal/, 5], [/<nfeproc|<nfe\b|portalfiscal\.inf\.br\/nfe/, 8], [/chave de acesso/, 2], [/natureza da operacao/, 2], [/\bnf-?e\b/, 1]] },
  { id: "cupom", nome: "Cupom fiscal (NFC-e)", setor: "fiscal", apelido: /\b(cupom|nfc-?e)\b/,
    regras: [[/nota fiscal de consumidor/, 7], [/\bnfc-?e\b/, 4], [/cupom fiscal/, 5]] },
  { id: "cte", nome: "Conhecimento de transporte (CT-e)", setor: "fiscal", apelido: /\b(ct-?e|dacte)\b/,
    regras: [[/\bdacte\b/, 7], [/conhecimento de transporte/, 6], [/<cteproc|<cte\b|portalfiscal\.inf\.br\/cte/, 9]] },
  { id: "guia_estadual", nome: "Guia estadual (ICMS)", setor: "fiscal", apelido: /\b(icms|dae|gnre|dare)\b/,
    regras: [[/documento de arrecadacao estadual/, 6], [/guia nacional de recolhimento de tributos estaduais|\bgnre\b/, 6], [/secretaria (de estado )?da fazenda/, 1], [/icms (antecipad|substituicao|diferencial)/, 3]] },
  { id: "guia_iss", nome: "Guia municipal (ISS)", setor: "fiscal", apelido: /\b(iss|issqn)\b/,
    regras: [[/documento de arrecadacao municipal/, 5], [/imposto sobre servicos/, 3], [/\bissqn\b/, 2]] },
  { id: "darf", nome: "DARF de impostos", setor: "fiscal", apelido: /\bdarf\b/,
    regras: [[/documento de arrecadacao de receitas federais/, 5], [/\bdarf\b/, 2], [/\b(irpj|csll|cofins|pis\/pasep)\b/, 1]] },
  { id: "faturamento", nome: "Relatório de vendas / faturamento", setor: "fiscal", apelido: /\b(faturamento|vendas)\b/,
    regras: [[/(relatorio|resumo|total|mapa) (de |do |das? )?(faturamento|vendas)/, 5], [/faturamento (mensal|bruto|do mes)/, 4]] },
  { id: "parcelamento", nome: "Parcelamento de tributos", setor: "fiscal", apelido: /\bparcelamento\b/,
    regras: [[/parcelamento (do simples nacional|de debitos|ordinario|especial|tributario)/, 5], [/recibo de adesao ao parcelamento/, 6], [/recibo da negociacao.{0,40}parcelamento/, 7]] },
  { id: "pendencia_fiscal", nome: "Notificação ou situação fiscal", setor: "fiscal", apelido: /\b(notificacao fiscal|situacao fiscal|malha)\b/,
    regras: [[/termo de intimacao|auto de infracao/, 6], [/relatorio de situacao fiscal|extrato fiscal/, 6], [/notificacao de lancamento/, 5], [/termo de exclusao do simples/, 6]] },

  // ---- Folha de Pagamento / DP ----
  { id: "aso", nome: "Exame ocupacional (ASO)", setor: "dprh", apelido: /\baso\b/,
    regras: [[/atestado de saude ocupacional/, 9], [/\baso\b.{0,60}(admissional|demissional|periodico)/, 5], [/exame (admissional|demissional|periodico)/, 3]] },
  { id: "atestado", nome: "Atestado médico", setor: "dprh", apelido: /\batestado\b/,
    regras: [[/atestado (medico|odontologico)/, 6], [/atesto (para os devidos fins|que)/, 4], [/\bcid(-?10)?\b.{0,12}[a-z]\d{2}/, 3], [/afastad[oa].{0,40}\bdias?\b/, 2], [/declaracao de comparecimento/, 5]] },
  { id: "ponto", nome: "Folha de ponto", setor: "dprh", apelido: /\bponto\b/,
    regras: [[/(folha|cartao|espelho|registro|controle) de (ponto|frequencia)/, 6], [/horas? extras?/, 1], [/banco de horas/, 2]] },
  { id: "fgts", nome: "Guia do FGTS", setor: "dprh", apelido: /\b(fgts|gfd|grrf)\b/,
    regras: [[/guia do fgts( digital)?|\bgfd\b|\bgrrf\b/, 6], [/fundo de garantia do tempo de servico/, 3], [/\bfgts\b/, 1]] },
  { id: "inss", nome: "Guia do INSS / DCTFWeb", setor: "dprh", apelido: /\b(inss|gps|dctfweb)\b/,
    regras: [[/guia da previdencia social/, 7], [/\bdctfweb\b/, 6], [/\bcp (segurados|patronal|descontada|terceiros)/, 6], [/contribuicao previdenciaria/, 2]] },
  { id: "holerite", nome: "Holerite / folha de pagamento", setor: "dprh", apelido: /\b(holerite|contracheque|folha de pagamento|pro-?labore)\b/,
    regras: [[/(recibo|demonstrativo) de pagamento de salario/, 6], [/\b(contracheque|holerite)\b/, 5], [/folha de pagamento/, 3], [/salario base/, 2], [/total de (vencimentos|descontos)/, 2], [/base (de )?calc\.? ?(do )?fgts/, 2], [/pro-?labore/, 2]] },
  { id: "rescisao", nome: "Rescisão de contrato", setor: "dprh", apelido: /\b(rescisao|trct|demissao|aviso previo)\b/,
    regras: [[/termo de rescisao|\btrct\b/, 7], [/aviso previo/, 4], [/pedido de demissao/, 6], [/seguro[- ]desemprego/, 4]] },
  { id: "ferias", nome: "Férias", setor: "dprh", apelido: /\bferias\b/,
    regras: [[/(aviso|recibo|programacao) de ferias/, 6], [/periodo aquisitivo/, 3], [/abono pecuniario/, 2]] },
  { id: "admissao", nome: "Admissão de empregado", setor: "dprh", apelido: /\badmissao\b/,
    regras: [[/(ficha|registro) de (empregados?|admissao)/, 6], [/contrato (individual )?de (trabalho|experiencia)/, 6], [/carteira de trabalho/, 4], [/dados do (empregado|trabalhador|funcionario)/, 3]] },

  // ---- Contabilidade ----
  { id: "extrato", nome: "Extrato bancário", setor: "contabil", apelido: /\b(extrato|ofx)\b/,
    regras: [[/<ofx>|<banktranlist>|ofxheader/, 10], [/extrato (de |da )?(conta|mensal|bancario|consolidado|poupanca|investimento)/, 6], [/\bextrato\b/, 1], [/saldo (anterior|do dia|disponivel|final|inicial)/, 3], [/lancamentos/, 1], [/agencia.{0,30}conta/, 1]] },
  { id: "fatura_cartao", nome: "Fatura de cartão", setor: "contabil", apelido: /\bfatura\b/,
    regras: [[/fatura (do |de )?(seu )?cartao/, 6], [/pagamento minimo/, 3], [/limite (total )?de credito/, 2]] },
  { id: "balanco", nome: "Balanço, balancete ou DRE", setor: "contabil", apelido: /\b(balanco|balancete|dre)\b/,
    regras: [[/balanco patrimonial/, 6], [/\bbalancete\b/, 6], [/demonstracao d[oe] resultado/, 6], [/passivo circulante/, 3], [/livro (diario|razao)/, 4]] },
  { id: "contrato_social", nome: "Contrato social / alteração", setor: "contabil", apelido: /\b(contrato social|alteracao contratual)\b/,
    regras: [[/contrato social/, 5], [/alteracao contratual/, 6], [/junta comercial/, 2], [/capital social/, 2], [/requerimento de empresario/, 5]] },
  { id: "emprestimo", nome: "Empréstimo ou financiamento", setor: "contabil", apelido: /\b(emprestimo|financiamento)\b/,
    regras: [[/cedula de credito/, 7], [/contrato de (emprestimo|financiamento|mutuo)/, 6], [/custo efetivo total/, 3]] },

  // ---- Reconhece o que é, mas o setor depende do assunto: a pessoa escolhe ----
  { id: "comprovante", nome: "Comprovante de pagamento", setor: null, apelido: /\bcomprovante\b/,
    regras: [[/comprovante d[eoa]s? (pagamento|transferencia|transacao|pix|agendamento|operacao)/, 6], [/id da transacao/, 3], [/pix (enviado|realizado)/, 4], [/comprovante do banco/, 5]] },
  { id: "contrato", nome: "Contrato (aluguel, serviços)", setor: null, apelido: /\bcontrato de (aluguel|locacao|prestacao|servicos?)\b/,
    regras: [[/contrato de (aluguel|locacao)/, 7], [/contrato (particular )?de prestacao de servicos/, 7], [/\blocatari[oa]\b/, 2]] },
  { id: "boleto", nome: "Boleto", setor: null, apelido: /\bboleto\b/,
    regras: [[/ficha de compensacao/, 5], [/nosso numero/, 3], [/local de pagamento/, 2], [/recibo do (pagador|sacado)/, 3]] },
  { id: "pessoal", nome: "Documento pessoal (RG, CPF, CNH)", setor: null, apelido: /\b(rg|cnh|cpf|identidade)\b/,
    regras: [[/carteira nacional de habilitacao/, 7], [/carteira de identidade|registro geral/, 5], [/certidao de (nascimento|casamento)/, 5]] },
];
export const TIPO_OUTRO = "outro";
const POR_ID = new Map(TIPOS_DOCUMENTO.map((t) => [t.id, t]));
export function nomeDoTipo(id: string | null | undefined): string | null {
  if (!id) return null;
  return id === TIPO_OUTRO ? "Outro documento" : POR_ID.get(id)?.nome ?? null;
}

export function normalizar(s: string | null | undefined): string {
  return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

const PALAVRAS_COMUNS = new Set("para pela pelo como este esta esse essa isso data valor total numero nome cnpj sobre entre quando mais pagina documento".split(" "));
/** Palavras que servem de "impressão" do modelo do documento: sem números, então não guarda CPF, conta nem valor. */
export function palavrasDoDocumento(texto: string): string[] {
  const vistas = new Set<string>();
  for (const p of normalizar(texto).slice(0, 6000).match(/[a-z]{4,}/g) || []) {
    if (!PALAVRAS_COMUNS.has(p)) vistas.add(p);
    if (vistas.size >= 120) break;
  }
  return [...vistas];
}
function parecidos(a: Set<string>, b: string[]): number {
  if (!a.size || !b.length) return 0;
  let comuns = 0;
  for (const p of b) if (a.has(p)) comuns++;
  return comuns / (a.size + b.length - comuns);
}

export interface ExemploRevisado { tipo: string; setor: string | null; palavras: string[] }
export interface Identificacao {
  tipo: string | null;
  /** Setor pela regra (chave). Quando `origem` é "aprendido", vale `setorAprendido` (nome, como a equipe gravou). */
  setor: SetorDoc | null;
  setorAprendido?: string | null;
  confianca: "alta" | "media" | null;
  origem: "regra" | "aprendido" | null;
}
const NADA: Identificacao = { tipo: null, setor: null, confianca: null, origem: null };
const MIN_PALAVRAS = 12; // com menos que isso, dois documentos "parecidos" podem ser só coincidência
const MIN_SEMELHANCA = 0.6;

export function identificarDocumento(e: { conteudo: string; nomeArquivo?: string | null; legenda?: string | null }, exemplos: ExemploRevisado[] = []): Identificacao {
  // 1) A equipe já disse o que é um documento praticamente igual a este? Vale mais que a regra.
  const palavras = new Set(palavrasDoDocumento(e.conteudo));
  if (palavras.size >= MIN_PALAVRAS) {
    const perto = exemplos
      .filter((x) => x.palavras.length >= MIN_PALAVRAS)
      .map((x) => ({ x, s: parecidos(palavras, x.palavras) }))
      .filter((p) => p.s >= MIN_SEMELHANCA)
      .sort((a, b) => b.s - a.s)
      .slice(0, 3);
    if (perto.length) {
      const votos = new Map<string, { n: number; x: ExemploRevisado }>();
      for (const { x, s } of perto) {
        const k = `${x.tipo}|${x.setor || ""}`;
        votos.set(k, { n: (votos.get(k)?.n || 0) + s, x: votos.get(k)?.x || x });
      }
      const melhor = [...votos.values()].sort((a, b) => b.n - a.n)[0].x;
      return { tipo: melhor.tipo, setor: null, setorAprendido: melhor.setor, confianca: votos.size === 1 ? "alta" : "media", origem: "aprendido" };
    }
  }
  // 2) Regras por palavras.
  // Nome de arquivo usa _ . e - como espaço ("DAS_11-2026.pdf"); o "_" não é fronteira de palavra pra \b.
  const titulo = normalizar(`${String(e.nomeArquivo || "").replace(/\.[a-z0-9]{1,5}$/i, "").replace(/[_.]+/g, " ")} ${e.legenda || ""}`);
  const tudo = `${titulo} ${normalizar(e.conteudo).slice(0, 20000)}`;
  const pontos = TIPOS_DOCUMENTO
    .map((t) => ({ t, n: t.regras.reduce((s, [re, peso]) => s + (re.test(tudo) ? peso : 0), 0) + (t.apelido && titulo && t.apelido.test(titulo) ? 3 : 0) }))
    .filter((p) => p.n >= 3)
    .sort((a, b) => b.n - a.n);
  if (!pontos.length) return NADA;
  const [melhor] = pontos;
  const rival = pontos.find((p) => p.t.setor !== melhor.t.setor);
  // Dois setores com a mesma força: diz o que parece ser, mas não arrisca o setor.
  if (rival && rival.n === melhor.n) return { tipo: melhor.t.id, setor: null, confianca: "media", origem: "regra" };
  const folga = melhor.n - (rival?.n || 0);
  return { tipo: melhor.t.id, setor: melhor.t.setor, confianca: melhor.n >= 5 && folga >= 3 ? "alta" : "media", origem: "regra" };
}

export const TAMANHO_MAXIMO = 15 * 1024 * 1024;
const TAMANHO_MAXIMO_ZIP = 4 * 1024 * 1024; // xlsx/docx são compactados: arquivo pequeno pode abrir enorme

/** Texto de um arquivo recebido. `ocr` só é chamado em PDF sem texto (escaneado). "" = formato que não dá pra ler. */
export async function textoDoArquivo(buf: Buffer, mime: string, nome: string, ocr: (b: Buffer) => Promise<string>): Promise<string> {
  const m = String(mime || "").split(";")[0].trim().toLowerCase();
  const ext = (String(nome || "").match(/\.([a-z0-9]{1,5})$/i)?.[1] || "").toLowerCase();
  const inicio = buf.subarray(0, 8).toString("latin1");
  if (inicio.startsWith("%PDF") || m === "application/pdf") {
    let texto = "";
    try {
      // Só as 3 primeiras páginas: o tipo aparece no começo, e um PDF de centenas de páginas travaria o site.
      texto = (await require("pdf-parse")(new Uint8Array(buf), { max: 3 })).text || "";
    } catch { /* arquivo que o leitor não abre: tenta pela imagem da página */ }
    return texto.trim().length >= 20 ? texto : await ocr(buf);
  }
  const zip = inicio.startsWith("PK");
  if (zip && buf.length > TAMANHO_MAXIMO_ZIP) return "";
  if ((zip && (ext === "docx" || m.includes("wordprocessingml")))) {
    return (await require("mammoth").extractRawText({ buffer: buf })).value || "";
  }
  if ((zip && (ext === "xlsx" || ext === "xlsm" || m.includes("spreadsheetml"))) || ext === "xls" || m === "application/vnd.ms-excel") {
    const xlsx = require("xlsx");
    const wb = xlsx.read(buf, { type: "buffer", sheetRows: 60 });
    return wb.SheetNames.slice(0, 3).map((n: string) => `${n}\n${xlsx.utils.sheet_to_csv(wb.Sheets[n])}`).join("\n");
  }
  if (["xml", "ofx", "txt", "csv"].includes(ext) || /^text\/|xml|ofx/.test(m) || /^(<\?xml|<nfe|<OFX|OFXHEAD)/i.test(inicio)) {
    const t = buf.subarray(0, 60000).toString("utf8");
    return t.includes("\ufffd") ? buf.subarray(0, 60000).toString("latin1") : t;
  }
  return "";
}
