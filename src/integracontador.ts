import https from "https";
import * as nfse from "./nfse";

/**
 * Integração com o "Integra Contador" (Receita Federal + SERPRO) — DAS, Declaração do Simples
 * Nacional (PGDAS-D), Situação Fiscal (SITFIS) e DCTFWeb.
 *
 * IMPORTANTE — diferente de NF-e/NFS-e/OneDrive: este é um serviço PAGO (cobrança por uso, ex.:
 * R$0,80 por DAS emitido em 01/2025), contratado pelo próprio escritório na Loja SERPRO
 * (loja.serpro.gov.br) com o e-CNPJ dele — não é o certificado da empresa-cliente. Cada
 * empresa-cliente precisa dar "autorização de acesso" pro CNPJ do escritório no e-CAC dela, E o
 * escritório precisa aceitar essa autorização manualmente (até 30 dias) — isso não dá pra
 * automatizar por API, é um passo humano no e-CAC.
 *
 * Construído a partir da documentação oficial (apicenter.estaleiro.serpro.gov.br/documentacao/
 * api-integra-contador) — a autenticação e o fluxo do PGDASD/SITFIS foram confirmados contra a
 * documentação real (exemplos literais de request/response). O DCTFWeb (consultarDctfWeb) tem a
 * estrutura pronta mas os idServico exatos NÃO foram confirmados — só usar depois de checar contra
 * o Swagger real (só acessível com uma conta contratada). NUNCA testado contra uma conta real (o
 * escritório ainda não contratou) — é bem possível que algum campo precise de ajuste no primeiro
 * uso de verdade, do mesmo jeito que aconteceu com nfse.ts e asaas.ts antes de funcionarem.
 */

const AUTH_URL = "https://autenticacao.sapi.serpro.gov.br/authenticate";
const GATEWAY_BASE = "https://gateway.apiserpro.serpro.gov.br/integra-contador/v1";

export interface TokenIntegraContador {
  accessToken: string;
  jwtToken: string;
  expiresIn: number;
  obtidoEm: number; // Date.now() no momento da obtenção, pra saber quando renovar
}

type RespostaHttps = { status: number; corpo: string; headers: Record<string, string | string[] | undefined> };
// Retry automático pra falha de conexão (não pra erro de negócio — HTTP 4xx/5xx já vem como
// resposta normal, resolvida, não como rejeição; só timeout/conexão encerrada chegam aqui). Achado
// ao vivo: o gateway do SERPRO fecha a conexão sem aviso de vez em quando — chamadas isoladas logo
// em seguida sempre funcionaram na hora, então vale muito a pena tentar de novo automaticamente em
// vez de deixar a busca inteira falhar (ou pior, ficar presa até o timeout externo de 3 minutos).
async function chamarHttps(opts: {
  hostname: string;
  path: string;
  method: string;
  headers: Record<string, string>;
  cert?: string;
  key?: string;
  corpo?: Buffer;
}): Promise<RespostaHttps> {
  const TENTATIVAS = 3;
  let ultimoErro: Error = new Error("Falha desconhecida ao chamar o Integra Contador.");
  for (let tentativa = 1; tentativa <= TENTATIVAS; tentativa++) {
    try {
      return await chamarHttpsUmaVez(opts);
    } catch (e: any) {
      ultimoErro = e;
      if (tentativa < TENTATIVAS) await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  throw ultimoErro;
}
function chamarHttpsUmaVez(opts: {
  hostname: string;
  path: string;
  method: string;
  headers: Record<string, string>;
  cert?: string;
  key?: string;
  corpo?: Buffer;
}): Promise<RespostaHttps> {
  return new Promise((resolve, reject) => {
    let finalizado = false;
    // Achado ao vivo (2ª rodada): a opção "timeout" do https.request é um timeout de INATIVIDADE do
    // socket — se o SERPRO for mandando dados aos poucos (mesmo bem devagar), cada byte reinicia a
    // contagem e o timeout nunca dispara, mesmo a chamada toda demorando minutos. Por isso troca por
    // um prazo explícito (setTimeout comum), que sempre dispara no tempo certo, não importa o que
    // aconteça na conexão — junto com o fix anterior de "close" sem "end" (conexão fechada cedo sem
    // avisar), fecha as duas formas encontradas de a Promise nunca resolver nem rejeitar sozinha.
    const PRAZO_MS = 25000;
    const prazoTimer = setTimeout(() => {
      if (finalizado) return;
      finalizado = true;
      req.destroy();
      reject(new Error("Tempo esgotado ao conectar no Integra Contador (SERPRO)."));
    }, PRAZO_MS);
    const req = https.request({ hostname: opts.hostname, path: opts.path, method: opts.method, headers: opts.headers, cert: opts.cert, key: opts.key }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        if (finalizado) return;
        finalizado = true;
        clearTimeout(prazoTimer);
        resolve({ status: res.statusCode || 0, corpo: Buffer.concat(chunks).toString("utf8"), headers: res.headers as any });
      });
      // "close" dispara tanto no fim normal (depois de "end", quando finalizado já é true — não faz
      // nada) quanto quando a conexão é encerrada prematuramente pelo servidor (finalizado ainda
      // false — rejeita na hora, sem esperar o prazo inteiro).
      res.on("close", () => {
        if (finalizado) return;
        finalizado = true;
        clearTimeout(prazoTimer);
        reject(new Error("A conexão com o Integra Contador (SERPRO) foi encerrada antes da resposta terminar — tente de novo."));
      });
    });
    req.on("error", (e) => {
      if (finalizado) return;
      finalizado = true;
      clearTimeout(prazoTimer);
      reject(e);
    });
    if (opts.corpo) req.write(opts.corpo);
    req.end();
  });
}
// No cache do SITFIS, uma resposta 304 (protocolo já solicitado antes, ainda não consumido no
// /emitir) não tem corpo — o protocolo vem dentro do header ETag, no formato
// `"protocoloRelatorio:<valor>"` (com aspas, padrão HTTP de ETag). Ver documentação oficial:
// apicenter.estaleiro.serpro.gov.br/documentacao/api-integra-contador/pt/solucoes/integra-sitfis/sitfis/cache/
function extrairProtocoloDoETag(etag: string | string[] | undefined): string | null {
  const valor = Array.isArray(etag) ? etag[0] : etag;
  if (!valor) return null;
  const semAspas = valor.replace(/^W\//, "").replace(/^"|"$/g, "");
  const m = semAspas.match(/^protocoloRelatorio:(.+)$/);
  return m ? m[1] : null;
}

// Autenticação: mTLS com o e-CNPJ do escritório + Basic auth (consumerKey:consumerSecret, da Loja
// SERPRO) → devolve um par de tokens (access_token curto, ~33min) usado nas chamadas seguintes.
export async function autenticar(cert: nfse.CertificadoInfo, consumerKey: string, consumerSecret: string): Promise<TokenIntegraContador> {
  const basic = Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64");
  const corpo = Buffer.from("grant_type=client_credentials", "utf8");
  const url = new URL(AUTH_URL);
  const { status, corpo: resposta } = await chamarHttps({
    hostname: url.hostname,
    path: url.pathname,
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Role-Type": "TERCEIROS",
      "Content-Type": "application/x-www-form-urlencoded",
      "Content-Length": String(corpo.length),
    },
    cert: cert.certPem,
    key: cert.privateKeyPem,
    corpo,
  });
  let json: any;
  try {
    json = JSON.parse(resposta);
  } catch {
    throw new Error(`Resposta inesperada do Integra Contador ao autenticar (HTTP ${status}): ${resposta.slice(0, 300)}`);
  }
  if (status !== 200 || !json.access_token) {
    throw new Error(json.mensagem || json.message || `Falha ao autenticar no Integra Contador (HTTP ${status}).`);
  }
  return { accessToken: json.access_token, jwtToken: json.jwt_token, expiresIn: json.expires_in || 1800, obtidoEm: Date.now() };
}
export function tokenValido(token: TokenIntegraContador | null): boolean {
  if (!token) return false;
  // Renova um pouco antes de expirar de verdade (30s de folga), pra não arriscar usar um token
  // que expira no meio da chamada seguinte.
  return Date.now() - token.obtidoEm < (token.expiresIn - 30) * 1000;
}

