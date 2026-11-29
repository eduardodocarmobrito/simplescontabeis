// Inteligência Legislativa: coleta diária de atos e notícias oficiais (federais e do Pará), triagem pelo
// perfil da carteira de clientes e montagem do relatório. Este arquivo não toca no banco — o servidor
// entrega o perfil da carteira e grava o resultado (ver bloco "Inteligência Legislativa" em server.ts).
//
// Fontes (validadas ao vivo em 2026-11-28, todas sem cadastro): listas de notícias do gov.br (Receita,
// Fazenda, MTE, Previdência, eSocial, SPED, MAPA), feed do CFC, Agência Câmara e Agência Senado, base de
// Legislação do Senado (Leis, Leis Complementares, MPs e Decretos), o Diário Oficial do Pará (PDF do dia,
// em ioepa.com.br) e, se configurado SEFA_PROXY, as notícias da SEFA-PA (o site só atende IP do Brasil).
// O Diário Oficial da União (in.gov.br) entra assim que a Imprensa Nacional sair da manutenção — hoje o
// portal inteiro responde 404 e o INLABS mostra "manutenção programada".
import crypto from "crypto";
import { execFile } from "child_process";
import { XMLParser } from "fast-xml-parser";
import Anthropic from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";

export type Secao = "URGENTE" | "IMPORTANTE" | "CONTEXTO";
export const SECOES: Secao[] = ["URGENTE", "IMPORTANTE", "CONTEXTO"];
export const ROTULO_SECAO: Record<Secao, string> = {
  URGENTE: "URGENTE: avisar o cliente hoje",
  IMPORTANTE: "IMPORTANTE: avisar o cliente durante esta semana",
  CONTEXTO: "CONTEXTO: manter no radar e acompanhar os desdobramentos",
};

export type ItemBruto = {
  fonteId: string;
  fonteNome: string;
  tipo: string; // Notícia | Lei | Lei Complementar | Medida Provisória | Decreto | Decreto Estadual | ...
  titulo: string;
  resumo: string;
  url: string;
  publicadoEm: string | null; // AAAA-MM-DD (Brasília)
};
export type ItemAnalisado = ItemBruto & {
  chave: string;
  secao: Secao;
  resumoFinal: string;
  impacto: string;
  nichos: string[];
  prazo: string | null; // AAAA-MM-DD — prazo ou início de vigência achado no texto
  temas: string[];
};
export type StatusFonte = { id: string; nome: string; ok: boolean; itens: number; ms: number; erro?: string | null; aviso?: string | null };
export type Janela = { hoje: string; desde: string };

// ============================== datas (Brasília) ==============================
const FUSO = "America/Sao_Paulo";
export const hojeBrasilia = (): string => new Date().toLocaleDateString("en-CA", { timeZone: FUSO });
export function somarDias(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function diasEntre(deIso: string, ateIso: string): number {
  return Math.round((Date.parse(`${ateIso}T12:00:00Z`) - Date.parse(`${deIso}T12:00:00Z`)) / 86_400_000);
}
export const dataBr = (iso: string | null): string => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : "");
const DIAS_SEMANA = ["Domingo", "Segunda-feira", "Terça-feira", "Quarta-feira", "Quinta-feira", "Sexta-feira", "Sábado"];
export const diaSemanaPt = (iso: string): string => DIAS_SEMANA[new Date(`${iso}T12:00:00Z`).getUTCDay()];
const brParaIso = (s: string): string | null => {
  const m = /(\d{2})\/(\d{2})\/(\d{4})/.exec(s || "");
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
};
const dataDeTexto = (s: string | undefined | null): string | null => {
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? brParaIso(s) : d.toLocaleDateString("en-CA", { timeZone: FUSO });
};

