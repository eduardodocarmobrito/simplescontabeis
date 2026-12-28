// Módulo "Para-Legal": processos societários das empresas do escritório (abertura e alterações
// contratuais — transferência de sede, endereço, sócios, capital, atividade, nome…).
//
// Como funciona:
//   - Cada processo nasce de um MODELO (ver MODELOS): uma sequência de etapas, e cada etapa traz os
//     documentos que precisa e as tarefas a cumprir. É o "roteiro" que garante que nada fica pra trás.
//   - A etapa só avança quando os documentos obrigatórios dela estão recebidos (ou dispensados com
//     justificativa) e as tarefas estão feitas — a tela mostra exatamente "o que falta pra avançar".
//   - Farol: vermelho = prazo (da etapa ou do processo) vencido; amarelo = vence em até 2 dias ou está
//     esperando documento do cliente; verde = no prazo.
//   - Linha do tempo: tudo que acontece (anexo, conclusão de etapa, troca de responsável, comentário,
//     contrato gerado) fica registrado com quem fez e quando — nunca se apaga.
//   - Contrato de locação: quando o processo precisa do vínculo com o imóvel (novo endereço), o
//     escritório preenche locador/imóvel/valor/prazo e o sistema gera o contrato pronto pra assinar
//     (Lei 8.245/91, locação não residencial), que já entra como documento do processo.

import type express from "express";
import multer from "multer";
import fs from "fs";
import path from "path";
import crypto from "crypto";

type Deps = {
  sqlite: any;
  blockCliente: express.RequestHandler;
  requirePermissao: (modulo: any, acao: "visualizar" | "postar" | "editar") => express.RequestHandler;
  podeAcessarEmpresa: (user: any, empresaId: number) => boolean;
  uploadsDir: string;
  obterTextoDoPdf: (buf: Buffer) => Promise<string>;
  corrigirNomeArquivo: (nome: string) => string;
  gerarPdfDeHtml: (html: string, titulo: string) => Promise<Buffer>;
  valorPorExtenso: (valor: number) => string;
  // Fase 2
  requireCliente: express.RequestHandler;
  escritorioTemFuncionalidade: (escritorioId: number, modulo: string) => boolean;
  clienteEmpresasDoUsuario: (userId: number) => { id: number; nome: string }[];
  // WhatsApp pelo atendimento (texto livre). Devolve o número usado; lança erro se não deu.
  enviarWhatsCliente: (escritorioId: number, empresaId: number, texto: string) => Promise<string>;
  enviarWhatsUsuario: (escritorioId: number, userId: number, texto: string) => Promise<string>;
  appUrl: string;
  // Ações de excluir (anexo, documento, cancelar/excluir processo): Admin ou Colaborador liberado.
  podeExcluir: (user: any) => boolean;
};

// ============================ Catálogo de documentos ============================
type DocDef = { nome: string; quem: "cliente" | "escritorio"; dica?: string };
const DOCS: Record<string, DocDef> = {
  contrato_social: { nome: "Contrato social consolidado e última alteração", quem: "cliente", dica: "Versão registrada na Junta Comercial." },
  doc_socios: { nome: "RG ou CNH e CPF dos sócios / administradores", quem: "cliente" },
  comprovante_res_socios: { nome: "Comprovante de residência dos sócios", quem: "cliente", dica: "Emitido nos últimos 90 dias." },
  doc_novos_socios: { nome: "Documentos pessoais dos sócios que entram (RG/CNH, CPF, comprovante de residência, estado civil)", quem: "cliente" },
  certidao_casamento: { nome: "Certidão de casamento / pacto antenupcial (se houver)", quem: "cliente" },
  iptu_imovel: { nome: "IPTU do imóvel (inscrição imobiliária)", quem: "cliente", dica: "Carnê ou certidão com a inscrição imobiliária do novo endereço." },
  vinculo_imovel: { nome: "Contrato de locação, escritura ou comodato do imóvel", quem: "escritorio", dica: "Dá pra gerar o contrato de locação aqui mesmo." },
  cnh_locador: { nome: "RG/CNH do proprietário do imóvel", quem: "cliente" },
  area_imovel: { nome: "Área utilizada (m²) e fotos/croqui do local", quem: "cliente" },
  certificado: { nome: "Certificado digital e-CNPJ / e-CPF válido dos sócios", quem: "cliente" },
  nomes_pretendidos: { nome: "Nomes empresariais pretendidos (3 opções) e nome fantasia", quem: "cliente" },
  atividades: { nome: "Descrição das atividades (CNAE principal e secundárias)", quem: "cliente" },
  capital_social: { nome: "Capital social e divisão das quotas entre os sócios", quem: "cliente" },
  viabilidade: { nome: "Consulta de viabilidade deferida (Junta / Prefeitura)", quem: "escritorio" },
  ato_assinado: { nome: "Contrato social / alteração contratual assinado", quem: "escritorio" },
  dbe: { nome: "DBE / protocolo REDESIM", quem: "escritorio" },
  taxas_junta: { nome: "Guias e comprovantes das taxas da Junta Comercial", quem: "escritorio" },
  registro_junta: { nome: "Ato registrado na Junta (certidão de arquivamento)", quem: "escritorio" },
  cartao_cnpj: { nome: "Cartão CNPJ atualizado", quem: "escritorio" },
  ie_nova: { nome: "Inscrição estadual (nova / atualizada)", quem: "escritorio" },
  baixa_ie_origem: { nome: "Baixa da inscrição estadual de origem", quem: "escritorio" },
  im_nova: { nome: "Inscrição municipal / alvará de funcionamento", quem: "escritorio" },
  baixa_im_origem: { nome: "Baixa da inscrição municipal de origem", quem: "escritorio" },
  licencas: { nome: "Licenças (Corpo de Bombeiros, Vigilância Sanitária, Ambiental — se a atividade exigir)", quem: "escritorio" },
  simples_opcao: { nome: "Opção pelo Simples Nacional (deferimento)", quem: "escritorio" },
};

// ============================ Modelos de processo ============================
type EtapaDef = { nome: string; descricao: string; prazoDias: number; docs: string[]; opcionais?: string[]; tarefas?: string[] };
type ModeloDef = { nome: string; grupo: "Abertura" | "Alteração"; descricao: string; endereco?: boolean; etapas: EtapaDef[] };

const ETAPA_CADASTROS: EtapaDef = {
  nome: "Atualização de cadastros e encerramento",
  descricao: "Deixa tudo coerente com o novo ato antes de fechar o processo.",
  prazoDias: 3,
  docs: [],
  tarefas: [
    "Atualizar o cadastro da empresa no Simples Contábeis",
    "Atualizar sistemas contábil/fiscal/folha (Domínio)",
    "Comunicar o cliente e enviar os documentos finais",
  ],
};

const MODELOS: Record<string, ModeloDef> = {
  abertura: {
    nome: "Abertura de empresa",
    grupo: "Abertura",
    descricao: "Constituição de sociedade/empresário: viabilidade, contrato social, Junta, CNPJ, inscrições e licenças.",
    endereco: true,
    etapas: [
      { nome: "Coleta de documentos e informações", descricao: "Tudo o que o cliente precisa entregar pra começar.", prazoDias: 5, docs: ["doc_socios", "comprovante_res_socios", "nomes_pretendidos", "atividades", "capital_social", "iptu_imovel", "vinculo_imovel"], opcionais: ["certidao_casamento", "area_imovel", "cnh_locador"] },
      { nome: "Consulta de viabilidade", descricao: "Nome empresarial e endereço/atividade na Junta e na Prefeitura.", prazoDias: 5, docs: ["viabilidade"] },
      { nome: "Contrato social e assinaturas", descricao: "Elaboração do contrato social e assinatura (gov.br ou certificado digital).", prazoDias: 3, docs: ["ato_assinado"], tarefas: ["Conferir o contrato com o cliente antes de assinar"] },
      { nome: "DBE / REDESIM e taxas", descricao: "Preenchimento do DBE/coleta web e pagamento das taxas.", prazoDias: 3, docs: ["dbe", "taxas_junta"] },
      { nome: "Registro na Junta e CNPJ", descricao: "Protocolo, acompanhamento de exigências e deferimento.", prazoDias: 10, docs: ["registro_junta", "cartao_cnpj"] },
      { nome: "Inscrições estadual e municipal", descricao: "IE na Sefaz (se tiver comércio/indústria) e inscrição municipal/alvará.", prazoDias: 15, docs: ["im_nova"], opcionais: ["ie_nova", "licencas"] },
      { nome: "Regime tributário e certificado", descricao: "Opção pelo Simples Nacional (prazo legal) e e-CNPJ.", prazoDias: 5, docs: [], opcionais: ["simples_opcao", "certificado"], tarefas: ["Definir o regime tributário com o cliente", "Providenciar o certificado digital e-CNPJ"] },
      { ...ETAPA_CADASTROS, tarefas: ["Cadastrar a empresa no Simples Contábeis", ...ETAPA_CADASTROS.tarefas!.slice(1)] },
    ],
  },
  transferencia_sede_uf: {
    nome: "Transferência de sede para outro estado",
    grupo: "Alteração",
    descricao: "Mudança da sede para outra UF: viabilidade no destino, alteração, registro nas duas Juntas, nova IE/IM e baixa na origem.",
    endereco: true,
    etapas: [
      { nome: "Coleta de documentos e informações", descricao: "Documentos da empresa, dos sócios e do imóvel do novo endereço.", prazoDias: 5, docs: ["contrato_social", "doc_socios", "comprovante_res_socios", "iptu_imovel", "vinculo_imovel", "certificado"], opcionais: ["cnh_locador", "area_imovel"] },
      { nome: "Viabilidade no estado de destino", descricao: "Consulta de viabilidade no integrador/Junta do destino e na Prefeitura (endereço + atividades).", prazoDias: 5, docs: ["viabilidade"], tarefas: ["Conferir homonímia do nome empresarial no estado de destino"] },
      { nome: "Alteração contratual e assinaturas", descricao: "Alteração com a transferência de sede (consolidação recomendada) e assinatura dos sócios.", prazoDias: 3, docs: ["ato_assinado"], tarefas: ["Conferir a alteração com o cliente antes de assinar"] },
      { nome: "DBE / REDESIM e taxas", descricao: "DBE do evento de transferência de sede para outra UF e taxas das Juntas de origem e destino.", prazoDias: 3, docs: ["dbe", "taxas_junta"] },
      { nome: "Registro nas Juntas (origem e destino)", descricao: "Arquivamento na Junta de origem e inscrição da transferência na Junta de destino; CNPJ atualizado.", prazoDias: 15, docs: ["registro_junta", "cartao_cnpj"] },
      { nome: "Inscrição estadual: nova IE e baixa na origem", descricao: "Inscrição na Sefaz do destino e baixa da IE de origem por transferência para outra UF.", prazoDias: 10, docs: [], opcionais: ["ie_nova", "baixa_ie_origem"], tarefas: ["Solicitar a inscrição estadual no estado de destino (se a atividade exigir)", "Pedir a baixa da IE de origem por transferência para outra UF"] },
      { nome: "Inscrição municipal, alvará e licenças", descricao: "Inscrição/alvará no novo município e baixa da inscrição no município de origem.", prazoDias: 15, docs: ["im_nova", "baixa_im_origem"], opcionais: ["licencas"] },
      { ...ETAPA_CADASTROS, tarefas: ["Atualizar cidade/UF/IBGE, IE e IM da empresa no Simples Contábeis", "Atualizar Simples Nacional, eSocial/FGTS e cadastros bancários", ...ETAPA_CADASTROS.tarefas!.slice(1)] },
    ],
  },
  alteracao_endereco: {
    nome: "Alteração de endereço (mesmo estado)",
    grupo: "Alteração",
    descricao: "Mudança de endereço no mesmo município ou para outro município do mesmo estado.",
    endereco: true,
    etapas: [
      { nome: "Coleta de documentos e informações", descricao: "Documentos da empresa, dos sócios e do novo imóvel.", prazoDias: 5, docs: ["contrato_social", "doc_socios", "iptu_imovel", "vinculo_imovel"], opcionais: ["cnh_locador", "area_imovel", "comprovante_res_socios"] },
      { nome: "Viabilidade", descricao: "Consulta de viabilidade do novo endereço na Prefeitura/Junta.", prazoDias: 5, docs: ["viabilidade"] },
      { nome: "Alteração contratual e assinaturas", descricao: "Alteração contratual do endereço e assinatura dos sócios.", prazoDias: 3, docs: ["ato_assinado"] },
      { nome: "DBE / REDESIM, taxas e registro", descricao: "DBE, taxas e registro na Junta; CNPJ atualizado.", prazoDias: 10, docs: ["dbe", "registro_junta", "cartao_cnpj"], opcionais: ["taxas_junta"] },
      { nome: "Inscrições e alvará", descricao: "Atualização da IE (Sefaz) e da inscrição municipal/alvará (baixa na origem se mudou de município).", prazoDias: 10, docs: ["im_nova"], opcionais: ["ie_nova", "baixa_im_origem", "licencas"] },
      ETAPA_CADASTROS,
    ],
  },
  alteracao_socios: {
    nome: "Entrada / saída de sócios",
    grupo: "Alteração",
    descricao: "Cessão e transferência de quotas, admissão ou retirada de sócios e administradores.",
    etapas: [
      { nome: "Coleta de documentos e informações", descricao: "Documentos de quem entra, de quem sai e a nova divisão das quotas.", prazoDias: 5, docs: ["contrato_social", "doc_socios", "doc_novos_socios", "capital_social"], opcionais: ["certidao_casamento"] },
      { nome: "Alteração contratual e assinaturas", descricao: "Alteração com a cessão de quotas e assinatura de cedentes e cessionários.", prazoDias: 3, docs: ["ato_assinado"] },
      { nome: "DBE / REDESIM, taxas e registro", descricao: "DBE (QSA), taxas e registro na Junta; CNPJ atualizado.", prazoDias: 10, docs: ["dbe", "registro_junta", "cartao_cnpj"], opcionais: ["taxas_junta"] },
      { ...ETAPA_CADASTROS, tarefas: ["Atualizar representante legal no Simples Contábeis", "Atualizar procurações e certificado digital (e-CAC, bancos)", ...ETAPA_CADASTROS.tarefas!.slice(1)] },
    ],
  },
  alteracao_capital: {
    nome: "Alteração de capital social",
    grupo: "Alteração",
    descricao: "Aumento ou redução do capital social.",
    etapas: [
      { nome: "Coleta de documentos e informações", descricao: "Novo valor do capital e forma de integralização.", prazoDias: 5, docs: ["contrato_social", "capital_social"] },
      { nome: "Alteração contratual e assinaturas", descricao: "Alteração do capital e assinatura dos sócios.", prazoDias: 3, docs: ["ato_assinado"] },
      { nome: "DBE / REDESIM, taxas e registro", descricao: "Taxas e registro na Junta; CNPJ atualizado.", prazoDias: 10, docs: ["registro_junta"], opcionais: ["dbe", "taxas_junta", "cartao_cnpj"] },
      ETAPA_CADASTROS,
    ],
  },
  alteracao_atividade: {
    nome: "Alteração de atividade (CNAE / objeto)",
    grupo: "Alteração",
    descricao: "Inclusão ou exclusão de atividades no objeto social.",
    etapas: [
      { nome: "Coleta de documentos e informações", descricao: "Atividades a incluir/excluir.", prazoDias: 5, docs: ["contrato_social", "atividades"] },
      { nome: "Viabilidade", descricao: "Viabilidade das novas atividades no endereço atual.", prazoDias: 5, docs: ["viabilidade"] },
      { nome: "Alteração contratual e assinaturas", descricao: "Alteração do objeto e assinatura dos sócios.", prazoDias: 3, docs: ["ato_assinado"] },
      { nome: "DBE / REDESIM, taxas e registro", descricao: "DBE, taxas e registro; CNPJ atualizado.", prazoDias: 10, docs: ["dbe", "registro_junta", "cartao_cnpj"], opcionais: ["taxas_junta"] },
      { nome: "Inscrições e licenças", descricao: "Atualizar IE/IM e licenças conforme as novas atividades.", prazoDias: 10, docs: [], opcionais: ["ie_nova", "im_nova", "licencas"], tarefas: ["Atualizar atividades na Sefaz e na Prefeitura"] },
      { ...ETAPA_CADASTROS, tarefas: ["Atualizar os CNAEs da empresa no Simples Contábeis (e conferir anexo do Simples)", ...ETAPA_CADASTROS.tarefas!.slice(1)] },
    ],
  },
  alteracao_nome: {
    nome: "Alteração de nome empresarial",
    grupo: "Alteração",
    descricao: "Mudança da razão social e/ou nome fantasia.",
    etapas: [
      { nome: "Coleta de documentos e informações", descricao: "Novos nomes pretendidos.", prazoDias: 3, docs: ["contrato_social", "nomes_pretendidos"] },
      { nome: "Viabilidade de nome", descricao: "Consulta de nome empresarial na Junta.", prazoDias: 3, docs: ["viabilidade"] },
      { nome: "Alteração contratual e assinaturas", descricao: "Alteração do nome e assinatura dos sócios.", prazoDias: 3, docs: ["ato_assinado"] },
      { nome: "DBE / REDESIM, taxas e registro", descricao: "DBE, taxas e registro; CNPJ atualizado.", prazoDias: 10, docs: ["dbe", "registro_junta", "cartao_cnpj"], opcionais: ["taxas_junta"] },
      { ...ETAPA_CADASTROS, tarefas: ["Atualizar o nome da empresa no Simples Contábeis", "Atualizar IE/IM, bancos e certificado digital", ...ETAPA_CADASTROS.tarefas!.slice(1)] },
    ],
  },
  alteracao_outra: {
    nome: "Outra alteração contratual",
    grupo: "Alteração",
    descricao: "Roteiro genérico — ajuste documentos e tarefas conforme o caso.",
    etapas: [
      { nome: "Coleta de documentos e informações", descricao: "Documentos necessários para o ato.", prazoDias: 5, docs: ["contrato_social"], opcionais: ["doc_socios"] },
      { nome: "Alteração contratual e assinaturas", descricao: "Elaboração e assinatura.", prazoDias: 3, docs: ["ato_assinado"] },
      { nome: "DBE / REDESIM, taxas e registro", descricao: "Registro na Junta e atualização do CNPJ.", prazoDias: 10, docs: ["registro_junta"], opcionais: ["dbe", "taxas_junta", "cartao_cnpj"] },
      ETAPA_CADASTROS,
    ],
  },
};