export interface PedidoIntegraContador {
  base: "Emitir" | "Consultar" | "Declarar" | "Apoiar" | "Monitorar";
  contratanteCnpj: string; // CNPJ do escritório (quem contratou o serviço)
  contribuinteDocumento: string; // CNPJ ou CPF da empresa-cliente sendo consultada
  idSistema: string;
  idServico: string;
  versaoSistema: string;
  dados: object | ""; // "" (string vazia) pros poucos serviços que rejeitam até "{}" — ex.: PARCSN Consultar Pedidos (ver PEDIDOSPARC163)
}
interface RespostaIntegraContador {
  status: number;
  mensagens: { codigo: string; texto: string }[];
  dados: any; // já decodificado de JSON, se a Receita mandar string JSON escapada dentro de "dados"
  etagProtocolo: string | null; // só preenchido quando status===304 no SITFIS — ver extrairProtocoloDoETag
  etag: string | null; // header ETag cru (no SITFIS, o 204 manda "tempoEspera:4000" aqui)
}
// Registro de consumo: toda chamada ao gateway é cobrada pelo SERPRO, e este módulo não tem banco —
// quem importa (server.ts) se inscreve aqui pra gravar cada chamada que chegou a ter resposta. Erro no
// observador nunca interfere na chamada.
export type ChamadaIntegraContador = { base: string; idSistema: string; idServico: string; contratanteCnpj: string; contribuinteDocumento: string; status: number };
let observadorDeChamadas: ((c: ChamadaIntegraContador) => void) | null = null;
export function observarChamadas(fn: (c: ChamadaIntegraContador) => void): void {
  observadorDeChamadas = fn;
}
export async function chamarServico(token: TokenIntegraContador, pedido: PedidoIntegraContador): Promise<RespostaIntegraContador> {
  const documentoLimpo = pedido.contribuinteDocumento.replace(/\D/g, "");
  const cnpjContratanteLimpo = pedido.contratanteCnpj.replace(/\D/g, "");
  const corpoObj = {
    contratante: { numero: cnpjContratanteLimpo, tipo: 2 },
    autorPedidoDados: { numero: cnpjContratanteLimpo, tipo: 2 },
    contribuinte: { numero: documentoLimpo, tipo: documentoLimpo.length === 11 ? 1 : 2 },
    pedidoDados: {
      idSistema: pedido.idSistema,
      idServico: pedido.idServico,
      versaoSistema: pedido.versaoSistema,
      // typeof "" === "string": alguns serviços (achado ao vivo: PARCSN Consultar Pedidos, erro
      // "ER_N007") rejeitam até "{}" e exigem o campo "dados" literalmente vazio — diferente do
      // resto dos serviços, que aceitam (e a doc pede) um objeto JSON stringificado normal.
      dados: typeof pedido.dados === "string" ? pedido.dados : JSON.stringify(pedido.dados),
    },
  };
  const corpo = Buffer.from(JSON.stringify(corpoObj), "utf8");
  const url = new URL(`${GATEWAY_BASE}/${pedido.base}`);
  const { status, corpo: resposta, headers: respHeaders } = await chamarHttps({
    hostname: url.hostname,
    path: url.pathname,
    method: "POST",
    headers: {
      Authorization: `Bearer ${token.accessToken}`,
      jwt_token: token.jwtToken,
      "Content-Type": "application/json",
      "Content-Length": String(corpo.length),
    },
    corpo,
  });
  try {
    observadorDeChamadas?.({ base: pedido.base, idSistema: pedido.idSistema, idServico: pedido.idServico, contratanteCnpj: cnpjContratanteLimpo, contribuinteDocumento: documentoLimpo, status });
  } catch { /* registro de consumo nunca derruba a chamada */ }
  // 304 (Not Modified) no SITFIS não é erro — é o mecanismo de cache deles: o protocolo (pedido
  // anterior, ainda não consumido no /emitir) vem no header ETag em vez do corpo, que fica vazio.
  const etagCru = respHeaders.etag == null ? null : String(Array.isArray(respHeaders.etag) ? respHeaders.etag[0] : respHeaders.etag);
  if (status === 304) return { status, mensagens: [], dados: null, etagProtocolo: extrairProtocoloDoETag(respHeaders.etag), etag: etagCru };
  // 204 vem sem corpo (no SITFIS: "relatório ainda em processamento", com o novo tempo de espera no
  // ETag) — antes caía no JSON.parse e virava "Resposta inesperada", derrubando a Situação Fiscal.
  if (status === 204) return { status, mensagens: [], dados: null, etagProtocolo: null, etag: etagCru };
  let json: any;
  try {
    json = JSON.parse(resposta);
  } catch {
    throw new Error(`Resposta inesperada do Integra Contador (HTTP ${status}): ${resposta.slice(0, 300)}`);
  }
  if (status === 401) throw new Error("TOKEN_EXPIRADO"); // sinal especial — quem chama deve reautenticar e tentar de novo uma vez
  const mensagens = Array.isArray(json.mensagens) ? json.mensagens.map((m: any) => ({ codigo: m.codigo || m.Codigo, texto: m.texto || m.Texto })) : [];
  if (status < 200 || status >= 300) {
    const texto = mensagens.map((m: any) => `${m.codigo}: ${m.texto}`).join(" | ") || `HTTP ${status}`;
    throw new Error(texto);
  }
  let dados = json.dados;
  if (typeof dados === "string") {
    try {
      dados = JSON.parse(dados);
    } catch {
      /* alguns serviços devolvem "dados" já como objeto, outros como string JSON escapada — mantém como veio se não for parseável */
    }
  }
  return { status: json.status ?? status, mensagens, dados, etagProtocolo: null, etag: etagCru };
}

