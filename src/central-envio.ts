// Central de Envio de Documentos por setor (CRM, DP/RH, Contabilidade, Fiscal).
// Lê PDFs de pastas do Google Drive do escritório (conta de serviço, só leitura), identifica o tipo (Rescisão, Holerite…)
// pelas palavras-chave que o admin cadastra, acha a empresa pelo CNPJ dentro do PDF e coloca tudo em "Pendentes de envio".
// O envio (WhatsApp/e-mail) é sempre por clique e cada envio vira uma linha nova em "Enviados" — nada é sobrescrito.
import crypto from "crypto";
import fs from "fs";
import path from "path";
import type express from "express";
import multer from "multer";
import { PDFDocument } from "pdf-lib";
import JSZip from "jszip";
import { gerarPdfDeHtml } from "./contratos";

export const SETORES_CENTRAL = ["crm", "dprh", "contabil", "fiscal"] as const;
type Setor = (typeof SETORES_CENTRAL)[number];

type Deps = {
  sqlite: any;
  blockCliente: express.RequestHandler;
  requireAdmin: express.RequestHandler;
  abaConfigPermitida: (user: any) => boolean; // Administrador, ou Colaborador com a aba "Envio de documentos" liberada em Usuários
  hasPermissao: (user: any, modulo: any, acao: "visualizar" | "postar" | "editar") => boolean;
  cifrar: (s: string) => string;
  decifrar: (s: string) => string;
  uploadsDir: string;
  enviarEmail: (escritorioId: number, msg: any) => Promise<any>;
  // canal: "conversa" (número de atendimento, deskcomm) ou "meta" (API oficial da Meta, número separado) —
  // veio direto do body do pedido de envio (o usuário escolhe na hora, dois botões na tela).
  enviarWhatsapp: (escritorioId: number, telefone: string, vars: { nome: string; valor: string }[], arquivo: { nome: string; tipo: string; buffer: Buffer }, origem: { tabela: "central_envio_enviados"; id: number }, canal: string) => Promise<void>;
  mapaDocumentos: (escritorioId: number) => { porDocumento: Map<string, any>; porCodigo: Map<string, any> };
  identificarEmpresa: (mapa: { porDocumento: Map<string, any>; porCodigo: Map<string, any> }, texto: string, nomeArquivo: string) => { empresa: any | null; cnpjDetectado: string | null };
  extrairPeriodo: (texto: string, nomeArquivo: string) => { inicio: string; fim: string } | null;
  pdfParse: (buf: Buffer) => Promise<{ text: string }>;
  // Ponte com a grade "Envio de Documentos" (envio_templates/envio_atribuicoes/envio_periodos) — ver
  // registerCentralEnvio abaixo, centralEnvioEmpurrarParaGrade. São as mesmas funções que o Domínio Web
  // e o Integra Contador já usam pra alimentar aquela grade.
  envioObterOuCriarTemplateDraft: (escritorioId: number, nome: string) => number;
  envioAtribuicaoObterOuCriar: (templateId: number, empresaId: number) => number;
  envioAnexarPdf: (atribuicaoId: number, empresaId: number, ano: number, mes: number | null, nomeArquivo: string, pdfBase64: string, observacao: string, vencimentoIso: string | null) => number;
};

const norm = (s: string) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase();
// Só letras e números, sem acento: compara textos que diferem em espaçamento ou pontuação.
const compacto = (s: string) => norm(s).replace(/[^A-Z0-9]/g, "");
const nomeArquivoSeguro = (s: string) => String(s || "documento").replace(/[\\/:*?"<>|\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 150);

// ---------------------------------------------------------------- Google Drive (conta de serviço, somente leitura)
export type Cred = { client_email: string; private_key: string };
const tokens = new Map<number, { token: string; ate: number }>();

export async function tokenDrive(escId: number, cred: Cred): Promise<string> {
  const c = tokens.get(escId);
  if (c && c.ate > Date.now() + 60_000) return c.token;
  const b64 = (o: any) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const agora = Math.floor(Date.now() / 1000);
  const corpo = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: cred.client_email, scope: "https://www.googleapis.com/auth/drive.readonly", aud: "https://oauth2.googleapis.com/token", iat: agora, exp: agora + 3600 })}`;
  const assinatura = crypto.createSign("RSA-SHA256").update(corpo).sign(cred.private_key).toString("base64url");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${corpo}.${assinatura}` }),
    signal: AbortSignal.timeout(30_000),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Google recusou a chave da conta de serviço: ${j.error_description || j.error || r.status}`);
  tokens.set(escId, { token: j.access_token, ate: Date.now() + (j.expires_in || 3600) * 1000 });
  return j.access_token;
}
export async function driveGet(escId: number, cred: Cred, caminho: string, params: Record<string, string> = {}): Promise<any> {
  const t = await tokenDrive(escId, cred);
  const qs = new URLSearchParams({ supportsAllDrives: "true", includeItemsFromAllDrives: "true", ...params });
  const r = await fetch(`https://www.googleapis.com/drive/v3/${caminho}?${qs}`, { headers: { Authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(30_000) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Google Drive: ${j.error?.message || r.status}`);
  return j;
}
export async function driveBaixar(escId: number, cred: Cred, id: string): Promise<Buffer> {
  const t = await tokenDrive(escId, cred);
  const r = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`Google Drive: não consegui baixar o arquivo (${r.status}).`);
  return Buffer.from(await r.arrayBuffer());
}