const STATUS_PROC = ["andamento", "concluido", "cancelado"] as const;
const hojeBrt = () => new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);
const somaDias = (iso: string, dias: number) => {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
};
const dataValida = (v: any) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
const txt = (v: any, max = 2000) => String(v ?? "").trim().slice(0, max);
const soDigitos = (v: any) => String(v ?? "").replace(/\D+/g, "");
const escHtml = (s: any) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const fmtCpfCnpj = (v: any) => {
  const d = soDigitos(v);
  if (d.length === 11) return d.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, "$1.$2.$3-$4");
  if (d.length === 14) return d.replace(/(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})/, "$1.$2.$3/$4-$5");
  return String(v ?? "");
};
const fmtDataBr = (iso: string | null) => (iso ? iso.slice(0, 10).split("-").reverse().join("/") : "");
const MESES = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
const dataExtenso = (iso: string) => {
  const [a, m, d] = iso.split("-").map(Number);
  return `${d} de ${MESES[m - 1]} de ${a}`;
};
const fmtMoeda = (v: number) => v.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function registerParalegal(app: express.Express, d: Deps): { cardItens: (user: any) => any[] } {
  const { sqlite } = d;
  const dirBase = path.join(d.uploadsDir, "paralegal");
  fs.mkdirSync(dirBase, { recursive: true });
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024 } });

  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS paralegal_processos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      escritorio_id INTEGER NOT NULL,
      empresa_id INTEGER NOT NULL,
      modelo TEXT NOT NULL,
      titulo TEXT NOT NULL,
      descricao TEXT,
      responsavel_id INTEGER,
      status TEXT NOT NULL DEFAULT 'andamento',
      prazo_final TEXT,
      dados_json TEXT NOT NULL DEFAULT '{}',
      locacao_json TEXT,
      criado_por INTEGER,
      criado_em TEXT NOT NULL DEFAULT (datetime('now')),
      atualizado_em TEXT NOT NULL DEFAULT (datetime('now')),
      concluido_em TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_paralegal_proc_esc ON paralegal_processos(escritorio_id, status);
    CREATE TABLE IF NOT EXISTS paralegal_etapas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      processo_id INTEGER NOT NULL REFERENCES paralegal_processos(id) ON DELETE CASCADE,
      ordem INTEGER NOT NULL,
      nome TEXT NOT NULL,
      descricao TEXT,
      prazo_dias INTEGER NOT NULL DEFAULT 5,
      responsavel_id INTEGER,
      status TEXT NOT NULL DEFAULT 'pendente', -- pendente | andamento | concluida
      iniciada_em TEXT,
      prazo TEXT,
      concluida_em TEXT,
      concluida_por INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_paralegal_etapas_proc ON paralegal_etapas(processo_id, ordem);
    CREATE TABLE IF NOT EXISTS paralegal_documentos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      processo_id INTEGER NOT NULL REFERENCES paralegal_processos(id) ON DELETE CASCADE,
      etapa_id INTEGER,
      codigo TEXT,
      nome TEXT NOT NULL,
      quem TEXT NOT NULL DEFAULT 'cliente',
      dica TEXT,
      obrigatorio INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pendente', -- pendente | recebido | dispensado
      observacao TEXT,
      arquivo_path TEXT,
      arquivo_nome TEXT,
      arquivo_tamanho INTEGER,
      atualizado_por INTEGER,
      atualizado_em TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_paralegal_docs_proc ON paralegal_documentos(processo_id);
    CREATE TABLE IF NOT EXISTS paralegal_tarefas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      processo_id INTEGER NOT NULL REFERENCES paralegal_processos(id) ON DELETE CASCADE,
      etapa_id INTEGER,
      texto TEXT NOT NULL,
      feito INTEGER NOT NULL DEFAULT 0,
      feito_por INTEGER,
      feito_em TEXT
    );
    CREATE TABLE IF NOT EXISTS paralegal_eventos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      processo_id INTEGER NOT NULL REFERENCES paralegal_processos(id) ON DELETE CASCADE,
      tipo TEXT NOT NULL,
      texto TEXT NOT NULL,
      user_id INTEGER,
      criado_em TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_paralegal_eventos_proc ON paralegal_eventos(processo_id, id);
  `);
  const addCol = (tabela: string, col: string, def: string) => {
    if (!(sqlite.prepare(`PRAGMA table_info(${tabela})`).all() as any[]).some((c) => c.name === col)) sqlite.exec(`ALTER TABLE ${tabela} ADD COLUMN ${col} ${def}`);
  };
  addCol("paralegal_processos", "lembrete_cliente_dias", "INTEGER NOT NULL DEFAULT 0");
  addCol("paralegal_processos", "ultima_cobranca_em", "TEXT");
  addCol("paralegal_processos", "minuta_json", "TEXT");
  addCol("paralegal_etapas", "alerta_atraso_em", "TEXT");
  addCol("paralegal_documentos", "enviado_pelo_cliente", "INTEGER NOT NULL DEFAULT 0");
  // Vários arquivos por documento (paralegal_documentos.arquivo_* guarda só o mais recente, por compatibilidade)
  // e histórico de transferências de responsável (trajetória Adm → Janaina → Daniel).
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS paralegal_doc_arquivos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      documento_id INTEGER NOT NULL,
      processo_id INTEGER NOT NULL,
      arquivo_path TEXT NOT NULL,
      arquivo_nome TEXT,
      arquivo_tamanho INTEGER,
      enviado_por INTEGER,
      pelo_cliente INTEGER NOT NULL DEFAULT 0,
      criado_em TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_paralegal_docarq_doc ON paralegal_doc_arquivos(documento_id);
    CREATE TABLE IF NOT EXISTS paralegal_transferencias (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      processo_id INTEGER NOT NULL,
      de_id INTEGER,
      para_id INTEGER NOT NULL,
      motivo TEXT,
      user_id INTEGER,
      criado_em TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_paralegal_transf_proc ON paralegal_transferencias(processo_id, id);
  `);

  const nomeUsuario = (id: number | null) => (id ? ((sqlite.prepare(`SELECT nome FROM app_users WHERE id = ?`).get(id) as any)?.nome || "—") : null);
  const evento = (processoId: number, tipo: string, texto: string, userId: number | null) => {
    sqlite.prepare(`INSERT INTO paralegal_eventos (processo_id, tipo, texto, user_id) VALUES (?, ?, ?, ?)`).run(processoId, tipo, texto, userId);
    sqlite.prepare(`UPDATE paralegal_processos SET atualizado_em = datetime('now') WHERE id = ?`).run(processoId);
  };
  const nomeEscritorio = (escritorioId: number) => ((sqlite.prepare(`SELECT nome FROM escritorios WHERE id = ?`).get(escritorioId) as any)?.nome || "seu escritório contábil");
  // Aviso por WhatsApp a quem vai executar (não avisa a própria pessoa que fez a ação). Nunca derruba a
  // ação principal: falha só vai pro log.
  const notificar = (escritorioId: number, paraUserId: number | null, deUserId: number | null, texto: string) => {
    if (!paraUserId || paraUserId === deUserId) return;
    d.enviarWhatsUsuario(escritorioId, paraUserId, texto).catch((e: any) => console.error(`[paralegal] aviso ao usuário ${paraUserId} não saiu: ${e.message}`));
  };
  const empresaNome = (empresaId: number) => ((sqlite.prepare(`SELECT nome FROM empresas WHERE id = ?`).get(empresaId) as any)?.nome || "—");
  const linkProcesso = (id: number) => `${d.appUrl}/?pagina=paralegal&processo=${id}`;
  const usuarioDoEscritorio = (escritorioId: number, userId: any) =>
    userId ? !!sqlite.prepare(`SELECT 1 FROM app_users WHERE id = ? AND escritorio_id = ? AND perfil IN ('Administrador','Colaborador') AND ativo = 1`).get(Number(userId), escritorioId) : false;

  // Processo do escritório do usuário e de empresa que ele pode acessar; senão null.
  function processoDoUsuario(user: any, id: any) {
    const p = sqlite.prepare(`SELECT * FROM paralegal_processos WHERE id = ? AND escritorio_id = ?`).get(Number(id), user.escritorioId) as any;
    if (!p || !d.podeAcessarEmpresa(user, p.empresa_id)) return null;
    return p;
  }

  // Abre a próxima etapa pendente (fixa a data de início e o prazo dela). Sem etapa pendente: conclui.
  function avancar(processoId: number, userId: number | null) {
    const atual = sqlite.prepare(`SELECT * FROM paralegal_etapas WHERE processo_id = ? AND status = 'andamento'`).get(processoId);
    if (atual) return;
    const prox = sqlite.prepare(`SELECT * FROM paralegal_etapas WHERE processo_id = ? AND status = 'pendente' ORDER BY ordem LIMIT 1`).get(processoId) as any;
    if (!prox) {
      sqlite.prepare(`UPDATE paralegal_processos SET status = 'concluido', concluido_em = datetime('now') WHERE id = ? AND status = 'andamento'`).run(processoId);
      evento(processoId, "concluido", "Processo concluído — todas as etapas foram finalizadas.", userId);
      return;
    }
    const hoje = hojeBrt();
    sqlite.prepare(`UPDATE paralegal_etapas SET status = 'andamento', iniciada_em = ?, prazo = COALESCE(prazo, ?) WHERE id = ?`).run(hoje, somaDias(hoje, prox.prazo_dias), prox.id);
    evento(processoId, "etapa_iniciada", `Etapa iniciada: ${prox.nome}.`, userId);
    const proc = sqlite.prepare(`SELECT * FROM paralegal_processos WHERE id = ?`).get(processoId) as any;
    const etapaAtual = sqlite.prepare(`SELECT prazo FROM paralegal_etapas WHERE id = ?`).get(prox.id) as any;
    if (proc) notificar(proc.escritorio_id, prox.responsavel_id || proc.responsavel_id, userId, `📋 *Para-Legal* — etapa sua para executar\n\n*${proc.titulo}*\nEmpresa: ${empresaNome(proc.empresa_id)}\nEtapa ${prox.ordem}: ${prox.nome}\nPrazo: ${fmtDataBr(etapaAtual?.prazo)}\n\n${linkProcesso(processoId)}`);
  }

  // O que impede a etapa de ser concluída.
  function pendenciasEtapa(etapaId: number) {
    const docs = sqlite.prepare(`SELECT id, nome, quem FROM paralegal_documentos WHERE etapa_id = ? AND obrigatorio = 1 AND status = 'pendente'`).all(etapaId) as any[];
    const tarefas = sqlite.prepare(`SELECT id, texto FROM paralegal_tarefas WHERE etapa_id = ? AND feito = 0`).all(etapaId) as any[];
    return { docs, tarefas };
  }

  // Trajetória do responsável: quem começou + cada transferência (com motivo, quem fez e quando).
  function trajetoria(p: any) {
    const ts = sqlite.prepare(`SELECT * FROM paralegal_transferencias WHERE processo_id = ? ORDER BY id`).all(p.id) as any[];
    const inicial = ts.length ? ts[0].de_id : p.responsavel_id;
    return {
      trajetoria: [nomeUsuario(inicial) || "—", ...ts.map((t) => nomeUsuario(t.para_id) || "—")],
      transferencias: ts.map((t) => ({ de: nomeUsuario(t.de_id) || "—", para: nomeUsuario(t.para_id) || "—", motivo: t.motivo, quem: nomeUsuario(t.user_id) || "Sistema", em: t.criado_em })),
    };
  }

  function resumo(p: any) {
    const etapas = sqlite.prepare(`SELECT * FROM paralegal_etapas WHERE processo_id = ? ORDER BY ordem`).all(p.id) as any[];
    const atual = etapas.find((e) => e.status === "andamento") || null;
    const concluidas = etapas.filter((e) => e.status === "concluida").length;
    const pend = atual ? pendenciasEtapa(atual.id) : { docs: [], tarefas: [] };
    const hoje = hojeBrt();
    let farol = "verde";
    let motivo = "No prazo";
    if (p.status !== "andamento") { farol = "cinza"; motivo = p.status === "concluido" ? "Concluído" : "Cancelado"; }
    else {
      const prazoEtapa = atual?.prazo || null;
      const vencido = (prazoEtapa && prazoEtapa < hoje) || (p.prazo_final && p.prazo_final < hoje);
      const aguardandoCliente = pend.docs.some((x: any) => x.quem === "cliente");
      const vencendo = (prazoEtapa && prazoEtapa <= somaDias(hoje, 2)) || (p.prazo_final && p.prazo_final <= somaDias(hoje, 2));
      if (vencido) { farol = "vermelho"; motivo = p.prazo_final && p.prazo_final < hoje ? "Prazo final vencido" : "Etapa atrasada"; }
      else if (aguardandoCliente) { farol = "amarelo"; motivo = "Aguardando documento do cliente"; }
      else if (vencendo) { farol = "amarelo"; motivo = "Prazo vence em até 2 dias"; }
    }
    const proximo = !atual ? null : pend.docs.length ? `Falta: ${pend.docs[0].nome}${pend.docs.length > 1 ? ` (+${pend.docs.length - 1} doc.)` : ""}` : pend.tarefas.length ? `Fazer: ${pend.tarefas[0].texto}${pend.tarefas.length > 1 ? ` (+${pend.tarefas.length - 1})` : ""}` : "Pronta para concluir a etapa";
    const emp = sqlite.prepare(`SELECT nome, cnpj, cidade, uf FROM empresas WHERE id = ?`).get(p.empresa_id) as any;
    return {
      id: p.id,
      empresaId: p.empresa_id,
      empresaNome: emp?.nome || "—",
      empresaCnpj: emp?.cnpj || null,
      modelo: p.modelo,
      modeloNome: MODELOS[p.modelo]?.nome || p.modelo,
      titulo: p.titulo,
      status: p.status,
      responsavelId: p.responsavel_id,
      responsavelNome: nomeUsuario(p.responsavel_id),
      prazoFinal: p.prazo_final,
      criadoEm: p.criado_em,
      atualizadoEm: p.atualizado_em,
      concluidoEm: p.concluido_em,
      etapaAtual: atual ? { id: atual.id, nome: atual.nome, ordem: atual.ordem, prazo: atual.prazo, responsavelId: atual.responsavel_id || p.responsavel_id, responsavelNome: nomeUsuario(atual.responsavel_id || p.responsavel_id) } : null,
      totalEtapas: etapas.length,
      etapasConcluidas: concluidas,
      pendencias: pend.docs.length + pend.tarefas.length,
      proximoPasso: proximo,
      farol,
      farolMotivo: motivo,
    };
  }

  // ------------------------------ Rotas ------------------------------
  const ver = [d.blockCliente, d.requirePermissao("paralegal", "visualizar")];
  const postar = [d.blockCliente, d.requirePermissao("paralegal", "postar")];
  const editar = [d.blockCliente, d.requirePermissao("paralegal", "editar")];

  app.get("/api/paralegal/modelos", ...ver, (_req, res) => {
    res.json({
      modelos: Object.entries(MODELOS).map(([chave, m]) => ({
        chave, nome: m.nome, grupo: m.grupo, descricao: m.descricao, endereco: !!m.endereco,
        prazoTotal: m.etapas.reduce((s, e) => s + e.prazoDias, 0),
        etapas: m.etapas.map((e) => ({ nome: e.nome, prazoDias: e.prazoDias, docs: e.docs.map((c) => DOCS[c].nome), opcionais: (e.opcionais || []).map((c) => DOCS[c].nome) })),
      })),
    });
  });

  app.get("/api/paralegal/equipe", ...ver, (req, res) => {
    const user = (req as any).user;
    const itens = sqlite.prepare(`SELECT id, nome, perfil FROM app_users WHERE escritorio_id = ? AND perfil IN ('Administrador','Colaborador') AND ativo = 1 AND COALESCE(painel_tv,0) = 0 ORDER BY nome`).all(user.escritorioId);
    res.json({ itens });
  });

  app.get("/api/paralegal/processos", ...ver, (req, res) => {
    const user = (req as any).user;
    const rows = sqlite.prepare(`SELECT * FROM paralegal_processos WHERE escritorio_id = ? ORDER BY (status = 'andamento') DESC, atualizado_em DESC LIMIT 2000`).all(user.escritorioId) as any[];
    res.json({ itens: rows.filter((p) => d.podeAcessarEmpresa(user, p.empresa_id)).map(resumo), hoje: hojeBrt() });
  });

  app.post("/api/paralegal/processos", ...postar, (req, res) => {
    const user = (req as any).user;
    const b = req.body || {};
    const empresaId = Number(b.empresaId);
    const modelo = MODELOS[b.modelo];
    if (!modelo) return res.status(400).json({ error: "Escolha o tipo de processo." });
    const emp = sqlite.prepare(`SELECT id, nome FROM empresas WHERE id = ? AND escritorio_id = ?`).get(empresaId, user.escritorioId) as any;
    if (!emp || !d.podeAcessarEmpresa(user, empresaId)) return res.status(400).json({ error: "Escolha a empresa." });
    const responsavel = usuarioDoEscritorio(user.escritorioId, b.responsavelId) ? Number(b.responsavelId) : user.id;
    const hoje = hojeBrt();
    const prazoFinal = dataValida(b.prazoFinal) || somaDias(hoje, modelo.etapas.reduce((s, e) => s + e.prazoDias, 0));
    const dados: any = {};
    if (modelo.endereco && b.endereco && typeof b.endereco === "object") {
      for (const k of ["cep", "logradouro", "numero", "complemento", "bairro", "cidade", "uf"]) dados[k] = txt(b.endereco[k], 200);
      dados.uf = String(dados.uf || "").toUpperCase().slice(0, 2);
    }
    const titulo = txt(b.titulo, 200) || `${modelo.nome}${dados.cidade ? ` → ${dados.cidade}${dados.uf ? "/" + dados.uf : ""}` : ""}`;
    sqlite.exec("BEGIN");
    try {
      const r = sqlite
        .prepare(`INSERT INTO paralegal_processos (escritorio_id, empresa_id, modelo, titulo, descricao, responsavel_id, prazo_final, dados_json, criado_por) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(user.escritorioId, empresaId, b.modelo, titulo, txt(b.descricao, 4000) || null, responsavel, prazoFinal, JSON.stringify(dados), user.id);
      const pid = Number(r.lastInsertRowid);
      const insEtapa = sqlite.prepare(`INSERT INTO paralegal_etapas (processo_id, ordem, nome, descricao, prazo_dias) VALUES (?, ?, ?, ?, ?)`);
      const insDoc = sqlite.prepare(`INSERT INTO paralegal_documentos (processo_id, etapa_id, codigo, nome, quem, dica, obrigatorio) VALUES (?, ?, ?, ?, ?, ?, ?)`);
      const insTar = sqlite.prepare(`INSERT INTO paralegal_tarefas (processo_id, etapa_id, texto) VALUES (?, ?, ?)`);
      modelo.etapas.forEach((e, i) => {
        const eid = Number(insEtapa.run(pid, i + 1, e.nome, e.descricao, e.prazoDias).lastInsertRowid);
        for (const c of e.docs) insDoc.run(pid, eid, c, DOCS[c].nome, DOCS[c].quem, DOCS[c].dica || null, 1);
        for (const c of e.opcionais || []) insDoc.run(pid, eid, c, DOCS[c].nome, DOCS[c].quem, DOCS[c].dica || null, 0);
        for (const t of e.tarefas || []) insTar.run(pid, eid, t);
      });
      evento(pid, "criado", `Processo aberto: ${modelo.nome}${dados.cidade ? ` — novo endereço em ${dados.cidade}/${dados.uf}` : ""}. Responsável: ${nomeUsuario(responsavel)}. Prazo final: ${fmtDataBr(prazoFinal)}.`, user.id);
      avancar(pid, user.id);
      sqlite.exec("COMMIT");
      res.json({ id: pid });
    } catch (e: any) {
      sqlite.exec("ROLLBACK");
      res.status(500).json({ error: e.message });
    }
  });

  app.get("/api/paralegal/processos/:id", ...ver, (req, res) => {
    const user = (req as any).user;
    const p = processoDoUsuario(user, req.params.id);
    if (!p) return res.status(404).json({ error: "Processo não encontrado." });
    const etapas = sqlite.prepare(`SELECT * FROM paralegal_etapas WHERE processo_id = ? ORDER BY ordem`).all(p.id) as any[];
    const docs = sqlite.prepare(`SELECT * FROM paralegal_documentos WHERE processo_id = ? ORDER BY obrigatorio DESC, id`).all(p.id) as any[];
    const tarefas = sqlite.prepare(`SELECT * FROM paralegal_tarefas WHERE processo_id = ? ORDER BY id`).all(p.id) as any[];
    const eventos = sqlite.prepare(`SELECT * FROM paralegal_eventos WHERE processo_id = ? ORDER BY id DESC`).all(p.id) as any[];
    const emp = sqlite.prepare(`SELECT id, nome, cnpj, endereco, cidade, uf, cep, nome_representante_legal, cpf_representante_legal FROM empresas WHERE id = ?`).get(p.empresa_id) as any;
    res.json({
      ...resumo(p),
      descricao: p.descricao,
      dados: JSON.parse(p.dados_json || "{}"),
      temLocacao: !!p.locacao_json,
      temMinuta: !!p.minuta_json,
      lembreteClienteDias: p.lembrete_cliente_dias || 0,
      ultimaCobrancaEm: p.ultima_cobranca_em,
      pendentesCliente: docsPendentesCliente(p.id).map((x: any) => x.nome),
      precisaVinculoImovel: docs.some((x) => x.codigo === "vinculo_imovel"),
      empresa: emp,
      etapas: etapas.map((e) => ({
        id: e.id, ordem: e.ordem, nome: e.nome, descricao: e.descricao, status: e.status, prazoDias: e.prazo_dias,
        prazo: e.prazo, iniciadaEm: e.iniciada_em, concluidaEm: e.concluida_em, concluidaPor: nomeUsuario(e.concluida_por),
        responsavelId: e.responsavel_id, responsavelNome: nomeUsuario(e.responsavel_id || p.responsavel_id),
      })),
      documentos: docs.map((x) => ({
        id: x.id, etapaId: x.etapa_id, codigo: x.codigo, nome: x.nome, quem: x.quem, dica: x.dica, obrigatorio: !!x.obrigatorio,
        status: x.status, observacao: x.observacao, arquivoNome: x.arquivo_nome, arquivoTamanho: x.arquivo_tamanho,
        atualizadoEm: x.atualizado_em, atualizadoPor: nomeUsuario(x.atualizado_por), peloCliente: !!x.enviado_pelo_cliente,
        arquivos: arquivosDoDoc(x).map(arquivoJson),
      })),
      podeExcluir: d.podeExcluir(user),
      ...trajetoria(p),
      tarefas: tarefas.map((t) => ({ id: t.id, etapaId: t.etapa_id, texto: t.texto, feito: !!t.feito, feitoEm: t.feito_em, feitoPor: nomeUsuario(t.feito_por) })),
      eventos: eventos.map((e) => ({ id: e.id, tipo: e.tipo, texto: e.texto, quem: nomeUsuario(e.user_id) || "Sistema", em: e.criado_em })),
    });
  });

  app.put("/api/paralegal/processos/:id", ...editar, (req, res) => {
    const user = (req as any).user;
    const p = processoDoUsuario(user, req.params.id);
    if (!p) return res.status(404).json({ error: "Processo não encontrado." });
    const b = req.body || {};
    if (b.responsavelId !== undefined && Number(b.responsavelId) !== p.responsavel_id) {
      if (!usuarioDoEscritorio(user.escritorioId, b.responsavelId)) return res.status(400).json({ error: "Responsável inválido." });
      const motivoT = txt(b.motivo, 500);
      sqlite.prepare(`UPDATE paralegal_processos SET responsavel_id = ? WHERE id = ?`).run(Number(b.responsavelId), p.id);
      sqlite.prepare(`INSERT INTO paralegal_transferencias (processo_id, de_id, para_id, motivo, user_id) VALUES (?, ?, ?, ?, ?)`).run(p.id, p.responsavel_id, Number(b.responsavelId), motivoT || null, user.id);
      evento(p.id, "responsavel", `Processo transferido: ${nomeUsuario(p.responsavel_id)} → ${nomeUsuario(Number(b.responsavelId))}.${motivoT ? ` Motivo: ${motivoT}` : ""}`, user.id);
      notificar(p.escritorio_id, Number(b.responsavelId), user.id, `📋 *Para-Legal* — processo transferido para você\n\n*${p.titulo}*\nEmpresa: ${empresaNome(p.empresa_id)}\nDe: ${nomeUsuario(p.responsavel_id)}${motivoT ? `\nMotivo: ${motivoT}` : ""}\nPrazo final: ${fmtDataBr(p.prazo_final)}\n\n${linkProcesso(p.id)}`);
    }
    if (b.prazoFinal !== undefined) {
      const pz = dataValida(b.prazoFinal);
      if (pz && pz !== p.prazo_final) {
        sqlite.prepare(`UPDATE paralegal_processos SET prazo_final = ? WHERE id = ?`).run(pz, p.id);
        evento(p.id, "prazo", `Prazo final alterado: ${fmtDataBr(p.prazo_final)} → ${fmtDataBr(pz)}.`, user.id);
      }
    }
    if (b.titulo !== undefined && txt(b.titulo, 200) && txt(b.titulo, 200) !== p.titulo) sqlite.prepare(`UPDATE paralegal_processos SET titulo = ? WHERE id = ?`).run(txt(b.titulo, 200), p.id);
    if (b.lembreteClienteDias !== undefined) {
      const n = [0, 2, 3, 5, 7].includes(Number(b.lembreteClienteDias)) ? Number(b.lembreteClienteDias) : 0;
      if (n !== (p.lembrete_cliente_dias || 0)) {
        sqlite.prepare(`UPDATE paralegal_processos SET lembrete_cliente_dias = ? WHERE id = ?`).run(n, p.id);
        evento(p.id, "lembrete", n ? `Lembrete automático ao cliente ligado: a cada ${n} dias, enquanto faltar documento dele.` : "Lembrete automático ao cliente desligado.", user.id);
      }
    }
    if (b.descricao !== undefined) sqlite.prepare(`UPDATE paralegal_processos SET descricao = ? WHERE id = ?`).run(txt(b.descricao, 4000) || null, p.id);
    if (b.status === "cancelado" && p.status === "andamento") {
      if (!d.podeExcluir(user)) return semPermExcluir(res);
      const motivo = txt(b.motivo, 500);
      if (!motivo) return res.status(400).json({ error: "Informe o motivo do cancelamento." });
      sqlite.prepare(`UPDATE paralegal_processos SET status = 'cancelado', concluido_em = datetime('now') WHERE id = ?`).run(p.id);
      evento(p.id, "cancelado", `Processo cancelado. Motivo: ${motivo}`, user.id);
    } else if (b.status === "andamento" && p.status !== "andamento") {
      sqlite.prepare(`UPDATE paralegal_processos SET status = 'andamento', concluido_em = NULL WHERE id = ?`).run(p.id);
      evento(p.id, "reaberto", "Processo reaberto.", user.id);
      avancar(p.id, user.id);
    }
    sqlite.prepare(`UPDATE paralegal_processos SET atualizado_em = datetime('now') WHERE id = ?`).run(p.id);
    res.json({ ok: true });
  });

  app.delete("/api/paralegal/processos/:id", ...editar, (req, res) => {
    const user = (req as any).user;
    if (!d.podeExcluir(user)) return semPermExcluir(res);
    const p = processoDoUsuario(user, req.params.id);
    if (!p) return res.status(404).json({ error: "Processo não encontrado." });
    sqlite.exec("BEGIN");
    try {
      for (const t of ["paralegal_doc_arquivos", "paralegal_transferencias", "paralegal_documentos", "paralegal_tarefas", "paralegal_eventos", "paralegal_etapas"]) sqlite.prepare(`DELETE FROM ${t} WHERE processo_id = ?`).run(p.id);
      sqlite.prepare(`DELETE FROM paralegal_processos WHERE id = ?`).run(p.id);
      sqlite.exec("COMMIT");
    } catch (e: any) {
      sqlite.exec("ROLLBACK");
      return res.status(500).json({ error: e.message });
    }
    try { fs.rmSync(path.join(dirBase, String(p.id)), { recursive: true, force: true }); } catch { /* arquivos já fora */ }
    console.log(`[paralegal] processo ${p.id} (${p.titulo}) excluído por ${user.id}`);
    res.json({ ok: true });
  });

  // ---- Etapas ----
  function etapaDoUsuario(user: any, id: any) {
    const e = sqlite.prepare(`SELECT * FROM paralegal_etapas WHERE id = ?`).get(Number(id)) as any;
    if (!e) return null;
    const p = processoDoUsuario(user, e.processo_id);
    return p ? { e, p } : null;
  }
  app.put("/api/paralegal/etapas/:id", ...editar, (req, res) => {
    const user = (req as any).user;
    const r = etapaDoUsuario(user, req.params.id);
    if (!r) return res.status(404).json({ error: "Etapa não encontrada." });
    const b = req.body || {};
    if (b.responsavelId !== undefined) {
      const novo = b.responsavelId ? Number(b.responsavelId) : null;
      if (novo && !usuarioDoEscritorio(user.escritorioId, novo)) return res.status(400).json({ error: "Responsável inválido." });
      sqlite.prepare(`UPDATE paralegal_etapas SET responsavel_id = ? WHERE id = ?`).run(novo, r.e.id);
      evento(r.p.id, "responsavel", `Etapa "${r.e.nome}" atribuída a ${nomeUsuario(novo || r.p.responsavel_id)}.`, user.id);
      if (novo) notificar(r.p.escritorio_id, novo, user.id, `📋 *Para-Legal* — etapa atribuída a você\n\n*${r.p.titulo}*\nEmpresa: ${empresaNome(r.p.empresa_id)}\nEtapa ${r.e.ordem}: ${r.e.nome}${r.e.prazo ? `\nPrazo: ${fmtDataBr(r.e.prazo)}` : ""}\n\n${linkProcesso(r.p.id)}`);
    }
    if (b.prazo !== undefined && dataValida(b.prazo) && b.prazo !== r.e.prazo) {
      sqlite.prepare(`UPDATE paralegal_etapas SET prazo = ? WHERE id = ?`).run(b.prazo, r.e.id);
      evento(r.p.id, "prazo", `Prazo da etapa "${r.e.nome}": ${fmtDataBr(r.e.prazo) || "—"} → ${fmtDataBr(b.prazo)}.`, user.id);
    }
    res.json({ ok: true });
  });
  app.post("/api/paralegal/etapas/:id/concluir", ...postar, (req, res) => {
    const user = (req as any).user;
    const r = etapaDoUsuario(user, req.params.id);
    if (!r) return res.status(404).json({ error: "Etapa não encontrada." });
    if (r.p.status !== "andamento") return res.status(400).json({ error: "O processo não está em andamento." });
    if (r.e.status !== "andamento") return res.status(400).json({ error: "Só dá pra concluir a etapa atual." });
    const pend = pendenciasEtapa(r.e.id);
    const justificativa = txt(req.body?.justificativa, 500);
    if (pend.docs.length + pend.tarefas.length) {
      if (!justificativa || user.perfil !== "Administrador")
        return res.status(409).json({ error: "Ainda há pendências nesta etapa.", pendencias: pend });
    }
    sqlite.prepare(`UPDATE paralegal_etapas SET status = 'concluida', concluida_em = datetime('now'), concluida_por = ? WHERE id = ?`).run(user.id, r.e.id);
    evento(r.p.id, "etapa_concluida", `Etapa concluída: ${r.e.nome}.${justificativa && pend.docs.length + pend.tarefas.length ? ` Concluída com pendências — justificativa: ${justificativa}` : ""}`, user.id);
    avancar(r.p.id, user.id);
    res.json({ ok: true });
  });
  app.post("/api/paralegal/etapas/:id/reabrir", ...editar, (req, res) => {
    const user = (req as any).user;
    const r = etapaDoUsuario(user, req.params.id);
    if (!r) return res.status(404).json({ error: "Etapa não encontrada." });
    if (r.e.status !== "concluida") return res.status(400).json({ error: "A etapa não está concluída." });
    sqlite.exec("BEGIN");
    try {
      // Volta a etapa e devolve as posteriores a "pendente" (a linha do tempo guarda o histórico).
      sqlite.prepare(`UPDATE paralegal_etapas SET status = 'pendente', iniciada_em = NULL, prazo = NULL WHERE processo_id = ? AND ordem > ? AND status = 'andamento'`).run(r.p.id, r.e.ordem);
      sqlite.prepare(`UPDATE paralegal_etapas SET status = 'andamento', concluida_em = NULL, concluida_por = NULL WHERE id = ?`).run(r.e.id);
      if (r.p.status !== "andamento") sqlite.prepare(`UPDATE paralegal_processos SET status = 'andamento', concluido_em = NULL WHERE id = ?`).run(r.p.id);
      evento(r.p.id, "etapa_reaberta", `Etapa reaberta: ${r.e.nome}.`, user.id);
      sqlite.exec("COMMIT");
    } catch (e: any) {
      sqlite.exec("ROLLBACK");
      return res.status(500).json({ error: e.message });
    }
    res.json({ ok: true });
  });

  // ---- Documentos ----
  function docDoUsuario(user: any, id: any) {
    const x = sqlite.prepare(`SELECT * FROM paralegal_documentos WHERE id = ?`).get(Number(id)) as any;
    if (!x) return null;
    const p = processoDoUsuario(user, x.processo_id);
    return p ? { x, p } : null;
  }
  function salvarArquivo(processoId: number, nomeOriginal: string, buf: Buffer) {
    const dir = path.join(dirBase, String(processoId));
    fs.mkdirSync(dir, { recursive: true });
    const ext = (path.extname(nomeOriginal) || ".pdf").toLowerCase().replace(/[^.a-z0-9]/g, "").slice(0, 8);
    const arq = path.join(dir, `${Date.now()}-${crypto.randomBytes(4).toString("hex")}${ext}`);
    fs.writeFileSync(arq, buf);
    return arq;
  }
  // Lista de arquivos do documento. O arquivo "principal" (arquivo_path) que ainda não estiver na lista —
  // anexos antigos ou o contrato de locação gerado pelo sistema — entra nela na primeira leitura.
  function arquivosDoDoc(x: any): any[] {
    if (x.arquivo_path && !sqlite.prepare(`SELECT 1 FROM paralegal_doc_arquivos WHERE documento_id = ? AND arquivo_path = ?`).get(x.id, x.arquivo_path)) {
      sqlite.prepare(`INSERT INTO paralegal_doc_arquivos (documento_id, processo_id, arquivo_path, arquivo_nome, arquivo_tamanho, enviado_por, pelo_cliente, criado_em) VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`)
        .run(x.id, x.processo_id, x.arquivo_path, x.arquivo_nome, x.arquivo_tamanho, x.atualizado_por, x.enviado_pelo_cliente ? 1 : 0, x.atualizado_em);
    }
    return sqlite.prepare(`SELECT * FROM paralegal_doc_arquivos WHERE documento_id = ? ORDER BY id`).all(x.id) as any[];
  }
  // Grava os arquivos enviados no documento e marca como recebido (o último vira o principal).
  function anexarArquivos(x: any, processoId: number, files: any[], userId: number, peloCliente: boolean) {
    arquivosDoDoc(x);
    const nomes: string[] = [];
    let ultimo: any = null;
    for (const f of files) {
      const nome = d.corrigirNomeArquivo(f.originalname || "documento.pdf");
      const arq = salvarArquivo(processoId, nome, f.buffer);
      sqlite.prepare(`INSERT INTO paralegal_doc_arquivos (documento_id, processo_id, arquivo_path, arquivo_nome, arquivo_tamanho, enviado_por, pelo_cliente) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(x.id, processoId, arq, nome, f.size, userId, peloCliente ? 1 : 0);
      nomes.push(nome);
      ultimo = { arq, nome, size: f.size };
    }
    sqlite.prepare(`UPDATE paralegal_documentos SET status = 'recebido', arquivo_path = ?, arquivo_nome = ?, arquivo_tamanho = ?, atualizado_por = ?, atualizado_em = datetime('now')${peloCliente ? ", enviado_pelo_cliente = 1" : ""} WHERE id = ?`).run(ultimo.arq, ultimo.nome, ultimo.size, userId, x.id);
    return nomes;
  }
  // Depois de remover um arquivo: o mais recente que sobrou vira o principal; sem nenhum, volta a pendente.
  function reatualizarPrincipal(docId: number, userId: number) {
    const ult = sqlite.prepare(`SELECT * FROM paralegal_doc_arquivos WHERE documento_id = ? ORDER BY id DESC LIMIT 1`).get(docId) as any;
    if (ult) sqlite.prepare(`UPDATE paralegal_documentos SET arquivo_path = ?, arquivo_nome = ?, arquivo_tamanho = ?, atualizado_por = ?, atualizado_em = datetime('now') WHERE id = ?`).run(ult.arquivo_path, ult.arquivo_nome, ult.arquivo_tamanho, userId, docId);
    else sqlite.prepare(`UPDATE paralegal_documentos SET status = CASE WHEN status = 'dispensado' THEN status ELSE 'pendente' END, arquivo_path = NULL, arquivo_nome = NULL, arquivo_tamanho = NULL, enviado_pelo_cliente = 0, atualizado_por = ?, atualizado_em = datetime('now') WHERE id = ?`).run(userId, docId);
  }
  const arquivoJson = (a: any) => ({ id: a.id, nome: a.arquivo_nome, tamanho: a.arquivo_tamanho, em: a.criado_em, por: nomeUsuario(a.enviado_por), peloCliente: !!a.pelo_cliente });
  const semPermExcluir = (res: express.Response) => res.status(403).json({ error: "Só o Administrador (ou quem ele liberar em Usuários → Permissões especiais) pode excluir." });
  app.post("/api/paralegal/documentos/:id/arquivo", ...postar, upload.array("arquivo", 20), (req, res) => {
    const user = (req as any).user;
    const r = docDoUsuario(user, req.params.id);
    if (!r) return res.status(404).json({ error: "Documento não encontrado." });
    const files = ((req as any).files || []) as any[];
    if (!files.length) return res.status(400).json({ error: "Escolha o arquivo." });
    const nomes = anexarArquivos(r.x, r.p.id, files, user.id, false);
    evento(r.p.id, "documento", `${nomes.length > 1 ? `${nomes.length} arquivos anexados` : "Arquivo anexado"}: ${r.x.nome} (${nomes.join(", ")}).`, user.id);
    res.json({ ok: true, quantidade: nomes.length });
  });
  app.get("/api/paralegal/arquivos/:id", ...ver, (req, res) => {
    const user = (req as any).user;
    const a = sqlite.prepare(`SELECT * FROM paralegal_doc_arquivos WHERE id = ?`).get(Number(req.params.id)) as any;
    if (!a || !processoDoUsuario(user, a.processo_id) || !fs.existsSync(a.arquivo_path)) return res.status(404).json({ error: "Arquivo não encontrado." });
    res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(a.arquivo_nome || "documento")}`);
    res.sendFile(path.resolve(a.arquivo_path));
  });
  app.delete("/api/paralegal/arquivos/:id", ...postar, (req, res) => {
    const user = (req as any).user;
    if (!d.podeExcluir(user)) return semPermExcluir(res);
    const a = sqlite.prepare(`SELECT * FROM paralegal_doc_arquivos WHERE id = ?`).get(Number(req.params.id)) as any;
    const p = a ? processoDoUsuario(user, a.processo_id) : null;
    if (!a || !p) return res.status(404).json({ error: "Arquivo não encontrado." });
    const x = sqlite.prepare(`SELECT nome FROM paralegal_documentos WHERE id = ?`).get(a.documento_id) as any;
    sqlite.prepare(`DELETE FROM paralegal_doc_arquivos WHERE id = ?`).run(a.id);
    reatualizarPrincipal(a.documento_id, user.id);
    evento(p.id, "documento", `Arquivo excluído: ${x?.nome || "documento"} (${a.arquivo_nome || "arquivo"}).`, user.id);
    res.json({ ok: true });
  });
  app.delete("/api/paralegal/documentos/:id", ...postar, (req, res) => {
    const user = (req as any).user;
    if (!d.podeExcluir(user)) return semPermExcluir(res);
    const r = docDoUsuario(user, req.params.id);
    if (!r) return res.status(404).json({ error: "Documento não encontrado." });
    sqlite.prepare(`DELETE FROM paralegal_doc_arquivos WHERE documento_id = ?`).run(r.x.id);
    sqlite.prepare(`DELETE FROM paralegal_documentos WHERE id = ?`).run(r.x.id);
    evento(r.p.id, "documento", `Documento excluído da lista: ${r.x.nome}.`, user.id);
    res.json({ ok: true });
  });
  app.get("/api/paralegal/documentos/:id/arquivo", ...ver, (req, res) => {
    const user = (req as any).user;
    const r = docDoUsuario(user, req.params.id);
    if (!r || !r.x.arquivo_path || !fs.existsSync(r.x.arquivo_path)) return res.status(404).json({ error: "Arquivo não encontrado." });
    res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(r.x.arquivo_nome || "documento")}`);
    res.sendFile(path.resolve(r.x.arquivo_path));
  });
  app.put("/api/paralegal/documentos/:id", ...postar, (req, res) => {
    const user = (req as any).user;
    const r = docDoUsuario(user, req.params.id);
    if (!r) return res.status(404).json({ error: "Documento não encontrado." });
    const b = req.body || {};
    if (b.status === "dispensado") {
      const obs = txt(b.observacao, 500);
      if (!obs) return res.status(400).json({ error: "Diga por que o documento é dispensado." });
      sqlite.prepare(`UPDATE paralegal_documentos SET status = 'dispensado', observacao = ?, atualizado_por = ?, atualizado_em = datetime('now') WHERE id = ?`).run(obs, user.id, r.x.id);
      evento(r.p.id, "documento", `Documento dispensado: ${r.x.nome}. Motivo: ${obs}`, user.id);
    } else if (b.status === "pendente") {
      if (r.x.status === "recebido" && !d.podeExcluir(user)) return semPermExcluir(res);
      sqlite.prepare(`DELETE FROM paralegal_doc_arquivos WHERE documento_id = ?`).run(r.x.id);
      sqlite.prepare(`UPDATE paralegal_documentos SET status = 'pendente', observacao = NULL, arquivo_path = NULL, arquivo_nome = NULL, arquivo_tamanho = NULL, atualizado_por = ?, atualizado_em = datetime('now') WHERE id = ?`).run(user.id, r.x.id);
      evento(r.p.id, "documento", `Documento voltou a pendente: ${r.x.nome}.`, user.id);
    } else if (b.obrigatorio !== undefined) {
      sqlite.prepare(`UPDATE paralegal_documentos SET obrigatorio = ? WHERE id = ?`).run(b.obrigatorio ? 1 : 0, r.x.id);
    }
    res.json({ ok: true });
  });
  app.post("/api/paralegal/processos/:id/documentos", ...postar, (req, res) => {
    const user = (req as any).user;
    const p = processoDoUsuario(user, req.params.id);
    if (!p) return res.status(404).json({ error: "Processo não encontrado." });
    const b = req.body || {};
    const nome = txt(b.nome, 200);
    if (!nome) return res.status(400).json({ error: "Informe o nome do documento." });
    const etapa = b.etapaId ? (sqlite.prepare(`SELECT id FROM paralegal_etapas WHERE id = ? AND processo_id = ?`).get(Number(b.etapaId), p.id) as any) : null;
    const r = sqlite.prepare(`INSERT INTO paralegal_documentos (processo_id, etapa_id, nome, quem, obrigatorio) VALUES (?, ?, ?, ?, ?)`).run(p.id, etapa?.id || null, nome, b.quem === "escritorio" ? "escritorio" : "cliente", b.obrigatorio === false ? 0 : 1);
    evento(p.id, "documento", `Documento incluído na lista: ${nome}.`, user.id);
    res.json({ id: Number(r.lastInsertRowid) });
  });

  // ---- Tarefas ----
  app.post("/api/paralegal/processos/:id/tarefas", ...postar, (req, res) => {
    const user = (req as any).user;
    const p = processoDoUsuario(user, req.params.id);
    if (!p) return res.status(404).json({ error: "Processo não encontrado." });
    const texto = txt(req.body?.texto, 300);
    if (!texto) return res.status(400).json({ error: "Descreva a tarefa." });
    const etapa = req.body?.etapaId ? (sqlite.prepare(`SELECT id FROM paralegal_etapas WHERE id = ? AND processo_id = ?`).get(Number(req.body.etapaId), p.id) as any) : null;
    sqlite.prepare(`INSERT INTO paralegal_tarefas (processo_id, etapa_id, texto) VALUES (?, ?, ?)`).run(p.id, etapa?.id || null, texto);
    evento(p.id, "tarefa", `Tarefa incluída: ${texto}.`, user.id);
    res.json({ ok: true });
  });
  app.put("/api/paralegal/tarefas/:id", ...postar, (req, res) => {
    const user = (req as any).user;
    const t = sqlite.prepare(`SELECT * FROM paralegal_tarefas WHERE id = ?`).get(Number(req.params.id)) as any;
    if (!t || !processoDoUsuario(user, t.processo_id)) return res.status(404).json({ error: "Tarefa não encontrada." });
    const feito = !!req.body?.feito;
    sqlite.prepare(`UPDATE paralegal_tarefas SET feito = ?, feito_por = ?, feito_em = ? WHERE id = ?`).run(feito ? 1 : 0, feito ? user.id : null, feito ? new Date().toISOString().replace("T", " ").slice(0, 19) : null, t.id);
    evento(t.processo_id, "tarefa", `${feito ? "Tarefa feita" : "Tarefa desmarcada"}: ${t.texto}.`, user.id);
    res.json({ ok: true });
  });

  // ---- Comentários ----
  app.post("/api/paralegal/processos/:id/comentarios", ...postar, (req, res) => {
    const user = (req as any).user;
    const p = processoDoUsuario(user, req.params.id);
    if (!p) return res.status(404).json({ error: "Processo não encontrado." });
    const texto = txt(req.body?.texto, 4000);
    if (!texto) return res.status(400).json({ error: "Escreva o comentário." });
    evento(p.id, "comentario", texto, user.id);
    res.json({ ok: true });
  });

  // ---- Leitura de documento (CNH / IPTU) pra preencher o contrato ----
  app.post("/api/paralegal/documentos/:id/ler", ...ver, async (req, res) => {
    const user = (req as any).user;
    const r = docDoUsuario(user, req.params.id);
    if (!r || !r.x.arquivo_path || !fs.existsSync(r.x.arquivo_path)) return res.status(404).json({ error: "Anexe o arquivo primeiro." });
    if (!/\.pdf$/i.test(r.x.arquivo_path)) return res.json({ achados: {}, aviso: "Só consigo ler PDF. Digite os dados à mão." });
    let texto = "";
    try { texto = await d.obterTextoDoPdf(fs.readFileSync(r.x.arquivo_path)); } catch { /* sem texto */ }
    const achados: any = {};
    const cpf = texto.match(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/);
    if (cpf) achados.cpf = cpf[0];
    const insc = texto.match(/inscri[cç][aã]o(?:\s+imobili[aá]ria|\s+cadastral|\s+municipal)?\s*(?:n[ºo°.]*)?\s*[:\-]?\s*([0-9][0-9.\-\/ ]{4,30}[0-9])/i);
    if (insc) achados.inscricaoIptu = insc[1].trim();
    const nasc = texto.match(/(?:nascimento|data nasc\.?)[^\d]{0,20}(\d{2}\/\d{2}\/\d{4})/i);
    if (nasc) achados.nascimento = nasc[1];
    const rg = texto.match(/(?:doc\.?\s*identidade|identidade|RG)[^\dA-Z]{0,25}([0-9][0-9.\-xX]{4,15})/i);
    if (rg) achados.rg = rg[1];
    res.json({ achados, aviso: Object.keys(achados).length ? "Confira os dados lidos antes de gerar o contrato." : "Não achei os dados no arquivo (pode ser imagem). Digite à mão." });
  });

  // ---- Contrato de locação ----
  app.get("/api/paralegal/processos/:id/locacao", ...ver, (req, res) => {
    const user = (req as any).user;
    const p = processoDoUsuario(user, req.params.id);
    if (!p) return res.status(404).json({ error: "Processo não encontrado." });
    const salvo = p.locacao_json ? JSON.parse(p.locacao_json) : null;
    const dados = JSON.parse(p.dados_json || "{}");
    const emp = sqlite.prepare(`SELECT nome, cnpj, nome_representante_legal, cpf_representante_legal FROM empresas WHERE id = ?`).get(p.empresa_id) as any;
    const docsApoio = sqlite.prepare(`SELECT id, codigo, nome, arquivo_nome FROM paralegal_documentos WHERE processo_id = ? AND codigo IN ('cnh_locador','iptu_imovel') AND arquivo_path IS NOT NULL`).all(p.id);
    res.json({
      salvo,
      sugestao: {
        imovel: { logradouro: dados.logradouro || "", numero: dados.numero || "", complemento: dados.complemento || "", bairro: dados.bairro || "", cidade: dados.cidade || "", uf: dados.uf || "", cep: dados.cep || "" },
        representante: { nome: emp?.nome_representante_legal || "", cpf: emp?.cpf_representante_legal ? fmtCpfCnpj(emp.cpf_representante_legal) : "" },
        inicio: hojeBrt(),
        foro: dados.cidade ? `${dados.cidade}/${dados.uf}` : "",
      },
      empresa: { nome: emp?.nome, cnpj: emp?.cnpj ? fmtCpfCnpj(emp.cnpj) : "" },
      docsApoio,
    });
  });

  app.post("/api/paralegal/processos/:id/locacao", ...postar, async (req, res) => {
    const user = (req as any).user;
    const p = processoDoUsuario(user, req.params.id);
    if (!p) return res.status(404).json({ error: "Processo não encontrado." });
    const l = req.body || {};
    const erros: string[] = [];
    const loc = l.locador || {};
    const im = l.imovel || {};
    if (!txt(loc.nome)) erros.push("nome do proprietário (locador)");
    if (soDigitos(loc.cpf).length !== 11 && soDigitos(loc.cpf).length !== 14) erros.push("CPF/CNPJ do locador");
    if (!txt(im.logradouro) || !txt(im.cidade) || !txt(im.uf)) erros.push("endereço do imóvel");
    const valor = Number(l.valor);
    if (!(valor > 0)) erros.push("valor do aluguel");
    const prazoMeses = Math.round(Number(l.prazoMeses));
    if (!(prazoMeses >= 1 && prazoMeses <= 600)) erros.push("prazo do contrato (meses)");
    const inicio = dataValida(l.inicio);
    if (!inicio) erros.push("data de início");
    const diaVenc = Math.round(Number(l.diaVencimento));
    if (!(diaVenc >= 1 && diaVenc <= 31)) erros.push("dia do vencimento");
    if (!txt(l.representante?.nome)) erros.push("representante legal da empresa (locatária)");
    if (erros.length) return res.status(400).json({ error: "Falta preencher: " + erros.join(", ") + "." });
    if (l.garantia === "caucao" && Number(l.garantiaValor) > valor * 3 + 0.005)
      return res.status(400).json({ error: "A caução não pode passar de 3 aluguéis (art. 38, § 2º, da Lei 8.245/91)." });
    if (l.garantia === "fiador" && (!txt(l.fiador?.nome) || soDigitos(l.fiador?.cpf).length !== 11)) return res.status(400).json({ error: "Informe o nome e o CPF do fiador." });

    sqlite.prepare(`UPDATE paralegal_processos SET locacao_json = ? WHERE id = ?`).run(JSON.stringify(l), p.id);
    const emp = sqlite.prepare(`SELECT nome, cnpj FROM empresas WHERE id = ?`).get(p.empresa_id) as any;
    const fimD = new Date(inicio + "T12:00:00Z");
    fimD.setUTCMonth(fimD.getUTCMonth() + prazoMeses);
    fimD.setUTCDate(fimD.getUTCDate() - 1);
    const termino = fimD.toISOString().slice(0, 10);
    const e = escHtml;
    const enderecoImovel = [`${im.logradouro}${im.numero ? ", nº " + im.numero : ", s/nº"}`, im.complemento, im.bairro ? "bairro " + im.bairro : "", `${im.cidade}/${String(im.uf).toUpperCase()}`, im.cep ? "CEP " + im.cep : ""].filter(Boolean).join(", ");
    const qualificaPessoa = (x: any) => {
      const doc = soDigitos(x.cpf).length === 14 ? `inscrita no CNPJ sob o nº ${fmtCpfCnpj(x.cpf)}` : `inscrito(a) no CPF sob o nº ${fmtCpfCnpj(x.cpf)}`;
      return [
        `<b>${e(String(x.nome).toUpperCase())}</b>`,
        x.nacionalidade ? e(x.nacionalidade) : "brasileiro(a)",
        x.estadoCivil ? e(x.estadoCivil) : "",
        x.profissao ? e(x.profissao) : "",
        x.rg ? `portador(a) do RG/CNH nº ${e(x.rg)}${x.orgaoRg ? " " + e(x.orgaoRg) : ""}` : "",
        doc,
        x.endereco ? `residente e domiciliado(a) em ${e(x.endereco)}` : "",
      ].filter(Boolean).join(", ");
    };
    const conj = l.conjuge && txt(l.conjuge.nome) ? l.conjuge : null;
    const valorExt = d.valorPorExtenso(valor);
    const indice = txt(l.indice) || "IPCA/IBGE";
    const multaMeses = Number(l.multaRescisoriaMeses) > 0 ? Math.round(Number(l.multaRescisoriaMeses)) : 3;
    const iptuPor = l.iptuPor === "locador" ? "do LOCADOR" : "da LOCATÁRIA";
    const garantia = l.garantia || "nenhuma";
    const pagamento = txt(l.formaPagamento) || "depósito/PIX na conta indicada pelo LOCADOR";
    const foro = txt(l.foro) || `${im.cidade}/${String(im.uf).toUpperCase()}`;
    const local = txt(l.localAssinatura) || `${im.cidade}/${String(im.uf).toUpperCase()}`;
    const dataAss = dataValida(l.dataAssinatura) || hojeBrt();
    let n = 0;
    const cl = (titulo: string, corpo: string) => `<p class="clausula-titulo">CLÁUSULA ${++n}ª — ${titulo}</p>${corpo}`;
    const garantiaTxt =
      garantia === "caucao" && Number(l.garantiaValor) > 0
        ? `<p>Em garantia das obrigações deste contrato, a LOCATÁRIA entrega ao LOCADOR caução em dinheiro no valor de R$ ${fmtMoeda(Number(l.garantiaValor))} (${d.valorPorExtenso(Number(l.garantiaValor))}), limitada a 3 (três) aluguéis, a ser depositada em caderneta de poupança e devolvida, com seus rendimentos, ao final da locação, descontados eventuais débitos (art. 38, § 2º, da Lei nº 8.245/91).</p>`
        : garantia === "fiador" && txt(l.fiador?.nome)
        ? `<p>Assina este contrato como FIADOR(A) e principal pagador(a), solidariamente responsável por todas as obrigações da LOCATÁRIA até a efetiva devolução das chaves, inclusive em caso de prorrogação por prazo indeterminado, renunciando expressamente ao benefício de ordem previsto no art. 827 do Código Civil: ${qualificaPessoa(l.fiador)}.</p>`
        : garantia === "seguro"
        ? `<p>A LOCATÁRIA contratará e manterá vigente, durante toda a locação, seguro-fiança locatícia em favor do LOCADOR, apresentando a apólice em até 30 (trinta) dias da assinatura deste contrato (art. 37, III, da Lei nº 8.245/91).</p>`
        : `<p>As partes dispensam a prestação de garantia locatícia. Nessa hipótese, o LOCADOR poderá exigir o pagamento do aluguel até o sexto dia útil do mês vencido (art. 42 da Lei nº 8.245/91), prevalecendo, porém, o vencimento ajustado neste contrato.</p>`;

    const html = `
      <h1>CONTRATO DE LOCAÇÃO DE IMÓVEL NÃO RESIDENCIAL</h1>
      <p>Pelo presente instrumento particular, de um lado, ${qualificaPessoa(loc)}${conj ? `, e seu cônjuge ${qualificaPessoa(conj)}` : ""}, doravante denominado(a) simplesmente <b>LOCADOR</b>; e, de outro lado, <b>${e(String(emp.nome).toUpperCase())}</b>, pessoa jurídica de direito privado inscrita no CNPJ sob o nº ${fmtCpfCnpj(emp.cnpj)}, neste ato representada por seu(sua) administrador(a) <b>${e(String(l.representante.nome).toUpperCase())}</b>${l.representante.cpf ? `, inscrito(a) no CPF sob o nº ${e(fmtCpfCnpj(l.representante.cpf))}` : ""}, doravante denominada simplesmente <b>LOCATÁRIA</b>; têm entre si justo e contratado a presente locação, que se regerá pela Lei nº 8.245/91 e pelas cláusulas e condições seguintes:</p>
      ${cl("DO OBJETO", `<p>O LOCADOR, na qualidade de legítimo proprietário/possuidor, dá em locação à LOCATÁRIA o imóvel situado em ${e(enderecoImovel)}${txt(im.matricula) ? `, matriculado sob o nº ${e(im.matricula)}${txt(im.cartorio) ? " no " + e(im.cartorio) : ""}` : ""}${txt(im.inscricaoIptu) ? `, cadastrado na Prefeitura sob a inscrição imobiliária (IPTU) nº ${e(im.inscricaoIptu)}` : ""}${Number(im.area) > 0 ? `, com área de ${e(im.area)} m²` : ""}${txt(im.descricao) ? `, assim descrito: ${e(im.descricao)}` : ""}.</p>`)}
      ${cl("DA DESTINAÇÃO", `<p>O imóvel destina-se exclusivamente a fins não residenciais, para instalação da sede/estabelecimento da LOCATÁRIA${txt(l.atividade) ? `, no exercício da atividade de ${e(l.atividade)}` : ""}, sendo vedada a alteração da destinação sem a anuência prévia e por escrito do LOCADOR.</p><p>Parágrafo único. O LOCADOR autoriza expressamente a LOCATÁRIA a utilizar o endereço do imóvel como sede/estabelecimento perante a Junta Comercial, a Receita Federal, a Secretaria da Fazenda, a Prefeitura e demais órgãos, cabendo à LOCATÁRIA obter, às suas expensas, os alvarás e licenças necessários ao funcionamento.</p>`)}
      ${cl("DO PRAZO", `<p>A locação vigorará pelo prazo determinado de ${prazoMeses} (${d.valorPorExtenso(prazoMeses).replace(/ reais?$/, "").replace(/ e zero centavos$/, "")}) meses, com início em ${fmtDataBr(inicio)} e término em ${fmtDataBr(termino)}, data em que a LOCATÁRIA restituirá o imóvel livre e desocupado, independentemente de notificação (art. 56 da Lei nº 8.245/91).</p><p>Parágrafo único. Findo o prazo e permanecendo a LOCATÁRIA no imóvel por mais de 30 (trinta) dias sem oposição do LOCADOR, presumir-se-á prorrogada a locação por prazo indeterminado, mantidas as demais cláusulas (art. 56, parágrafo único).</p>`)}
      ${cl("DO ALUGUEL E DO PAGAMENTO", `<p>O aluguel mensal é de <b>R$ ${fmtMoeda(valor)}</b> (${e(valorExt)}), a ser pago até o dia ${diaVenc} de cada mês subsequente ao vencido, por meio de ${e(pagamento)}, valendo o comprovante de transferência como recibo.</p>`)}
      ${cl("DO REAJUSTE", `<p>O aluguel será reajustado a cada 12 (doze) meses, contados do início da locação, pela variação acumulada do ${e(indice)} no período ou, na sua extinção, pelo índice oficial que o substituir. Ocorrendo variação negativa, o aluguel será mantido.</p>`)}
      ${cl("DOS ENCARGOS", `<p>Além do aluguel, correrão por conta da LOCATÁRIA as despesas de consumo de energia elétrica, água e esgoto, gás, telefone e internet, bem como as despesas ordinárias de condomínio, se houver. O Imposto Predial e Territorial Urbano (IPTU) e a taxa de coleta de lixo ficarão a cargo <b>${iptuPor}</b>. As despesas extraordinárias de condomínio e os tributos sobre a propriedade não assumidos acima são de responsabilidade do LOCADOR (art. 22 da Lei nº 8.245/91).</p>`)}
      ${cl("DA MORA", `<p>O atraso no pagamento do aluguel ou dos encargos sujeitará a LOCATÁRIA à multa de 10% (dez por cento) sobre o valor devido, juros de mora de 1% (um por cento) ao mês e correção monetária pelo índice de reajuste deste contrato, sem prejuízo da ação de despejo por falta de pagamento.</p>`)}
      ${cl("DA CONSERVAÇÃO E DA DEVOLUÇÃO", `<p>A LOCATÁRIA declara receber o imóvel em perfeito estado de conservação e limpeza${l.vistoria ? ", conforme laudo de vistoria assinado pelas partes, que integra este contrato" : ""}, obrigando-se a mantê-lo assim e a devolvê-lo nas mesmas condições, ressalvado o desgaste natural pelo uso normal, responsabilizando-se pelos reparos dos danos que causar.</p>`)}
      ${cl("DAS BENFEITORIAS E ADAPTAÇÕES", `<p>Nenhuma obra, modificação ou benfeitoria poderá ser feita sem o consentimento prévio e por escrito do LOCADOR. As benfeitorias úteis ou voluptuárias autorizadas, bem como as adaptações para a atividade da LOCATÁRIA, incorporam-se ao imóvel sem direito a indenização ou retenção, salvo ajuste escrito em contrário (art. 35 da Lei nº 8.245/91); as que puderem ser retiradas sem dano ao imóvel poderão ser levantadas pela LOCATÁRIA ao final da locação.</p>`)}
      ${cl("DA CESSÃO E DA SUBLOCAÇÃO", `<p>É vedado à LOCATÁRIA ceder, sublocar ou emprestar o imóvel, no todo ou em parte, sem o consentimento prévio e por escrito do LOCADOR (art. 13 da Lei nº 8.245/91).</p>`)}
      ${cl("DA GARANTIA", garantiaTxt)}
      ${cl("DA RESCISÃO ANTECIPADA", `<p>Durante o prazo determinado, o LOCADOR não poderá reaver o imóvel. A LOCATÁRIA poderá devolvê-lo antes do término mediante aviso por escrito com 30 (trinta) dias de antecedência, pagando multa equivalente a ${multaMeses} (${d.valorPorExtenso(multaMeses).replace(/ reais?$/, "").replace(/ e zero centavos$/, "")}) aluguéis vigentes, reduzida proporcionalmente ao tempo de contrato já cumprido (art. 4º da Lei nº 8.245/91).</p><p>Parágrafo único. A infração de qualquer cláusula deste contrato autoriza a parte inocente a considerá-lo rescindido, sem prejuízo das perdas e danos.</p>`)}
      ${cl("DO DIREITO DE PREFERÊNCIA E DA VIGÊNCIA EM CASO DE ALIENAÇÃO", `<p>No caso de venda, promessa de venda, cessão ou dação em pagamento do imóvel, a LOCATÁRIA terá preferência para adquiri-lo em igualdade de condições com terceiros (arts. 27 a 34 da Lei nº 8.245/91). Fica convencionado que, em caso de alienação, a locação continuará em vigor até o seu término, podendo este contrato ser averbado na matrícula do imóvel para os fins do art. 8º da Lei nº 8.245/91.</p>`)}
      ${cl("DAS VISTORIAS", `<p>O LOCADOR poderá vistoriar o imóvel, por si ou por procurador, mediante combinação prévia de dia e hora com a LOCATÁRIA, bem como mostrá-lo a interessados em caso de venda.</p>`)}
      ${txt(l.clausulasExtras) ? cl("DISPOSIÇÕES ESPECIAIS", `<p>${e(l.clausulasExtras).replace(/\n/g, "<br>")}</p>`) : ""}
      ${cl("DO FORO", `<p>Fica eleito o foro da comarca de ${e(foro)} para dirimir quaisquer questões oriundas deste contrato, com renúncia a qualquer outro, por mais privilegiado que seja.</p>`)}
      <p>E, por estarem assim justas e contratadas, as partes assinam o presente instrumento em 2 (duas) vias de igual teor e forma, ou eletronicamente, na presença das testemunhas abaixo.</p>
      <p style="text-align:right; margin-top:18px;">${e(local)}, ${dataExtenso(dataAss)}.</p>
      ${[
        { rot: "LOCADOR", nome: loc.nome, doc: loc.cpf },
        ...(conj ? [{ rot: "CÔNJUGE DO LOCADOR (anuência)", nome: conj.nome, doc: conj.cpf }] : []),
        { rot: `LOCATÁRIA — ${emp.nome}, por seu(sua) administrador(a)`, nome: l.representante.nome, doc: l.representante.cpf },
        ...(garantia === "fiador" && txt(l.fiador?.nome) ? [{ rot: "FIADOR(A)", nome: l.fiador.nome, doc: l.fiador.cpf }] : []),
      ].map((a) => `<div style="margin-top:42px; page-break-inside:avoid;"><div style="border-top:1px solid #333; width:70%; margin:0 auto;"></div><p style="text-align:center; margin:2px 0;"><b>${e(String(a.nome).toUpperCase())}</b><br>${e(a.rot)}${a.doc ? ` — ${e(fmtCpfCnpj(a.doc))}` : ""}</p></div>`).join("")}
      <p style="margin-top:36px;"><b>TESTEMUNHAS:</b></p>
      <table style="border:none; width:100%; margin-top:30px;"><tr>
        ${[0, 1].map((i) => { const t = (l.testemunhas || [])[i] || {}; return `<td style="border:none; width:50%; vertical-align:top; padding:0 12px;"><div style="border-top:1px solid #333;"></div><p style="text-align:left; margin:2px 0; font-size:11.5px;">${i + 1}. ${e(t.nome || "Nome:")}<br>CPF: ${e(t.cpf ? fmtCpfCnpj(t.cpf) : "")}</p></td>`; }).join("")}
      </tr></table>`;

    let pdf: Buffer;
    try {
      pdf = await d.gerarPdfDeHtml(html, `Contrato de Locação - ${emp.nome}`);
    } catch (err: any) {
      return res.status(500).json({ error: "Não consegui gerar o PDF: " + err.message });
    }
    const nomeArq = `Contrato de Locação - ${String(emp.nome).replace(/[\\/:*?"<>|]+/g, " ").slice(0, 80)}.pdf`;
    const arq = salvarArquivo(p.id, nomeArq, pdf);
    const vinc = sqlite.prepare(`SELECT id FROM paralegal_documentos WHERE processo_id = ? AND codigo = 'vinculo_imovel' ORDER BY id LIMIT 1`).get(p.id) as any;
    if (vinc) sqlite.prepare(`UPDATE paralegal_documentos SET status = 'recebido', arquivo_path = ?, arquivo_nome = ?, arquivo_tamanho = ?, observacao = 'Gerado pelo sistema — falta coletar as assinaturas', atualizado_por = ?, atualizado_em = datetime('now') WHERE id = ?`).run(arq, nomeArq, pdf.length, user.id, vinc.id);
    else sqlite.prepare(`INSERT INTO paralegal_documentos (processo_id, codigo, nome, quem, obrigatorio, status, arquivo_path, arquivo_nome, arquivo_tamanho, observacao, atualizado_por, atualizado_em) VALUES (?, 'vinculo_imovel', ?, 'escritorio', 0, 'recebido', ?, ?, ?, 'Gerado pelo sistema — falta coletar as assinaturas', ?, datetime('now'))`).run(p.id, DOCS.vinculo_imovel.nome, arq, nomeArq, pdf.length, user.id);
    evento(p.id, "contrato", `Contrato de locação gerado: R$ ${fmtMoeda(valor)}/mês, ${prazoMeses} meses (${fmtDataBr(inicio)} a ${fmtDataBr(termino)}). Locador: ${txt(loc.nome)}.`, user.id);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(nomeArq)}`);
    res.send(pdf);
  });

  // =============================== FASE 2 ===============================
  // Documentos que o CLIENTE ainda deve na etapa atual (é o que a cobrança e o portal mostram).
  function docsPendentesCliente(processoId: number) {
    return sqlite
      .prepare(`SELECT d.id, d.nome FROM paralegal_documentos d JOIN paralegal_etapas e ON e.id = d.etapa_id AND e.status = 'andamento'
                WHERE d.processo_id = ? AND d.quem = 'cliente' AND d.obrigatorio = 1 AND d.status = 'pendente' ORDER BY d.id`)
      .all(processoId) as any[];
  }
  function textoCobranca(p: any) {
    const docs = docsPendentesCliente(p.id);
    return `Olá! Aqui é da *${nomeEscritorio(p.escritorio_id)}* 👋\n\nPara dar andamento ao processo *${p.titulo}* da empresa *${empresaNome(p.empresa_id)}*, precisamos dos seguintes documentos:\n${docs.map((x) => `• ${x.nome}`).join("\n")}\n\nVocê pode enviar por aqui mesmo ou pelo portal (menu *Para-Legal*): ${d.appUrl}\n\nObrigado!`;
  }
  async function cobrarCliente(p: any, texto: string, userId: number | null, automatico: boolean) {
    const tel = await d.enviarWhatsCliente(p.escritorio_id, p.empresa_id, texto);
    sqlite.prepare(`UPDATE paralegal_processos SET ultima_cobranca_em = datetime('now') WHERE id = ?`).run(p.id);
    evento(p.id, "cobranca", `${automatico ? "Lembrete automático" : "Cobrança"} de documentos enviada ao cliente por WhatsApp (${String(tel).replace(/\d(?=\d{4})/g, "•")}).`, userId);
  }
  app.get("/api/paralegal/processos/:id/cobranca", ...ver, (req, res) => {
    const user = (req as any).user;
    const p = processoDoUsuario(user, req.params.id);
    if (!p) return res.status(404).json({ error: "Processo não encontrado." });
    const contato = sqlite.prepare(`SELECT nome, telefone FROM empresa_contatos WHERE empresa_id = ? AND receber_whatsapp = 1 AND telefone IS NOT NULL AND telefone != '' ORDER BY id LIMIT 1`).get(p.empresa_id) as any;
    res.json({ texto: textoCobranca(p), pendentes: docsPendentesCliente(p.id).length, contato: contato ? { nome: contato.nome, telefone: String(contato.telefone).replace(/\d(?=\d{4})/g, "•") } : null });
  });
  app.post("/api/paralegal/processos/:id/cobranca", ...postar, async (req, res) => {
    const user = (req as any).user;
    const p = processoDoUsuario(user, req.params.id);
    if (!p) return res.status(404).json({ error: "Processo não encontrado." });
    const texto = txt(req.body?.texto, 3000);
    if (!texto) return res.status(400).json({ error: "Escreva a mensagem." });
    try { await cobrarCliente(p, texto, user.id, false); res.json({ ok: true }); }
    catch (e: any) { res.status(502).json({ error: "Não foi possível enviar: " + e.message }); }
  });
  // Mensagem do escritório que o CLIENTE vê no portal (diferente do comentário interno).
  app.post("/api/paralegal/processos/:id/mensagem-cliente", ...postar, (req, res) => {
    const user = (req as any).user;
    const p = processoDoUsuario(user, req.params.id);
    if (!p) return res.status(404).json({ error: "Processo não encontrado." });
    const texto = txt(req.body?.texto, 4000);
    if (!texto) return res.status(400).json({ error: "Escreva a mensagem." });
    evento(p.id, "mensagem_cliente", texto, user.id);
    res.json({ ok: true });
  });

  // ---------------------------- Portal do cliente ----------------------------
  const EVENTOS_CLIENTE = new Set(["criado", "etapa_iniciada", "etapa_concluida", "concluido", "cancelado", "reaberto", "mensagem_cliente", "cliente", "documento_cliente", "cobranca"]);
  function clientePode(user: any) {
    if (user.perfil !== "Cliente" || !d.escritorioTemFuncionalidade(user.escritorioId, "paralegal")) return false;
    return !!sqlite.prepare(`SELECT 1 FROM cliente_paginas_visiveis WHERE user_id = ? AND pagina = 'minha-paralegal'`).get(user.id);
  }
  function processoDoCliente(user: any, id: any) {
    if (!clientePode(user)) return null;
    const p = sqlite.prepare(`SELECT * FROM paralegal_processos WHERE id = ? AND escritorio_id = ?`).get(Number(id), user.escritorioId) as any;
    if (!p || !d.clienteEmpresasDoUsuario(user.id).some((e) => e.id === p.empresa_id)) return null;
    return p;
  }
  app.get("/api/paralegal/minha-empresa/processos", d.requireCliente, (req, res) => {
    const user = (req as any).user;
    if (!clientePode(user)) return res.status(403).json({ error: "Página não liberada." });
    const ids = d.clienteEmpresasDoUsuario(user.id).map((e) => e.id);
    if (!ids.length) return res.json({ itens: [] });
    const rows = sqlite.prepare(`SELECT * FROM paralegal_processos WHERE escritorio_id = ? AND empresa_id IN (${ids.map(() => "?").join(",")}) AND status != 'cancelado' ORDER BY (status = 'andamento') DESC, criado_em DESC`).all(user.escritorioId, ...ids) as any[];
    res.json({
      itens: rows.map((p) => {
        const r = resumo(p);
        return { id: r.id, titulo: r.titulo, modeloNome: r.modeloNome, empresaNome: r.empresaNome, empresaCnpj: r.empresaCnpj, status: r.status, etapaAtual: r.etapaAtual ? { nome: r.etapaAtual.nome, ordem: r.etapaAtual.ordem } : null, totalEtapas: r.totalEtapas, etapasConcluidas: r.etapasConcluidas, pendentesCliente: docsPendentesCliente(p.id).length, criadoEm: r.criadoEm, concluidoEm: r.concluidoEm };
      }),
    });
  });
  app.get("/api/paralegal/minha-empresa/processos/:id", d.requireCliente, (req, res) => {
    const user = (req as any).user;
    const p = processoDoCliente(user, req.params.id);
    if (!p) return res.status(404).json({ error: "Processo não encontrado." });
    const r = resumo(p);
    const etapas = sqlite.prepare(`SELECT id, ordem, nome, descricao, status, prazo, concluida_em FROM paralegal_etapas WHERE processo_id = ? ORDER BY ordem`).all(p.id) as any[];
    const docs = sqlite.prepare(`SELECT * FROM paralegal_documentos WHERE processo_id = ? AND (quem = 'cliente' OR status = 'recebido') ORDER BY id`).all(p.id) as any[];
    const eventos = (sqlite.prepare(`SELECT * FROM paralegal_eventos WHERE processo_id = ? ORDER BY id DESC`).all(p.id) as any[]).filter((e) => EVENTOS_CLIENTE.has(e.tipo));
    res.json({
      id: p.id, titulo: p.titulo, modeloNome: r.modeloNome, empresaNome: r.empresaNome, empresaCnpj: r.empresaCnpj, status: p.status, totalEtapas: r.totalEtapas, etapasConcluidas: r.etapasConcluidas,
      responsavelNome: r.responsavelNome,
      etapas: etapas.map((e) => ({ id: e.id, ordem: e.ordem, nome: e.nome, descricao: e.descricao, status: e.status, prazo: e.prazo, concluidaEm: e.concluida_em })),
      documentos: docs.map((x) => ({ id: x.id, etapaId: x.etapa_id, nome: x.nome, dica: x.dica, quem: x.quem, obrigatorio: !!x.obrigatorio, status: x.status, arquivoNome: x.arquivo_nome, atualizadoEm: x.atualizado_em, peloCliente: !!x.enviado_pelo_cliente, arquivos: x.status === "recebido" ? arquivosDoDoc(x).map((a) => ({ id: a.id, nome: a.arquivo_nome, em: a.criado_em })) : [] })),
      eventos: eventos.map((e) => ({ id: e.id, tipo: e.tipo, texto: e.tipo === "cobranca" ? "O escritório pediu documentos pendentes por WhatsApp." : e.texto, quem: e.tipo === "cliente" || e.tipo === "documento_cliente" ? nomeUsuario(e.user_id) || "Você" : nomeEscritorio(p.escritorio_id), em: e.criado_em })),
    });
  });
  app.post("/api/paralegal/minha-empresa/documentos/:id/arquivo", d.requireCliente, upload.array("arquivo", 20), (req, res) => {
    const user = (req as any).user;
    const x = sqlite.prepare(`SELECT * FROM paralegal_documentos WHERE id = ?`).get(Number(req.params.id)) as any;
    const p = x ? processoDoCliente(user, x.processo_id) : null;
    if (!x || !p || x.quem !== "cliente") return res.status(404).json({ error: "Documento não encontrado." });
    if (p.status !== "andamento") return res.status(400).json({ error: "Este processo já foi encerrado." });
    if (x.status === "dispensado") return res.status(400).json({ error: "O escritório dispensou este documento." });
    const files = ((req as any).files || []) as any[];
    if (!files.length) return res.status(400).json({ error: "Escolha o arquivo." });
    const nomes = anexarArquivos(x, p.id, files, user.id, true);
    evento(p.id, "documento_cliente", `Cliente enviou: ${x.nome} (${nomes.join(", ")}).`, user.id);
    const etapa = x.etapa_id ? (sqlite.prepare(`SELECT responsavel_id FROM paralegal_etapas WHERE id = ?`).get(x.etapa_id) as any) : null;
    notificar(p.escritorio_id, etapa?.responsavel_id || p.responsavel_id, null, `📎 *Para-Legal* — o cliente enviou um documento\n\n*${p.titulo}*\nEmpresa: ${empresaNome(p.empresa_id)}\nDocumento: ${x.nome}\n\n${linkProcesso(p.id)}`);
    res.json({ ok: true });
  });
  app.get("/api/paralegal/minha-empresa/documentos/:id/arquivo", d.requireCliente, (req, res) => {
    const user = (req as any).user;
    const x = sqlite.prepare(`SELECT * FROM paralegal_documentos WHERE id = ?`).get(Number(req.params.id)) as any;
    const p = x ? processoDoCliente(user, x.processo_id) : null;
    if (!x || !p || x.status !== "recebido" || !x.arquivo_path || !fs.existsSync(x.arquivo_path)) return res.status(404).json({ error: "Arquivo não encontrado." });
    res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(x.arquivo_nome || "documento")}`);
    res.sendFile(path.resolve(x.arquivo_path));
  });
  app.get("/api/paralegal/minha-empresa/arquivos/:id", d.requireCliente, (req, res) => {
    const user = (req as any).user;
    const a = sqlite.prepare(`SELECT * FROM paralegal_doc_arquivos WHERE id = ?`).get(Number(req.params.id)) as any;
    const x = a ? (sqlite.prepare(`SELECT * FROM paralegal_documentos WHERE id = ?`).get(a.documento_id) as any) : null;
    const p = x ? processoDoCliente(user, x.processo_id) : null;
    if (!a || !x || !p || x.status !== "recebido" || !fs.existsSync(a.arquivo_path)) return res.status(404).json({ error: "Arquivo não encontrado." });
    res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(a.arquivo_nome || "documento")}`);
    res.sendFile(path.resolve(a.arquivo_path));
  });
  app.post("/api/paralegal/minha-empresa/processos/:id/mensagem", d.requireCliente, (req, res) => {
    const user = (req as any).user;
    const p = processoDoCliente(user, req.params.id);
    if (!p) return res.status(404).json({ error: "Processo não encontrado." });
    const texto = txt(req.body?.texto, 4000);
    if (!texto) return res.status(400).json({ error: "Escreva a mensagem." });
    evento(p.id, "cliente", texto, user.id);
    notificar(p.escritorio_id, p.responsavel_id, null, `💬 *Para-Legal* — mensagem do cliente\n\n*${p.titulo}*\nEmpresa: ${empresaNome(p.empresa_id)}\n"${texto.slice(0, 300)}"\n\n${linkProcesso(p.id)}`);
    res.json({ ok: true });
  });

  // ---------------------------- Minuta da alteração contratual ----------------------------
  app.get("/api/paralegal/processos/:id/minuta", ...ver, (req, res) => {
    const user = (req as any).user;
    const p = processoDoUsuario(user, req.params.id);
    if (!p) return res.status(404).json({ error: "Processo não encontrado." });
    const emp = sqlite.prepare(`SELECT nome, cnpj, endereco, cidade, uf, cep, nome_representante_legal, cpf_representante_legal FROM empresas WHERE id = ?`).get(p.empresa_id) as any;
    const dados = JSON.parse(p.dados_json || "{}");
    res.json({
      salvo: p.minuta_json ? JSON.parse(p.minuta_json) : null,
      modelo: p.modelo,
      empresa: { nome: emp?.nome, cnpj: emp?.cnpj ? fmtCpfCnpj(emp.cnpj) : "", enderecoAtual: [emp?.endereco, emp?.cidade && `${emp.cidade}/${emp?.uf || ""}`, emp?.cep && `CEP ${emp.cep}`].filter(Boolean).join(", ") },
      sugestao: {
        socios: emp?.nome_representante_legal ? [{ nome: emp.nome_representante_legal, cpf: emp.cpf_representante_legal ? fmtCpfCnpj(emp.cpf_representante_legal) : "", administrador: true }] : [],
        novoEndereco: [dados.logradouro && `${dados.logradouro}${dados.numero ? ", nº " + dados.numero : ", s/nº"}`, dados.complemento, dados.bairro && `bairro ${dados.bairro}`, dados.cidade && `${dados.cidade}/${dados.uf || ""}`, dados.cep && `CEP ${dados.cep}`].filter(Boolean).join(", "),
        local: dados.cidade ? `${dados.cidade}/${dados.uf}` : emp?.cidade ? `${emp.cidade}/${emp.uf}` : "",
      },
    });
  });
  app.post("/api/paralegal/processos/:id/minuta", ...postar, async (req, res) => {
    const user = (req as any).user;
    const p = processoDoUsuario(user, req.params.id);
    if (!p) return res.status(404).json({ error: "Processo não encontrado." });
    const m = req.body || {};
    const socios = (Array.isArray(m.socios) ? m.socios : []).filter((s: any) => txt(s?.nome));
    if (!socios.length) return res.status(400).json({ error: "Informe pelo menos um sócio." });
    for (const s of socios) if (soDigitos(s.cpf).length !== 11) return res.status(400).json({ error: `CPF inválido do sócio ${txt(s.nome)}.` });
    const modelo = p.modelo;
    const e = escHtml;
    const emp = sqlite.prepare(`SELECT nome, cnpj FROM empresas WHERE id = ?`).get(p.empresa_id) as any;
    const clausulas: string[] = [];
    const exige = (cond: any, msg: string) => { if (!cond) throw Object.assign(new Error(msg), { status: 400 }); };
    const valorQuota = Number(m.valorQuota) > 0 ? Number(m.valorQuota) : 1;
    const comQuotas = socios.filter((s: any) => Number(s.quotas) > 0);
    const totalQuotas = comQuotas.reduce((a: number, s: any) => a + Math.round(Number(s.quotas)), 0);
    const tabelaQuotas = () => comQuotas.length ? `<table style="margin:6px 0 10px;"><thead><tr><th style="text-align:left;">Sócio</th><th style="text-align:right;">Quotas</th><th style="text-align:right;">Valor (R$)</th><th style="text-align:right;">%</th></tr></thead><tbody>${comQuotas.map((s: any) => `<tr><td>${e(String(s.nome).toUpperCase())}</td><td style="text-align:right;">${Math.round(Number(s.quotas)).toLocaleString("pt-BR")}</td><td style="text-align:right;">${fmtMoeda(Math.round(Number(s.quotas)) * valorQuota)}</td><td style="text-align:right;">${((Math.round(Number(s.quotas)) / totalQuotas) * 100).toLocaleString("pt-BR", { maximumFractionDigits: 2 })}%</td></tr>`).join("")}<tr><td><b>TOTAL</b></td><td style="text-align:right;"><b>${totalQuotas.toLocaleString("pt-BR")}</b></td><td style="text-align:right;"><b>${fmtMoeda(totalQuotas * valorQuota)}</b></td><td style="text-align:right;"><b>100%</b></td></tr></tbody></table>` : "";
    try {
      if (modelo === "transferencia_sede_uf" || modelo === "alteracao_endereco") {
        exige(txt(m.novoEndereco), "Informe o novo endereço da sede.");
        clausulas.push(`<p class="clausula-titulo">DA ${modelo === "transferencia_sede_uf" ? "TRANSFERÊNCIA DA SEDE" : "ALTERAÇÃO DO ENDEREÇO DA SEDE"}</p><p>A sociedade, que tinha sua sede em ${e(txt(m.enderecoAtual) || "endereço constante do último ato arquivado")}, passa a ter sua sede${modelo === "transferencia_sede_uf" ? `, por transferência para outra unidade da federação,` : ""} no seguinte endereço: <b>${e(m.novoEndereco)}</b>.</p>${modelo === "transferencia_sede_uf" ? `<p>Parágrafo único. Em razão da transferência, o presente instrumento será arquivado na Junta Comercial de origem e na do Estado de destino, para os fins de direito, ficando o foro da sociedade transferido para a comarca da nova sede.</p>` : ""}`);
      } else if (modelo === "alteracao_capital") {
        exige(Number(m.capitalNovo) > 0, "Informe o novo capital social.");
        const ant = Number(m.capitalAnterior) || 0, novo = Number(m.capitalNovo);
        exige(!comQuotas.length || Math.abs(totalQuotas * valorQuota - novo) < 0.01, "A soma das quotas dos sócios não bate com o novo capital.");
        clausulas.push(`<p class="clausula-titulo">DO CAPITAL SOCIAL</p><p>O capital social${ant ? `, que era de R$ ${fmtMoeda(ant)} (${d.valorPorExtenso(ant)}),` : ""} passa a ser de <b>R$ ${fmtMoeda(novo)}</b> (${d.valorPorExtenso(novo)}), ${novo >= ant ? `sendo o aumento integralizado ${e(txt(m.integralizacao) || "neste ato, em moeda corrente do País")}` : `reduzido ${e(txt(m.integralizacao) || "por ser excessivo em relação ao objeto da sociedade (art. 1.082, II, do Código Civil)")}`}, dividido em ${totalQuotas ? totalQuotas.toLocaleString("pt-BR") : "…"} quotas de valor nominal de R$ ${fmtMoeda(valorQuota)} cada, assim distribuídas:</p>${tabelaQuotas()}<p>Parágrafo único. A responsabilidade de cada sócio é restrita ao valor de suas quotas, mas todos respondem solidariamente pela integralização do capital social (art. 1.052 do Código Civil).</p>`);
      } else if (modelo === "alteracao_atividade") {
        exige(txt(m.novoObjeto), "Informe o novo objeto social.");
        clausulas.push(`<p class="clausula-titulo">DO OBJETO SOCIAL</p><p>O objeto social passa a ser: <b>${e(m.novoObjeto)}</b>.</p>${txt(m.cnaes) ? `<p>Parágrafo único. Atividades econômicas (CNAE): ${e(m.cnaes)}.</p>` : ""}`);
      } else if (modelo === "alteracao_nome") {
        exige(txt(m.novoNome), "Informe o novo nome empresarial.");
        clausulas.push(`<p class="clausula-titulo">DO NOME EMPRESARIAL</p><p>A sociedade passa a girar sob o nome empresarial de <b>${e(String(m.novoNome).toUpperCase())}</b>${txt(m.nomeFantasia) ? `, adotando o nome fantasia ${e(m.nomeFantasia)}` : ""}.</p>`);
      } else if (modelo === "alteracao_socios") {
        const cessoes = (Array.isArray(m.cessoes) ? m.cessoes : []).filter((c: any) => txt(c?.cedente) && txt(c?.cessionario) && Number(c?.quotas) > 0);
        exige(cessoes.length, "Informe pelo menos uma cessão de quotas (cedente, cessionário e quantidade).");
        clausulas.push(`<p class="clausula-titulo">DA CESSÃO E TRANSFERÊNCIA DE QUOTAS</p>${cessoes.map((c: any) => `<p>${e(String(c.cedente).toUpperCase())} cede e transfere ${Math.round(Number(c.quotas)).toLocaleString("pt-BR")} quotas, no valor de R$ ${fmtMoeda(Math.round(Number(c.quotas)) * valorQuota)}, a ${e(String(c.cessionario).toUpperCase())}${Number(c.valor) > 0 ? `, pelo preço de R$ ${fmtMoeda(Number(c.valor))}` : ""}, dando plena, rasa e irrevogável quitação.</p>`).join("")}${txt(m.retirantes) ? `<p>Em consequência, retira-se da sociedade ${e(m.retirantes)}, que declara nada mais ter a reclamar a qualquer título.</p>` : ""}<p>Com as cessões, o capital social fica assim distribuído:</p>${tabelaQuotas()}`);
      }
      if (txt(m.clausulaLivre)) clausulas.push(`<p class="clausula-titulo">${e(txt(m.clausulaLivreTitulo) || "DA ALTERAÇÃO")}</p><p>${e(m.clausulaLivre).replace(/\n/g, "<br>")}</p>`);
      exige(clausulas.length, "Preencha o que está sendo alterado.");
    } catch (err: any) {
      return res.status(err.status || 500).json({ error: err.message });
    }
    const admins = socios.filter((s: any) => s.administrador);
    if (txt(m.administracao) || admins.length) clausulas.push(`<p class="clausula-titulo">DA ADMINISTRAÇÃO</p><p>${txt(m.administracao) ? e(m.administracao) : `A administração da sociedade cabe ${admins.length > 1 ? "aos sócios" : "ao(à) sócio(a)"} ${admins.map((s: any) => e(String(s.nome).toUpperCase())).join(", ")}, ${admins.length > 1 ? "isoladamente" : ""} com os poderes e atribuições de administrador(a), autorizado(a) o uso do nome empresarial, vedado no entanto em atividades estranhas ao interesse social.`}</p><p>Parágrafo único. O(s) administrador(es) declara(m), sob as penas da lei, que não está(ão) impedido(s) de exercer a administração da sociedade por lei especial, ou em virtude de condenação criminal, ou por se encontrar(em) sob os efeitos dela, a pena que vede, ainda que temporariamente, o acesso a cargos públicos, ou por crime falimentar, de prevaricação, peita ou suborno, concussão, peculato, ou contra a economia popular, contra o sistema financeiro nacional, contra normas de defesa da concorrência, contra as relações de consumo, fé pública ou a propriedade (art. 1.011, § 1º, do Código Civil).</p>`);
    clausulas.push(`<p class="clausula-titulo">DA RATIFICAÇÃO</p><p>Permanecem em vigor as demais cláusulas do contrato social que não colidirem com as disposições do presente instrumento.</p>`);
    const qualif = (s: any) => [`<b>${e(String(s.nome).toUpperCase())}</b>`, txt(s.nacionalidade) || "brasileiro(a)", txt(s.estadoCivil) && e(s.estadoCivil) + (txt(s.regime) ? `, sob o regime de ${e(s.regime)}` : ""), txt(s.nascimento) && `nascido(a) em ${e(s.nascimento)}`, txt(s.profissao) && e(s.profissao), txt(s.rg) && `portador(a) do documento de identidade nº ${e(s.rg)}`, `inscrito(a) no CPF sob o nº ${fmtCpfCnpj(s.cpf)}`, txt(s.endereco) && `residente e domiciliado(a) em ${e(s.endereco)}`].filter(Boolean).join(", ");
    const local = txt(m.local) || "";
    const dataAss = dataValida(m.data) || hojeBrt();
    const html = `
      <h1>${txt(m.numeroAlteracao) ? `${e(m.numeroAlteracao)}ª ` : ""}ALTERAÇÃO CONTRATUAL DA SOCIEDADE<br>${e(String(emp.nome).toUpperCase())}<br><span style="font-size:12.5px; font-weight:normal;">CNPJ ${fmtCpfCnpj(emp.cnpj)}${txt(m.nire) ? ` — NIRE ${e(m.nire)}` : ""}</span></h1>
      <p>${socios.map(qualif).join("; ")}, únicos sócios da sociedade empresária limitada <b>${e(String(emp.nome).toUpperCase())}</b>, inscrita no CNPJ sob o nº ${fmtCpfCnpj(emp.cnpj)}${txt(m.nire) ? `, com contrato social arquivado na Junta Comercial sob o NIRE ${e(m.nire)}` : ""}${txt(m.enderecoAtual) ? `, com sede em ${e(m.enderecoAtual)}` : ""}, resolvem, de comum acordo, alterar o contrato social nos termos das cláusulas seguintes:</p>
      ${clausulas.map((c, i) => c.replace('<p class="clausula-titulo">', `<p class="clausula-titulo">CLÁUSULA ${i + 1}ª — `)).join("")}
      <p>E, por estarem assim justos e contratados, os sócios assinam o presente instrumento${txt(m.assinatura) === "fisica" ? " em via única" : " eletronicamente"}, para que produza seus efeitos legais.</p>
      <p style="text-align:right; margin-top:18px;">${e(local)}${local ? ", " : ""}${dataExtenso(dataAss)}.</p>
      ${socios.map((s: any) => `<div style="margin-top:42px; page-break-inside:avoid;"><div style="border-top:1px solid #333; width:70%; margin:0 auto;"></div><p style="text-align:center; margin:2px 0;"><b>${e(String(s.nome).toUpperCase())}</b><br>Sócio(a)${s.administrador ? " administrador(a)" : ""} — CPF ${fmtCpfCnpj(s.cpf)}</p></div>`).join("")}`;
    let pdf: Buffer;
    try { pdf = await d.gerarPdfDeHtml(html, `Alteração Contratual - ${emp.nome}`); }
    catch (err: any) { return res.status(500).json({ error: "Não consegui gerar o PDF: " + err.message }); }
    sqlite.prepare(`UPDATE paralegal_processos SET minuta_json = ? WHERE id = ?`).run(JSON.stringify(m), p.id);
    const nomeArq = `Minuta Alteração Contratual - ${String(emp.nome).replace(/[\\/:*?"<>|]+/g, " ").slice(0, 80)}.pdf`;
    const arq = salvarArquivo(p.id, nomeArq, pdf);
    const etapaAto = sqlite.prepare(`SELECT d.etapa_id FROM paralegal_documentos d WHERE d.processo_id = ? AND d.codigo = 'ato_assinado' LIMIT 1`).get(p.id) as any;
    const minuta = sqlite.prepare(`SELECT id FROM paralegal_documentos WHERE processo_id = ? AND codigo = 'minuta_alteracao'`).get(p.id) as any;
    if (minuta) sqlite.prepare(`UPDATE paralegal_documentos SET status = 'recebido', arquivo_path = ?, arquivo_nome = ?, arquivo_tamanho = ?, atualizado_por = ?, atualizado_em = datetime('now') WHERE id = ?`).run(arq, nomeArq, pdf.length, user.id, minuta.id);
    else sqlite.prepare(`INSERT INTO paralegal_documentos (processo_id, etapa_id, codigo, nome, quem, dica, obrigatorio, status, arquivo_path, arquivo_nome, arquivo_tamanho, atualizado_por, atualizado_em) VALUES (?, ?, 'minuta_alteracao', 'Minuta da alteração contratual (gerada)', 'escritorio', 'Confira com o cliente; depois de assinada, anexe em "Contrato social / alteração contratual assinado".', 0, 'recebido', ?, ?, ?, ?, datetime('now'))`).run(p.id, etapaAto?.etapa_id || null, arq, nomeArq, pdf.length, user.id);
    evento(p.id, "contrato", `Minuta da alteração contratual gerada (${socios.length} sócio(s)).`, user.id);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(nomeArq)}`);
    res.send(pdf);
  });

  // ---------------------------- Rotina: atrasos e lembretes ----------------------------
  let rotinaRodando = false;
  async function rotinaParalegal() {
    if (rotinaRodando) return;
    const agora = new Date(Date.now() - 3 * 3600_000);
    const hora = agora.getUTCHours(), dia = agora.getUTCDay();
    if (dia === 0 || dia === 6 || hora < 8 || hora >= 18) return; // só em horário comercial
    rotinaRodando = true;
    try {
      const hoje = hojeBrt();
      // 1) Etapa atrasada: avisa o responsável uma vez por dia.
      const atrasadas = sqlite.prepare(`SELECT e.*, p.escritorio_id, p.responsavel_id AS resp_proc, p.titulo, p.empresa_id FROM paralegal_etapas e JOIN paralegal_processos p ON p.id = e.processo_id
        WHERE p.status = 'andamento' AND e.status = 'andamento' AND e.prazo IS NOT NULL AND e.prazo < ? AND (e.alerta_atraso_em IS NULL OR e.alerta_atraso_em < ?)`).all(hoje, hoje) as any[];
      for (const e of atrasadas) {
        if (!d.escritorioTemFuncionalidade(e.escritorio_id, "paralegal")) continue;
        sqlite.prepare(`UPDATE paralegal_etapas SET alerta_atraso_em = ? WHERE id = ?`).run(hoje, e.id);
        notificar(e.escritorio_id, e.responsavel_id || e.resp_proc, null, `🔴 *Para-Legal* — etapa atrasada\n\n*${e.titulo}*\nEmpresa: ${empresaNome(e.empresa_id)}\nEtapa ${e.ordem}: ${e.nome}\nPrazo era ${fmtDataBr(e.prazo)}\n\n${linkProcesso(e.processo_id)}`);
      }
      // 2) Lembrete automático ao cliente (só nos processos em que o escritório ligou).
      const procs = sqlite.prepare(`SELECT * FROM paralegal_processos WHERE status = 'andamento' AND lembrete_cliente_dias > 0`).all() as any[];
      for (const p of procs) {
        if (!d.escritorioTemFuncionalidade(p.escritorio_id, "paralegal") || !docsPendentesCliente(p.id).length) continue;
        const ultima = String(p.ultima_cobranca_em || p.criado_em).slice(0, 10);
        if (somaDias(ultima, p.lembrete_cliente_dias) > hoje) continue;
        try { await cobrarCliente(p, textoCobranca(p), null, true); }
        catch (err: any) {
          sqlite.prepare(`UPDATE paralegal_processos SET ultima_cobranca_em = datetime('now') WHERE id = ?`).run(p.id); // não insiste a cada meia hora
          evento(p.id, "cobranca_erro", `Lembrete automático ao cliente não saiu: ${err.message}`, null);
        }
        await new Promise((r) => setTimeout(r, 3000));
      }
    } catch (e: any) {
      console.error("[paralegal] rotina:", e.message);
    } finally {
      rotinaRodando = false;
    }
  }
  if (!process.env.PARALEGAL_SEM_ROTINA) {
    setInterval(() => { rotinaParalegal().catch(() => {}); }, 30 * 60_000);
    setTimeout(() => { rotinaParalegal().catch(() => {}); }, 90_000);
  }
  app.post("/api/paralegal/rotina/rodar", d.blockCliente, (req, res, next) => ((req as any).user?.perfil === "SuperAdmin" ? next() : res.status(403).json({ error: "Só SuperAdmin." })), async (_req, res) => {
    await rotinaParalegal(); res.json({ ok: true });
  });

  // ---------------------------- Card do Início ----------------------------
  function cardItens(user: any) {
    if (!d.escritorioTemFuncionalidade(user.escritorioId, "paralegal")) return [];
    const rows = sqlite.prepare(`SELECT * FROM paralegal_processos WHERE escritorio_id = ? AND status = 'andamento'`).all(user.escritorioId) as any[];
    return rows
      .filter((p) => d.podeAcessarEmpresa(user, p.empresa_id))
      .map(resumo)
      .filter((r) => r.farol === "vermelho" || r.farol === "amarelo")
      .sort((a, b) => (a.farol === b.farol ? 0 : a.farol === "vermelho" ? -1 : 1))
      .map((r) => ({ id: r.id, empresaId: r.empresaId, empresaNome: r.empresaNome, titulo: r.titulo, etapa: r.etapaAtual ? `${r.etapaAtual.ordem}/${r.totalEtapas} · ${r.etapaAtual.nome}` : "", responsavel: r.etapaAtual?.responsavelNome || r.responsavelNome, farol: r.farol, motivo: r.farolMotivo, prazo: r.etapaAtual?.prazo || r.prazoFinal }));
  }
  return { cardItens };
}

export const PARALEGAL_STATUS = STATUS_PROC;