// ===================== PGDASD (DAS + Declaração do Simples Nacional) — confirmado na doc oficial =====================
export interface DasEmitido {
  numeroDocumento: string | null;
  periodoApuracao: string | null;
  dataVencimento: string | null;
  dataLimiteAcolhimento: string | null;
  valores: any;
  pdfBase64: string | null;
}
// Resposta real confirmada contra conta de produção (bem diferente do que a doc oficial sozinha
// sugeria): "dados" vem como array com 1 item — { pdf, cnpjCompleto, detalhamentoDas: { ... } } —
// não como um objeto plano com pdf/numeroDocumento direto na raiz.
function extrairDasEmitido(dadosResposta: any): DasEmitido {
  const item = Array.isArray(dadosResposta) ? dadosResposta[0] : dadosResposta?.["0"] || dadosResposta;
  const det = item?.detalhamentoDas || {};
  return {
    numeroDocumento: det.numeroDocumento || null,
    periodoApuracao: det.periodoApuracao || null,
    dataVencimento: det.dataVencimento || null,
    dataLimiteAcolhimento: det.dataLimiteAcolhimento || null,
    valores: det.valores || null,
    pdfBase64: item?.pdf || null,
  };
}
// Gera o DAS a partir de uma declaração PGDAS-D já transmitida (o que a maioria dos escritórios
// quer: "o DAS de tal competência"), usando os valores já apurados/declarados — não pede pra
// informar tributo/valor na mão. Rodar de novo pro mesmo período recalcula o DAS (útil se a
// declaração daquela competência foi retificada depois da primeira busca).
export async function gerarDas(token: TokenIntegraContador, contratanteCnpj: string, cnpjEmpresa: string, periodoApuracao: string): Promise<DasEmitido> {
  const r = await chamarServico(token, {
    base: "Emitir",
    contratanteCnpj,
    contribuinteDocumento: cnpjEmpresa,
    idSistema: "PGDASD",
    idServico: "GERARDAS12",
    versaoSistema: "1.0",
    dados: { periodoApuracao: String(periodoApuracao) },
  });
  return extrairDasEmitido(r.dados);
}
// Gera um DAS avulso informando os tributos/valores na mão (idServico GERARDASAVULSO19) — diferente
// do gerarDas acima, esse NÃO usa uma declaração já transmitida; exige montar ListaTributos
// (Codigo/Valor/CodMunicipio/uf) por fora, então não é chamado automaticamente na busca — deixado
// pronto pra um caso de uso futuro que realmente precise montar um DAS do zero.
export async function gerarDasAvulso(token: TokenIntegraContador, contratanteCnpj: string, cnpjEmpresa: string, periodoApuracao: string, listaTributos: object[]): Promise<DasEmitido> {
  const r = await chamarServico(token, {
    base: "Emitir",
    contratanteCnpj,
    contribuinteDocumento: cnpjEmpresa,
    idSistema: "PGDASD",
    idServico: "GERARDASAVULSO19",
    versaoSistema: "1.0",
    dados: { periodoApuracao: Number(periodoApuracao), listaTributos },
  });
  return extrairDasEmitido(r.dados);
}
export interface DeclaracaoSimplesNacional {
  numeroDeclaracao: string | null;
  periodoApuracao: string; // AAAAMM
  dataTransmissao: string | null;
  numeroDasGerado: string | null; // último DAS já gerado no histórico do SERPRO pra esse período, se houver (só o número — não vem PDF aqui)
  dasPago: boolean | null;
}
// Lista as declarações do Simples Nacional já entregues (não transmite uma nova — só consulta o
// que já existe). Transmitir uma declaração nova exige todos os dados de apuração de receita por
// atividade/período, que este sistema ainda não coleta — fica pra uma etapa futura.
//
// Resposta real da Receita (confirmado contra conta de produção, bem diferente do que a doc oficial
// sozinha sugeria): dados.periodos[] — cada item tem periodoApuracao e uma lista "operacoes" com
// tipoOperacao "Original" (a declaração em si, dentro de indiceDeclaracao) ou "Geração de DAS" /
// "DAS de Cobrança" (dentro de indiceDas) — não vem um array plano de declarações como o nome do
// serviço sugere.
export async function consultarDeclaracoesPorAno(token: TokenIntegraContador, contratanteCnpj: string, cnpjEmpresa: string, ano: string): Promise<DeclaracaoSimplesNacional[]> {
  const r = await chamarServico(token, {
    base: "Consultar",
    contratanteCnpj,
    contribuinteDocumento: cnpjEmpresa,
    idSistema: "PGDASD",
    idServico: "CONSDECLARACAO13",
    versaoSistema: "1.0",
    dados: { anoCalendario: String(ano) },
  });
  return extrairDeclaracoes(Array.isArray(r.dados?.periodos) ? r.dados.periodos : []);
}
// Consulta de UM mês só (CONSDECLARACAO13 com periodoApuracao em vez de anoCalendario — os dois são
// excludentes). Botão "Consultar declaração do mês" da tela da empresa (pedido 2026-12-02): evita a busca
// completa da empresa quando só se quer conferir uma competência. A resposta por período vem em
// dados.periodo (um objeto só), não em dados.periodos[] como a consulta por ano.
export async function consultarDeclaracaoDoPeriodo(token: TokenIntegraContador, contratanteCnpj: string, cnpjEmpresa: string, periodoApuracao: string): Promise<DeclaracaoSimplesNacional[]> {
  const r = await chamarServico(token, {
    base: "Consultar",
    contratanteCnpj,
    contribuinteDocumento: cnpjEmpresa,
    idSistema: "PGDASD",
    idServico: "CONSDECLARACAO13",
    versaoSistema: "1.0",
    dados: { periodoApuracao: String(periodoApuracao) },
  });
  const d = r.dados || {};
  const lista = Array.isArray(d.periodos) ? d.periodos : d.periodo ? (Array.isArray(d.periodo) ? d.periodo : [d.periodo]) : [];
  // Diagnóstico do 1º uso real: se a Receita devolver outro formato, fica registrado quais campos vieram.
  if (!lista.length) console.log(`[Integra Contador] CONSDECLARACAO13 por período ${periodoApuracao}: nenhum período na resposta (campos: ${Object.keys(d).join(", ") || "nenhum"})`);
  return extrairDeclaracoes(lista.map((p: any) => ({ ...p, periodoApuracao: p?.periodoApuracao ?? periodoApuracao })));
}
function extrairDeclaracoes(periodos: any[]): DeclaracaoSimplesNacional[] {
  const resultado: DeclaracaoSimplesNacional[] = [];
  for (const p of periodos) {
    const operacoes = Array.isArray(p.operacoes) ? p.operacoes : [];
    const original = operacoes.find((o: any) => o.tipoOperacao === "Original" && o.indiceDeclaracao);
    if (!original) continue; // período sem declaração transmitida ainda (ex.: mês corrente) — nada a mostrar
    const dasOperacoes = operacoes.filter((o: any) => o.indiceDas).map((o: any) => o.indiceDas);
    const ultimoDas = dasOperacoes[dasOperacoes.length - 1] || null;
    resultado.push({
      numeroDeclaracao: original.indiceDeclaracao.numeroDeclaracao || null,
      periodoApuracao: String(p.periodoApuracao),
      dataTransmissao: original.indiceDeclaracao.dataHoraTransmissao || null,
      numeroDasGerado: ultimoDas?.numeroDas || null,
      // Pago = QUALQUER DAS da competência pago (não só o último): o cliente costuma gerar vários DAS
      // no mês (ex.: um por dia) e pagar um do meio — olhar só o último dava "não pago" falso.
      dasPago: dasOperacoes.length ? dasOperacoes.some((x: any) => !!x.dasPago) : null,
    });
  }
  return resultado;
}