// ---------------------------------------------------------------- leitura do PDF
// Títulos e rótulos dos modelos (nunca são nome de pessoa): "PROVENTOS E DESCONTOS", "BASE PARA CÁLCULO", "RECIBO DE FÉRIAS"…
const PALAVRAS_DE_TITULO = /PROVENTO|DESCONTO|\bBASE\b|CALCULO|\bTOTAL\b|LIQUIDO|PERIODO|NOTIFICACAO|FERIAS|RECIBO|AVISO|PREVIO|SALARIO|VENCIMENTO|REFERENCIA|DESCRICAO|CODIGO|FOLHA|MENSAL|TERMO|RESCISAO|CONTRATO|TRABALHO|EMPREGADOR|IDENTIFICACAO|DISCRIMINACAO|VERBAS|DEDUCOES|ADIANTAMENTO|HOLERITE|PAGAMENTO|ABONO|AQUISICAO|GOZO|CIENTE|\bDATA\b|VALOR|RUBRICA|CATEGORIA|TRABALHADOR|ASSINATURA|FUNCIONARIO|DEPARTAMENTO|ADMISSAO|CARGO|FILIAL|MATRICULA|DEPOSITO|SAQUE|BANCO|CONTRIBUICAO|SINDICAL|\bINSS\b|\bFGTS\b|\bIRRF\b|HORAS|\bMEDIA\b|\bDIAS\b|SERVICOS GERAIS|MENSALISTA|HORISTA|\bGERAL\b/;
const NOME_VALOR = "([A-ZÀ-Ú][A-ZÀ-Ú'.]*(?:[ ]+[A-ZÀ-Ú'.]+){1,8})";
export function extrairColaboradorECpf(texto: string, ehEmpresa: (nomeNormalizado: string) => boolean = () => false): { colaborador: string | null; cpf: string | null } {
  const cpfRot = /CPF[\s\S]{0,60}?(\d{3}\.\d{3}\.\d{3}-\d{2})/.exec(texto);
  const cpf = (cpfRot && cpfRot[1]) || (/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/.exec(texto) || [])[0] || null;
  // Nomes de pessoas vêm em MAIÚSCULAS nesses modelos; rótulos como "Número Carteira Profissional" (maiúscula/minúscula) não passam.
  const ruim = (v: string) => !/^[A-ZÀ-Ú][A-ZÀ-Ú'. ]{4,70}$/.test(v) || v.trim().split(/\s+/).length < 2 || /LTDA|EMPRESA|CNPJ|EIRELI|\bME\b|ENDERE|BAIRRO|MUNIC|CARTEIRA|S[ÉE]RIE/.test(v) || PALAVRAS_DE_TITULO.test(norm(v));
  // Junta TODOS os nomes de pessoa achados (PDF com vários recibos/holerites): mais de um nome diferente vira "Vários".
  const achados = new Map<string, string>();
  const guardar = (v: string) => { const t = v.replace(/\s+/g, " ").trim(); if (!ruim(t) && !ehEmpresa(norm(t))) achados.set(norm(t), t); }; // nome de empresa cadastrada nunca é nome de trabalhador
  // 1) Modelos numerados (ex.: Termo de Rescisão: "11 Nome" seguido do nome, mesmo com a célula ao lado na mesma linha)
  for (const m of texto.matchAll(new RegExp("(?<!\\d)\\d{1,2}\\s*Nome(?!\\s*d[ao]\\s*(?:M|P|Soc|Empr))\\s*[:\\-–]?\\s*" + NOME_VALOR, "g"))) guardar(m[1]);
  // Contrato de Experiência (texto corrido, sem rótulo "Nome"): "...designada EMPREGADORA e\nFULANO DA SILVA portador..."
  // Sem esse regex específico, o rótulo "EMPREGADO" da etapa 2 casava colado em "EMPREGADORA" (PDF sem espaço entre as
  // duas palavras na linha de assinatura) e devolvia o título "T E R M O DE PRORROGAÇÃO" em vez do nome do funcionário.
  const contratoExp = new RegExp("EMPREGADORA\\s+e\\s+" + NOME_VALOR + "\\s+portador", "i").exec(texto);
  if (contratoExp) guardar(contratoExp[1]);
  // Campo numerado "11 Nome" ou o do Contrato de Experiência achado: é ele — não mistura com o resto do texto.
  if (achados.size) { const n = [...achados.values()]; return { colaborador: n.length > 1 ? "Vários" : n[0], cpf: n.length > 1 ? null : cpf }; }
  // 1b) Rótulo no MEIO da linha, com pontilhado ("NOTIFICACAO:Nome do Empregado......:   FULANO") e o
  //     vocativo do Aviso de Férias ("Sra.: FULANO DE TAL").
  for (const m of texto.matchAll(/(?:Nome\s+do\s+(?:Empregado|Funcion[áa]rio|Colaborador|Trabalhador)[.\s]*[:\-–]|\bSr(?:a|\(a\))?\.?\s*:)[ \t]*([^\n\r]+)/gi)) {
    guardar(m[1].replace(/\d.*$/, "").replace(/\s{2,}.*/, "").trim());
  }
  if (achados.size) { const n = [...achados.values()]; return { colaborador: n.length > 1 ? "Vários" : n[0], cpf: n.length > 1 ? null : cpf }; }
  // 2) Rótulo no começo da linha: "Nome do Funcionário: FULANO", "Nome do empregado", "Empregado", "Colaborador"…
  const linhas = texto.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const rotulo = /^(?:\d{1,2}\s*)?(?:NOME(?:\s+DO)?(?:\s+(?:FUNCION[ÁA]RIO|EMPREGADO|COLABORADOR|TRABALHADOR))?(?!\s+D[AO]\s+(?:M[ÃA]E|PAI))|FUNCION[ÁA]RIO|EMPREGADO|COLABORADOR|TRABALHADOR)\s*[:\-–]?\s*(.*)$/i;
  const limpar = (v: string) => v.replace(/^[\d\s.\-–:]+/, "").replace(/\d.*$/, "").replace(/\s{2,}.*/, "").replace(/\s+(CPF|CTPS|PIS|CBO|ADMISS|CARGO|MATR).*$/i, "").trim();
  for (let i = 0; i < linhas.length; i++) {
    const m = rotulo.exec(linhas[i]);
    if (!m) continue;
    let achou = false;
    for (const cand of [m[1], linhas[i + 1] || "", linhas[i + 2] || "", linhas[i + 3] || "", linhas[i + 4] || ""]) {
      const v = limpar(cand || "");
      if (!ruim(v)) { guardar(v); achou = true; break; }
    }
    // Recibo de pagamento do Domínio: o nome vem na linha ACIMA do rótulo ("FULANO DE TAL" / "Nome do FuncionárioCBO").
    // Sem isso nenhum nome era achado e a etapa 3 devolvia a rubrica mais repetida ("CONTRIBUICAO SINDICAL", "HORAS EXTRAS").
    if (!achou && /^NOME\s+D[OA]\s+(?:FUNCION|EMPREGAD|COLABORADOR|TRABALHADOR)/i.test(linhas[i]) && i > 0) {
      const v = limpar(linhas[i - 1]);
      if (!ruim(v)) guardar(v);
    }
  }
  // 3) Sem rótulo reconhecível: o nome do trabalhador costuma se repetir (campo do nome, "CIENTE", assinatura). Vale a linha em
  //    MAIÚSCULAS que se repete 2+ vezes — nunca a da empresa nem títulos do modelo.
  if (!achados.size) {
    const cont = new Map<string, { nome: string; n: number }>();
    for (const l of linhas) {
      const v = l.replace(/\d.*$/, "").replace(/\s+/g, " ").trim();
      if (ruim(v)) continue;
      const c = cont.get(norm(v)) || { nome: v, n: 0 };
      c.n++;
      cont.set(norm(v), c);
    }
    // só o mais repetido (repetições de cidade/bairro não viram "Vários")
    const top = [...cont.values()].sort((x, y) => y.n - x.n)[0];
    if (top && top.n >= 2) achados.set(norm(top.nome), top.nome);
  }
  const nomes = [...achados.values()];
  return { colaborador: nomes.length > 1 ? "Vários" : nomes[0] || null, cpf: nomes.length > 1 ? null : cpf };
}
// Data do fato gerador do documento: na rescisão é a "Data de Afastamento" (campo 26). O texto do PDF pode vir com cada
// rótulo seguido do seu valor OU com a linha de rótulos e depois a linha de valores — os dois jeitos são tratados.
export function extrairDataAfastamento(texto: string): string | null {
  const D = "\\d{2}\\s*\\/\\s*\\d{2}\\s*\\/\\s*\\d{4}";
  const limpaData = (x: string) => x.replace(/\s+/g, "");
  // Sequências de 1 a 4 datas coladas ou separadas por espaço/linha ("20/03/202608/09/202608/09/2026")
  const corridas = [...texto.matchAll(new RegExp(`${D}(?:\\s*${D}){0,3}`, "g"))].map((m) => ({ pos: m.index || 0, datas: (m[0].match(new RegExp(D, "g")) || []).map(limpaData) }));
  const doGrupo = (datas: string[]) => (datas.length >= 3 ? datas[2] : datas[datas.length - 1]); // ordem do modelo: admissão, aviso prévio, afastamento
  // A) campo 24 "Data de Admissão": os valores dos campos 24, 25 e 26 vêm em sequência — a 3ª é a data de afastamento
  const adm = /Data\s+de\s+Admiss[ãa]o/i.exec(texto);
  if (adm) {
    const depois = corridas.find((c) => c.pos > adm.index && c.datas.length >= 2);
    if (depois) return doGrupo(depois.datas);
    const antes = [...corridas].reverse().find((c) => c.pos < adm.index && c.datas.length >= 3);
    if (antes) return doGrupo(antes.datas);
  }
  // B) rótulo "Data de Afastamento": valor logo depois dele, ou (rótulos em linha e valores na seguinte) a última data da sequência
  const rot = /Data\s+de\s+Afastamento/i.exec(texto);
  if (!rot) return null;
  const depois = corridas.find((c) => c.pos > rot.index);
  if (!depois) return null;
  const entre = texto.slice(rot.index + rot[0].length, depois.pos);
  if (!/Cod\.?\s*Afastamento|Pens[ãa]o|Categoria|\d{2}\s+[A-Z]/i.test(entre)) return depois.datas[0]; // rótulo e valor juntos
  return depois.datas[depois.datas.length - 1];
}
// "Competência: 08/2026", "Mês/Ano: 08/2026", "Referente a 08/2026" e "Agosto de 2026" (folha mensal); nas férias, o período de gozo.
const MESES_NOME = ["janeiro", "fevereiro", "marco", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
export function extrairCompetenciaMes(texto: string): string | null {
  // O período de gozo é o único que vem com "= N Dias" (o de aquisição não); funciona mesmo com as datas coladas.
  // Vários períodos diferentes no mesmo PDF (vários recibos) → "Vários".
  const gozos = [...texto.matchAll(/(\d{2}\/\d{2}\/\d{4})\s*A\s*(\d{2}\/\d{2}\/\d{4})\s*=\s*\d+\s*Dias/gi)].map((g) => `${g[1]} a ${g[2]}`);
  if (gozos.length) return new Set(gozos).size > 1 ? "Vários" : gozos[0];
  const gozo = /Gozo\s+d[ao]s?\s+F[ée]rias\s*[:\-]?\s*(\d{2}\/\d{2}\/\d{4})\s*A\s*(\d{2}\/\d{2}\/\d{4})/i.exec(texto);
  if (gozo) return `${gozo[1]} a ${gozo[2]}`;
  const m = /(?:Compet[êe]ncia|M[êe]s\s*\/?\s*Ano|Refer[êe]ncia|Referente\s+a)\s*[:\-]?\s*(?:\d{2}\/)?(0[1-9]|1[0-2])\/(20\d{2})\b/i.exec(texto);
  if (m) return `${m[1]}/${m[2]}`;
  // DARF/DAE da Receita (DCTF-Web, DAS, etc.): a competência é o "Período de Apuração", NÃO o
  // vencimento. Vem como "PA:09/2026" nas linhas de composição (inline, confiável mesmo com o pdf-parse
  // embaralhando o cabeçalho) e como "Período de Apuração setembro/2026" (mês por extenso + barra) no
  // topo. Sem reconhecer isso, extrairCompetenciaMes devolvia null e a competência caía pro mês do
  // VENCIMENTO (ex.: Data de Vencimento 20/10/2026 → 10/2026), um mês à frente do certo (achado ao
  // vivo: DARF DCTF-Web de 09/2026 entrando como 10/2026).
  const pa =
    /\bPA\s*[:\-]?\s*(0[1-9]|1[0-2])\/(20\d{2})\b/i.exec(texto) ||
    /Per[íi]odo\s+de\s+Apura[çc][ãa]o\s*[:\-]?\s*(?:\d{2}\/)?(0[1-9]|1[0-2])\/(20\d{2})\b/i.exec(texto);
  if (pa) return `${pa[1]}/${pa[2]}`;
  // "Período de Apuração setembro/2026" — mês por extenso logo após o rótulo (janela curta pra tolerar
  // os rótulos das caixas vizinhas que o pdf-parse às vezes intercala, sem alcançar outro mês do texto).
  const paExtenso = /Per[íi]odo\s+de\s+Apura[çc][ãa]o[\s\S]{0,80}?(janeiro|fevereiro|mar[çc]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\s*\/\s*(20\d{2})/i.exec(texto);
  if (paExtenso) { const i = MESES_NOME.indexOf(paExtenso[1].toLowerCase().replace("ç", "c")); if (i >= 0) return `${String(i + 1).padStart(2, "0")}/${paExtenso[2]}`; }
  // Cabeçalho do "EXTRATO MENSAL" (Folha Mensal e Complementar): o pdf-parse embaralha rótulo e valor
  // do cabeçalho — "09/2026" aparece ANTES do próprio rótulo "Competência:", logo antes de "Empresa:"
  // ("...EXTRATO MENSAL\nTodos\n09/2026\nEmpresa:\nCompetência:..."). O regex acima (rótulo seguido do
  // valor) nunca bate nesse formato — sem isso caía pra data de afastamento de outro funcionário no
  // resto do documento (achado ao vivo: extrato de 09/2026 saindo com competência 12/2027).
  const cabecalhoExtrato = /^[\s\S]{0,250}?\b(0[1-9]|1[0-2])\/(20\d{2})\b[\s\S]{0,120}?Empresa\s*:/i.exec(texto);
  if (cabecalhoExtrato) return `${cabecalhoExtrato[1]}/${cabecalhoExtrato[2]}`;
  // "Agosto de 2026" — mas não "08 de setembro de 2026" (data por extenso de um documento qualquer)
  const nomes = /(?<!\d\s{0,3}de\s{0,3})(janeiro|fevereiro|mar[çc]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\s+de\s+(20\d{2})/i.exec(texto);
  if (nomes) { const i = MESES_NOME.indexOf(nomes[1].toLowerCase().replace("ç", "c")); if (i >= 0) return `${String(i + 1).padStart(2, "0")}/${nomes[2]}`; }
  return null;
}
// Competência pela "Data do processamento" (ou "Data do documento") de boletos — ex.: Contribuição
// Sindical da CAIXA. Pega a DATA (DD/MM/AAAA) logo após o rótulo e devolve MM/AAAA. Em geral as duas
// datas são iguais, então qualquer uma das duas dá o mesmo mês/ano.
export function extrairCompetenciaDataProcessamento(texto: string): string | null {
  // 1) Data logo após o rótulo "Data do processamento"/"Data do documento" (layout rótulo → valor).
  let m =
    /Data\s+do\s+processamento[\s\S]{0,160}?\b\d{2}\/(0[1-9]|1[0-2])\/(20\d{2})\b/i.exec(texto) ||
    /Data\s+do\s+documento[\s\S]{0,160}?\b\d{2}\/(0[1-9]|1[0-2])\/(20\d{2})\b/i.exec(texto);
  if (m) return `${m[1]}/${m[2]}`;
  // 2) Fallback (boleto CAIXA): o pdf-parse pode embaralhar rótulo e valor. Pega a 1ª data DD/MM/AAAA
  // do documento — em boleto de Contribuição Sindical doc/processamento/vencimento são do mesmo mês.
  // (CNPJ "xx.xxx.xxx/xxxx-xx" não casa com \d{2}/MM/AAAA, então não dá falso positivo.)
  m = /\b\d{2}\/(0[1-9]|1[0-2])\/(20\d{2})\b/.exec(texto);
  return m ? `${m[1]}/${m[2]}` : null;
}
// Mês anterior ao de "MM/AAAA" — pedido pro boleto de Contribuição Sindical: ele é processado/emitido
// no mês seguinte ao que se refere (confirmado no próprio boleto, "REF AO MES DE SETEMBRO" processado
// em outubro), então a competência real é sempre (mês da Data do processamento) - 1.
function mesAnterior(mmAaaa: string | null): string | null {
  const m = mmAaaa && /^(0[1-9]|1[0-2])\/(20\d{2})$/.exec(mmAaaa);
  if (!m) return mmAaaa;
  let mes = Number(m[1]) - 1, ano = Number(m[2]);
  if (mes === 0) { mes = 12; ano -= 1; }
  return `${String(mes).padStart(2, "0")}/${ano}`;
}
// GFD - Guia do FGTS Digital: o rótulo "Competência" fica dentro da tabela "Composição do
// Documento", que o pdf-parse embaralha — o valor MM/AAAA real acaba colado ao fim da linha de
// totais (ex.: "...0,0009/20263"), sem nenhum regex genérico de extrairCompetenciaMes reconhecendo.
// Sem isso, a competência ficava null e caía no fallback do mês de PROCESSAMENTO (achado ao vivo:
// guia de competência 09/2026, com vencimento 20/10/2026, sendo arquivada como 10/2026 — mesmo
// padrão de bug já visto e corrigido antes só pra DARF/DCTF-Web). O campo "Tag" da GFD, no formato
// "<raiz do CNPJ> MM/AAAA MENSAL", é estável e não depende da tabela — usa ele como fonte confiável.
export function extrairCompetenciaTagGfd(texto: string): string | null {
  const m = /\bTag\b[\s\S]{0,20}?\d{5,9}\s+(0[1-9]|1[0-2])\/(20\d{2})\s+\S/i.exec(texto);
  return m ? `${m[1]}/${m[2]}` : null;
}
// Relatório "Detalhe da Guia Emitida" do FGTS Digital: a competência só aparece na tabela de trabalhadores, sozinha na linha.
export function extrairCompetenciaDetalheGuia(texto: string): string | null {
  if (!/Detalhe\s+da\s+Guia\s+Emitida/i.test(texto)) return null;
  const comps = new Set([...texto.matchAll(/^\s*((?:0[1-9]|1[0-2])\/20\d{2})\s*$/gm)].map((m) => m[1]));
  return comps.size === 1 ? [...comps][0] : comps.size > 1 ? "Vários" : null;
}
const ehReciboDctfWeb = (texto: string) => /Recibo\s+de\s+Entrega\s+da\s+Declara[çc][ãa]o\s+de\s+D[ée]bitos\s+e\s+Cr[ée]ditos/i.test(texto);
// 13º salário na DCTFWeb: o período de apuração é só o ano ("2026"), no recibo e no DARF ("PA:2026").
export function extrairCompetencia13(texto: string): string | null {
  const m = ehReciboDctfWeb(texto) ? /Per[íi]odo\s+de\s+apura[çc][ãa]o\s*[:\-]?\s*(20\d{2})\b(?!\s*\/)/i.exec(texto)
    : /Documento\s+de\s+Arrecada[çc][ãa]o/i.test(texto) && /13\s*[º°o]?\s*SAL[ÁA]RIO/i.test(texto) ? /\bPA\s*:\s*(20\d{2})\b(?!\s*\/)/i.exec(texto) : null;
  return m ? `13º/${m[1]}` : null;
}
const rotuloCompetencia = (p: { inicio: string; fim: string } | null): string | null => {
  const f = p?.fim || p?.inicio;
  return f && /^\d{4}-\d{2}/.test(f) ? `${f.slice(5, 7)}/${f.slice(0, 4)}` : null;
};

// Credencial do Drive já configurada em Configurações › Envio de documentos — reaproveitada por outras
// ferramentas do sistema (ex.: importação de certificados digitais) pra não pedir uma segunda conexão.
export function credencialDriveDoEscritorio(sqlite: any, decifrar: (s: string) => string, escritorioId: number): Cred | null {
  const c = sqlite.prepare(`SELECT sa_json_cifrado FROM central_envio_config WHERE escritorio_id = ?`).get(escritorioId) as any;
  if (!c?.sa_json_cifrado) return null;
  try {
    const j = JSON.parse(decifrar(c.sa_json_cifrado));
    return j.client_email && j.private_key ? { client_email: j.client_email, private_key: j.private_key } : null;
  } catch {
    return null;
  }
}
export function registerCentralEnvio(app: express.Express, d: Deps) {
  const db = d.sqlite;
  // "Envio para todos" (comunicado em massa) era requireAdmin — pedido 2026-11-26 pra liberar pra
  // quem já pode postar mensagem no CRM normal (mesma permissão de mandar WhatsApp/e-mail avulso pro
  // cliente, só que em lote), em vez de criar uma permissão nova só pra isso.
  const requireCrmPostar: express.RequestHandler = (req, res, next) => {
    if (!d.hasPermissao((req as any).user, "crm", "postar")) {
      return res.status(403).json({ error: "Você não tem permissão para fazer isso." });
    }
    next();
  };
  db.exec(`
    CREATE TABLE IF NOT EXISTS central_envio_config (
      escritorio_id INTEGER PRIMARY KEY, sa_json_cifrado TEXT, sa_email TEXT, ultimo_erro TEXT, ultima_varredura TEXT, dias_inicial INTEGER NOT NULL DEFAULT 30
    );
    CREATE TABLE IF NOT EXISTS central_envio_pastas (
      id INTEGER PRIMARY KEY AUTOINCREMENT, escritorio_id INTEGER NOT NULL, setor TEXT NOT NULL, user_id INTEGER, pasta_id TEXT NOT NULL, pasta_nome TEXT,
      criado_em TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (escritorio_id, setor, user_id, pasta_id)
    );
    CREATE TABLE IF NOT EXISTS central_envio_tipos (
      id INTEGER PRIMARY KEY AUTOINCREMENT, escritorio_id INTEGER NOT NULL, setor TEXT NOT NULL, nome TEXT NOT NULL, palavras_json TEXT NOT NULL DEFAULT '[]',
      exige_todas INTEGER NOT NULL DEFAULT 1, texto_whatsapp TEXT, ativo INTEGER NOT NULL DEFAULT 1, ordem INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS central_envio_docs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, escritorio_id INTEGER NOT NULL, setor TEXT NOT NULL, user_id INTEGER, pasta_id TEXT, drive_file_id TEXT NOT NULL,
      nome_arquivo TEXT NOT NULL, modificado_em TEXT, md5 TEXT NOT NULL, tamanho INTEGER, tipo_id INTEGER, tipo_nome TEXT, empresa_id INTEGER, cnpj TEXT,
      colaborador_nome TEXT, cpf TEXT, competencia TEXT, titulo TEXT NOT NULL, arquivo_path TEXT NOT NULL, versao INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pendente', criado_em TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (escritorio_id, drive_file_id, md5)
    );
    CREATE TABLE IF NOT EXISTS central_envio_zips (
      escritorio_id INTEGER NOT NULL, drive_file_id TEXT NOT NULL, md5 TEXT NOT NULL, nome TEXT, n_pdfs INTEGER NOT NULL DEFAULT 0, n_novos INTEGER NOT NULL DEFAULT 0,
      lido_em TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (escritorio_id, drive_file_id, md5)
    );
    CREATE INDEX IF NOT EXISTS idx_central_docs_status ON central_envio_docs(escritorio_id, setor, status);
    CREATE TABLE IF NOT EXISTS central_envio_enviados (
      id INTEGER PRIMARY KEY AUTOINCREMENT, doc_id INTEGER, escritorio_id INTEGER NOT NULL, empresa_id INTEGER, empresa_nome TEXT, setor TEXT, tipo_nome TEXT, titulo TEXT,
      colaborador_nome TEXT, competencia TEXT, canal TEXT NOT NULL, destino TEXT, enviado_por INTEGER, enviado_por_nome TEXT, enviado_em TEXT NOT NULL DEFAULT (datetime('now')),
      status TEXT NOT NULL, erro TEXT, arquivo_path TEXT
    );
    CREATE TABLE IF NOT EXISTS central_envio_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, escritorio_id INTEGER NOT NULL, drive_file_id TEXT NOT NULL, nome TEXT, pasta TEXT, motivo TEXT NOT NULL,
      criado_em TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (escritorio_id, drive_file_id, motivo)
    );
    CREATE TABLE IF NOT EXISTS central_envio_agendados (
      id INTEGER PRIMARY KEY AUTOINCREMENT, escritorio_id INTEGER NOT NULL, doc_id INTEGER NOT NULL, agendado_para TEXT NOT NULL,
      canais_json TEXT NOT NULL, telefones_json TEXT NOT NULL DEFAULT '[]', emails_json TEXT NOT NULL DEFAULT '[]',
      criado_por INTEGER, criado_por_nome TEXT, status TEXT NOT NULL DEFAULT 'agendado', erro TEXT,
      criado_em TEXT NOT NULL DEFAULT (datetime('now')), executado_em TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_central_agend ON central_envio_agendados(status, agendado_para);
    CREATE INDEX IF NOT EXISTS idx_central_env_empresa ON central_envio_enviados(escritorio_id, empresa_id, enviado_em);
    CREATE TABLE IF NOT EXISTS central_envio_comunicados (
      id INTEGER PRIMARY KEY AUTOINCREMENT, escritorio_id INTEGER NOT NULL,
      titulo TEXT NOT NULL, mensagem TEXT, arquivo_path TEXT, nome_arquivo TEXT NOT NULL,
      tamanho INTEGER, canais_json TEXT NOT NULL DEFAULT '[]', canal_whatsapp TEXT NOT NULL DEFAULT 'conversa',
      quando TEXT NOT NULL, n_empresas INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'ativo',
      criado_por INTEGER, criado_por_nome TEXT, criado_em TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const colsDocs = (db.prepare(`PRAGMA table_info(central_envio_docs)`).all() as any[]).map((c) => c.name);
  for (const [col, ddl] of [["texto_amostra", "TEXT"], ["grupo_id", "INTEGER"], ["e_grupo", "INTEGER NOT NULL DEFAULT 0"], ["grupo_chave", "TEXT"], ["n_arquivos", "INTEGER NOT NULL DEFAULT 1"], ["conteudo_zip", "TEXT"]] as const)
    if (!colsDocs.includes(col)) db.exec(`ALTER TABLE central_envio_docs ADD COLUMN ${col} ${ddl}`);
  if (!(db.prepare(`PRAGMA table_info(central_envio_tipos)`).all() as any[]).some((c) => c.name === "agrupar")) db.exec(`ALTER TABLE central_envio_tipos ADD COLUMN agrupar INTEGER NOT NULL DEFAULT 0`);
  // Liga o tipo a um modelo da grade "Envio de Documentos" (envio_templates) — ver
  // centralEnvioEmpurrarParaGrade, mais abaixo. Resolvido 1x (fica gravado aqui) e nunca mais precisa
  // procurar de novo pro mesmo tipo.
  if (!(db.prepare(`PRAGMA table_info(central_envio_tipos)`).all() as any[]).some((c) => c.name === "template_id")) db.exec(`ALTER TABLE central_envio_tipos ADD COLUMN template_id INTEGER`);
  for (const [tab, col, ddl] of [
    ["central_envio_enviados", "entrega_ref", "INTEGER"], ["central_envio_agendados", "extras_json", "TEXT NOT NULL DEFAULT '[]'"],
    ["central_envio_agendados", "canal_whatsapp", "TEXT NOT NULL DEFAULT 'conversa'"],
    // Interruptor Automático × Manual do envio ao cliente (aba "Programação de envio"). 1 = automático
    // (o agendador dispara na hora marcada); 0 = manual (nada dispara sozinho; o usuário clica "Enviar").
    ["central_envio_config", "envio_automatico", "INTEGER NOT NULL DEFAULT 1"],
  ] as const) if (!(db.prepare(`PRAGMA table_info(${tab})`).all() as any[]).some((c) => c.name === col)) db.exec(`ALTER TABLE ${tab} ADD COLUMN ${col} ${ddl}`);
  // Correção pontual de rótulo (pedida): um título do PDF ("PROVENTOS E DESCONTOSBASE PARA CÁLCULO") foi lido como nome de colaborador.
  // Só o texto do título/nome nas listas é ajustado; datas, destinatários e status dos envios não mudam. Idempotente.
  for (const tabela of ["central_envio_enviados", "central_envio_docs"]) {
    db.prepare(`UPDATE ${tabela} SET titulo = REPLACE(titulo, ' - PROVENTOS E DESCONTOSBASE PARA CÁLCULO', ''), colaborador_nome = NULL WHERE colaborador_nome LIKE 'PROVENTOS E DESCONTOS%' OR titulo LIKE '%PROVENTOS E DESCONTOSBASE PARA CÁLCULO%'`).run();
  }
  // Contribuição Sindical (boleto CAIXA): docs já lidos pegaram "RECLAMAÇÕES E SUGESTÕES" (cabeçalho da
  // CAIXA) como colaborador. Limpeza idempotente: tira o colaborador e refaz o título só com
  // "Contribuição Sindical - <empresa> - <competência (mês anterior à data de processamento)>". A
  // condição inclui TODO documento deste tipo (não só os com o problema antigo) porque o cálculo da
  // competência mudou pra "mês anterior" (pedido: o boleto emitido em outubro é "ref" setembro) — sem
  // isso, pendentes já lidos ANTES dessa mudança ficariam presos com o mês errado (o do processamento).
  try {
    const ruins = db
      .prepare(`SELECT cd.id, cd.tipo_nome, cd.texto_amostra, cd.competencia, e.nome AS empresa_nome
                FROM central_envio_docs cd LEFT JOIN empresas e ON e.id = cd.empresa_id
                WHERE cd.tipo_nome LIKE '%Contribui%Sindical%'`)
      .all() as any[];
    for (const r of ruins) {
      const comp = mesAnterior(extrairCompetenciaDataProcessamento(r.texto_amostra || "")) || r.competencia || null;
      const titulo = [r.tipo_nome, r.empresa_nome, comp].filter(Boolean).join(" - ");
      db.prepare(`UPDATE central_envio_docs SET colaborador_nome = NULL, cpf = NULL, competencia = ?, titulo = ? WHERE id = ?`).run(comp, titulo, r.id);
    }
    const ruinsEnv = db
      .prepare(`SELECT id, tipo_nome, empresa_nome, competencia FROM central_envio_enviados WHERE tipo_nome LIKE '%Contribui%Sindical%' AND (colaborador_nome IS NOT NULL OR titulo LIKE '%RECLAMA%')`)
      .all() as any[];
    for (const r of ruinsEnv) {
      const titulo = [r.tipo_nome, r.empresa_nome, r.competencia].filter(Boolean).join(" - ");
      db.prepare(`UPDATE central_envio_enviados SET colaborador_nome = NULL, titulo = ? WHERE id = ?`).run(titulo, r.id);
    }
    if (ruins.length || ruinsEnv.length) console.log(`Limpeza Contribuição Sindical: ${ruins.length} pendentes + ${ruinsEnv.length} enviados corrigidos.`);
  } catch (e: any) { console.error("[limpeza contribuição sindical]", e.message); }
  // Ponte com a grade "Envio de Documentos" (pedido): todo tipo de DP/RH ou CRM ganha um modelo
  // rascunho na grade (envio_templates), marcado "pendente de revisão" — invisível ao cliente até o
  // escritório abrir e confirmar. Roda em todo boot, mas só age em quem ainda não tem template_id
  // (idempotente) — é assim que os tipos que JÁ existiam hoje (ex.: Contribuição Sindical) ganham o
  // modelo retroativamente, de uma vez só, sem esperar o próximo documento chegar.
  try {
    const semPonte = db.prepare(`SELECT id, nome, escritorio_id FROM central_envio_tipos WHERE setor IN ('dprh','crm') AND ativo = 1 AND template_id IS NULL`).all() as any[];
    for (const t of semPonte) {
      const templateId = d.envioObterOuCriarTemplateDraft(t.escritorio_id, t.nome);
      db.prepare(`UPDATE central_envio_tipos SET template_id = ? WHERE id = ?`).run(templateId, t.id);
    }
    if (semPonte.length) console.log(`Ponte Envio de Documentos: ${semPonte.length} tipo(s) de DP/RH e CRM ganharam modelo rascunho.`);
  } catch (e: any) { console.error("[ponte envio de documentos]", e.message); }
  // Empurra um documento já classificado (tipo + empresa resolvidos) pra grade "Envio de Documentos" —
  // chamada depois de arquivar normalmente em central_envio_docs, só pra tipos de dprh/crm (os únicos
  // com essa ponte por enquanto). Falha aqui nunca derruba o arquivamento normal do central-envio
  // (quem chama trata o erro à parte).
  async function centralEnvioEmpurrarParaGrade(tipo: { id: number; nome: string; setor: string; template_id: number | null }, empresaId: number, escritorioId: number, competencia: string | null, nomeArquivo: string, buf: Buffer): Promise<void> {
    if (tipo.setor !== "dprh" && tipo.setor !== "crm") return;
    let templateId = tipo.template_id;
    // O template_id guardado pode estar ÓRFÃO — apontar pra um modelo que não existe mais (apagado em
    // Modelos, ou perdido numa migração). Antes só recriava quando era NULO; com id órfão, o INSERT da
    // atribuição quebrava com "FOREIGN KEY constraint failed" e o documento NUNCA chegava na grade
    // (achado ao vivo 2026-10-22: tipo "Programação de férias" com template_id 54 inexistente, para
    // dezenas de empresas). Recria o rascunho também quando o id não existe mais.
    const templateValido = templateId ? db.prepare(`SELECT 1 FROM envio_templates WHERE id = ?`).get(templateId) : null;
    if (!templateId || !templateValido) {
      templateId = d.envioObterOuCriarTemplateDraft(escritorioId, tipo.nome);
      db.prepare(`UPDATE central_envio_tipos SET template_id = ? WHERE id = ?`).run(templateId, tipo.id);
    }
    const atribuicaoId = d.envioAtribuicaoObterOuCriar(templateId, empresaId);
    const m = /^(0[1-9]|1[0-2])\/(20\d{2})$/.exec(competencia || "");
    const { ano, mes } = m ? { ano: Number(m[2]), mes: Number(m[1]) } : (() => {
      const agora = new Date(Date.now() - 3 * 3600_000); // Brasília — cai pro mês do processamento quando a "competência" não é um único mês (ex.: "Vários", período de férias)
      return { ano: agora.getUTCFullYear(), mes: agora.getUTCMonth() + 1 };
    })();
    d.envioAnexarPdf(atribuicaoId, empresaId, ano, mes, nomeArquivo, buf.toString("base64"), "Importado automaticamente da pasta de documentos.", null);
  }
  // ------------------------------------------------------------ configuração / credencial
  const credDe = (escId: number): Cred | null => {
    const c = db.prepare(`SELECT sa_json_cifrado FROM central_envio_config WHERE escritorio_id = ?`).get(escId) as any;
    if (!c?.sa_json_cifrado) return null;
    try { const j = JSON.parse(d.decifrar(c.sa_json_cifrado)); return j.client_email && j.private_key ? { client_email: j.client_email, private_key: j.private_key } : null; } catch { return null; }
  };
  const semAcesso = (res: express.Response) => res.status(403).json({ error: "Você não tem permissão para fazer isso." });
  const setorValido = (v: any): Setor | null => ((SETORES_CENTRAL as readonly string[]).includes(String(v)) ? (String(v) as Setor) : null);

  // ------------------------------------------------------------ varredura
  const emVarredura = new Set<number>();
  const zipRetroativo = new Set<number>();
  // Zips lidos quando o site ainda extraía os PDFs (14-15/12/2026): os PDFs extraídos que seguem pendentes vão para
  // Dispensados (dá para voltar) e o pacote é lido de novo, agora inteiro. Zip já guardado como documento não é tocado.
  for (const z of db.prepare(`SELECT z.escritorio_id, z.drive_file_id FROM central_envio_zips z WHERE z.n_pdfs > 0 AND NOT EXISTS (SELECT 1 FROM central_envio_docs x WHERE x.escritorio_id = z.escritorio_id AND x.drive_file_id = z.drive_file_id)`).all() as any[]) {
    db.prepare(`UPDATE central_envio_docs SET status = 'ignorado' WHERE escritorio_id = ? AND drive_file_id LIKE ? AND status = 'pendente'`).run(z.escritorio_id, `${z.drive_file_id}:%`);
    db.prepare(`DELETE FROM central_envio_zips WHERE escritorio_id = ? AND drive_file_id = ?`).run(z.escritorio_id, z.drive_file_id);
  }
  // O documento guardado é um .zip (vai ao cliente fechado, do jeito que veio) ou um PDF?
  const ehZipDoc = (doc: any) => /\.zip$/i.test(String(doc?.arquivo_path || ""));
  const mimeDoc = (doc: any) => (ehZipDoc(doc) ? "application/zip" : "application/pdf");
  // Nome do anexo: PDF sai com o título; o .zip mantém o nome original do arquivo.
  const nomeAnexo = (doc: any) => {
    if (!ehZipDoc(doc)) return `${nomeArquivoSeguro(doc.titulo)}.pdf`;
    const original = doc.nome_arquivo || (doc.doc_id ? (db.prepare(`SELECT nome_arquivo FROM central_envio_docs WHERE id = ?`).get(doc.doc_id) as any)?.nome_arquivo : null) || doc.titulo;
    return `${nomeArquivoSeguro(String(original).replace(/\.zip$/i, ""))}.zip`;
  };
  const ZIP_META = "O WhatsApp oficial (Meta) não aceita arquivo .zip. Envie pela conversa (atendimento) ou por e-mail.";
  const varreduraManual = new Set<number>(); // leitura pedida pela pessoa (só ela mostra "Lendo…" na tela)
  // Descobre a qual pasta configurada (raiz) um PDF pertence subindo pelos "pais" — só das pastas dos arquivos que mudaram,
  // em vez de listar todas as subpastas do Drive (que podem ser milhares). O caminho de cada pasta fica em cache.
  const paisCache = new Map<string, { pai: string | null; nome: string; em: number }>();
  const registrarLog = (escId: number, fileId: string, nome: string, pasta: string, motivo: string) =>
    db.prepare(`INSERT OR IGNORE INTO central_envio_log (escritorio_id, drive_file_id, nome, pasta, motivo) VALUES (?, ?, ?, ?, ?)`).run(escId, fileId, nome, pasta, motivo.slice(0, 300));
  async function raizDaPasta(escId: number, cred: Cred, pastaId: string, raizes: Map<string, { pastaId: string; setor: string; userId: number | null }>) {
    let atual: string | null = pastaId;
    for (let n = 0; atual && n < 15; n++) {
      const r = raizes.get(atual);
      if (r) return r;
      const chave = `${escId}:${atual}`;
      let c = paisCache.get(chave);
      if (!c || Date.now() - c.em > 30 * 60_000) {
        const f: any = await driveGet(escId, cred, `files/${encodeURIComponent(atual)}`, { fields: "id,name,parents" });
        c = { pai: (f.parents && f.parents[0]) || null, nome: f.name || "", em: Date.now() };
        paisCache.set(chave, c);
      }
      atual = c.pai;
    }
    return null;
  }

  // "fgts_11_cda.pdf": o _11_ é o MÊS (13 = 13º), mas identificarEmpresa lê "_N_" como código da empresa no Domínio e
  // punha a guia no nome de outra empresa. Números de 1 a 13 no nome não valem como código aqui.
  const semMesNoNome = (nome: string) => nome.replace(/_0?(?:[1-9]|1[0-3])(?=_)/g, "");
  async function analisarPdf(escId: number, setor: string, buf: Buffer, nomeArquivo: string) {
    let texto = "";
    try { texto = (await d.pdfParse(buf)).text || ""; } catch { /* PDF de imagem/protegido: cai em "sem tipo" */ }
    const tipos = db.prepare(`SELECT * FROM central_envio_tipos WHERE escritorio_id = ? AND ativo = 1 AND (setor = ? OR setor = 'crm') ORDER BY (setor = ?) DESC, ordem, id`).all(escId, setor, setor) as any[];
    const tn = norm(texto);
    // Linha a linha: juntando o texto inteiro, o fim de uma linha colava no começo da outra e criava palavra que
    // não existe no documento ("MEDIA HORAS 13o" + "ADIANTAMENTO 13 SALARIO" virava "13o. Adiantamento").
    const tnCompacto = texto.split(/\r?\n/).map(compacto).join("\n");
    // Entre os tipos que batem, vence o mais ESPECÍFICO (maior soma do tamanho das palavras-chave
    // que realmente aparecem no texto), não o primeiro cadastrado — senão um tipo genérico (ex.:
    // "Adiantamento de Salário"/"ADIANTAMENTO") sempre vencia um tipo mais específico criado depois
    // (ex.: "13° Adiantamento"/"13o. Adiantamento") só por ter uma `ordem` menor. Empate preserva a
    // ordem original (primeiro da lista ganha).
    const linhasNorm = texto.split(/\r?\n/).map((l) => norm(l).trim()).filter(Boolean);
    const linhasCompactas = texto.split(/\r?\n/).map(compacto).filter(Boolean);
    const comecaLinha = (p: string) => linhasNorm.some((l) => l.startsWith(p)) || (compacto(p).length >= 8 && linhasCompactas.some((l) => l.startsWith(compacto(p))));
    let tipo: any = null, melhorScore = -1;
    for (const t of tipos) {
      const ps: string[] = JSON.parse(t.palavras_json || "[]").map(norm).filter(Boolean);
      if (!ps.length) continue;
      // Também compara sem espaços nem pontuação: há modelos com o título de letras espaçadas
      // ("R E C I B O   D E   F E R I A S"), que nunca batiam com a palavra-chave "RECIBO DE FÉRIAS".
      const casadas = ps.filter((p) => tn.includes(p) || (compacto(p).length >= 8 && tnCompacto.includes(compacto(p))));
      const bateu = t.exige_todas ? casadas.length === ps.length : casadas.length > 0;
      if (!bateu) continue;
      // Palavra-chave que aparece escrita igual no texto vale mais do que a achada só na comparação sem espaços.
      // E a que ABRE uma linha (jeito de título) vale mais que a achada no meio de uma frase: a Ficha de
      // Registro de Empregado tem o campo "Término do contrato de experiência" e virava "Contrato de
      // experiencia" só porque essa palavra-chave é mais longa que "REGISTRO DE EMPREGADO". (Não dá pra usar
      // "topo do texto": o PDF não sai na ordem visual — nessa ficha o tal campo é a 1ª linha extraída.)
      const score = casadas.reduce((s, p) => s + p.length * (tn.includes(p) ? 1000 : 1) * (comecaLinha(p) ? 1000 : 1), 0);
      if (score > melhorScore) { tipo = t; melhorScore = score; }
    }
    let { empresa, cnpjDetectado } = d.identificarEmpresa(d.mapaDocumentos(escId), texto, semMesNoNome(nomeArquivo));
    // Documentos sem CNPJ (aviso/recibo de férias): acha a empresa pelo NOME dentro do texto (o mais longo que aparecer).
    if (!empresa) {
      const flat = norm(texto).replace(/\s+/g, " ");
      let melhor: any = null;
      for (const e of db.prepare(`SELECT id, nome FROM empresas WHERE escritorio_id = ? AND ativo = 1`).all(escId) as any[]) {
        const n = norm(e.nome).replace(/\s+/g, " ").trim();
        if (n.length >= 8 && flat.includes(n) && (!melhor || n.length > melhor.len)) melhor = { id: e.id, nome: e.nome, len: n.length };
      }
      // Mesmo nome escrito com outra pontuação/espaçamento ("M.I.S. CARNEIRO" no PDF, "M I S CARNEIRO" no
      // cadastro): compara só letras e números. Sem as siglas societárias, que muitos modelos omitem.
      if (!melhor) {
        const flatC = compacto(texto);
        const semSigla = (v: string) => norm(v).replace(/\b(LTDA|EIRELI|ME|EPP|S\/?A|SS|MEI)\b\.?/g, " ");
        for (const e of db.prepare(`SELECT id, nome FROM empresas WHERE escritorio_id = ? AND ativo = 1`).all(escId) as any[]) {
          const n = compacto(semSigla(e.nome));
          if (n.length >= 9 && flatC.includes(n) && (!melhor || n.length > melhor.len)) melhor = { id: e.id, nome: e.nome, len: n.length };
        }
      }
      if (melhor) empresa = { id: melhor.id, nome: melhor.nome };
    }
    const nomesEmpresas = (db.prepare(`SELECT nome FROM empresas WHERE escritorio_id = ?`).all(escId) as any[]).map((e) => norm(e.nome).replace(/\s+/g, " ").trim()).filter((n) => n.length >= 6);
    const extraidoColab = extrairColaboradorECpf(texto, (n) => nomesEmpresas.some((e) => e === n || (n.length >= 8 && e.includes(n)) || n.includes(e)));
    // Contribuição Sindical (boleto CAIXA): NÃO pega colaborador — o parser pegava "RECLAMAÇÕES E
    // SUGESTÕES" do cabeçalho da CAIXA; e a competência vem da Data do processamento. Título fica só
    // "Contribuição Sindical - <empresa> - <competência>".
    const ehContribSindical = norm(tipo?.nome || "").includes("CONTRIBUICAO SINDICAL");
    // FGTS Digital (GFD): é guia do EMPREGADOR (lista quantidade de trabalhadores e o total, sem
    // funcionário individual) — igual à Contribuição Sindical, não tem colaborador. Sem isso, o parser
    // pegava o NOME DA EMPRESA (vem no campo "Nome/Razão Social do Empregador" da GFD, muitas vezes
    // truncado/variante do cadastro — por isso o filtro de empresa não o reconhecia) e jogava na coluna
    // Colaborador. Título fica só "FGTS - <empresa> - <competência>".
    const ehFgts = norm(tipo?.nome || "").includes("FGTS");
    // Recibo da DCTFWeb: o nome que aparece é o do responsável pela empresa, não de um colaborador.
    const reciboDctf = ehReciboDctfWeb(texto);
    const semColaborador = ehContribSindical || ehFgts || reciboDctf;
    const colaborador = semColaborador ? null : extraidoColab.colaborador;
    const cpf = semColaborador ? null : extraidoColab.cpf;
    // extrairCompetenciaMes primeiro: quando o PDF tem um rótulo explícito "Competência: MM/AAAA" (caso do Extrato
    // Mensal/Folha Mensal), ele é a fonte mais confiável e deve valer sempre. extrairDataAfastamento foi feita pra
    // Rescisão (documento organizado por datas, sem rótulo de competência) — mas um Extrato Mensal "e Complementar"
    // pode incluir a rescisão de um funcionário demitido no meio do texto, com "Data de Admissão"/"Data de
    // Afastamento" dele; antes disso rodava primeiro e sequestrava a competência do documento inteiro (achado ao
    // vivo: extrato de 09/2026 saindo com competência 12/2027, puxada de uma data de afastamento de outro
    // funcionário nas páginas seguintes do mesmo PDF).
    // Contribuição Sindical: o boleto é processado/emitido no mês SEGUINTE ao que se refere (confirmado
    // no próprio boleto, "REF AO MES DE SETEMBRO" processado em outubro) — pedido: usar sempre (mês da
    // Data do processamento) - 1, não o mês do processamento em si.
    const competencia = ehContribSindical
      ? (mesAnterior(extrairCompetenciaDataProcessamento(texto)) || extrairCompetenciaMes(texto))
      : ehFgts
      ? (extrairCompetenciaTagGfd(texto) || extrairCompetenciaDetalheGuia(texto) || extrairCompetenciaMes(texto) || extrairDataAfastamento(texto) || rotuloCompetencia(d.extrairPeriodo(texto, nomeArquivo)))
      : (extrairCompetenciaMes(texto) || extrairCompetencia13(texto) || extrairDataAfastamento(texto) || rotuloCompetencia(d.extrairPeriodo(texto, nomeArquivo)));
    const titulo = [tipo?.nome || (reciboDctf ? "Recibo DCTF-Web" : String(nomeArquivo).replace(/\.pdf$/i, "")), colaborador, empresa?.nome, competencia].filter(Boolean).join(" - ");
    return { texto, agrupar: !!tipo?.agrupar, tipoId: tipo?.id ?? null, tipoNome: tipo?.nome ?? null, tipoSetor: tipo?.setor ?? null, tipoTemplateId: tipo?.template_id ?? null, empresaId: empresa?.id ?? null, cnpj: cnpjDetectado, colaborador, cpf, competencia, titulo };
  }
  async function mesclarPdfs(caminhos: string[]): Promise<Buffer> {
    const saida = await PDFDocument.create();
    for (const c of caminhos) {
      const origem = await PDFDocument.load(fs.readFileSync(c), { ignoreEncryption: true });
      for (const pg of await saida.copyPages(origem, origem.getPageIndices())) saida.addPage(pg);
    }
    return Buffer.from(await saida.save());
  }
  async function agruparNoPendente(escId: number, filhoId: number, a: any, raiz: { setor: string; userId: number | null; pastaId: string }) {
    const chave = `${a.tipoId}:${a.empresaId}:${a.competencia}`;
    const filho = db.prepare(`SELECT * FROM central_envio_docs WHERE id = ?`).get(filhoId) as any;
    let pai = db.prepare(`SELECT * FROM central_envio_docs WHERE escritorio_id = ? AND e_grupo = 1 AND grupo_chave = ? AND status = 'pendente'`).get(escId, chave) as any;
    const jaEnviado = !pai && (db.prepare(`SELECT 1 FROM central_envio_docs WHERE escritorio_id = ? AND e_grupo = 1 AND grupo_chave = ? AND status = 'enviado'`).get(escId, chave) as any);
    const empresa = db.prepare(`SELECT nome FROM empresas WHERE id = ?`).get(a.empresaId) as any;
    const titulo = `${a.tipoNome} - ${empresa?.nome || ""} - ${a.competencia}${jaEnviado ? " (complemento)" : ""}`;
    if (!pai) {
      const dir = path.join(d.uploadsDir, "central-envio", String(escId));
      const info = db.prepare(
        `INSERT INTO central_envio_docs (escritorio_id, setor, user_id, pasta_id, drive_file_id, nome_arquivo, md5, tipo_id, tipo_nome, empresa_id, cnpj, competencia, titulo, arquivo_path, e_grupo, grupo_chave, n_arquivos)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 1)`
      ).run(escId, raiz.setor, raiz.userId, raiz.pastaId, `grupo:${chave}:${Date.now()}`, `${a.tipoNome} ${a.competencia.replace("/", "-")}.pdf`, `g${Date.now()}`, a.tipoId, a.tipoNome, a.empresaId, a.cnpj, a.competencia, titulo, path.join(dir, `grupo-${Date.now()}.pdf`), chave);
      pai = db.prepare(`SELECT * FROM central_envio_docs WHERE id = ?`).get(Number(info.lastInsertRowid));
    }
    // Se o MESMO arquivo do Drive foi alterado, a versão antiga sai do grupo (não entra duas vezes no PDF).
    db.prepare(`UPDATE central_envio_docs SET status = 'substituido' WHERE grupo_id = ? AND drive_file_id = ? AND id != ?`).run(pai.id, filho.drive_file_id, filho.id);
    db.prepare(`UPDATE central_envio_docs SET grupo_id = ?, status = 'agrupado' WHERE id = ?`).run(pai.id, filho.id);
    const filhos = db.prepare(`SELECT arquivo_path, nome_arquivo FROM central_envio_docs WHERE grupo_id = ? AND status = 'agrupado' ORDER BY nome_arquivo COLLATE NOCASE, id`).all(pai.id) as any[];
    const pdf = await mesclarPdfs(filhos.map((f) => f.arquivo_path));
    fs.mkdirSync(path.dirname(pai.arquivo_path), { recursive: true });
    fs.writeFileSync(pai.arquivo_path, pdf);
    db.prepare(`UPDATE central_envio_docs SET n_arquivos = ?, tamanho = ?, titulo = ?, modificado_em = datetime('now') WHERE id = ?`).run(filhos.length, pdf.length, titulo, pai.id);
  }
  async function processarArquivo(escId: number, cred: Cred, arq: any, raiz: { pastaId: string; setor: string; userId: number | null }) {
    const md5 = arq.md5Checksum || `${arq.modifiedTime}-${arq.size}`;
    if (db.prepare(`SELECT 1 FROM central_envio_docs WHERE escritorio_id = ? AND drive_file_id = ? AND md5 = ?`).get(escId, arq.id, md5)) return false;
    if (Number(arq.size) > 40 * 1024 * 1024) { registrarLog(escId, arq.id, arq.name, "", "Arquivo maior que 40 MB — não é lido."); return false; }
    return gravarPdf(escId, arq, await driveBaixar(escId, cred, arq.id), md5, raiz);
  }
  async function gravarPdf(escId: number, arq: { id: string; name: string; modifiedTime: string }, buf: Buffer, md5: string, raiz: { pastaId: string; setor: string; userId: number | null }) {
    const a = await analisarPdf(escId, raiz.setor, buf, arq.name);
    const versao = ((db.prepare(`SELECT COUNT(*) n FROM central_envio_docs WHERE escritorio_id = ? AND drive_file_id = ?`).get(escId, arq.id) as any).n || 0) + 1;
    const dir = path.join(d.uploadsDir, "central-envio", String(escId));
    fs.mkdirSync(dir, { recursive: true });
    const destino = path.join(dir, `${Date.now()}-${md5.slice(0, 12)}.pdf`);
    fs.writeFileSync(destino, buf);
    const info = db.prepare(
      `INSERT INTO central_envio_docs (escritorio_id, setor, user_id, pasta_id, drive_file_id, nome_arquivo, modificado_em, md5, tamanho, tipo_id, tipo_nome, empresa_id, cnpj, colaborador_nome, cpf, competencia, titulo, arquivo_path, versao, texto_amostra)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(escId, raiz.setor, raiz.userId, raiz.pastaId, arq.id, arq.name, arq.modifiedTime, md5, buf.length, a.tipoId, a.tipoNome, a.empresaId, a.cnpj, a.colaborador, a.cpf, a.competencia, a.titulo, destino, versao, a.texto.slice(0, 8000));
    // Tipos com "juntar num PDF só" (ex.: Folha Mensal): todos os arquivos da mesma empresa + competência viram UM pendente.
    if (a.agrupar && a.empresaId && a.competencia && /^\d{2}\/\d{4}$/.test(a.competencia)) await agruparNoPendente(escId, Number(info.lastInsertRowid), a, raiz);
    // Ponte com a grade "Envio de Documentos" (dprh/crm) — ver centralEnvioEmpurrarParaGrade. Nunca
    // derruba o arquivamento normal do central-envio se falhar.
    if (a.tipoId && a.empresaId) {
      try {
        await centralEnvioEmpurrarParaGrade({ id: a.tipoId, nome: a.tipoNome, setor: a.tipoSetor, template_id: a.tipoTemplateId }, a.empresaId, escId, a.competencia, arq.name, buf);
      } catch (e: any) {
        console.error(`[ponte envio de documentos] falha ao empurrar o documento (empresa ${a.empresaId}, tipo "${a.tipoNome}"):`, e.message);
      }
    }
    return true;
  }

  // Abre o .zip só na memória, para saber de quem é e o que tem dentro (inclusive em subpastas e em zip dentro de zip).
  // Nada é extraído nem gravado. Empresa e competência só valem quando são as mesmas em todos os PDFs.
  async function identificarZip(escId: number, setor: string, conteudo: Buffer, nomeZip: string) {
    const linhas: string[] = [], vistos = new Set<string>();
    const empresas = new Map<number, { id: number; nome: string; cnpj: string | null; n: number }>(), comps = new Set<string>();
    let pdfs = 0, bytes = 0, semEmpresa = 0, outros = 0, parou = false;
    const abrir = async (buf: Buffer, nivel: number, prefixo: string): Promise<void> => {
      const zip = await JSZip.loadAsync(buf);
      for (const e of Object.values(zip.files).filter((x) => !x.dir && !/(^|\/)(__MACOSX\/|\.)/.test(x.name))) {
        if (parou) return;
        const caminho = prefixo + e.name, nome = e.name.split("/").pop() || e.name, ehZip = /\.zip$/i.test(nome);
        if (!ehZip && !/\.pdf$/i.test(nome)) { outros++; linhas.push(caminho); continue; }
        if (pdfs >= 500 || bytes + (Number((e as any)._data?.uncompressedSize) || 0) > 200 * 1024 * 1024) { parou = true; linhas.push("(pacote grande: o restante não foi conferido)"); return; }
        try {
          const b = await e.async("nodebuffer");
          bytes += b.length;
          if (ehZip) { if (nivel < 2) await abrir(b, nivel + 1, `${caminho} › `); else { outros++; linhas.push(caminho); } continue; }
          const h = crypto.createHash("md5").update(b).digest("hex");
          if (vistos.has(h)) { linhas.push(`${caminho} (repetido)`); continue; }
          vistos.add(h);
          pdfs++;
          const a = await analisarPdf(escId, setor, b, nome);
          const emp = a.empresaId ? (db.prepare(`SELECT nome FROM empresas WHERE id = ?`).get(a.empresaId) as any)?.nome : null;
          if (a.empresaId) empresas.set(a.empresaId, { id: a.empresaId, nome: emp || "", cnpj: a.cnpj, n: (empresas.get(a.empresaId)?.n || 0) + 1 }); else semEmpresa++;
          if (a.competencia) comps.add(a.competencia);
          linhas.push(`${caminho} — ${a.titulo}`);
        } catch { outros++; linhas.push(`${caminho} (não foi possível ler)`); }
      }
    };
    try { await abrir(conteudo, 0, ""); } catch { linhas.push("Pacote com senha ou corrompido: não deu para ver o conteúdo."); }
    const lista = [...empresas.values()];
    const completo = lista.length > 0 && !semEmpresa && !parou;
    // Várias empresas do mesmo cliente: se todas têm exatamente os mesmos contatos ativos, o pacote vai para as mesmas
    // pessoas de qualquer jeito. Fica no nome da que tem mais PDFs; no empate, a citada nos nomes de arquivo e, por fim,
    // a cadastrada primeiro. Contatos diferentes: não escolhe, quem decide é o usuário.
    const contatos = (id: number) => { const c = contatosDaEmpresa(id); return [...c.whatsapp.map((x) => x.telefone.replace(/\D/g, "")), ...c.email.map((x) => x.email.trim().toLowerCase())].sort().join("|"); };
    const mesmoContato = lista.length > 1 && !!contatos(lista[0].id) && lista.every((x) => contatos(x.id) === contatos(lista[0].id));
    const nomes = norm(`${nomeZip} ${linhas.map((l) => l.split(" — ")[0]).join(" ")}`);
    const citada = (x: { nome: string }) => { const p = norm(x.nome).split(/\s+/)[0] || ""; return p.length >= 4 && nomes.includes(p) ? 1 : 0; };
    const principal = completo && (lista.length === 1 || mesmoContato) ? [...lista].sort((x, y) => y.n - x.n || citada(y) - citada(x) || x.id - y.id)[0] : null;
    const competencia = comps.size === 1 ? [...comps][0] : null;
    return {
      pdfs, empresaId: principal?.id ?? null, unica: lista.length === 1, competencia, cnpj: principal?.cnpj ?? null,
      texto: linhas.join("\n"), resumo: JSON.stringify({ pdfs, outros, semEmpresa, mesmoContato, empresas: lista.map((x) => x.nome) }),
      titulo: tituloZip(TIPO_ZIP, principal?.nome, competencia),
    };
  }
  const TIPO_ZIP = "Vários";
  async function relerZip(doc: any): Promise<string> {
    const z = await identificarZip(doc.escritorio_id, doc.setor, fs.readFileSync(doc.arquivo_path), doc.nome_arquivo);
    // Pacote com várias empresas: a empresa escolhida à mão continua valendo.
    const empresaId = (z.unica ? z.empresaId : null) ?? doc.empresa_id ?? z.empresaId, competencia = z.competencia ?? doc.competencia;
    const nomeEmp = empresaId ? (db.prepare(`SELECT nome FROM empresas WHERE id = ?`).get(empresaId) as any)?.nome : null;
    const tipoNome = doc.tipo_nome || TIPO_ZIP, titulo = tituloZip(tipoNome, nomeEmp, competencia);
    db.prepare(`UPDATE central_envio_docs SET tipo_nome=?, empresa_id=?, cnpj=?, competencia=?, titulo=?, texto_amostra=?, conteudo_zip=? WHERE id=? AND status='pendente'`).run(tipoNome, empresaId, z.cnpj ?? doc.cnpj, competencia, titulo, z.texto.slice(0, 20000), z.resumo, doc.id);
    return titulo;
  }
  // Pacotes que entraram antes do tipo "Vários": completa o tipo e a empresa.
  setTimeout(async () => {
    for (const doc of db.prepare(`SELECT * FROM central_envio_docs WHERE status = 'pendente' AND tipo_nome IS NULL AND arquivo_path LIKE '%.zip'`).all() as any[])
      try { await relerZip(doc); } catch (e: any) { console.error(`[central-envio] reler ${doc.nome_arquivo}:`, e.message); }
  }, 5_000).unref();
  const tituloZip = (nomeZip: string, empresa: string | null | undefined, competencia: string | null) => [String(nomeZip).replace(/\.zip$/i, ""), empresa, competencia].filter(Boolean).join(" - ");
  // .zip na pasta entra como UM documento, do jeito que está, sem extrair (pedido do usuário, 2026-12-15).
  async function processarZip(escId: number, cred: Cred, arq: any, raiz: { pastaId: string; setor: string; userId: number | null }): Promise<number> {
    const md5 = arq.md5Checksum || `${arq.modifiedTime}-${arq.size}`;
    if (db.prepare(`SELECT 1 FROM central_envio_zips WHERE escritorio_id = ? AND drive_file_id = ? AND md5 = ?`).get(escId, arq.id, md5)) return 0;
    if (db.prepare(`SELECT 1 FROM central_envio_docs WHERE escritorio_id = ? AND drive_file_id = ? AND md5 = ?`).get(escId, arq.id, md5)) return 0;
    const marcar = (pdfs: number, novos: number) => db.prepare(`INSERT OR REPLACE INTO central_envio_zips (escritorio_id, drive_file_id, md5, nome, n_pdfs, n_novos) VALUES (?, ?, ?, ?, ?, ?)`).run(escId, arq.id, md5, arq.name, pdfs, novos);
    if (Number(arq.size) > 40 * 1024 * 1024) { registrarLog(escId, arq.id, arq.name, "", "Arquivo .zip maior que 40 MB — não é lido."); marcar(0, 0); return 0; }
    const conteudo = await driveBaixar(escId, cred, arq.id);
    const z = await identificarZip(escId, raiz.setor, conteudo, arq.name);
    const versao = ((db.prepare(`SELECT COUNT(*) n FROM central_envio_docs WHERE escritorio_id = ? AND drive_file_id = ?`).get(escId, arq.id) as any).n || 0) + 1;
    const dir = path.join(d.uploadsDir, "central-envio", String(escId));
    fs.mkdirSync(dir, { recursive: true });
    const destino = path.join(dir, `${Date.now()}-${crypto.createHash("md5").update(conteudo).digest("hex").slice(0, 12)}.zip`);
    fs.writeFileSync(destino, conteudo);
    db.prepare(
      `INSERT INTO central_envio_docs (escritorio_id, setor, user_id, pasta_id, drive_file_id, nome_arquivo, modificado_em, md5, tamanho, tipo_nome, empresa_id, cnpj, competencia, titulo, arquivo_path, versao, texto_amostra, conteudo_zip)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(escId, raiz.setor, raiz.userId, raiz.pastaId, arq.id, arq.name, arq.modifiedTime, md5, conteudo.length, TIPO_ZIP, z.empresaId, z.cnpj, z.competencia, z.titulo, destino, versao, z.texto.slice(0, 20000), z.resumo);
    marcar(z.pdfs, 1);
    return 1;
  }

  async function varrer(escId: number, opts: { dias?: number } = {}): Promise<{ novos: number }> {
    const cred = credDe(escId);
    if (!cred || emVarredura.has(escId)) return { novos: 0 };
    if (!db.prepare(`SELECT 1 FROM central_envio_pastas WHERE escritorio_id = ?`).get(escId)) return { novos: 0 };
    emVarredura.add(escId);
    if (opts.dias) varreduraManual.add(escId);
    try {
      const cfg = db.prepare(`SELECT ultima_varredura, dias_inicial FROM central_envio_config WHERE escritorio_id = ?`).get(escId) as any;
      let inicioMs = opts.dias ? Date.now() - opts.dias * 86400000 : cfg?.ultima_varredura ? new Date(cfg.ultima_varredura).getTime() - 10 * 60_000 : Date.now() - (cfg?.dias_inicial || 30) * 86400000;
      // Primeira leitura com suporte a .zip: volta 2 dias, para pegar os pacotes que estavam na pasta e eram ignorados.
      if (!zipRetroativo.has(escId)) {
        zipRetroativo.add(escId);
        if (!db.prepare(`SELECT 1 FROM central_envio_zips WHERE escritorio_id = ?`).get(escId)) inicioMs = Math.min(inicioMs, Date.now() - 2 * 86400000);
      }
      const desde = new Date(inicioMs).toISOString();
      const inicioVarredura = new Date().toISOString();
      const raizes = new Map<string, { pastaId: string; setor: string; userId: number | null }>();
      for (const r of db.prepare(`SELECT pasta_id, setor, user_id FROM central_envio_pastas WHERE escritorio_id = ?`).all(escId) as any[]) raizes.set(r.pasta_id, { pastaId: r.pasta_id, setor: r.setor, userId: r.user_id ?? null });
      let novos = 0, pagina: string | undefined;
      do {
        const j = await driveGet(escId, cred, "files", { q: `(mimeType='application/pdf' or mimeType='application/zip' or mimeType='application/x-zip-compressed') and trashed=false and (modifiedTime > '${desde}' or createdTime > '${desde}')`, orderBy: "modifiedTime", pageSize: "100", fields: "nextPageToken,files(id,name,mimeType,parents,modifiedTime,createdTime,md5Checksum,size)", ...(pagina ? { pageToken: pagina } : {}) });
        for (const a of j.files || []) {
          let raiz: any = null;
          for (const p of a.parents || []) { raiz = await raizDaPasta(escId, cred, p, raizes); if (raiz) break; }
          if (!raiz) {
            // Só registra arquivos recentes (o Drive da conta de serviço enxerga tudo que foi compartilhado com ela)
            if (Date.now() - new Date(a.createdTime || a.modifiedTime).getTime() < 3 * 86400000) {
              const paiNome = (a.parents || []).map((p: string) => paisCache.get(`${escId}:${p}`)?.nome).find(Boolean) || "";
              registrarLog(escId, a.id, a.name, paiNome, "Está numa pasta que NÃO é uma das pastas lidas. Escolha essa pasta (ou a pasta de cima) em Minha pasta / Configurações › Envio de documentos.");
            }
            continue;
          }
          try { if (/zip/.test(a.mimeType || "")) novos += await processarZip(escId, cred, a, raiz); else if (await processarArquivo(escId, cred, a, raiz)) novos++; } catch (e: any) { console.error(`[central-envio] ${a.name}:`, e.message); registrarLog(escId, a.id, a.name, "", `Erro ao ler o arquivo: ${e.message}`); }
        }
        pagina = j.nextPageToken;
      } while (pagina);
      db.prepare(`UPDATE central_envio_config SET ultima_varredura = ?, ultimo_erro = NULL WHERE escritorio_id = ?`).run(inicioVarredura, escId);
      return { novos };
    } catch (e: any) {
      db.prepare(`UPDATE central_envio_config SET ultimo_erro = ? WHERE escritorio_id = ?`).run(String(e.message).slice(0, 300), escId);
      return { novos: 0 };
    } finally { emVarredura.delete(escId); varreduraManual.delete(escId); }
  }
  setInterval(async () => {
    for (const r of db.prepare(`SELECT escritorio_id FROM central_envio_config WHERE sa_json_cifrado IS NOT NULL`).all() as any[]) await varrer(r.escritorio_id).catch(() => {});
  }, 10_000).unref();

  // Quem recebe a aba "Envio de documentos" em Configurações (Usuários › Abas de Configurações) pode montar os modelos (tipos) e as
  // pastas dos setores a que tem acesso. A chave do Google (conexão) continua só do Administrador.
  const gerir: express.RequestHandler = (req, res, next) => ((req as any).user && d.abaConfigPermitida((req as any).user) ? next() : void res.status(403).json({ error: "Você não tem acesso a esta aba de Configurações." }));
  const setorDoUsuario = (user: any, setor: string) => user.perfil === "Administrador" || d.hasPermissao(user, setor, "visualizar");
  // ------------------------------------------------------------ rotas: conexão, pastas, tipos
  app.get("/api/central-envio/config", d.blockCliente, gerir, (req, res) => {
    const c = db.prepare(`SELECT sa_email, ultimo_erro, ultima_varredura, dias_inicial, sa_json_cifrado IS NOT NULL as ok FROM central_envio_config WHERE escritorio_id = ?`).get((req as any).user.escritorioId) as any;
    res.json({ conectado: !!c?.ok, email: c?.sa_email || null, ultimoErro: c?.ultimo_erro || null, ultimaVarredura: c?.ultima_varredura || null, diasInicial: c?.dias_inicial || 30 });
  });
  // ------------------------------------------------------------ Programação de envio (Automático × Manual)
  // Envio ao cliente está em automático neste escritório? (aba "Programação de envio"). Default: sim.
  const envioAutomaticoLigado = (escId: number): boolean => {
    const r = db.prepare(`SELECT envio_automatico FROM central_envio_config WHERE escritorio_id = ?`).get(escId) as any;
    return r ? r.envio_automatico !== 0 : true; // sem config = comportamento antigo (automático)
  };
  app.get("/api/central-envio/programacao", d.blockCliente, gerir, (req, res) => {
    const esc = (req as any).user.escritorioId;
    const aguardando = (db.prepare(`SELECT COUNT(*) n FROM central_envio_agendados a JOIN central_envio_docs x ON x.id = a.doc_id WHERE a.escritorio_id = ? AND a.status = 'agendado' AND a.canal_whatsapp = 'meta' AND x.setor != 'crm' AND a.agendado_para <= datetime('now') AND julianday(a.agendado_para) <= julianday(a.criado_em) + 20.0/86400`).get(esc) as any).n;
    res.json({ automatico: envioAutomaticoLigado(esc), aguardando });
  });
  app.put("/api/central-envio/programacao", d.blockCliente, d.requireAdmin, (req, res) => {
    const esc = (req as any).user.escritorioId;
    const automatico = req.body?.automatico ? 1 : 0;
    db.prepare(`INSERT INTO central_envio_config (escritorio_id, envio_automatico) VALUES (?, ?)
                ON CONFLICT(escritorio_id) DO UPDATE SET envio_automatico = excluded.envio_automatico`).run(esc, automatico);
    const aguardando = (db.prepare(`SELECT COUNT(*) n FROM central_envio_agendados a JOIN central_envio_docs x ON x.id = a.doc_id WHERE a.escritorio_id = ? AND a.status = 'agendado' AND a.canal_whatsapp = 'meta' AND x.setor != 'crm' AND a.agendado_para <= datetime('now') AND julianday(a.agendado_para) <= julianday(a.criado_em) + 20.0/86400`).get(esc) as any).n;
    res.json({ ok: true, automatico: !!automatico, aguardando });
  });
  app.put("/api/central-envio/config", d.blockCliente, d.requireAdmin, async (req, res) => {
    const esc = (req as any).user.escritorioId;
    try {
      let j: any;
      try { j = JSON.parse(String(req.body?.json || "")); } catch { return res.status(400).json({ error: "O conteúdo colado não é um JSON válido. Cole o arquivo .json inteiro, do primeiro { ao último }." }); }
      if (j.type !== "service_account" || !j.client_email || !j.private_key) return res.status(400).json({ error: "Esse JSON não é a chave de uma conta de serviço do Google (faltam client_email/private_key)." });
      tokens.delete(esc);
      await tokenDrive(esc, { client_email: j.client_email, private_key: j.private_key });
      db.prepare(`INSERT INTO central_envio_config (escritorio_id, sa_json_cifrado, sa_email, ultimo_erro) VALUES (?, ?, ?, NULL)
                  ON CONFLICT(escritorio_id) DO UPDATE SET sa_json_cifrado = excluded.sa_json_cifrado, sa_email = excluded.sa_email, ultimo_erro = NULL`).run(esc, d.cifrar(JSON.stringify(j)), j.client_email);
      res.json({ ok: true, email: j.client_email });
    } catch (e: any) { res.status(400).json({ error: e.message }); }
  });
  app.delete("/api/central-envio/config", d.blockCliente, d.requireAdmin, (req, res) => {
    db.prepare(`UPDATE central_envio_config SET sa_json_cifrado = NULL, sa_email = NULL WHERE escritorio_id = ?`).run((req as any).user.escritorioId);
    res.json({ ok: true });
  });
  // Seletor de pastas: sem `pai` lista as pastas compartilhadas com a conta de serviço; com `pai`, as subpastas dele.
  app.get("/api/central-envio/drive/pastas", d.blockCliente, async (req, res) => {
    const user = (req as any).user;
    if (!SETORES_CENTRAL.some((s) => d.hasPermissao(user, s, "visualizar"))) return semAcesso(res);
    const cred = credDe(user.escritorioId);
    if (!cred) return res.status(400).json({ error: "A conexão com o Google Drive ainda não foi configurada (Configurações › Envio de documentos)." });
    try {
      const pai = String(req.query.pai || "");
      const q = pai ? `'${pai.replace(/[^\w-]/g, "")}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false` : `sharedWithMe = true and mimeType='application/vnd.google-apps.folder' and trashed=false`;
      const j = await driveGet(user.escritorioId, cred, "files", { q, orderBy: "name", pageSize: "200", fields: "files(id,name)" });
      res.json({ itens: j.files || [] });
    } catch (e: any) { res.status(502).json({ error: e.message }); }
  });
  app.get("/api/central-envio/pastas", d.blockCliente, (req, res) => {
    const user = (req as any).user;
    const rows = db.prepare(`SELECT p.*, u.nome as user_nome FROM central_envio_pastas p LEFT JOIN app_users u ON u.id = p.user_id WHERE p.escritorio_id = ? ORDER BY p.setor, u.nome`).all(user.escritorioId) as any[];
    res.json({ itens: rows.filter((r) => d.hasPermissao(user, r.setor, "visualizar")) });
  });
  // Só Administrador escolhe/troca pasta lida (criar e remover) — antes qualquer colaborador com
  // acesso ao setor podia escolher a própria pasta, e um clique errado (pasta igual sem relação com o
  // setor) passava a ser varrida e subida junto com o resto. Decisão com o usuário em 2026-10-28.
  app.post("/api/central-envio/pastas", d.blockCliente, d.requireAdmin, (req, res) => {
    const user = (req as any).user;
    const setor = setorValido(req.body?.setor);
    const pastaId = String(req.body?.pastaId || "").replace(/[^\w-]/g, "");
    if (!setor || !pastaId) return res.status(400).json({ error: "Escolha o setor e a pasta." });
    const paraMim = !!req.body?.minha;
    try {
      db.prepare(`INSERT INTO central_envio_pastas (escritorio_id, setor, user_id, pasta_id, pasta_nome) VALUES (?, ?, ?, ?, ?)`).run(user.escritorioId, setor, paraMim ? user.id : null, pastaId, String(req.body?.pastaNome || "").slice(0, 200));
    } catch { return res.status(409).json({ error: "Essa pasta já está cadastrada." }); }
    void varrer(user.escritorioId, { dias: Number(req.body?.dias) || 30 });
    res.json({ ok: true });
  });
  app.delete("/api/central-envio/pastas/:id", d.blockCliente, d.requireAdmin, (req, res) => {
    const user = (req as any).user;
    const p = db.prepare(`SELECT * FROM central_envio_pastas WHERE id = ? AND escritorio_id = ?`).get(Number(req.params.id), user.escritorioId) as any;
    if (!p) return res.status(404).json({ error: "Pasta não encontrada." });
    db.prepare(`DELETE FROM central_envio_pastas WHERE id = ?`).run(p.id);
    res.json({ ok: true });
  });

  const TIPOS_PADRAO: Record<string, [string, string[], boolean][]> = {
    dprh: [
      ["Rescisão", ["TERMO DE RESCISÃO"], true], ["Recibo de Férias", ["RECIBO DE FÉRIAS"], true], ["Aviso de Férias", ["AVISO DE FÉRIAS"], true],
      ["Adiantamento de Salário", ["ADIANTAMENTO"], true], ["Holerite", ["RECIBO DE PAGAMENTO DE SALÁRIO"], true],
    ],
  };
  app.get("/api/central-envio/tipos", d.blockCliente, (req, res) => {
    const user = (req as any).user;
    if (!SETORES_CENTRAL.some((s) => d.hasPermissao(user, s, "visualizar"))) return semAcesso(res);
    let rows = db.prepare(`SELECT * FROM central_envio_tipos WHERE escritorio_id = ? ORDER BY setor, ordem, id`).all(user.escritorioId) as any[];
    if (!rows.length && user.perfil === "Administrador") { // primeira vez: sugestões iniciais (editáveis) pro DP/RH
      let o = 0;
      for (const [setor, lista] of Object.entries(TIPOS_PADRAO)) for (const [nome, palavras, todas] of lista)
        db.prepare(`INSERT INTO central_envio_tipos (escritorio_id, setor, nome, palavras_json, exige_todas, ordem) VALUES (?, ?, ?, ?, ?, ?)`).run(user.escritorioId, setor, nome, JSON.stringify(palavras), todas ? 1 : 0, o++);
      rows = db.prepare(`SELECT * FROM central_envio_tipos WHERE escritorio_id = ? ORDER BY setor, ordem, id`).all(user.escritorioId) as any[];
    }
    // Escritórios que já tinham os tipos iniciais: acrescenta "Folha Mensal" (junta todos os PDFs da empresa/mês num só).
    if (user.perfil === "Administrador" && !rows.some((r) => r.setor === "dprh" && norm(r.nome) === "FOLHA MENSAL") && !(db.prepare(`SELECT 1 FROM central_envio_tipos WHERE escritorio_id = ? AND nome = 'Folha Mensal'`).get(user.escritorioId))) {
      db.prepare(`INSERT INTO central_envio_tipos (escritorio_id, setor, nome, palavras_json, exige_todas, agrupar, ordem) VALUES (?, 'dprh', 'Folha Mensal', ?, 1, 1, -1)`).run(user.escritorioId, JSON.stringify(["FOLHA MENSAL"]));
      rows = db.prepare(`SELECT * FROM central_envio_tipos WHERE escritorio_id = ? ORDER BY setor, ordem, id`).all(user.escritorioId) as any[];
    }
    res.json({ itens: rows.map((r) => ({ id: r.id, setor: r.setor, nome: r.nome, palavras: JSON.parse(r.palavras_json || "[]"), exigeTodas: !!r.exige_todas, agrupar: !!r.agrupar, textoWhatsapp: r.texto_whatsapp || "", ativo: !!r.ativo })) });
  });
  const salvarTipo = (req: express.Request, res: express.Response, id?: number) => {
    const user = (req as any).user;
    const b = req.body || {};
    const setor = setorValido(b.setor);
    const nome = String(b.nome || "").trim();
    const palavras = (Array.isArray(b.palavras) ? b.palavras : String(b.palavras || "").split("\n")).map((p: any) => String(p).trim()).filter(Boolean);
    if (!setor || !nome || !palavras.length) return res.status(400).json({ error: "Informe o setor, o nome do tipo e pelo menos uma palavra que identifica o documento." });
    if (!setorDoUsuario(user, setor)) return semAcesso(res);
    if (id) db.prepare(`UPDATE central_envio_tipos SET setor=?, nome=?, palavras_json=?, exige_todas=?, texto_whatsapp=?, ativo=?, agrupar=? WHERE id=? AND escritorio_id=?`).run(setor, nome, JSON.stringify(palavras), b.exigeTodas === false ? 0 : 1, String(b.textoWhatsapp || "").trim() || null, b.ativo === false ? 0 : 1, b.agrupar ? 1 : 0, id, user.escritorioId);
    else {
      // `ordem` é só pra exibição/desempate agora (a classificação virou "mais específico vence",
      // não "primeiro na ordem") — antes usava Date.now()%100000, um valor pseudo-aleatório que
      // bagunçava a lista. Próximo da fila, igual qualquer outra tela com ordenação manual do site.
      const proxima = (db.prepare(`SELECT COALESCE(MAX(ordem), -1) + 1 AS n FROM central_envio_tipos WHERE escritorio_id = ? AND setor = ?`).get(user.escritorioId, setor) as any).n;
      db.prepare(`INSERT INTO central_envio_tipos (escritorio_id, setor, nome, palavras_json, exige_todas, texto_whatsapp, agrupar, ordem) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(user.escritorioId, setor, nome, JSON.stringify(palavras), b.exigeTodas === false ? 0 : 1, String(b.textoWhatsapp || "").trim() || null, b.agrupar ? 1 : 0, proxima);
    }
    res.json({ ok: true });
  };
  app.post("/api/central-envio/tipos", d.blockCliente, gerir, (req, res) => salvarTipo(req, res));
  app.put("/api/central-envio/tipos/:id", d.blockCliente, gerir, (req, res) => salvarTipo(req, res, Number(req.params.id)));
  app.delete("/api/central-envio/tipos/:id", d.blockCliente, gerir, (req, res) => {
    db.prepare(`DELETE FROM central_envio_tipos WHERE id = ? AND escritorio_id = ?`).run(Number(req.params.id), (req as any).user.escritorioId);
    res.json({ ok: true });
  });
  // Testa uma amostra: vê que tipo/empresa/colaborador o site tiraria de um PDF enviado (sem gravar nada).
  // "Por que meu arquivo não apareceu?": arquivos que a leitura viu e não pôde usar (pasta não lida, erro, grande demais).
  const situacaoZip = (escId: number, fileId: string): string => {
    const z = db.prepare(`SELECT n_pdfs, n_novos FROM central_envio_zips WHERE escritorio_id = ? AND drive_file_id = ? ORDER BY lido_em DESC LIMIT 1`).get(escId, fileId) as any;
    return z ? (z.n_novos ? `ZIP lido: entrou inteiro, com ${z.n_pdfs} PDF(s) dentro` : "ZIP maior que 40 MB, não lido") : "ZIP visível, AINDA NÃO lido";
  };
  app.get("/api/central-envio/diagnostico", d.blockCliente, async (req, res) => {
    const user = (req as any).user;
    if (!SETORES_CENTRAL.some((s) => d.hasPermissao(user, s, "visualizar"))) return semAcesso(res);
    const cred = credDe(user.escritorioId);
    const c = db.prepare(`SELECT ultima_varredura, ultimo_erro FROM central_envio_config WHERE escritorio_id = ?`).get(user.escritorioId) as any;
    const pastas = db.prepare(`SELECT setor, pasta_nome FROM central_envio_pastas WHERE escritorio_id = ?`).all(user.escritorioId) as any[];
    const itens = db.prepare(`SELECT nome, pasta, motivo, criado_em FROM central_envio_log WHERE escritorio_id = ? ORDER BY id DESC LIMIT 40`).all(user.escritorioId) as any[];
    // O que a conta de serviço realmente enxerga DENTRO de cada pasta lida (os 12 arquivos mais recentes) e o que foi feito com cada um.
    const visao: any[] = [];
    if (cred) {
      for (const r of db.prepare(`SELECT pasta_id, pasta_nome, setor FROM central_envio_pastas WHERE escritorio_id = ?`).all(user.escritorioId) as any[]) {
        try {
          const j = await driveGet(user.escritorioId, cred, "files", { q: `'${r.pasta_id}' in parents and trashed=false`, orderBy: "createdTime desc", pageSize: "12", fields: "files(id,name,mimeType,createdTime,modifiedTime)" });
          for (const f of j.files || []) {
            const docs = db.prepare(`SELECT status, titulo FROM central_envio_docs WHERE escritorio_id = ? AND drive_file_id = ? ORDER BY id DESC`).all(user.escritorioId, f.id) as any[];
            visao.push({ pasta: r.pasta_nome, nome: f.name, tipo: f.mimeType, criadoEm: f.createdTime, situacao: /zip/.test(f.mimeType) ? situacaoZip(user.escritorioId, f.id) : !/pdf|folder/.test(f.mimeType) ? "Não é PDF nem ZIP — ignorado" : /folder/.test(f.mimeType) ? "Subpasta" : docs.length ? `Lido: ${docs.map((x) => x.status).join(", ")}` : "PDF visível, AINDA NÃO lido" });
          }
        } catch (e: any) { visao.push({ pasta: r.pasta_nome, nome: "—", tipo: "", criadoEm: null, situacao: `Erro ao listar a pasta: ${e.message}` }); }
      }
    }
    res.json({ conectado: !!cred, ultimaVarredura: c?.ultima_varredura || null, ultimoErro: c?.ultimo_erro || null, pastasLidas: pastas.map((p) => `${p.pasta_nome} (${p.setor})`), itens, visao });
  });
  app.post("/api/central-envio/varrer", d.blockCliente, async (req, res) => {
    const user = (req as any).user;
    if (!SETORES_CENTRAL.some((s) => d.hasPermissao(user, s, "visualizar"))) return semAcesso(res);
    // A leitura pode demorar (baixa e lê cada PDF): roda em segundo plano e a tela acompanha pela lista/status.
    if (emVarredura.has(user.escritorioId)) return res.json({ ok: true, lendo: true });
    void varrer(user.escritorioId, { dias: Math.min(365, Math.max(1, Number(req.body?.dias) || 30)) });
    res.json({ ok: true, iniciado: true });
  });

  // ------------------------------------------------------------ rotas: pendentes / enviados / envio
  const visiveis = (user: any, setor: any): string[] | null => {
    if (setor && setorValido(setor)) return d.hasPermissao(user, setor, "visualizar") ? (setor === "crm" ? [...SETORES_CENTRAL] : [setor]) : null;
    return null;
  };
  app.get("/api/central-envio/docs", d.blockCliente, (req, res) => {
    const user = (req as any).user;
    const setores = visiveis(user, req.query.setor);
    if (!setores) return semAcesso(res);
    const esc = user.escritorioId;
    const busca = `%${String(req.query.busca || "").toLowerCase().replace(/[%_]/g, "")}%`;
    const marcas = setores.map(() => "?").join(",");
    if (req.query.aba === "enviados") {
      const rows = db.prepare(
        `SELECT * FROM central_envio_enviados WHERE escritorio_id = ? AND setor IN (${marcas}) AND (LOWER(COALESCE(empresa_nome,'')) LIKE ? OR LOWER(COALESCE(titulo,'')) LIKE ?)
         ORDER BY id DESC LIMIT 300`
      ).all(esc, ...setores, busca, busca) as any[];
      const refs = [...new Set(rows.map((r) => r.entrega_ref || r.id))];
      const st = refs.length ? (db.prepare(`SELECT origem_id, status FROM whatsapp_mensagens WHERE origem_tabela = 'central_envio_enviados' AND origem_id IN (${refs.map(() => "?").join(",")})`).all(...refs) as any[]) : [];
      const mapa = new Map(st.map((s) => [s.origem_id, s.status]));
      return res.json({ itens: rows.map((r) => ({ ...r, entrega: r.canal === "whatsapp" ? mapa.get(r.entrega_ref || r.id) || null : null })) });
    }
    if (req.query.aba === "agendados") {
      const rows = db.prepare(
        `SELECT a.*, x.titulo, x.setor, x.tipo_nome, e.nome as empresa_nome FROM central_envio_agendados a JOIN central_envio_docs x ON x.id = a.doc_id LEFT JOIN empresas e ON e.id = x.empresa_id
         WHERE a.escritorio_id = ? AND x.setor IN (${marcas}) AND (a.status = 'agendado' OR (a.status = 'erro' AND a.executado_em > datetime('now', '-7 days')))
           AND (LOWER(x.titulo) LIKE ? OR LOWER(COALESCE(e.nome,'')) LIKE ?) ORDER BY a.agendado_para, a.id LIMIT 300`
      ).all(esc, ...setores, busca, busca) as any[];
      return res.json({ itens: rows.map((r) => ({ id: r.id, extras: (JSON.parse(r.extras_json || "[]") as number[]).length, titulo: r.titulo, tipoNome: r.tipo_nome, empresaNome: r.empresa_nome, setor: r.setor, quando: r.agendado_para, status: r.status, erro: r.erro, telefones: JSON.parse(r.telefones_json || "[]"), emails: JSON.parse(r.emails_json || "[]"), por: r.criado_por_nome })) });
    }
    const statusLista = req.query.aba === "dispensados" ? "ignorado" : "pendente";
    const rows = db.prepare(
      `SELECT x.*, e.nome as empresa_nome FROM central_envio_docs x LEFT JOIN empresas e ON e.id = x.empresa_id
       WHERE x.escritorio_id = ? AND x.setor IN (${marcas}) AND x.status = '${statusLista}' AND (LOWER(x.titulo) LIKE ? OR LOWER(COALESCE(e.nome,'')) LIKE ?)
       ORDER BY x.id DESC LIMIT 500`
    ).all(esc, ...setores, busca, busca) as any[];
    res.json({ itens: rows.map((r) => ({ id: r.id, setor: r.setor, titulo: r.titulo, tipoId: r.tipo_id, tipoNome: r.tipo_nome, empresaId: r.empresa_id, empresaNome: r.empresa_nome, colaborador: r.colaborador_nome, cpf: r.cpf, competencia: r.competencia, arquivo: r.nome_arquivo, grupo: !!r.e_grupo, nArquivos: r.n_arquivos, zip: ehZipDoc(r) ? JSON.parse(r.conteudo_zip || "{}") : null, versao: r.versao, modificadoEm: r.modificado_em, criadoEm: r.criado_em })) });
  });
  // Monitor (painel do CRM e página 2 da TV): por setor, pendentes / agendados / enviados (hoje, mês) e as listas por trás de cada número.
  app.get("/api/central-envio/painel", d.blockCliente, (req, res) => {
    const user = (req as any).user;
    const setores = SETORES_CENTRAL.filter((st) => st !== "crm" && (user.painelTv || d.hasPermissao(user, "crm", "visualizar") || d.hasPermissao(user, st, "visualizar")));
    if (!user.painelTv && !setores.length) return semAcesso(res);
    const esc = user.escritorioId;
    const hojeIni = new Date(new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }) + "T00:00:00-03:00").toISOString().replace("T", " ").slice(0, 19);
    const mesIni = new Date(new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }).slice(0, 7) + "-01T00:00:00-03:00").toISOString().replace("T", " ").slice(0, 19);
    const marcas = setores.map(() => "?").join(",");
    const pend = db.prepare(`SELECT x.id, x.setor, x.titulo, x.tipo_nome, x.criado_em as quando, e.nome as empresa FROM central_envio_docs x LEFT JOIN empresas e ON e.id = x.empresa_id WHERE x.escritorio_id = ? AND x.status = 'pendente' AND x.setor IN (${marcas}) ORDER BY x.id DESC LIMIT 300`).all(esc, ...setores) as any[];
    const agend = db.prepare(`SELECT a.id, x.setor, x.titulo, x.tipo_nome, a.agendado_para as quando, e.nome as empresa FROM central_envio_agendados a JOIN central_envio_docs x ON x.id = a.doc_id LEFT JOIN empresas e ON e.id = x.empresa_id WHERE a.escritorio_id = ? AND a.status = 'agendado' AND x.setor IN (${marcas}) ORDER BY a.agendado_para LIMIT 300`).all(esc, ...setores) as any[];
    // "Documentos enviados" = documentos distintos com pelo menos um envio ok (um documento pode ter vários destinatários/canais)
    const env = db.prepare(`SELECT MIN(id) as id, setor, titulo, tipo_nome, empresa_nome as empresa, MIN(enviado_em) as quando, GROUP_CONCAT(DISTINCT canal) as canais FROM central_envio_enviados WHERE escritorio_id = ? AND status = 'ok' AND enviado_em >= ? AND setor IN (${marcas}) GROUP BY COALESCE(doc_id, -id), date(enviado_em) ORDER BY MIN(id) DESC LIMIT 500`).all(esc, mesIni, ...setores) as any[];
    const porSetor = setores.map((st) => ({
      setor: st,
      pendentes: pend.filter((x) => x.setor === st).length, agendados: agend.filter((x) => x.setor === st).length,
      enviadosHoje: env.filter((x) => x.setor === st && x.quando >= hojeIni).length, enviadosMes: env.filter((x) => x.setor === st).length,
    }));
    res.json({ setores: porSetor, pendentes: pend, agendados: agend, enviados: env.map((x) => ({ ...x, hoje: x.quando >= hojeIni })) });
  });
  app.get("/api/central-envio/resumo", d.blockCliente, (req, res) => {
    const user = (req as any).user;
    const setores = visiveis(user, req.query.setor);
    if (!setores) return semAcesso(res);
    const n = (db.prepare(`SELECT COUNT(*) n FROM central_envio_docs WHERE escritorio_id = ? AND status = 'pendente' AND setor IN (${setores.map(() => "?").join(",")})`).get(user.escritorioId, ...setores) as any).n;
    const c = db.prepare(`SELECT ultima_varredura, ultimo_erro, sa_json_cifrado IS NOT NULL as ok FROM central_envio_config WHERE escritorio_id = ?`).get(user.escritorioId) as any;
    const pastas = (db.prepare(`SELECT id, setor, user_id, pasta_nome FROM central_envio_pastas WHERE escritorio_id = ? AND setor IN (${setores.map(() => "?").join(",")})`).all(user.escritorioId, ...setores) as any[]);
    const nAg = (db.prepare(`SELECT COUNT(*) n FROM central_envio_agendados a JOIN central_envio_docs x ON x.id = a.doc_id WHERE a.escritorio_id = ? AND a.status = 'agendado' AND x.setor IN (${setores.map(() => "?").join(",")})`).get(user.escritorioId, ...setores) as any).n;
    res.json({ lendo: varreduraManual.has(user.escritorioId), agendados: nAg, pendentes: n, conectado: !!c?.ok, ultimaVarredura: c?.ultima_varredura || null, ultimoErro: c?.ultimo_erro || null, minhasPastas: pastas.filter((p) => p.user_id === user.id), pastasDoSetor: pastas.length });
  });
  const docDoUsuario = (req: express.Request, res: express.Response): any | null => {
    const user = (req as any).user;
    const doc = db.prepare(`SELECT * FROM central_envio_docs WHERE id = ? AND escritorio_id = ?`).get(Number(req.params.id), user.escritorioId) as any;
    if (!doc || !(d.hasPermissao(user, doc.setor, "visualizar") || d.hasPermissao(user, "crm", "visualizar"))) { res.status(404).json({ error: "Documento não encontrado." }); return null; }
    return doc;
  };
  // Relatório (PDF) da aba Enviados com os mesmos filtros da tela — pra conferência interna.
  app.get("/api/central-envio/enviados/relatorio.pdf", d.blockCliente, async (req, res) => {
    const user = (req as any).user;
    const setores = visiveis(user, req.query.setor);
    if (!setores) return semAcesso(res);
    const esc = user.escritorioId;
    const busca = `%${String(req.query.busca || "").toLowerCase().replace(/[%_]/g, "")}%`;
    const marcas = setores.map(() => "?").join(",");
    const dataDe = typeof req.query.dataDe === "string" && req.query.dataDe ? req.query.dataDe : null;
    const dataAte = typeof req.query.dataAte === "string" && req.query.dataAte ? req.query.dataAte : null;
    const situacao = typeof req.query.situacao === "string" ? req.query.situacao : "";
    const rows = db.prepare(
      `SELECT * FROM central_envio_enviados WHERE escritorio_id = ? AND setor IN (${marcas}) AND (LOWER(COALESCE(empresa_nome,'')) LIKE ? OR LOWER(COALESCE(titulo,'')) LIKE ?)
       ORDER BY empresa_nome, enviado_em, id`
    ).all(esc, ...setores, busca, busca) as any[];
    const refs = [...new Set(rows.map((r) => r.entrega_ref || r.id))];
    const st = refs.length ? (db.prepare(`SELECT origem_id, status FROM whatsapp_mensagens WHERE origem_tabela = 'central_envio_enviados' AND origem_id IN (${refs.map(() => "?").join(",")})`).all(...refs) as any[]) : [];
    const mapa = new Map(st.map((s) => [s.origem_id, s.status]));
    const classificar = (r: any): string => {
      if (r.status !== "ok") return "erro";
      const entrega = r.canal === "whatsapp" ? mapa.get(r.entrega_ref || r.id) : null;
      if (entrega === "delivered") return "entregue";
      if (entrega === "read") return "lido";
      if (entrega === "failed") return "falhou_entrega";
      return "enviado";
    };
    const filtrados = rows.filter((r) => {
      const dia = String(r.enviado_em || "").slice(0, 10);
      if (dataDe && dia < dataDe) return false;
      if (dataAte && dia > dataAte) return false;
      if (situacao && classificar(r) !== situacao) return false;
      return true;
    });
    const rotuloSituacao: Record<string, string> = { enviado: "Enviado", entregue: "Enviado · entregue", lido: "Enviado · lido ✓✓", falhou_entrega: "Falhou na entrega", erro: "Erro" };
    const cor: Record<string, string> = { enviado: "#DFF7EC", entregue: "#DFF7EC", lido: "#DFF7EC", falhou_entrega: "#fde2e2", erro: "#fde2e2" };
    const fmtData = (iso: string | null) => {
      if (!iso) return "—";
      const dt = new Date(String(iso).includes("T") || String(iso).includes("Z") ? iso : String(iso).replace(" ", "T") + "Z");
      return isNaN(dt.getTime()) ? "—" : dt.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
    };
    const h = (s: any) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const grupos = new Map<string, any[]>();
    for (const r of filtrados) {
      const k = r.empresa_nome || "Sem empresa";
      if (!grupos.has(k)) grupos.set(k, []);
      grupos.get(k)!.push(r);
    }
    const contagem = (c: string) => filtrados.filter((r) => classificar(r) === c).length;
    const periodo = dataDe || dataAte ? `${dataDe ? dataDe.split("-").reverse().join("/") : "…"} até ${dataAte ? dataAte.split("-").reverse().join("/") : "…"}` : "todo o período";
    const blocos = [...grupos.entries()]
      .sort((a, b) => a[0].localeCompare(b[0], "pt-BR"))
      .map(([nome, lista]) => `
        <div class="forn-head"><span class="forn-nome">${h(nome)}</span><span class="forn-cnpj">${lista.length} envio(s)</span></div>
        <table class="rep">
          <colgroup><col style="width:15%"><col style="width:33%"><col style="width:15%"><col style="width:20%"><col style="width:17%"></colgroup>
          <thead><tr><th>Quando</th><th>Documento</th><th>Canal</th><th>Destino</th><th>Situação</th></tr></thead>
          <tbody>${lista
            .map((r) => {
              const c = classificar(r);
              return `<tr><td>${h(fmtData(r.enviado_em))}</td><td><b>${h(r.titulo || "")}</b>${r.tipo_nome ? `<div class="sub">${h(r.tipo_nome)}</div>` : ""}</td><td>${r.canal === "whatsapp" ? "WhatsApp" : "E-mail"}</td><td>${h(r.destino || "—")}</td><td><span class="sit" style="background:${cor[c]}">${h(rotuloSituacao[c])}</span>${r.erro && c === "erro" ? `<div class="sub" style="color:#9b1c1c;">${h(r.erro)}</div>` : ""}</td></tr>`;
            })
            .join("")}</tbody>
        </table>`)
      .join("");
    const html = `<style>
      body { font-family: 'Helvetica Neue', Arial, sans-serif; font-size: 9px; color:#2b2b2b; }
      .cab { border-bottom: 2.5px solid #159873; padding-bottom: 7px; margin-bottom: 10px; }
      h1 { font-size: 16px; margin: 0 0 3px; color:#0E6B52; }
      .cab p { margin: 1px 0; color:#555; font-size: 9.5px; }
      .resumo { display:inline-block; background:#DFF7EC; border-radius:6px; padding:5px 10px; margin-right:6px; font-weight:700; color:#0E6B52; font-size:9.5px; }
      .forn-head { background:#DFF7EC; border-left:4px solid #159873; border-radius:3px; padding:5px 8px; margin:12px 0 4px; display:flex; justify-content:space-between; }
      .forn-nome { font-size: 10.5px; font-weight:700; color:#0E6B52; }
      .forn-cnpj { font-size: 8.5px; color:#3b8268; }
      table.rep { border-collapse: collapse; width: 100%; table-layout: fixed; margin: 0 0 6px; }
      table.rep th, table.rep td { border: 1px solid #cdeee1; padding: 3px 5px; overflow-wrap: break-word; vertical-align: top; }
      table.rep th { background:#DFF7EC; color:#0E6B52; text-align:left; font-size: 7.8px; text-transform:uppercase; letter-spacing:.2px; }
      table.rep tbody tr:nth-child(even) td { background:#F5FCFA; }
      .sub { font-size: 8px; color:#666; margin-top:2px; }
      .sit { display:inline-block; border-radius:4px; padding:1px 5px; font-size:8px; font-weight:700; color:#2b2b2b; }
    </style>
    <div class="cab">
      <h1>Relatório de documentos enviados</h1>
      <p><b>Período:</b> ${h(periodo)} · <b>Gerado em:</b> ${h(fmtData(new Date().toISOString().replace("T", " ").slice(0, 19)))}</p>
      <p><span class="resumo">${filtrados.length} envio(s)</span><span class="resumo">${contagem("enviado") + contagem("entregue") + contagem("lido")} enviados</span><span class="resumo">${contagem("falhou_entrega") + contagem("erro")} com erro</span></p>
    </div>
    ${blocos || '<p style="color:#666;">Nenhum envio no filtro escolhido.</p>'}`;
    const pdf = await gerarPdfDeHtml(html, "Relatório de documentos enviados", { landscape: true });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="Documentos enviados.pdf"`);
    res.send(pdf);
  });
  app.get("/api/central-envio/docs/:id/pdf", d.blockCliente, (req, res) => {
    const doc = docDoUsuario(req, res); if (!doc) return;
    if (!fs.existsSync(doc.arquivo_path)) return res.status(404).json({ error: "Arquivo não encontrado no servidor." });
    res.setHeader("Content-Type", mimeDoc(doc));
    res.setHeader("Content-Disposition", `${ehZipDoc(doc) ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(nomeAnexo(doc))}`);
    res.sendFile(path.resolve(doc.arquivo_path));
  });
  app.get("/api/central-envio/enviados/:id/pdf", d.blockCliente, (req, res) => {
    const user = (req as any).user;
    const e = db.prepare(`SELECT * FROM central_envio_enviados WHERE id = ? AND escritorio_id = ?`).get(Number(req.params.id), user.escritorioId) as any;
    if (!e || !e.arquivo_path || !d.hasPermissao(user, e.setor, "visualizar")) return res.status(404).json({ error: "Arquivo não encontrado." });
    if (!fs.existsSync(e.arquivo_path)) return res.status(404).json({ error: "Arquivo não encontrado no servidor." });
    res.setHeader("Content-Type", mimeDoc(e));
    res.setHeader("Content-Disposition", `${ehZipDoc(e) ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(nomeAnexo(e))}`);
    res.sendFile(path.resolve(e.arquivo_path));
  });
  // Correção manual do que o site leu (tipo, empresa, colaborador, competência) — o título é refeito.
  app.put("/api/central-envio/docs/:id", d.blockCliente, (req, res) => {
    const doc = docDoUsuario(req, res); if (!doc) return;
    const user = (req as any).user;
    if (!d.hasPermissao(user, doc.setor, "postar")) return semAcesso(res);
    if (doc.e_grupo) return res.status(409).json({ error: "Este PDF junta vários arquivos da mesma empresa e não tem colaborador único — só dá para enviar ou dispensar." });
    const b = req.body || {};
    const tipo = b.tipoId ? (db.prepare(`SELECT id, nome FROM central_envio_tipos WHERE id = ? AND escritorio_id = ?`).get(Number(b.tipoId), user.escritorioId) as any) : null;
    const emp = b.empresaId ? (db.prepare(`SELECT id, nome FROM empresas WHERE id = ? AND escritorio_id = ?`).get(Number(b.empresaId), user.escritorioId) as any) : null;
    const colab = b.colaborador !== undefined ? String(b.colaborador || "").trim() || null : doc.colaborador_nome;
    const comp = b.competencia !== undefined ? String(b.competencia || "").trim() || null : doc.competencia;
    const tipoNome = b.tipoId !== undefined ? tipo?.nome || (ehZipDoc(doc) ? TIPO_ZIP : null) : doc.tipo_nome;
    const empId = b.empresaId !== undefined ? emp?.id ?? null : doc.empresa_id;
    const empNome = empId ? (emp?.nome || (db.prepare(`SELECT nome FROM empresas WHERE id = ?`).get(empId) as any)?.nome) : null;
    const titulo = [tipoNome || String(doc.nome_arquivo).replace(/\.(pdf|zip)$/i, ""), colab, empNome, comp].filter(Boolean).join(" - ");
    db.prepare(`UPDATE central_envio_docs SET tipo_id=?, tipo_nome=?, empresa_id=?, colaborador_nome=?, competencia=?, titulo=? WHERE id=?`).run(b.tipoId !== undefined ? tipo?.id ?? null : doc.tipo_id, tipoNome, empId, colab, comp, titulo, doc.id);
    res.json({ ok: true, titulo });
  });
  // O que o site leu do PDF (pra afinar tipos e regras) e releitura de um documento já lido com as regras atuais.
  app.get("/api/central-envio/docs/:id/texto", d.blockCliente, (req, res) => {
    const doc = docDoUsuario(req, res); if (!doc) return;
    res.json({ texto: doc.texto_amostra || "(sem texto guardado — releia o PDF)" });
  });
  app.post("/api/central-envio/docs/:id/reler", d.blockCliente, async (req, res) => {
    const doc = docDoUsuario(req, res); if (!doc) return;
    if (!d.hasPermissao((req as any).user, doc.setor, "postar")) return semAcesso(res);
    if (doc.status !== "pendente") return res.status(409).json({ error: "Só documentos pendentes podem ser relidos." });
    if (doc.e_grupo) return res.status(409).json({ error: "Este PDF junta vários arquivos da mesma empresa. Solte de novo os arquivos na pasta se precisar reler algum." });
    if (!fs.existsSync(doc.arquivo_path)) return res.status(404).json({ error: "O arquivo não está mais no servidor." });
    if (ehZipDoc(doc)) {
      return res.json({ ok: true, titulo: await relerZip(doc) });
    }
    const a = await analisarPdf(doc.escritorio_id, doc.setor, fs.readFileSync(doc.arquivo_path), doc.nome_arquivo);
    db.prepare(`UPDATE central_envio_docs SET tipo_id=?, tipo_nome=?, empresa_id=?, cnpj=?, colaborador_nome=?, cpf=?, competencia=?, titulo=?, texto_amostra=? WHERE id=?`)
      .run(a.tipoId, a.tipoNome, a.empresaId, a.cnpj, a.colaborador, a.cpf, a.competencia, a.titulo, a.texto.slice(0, 8000), doc.id);
    // Tipo que junta arquivos (Folha Mensal): ao reler, se agora dá pra saber empresa e competência, entra no PDF único.
    if (a.agrupar && a.empresaId && a.competencia && /^\d{2}\/\d{4}$/.test(a.competencia)) await agruparNoPendente(doc.escritorio_id, doc.id, a, { setor: doc.setor, userId: doc.user_id, pastaId: doc.pasta_id });
    if (a.tipoId && a.empresaId) {
      try {
        await centralEnvioEmpurrarParaGrade({ id: a.tipoId, nome: a.tipoNome, setor: a.tipoSetor, template_id: a.tipoTemplateId }, a.empresaId, doc.escritorio_id, a.competencia, doc.nome_arquivo, fs.readFileSync(doc.arquivo_path));
      } catch (e: any) {
        console.error(`[ponte envio de documentos] falha ao empurrar o documento relido (empresa ${a.empresaId}, tipo "${a.tipoNome}"):`, e.message);
      }
    }
    res.json({ ok: true, titulo: a.titulo });
  });
  app.post("/api/central-envio/docs/:id/ignorar", d.blockCliente, (req, res) => {
    const doc = docDoUsuario(req, res); if (!doc) return;
    if (!d.hasPermissao((req as any).user, doc.setor, "postar")) return semAcesso(res);
    db.prepare(`UPDATE central_envio_docs SET status = 'ignorado' WHERE id = ?`).run(doc.id);
    res.json({ ok: true });
  });
  // Dispensar vários de uma vez (mesma seleção do envio em lote). Confere escritório + permissão de
  // postar no setor de CADA doc e só mexe nos que estão pendentes — ignora em silêncio o que não pode.
  app.post("/api/central-envio/docs/ignorar-lote", d.blockCliente, (req, res) => {
    const user = (req as any).user;
    const ids = Array.isArray(req.body?.ids) ? (req.body.ids as any[]).map(Number).filter((n) => Number.isInteger(n)) : [];
    if (!ids.length) return res.status(400).json({ error: "Nenhum documento selecionado." });
    const pega = db.prepare(`SELECT setor FROM central_envio_docs WHERE id = ? AND escritorio_id = ? AND status = 'pendente'`);
    const upd = db.prepare(`UPDATE central_envio_docs SET status = 'ignorado' WHERE id = ? AND escritorio_id = ? AND status = 'pendente'`);
    let dispensados = 0;
    for (const id of ids) {
      const doc = pega.get(id, user.escritorioId) as any;
      if (!doc || !d.hasPermissao(user, doc.setor, "postar")) continue;
      if (upd.run(id, user.escritorioId).changes) dispensados++;
    }
    res.json({ ok: true, dispensados });
  });
  app.post("/api/central-envio/docs/:id/restaurar", d.blockCliente, (req, res) => {
    const doc = docDoUsuario(req, res); if (!doc) return;
    if (!d.hasPermissao((req as any).user, doc.setor, "postar")) return semAcesso(res);
    if (doc.status !== "ignorado") return res.status(409).json({ error: "Esse documento não está dispensado." });
    db.prepare(`UPDATE central_envio_docs SET status = 'pendente' WHERE id = ?`).run(doc.id);
    res.json({ ok: true });
  });
  app.get("/api/central-envio/docs/:id/contatos", d.blockCliente, (req, res) => {
    const doc = docDoUsuario(req, res); if (!doc) return;
    res.json(contatosDaEmpresa(doc.empresa_id));
  });
  // Envio (usado pelo "Enviar" dos pendentes e pelo "Reenviar" do histórico): manda o PDF guardado aos contatos marcados da empresa
  // e grava UMA LINHA NOVA em Enviados por destinatário — nada do que já foi enviado é alterado.
  async function executarEnvio(user: any, doc: any, body: any): Promise<{ status?: number; erro?: string; resultados?: { canal: string; destino: string; ok: boolean; erro?: string }[] }> {
    if (!doc.empresa_id) return { status: 400, erro: "Escolha a empresa deste documento antes de enviar." };
    if (!doc.arquivo_path || !fs.existsSync(doc.arquivo_path)) return { status: 404, erro: "O arquivo não está mais no servidor." };
    const canais: string[] = Array.isArray(body?.canais) ? body.canais : [];
    const telefones: string[] = (Array.isArray(body?.telefones) ? body.telefones : []).map(String);
    const emails: string[] = (Array.isArray(body?.emails) ? body.emails : []).map(String);
    if (!canais.length) return { status: 400, erro: "Escolha WhatsApp e/ou e-mail." };
    if (ehZipDoc(doc) && canais.includes("whatsapp") && telefones.length && body?.canalWhatsapp === "meta") return { status: 400, erro: ZIP_META };
    const empresa = db.prepare(`SELECT nome FROM empresas WHERE id = ?`).get(doc.empresa_id) as any;
    const permitidos = db.prepare(`SELECT email, telefone FROM empresa_contatos WHERE empresa_id = ?`).all(doc.empresa_id) as any[];
    const pdf = fs.readFileSync(doc.arquivo_path);
    const nomePdf = nomeAnexo(doc);
    const tipo = (doc.tipo_id ? db.prepare(`SELECT texto_whatsapp FROM central_envio_tipos WHERE id = ?`).get(doc.tipo_id) : doc.tipo_nome ? db.prepare(`SELECT texto_whatsapp FROM central_envio_tipos WHERE escritorio_id = ? AND nome = ? LIMIT 1`).get(doc.escritorio_id, doc.tipo_nome) : null) as any;
    const resultados: { canal: string; destino: string; ok: boolean; erro?: string }[] = [];
    const registrar = (canal: string, destino: string, ok: boolean, erro?: string) => {
      const info = db.prepare(
        `INSERT INTO central_envio_enviados (doc_id, escritorio_id, empresa_id, empresa_nome, setor, tipo_nome, titulo, colaborador_nome, competencia, canal, destino, enviado_por, enviado_por_nome, status, erro, arquivo_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(doc.id ?? doc.doc_id ?? null, doc.escritorio_id, doc.empresa_id, empresa?.nome || null, doc.setor, doc.tipo_nome, doc.titulo, doc.colaborador_nome, doc.competencia, canal, destino, user.id, user.nome, ok ? "ok" : "erro", erro || null, doc.arquivo_path);
      resultados.push({ canal, destino, ok, erro });
      return Number(info.lastInsertRowid);
    };
    if (canais.includes("whatsapp")) {
      for (const tel of telefones.filter((t) => permitidos.some((p) => p.telefone === t))) {
        try {
          const enviadoId = registrar("whatsapp", tel, true);
          try {
            await d.enviarWhatsapp(doc.escritorio_id, tel, [{ nome: "empresa_nome", valor: empresa?.nome || "" }, { nome: "descricao", valor: tipo?.texto_whatsapp || doc.titulo }], { nome: nomePdf, tipo: mimeDoc(doc), buffer: pdf }, { tabela: "central_envio_enviados", id: enviadoId }, body?.canalWhatsapp);
          } catch (e: any) {
            db.prepare(`UPDATE central_envio_enviados SET status = 'erro', erro = ? WHERE id = ?`).run(String(e.message).slice(0, 300), enviadoId);
            resultados[resultados.length - 1] = { canal: "whatsapp", destino: tel, ok: false, erro: e.message };
          }
        } catch (e: any) { resultados.push({ canal: "whatsapp", destino: tel, ok: false, erro: e.message }); }
      }
    }
    if (canais.includes("email")) {
      const lista = emails.filter((e) => permitidos.some((p) => p.email === e));
      if (lista.length) {
        try {
          await d.enviarEmail(doc.escritorio_id, { to: lista, subject: doc.titulo, text: `Olá!\n\nSegue em anexo: ${doc.titulo}.\n\nQualquer dúvida, é só responder este e-mail.\n\nSimples Contábeis`, attachments: [{ filename: nomePdf, content: pdf }] });
          for (const e of lista) registrar("email", e, true);
        } catch (e: any) { for (const x of lista) registrar("email", x, false, String(e.message).slice(0, 300)); }
      }
    }
    if (!resultados.length) return { status: 400, erro: "Nenhum destinatário válido selecionado (só valem contatos cadastrados na empresa)." };
    return { resultados };
  }
  // Uma mensagem por empresa: e-mail único com TODOS os PDFs anexados; WhatsApp com um PDF único (os arquivos juntos, na ordem).
  // Cada documento continua com a sua linha em Enviados (histórico por documento).
  async function executarEnvioConsolidado(user: any, docs: any[], body: any): Promise<{ status?: number; erro?: string; resultados?: { canal: string; destino: string; ok: boolean; erro?: string }[] }> {
    if (docs.length === 1) return executarEnvio(user, docs[0], body);
    const base = docs[0];
    if (docs.some((x) => x.empresa_id !== base.empresa_id)) return { status: 400, erro: "Os documentos precisam ser da mesma empresa." };
    if (docs.some((x) => !fs.existsSync(x.arquivo_path))) return { status: 404, erro: "Algum arquivo não está mais no servidor." };
    const canais: string[] = Array.isArray(body?.canais) ? body.canais : [];
    const empresa = db.prepare(`SELECT nome FROM empresas WHERE id = ?`).get(base.empresa_id) as any;
    const permitidos = db.prepare(`SELECT email, telefone FROM empresa_contatos WHERE empresa_id = ?`).all(base.empresa_id) as any[];
    const telefones: string[] = (Array.isArray(body?.telefones) ? body.telefones : []).map(String).filter((t: string) => permitidos.some((p) => p.telefone === t));
    const emails: string[] = (Array.isArray(body?.emails) ? body.emails : []).map(String).filter((e: string) => permitidos.some((p) => p.email === e));
    const resultados: { canal: string; destino: string; ok: boolean; erro?: string }[] = [];
    const registrarTodos = (canal: string, destino: string, ok: boolean, erro?: string, viaWhats = false) => {
      let primeiro: number | null = null;
      for (const doc of docs) {
        const info: any = db.prepare(
          `INSERT INTO central_envio_enviados (doc_id, escritorio_id, empresa_id, empresa_nome, setor, tipo_nome, titulo, colaborador_nome, competencia, canal, destino, enviado_por, enviado_por_nome, status, erro, arquivo_path, entrega_ref)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(doc.id, doc.escritorio_id, doc.empresa_id, empresa?.nome || null, doc.setor, doc.tipo_nome, doc.titulo, doc.colaborador_nome, doc.competencia, canal, destino, user.id, user.nome, ok ? "ok" : "erro", erro || null, doc.arquivo_path, viaWhats ? primeiro : null);
        if (primeiro === null) primeiro = Number(info.lastInsertRowid);
      }
      resultados.push({ canal, destino, ok, erro });
      return primeiro!;
    };
    const titulos = docs.map((x) => x.titulo);
    if (canais.includes("whatsapp") && telefones.length) {
      const juntar = await mesclarPdfs(docs.map((x) => x.arquivo_path));
      const nomePdf = `${nomeArquivoSeguro(`${empresa?.nome || "Documentos"} - ${docs.length} documentos`)}.pdf`;
      for (const tel of telefones) {
        try {
          const refId = registrarTodos("whatsapp", tel, true, undefined, true);
          try {
            await d.enviarWhatsapp(base.escritorio_id, tel, [{ nome: "empresa_nome", valor: empresa?.nome || "" }, { nome: "descricao", valor: `${docs.length} documentos em um só arquivo` }], { nome: nomePdf, tipo: "application/pdf", buffer: juntar }, { tabela: "central_envio_enviados", id: refId }, body?.canalWhatsapp);
          } catch (e: any) {
            db.prepare(`UPDATE central_envio_enviados SET status = 'erro', erro = ? WHERE id = ? OR entrega_ref = ?`).run(String(e.message).slice(0, 300), refId, refId);
            resultados[resultados.length - 1] = { canal: "whatsapp", destino: tel, ok: false, erro: e.message };
          }
        } catch (e: any) { resultados.push({ canal: "whatsapp", destino: tel, ok: false, erro: e.message }); }
      }
    }
    if (canais.includes("email") && emails.length) {
      try {
        await d.enviarEmail(base.escritorio_id, {
          to: emails, subject: `${empresa?.nome || "Documentos"} — ${docs.length} documentos`,
          text: `Olá!\n\nSegue(m) em anexo ${docs.length} documento(s):\n\n${titulos.map((t) => `• ${t}`).join("\n")}\n\nQualquer dúvida, é só responder este e-mail.\n\nSimples Contábeis`,
          attachments: docs.map((x) => ({ filename: `${nomeArquivoSeguro(x.titulo)}.pdf`, content: fs.readFileSync(x.arquivo_path) })),
        });
        for (const e of emails) registrarTodos("email", e, true);
      } catch (e: any) { for (const x of emails) registrarTodos("email", x, false, String(e.message).slice(0, 300)); }
    }
    if (!resultados.length) return { status: 400, erro: "Nenhum destinatário válido (só valem contatos cadastrados na empresa)." };
    return { resultados };
  }
  // Se a empresa tiver dois contatos cadastrados com o mesmo telefone/e-mail (cadastro duplicado por engano),
  // sem isso o mesmo documento sairia repetido pra mesma pessoa — 1 envio por telefone/e-mail, nunca mais.
  const semRepetido = <T,>(lista: T[], chave: (x: T) => string) => { const vistos = new Set<string>(); return lista.filter((x) => { const k = chave(x); if (vistos.has(k)) return false; vistos.add(k); return true; }); };
  const contatosDaEmpresa = (empresaId: number | null) => {
    if (!empresaId) return { whatsapp: [], email: [] };
    const c = db.prepare(`SELECT nome, email, telefone, receber_emails, receber_whatsapp FROM empresa_contatos WHERE empresa_id = ?`).all(empresaId) as any[];
    return {
      whatsapp: semRepetido(c.filter((x) => x.telefone && x.receber_whatsapp).map((x) => ({ nome: x.nome, telefone: x.telefone })), (x) => x.telefone.replace(/\D/g, "")),
      email: semRepetido(c.filter((x) => x.email && x.receber_emails).map((x) => ({ nome: x.nome, email: x.email })), (x) => x.email.trim().toLowerCase()),
    };
  };
  // ------------------------------------------------------------ envio AGENDADO (ex.: preparar à noite, disparar às 08:00)
  async function rodarAgendado(a: any) {
    // "enviando" evita disparo duplo se duas voltas do relógio se cruzarem
    if (!Number(db.prepare(`UPDATE central_envio_agendados SET status = 'enviando' WHERE id = ? AND status = 'agendado'`).run(a.id).changes)) return;
    const ids: number[] = [a.doc_id, ...(JSON.parse(a.extras_json || "[]") as number[])];
    const docs = ids.map((id) => db.prepare(`SELECT * FROM central_envio_docs WHERE id = ?`).get(id) as any).filter((x) => x && x.status === "agendado");
    const voltar = () => { for (const x of docs) db.prepare(`UPDATE central_envio_docs SET status = 'pendente' WHERE id = ?`).run(x.id); };
    if (!docs.length) { db.prepare(`UPDATE central_envio_agendados SET status = 'cancelado', executado_em = datetime('now') WHERE id = ?`).run(a.id); return; }
    try {
      const r = await executarEnvioConsolidado({ id: a.criado_por, nome: a.criado_por_nome }, docs, { canais: JSON.parse(a.canais_json), telefones: JSON.parse(a.telefones_json), emails: JSON.parse(a.emails_json), canalWhatsapp: a.canal_whatsapp });
      if (r.erro || !r.resultados!.some((x) => x.ok)) {
        db.prepare(`UPDATE central_envio_agendados SET status = 'erro', erro = ?, executado_em = datetime('now') WHERE id = ?`).run((r.erro || r.resultados!.map((x) => x.erro).filter(Boolean)[0] || "Falha no envio").slice(0, 300), a.id);
        voltar(); // volta pra Pendentes pra você ver e decidir
      } else {
        db.prepare(`UPDATE central_envio_agendados SET status = 'enviado', executado_em = datetime('now') WHERE id = ?`).run(a.id);
        for (const x of docs) db.prepare(`UPDATE central_envio_docs SET status = 'enviado' WHERE id = ?`).run(x.id);
      }
    } catch (e: any) {
      db.prepare(`UPDATE central_envio_agendados SET status = 'erro', erro = ?, executado_em = datetime('now') WHERE id = ?`).run(String(e.message).slice(0, 300), a.id);
      voltar();
    }
  }
  setInterval(async () => {
    const vencidos = db.prepare(
      // "programado" = o usuário escolheu uma data/hora futura (agendado_para bem depois da criação).
      // "imediato" = disparo na hora (lote "Agora"/rotina): agendado_para ≈ criação.
      `SELECT a.*, (SELECT setor FROM central_envio_docs WHERE id = a.doc_id) as doc_setor,
              CASE WHEN julianday(a.agendado_para) > julianday(a.criado_em) + 20.0/86400 THEN 1 ELSE 0 END as programado
       FROM central_envio_agendados a WHERE a.status = 'agendado' AND a.agendado_para <= ? ORDER BY a.agendado_para, a.id LIMIT 40`
    ).all(new Date().toISOString()) as any[];
    const autoCache = new Map<number, boolean>();
    for (const a of vencidos) {
      // Modo MANUAL: a trava segura SÓ o envio automático/imediato que sai pelo NÚMERO OFICIAL DA META
      // (canal_whatsapp = 'meta'), da rotina do Envio de Documentos. NÃO afeta:
      //   • envios pelo número do atendimento/deskcomm (canal 'conversa') — disparam sempre;
      //   • e-mail — dispara sempre;
      //   • o envio em lote do CRM (setor 'crm') — dispara sempre;
      //   • o que o usuário AGENDOU para uma data futura (programado) — dispara na hora marcada.
      // O robô de baixar/anexar também continua normal.
      if (a.canal_whatsapp === "meta" && a.doc_setor !== "crm" && !a.programado) {
        if (!autoCache.has(a.escritorio_id)) autoCache.set(a.escritorio_id, envioAutomaticoLigado(a.escritorio_id));
        if (!autoCache.get(a.escritorio_id)) continue;
      }
      await rodarAgendado(a).catch((e) => console.error("[central-envio] agendado:", e.message));
      await new Promise((r) => setTimeout(r, 300)); // pausa curta: envio em massa sem estourar o limite do WhatsApp
    }
  }, 15_000).unref();
  // ------------------------------------------------------------ EM LOTE: vários documentos (de várias empresas) de uma vez
  // Cada documento vai para os contatos ativos DA PRÓPRIA empresa. "Agora" também passa pelo agendador (dispara em segundos, em segundo plano).
  const idsDoLote = (v: any): number[] => (Array.isArray(v) ? v : String(v || "").split(",")).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 300);
  app.get("/api/central-envio/lote/previa", d.blockCliente, (req, res) => {
    const user = (req as any).user;
    const ids = idsDoLote(req.query.ids);
    if (!ids.length) return res.json({ itens: [] });
    const rows = db.prepare(`SELECT x.*, e.nome as empresa_nome FROM central_envio_docs x LEFT JOIN empresas e ON e.id = x.empresa_id WHERE x.escritorio_id = ? AND x.id IN (${ids.map(() => "?").join(",")})`).all(user.escritorioId, ...ids) as any[];
    res.json({ itens: rows.map((r) => {
      const c = contatosDaEmpresa(r.empresa_id);
      const problema = r.status !== "pendente" ? "Já foi enviado, agendado ou dispensado" : !d.hasPermissao(user, r.setor, "postar") ? "Sem permissão neste setor" : !r.empresa_id ? "Sem empresa — corrija antes" : !fs.existsSync(r.arquivo_path) ? "Arquivo não está no servidor" : !c.whatsapp.length && !c.email.length ? "Empresa sem contato de WhatsApp/e-mail ativo" : null;
      return { id: r.id, titulo: r.titulo, empresaNome: r.empresa_nome, whatsapp: c.whatsapp, email: c.email, problema, zip: ehZipDoc(r) ? JSON.parse(r.conteudo_zip || "{}") : null };
    }) });
  });
  app.post("/api/central-envio/lote", d.blockCliente, (req, res) => {
    const user = (req as any).user;
    const ids = idsDoLote(req.body?.ids);
    const canais: string[] = (Array.isArray(req.body?.canais) ? req.body.canais : []).filter((c: string) => c === "whatsapp" || c === "email");
    if (!ids.length || !canais.length) return res.status(400).json({ error: "Escolha os documentos e pelo menos um canal (WhatsApp ou e-mail)." });
    let quando = new Date(Date.now() - 1000); // agora
    if (req.body?.quando) {
      quando = new Date(String(req.body.quando));
      if (isNaN(quando.getTime()) || quando.getTime() < Date.now() + 30_000) return res.status(400).json({ error: "Escolha um dia e horário no futuro." });
    }
    const ok: number[] = [];
    const validos: { doc: any; telefones: string[]; emails: string[] }[] = [];
    const ignorados: { id: number; titulo: string; motivo: string }[] = [];
    // Destinatários escolhidos por documento (checkboxes do modal). Sem isso, vai para todos os contatos da empresa.
    const escolhas: Record<string, { telefones?: string[]; emails?: string[] }> | null = req.body?.destinatarios && typeof req.body.destinatarios === "object" ? req.body.destinatarios : null;
    for (const id of ids) {
      const doc = db.prepare(`SELECT * FROM central_envio_docs WHERE id = ? AND escritorio_id = ?`).get(id, user.escritorioId) as any;
      if (!doc) continue;
      const motivo = doc.status !== "pendente" ? "já foi enviado, agendado ou dispensado" : !d.hasPermissao(user, doc.setor, "postar") ? "sem permissão neste setor" : !doc.empresa_id ? "sem empresa" : !fs.existsSync(doc.arquivo_path) ? "arquivo não está no servidor" : ehZipDoc(doc) && canais.includes("whatsapp") && req.body?.canalWhatsapp === "meta" ? "o WhatsApp oficial (Meta) não aceita .zip — use a conversa ou só e-mail" : null;
      const c = contatosDaEmpresa(doc.empresa_id);
      let telefones: string[], emails: string[];
      if (escolhas) {
        const esc = escolhas[String(id)] || {};
        const telValidos = new Set(c.whatsapp.map((w: any) => w.telefone));
        const mailValidos = new Set(c.email.map((m: any) => m.email));
        telefones = canais.includes("whatsapp") ? (esc.telefones || []).filter((t) => telValidos.has(t)) : [];
        emails = canais.includes("email") ? (esc.emails || []).filter((e) => mailValidos.has(e)) : [];
      } else {
        telefones = canais.includes("whatsapp") ? c.whatsapp.map((w: any) => w.telefone) : [];
        emails = canais.includes("email") ? c.email.map((m: any) => m.email) : [];
      }
      const m2 = motivo || (!telefones.length && !emails.length ? "nenhum destinatário marcado" : null);
      if (m2) { ignorados.push({ id, titulo: doc.titulo, motivo: m2 }); continue; }
      validos.push({ doc, telefones, emails });
      ok.push(id);
    }
    // "Uma mensagem por empresa": os documentos da mesma empresa saem juntos (e-mail com todos os anexos; WhatsApp com um PDF único).
    const grupos = new Map<string, { doc: any; telefones: string[]; emails: string[]; extras: number[] }>();
    for (const v of validos) {
      // Mesma empresa e mesmos destinatários saem juntos; se os destinatários marcados forem diferentes, cada grupo sai separado.
      const assinatura = [...v.telefones].sort().join(",") + "|" + [...v.emails].sort().join(",");
      // .zip não se junta com PDF: sai sempre na própria mensagem.
      const chave = req.body?.porEmpresa && !ehZipDoc(v.doc) ? `e${v.doc.empresa_id}|${assinatura}` : `d${v.doc.id}`;
      const g = grupos.get(chave);
      if (g) g.extras.push(v.doc.id); else grupos.set(chave, { ...v, extras: [] });
    }
    const canalWhatsapp = req.body?.canalWhatsapp === "meta" ? "meta" : "conversa";
    for (const g of grupos.values()) {
      db.prepare(`INSERT INTO central_envio_agendados (escritorio_id, doc_id, agendado_para, canais_json, telefones_json, emails_json, criado_por, criado_por_nome, extras_json, canal_whatsapp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(g.doc.escritorio_id, g.doc.id, quando.toISOString(), JSON.stringify(canais), JSON.stringify(g.telefones), JSON.stringify(g.emails), user.id, user.nome, JSON.stringify(g.extras), canalWhatsapp);
      for (const id of [g.doc.id, ...g.extras]) db.prepare(`UPDATE central_envio_docs SET status = 'agendado' WHERE id = ?`).run(id);
    }
    res.json({ ok: true, agendados: ok.length, envios: grupos.size, ignorados, imediato: !req.body?.quando });
  });
  app.post("/api/central-envio/docs/:id/agendar", d.blockCliente, (req, res) => {
    const user = (req as any).user;
    const doc = docDoUsuario(req, res); if (!doc) return;
    if (!d.hasPermissao(user, doc.setor, "postar")) return semAcesso(res);
    if (doc.status !== "pendente") return res.status(409).json({ error: "Esse documento já foi enviado, agendado ou dispensado." });
    if (!doc.empresa_id) return res.status(400).json({ error: "Escolha a empresa deste documento antes de agendar." });
    const quando = new Date(String(req.body?.quando || ""));
    if (isNaN(quando.getTime()) || quando.getTime() < Date.now() + 30_000) return res.status(400).json({ error: "Escolha um dia e horário no futuro." });
    const canais: string[] = (Array.isArray(req.body?.canais) ? req.body.canais : []).filter((c: string) => c === "whatsapp" || c === "email");
    const c = contatosDaEmpresa(doc.empresa_id);
    const telefones = (Array.isArray(req.body?.telefones) ? req.body.telefones : []).map(String).filter((t: string) => c.whatsapp.some((w: any) => w.telefone === t));
    const emails = (Array.isArray(req.body?.emails) ? req.body.emails : []).map(String).filter((e: string) => c.email.some((m: any) => m.email === e));
    if (!canais.length || (!telefones.length && !emails.length)) return res.status(400).json({ error: "Marque pelo menos um destinatário (contatos cadastrados na empresa)." });
    const canalWhatsapp = req.body?.canalWhatsapp === "meta" ? "meta" : "conversa";
    if (ehZipDoc(doc) && canalWhatsapp === "meta" && canais.includes("whatsapp") && telefones.length) return res.status(400).json({ error: ZIP_META });
    db.prepare(`INSERT INTO central_envio_agendados (escritorio_id, doc_id, agendado_para, canais_json, telefones_json, emails_json, criado_por, criado_por_nome, canal_whatsapp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(doc.escritorio_id, doc.id, quando.toISOString(), JSON.stringify(canais), JSON.stringify(telefones), JSON.stringify(emails), user.id, user.nome, canalWhatsapp);
    db.prepare(`UPDATE central_envio_docs SET status = 'agendado' WHERE id = ?`).run(doc.id);
    res.json({ ok: true, quando: quando.toISOString() });
  });
  const agendadoDoUsuario = (req: express.Request, res: express.Response): any | null => {
    const user = (req as any).user;
    const a = db.prepare(`SELECT a.*, x.setor as setor FROM central_envio_agendados a JOIN central_envio_docs x ON x.id = a.doc_id WHERE a.id = ? AND a.escritorio_id = ?`).get(Number(req.params.id), user.escritorioId) as any;
    if (!a || !d.hasPermissao(user, a.setor, "postar")) { res.status(404).json({ error: "Agendamento não encontrado." }); return null; }
    return a;
  };
  app.post("/api/central-envio/agendados/:id/cancelar", d.blockCliente, (req, res) => {
    const a = agendadoDoUsuario(req, res); if (!a) return;
    if (a.status !== "agendado" && a.status !== "erro") return res.status(409).json({ error: "Esse agendamento já foi executado." });
    db.prepare(`UPDATE central_envio_agendados SET status = 'cancelado', executado_em = datetime('now') WHERE id = ?`).run(a.id);
    db.prepare(`UPDATE central_envio_docs SET status = 'pendente' WHERE id = ? AND status = 'agendado'`).run(a.doc_id);
    res.json({ ok: true });
  });
  app.put("/api/central-envio/agendados/:id", d.blockCliente, (req, res) => {
    const a = agendadoDoUsuario(req, res); if (!a) return;
    const quando = new Date(String(req.body?.quando || ""));
    if (a.status !== "agendado") return res.status(409).json({ error: "Só dá para mudar o horário de um agendamento pendente." });
    if (isNaN(quando.getTime()) || quando.getTime() < Date.now() + 30_000) return res.status(400).json({ error: "Escolha um dia e horário no futuro." });
    db.prepare(`UPDATE central_envio_agendados SET agendado_para = ? WHERE id = ?`).run(quando.toISOString(), a.id);
    res.json({ ok: true });
  });
  app.post("/api/central-envio/agendados/:id/enviar-agora", d.blockCliente, async (req, res) => {
    const a = agendadoDoUsuario(req, res); if (!a) return;
    if (a.status !== "agendado") return res.status(409).json({ error: "Esse agendamento não está mais aguardando." });
    await rodarAgendado(a);
    const depois = db.prepare(`SELECT status, erro FROM central_envio_agendados WHERE id = ?`).get(a.id) as any;
    if (depois.status === "erro") return res.status(502).json({ error: depois.erro || "Falha no envio." });
    res.json({ ok: true });
  });
  app.post("/api/central-envio/docs/:id/enviar", d.blockCliente, async (req, res) => {
    const user = (req as any).user;
    const doc = docDoUsuario(req, res); if (!doc) return;
    if (!d.hasPermissao(user, doc.setor, "postar")) return semAcesso(res);
    if (doc.status !== "pendente") return res.status(409).json({ error: "Esse documento já foi enviado ou dispensado." });
    const r = await executarEnvio(user, doc, req.body);
    if (r.erro) return res.status(r.status || 400).json({ error: r.erro });
    if (r.resultados!.some((x) => x.ok)) db.prepare(`UPDATE central_envio_docs SET status = 'enviado' WHERE id = ?`).run(doc.id);
    res.json({ ok: r.resultados!.some((x) => x.ok), resultados: r.resultados });
  });
  // Reenviar um documento do histórico (mesmo PDF guardado): escolhe de novo os contatos e grava novos registros em Enviados.
  const envioDoHistorico = (req: express.Request, res: express.Response): any | null => {
    const user = (req as any).user;
    const e = db.prepare(`SELECT * FROM central_envio_enviados WHERE id = ? AND escritorio_id = ?`).get(Number(req.params.id), user.escritorioId) as any;
    if (!e || !(d.hasPermissao(user, e.setor, "visualizar") || d.hasPermissao(user, "crm", "visualizar"))) { res.status(404).json({ error: "Envio não encontrado." }); return null; }
    return e;
  };
  app.get("/api/central-envio/enviados/:id/contatos", d.blockCliente, (req, res) => {
    const e = envioDoHistorico(req, res); if (!e) return;
    res.json({ ...contatosDaEmpresa(e.empresa_id), titulo: e.titulo, empresaNome: e.empresa_nome });
  });
  app.post("/api/central-envio/enviados/:id/reenviar", d.blockCliente, async (req, res) => {
    const user = (req as any).user;
    const e = envioDoHistorico(req, res); if (!e) return;
    if (!d.hasPermissao(user, e.setor, "postar")) return semAcesso(res);
    const r = await executarEnvio(user, { ...e, id: e.doc_id }, req.body);
    if (r.erro) return res.status(r.status || 400).json({ error: r.erro });
    res.json({ ok: r.resultados!.some((x) => x.ok), resultados: r.resultados });
  });

  // ---- Envio para todos (Comunicados gerais) ----
  const uploadComunicado = multer({ storage: multer.memoryStorage(), limits: { fileSize: 60 * 1024 * 1024, files: 10 } });

  // Lista empresas ativas com contatos — para o preview antes de enviar
  app.get("/api/central-envio/comunicados/empresas", d.blockCliente, requireCrmPostar, (req, res) => {
    const user = (req as any).user;
    const emps = db.prepare(`SELECT id, nome, cnpj FROM empresas WHERE escritorio_id = ? AND ativo = 1 ORDER BY nome COLLATE NOCASE`).all(user.escritorioId) as any[];
    const result = emps.map((e) => {
      const c = contatosDaEmpresa(e.id);
      return { id: e.id, nome: e.nome, cnpj: e.cnpj, whatsapp: c.whatsapp, email: c.email };
    }).filter((e) => e.whatsapp.length || e.email.length);
    res.json(result);
  });

  // Histórico de comunicados com progresso
  app.get("/api/central-envio/comunicados", d.blockCliente, requireCrmPostar, (req, res) => {
    const user = (req as any).user;
    const lista = db.prepare(`SELECT * FROM central_envio_comunicados WHERE escritorio_id = ? ORDER BY criado_em DESC LIMIT 100`).all(user.escritorioId) as any[];
    const result = lista.map((c) => {
      const prog = db.prepare(`
        SELECT SUM(CASE WHEN a.status IN ('agendado','enviando') THEN 1 ELSE 0 END) as pendentes,
               SUM(CASE WHEN a.status = 'enviado' THEN 1 ELSE 0 END) as enviados,
               SUM(CASE WHEN a.status = 'erro' THEN 1 ELSE 0 END) as erros,
               SUM(CASE WHEN a.status = 'cancelado' THEN 1 ELSE 0 END) as cancelados,
               COUNT(*) as total
        FROM central_envio_agendados a
        JOIN central_envio_docs x ON x.id = a.doc_id
        WHERE x.escritorio_id = ? AND x.drive_file_id LIKE ?
      `).get(user.escritorioId, `comunicado-${c.id}-%`) as any;
      return { ...c, canais: JSON.parse(c.canais_json || "[]"), progresso: prog || { pendentes: 0, enviados: 0, erros: 0, cancelados: 0, total: 0 } };
    });
    res.json(result);
  });

  // Criar e enfileirar comunicado
  app.post("/api/central-envio/comunicados", d.blockCliente, requireCrmPostar, uploadComunicado.array("arquivos", 10), async (req: any, res) => {
    const user = req.user;
    const titulo = String(req.body?.titulo || "").trim();
    const mensagem = String(req.body?.mensagem || "").trim();
    const canais: string[] = Array.isArray(req.body?.canais) ? req.body.canais : typeof req.body?.canais === "string" ? [req.body.canais] : [];
    const empresasIds: number[] = Array.isArray(req.body?.empresas) ? req.body.empresas.map(Number) : typeof req.body?.empresas === "string" ? [Number(req.body.empresas)] : [];
    const canalWhatsapp = req.body?.canalWhatsapp === "meta" ? "meta" : "conversa";
    const quando = req.body?.quando ? new Date(String(req.body.quando)) : new Date();
    if (!titulo) return res.status(400).json({ error: "Informe um título para o comunicado." });
    if (!canais.length) return res.status(400).json({ error: "Escolha WhatsApp e/ou e-mail." });
    if (!empresasIds.length) return res.status(400).json({ error: "Selecione pelo menos uma empresa." });
    if (!req.files?.length) return res.status(400).json({ error: "Anexe pelo menos um arquivo PDF." });
    if (isNaN(quando.getTime())) return res.status(400).json({ error: "Data de envio inválida." });

    // Mesclar PDFs
    const saida = await PDFDocument.create();
    for (const f of req.files as Express.Multer.File[]) {
      try {
        const origem = await PDFDocument.load(f.buffer, { ignoreEncryption: true });
        for (const pg of await saida.copyPages(origem, origem.getPageIndices())) saida.addPage(pg);
      } catch { return res.status(400).json({ error: `Arquivo "${f.originalname}" não é um PDF válido.` }); }
    }
    const pdfMerged = Buffer.from(await saida.save());
    const nomeArquivo = req.files.length === 1 ? (req.files as Express.Multer.File[])[0].originalname : `${titulo}.pdf`;

    const dir = path.join(d.uploadsDir, "central-envio", String(user.escritorioId));
    fs.mkdirSync(dir, { recursive: true });

    const infoComm = db.prepare(
      `INSERT INTO central_envio_comunicados (escritorio_id, titulo, mensagem, nome_arquivo, tamanho, canais_json, canal_whatsapp, quando, n_empresas, criado_por, criado_por_nome)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(user.escritorioId, titulo, mensagem || null, nomeArquivoSeguro(nomeArquivo), pdfMerged.length, JSON.stringify(canais), canalWhatsapp, quando.toISOString(), empresasIds.length, user.id, user.nome);
    const comunicadoId = Number(infoComm.lastInsertRowid);

    const arquivoPdf = path.join(dir, `comunicado-${comunicadoId}.pdf`);
    fs.writeFileSync(arquivoPdf, pdfMerged);
    db.prepare(`UPDATE central_envio_comunicados SET arquivo_path = ? WHERE id = ?`).run(arquivoPdf, comunicadoId);

    const md5Hash = crypto.createHash("md5").update(pdfMerged).digest("hex");
    let enfileirados = 0;
    for (const empresaId of empresasIds) {
      const empresa = db.prepare(`SELECT nome FROM empresas WHERE id = ? AND escritorio_id = ?`).get(empresaId, user.escritorioId) as any;
      if (!empresa) continue;
      const c = contatosDaEmpresa(empresaId);
      const telefones = canais.includes("whatsapp") ? c.whatsapp.map((x: any) => x.telefone) : [];
      const emails = canais.includes("email") ? c.email.map((x: any) => x.email) : [];
      if (!telefones.length && !emails.length) continue;
      const infoDoc = db.prepare(
        `INSERT OR IGNORE INTO central_envio_docs (escritorio_id, setor, drive_file_id, nome_arquivo, md5, tamanho, tipo_nome, empresa_id, titulo, arquivo_path, status)
         VALUES (?, 'crm', ?, ?, ?, ?, 'Comunicado', ?, ?, ?, 'agendado')`
      ).run(user.escritorioId, `comunicado-${comunicadoId}-${empresaId}`, nomeArquivoSeguro(nomeArquivo), md5Hash, pdfMerged.length, empresaId, titulo, arquivoPdf);
      if (!infoDoc.lastInsertRowid) continue;
      const docId = Number(infoDoc.lastInsertRowid);
      db.prepare(
        `INSERT INTO central_envio_agendados (escritorio_id, doc_id, agendado_para, canais_json, telefones_json, emails_json, criado_por, criado_por_nome, canal_whatsapp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(user.escritorioId, docId, quando.toISOString(), JSON.stringify(canais), JSON.stringify(telefones), JSON.stringify(emails), user.id, user.nome, canalWhatsapp);
      enfileirados++;
    }
    res.json({ ok: true, comunicadoId, enfileirados });
  });

  // Detalhe de progresso
  app.get("/api/central-envio/comunicados/:id", d.blockCliente, requireCrmPostar, (req, res) => {
    const user = (req as any).user;
    const c = db.prepare(`SELECT * FROM central_envio_comunicados WHERE id = ? AND escritorio_id = ?`).get(Number(req.params.id), user.escritorioId) as any;
    if (!c) return res.status(404).json({ error: "Comunicado não encontrado." });
    const itens = db.prepare(`
      SELECT e.nome as empresa_nome, ag.status, ag.erro, ag.executado_em, ag.telefones_json, ag.emails_json
      FROM central_envio_agendados ag
      JOIN central_envio_docs x ON x.id = ag.doc_id
      JOIN empresas e ON e.id = x.empresa_id
      WHERE x.escritorio_id = ? AND x.drive_file_id LIKE ?
      ORDER BY e.nome COLLATE NOCASE
    `).all(user.escritorioId, `comunicado-${c.id}-%`) as any[];
    res.json({ ...c, canais: JSON.parse(c.canais_json || "[]"), itens });
  });

  // Cancelar comunicado
  app.post("/api/central-envio/comunicados/:id/cancelar", d.blockCliente, requireCrmPostar, (req, res) => {
    const user = (req as any).user;
    const c = db.prepare(`SELECT * FROM central_envio_comunicados WHERE id = ? AND escritorio_id = ?`).get(Number(req.params.id), user.escritorioId) as any;
    if (!c) return res.status(404).json({ error: "Comunicado não encontrado." });
    const docs = db.prepare(`SELECT id FROM central_envio_docs WHERE escritorio_id = ? AND drive_file_id LIKE ?`).all(user.escritorioId, `comunicado-${c.id}-%`) as any[];
    for (const doc of docs) {
      db.prepare(`UPDATE central_envio_agendados SET status = 'cancelado', executado_em = datetime('now') WHERE doc_id = ? AND status = 'agendado'`).run(doc.id);
      db.prepare(`UPDATE central_envio_docs SET status = 'dispensado' WHERE id = ? AND status = 'agendado'`).run(doc.id);
    }
    db.prepare(`UPDATE central_envio_comunicados SET status = 'cancelado' WHERE id = ?`).run(c.id);
    res.json({ ok: true });
  });
}