// ============================== texto ==============================
export const norm = (s: string): string => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
function decodificar(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)));
}
const limpar = (s: string): string => decodificar(String(s || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const cortar = (s: string, n: number): string => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
export const chaveDe = (fonteId: string, url: string, titulo: string): string =>
  crypto.createHash("sha1").update(`${fonteId}|${url || titulo}`).digest("hex").slice(0, 16);

// ============================== HTTP ==============================
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
async function baixar(url: string, accept = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", timeoutMs = 25_000): Promise<{ status: number; corpo: string }> {
  const r = await fetch(url, { headers: { "User-Agent": UA, Accept: accept, "Accept-Language": "pt-BR,pt;q=0.9" }, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
  return { status: r.status, corpo: await r.text() };
}
async function baixarBinario(url: string, timeoutMs = 60_000): Promise<{ status: number; buffer: Buffer }> {
  const r = await fetch(url, { headers: { "User-Agent": UA }, redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
  return { status: r.status, buffer: Buffer.from(await r.arrayBuffer()) };
}
// Sites que só atendem IP do Brasil (SEFA-PA) saem pelo túnel SOCKS do servidor (SEFA_PROXY). O nome do site é
// resolvido DO OUTRO LADO do túnel (--socks5-hostname): o usuário do túnel só pode abrir destinos liberados por nome.
async function baixarPeloProxy(url: string, timeoutMs = 30_000): Promise<{ status: number; corpo: string }> {
  const m = /^socks5h?:\/\/([^/]+)/.exec((process.env.SEFA_PROXY || "").trim());
  if (!m) throw new Error("sem saída pelo Brasil configurada (SEFA_PROXY)");
  const saida = await new Promise<string>((resolve, reject) =>
    execFile(
      "curl",
      ["-sS", "-m", String(Math.ceil(timeoutMs / 1000)), "--socks5-hostname", m[1], "-A", UA, "-H", "Accept: application/rss+xml,application/xml;q=0.9,*/*;q=0.5", "-w", "\n__HTTP__%{http_code}", url],
      { maxBuffer: 8 * 1024 * 1024 },
      (erro, stdout, stderr) => (erro ? reject(new Error(String(stderr || erro.message).trim().slice(0, 160))) : resolve(stdout))
    )
  );
  const i = saida.lastIndexOf("\n__HTTP__");
  return { status: Number(saida.slice(i + 9)) || 0, corpo: saida.slice(0, i) };
}
const parserXml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", trimValues: true });
const lista = <T>(x: T | T[] | undefined | null): T[] => (Array.isArray(x) ? x : x == null ? [] : [x]);

// ============================== coletores ==============================
const dentro = (d: string | null, j: Janela): boolean => !!d && d >= j.desde && d <= j.hoje;

// Listas de notícias do gov.br: dois modelos de página. "ul" (Receita, Fazenda, MTE, Previdência, MAPA) e
// "tile" (eSocial, SPED).
function lerGovBr(html: string, modelo: "ul" | "tile"): { titulo: string; url: string; data: string | null; resumo: string }[] {
  const out: { titulo: string; url: string; data: string | null; resumo: string }[] = [];
  if (modelo === "ul") {
    const ul = /<ul class="noticias[^"]*">([\s\S]*?)<\/ul>/.exec(html);
    for (const li of ul ? ul[1].match(/<li>[\s\S]*?<\/li>/g) || [] : []) {
      const a = /<h2 class="titulo">\s*<a href="([^"]+)">([\s\S]*?)<\/a>/.exec(li);
      if (!a) continue;
      const d = /<span class="data">\s*([^<]+?)\s*<\/span>/.exec(li);
      const desc = /<span class="data">[\s\S]*?<\/span>\s*<span>\s*-\s*<\/span>([\s\S]*?)<\/span>/.exec(li);
      out.push({ titulo: limpar(a[2]), url: decodificar(a[1]), data: d ? brParaIso(d[1]) : null, resumo: desc ? limpar(desc[1]) : "" });
    }
  } else {
    for (const bloco of html.match(/<article class="tileItem[\s\S]*?<\/article>/g) || []) {
      const a = /<h2 class="tileHeadline">\s*<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(bloco);
      if (!a) continue;
      const desc = /<span class="description">([\s\S]*?)<\/span>/.exec(bloco);
      const d = /<i class="icon-day"><\/i>\s*(\d{2}\/\d{2}\/\d{4})/.exec(bloco);
      out.push({ titulo: limpar(a[2]), url: decodificar(a[1]), data: d ? brParaIso(d[1]) : null, resumo: desc ? limpar(desc[1]) : "" });
    }
  }
  return out;
}
function coletorGovBr(id: string, nome: string, url: string, modelo: "ul" | "tile"): Coletor {
  return {
    id,
    nome,
    async coletar(j) {
      const { status, corpo } = await baixar(url);
      if (status !== 200) throw new Error(`HTTP ${status}`);
      const itens = lerGovBr(corpo, modelo);
      if (!itens.length) throw new Error("a página não trouxe a lista de notícias esperada (o site pode ter mudado de modelo)");
      return itens.filter((i) => dentro(i.data, j)).map((i) => ({ fonteId: id, fonteNome: nome, tipo: "Notícia", titulo: i.titulo, resumo: cortar(i.resumo, 500), url: i.url, publicadoEm: i.data }));
    },
  };
}

function coletorRss(id: string, nome: string, url: string, tipo = "Notícia", proxy = false): Coletor {
  return {
    id,
    nome,
    async coletar(j) {
      const { status, corpo } = proxy ? await baixarPeloProxy(url) : await baixar(url, "application/rss+xml,application/atom+xml,application/xml,text/xml;q=0.9,*/*;q=0.5");
      if (status !== 200) throw new Error(`HTTP ${status}`);
      const x = parserXml.parse(corpo);
      const itens = lista<any>(x?.rss?.channel?.item || x?.feed?.entry || x?.["rdf:RDF"]?.item);
      if (!itens.length) throw new Error("o feed veio sem itens");
      const out: ItemBruto[] = [];
      for (const i of itens) {
        const titulo = limpar(typeof i.title === "object" ? i.title["#text"] : i.title);
        const link = typeof i.link === "object" ? (Array.isArray(i.link) ? i.link[0]?.["@_href"] : i.link["@_href"]) : i.link;
        const data = dataDeTexto(i.pubDate || i.updated || i.published || i["dc:date"]);
        if (!titulo || !link || !dentro(data, j)) continue;
        out.push({ fonteId: id, fonteNome: nome, tipo, titulo, resumo: cortar(limpar(typeof i.description === "object" ? i.description["#text"] : i.description || ""), 500), url: String(link), publicadoEm: data });
      }
      return out;
    },
  };
}

// Base de Legislação Federal do Senado: Leis, Leis Complementares, Medidas Provisórias e Decretos. A data de
// assinatura às vezes vem com erro de digitação (já vi decreto "de 13/12" em novembro) — data futura é descartada.
const TIPOS_SENADO: { sigla: string; rotulo: string }[] = [
  { sigla: "MPV", rotulo: "Medida Provisória" },
  { sigla: "LCP", rotulo: "Lei Complementar" },
  { sigla: "LEI", rotulo: "Lei" },
  { sigla: "DEC", rotulo: "Decreto" },
];
const coletorSenadoLegislacao: Coletor = {
  id: "senado-legislacao",
  nome: "Legislação Federal (Senado)",
  async coletar(j) {
    const anos = [...new Set([j.hoje.slice(0, 4), j.desde.slice(0, 4)])];
    const out: ItemBruto[] = [];
    let respondeu = 0;
    for (const t of TIPOS_SENADO) {
      for (const ano of anos) {
        const { status, corpo } = await baixar(`https://legis.senado.leg.br/dadosabertos/legislacao/lista?ano=${ano}&tipo=${t.sigla}`, "application/json");
        if (status !== 200) continue;
        respondeu++;
        for (const d of lista<any>(JSON.parse(corpo)?.ListaDocumento?.documentos?.documento)) {
          const data = brParaIso(d.dataassinatura);
          if (!dentro(data, j)) continue;
          out.push({ fonteId: "senado-legislacao", fonteNome: "Legislação Federal (Senado)", tipo: t.rotulo, titulo: String(d.normaNome || "").trim(), resumo: cortar(limpar(d.ementa || ""), 500), url: `https://legis.senado.leg.br/norma/${d.id}`, publicadoEm: data });
        }
      }
    }
    if (!respondeu) throw new Error("a base de legislação do Senado não respondeu");
    return out;
  },
};

// Diário Oficial do Pará (IOEPA): o PDF do dia fica num endereço previsível. Interessam Decretos, Leis e atos da
// SEFA/tributários; os milhares de portarias de pessoal ficam de fora.
async function lerDoePara(data: string): Promise<{ itens: ItemBruto[]; edicao: boolean }> {
  const [a, m, d] = data.split("-");
  const url = `http://www.ioepa.com.br/pages/${a}/${a}.${m}.${d}.DOE.pdf`;
  const { status, buffer } = await baixarBinario(url);
  if (status === 404) return { itens: [], edicao: false };
  if (status !== 200 || buffer.slice(0, 4).toString() !== "%PDF") throw new Error(`Diário Oficial do Pará de ${dataBr(data)}: HTTP ${status}`);
  const paginas: string[] = [];
  await require("pdf-parse")(new Uint8Array(buffer), {
    pagerender: async (pg: any) => {
      const c = await pg.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false });
      let y: number | null = null;
      let t = "";
      for (const it of c.items) {
        t += y === null || y === it.transform[5] ? it.str : "\n" + it.str;
        y = it.transform[5];
      }
      paginas.push(t);
      return t;
    },
  });
  const itens: ItemBruto[] = [];
  // Cabeçalho de ato = "DECRETO Nº 5.812, DE 26 DE NOVEMBRO DE 2026" (ou "PORTARIA Nº 12/2026-SEFA"), em maiúsculas.
  // Linha de texto corrido que apenas cita "Lei nº 14.133/2021" não conta.
  const CAB = /^(DECRETO|LEI COMPLEMENTAR|LEI|PORTARIA|INSTRUÇÃO NORMATIVA|RESOLUÇÃO|ORDEM DE SERVIÇO)\s+(N[ºo°]\.?\s*)?[\d.]+[\w\/.\-–]*\s*,?\s*(DE\s+\d{1,2}\s+DE\s+[A-ZÇ]+\s+DE\s+20\d\d|\/20\d\d|[-–]\s*[A-Z])/;
  const FIM_EMENTA = /^(A GOVERNADORA|O GOVERNADOR|O SECRETÁRIO|A SECRETÁRIA|O CHEFE|A CHEFE|O DIRETOR|A DIRETORA|O PRESIDENTE|A PRESIDENTE|O COORDENADOR|A COORDENADORA|CONSIDERANDO|Art\. ?1|A PROCURADORA|O PROCURADOR)/i;
  const vistos = new Set<string>();
  paginas.forEach((txt, idx) => {
    const linhas = txt.split("\n").map((l) => l.trim());
    for (let i = 0; i < linhas.length; i++) {
      const cab = CAB.exec(linhas[i]);
      if (!cab) continue;
      const tipoAto = norm(cab[1]);
      const ementaLinhas: string[] = [];
      for (let k = i + 1; k < Math.min(i + 9, linhas.length) && ementaLinhas.join(" ").length < 520; k++) {
        if (!linhas[k] || FIM_EMENTA.test(linhas[k]) || CAB.test(linhas[k])) break;
        ementaLinhas.push(linhas[k]);
      }
      const ementa = ementaLinhas.join(" ").replace(/-\s+/g, "").replace(/\s+/g, " ").trim();
      const contexto = norm(`${linhas[i]} ${ementa} ${linhas.slice(i + 1, i + 8).join(" ")}`);
      const ehNorma = tipoAto === "decreto" || tipoAto === "lei" || tipoAto === "lei complementar";
      const ehFazenda = /\bsefa\b|secretari[ao] de estado da fazenda|\bicms\b|\bipva\b|\bitcd\b/.test(contexto);
      if (!(ehNorma || ehFazenda) || !ementa) continue;
      const cabecalho = linhas[i].replace(/\s+/g, " ").replace(/[.,]$/, "");
      const titulo = `${cabecalho} — ${cortar(ementa, 110)}`;
      const chave = norm(cabecalho);
      if (vistos.has(chave)) continue;
      vistos.add(chave);
      itens.push({
        fonteId: "doe-pa",
        fonteNome: "Diário Oficial do Estado do Pará",
        tipo: ehNorma ? (tipoAto === "decreto" ? "Decreto Estadual" : tipoAto === "lei" ? "Lei Estadual" : "Lei Complementar Estadual") : "Ato SEFA",
        titulo,
        resumo: cortar(ementa, 500),
        url: `${url}#page=${idx + 1}`,
        publicadoEm: data,
      });
    }
  });
  return { itens, edicao: true };
}
const coletorDoePara: Coletor = {
  id: "doe-pa",
  nome: "Diário Oficial do Estado do Pará",
  async coletar(j) {
    const out: ItemBruto[] = [];
    let edicoes = 0;
    for (let d = j.desde; d <= j.hoje; d = somarDias(d, 1)) {
      const dow = new Date(`${d}T12:00:00Z`).getUTCDay();
      if (dow === 0 || dow === 6) continue; // sem edição normal no fim de semana
      const r = await lerDoePara(d);
      if (r.edicao) edicoes++;
      out.push(...r.itens);
    }
    if (!edicoes) throw new Error("nenhuma edição do Diário Oficial do Pará encontrada na janela (fim de semana ou feriado)");
    return out;
  },
};

// Diário Oficial da União, Seção 1 (leitura do jornal em in.gov.br). Em 2026-11-28 o portal inteiro da Imprensa
// Nacional respondia 404 ("tente novamente dentro de alguns minutos") e o INLABS exibia manutenção programada,
// então esta leitura foi escrita pelo formato conhecido da página (JSON embutido em <script id="params">) e NÃO
// pôde ser validada ao vivo: se a página não vier no formato esperado, a fonte aparece como indisponível.
const ORGAOS_DOU = /fazenda|receita federal|trabalho e emprego|previdencia|presidencia da republica|congresso nacional|desenvolvimento, industria|comite gestor|conselho federal de contabilidade|conselho nacional de politica fazendaria|agricultura|cgsn|simples nacional/;
const coletorDou: Coletor = {
  id: "dou",
  nome: "Diário Oficial da União (Seção 1)",
  async coletar(j) {
    const out: ItemBruto[] = [];
    let leu = 0;
    for (let d = j.desde; d <= j.hoje; d = somarDias(d, 1)) {
      const dow = new Date(`${d}T12:00:00Z`).getUTCDay();
      if (dow === 0 || dow === 6) continue;
      const [a, m, dia] = d.split("-");
      const { status, corpo } = await baixar(`https://www.in.gov.br/leiturajornal?secao=do1&data=${dia}-${m}-${a}`);
      const params = /<script id="params"[^>]*>([\s\S]*?)<\/script>/.exec(corpo);
      if (status === 404 || status >= 500) throw new Error(`Imprensa Nacional fora do ar (portal em manutenção, HTTP ${status})`);
      if (status !== 200 || !params) throw new Error(`a leitura do jornal não trouxe os atos no formato esperado (HTTP ${status}) — portal em manutenção ou página alterada`);
      leu++;
      for (const it of lista<any>(JSON.parse(params[1])?.jsonArray)) {
        const orgao = String(it.hierarchyStr || "");
        const titulo = limpar(it.title || it.titulo || "");
        if (!titulo || !it.urlTitle) continue;
        if (!ORGAOS_DOU.test(norm(orgao))) continue;
        out.push({ fonteId: "dou", fonteNome: "Diário Oficial da União (Seção 1)", tipo: String(it.artType || "Ato"), titulo: `${titulo}${orgao ? ` — ${orgao.split("/").slice(-1)[0]}` : ""}`, resumo: cortar(limpar(it.content || ""), 500), url: `https://www.in.gov.br/web/dou/-/${it.urlTitle}`, publicadoEm: d });
      }
    }
    if (!leu) throw new Error("nenhum dia útil na janela");
    return out;
  },
};

const PALAVRAS_VAZIAS = new Set(["sobre", "para", "com", "por", "dos", "das", "uma", "que", "nos", "nas", "pelo", "pela", "como", "mais", "entre"]);
type Coletor = { id: string; nome: string; coletar: (j: Janela) => Promise<ItemBruto[]> };
export function fontesAtivas(): Coletor[] {
  const f: Coletor[] = [
    coletorDou,
    coletorGovBr("receita", "Receita Federal", "https://www.gov.br/receitafederal/pt-br/assuntos/noticias", "ul"),
    coletorGovBr("fazenda", "Ministério da Fazenda", "https://www.gov.br/fazenda/pt-br/assuntos/noticias", "ul"),
    coletorGovBr("mte", "Ministério do Trabalho e Emprego", "https://www.gov.br/trabalho-e-emprego/pt-br/noticias-e-conteudo", "ul"),
    coletorGovBr("previdencia", "Ministério da Previdência Social", "https://www.gov.br/previdencia/pt-br/noticias", "ul"),
    coletorGovBr("esocial", "eSocial", "https://www.gov.br/esocial/pt-br/noticias", "tile"),
    coletorGovBr("sped", "SPED", "https://www.gov.br/sped/pt-br/assuntos/noticias-do-sped", "tile"),
    coletorGovBr("mapa", "Ministério da Agricultura", "https://www.gov.br/agricultura/pt-br/assuntos/noticias", "ul"),
    coletorRss("cfc", "Conselho Federal de Contabilidade", "https://cfc.org.br/feed/"),
    coletorSenadoLegislacao,
    coletorRss("camara", "Agência Câmara", "https://www.camara.leg.br/noticias/rss/ultimas-noticias"),
    coletorRss("senado", "Agência Senado", "https://www12.senado.leg.br/noticias/rss"),
    coletorDoePara,
  ];
  if ((process.env.SEFA_PROXY || "").trim()) f.push(coletorRss("sefa-pa", "SEFA-PA (notícias)", "https://site-sefa-wordpress.sefa.pa.gov.br/feed/", "Notícia", true));
  return f;
}
export async function coletarTudo(j: Janela, fontes: Coletor[] = fontesAtivas()): Promise<{ itens: ItemBruto[]; status: StatusFonte[] }> {
  const resultados = await Promise.all(
    fontes.map(async (f): Promise<{ s: StatusFonte; itens: ItemBruto[] }> => {
      const t0 = Date.now();
      try {
        const itens = await f.coletar(j);
        return { s: { id: f.id, nome: f.nome, ok: true, itens: itens.length, ms: Date.now() - t0 }, itens };
      } catch (e: any) {
        const msg = String(e?.cause?.code || e?.message || e).slice(0, 200);
        return { s: { id: f.id, nome: f.nome, ok: false, itens: 0, ms: Date.now() - t0, erro: msg }, itens: [] };
      }
    })
  );
  const vistos = new Set<string>();
  const itens: ItemBruto[] = [];
  const palavras = (t: string) => new Set(norm(t).replace(/[^a-z0-9]+/g, " ").split(" ").filter((w) => w.length > 2 && !PALAVRAS_VAZIAS.has(w)));
  const assinaturas: { w: Set<string>; data: string | null }[] = [];
  for (const r of resultados) for (const i of r.itens) {
    const k = i.url.replace(/#.*$/, "");
    if (vistos.has(k)) continue;
    // mesma matéria publicada em dois sites do governo: títulos quase iguais no mesmo dia
    const w = palavras(i.titulo);
    const repetido = assinaturas.some((a) => a.data === i.publicadoEm && a.w.size > 3 && w.size > 3 && [...w].filter((x) => a.w.has(x)).length / Math.min(a.w.size, w.size) >= 0.8);
    if (repetido) continue;
    vistos.add(k);
    assinaturas.push({ w, data: i.publicadoEm });
    itens.push(i);
  }
  return { itens, status: resultados.map((r) => r.s) };
}

// ============================== perfil da carteira (nichos) ==============================
export type EmpresaPerfil = {
  id: number;
  nome: string;
  regime: string; // simples_nacional | mei | lucro_presumido | lucro_real | produtor_rural | terceirizados
  uf: string | null;
  inscricaoEstadual: boolean;
  inscricaoMunicipal: boolean;
  cnae: string | null; // código da atividade principal (só dígitos) ou null se não cadastrado
  comEmpregados: boolean;
};
const divisaoCnae = (c: string | null): number | null => (c && c.length >= 2 ? Number(c.slice(0, 2)) : null);
const entre = (n: number | null, a: number, b: number) => n !== null && n >= a && n <= b;
export const NICHOS: { chave: string; rotulo: string; descricao: string; pertence: (e: EmpresaPerfil) => boolean }[] = [
  { chave: "todas", rotulo: "Todas as empresas", descricao: "toda a carteira", pertence: () => true },
  { chave: "simples", rotulo: "Simples Nacional", descricao: "optantes pelo Simples Nacional", pertence: (e) => e.regime === "simples_nacional" },
  { chave: "mei", rotulo: "MEI", descricao: "microempreendedores individuais", pertence: (e) => e.regime === "mei" },
  { chave: "presumido_real", rotulo: "Lucro Presumido/Real", descricao: "empresas no Lucro Presumido ou Real", pertence: (e) => e.regime === "lucro_presumido" || e.regime === "lucro_real" },
  { chave: "produtor_rural", rotulo: "Produtores rurais", descricao: "produtores rurais", pertence: (e) => e.regime === "produtor_rural" },
  { chave: "pa_icms", rotulo: "ICMS no Pará", descricao: "contribuintes de ICMS no Pará (com Inscrição Estadual)", pertence: (e) => (e.uf || "").toUpperCase() === "PA" && e.inscricaoEstadual },
  { chave: "empregadoras", rotulo: "Com empregados", descricao: "empresas com empregados identificados no sistema (cadastro de férias)", pertence: (e) => e.comEmpregados },
  { chave: "servicos", rotulo: "Prestadores de serviço", descricao: "prestadores de serviço (com Inscrição Municipal ou atividade de serviços)", pertence: (e) => e.inscricaoMunicipal || entre(divisaoCnae(e.cnae), 55, 99) },
  { chave: "comercio", rotulo: "Comércio", descricao: "empresas do comércio (CNAE 45 a 47)", pertence: (e) => entre(divisaoCnae(e.cnae), 45, 47) },
  { chave: "industria", rotulo: "Indústria", descricao: "empresas da indústria (CNAE 05 a 33)", pertence: (e) => entre(divisaoCnae(e.cnae), 5, 33) },
  { chave: "transporte", rotulo: "Transporte", descricao: "empresas de transporte e logística (CNAE 49 a 53)", pertence: (e) => entre(divisaoCnae(e.cnae), 49, 53) },
  { chave: "construcao", rotulo: "Construção", descricao: "empresas da construção (CNAE 41 a 43)", pertence: (e) => entre(divisaoCnae(e.cnae), 41, 43) },
];
export const rotuloNicho = (chave: string): string => NICHOS.find((n) => n.chave === chave)?.rotulo || chave;
export function perfilDaCarteira(empresas: EmpresaPerfil[]): { total: number; comCnae: number; nichos: Record<string, number> } {
  const nichos: Record<string, number> = {};
  for (const n of NICHOS) nichos[n.chave] = empresas.filter(n.pertence).length;
  return { total: empresas.length, comCnae: empresas.filter((e) => e.cnae).length, nichos };
}

// ============================== triagem por regras ==============================
type Regra = { id: string; tema: string; re: RegExp; nichos: string[]; impacto: string; peso: 1 | 2 | 3 };
const REGRAS: Regra[] = [
  {
    id: "jornada", tema: "Jornada e escala de trabalho", peso: 3, nichos: ["empregadoras"],
    re: /\b6\s?x\s?1\b|\b5\s?x\s?2\b|escala 6|fim da escala|jornada de trabalho|jornada semanal|reducao da jornada|banco de horas|controle de ponto|registro de ponto|portaria (mte )?(n[o.]? ?)?671|36 horas|40 horas semanais|duas folgas|folga semanal/,
    impacto: "Mudança de jornada ou de escala altera folha, escalas de revezamento, banco de horas, controle de ponto, custo da mão de obra e contratos no eSocial. Identifique os clientes com empregados (comércio, serviços e indústria primeiro), simule o impacto no custo e oriente a adequação de contratos e escalas antes da vigência.",
  },
  {
    id: "reforma", tema: "Reforma Tributária", peso: 3, nichos: ["todas"],
    re: /reforma tributaria|\bibs\b|\bcbs\b|imposto seletivo|lei complementar (n[o.º]* ?)?(214|227)|\blc (214|227)\b|comite gestor do ibs|\bcgibs\b|split payment|cashback|nota fiscal.{0,40}(ibs|cbs)/,
    impacto: "A transição para IBS, CBS e Imposto Seletivo muda a apuração, a emissão de documentos fiscais e a formação de preços em todos os regimes. Mapeie os clientes por regime e atividade e acompanhe os prazos de adaptação (sistemas, NF-e/NFS-e, cadastros e contratos).",
  },
  {
    id: "lucros", tema: "Tributação de lucros, dividendos e altas rendas", peso: 3, nichos: ["presumido_real"],
    re: /lucros? e dividendos|distribuicao de lucros|tributacao minima|altas rendas|juros sobre capital proprio|\bjcp\b|\birpf\b.{0,40}(dividendo|lucro)/,
    impacto: "Muda a tributação da distribuição de lucros e dividendos e da alta renda dos sócios. Revise com os clientes do Lucro Presumido/Real a política de distribuição, o planejamento de pró-labore e dividendos e, se houver consulta pública, avalie contribuir dentro do prazo.",
  },
  {
    id: "esocial_folha", tema: "eSocial, FGTS e folha de pagamento", peso: 2, nichos: ["empregadoras"],
    re: /esocial|\bfgts\b|\binss\b|previdenc|folha de pagamento|salario minimo|piso salarial|13o salario|decimo terceiro|rescisa|\bcaged\b|\brais\b|\bcipa\b|\bnr-?\d+\b|norma regulamentadora|\bclt\b|convencao coletiva|contribuicao sindical|vale[- ]transporte|vale[- ]alimentacao|trabalhista|empregador domestico|dctfweb|\breinf\b|exame admissional|contrato de trabalho|empregad[oa]s?/,
    impacto: "Afeta a rotina de Departamento Pessoal: folha, encargos, eSocial/DCTFWeb e obrigações trabalhistas. Revise parâmetros, layouts e prazos e avise os clientes com empregados.",
  },
  {
    id: "simples_mei", tema: "Simples Nacional e MEI", peso: 2, nichos: ["simples", "mei"],
    re: /simples nacional|\bmei\b|microempreendedor|pgdas|\bcgsn\b|resolucao cgsn|regime unificado|\bdasn\b|empresa de pequeno porte|microempresa/,
    impacto: "Afeta os optantes pelo Simples Nacional e os MEI: confira limites de receita, anexos, prazos de PGDAS-D/DASN e a necessidade de reenquadramento, e comunique os clientes impactados.",
  },
  {
    id: "irpj_csll", tema: "IRPJ, CSLL e escrituração (ECD/ECF)", peso: 2, nichos: ["presumido_real"],
    re: /\birpj\b|\bcsll\b|lucro presumido|lucro real|\becf\b|\becd\b|escrituracao contabil|prejuizo fiscal|ajuste anual|\bdirpf\b|imposto de renda (da )?pessoa juridica/,
    impacto: "Afeta a apuração de IRPJ/CSLL e as obrigações de escrituração (ECD/ECF) de clientes no Lucro Presumido ou Real. Revise cálculos, prazos e entregas.",
  },
  {
    id: "pis_cofins_ipi", tema: "PIS, Cofins, IPI e CPRB", peso: 2, nichos: ["presumido_real"],
    re: /\bpis\b|pasep|cofins|\bipi\b|\bcprb\b|contribuicao previdenciaria sobre a receita|desoneracao da folha|\bcreditos? de (pis|cofins)/,
    impacto: "Afeta a apuração de PIS/Cofins/IPI e a desoneração da folha. Confira alíquotas, créditos e vigência para os clientes do Lucro Presumido/Real e para a indústria.",
  },
  {
    id: "icms_pa", tema: "ICMS e tributos estaduais (Pará)", peso: 2, nichos: ["pa_icms"],
    re: /\bicms\b|\bconfaz\b|convenio icms|substituicao tributaria|\bdifal\b|diferencial de aliquota|\bcest\b|\bsefa\b|\bipva\b|\bitcd\b|secretaria de estado da fazenda|tributos estaduais|credito presumido/,
    impacto: "Afeta os contribuintes de ICMS no Pará: confira alíquotas, benefícios, substituição tributária, DIEF/EFD e prazos da SEFA-PA e avise os clientes com Inscrição Estadual.",
  },
  {
    id: "iss_nfse", tema: "ISS e NFS-e", peso: 2, nichos: ["servicos"],
    re: /\biss\b|issqn|nfs-?e|nota fiscal de servico|padrao nacional|lei complementar (n[o.º]* ?)?(116|175)|\blc (116|175)\b/,
    impacto: "Afeta prestadores de serviço: ISS, emissão de NFS-e e adesão ao padrão nacional. Confira se os clientes estão emitindo no sistema correto e dentro dos prazos.",
  },
  {
    id: "docs_fiscais", tema: "Documentos fiscais eletrônicos", peso: 2, nichos: ["comercio", "industria", "transporte"],
    re: /\bnf-?e\b|nfc-?e|\bct-?e\b|\bmdf-?e\b|nota tecnica|documento fiscal eletronico|\bdf-?e\b|\bnf3-?e\b|\bnff\b/,
    impacto: "Afeta a emissão de NF-e, NFC-e, CT-e e MDF-e: layouts, regras de validação e prazos de adequação do sistema emissor dos clientes.",
  },
  {
    id: "obrigacoes", tema: "Obrigações acessórias e prazos", peso: 2, nichos: ["todas"],
    re: /\bsped\b|\befd\b|\bdctf\b|\bdirf\b|obrigacao acessoria|\bdere\b|\bdeclan\b|\bgia\b|calendario de obrigacoes|prorrog(a|acao|ado) .{0,40}prazo|prazo .{0,30}prorrog/,
    impacto: "Mexe em obrigações acessórias ou prazos de entrega. Atualize o calendário do escritório e avise os clientes dentro da data.",
  },
  {
    id: "regularizacao", tema: "Parcelamento, transação e regularização fiscal", peso: 2, nichos: ["todas"],
    re: /parcelament|transacao tributaria|anistia|\brefis\b|programa de regularizacao|divida ativa|\bpgfn\b|negociacao de debitos|desenrola|edital de transacao|\bprorefis\b|autorregularizacao/,
    impacto: "Abre oportunidade (ou prazo) de regularização de débitos. Cruze com os cards de débitos do Início (PGFN e SEFA) e procure os clientes com pendência.",
  },
  {
    id: "rural", tema: "Atividade rural", peso: 2, nichos: ["produtor_rural"],
    re: /produtor rural|\bitr\b|funrural|atividade rural|\blcdpr\b|imposto territorial rural|nota fiscal do produtor|credito rural|plano safra|defesa agropecuaria|adepara|cooperativa agropecuaria|\bcar\b.{0,20}(cadastro ambiental|rural)|seguro rural|arrendamento rural/,
    impacto: "Afeta o produtor rural: ITR, Funrural, LCDPR, crédito e seguro rural e obrigações da atividade. Revise o enquadramento e os prazos dos clientes rurais.",
  },
  {
    id: "contabil_cfc", tema: "Normas e profissão contábil", peso: 2, nichos: [],
    re: /\bnbc\b|nbc t[ag]?\b|\bitg\b|resolucao cfc|norma brasileira de contabilidade|exame de suficiencia|registro profissional|\bcrc\b|anuidade|fiscalizacao profissional|\bcpc\s?\d|demonstracoes contabeis|domicilio eletronico|\bpepc\b|educacao profissional continuada/,
    impacto: "Norma ou ato do sistema CFC/CRC: pode mudar a rotina do escritório, o registro profissional e as demonstrações contábeis dos clientes. Leia o ato e ajuste os procedimentos internos.",
  },
  {
    id: "cadastros", tema: "Cadastros, abertura e licenciamento", peso: 1, nichos: ["todas"],
    re: /\bredesim\b|\bcnpj\b|inscricao estadual|junta comercial|alvara|licenca sanitaria|licenciamento|\bnire\b|cadastro nacional/,
    impacto: "Mudança em cadastros, abertura/baixa de empresas ou licenciamento. Verifique se há clientes com pendência ou processo em andamento.",
  },
  {
    id: "transporte", tema: "Transporte de cargas", peso: 1, nichos: ["transporte"],
    re: /\bantt\b|piso minimo de frete|transporte rodoviario de cargas|\brntrc\b|vale-pedagio|motorista profissional/,
    impacto: "Afeta o transporte de cargas: piso de frete, RNTRC, vale-pedágio e jornada do motorista. Avise os clientes de transporte.",
  },
  {
    id: "construcao", tema: "Construção civil", peso: 1, nichos: ["construcao"],
    re: /construcao civil|\bcno\b|obra de construcao|inss de obra|\bsero\b|cadastro nacional de obras/,
    impacto: "Afeta a construção civil: CNO, INSS de obra e SERO. Avise os clientes do setor.",
  },
  {
    id: "geral_fiscal", tema: "Tributos e fiscalização", peso: 1, nichos: ["todas"],
    re: /contribuinte|tributo|imposto|contribuic(ao|oes)|declaracao|fiscalizacao|autuacao|malha fiscal|restituicao|compensacao|certidao negativa|\bcnd\b|nota fiscal|\baliquota/,
    impacto: "Tema fiscal geral: acompanhe e oriente os clientes se o assunto tocar a rotina deles.",
  },
];
// Só relevam como contexto quando casam apenas regras fracas: ruído institucional e operacional.
const RUIDO = /apreen|reten(m|do)? .{0,40}(kg|tonelada)|entorpecente|maconha|cocaina|skunk|droga|cigarro|contrabando|descaminho|pirataria|falsificad|alfandega|guia do viajante|bagagem|fronteira|ponte da amizade|operacao|concurso de fotografia|premi|homenage|prestigia|posse d|solenidade|nomeia|exonera|diploma|curso gratuito|palestra|hackathon|seminario|workshop|visita|aniversario|inaugura|\bevento\b|webinar|medalha|campeonato|torneio|mentoria|pistola|armas? de fogo|lideranca global|capacitacao completa|superavit|tesouro direto|monitor macroeconomico/;
const MESES: Record<string, number> = { janeiro: 1, fevereiro: 2, marco: 3, abril: 4, maio: 5, junho: 6, julho: 7, agosto: 8, setembro: 9, outubro: 10, novembro: 11, dezembro: 12 };

// Datas futuras citadas no texto ("até 9 de dezembro de 2026", "a partir de 16 de dezembro", "15/12/2026").
export function datasFuturas(texto: string, hoje: string): string[] {
  const t = norm(texto);
  const achadas = new Set<string>();
  const iso = (a: number, m: number, d: number) => (m >= 1 && m <= 12 && d >= 1 && d <= 31 ? `${a}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` : null);
  for (const x of t.matchAll(/(\d{1,2})\s*(?:o|º)?\s+de\s+(janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)(?:\s+de\s+(\d{4}))?/g)) {
    const mes = MESES[x[2]];
    let ano = x[3] ? Number(x[3]) : Number(hoje.slice(0, 4));
    let d = iso(ano, mes, Number(x[1]));
    if (d && !x[3] && d < hoje) d = iso(ano + 1, mes, Number(x[1]));
    if (d) achadas.add(d);
  }
  for (const x of t.matchAll(/\bate\s+(?:o\s+(?:fim|final)\s+de\s+|o mes de\s+)?(janeiro|fevereiro|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\b(?!\s+de\s+\d)/g)) {
    const mes = MESES[x[1]];
    const ano = Number(hoje.slice(0, 4));
    const fim = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
    const d = iso(ano, mes, fim);
    if (d) achadas.add(d >= hoje ? d : iso(ano + 1, mes, new Date(Date.UTC(ano + 1, mes, 0)).getUTCDate())!);
  }
  for (const x of t.matchAll(/(\d{1,2})\/(\d{1,2})\/(\d{4})/g)) {
    const d = iso(Number(x[3]), Number(x[2]), Number(x[1]));
    if (d) achadas.add(d);
  }
  return [...achadas].filter((d) => d >= hoje && diasEntre(hoje, d) <= 400).sort();
}
const SINAL_PRAZO = /prazo|ate o dia|ate \d|a partir de|entra em vigor|entrara em vigor|vigencia|vigor|vence|contribuicoes poderao|inscricoes|devem?\s+(ser\s+)?(entregue|atualiz|enviad)|obrigatori|passa a valer|passam a valer|novas regras valem|valem a partir|regras valem/;
const IMEDIATO = /entra em vigor na data (de sua )?publicacao|vigencia imediata|a partir de hoje|com efeitos imediatos|passa a valer hoje|ja esta em vigor|produz efeitos imediatos|publicad[ao] hoje/;
const OPERACIONAL = /parada programada|instabilidade|indisponibilidade|manutencao (programada|preventiva)|janela de manutencao|fora do ar/;
const DEBATE = /debate|discute|discussao|propoe|proposta|projeto de lei|\bpec\b|audiencia publica|comissao|seminario|tramita|parecer|relator/;

export type Triagem = { relevante: boolean; secao: Secao; nichos: string[]; temas: string[]; impacto: string; prazo: string | null; pontos: number };
export function triarPorRegras(item: ItemBruto, hoje: string): Triagem {
  const texto = norm(`${item.titulo} ${item.resumo}`);
  const casadas = REGRAS.filter((r) => r.re.test(texto));
  const pontos = casadas.reduce((s, r) => s + r.peso, 0);
  const vazio: Triagem = { relevante: false, secao: "CONTEXTO", nichos: [], temas: [], impacto: "", prazo: null, pontos: 0 };
  if (!casadas.length) return vazio;
  const maxPeso = Math.max(...casadas.map((r) => r.peso));
  if (RUIDO.test(texto) && (maxPeso <= 1 || (maxPeso === 2 && item.tipo === "Notícia"))) return vazio;
  if (maxPeso <= 1 && !/^(Lei|Decreto|Medida|Lei Complementar|Decreto Estadual|Lei Estadual|Ato SEFA)/.test(item.tipo) && item.fonteId !== "receita") return vazio;
  const forte = [...casadas].sort((a, b) => b.peso - a.peso).slice(0, 2);
  const nichos = [...new Set(casadas.flatMap((r) => r.nichos))];
  const temas = casadas.filter((r) => r.peso >= 2).map((r) => r.tema);
  const futuras = SINAL_PRAZO.test(texto) ? datasFuturas(`${item.titulo}. ${item.resumo}`, hoje) : [];
  const prazo = futuras[0] || null;
  const dias = prazo ? diasEntre(hoje, prazo) : null;
  const ehNorma = /^(Lei|Decreto|Medida Provisória|Lei Complementar|Decreto Estadual|Lei Estadual|Lei Complementar Estadual)/.test(item.tipo);
  const mp = item.tipo === "Medida Provisória";
  let secao: Secao = "CONTEXTO";
  if (OPERACIONAL.test(texto)) return { relevante: true, secao, nichos, temas, impacto: "Aviso operacional: o serviço pode ficar indisponível no período informado. Programe entregas e consultas dos clientes para fora da janela.", prazo, pontos };
  if ((dias !== null && dias <= 7 && pontos >= 2) || (IMEDIATO.test(texto) && pontos >= 2) || (mp && maxPeso >= 2) || (maxPeso === 3 && dias !== null && dias <= 21)) secao = "URGENTE";
  else if ((dias !== null && dias <= 30 && pontos >= 2) || (ehNorma && maxPeso >= 2) || (maxPeso === 3 && !DEBATE.test(texto)) || (pontos >= 2 && /consulta publica/.test(texto)) || ((item.fonteId === "doe-pa" || item.fonteId === "sefa-pa") && maxPeso >= 2)) secao = "IMPORTANTE";
  // Aviso do próprio CFC (anuidade, educação continuada) é do escritório, não do cliente: no máximo "importante".
  if (item.fonteId === "cfc" && secao === "URGENTE") secao = "IMPORTANTE";
  const impacto = forte[0].impacto + (futuras.length ? ` ${futuras.length > 1 ? "Datas identificadas no texto" : "Data identificada no texto"}: ${futuras.slice(0, 3).map(dataBr).join(", ")}.` : "");
  return { relevante: true, secao, nichos, temas, impacto, prazo, pontos };
}
const ORDEM_SECAO: Record<Secao, number> = { URGENTE: 0, IMPORTANTE: 1, CONTEXTO: 2 };
export function ordenar(itens: ItemAnalisado[]): ItemAnalisado[] {
  return [...itens].sort((a, b) => ORDEM_SECAO[a.secao] - ORDEM_SECAO[b.secao] || (a.prazo || "9999") .localeCompare(b.prazo || "9999") || (b.publicadoEm || "").localeCompare(a.publicadoEm || ""));
}
export function analisarPorRegras(brutos: ItemBruto[], hoje: string): ItemAnalisado[] {
  const out: ItemAnalisado[] = [];
  for (const b of brutos) {
    const t = triarPorRegras(b, hoje);
    if (!t.relevante) continue;
    out.push({ ...b, chave: chaveDe(b.fonteId, b.url, b.titulo), secao: t.secao, resumoFinal: b.resumo || b.titulo, impacto: t.impacto, nichos: t.nichos, prazo: t.prazo, temas: t.temas });
  }
  return ordenar(out);
}

// ============================== análise por IA (opcional) ==============================
const SCHEMA_ANALISE = {
  type: "object",
  additionalProperties: false,
  properties: {
    itens: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string" },
          secao: { type: "string", enum: ["URGENTE", "IMPORTANTE", "CONTEXTO", "DESCARTAR"] },
          titulo: { type: "string" },
          resumo: { type: "string" },
          impacto: { type: "string" },
          nichos: { type: "array", items: { type: "string" } },
          prazo: { type: ["string", "null"] },
        },
        required: ["id", "secao", "titulo", "resumo", "impacto", "nichos", "prazo"],
      },
    },
  },
  required: ["itens"],
} as const;

const PROMPT_ANALISE = `Você é o analista de legislação de um escritório de contabilidade no Pará. Todo dia você recebe a lista de atos e notícias oficiais coletados nas fontes e decide o que o escritório precisa repassar aos clientes.

Para cada item recebido, devolva uma entrada com o mesmo "id" e classifique em:
- URGENTE: o escritório deve avisar o cliente hoje (prazo ou vigência em poucos dias, efeito imediato, risco de multa ou perda de direito).
- IMPORTANTE: avisar o cliente durante esta semana (obrigação ou mudança relevante com prazo mais folgado, norma publicada que altera rotina, consulta pública com prazo aberto).
- CONTEXTO: manter no radar e acompanhar os desdobramentos (projetos em tramitação, discussões, anúncios ainda sem efeito).
- DESCARTAR: não afeta contabilidade, tributos, trabalhista, previdência, obrigações acessórias, profissão contábil ou os nichos da carteira (ex.: ato de pessoal, evento, homenagem, matéria policial).

Regras de redação (linguagem técnica, acessível, objetiva e direta, em português do Brasil):
- "titulo": nome do ato ou da notícia, curto e claro.
- "resumo": 1 a 2 frases dizendo o que mudou, com números e datas SOMENTE se estiverem no texto recebido.
- "impacto": 2 a 4 frases sobre o que muda na prática para as empresas afetadas e o que o escritório deve fazer (revisar cálculo, atualizar cadastro, avisar o cliente, observar prazo). Seja específico para os nichos da carteira.
- "nichos": só chaves da lista de nichos fornecida, as que realmente são afetadas.
- "prazo": a data (AAAA-MM-DD) do prazo ou do início da vigência, se estiver no texto; senão null.
- Baseie-se APENAS no texto recebido. Nunca invente valores, datas, artigos ou números de normas. Se o texto não bastar para explicar o impacto, diga que é preciso ler o ato completo na fonte.
- Não repita o mesmo assunto em dois itens de seções diferentes.`;

export type PerfilResumo = { total: number; comCnae: number; nichos: Record<string, number> };
export async function analisarComIa(brutos: ItemBruto[], pre: Map<string, ItemAnalisado>, perfil: PerfilResumo, opcoes: { apiKey: string; modelo: string; hoje: string }): Promise<ItemAnalisado[]> {
  const cliente = new Anthropic({ apiKey: opcoes.apiKey });
  const candidatos = brutos.slice(0, 90);
  const entrada = {
    data_do_relatorio: opcoes.hoje,
    carteira: { total_de_empresas: perfil.total, nichos: NICHOS.map((n) => ({ chave: n.chave, descricao: n.descricao, empresas: perfil.nichos[n.chave] || 0 })) },
    itens: candidatos.map((b) => {
      const k = chaveDe(b.fonteId, b.url, b.titulo);
      return { id: k, fonte: b.fonteNome, tipo: b.tipo, publicado_em: b.publicadoEm, titulo: b.titulo, texto: cortar(b.resumo, 420), pre_classificacao: pre.get(k)?.secao || null };
    }),
  };
  const resposta = await cliente.messages.parse({
    model: opcoes.modelo,
    max_tokens: 12000,
    output_config: { effort: "medium", format: jsonSchemaOutputFormat(SCHEMA_ANALISE as any) },
    system: PROMPT_ANALISE,
    messages: [{ role: "user", content: [{ type: "text", text: `Itens coletados hoje:\n\n${JSON.stringify(entrada)}` }] }],
  });
  if (resposta.stop_reason === "refusal" || !resposta.parsed_output) throw new Error("a IA não devolveu a análise");
  const porId = new Map(candidatos.map((b) => [chaveDe(b.fonteId, b.url, b.titulo), b]));
  const chavesNicho = new Set(NICHOS.map((n) => n.chave));
  const out: ItemAnalisado[] = [];
  for (const r of (resposta.parsed_output as any).itens as any[]) {
    const b = porId.get(String(r.id));
    if (!b || r.secao === "DESCARTAR" || !SECOES.includes(r.secao)) continue;
    const prazo = typeof r.prazo === "string" && /^\d{4}-\d{2}-\d{2}$/.test(r.prazo) ? r.prazo : null;
    out.push({
      ...b,
      chave: String(r.id),
      secao: r.secao as Secao,
      resumoFinal: cortar(String(r.resumo || b.resumo || b.titulo), 700),
      impacto: cortar(String(r.impacto || ""), 1200),
      nichos: (r.nichos as string[]).filter((n) => chavesNicho.has(n)),
      prazo,
      temas: pre.get(String(r.id))?.temas || [],
      titulo: cortar(String(r.titulo || b.titulo), 220),
    });
  }
  return ordenar(out);
}

// ============================== relatório em Markdown ==============================
export function montarMarkdown(p: { data: string; itens: ItemAnalisado[]; status: StatusFonte[]; perfil: PerfilResumo; modo: "ia" | "regras" }): string {
  const L: string[] = [];
  L.push("# RELATÓRIO DIÁRIO DE ATUALIZAÇÕES CONTÁBEIS, FISCAIS E TRIBUTÁRIAS", "");
  L.push(`**Data do relatório: ${dataBr(p.data)} – ${diaSemanaPt(p.data)}.**`, "");
  if (!p.itens.length) {
    L.push("Não foram identificadas novidades relevantes nas fontes consultadas.", "");
  }
  for (const s of SECOES) {
    const itens = p.itens.filter((i) => i.secao === s);
    if (!itens.length && p.itens.length) {
      L.push(`## ${ROTULO_SECAO[s]}`, "", "Nenhum item nesta seção hoje.", "");
      continue;
    }
    if (!itens.length) continue;
    L.push(`## ${ROTULO_SECAO[s]}`, "");
    itens.forEach((i, n) => {
      L.push(`### ${n + 1}. ${i.titulo}`, "");
      L.push(`- **Fonte oficial:** [${i.fonteNome}](${i.url})${i.publicadoEm ? ` (publicado em ${dataBr(i.publicadoEm)})` : ""}`);
      L.push(`- **O que mudou:** ${i.resumoFinal}`);
      if (i.impacto) L.push(`- **Impacto na prática:** ${i.impacto}`);
      if (i.prazo) L.push(`- **Prazo / vigência:** ${dataBr(i.prazo)}`);
      if (i.nichos.length) L.push(`- **Quem pode ser afetado:** ${i.nichos.map((n) => `${rotuloNicho(n)} (${p.perfil.nichos[n] ?? 0})`).join(", ")}`);
      L.push("");
    });
  }
  L.push("---", "", `Fontes consultadas: ${p.status.map((s) => `${s.nome} ${s.ok ? `(${s.itens} item(ns) na janela)` : `(indisponível: ${s.erro})`}`).join("; ")}.`, "");
  L.push(`Análise: ${p.modo === "ia" ? "por inteligência artificial" : "por regras automáticas"}, sobre a carteira de ${p.perfil.total} empresas ativas.`, "");
  return L.join("\n");
}

// Janela de coleta: do dia seguinte ao último relatório até hoje, no mínimo 2 e no máximo 4 dias. O primeiro
// relatório olha 7 dias para já trazer o que ainda está valendo (prazos abertos, programas em vigor).
export function janelaDeColeta(hoje: string, ultimoRelatorio: string | null): Janela {
  const dias = ultimoRelatorio ? Math.min(4, Math.max(2, diasEntre(ultimoRelatorio, hoje))) : 7;
  return { hoje, desde: somarDias(hoje, -dias) };
}