// Declaração e recibo (PDF) de uma declaração PGDAS-D já transmitida — serviço CONSDECREC15 (por número da
// declaração). O formato exato do retorno não é garantido pela doc, então procura o PDF em base64 dentro de
// "declaracao" e "recibo" com tolerância (string direta ou objeto com pdf/arquivo/conteudo/base64).
function acharPdfBase64(v: any): string | null {
  if (!v) return null;
  if (typeof v === "string") return v.length > 200 ? v : null;
  if (Array.isArray(v)) { for (const x of v) { const r = acharPdfBase64(x); if (r) return r; } return null; }
  if (typeof v === "object") {
    for (const k of ["pdf", "arquivo", "conteudo", "base64", "documento"]) { const r = acharPdfBase64(v[k]); if (r) return r; }
  }
  return null;
}
export async function consultarDeclaracaoERecibo(token: TokenIntegraContador, contratanteCnpj: string, cnpjEmpresa: string, numeroDeclaracao: string): Promise<{ declaracaoPdf: string | null; reciboPdf: string | null }> {
  const r = await chamarServico(token, {
    base: "Consultar",
    contratanteCnpj,
    contribuinteDocumento: cnpjEmpresa,
    idSistema: "PGDASD",
    idServico: "CONSDECREC15",
    versaoSistema: "1.0",
    dados: { numeroDeclaracao: String(numeroDeclaracao) },
  });
  const d: any = Array.isArray(r.dados) ? r.dados[0] : r.dados;
  const declaracaoPdf = acharPdfBase64(d?.declaracao);
  const reciboPdf = acharPdfBase64(d?.recibo);
  if (!declaracaoPdf && !reciboPdf) throw new Error("A Receita não devolveu os PDFs desta declaração (campos recebidos: " + Object.keys(d || {}).join(", ") + ").");
  return { declaracaoPdf, reciboPdf };
}

// Consulta de pagamentos (PAGTOWEB / PAGAMENTOS71) — doc oficial: dados aceita intervaloDataArrecadacao,
// numeroDocumentoLista, codigoReceitaLista...; "dados" da resposta é uma lista de documentos pagos.
export interface PagamentoArrecadado {
  numeroDocumento: string | null;
  dataArrecadacao: string | null;
  periodoApuracao: string | null;
  valorTotal: number | null;
}
export async function consultarPagamentos(
  token: TokenIntegraContador, contratanteCnpj: string, cnpjEmpresa: string,
  filtro: { dataInicial: string; dataFinal: string; numeroDocumentoLista?: string[] }
): Promise<PagamentoArrecadado[]> {
  const dados: any = { intervaloDataArrecadacao: { dataInicial: filtro.dataInicial, dataFinal: filtro.dataFinal }, primeiroDaPagina: 0, tamanhoDaPagina: 100 };
  if (filtro.numeroDocumentoLista?.length) dados.numeroDocumentoLista = filtro.numeroDocumentoLista;
  const r = await chamarServico(token, { base: "Consultar", contratanteCnpj, contribuinteDocumento: cnpjEmpresa, idSistema: "PAGTOWEB", idServico: "PAGAMENTOS71", versaoSistema: "1.0", dados });
  const lista = Array.isArray(r.dados) ? r.dados : Array.isArray(r.dados?.pagamentos) ? r.dados.pagamentos : [];
  return lista.map((p: any) => ({
    numeroDocumento: p.numeroDocumento != null ? String(p.numeroDocumento) : null,
    dataArrecadacao: p.dataArrecadacao || null,
    periodoApuracao: p.periodoApuracao || null,
    valorTotal: p.valorTotal ?? null,
  }));
}

// ===================== SITFIS (Situação Fiscal) — confirmado na doc oficial, fluxo em 2 passos =====================
// Passo 1: pede um "protocolo" (a Receita processa em segundo plano). Passo 2: usa o protocolo pra
// pegar o relatório em PDF — pode vir "ainda processando" (202, espera X segundos) antes do PDF
// ficar pronto (200).
// tempoEspera do SITFIS é em MILISSEGUNDOS (doc oficial: "Tempo de espera em milissegundos (ms)
// estimado para acionar o serviço para obter o relatório") e vale já pra 1ª chamada do /Emitir: chamar
// antes da hora devolve 202 "em processamento" — e o 202 é cobrado (o 204, depois da espera, não).
// O 200 com [Aviso-Sitfis-AV02] (limite de solicitações) traz tempoEspera e nenhum protocolo.
export async function solicitarProtocoloSitfis(token: TokenIntegraContador, contratanteCnpj: string, documentoEmpresa: string): Promise<{ protocolo: string | null; tempoEsperaMs: number }> {
  const r = await chamarServico(token, {
    base: "Apoiar",
    contratanteCnpj,
    contribuinteDocumento: documentoEmpresa,
    idSistema: "SITFIS",
    idServico: "SOLICITARPROTOCOLO91",
    versaoSistema: "2.0",
    dados: {},
  });
  // 304 aqui é o cache do SITFIS: já existe um protocolo pedido antes pra esse contribuinte, ainda
  // não consumido no /emitir — vem no header ETag (extraído em chamarServico), não no corpo.
  if (r.status === 304) return { protocolo: r.etagProtocolo, tempoEsperaMs: 0 };
  const protocolo = r.dados?.protocoloRelatorio || r.dados?.protocolo || null;
  // Protocolo novo sem tempo informado: espera o mínimo (2s) mesmo assim — só o de cache (304) emite na hora.
  const tempoEsperaMs = Math.max(0, Number(r.dados?.tempoEspera) || 0) || (protocolo ? 2_000 : 0);
  if (!protocolo && !tempoEsperaMs) throw new Error("A Receita não devolveu um protocolo de relatório.");
  return { protocolo, tempoEsperaMs };
}
export async function emitirRelatorioSitfis(token: TokenIntegraContador, contratanteCnpj: string, documentoEmpresa: string, protocoloRelatorio: string): Promise<{ pronto: boolean; pdfBase64: string | null; tempoEsperaMs: number | null }> {
  const r = await chamarServico(token, {
    base: "Emitir",
    contratanteCnpj,
    contribuinteDocumento: documentoEmpresa,
    idSistema: "SITFIS",
    idServico: "RELATORIOSITFIS92",
    versaoSistema: "2.0",
    dados: { protocoloRelatorio },
  });
  if (r.status === 202 || r.status === 304) return { pronto: false, pdfBase64: null, tempoEsperaMs: Number(r.dados?.tempoEspera) || null };
  if (r.status === 204) return { pronto: false, pdfBase64: null, tempoEsperaMs: Number(/tempoEspera:(\d+)/i.exec(String(r.etag || ""))?.[1]) || null };
  return { pronto: true, pdfBase64: r.dados?.pdf || null, tempoEsperaMs: null };
}
// Junta os dois passos — pede o protocolo e espera o relatório ficar pronto (poll respeitando o
// tempoEspera que a própria Receita manda), com um teto de tentativas pra não esperar pra sempre.
// `ate` (timestamp): quem chama desiste nesse instante — passado dele não sai mais nenhuma chamada.
// Sem isso, depois do corte de tempo da busca o poll seguia sozinho em segundo plano, emitindo (cada
// /Emitir é cobrado, inclusive o 202 "em processamento") um relatório que ninguém mais ia guardar.
export async function obterRelatorioSitfisCompleto(token: TokenIntegraContador, contratanteCnpj: string, documentoEmpresa: string, opts: { ate?: number } = {}): Promise<string> {
  const esgotado = () => new Error("O relatório de situação fiscal não ficou pronto a tempo — tente de novo em alguns minutos.");
  const esperar = async (ms: number) => {
    if (opts.ate && Date.now() + ms >= opts.ate) throw esgotado();
    await new Promise((resolve) => setTimeout(resolve, ms));
  };
  // Espera mínima de 2s e máxima de 60s por rodada: o exemplo oficial chega a mandar tempoEspera 30
  // (30 ms), e um valor absurdo não pode prender a busca.
  const espera = (ms: number | null | undefined) => Math.min(60_000, Math.max(2_000, Number(ms) || 5_000));
  let protocolo: string | null = null;
  for (let tentativa = 0; tentativa < 10 && !protocolo; tentativa++) {
    const p = await solicitarProtocoloSitfis(token, contratanteCnpj, documentoEmpresa);
    protocolo = p.protocolo;
    // Aguarda o tempo que a Receita pediu ANTES do 1º /Emitir (e antes de pedir protocolo de novo no AV02).
    if (!protocolo || p.tempoEsperaMs) await esperar(espera(p.tempoEsperaMs));
  }
  if (!protocolo) throw new Error("A Receita não devolveu um protocolo de relatório a tempo — tente de novo em alguns minutos.");
  let ultimoErroTransitorio: any = null;
  for (let tentativa = 0; tentativa < 10; tentativa++) {
    try {
      const r = await emitirRelatorioSitfis(token, contratanteCnpj, documentoEmpresa, protocolo);
      if (r.pronto && r.pdfBase64) return r.pdfBase64;
      await esperar(espera(r.tempoEsperaMs));
    } catch (e: any) {
      // Achado ao vivo: "[Erro-Sitfis-ER03] : Erro ao obter o relatório. Tente novamente mais
      // tarde." — a própria Receita pedindo retry, não um erro definitivo. chamarServico lança
      // Error na hora (não devolve {pronto:false}), então sem isso o /emitir desistia na PRIMEIRA
      // ocorrência, mesmo a mensagem dizendo explicitamente "tente novamente". Trata como "ainda
      // não pronto" e continua o poll com o mesmo protocolo, até o teto de tentativas.
      if (!/ER03|tente novamente/i.test(String(e?.message || ""))) throw e;
      ultimoErroTransitorio = e;
      await esperar(8000);
    }
  }
  throw ultimoErroTransitorio || esgotado();
}

// ===================== DCTFWeb — GERARGUIA31 confirmado contra o catálogo oficial de serviços =====================
// Confirmado em apicenter.estaleiro.serpro.gov.br/documentacao/api-integra-contador/pt/catalogo_de_servicos/
// (a árvore pt/sistemas/... do site estava fora do ar — 500 — no momento da checagem; a árvore
// espelhada pt/solucoes/integra-dctfweb/dctfweb/servicos/gerar_guia/ confirmou o exemplo de
// request/response abaixo). idServico "Emitir Guia do DARF da MAED" e variações de reclamatória
// trabalhista/aferição de obra existem mas não são usadas aqui — cobre só o caso comum (guia mensal
// de PJ a partir de uma declaração já transmitida).
export interface GuiaDctfWeb {
  periodoApuracao: string; // AAAAMM
  pdfBase64: string | null;
}
// Gera a guia (DARF) a partir de uma declaração DCTFWeb já transmitida pro período — não transmite
// declaração nenhuma (isso é feito por fora, no Domínio Sistemas ou e-CAC). Se não houver declaração
// transmitida pro período pedido, a Receita devolve erro (propagado por chamarServico), tratado como
// falha não-fatal por quem chama — igual já acontece com gerarDas.
export async function gerarGuiaDctfWeb(token: TokenIntegraContador, contratanteCnpj: string, cnpjEmpresa: string, anoPA: string, mesPA: string): Promise<GuiaDctfWeb> {
  // Mesma distinção de categoria do CONSRECIBO32 (ver nota em consultarReciboDctfWeb) — sem isso, a
  // guia nunca seria gerada pra contribuinte CPF (a declaração não seria achada sob "GERAL_MENSAL").
  const categoria = cnpjEmpresa.replace(/\D/g, "").length === 11 ? "PF_MENSAL" : "GERAL_MENSAL";
  const r = await chamarServico(token, {
    base: "Emitir",
    contratanteCnpj,
    contribuinteDocumento: cnpjEmpresa,
    idSistema: "DCTFWEB",
    idServico: "GERARGUIA31",
    versaoSistema: "1.0",
    dados: { categoria, anoPA, mesPA },
  });
  return { periodoApuracao: `${anoPA}${mesPA}`, pdfBase64: r.dados?.PDFByteArrayBase64 || null };
}
export interface MensagemCaixaPostal {
  numeroControle: string | null;
  assunto: string | null;
  dataEnvio: string | null;
  horaEnvio: string | null;
  relevancia: string | null;
}
// Caixa Postal do e-CAC (comunicados da Receita Federal) — idSistema/idServico e o parâmetro
// statusLeitura confirmados contra a documentação oficial (a árvore pt/sistemas/... do site estava
// fora do ar — HTTP 500 — no momento da checagem; a árvore espelhada
// pt/solucoes/integra-caixapostal/caixapostal/servicos/... confirmou o exemplo de request/response).
// statusLeitura: "0"=não se aplica (todas), "1"=lida, "2"=não lida (o que interessa aqui).
// indicadorPagina: "0"=primeira página (até 50 mensagens, as mais recentes) — não pagina além
// disso; mais de 50 mensagens não lidas numa empresa só seria um caso bem fora do comum.
// Achado ao vivo (testado contra 4 empresas reais): a doc mostra "listaMensagens" direto em
// "dados", mas a resposta real vem aninhada em "dados.conteudo[0].listaMensagens" — sem esse ajuste
// a função sempre devolveria lista vazia, mesmo com mensagens reais não lidas. "dataEnvio" também
// vem como "AAAAMMDD" sem separador (ex. "20260624"), convertido aqui pra "AAAA-MM-DD" pra ficar
// utilizável direto (armazenamento e exibição) sem cada consumidor ter que saber desse formato.
export async function consultarMensagensCaixaPostalNaoLidas(token: TokenIntegraContador, contratanteCnpj: string, cnpjEmpresa: string): Promise<MensagemCaixaPostal[]> {
  const r = await chamarServico(token, {
    base: "Consultar",
    contratanteCnpj,
    contribuinteDocumento: cnpjEmpresa,
    idSistema: "CAIXAPOSTAL",
    idServico: "MSGCONTRIBUINTE61",
    versaoSistema: "1.0",
    dados: { statusLeitura: "2", indicadorPagina: "0" },
  });
  const lista = Array.isArray(r.dados?.conteudo?.[0]?.listaMensagens) ? r.dados.conteudo[0].listaMensagens : [];
  return lista.map((m: any) => {
    const d = String(m.dataEnvio || "");
    const dataEnvioIso = /^\d{8}$/.test(d) ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : m.dataEnvio || null;
    return {
      numeroControle: m.numeroControle != null ? String(m.numeroControle).trim() || null : null,
      assunto: m.assuntoModelo || null,
      dataEnvio: dataEnvioIso,
      horaEnvio: m.horaEnvio || null,
      relevancia: m.relevancia || null,
    };
  });
}
// CONSRECIBO32 ("Consultar Recibo de Transmissão") — testado ao vivo em produção 2026-11-03 (MSM,
// PA 09/2026 e 10/2026). Só devolve o recibo (PDF) de declaração TRANSMITIDA (situação Ativa); sem
// numeroReciboEntrega usa a mais recente. Sem declaração ativa NÃO lança erro: volta HTTP 200 com
// mensagens de negócio — MG08 "Não foi encontrada Declaração com os dados informados", RELAT00 "Não
// foi encontrada declaração ativa", MG10 "A declaração mais recente está na situação Em Andamento".
// O PDF traz período, "Declaração Retificadora Sim/Não", as origens ("Identificação da apuração de
// débitos": "<nº> / eSocial", "/ Reinf CP"...), data/hora de recebimento e nº do recibo (pág. 2).
export interface ReciboDctfWeb {
  pdfBase64: string | null;
  mensagens: { codigo: string; texto: string }[];
}
// Achado ao vivo 2026-11-05: pra contribuinte CPF (produtor rural/empregador doméstico), a categoria
// "GERAL_MENSAL" nunca acha a declaração — o e-CAC real mostra ela sob o filtro "Categoria Declaração:
// Geral PF", que na documentação de domínio do Integra Contador (apicenter.estaleiro.serpro.gov.br,
// sistema DCTFWEB) é o valor "PF_MENSAL" (código 50), diferente de "GERAL_MENSAL" (código 40, pra
// CNPJ). Sem isso, a consulta respondia "Nenhuma declaração transmitida" pra TODO mês de contribuinte
// CPF, mesmo com declaração ativa via eSocial — confirmado comparando com o e-CAC de verdade
// (LUCELIO OLIVEIRA MARTINS, WANDERLEY MELO NEPOMUCENO, competências 06-09/2026 "Ativa"/"eSocial").
export async function consultarReciboDctfWeb(token: TokenIntegraContador, contratanteCnpj: string, cnpjEmpresa: string, anoPA: string, mesPA: string): Promise<ReciboDctfWeb> {
  const categoria = cnpjEmpresa.replace(/\D/g, "").length === 11 ? "PF_MENSAL" : "GERAL_MENSAL";
  const r = await chamarServico(token, {
    base: "Consultar",
    contratanteCnpj,
    contribuinteDocumento: cnpjEmpresa,
    idSistema: "DCTFWEB",
    idServico: "CONSRECIBO32",
    versaoSistema: "1.0",
    dados: { categoria, anoPA, mesPA },
  });
  return { pdfBase64: r.dados?.PDFByteArrayBase64 || null, mensagens: r.mensagens || [] };
}

// ===================== PARCSN (Integra Parcelamento — Simples Nacional ordinário) — confirmado na
// documentação oficial (apicenter.estaleiro.serpro.gov.br/documentacao/api-integra-contador/pt/
// solucoes/integra-parcelamento/parcsn/), lançado pela SERPRO em nov/2024.
//
// IMPORTANTE — diferente do que o nome "Integra Parcelamento" sugere, NÃO existe serviço de
// simulação nem de adesão a um parcelamento novo por API — a Receita não expõe isso. A adesão em si
// (aceitar entrada, escolher quantidade de parcelas) só existe no e-CAC, é feita pelo escritório fora
// deste sistema. O que a API oferece é só CONSULTA de um parcelamento que já existe + EMISSÃO da guia
// de uma parcela específica — por isso o fluxo aqui é "vincular um parcelamento já concedido", não
// "solicitar/simular um parcelamento novo".
export interface ParcelamentoResumo {
  numero: number;
  dataDoPedido: string | null; // AAAAMMDD
  situacao: string | null;
  dataDaSituacao: string | null;
}
// Lista os parcelamentos (de qualquer situação, inclusive já encerrados) que já existem pra essa
// empresa na Receita — usado só pra o escritório escolher qual número vincular, sem precisar digitar
// às cegas.
export async function consultarPedidosParcelamento(token: TokenIntegraContador, contratanteCnpj: string, cnpjEmpresa: string): Promise<ParcelamentoResumo[]> {
  const r = await chamarServico(token, {
    base: "Consultar",
    contratanteCnpj,
    contribuinteDocumento: cnpjEmpresa,
    idSistema: "PARCSN",
    idServico: "PEDIDOSPARC163",
    versaoSistema: "1.0",
    dados: "", // achado ao vivo: rejeita "{}" com ER_N007 ("não requer nenhuma informação no campo dados")
  });
  const lista = r.dados?.parcelamentos || r.dados?.listaParcelamentos || [];
  return (Array.isArray(lista) ? lista : []).map((p: any) => ({
    numero: p.numero,
    dataDoPedido: p.dataDoPedido || null,
    situacao: p.situacao || null,
    dataDaSituacao: p.dataDaSituacao || null,
  }));
}
export interface ParcelamentoDetalhado extends ParcelamentoResumo {
  valorTotalConsolidado: number | null;
  quantidadeParcelas: number | null;
  valorPrimeiraParcela: number | null;
  valorParcelaBasica: number | null;
  detalhesJson: any; // payload cru da Receita (detalhesConsolidacao, demonstrativoPagamentos etc.) — guardado sem perder nada, mesmo o que este código ainda não usa pra decidir nada
}
// Detalhes completos de UM parcelamento específico (já concedido) — usado tanto pra vincular quanto
// pra atualizar o resumo mostrado ao escritório/cliente.
export async function consultarParcelamentoEspecifico(token: TokenIntegraContador, contratanteCnpj: string, cnpjEmpresa: string, numeroParcelamento: number): Promise<ParcelamentoDetalhado> {
  const r = await chamarServico(token, {
    base: "Consultar",
    contratanteCnpj,
    contribuinteDocumento: cnpjEmpresa,
    idSistema: "PARCSN",
    idServico: "OBTERPARC164",
    versaoSistema: "1.0",
    dados: { numeroParcelamento },
  });
  const d = r.dados || {};
  const cons = d.consolidacaoOriginal || d.consolidacao || {};
  return {
    numero: d.numero ?? numeroParcelamento,
    dataDoPedido: d.dataDoPedido || null,
    situacao: d.situacao || null,
    dataDaSituacao: d.dataDaSituacao || null,
    valorTotalConsolidado: cons.valorTotalConsolidado ?? null,
    quantidadeParcelas: cons.quantidadeParcelas ?? null,
    valorPrimeiraParcela: cons.primeiraParcela ?? null,
    valorParcelaBasica: cons.parcelaBasica ?? null,
    detalhesJson: d,
  };
}
// Emite a guia (DAS) de UMA parcela específica (mês AAAAMM) de um parcelamento já concedido — mesmo
// mecanismo usado pra "gerar a parcela de entrada" (é só a parcela do mês em que o parcelamento foi
// vinculado) quanto pras parcelas seguintes, buscadas pela mesma rotina automática mensal que já
// busca o DAS normal.
// Achado ao vivo: logo depois de vincular um parcelamento novo (situação "Aguardando Pagamento da 1ª
// Parcela"), a Receita bloqueia a emissão de QUALQUER parcela — não só as seguintes, a própria guia da
// entrada também — até confirmar o pagamento da 1ª parcela do lado deles (leva alguns dias úteis; a
// guia da entrada em si normalmente já foi baixada pelo escritório direto no e-CAC no momento da
// adesão). Isso volta como HTTP 200 com "dados" vazio e um aviso em "mensagens", não como erro — por
// isso devolve o aviso pro chamador guardar, em vez de descartar silenciosamente.
export async function emitirParcelaParcelamento(token: TokenIntegraContador, contratanteCnpj: string, cnpjEmpresa: string, anoMesParcela: number): Promise<{ pdfBase64: string | null; aviso: string | null }> {
  const r = await chamarServico(token, {
    base: "Emitir",
    contratanteCnpj,
    contribuinteDocumento: cnpjEmpresa,
    idSistema: "PARCSN",
    idServico: "GERARDAS161",
    versaoSistema: "1.0",
    dados: { parcelaParaEmitir: anoMesParcela },
  });
  const pdfBase64 = r.dados?.docArrecadacaoPdfB64 || null;
  const aviso = !pdfBase64 && r.mensagens?.length ? r.mensagens.map((m) => m.texto).join(" | ") : null;
  return { pdfBase64, aviso };
}
