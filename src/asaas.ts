import https from "https";

/**
 * Integração com a API do Asaas (gateway de pagamento — Pix/cartão/boleto) pra cobrança da
 * licença mensal do módulo NFS-e self-service.
 *
 * IMPORTANTE: construído a partir da documentação pública do Asaas, sem uma API key real em mãos
 * pra testar. Ao contrário do módulo nfse.ts (que foi validado exaustivamente contra o ambiente
 * real do governo), este módulo AINDA NÃO FOI TESTADO contra a API real do Asaas — é bem possível
 * que a URL base, algum nome de campo ou o formato de resposta precise de ajuste no primeiro teste
 * real, do mesmo jeito que aconteceu várias vezes com a integração do NFS-e antes de funcionar.
 * Ajuste ASAAS_BASE_URL/os campos abaixo se o primeiro teste real devolver erro de rota ou schema.
 */

const ASAAS_BASE_URL = {
  sandbox: "https://api-sandbox.asaas.com/v3",
  producao: "https://api.asaas.com/v3",
} as const;
export type AmbienteAsaas = keyof typeof ASAAS_BASE_URL;

function ambienteAtual(): AmbienteAsaas {
  return process.env.ASAAS_AMBIENTE === "producao" ? "producao" : "sandbox";
}
function apiKey(): string {
  const key = process.env.ASAAS_API_KEY || "";
  if (!key) throw new Error('ASAAS_API_KEY não configurada no .env — necessária para cobrar a licença via Asaas.');
  return key;
}

interface RespostaAsaas {
  status: number;
  ok: boolean;
  corpo: any;
}
// DUAS CONTAS: sem "cred", fala com a conta da PLATAFORMA (ASAAS_API_KEY do .env — venda de módulos do
// sistema, nada muda). Com "cred", fala com a conta DO ESCRITÓRIO (chave salva em Financeiro ›
// Configuração envio de boletos) — é por ela que saem os boletos de honorários contábeis. O ambiente
// da conta do escritório vem do prefixo da própria chave ($aact_prod_… = produção).
export interface CredAsaas { apiKey: string }
export const ambienteDaChave = (k: string): AmbienteAsaas => (/^\$aact_hmlg_/.test(k) ? "sandbox" : "producao");
function chamarAsaas(metodo: "GET" | "POST" | "PUT" | "DELETE", caminho: string, corpo?: object, cred?: CredAsaas): Promise<RespostaAsaas> {
  return new Promise((resolve, reject) => {
    const base = new URL(ASAAS_BASE_URL[cred ? ambienteDaChave(cred.apiKey) : ambienteAtual()] + caminho);
    const bodyBuffer = corpo ? Buffer.from(JSON.stringify(corpo), "utf8") : undefined;
    const req = https.request(
      {
        hostname: base.hostname,
        path: base.pathname + base.search,
        method: metodo,
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "SimplesContabeis",
          access_token: cred ? cred.apiKey : apiKey(),
          ...(bodyBuffer ? { "Content-Length": String(bodyBuffer.length) } : {}),
        },
        timeout: 20000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const texto = Buffer.concat(chunks).toString("utf8");
          let json: any = null;
          try {
            json = JSON.parse(texto);
          } catch {
            /* resposta não era JSON — json fica null, corpo cru vai em .corpo mesmo assim via texto abaixo */
          }
          resolve({ status: res.statusCode || 0, ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300, corpo: json ?? texto });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("Tempo esgotado ao conectar no Asaas.")));
    req.on("error", (e) => reject(e));
    if (bodyBuffer) req.write(bodyBuffer);
    req.end();
  });
}
function mensagemErroAsaas(resposta: RespostaAsaas): string {
  const lista = resposta.corpo?.errors;
  if (Array.isArray(lista)) return lista.map((e: any) => e.description || e.code || "").filter(Boolean).join(" | ") || `HTTP ${resposta.status}`;
  return typeof resposta.corpo === "string" ? resposta.corpo : `HTTP ${resposta.status}`;
}

// Busca um cliente Asaas já cadastrado pelo CPF/CNPJ; cria um novo se não existir. Devolve o
// customerId do Asaas (formato "cus_xxx"), pra reaproveitar nas cobranças seguintes.
export async function obterOuCriarCliente(params: { cpfCnpj: string; nome: string; email?: string | null; telefone?: string | null; semAvisoDoAsaas?: boolean }, cred?: CredAsaas): Promise<string> {
  if (!params.cpfCnpj || !params.cpfCnpj.trim()) throw new Error("CPF/CNPJ não cadastrado — preencha antes de gerar a cobrança.");
  const cpfCnpj = params.cpfCnpj.replace(/\D/g, "");
  const busca = await chamarAsaas("GET", `/customers?cpfCnpj=${cpfCnpj}`, undefined, cred);
  if (busca.ok && Array.isArray(busca.corpo?.data) && busca.corpo.data.length) return busca.corpo.data[0].id;
  const criacao = await chamarAsaas("POST", "/customers", {
    name: params.nome,
    cpfCnpj,
    email: params.email || undefined,
    mobilePhone: params.telefone ? params.telefone.replace(/\D/g, "") : undefined,
    ...(params.semAvisoDoAsaas ? { notificationDisabled: true } : {}),
  }, cred);
  if (!criacao.ok) throw new Error(`Não consegui cadastrar o cliente no Asaas: ${mensagemErroAsaas(criacao)}`);
  return criacao.corpo.id;
}

// Saldo disponível na conta (GET /finance/balance → { balance }).
export async function consultarSaldo(cred?: CredAsaas): Promise<number> {
  const r = await chamarAsaas("GET", "/finance/balance", undefined, cred);
  if (!r.ok || typeof r.corpo?.balance !== "number") throw new Error(mensagemErroAsaas(r));
  return r.corpo.balance;
}
// Extrato da conta Asaas (GET /financialTransactions): cada linha é uma entrada ou saída de saldo — cobrança
// recebida, taxa, transferência pro banco, estorno. O valor já vem com sinal (taxa e saída negativas).
export interface MovimentoAsaas { id: string; data: string; valor: number; saldo: number | null; tipo: string; descricao: string; paymentId: string | null; transferId: string | null; billId: string | null }
export async function listarExtrato(desde: string, ate: string, cred: CredAsaas): Promise<MovimentoAsaas[]> {
  const itens: MovimentoAsaas[] = [];
  for (let offset = 0; offset < 10000; offset += 100) {
    const r = await chamarAsaas("GET", `/financialTransactions?startDate=${desde}&finishDate=${ate}&limit=100&offset=${offset}&order=asc`, undefined, cred);
    if (!r.ok || !Array.isArray(r.corpo?.data)) throw new Error(mensagemErroAsaas(r));
    for (const t of r.corpo.data) {
      const valor = Number(t.value), data = String(t.date || "").slice(0, 10);
      if (!t.id || !Number.isFinite(valor) || !/^\d{4}-\d{2}-\d{2}$/.test(data)) continue;
      itens.push({ id: String(t.id), data, valor, saldo: typeof t.balance === "number" ? t.balance : null, tipo: String(t.type || ""), descricao: String(t.description || "").trim(), paymentId: t.paymentId ? String(t.paymentId) : null, transferId: t.transferId ? String(t.transferId) : null, billId: t.billId ? String(t.billId) : null });
    }
    if (!r.corpo.hasMore) break;
  }
  return itens;
}
// TRANSFERÊNCIA por chave Pix saindo da conta Asaas (POST /transfers). Devolve { ok:false } quando o Asaas RECUSA
// (resposta 4xx/5xx — nada foi criado) e LANÇA erro quando a resposta não chegou (rede/tempo esgotado): nesse caso
// não dá pra saber se a transferência foi criada, e quem chama não pode tentar de novo sozinho.
// agendadoPara = data que o Asaas tem marcada para a saída (scheduleDate). Atenção: transferência NÃO agendada também
// volta com scheduleDate (igual à data de criação) — quem chama compara com hoje pra saber se está agendada.
export interface TransferenciaAsaas { id: string; status: string; autorizada: boolean; valor: number; taxa: number; efetivadaEm: string | null; motivoFalha: string | null; comprovanteUrl: string | null; cpfCnpjDestino: string | null; agendadoPara: string | null }
const dataOuNull = (v: any): string | null => (v && /^\d{4}-\d{2}-\d{2}/.test(String(v)) ? String(v).slice(0, 10) : null);
function lerTransferencia(c: any): TransferenciaAsaas {
  return { id: String(c.id), status: String(c.status || ""), autorizada: c.authorized !== false, valor: Number(c.value) || 0, taxa: Number(c.transferFee) || 0, efetivadaEm: c.effectiveDate ? String(c.effectiveDate).slice(0, 10) : null,
    motivoFalha: c.failReason ? String(c.failReason) : null, comprovanteUrl: c.transactionReceiptUrl ? String(c.transactionReceiptUrl) : null, cpfCnpjDestino: c.bankAccount?.cpfCnpj ? String(c.bankAccount.cpfCnpj).replace(/\D/g, "") : null,
    agendadoPara: dataOuNull(c.scheduleDate) };
}
export async function criarTransferenciaPix(params: { valor: number; chave: string; tipoChave: "CPF" | "CNPJ" | "EMAIL" | "PHONE" | "EVP"; descricao: string; referencia: string; agendarPara?: string }, cred: CredAsaas): Promise<{ ok: true; transferencia: TransferenciaAsaas } | { ok: false; erro: string }> {
  const r = await chamarAsaas("POST", "/transfers", { value: params.valor, operationType: "PIX", pixAddressKey: params.chave, pixAddressKeyType: params.tipoChave, description: params.descricao.slice(0, 140), externalReference: params.referencia, ...(params.agendarPara ? { scheduleDate: params.agendarPara } : {}) }, cred);
  if (!r.ok || !r.corpo?.id) return { ok: false, erro: mensagemErroAsaas(r) };
  return { ok: true, transferencia: lerTransferencia(r.corpo) };
}
// TRANSFERÊNCIA para agência e conta (POST /transfers com bankAccount). Sem operationType, o Asaas manda por Pix
// quando o banco de destino participa do Pix e por TED quando não participa. Agendada, vai sempre como Pix (o
// agendamento só é documentado pro Pix; banco fora do Pix → o Asaas recusa e o pagamento volta pra "A enviar").
export interface ContaBancariaAsaas { banco: string; agencia: string; conta: string; digito: string; tipoConta: "CONTA_CORRENTE" | "CONTA_POUPANCA"; titular: string; cpfCnpj: string }
export async function criarTransferenciaConta(params: { valor: number; conta: ContaBancariaAsaas; descricao: string; referencia: string; agendarPara?: string }, cred: CredAsaas): Promise<{ ok: true; transferencia: TransferenciaAsaas } | { ok: false; erro: string }> {
  const c = params.conta;
  const r = await chamarAsaas("POST", "/transfers", { value: params.valor, bankAccount: { bank: { code: c.banco }, ownerName: c.titular, cpfCnpj: c.cpfCnpj, agency: c.agencia, account: c.conta, accountDigit: c.digito, bankAccountType: c.tipoConta }, description: params.descricao.slice(0, 140), externalReference: params.referencia,
    ...(params.agendarPara ? { scheduleDate: params.agendarPara, operationType: "PIX" } : {}) }, cred);
  if (!r.ok || !r.corpo?.id) return { ok: false, erro: mensagemErroAsaas(r) };
  return { ok: true, transferencia: lerTransferencia(r.corpo) };
}
// ---- Pix COPIA E COLA (QR Code) ----
// Lê o código antes de pagar (POST /pix/qrCodes/decode): quem recebe, valor, vencimento e se pode ser pago.
export interface LeituraQrPix { valor: number; podeAlterarValor: boolean; podePagar: boolean; motivo: string | null; recebedor: string; cpfCnpj: string | null; banco: string | null; vencimento: string | null; expiracao: string | null; descricao: string | null }
export async function decodificarQrPix(payload: string, cred: CredAsaas): Promise<LeituraQrPix> {
  const r = await chamarAsaas("POST", "/pix/qrCodes/decode", { payload }, cred);
  if (!r.ok || !r.corpo || typeof r.corpo !== "object") throw new Error(mensagemErroAsaas(r));
  const c = r.corpo, rc = c.receiver || {};
  return { valor: Math.round((Number(c.totalValue ?? c.value) || 0) * 100) / 100, podeAlterarValor: c.canBePaidWithDifferentValue === true, podePagar: c.canBePaid !== false, motivo: c.cannotBePaidReason ? String(c.cannotBePaidReason) : null,
    recebedor: String(rc.name || rc.tradingName || "").trim(), cpfCnpj: rc.cpfCnpj ? String(rc.cpfCnpj) : null, banco: rc.ispbName ? String(rc.ispbName) : null,
    vencimento: c.dueDate ? String(c.dueDate).slice(0, 10) : null, expiracao: c.expirationDate ? String(c.expirationDate).slice(0, 10) : null, descricao: c.description ? String(c.description) : null };
}
// Situações do Pix e do pagamento de conta traduzidas para as mesmas da transferência (DONE, FAILED, CANCELLED,
// BANK_PROCESSING, PENDING), para o resto do sistema tratar as formas de pagamento do mesmo jeito.
function lerPixTransacao(c: any): TransferenciaAsaas {
  const st = String(c.status || "");
  const status = st === "DONE" ? "DONE" : st === "REFUSED" ? "FAILED" : st === "CANCELLED" ? "CANCELLED" : st === "REQUESTED" ? "BANK_PROCESSING" : "PENDING";
  return { id: String(c.id), status, autorizada: !/AUTHORIZATION/.test(st), valor: Number(c.value) || 0, taxa: Number(c.chargedFeeValue) || 0, efetivadaEm: status === "DONE" && c.effectiveDate ? String(c.effectiveDate).slice(0, 10) : null,
    motivoFalha: c.refusalReason ? String(c.refusalReason) : null, comprovanteUrl: c.transactionReceiptUrl ? String(c.transactionReceiptUrl) : null, cpfCnpjDestino: c.externalAccount?.cpfCnpj ? String(c.externalAccount.cpfCnpj).replace(/\D/g, "") : null,
    // A resposta usa "scheduledDate" (com d); SCHEDULED = agendado.
    agendadoPara: dataOuNull(c.scheduledDate || c.scheduleDate) };
}
// Paga o código (POST /pix/qrCodes/pay). ref2 = id da transferência que o Asaas liga a este Pix (é o que aparece no extrato).
export async function pagarQrPix(params: { payload: string; valor: number; descricao: string; agendarPara?: string }, cred: CredAsaas): Promise<{ ok: true; transferencia: TransferenciaAsaas; ref2: string | null } | { ok: false; erro: string }> {
  const r = await chamarAsaas("POST", "/pix/qrCodes/pay", { qrCode: { payload: params.payload }, value: params.valor, description: params.descricao.slice(0, 140), ...(params.agendarPara ? { scheduleDate: params.agendarPara } : {}) }, cred);
  if (!r.ok || !r.corpo?.id) return { ok: false, erro: mensagemErroAsaas(r) };
  return { ok: true, transferencia: lerPixTransacao(r.corpo), ref2: r.corpo.transferId ? String(r.corpo.transferId) : null };
}
export async function consultarPixTransacao(id: string, cred: CredAsaas): Promise<TransferenciaAsaas> {
  const r = await chamarAsaas("GET", `/pix/transactions/${encodeURIComponent(id)}`, undefined, cred);
  if (!r.ok || !r.corpo?.id) throw new Error(mensagemErroAsaas(r));
  return lerPixTransacao(r.corpo);
}
// ---- BOLETO / conta de consumo pela linha digitável ----
export interface LeituraBoleto { valor: number; taxa: number; vencimento: string | null; beneficiario: string; cpfCnpj: string | null; banco: string | null; podeAlterarValor: boolean; vencido: boolean; dataMinima: string | null }
export async function simularBoleto(linha: string, cred: CredAsaas): Promise<LeituraBoleto> {
  const r = await chamarAsaas("POST", "/bill/simulate", { identificationField: linha }, cred);
  if (!r.ok || !r.corpo || typeof r.corpo !== "object") throw new Error(mensagemErroAsaas(r));
  const b = r.corpo.bankSlipInfo || {};
  return { valor: Math.round((Number(b.totalPaidValue ?? b.value) || 0) * 100) / 100, taxa: Number(r.corpo.fee) || 0, vencimento: b.dueDate ? String(b.dueDate).slice(0, 10) : null, beneficiario: String(b.beneficiaryName || b.companyName || "").trim(),
    cpfCnpj: b.beneficiaryCpfCnpj ? String(b.beneficiaryCpfCnpj) : null, banco: b.bank ? String(b.bank) : null, podeAlterarValor: b.allowChangeValue === true, vencido: b.isOverdue === true, dataMinima: r.corpo.minimumScheduleDate ? String(r.corpo.minimumScheduleDate).slice(0, 10) : null };
}
function lerBoletoPago(c: any): TransferenciaAsaas {
  const st = String(c.status || "");
  const status = st === "PAID" ? "DONE" : st === "FAILED" ? "FAILED" : st === "CANCELLED" || st === "REFUNDED" ? "CANCELLED" : st === "BANK_PROCESSING" ? "BANK_PROCESSING" : "PENDING";
  return { id: String(c.id), status, autorizada: c.awaitingCriticalActionAuthorization !== true, valor: Number(c.value) || 0, taxa: Number(c.fee) || 0, efetivadaEm: status === "DONE" && c.paymentDate ? String(c.paymentDate).slice(0, 10) : null,
    motivoFalha: Array.isArray(c.failReasons) && c.failReasons.length ? c.failReasons.map(String).join(" | ") : null, comprovanteUrl: c.transactionReceiptUrl ? String(c.transactionReceiptUrl) : null, cpfCnpjDestino: null,
    agendadoPara: dataOuNull(c.scheduleDate) };
}
// valor só vai quando o boleto aceita valor diferente (conta sem valor fixo); nos demais o Asaas usa o do próprio boleto.
// Sem agendarPara o Asaas paga na hora (na janela do dia); com ele, na data (nunca depois do vencimento do boleto).
export async function pagarBoleto(params: { linha: string; valor?: number; descricao: string; referencia: string; agendarPara?: string }, cred: CredAsaas): Promise<{ ok: true; transferencia: TransferenciaAsaas } | { ok: false; erro: string }> {
  const r = await chamarAsaas("POST", "/bill", { identificationField: params.linha, description: params.descricao.slice(0, 140), externalReference: params.referencia, ...(params.valor ? { value: params.valor } : {}), ...(params.agendarPara ? { scheduleDate: params.agendarPara } : {}) }, cred);
  if (!r.ok || !r.corpo?.id) return { ok: false, erro: mensagemErroAsaas(r) };
  return { ok: true, transferencia: lerBoletoPago(r.corpo) };
}
export async function consultarBoleto(id: string, cred: CredAsaas): Promise<TransferenciaAsaas> {
  const r = await chamarAsaas("GET", `/bill/${encodeURIComponent(id)}`, undefined, cred);
  if (!r.ok || !r.corpo?.id) throw new Error(mensagemErroAsaas(r));
  return lerBoletoPago(r.corpo);
}
export async function consultarTransferencia(id: string, cred: CredAsaas): Promise<TransferenciaAsaas> {
  const r = await chamarAsaas("GET", `/transfers/${encodeURIComponent(id)}`, undefined, cred);
  if (!r.ok || !r.corpo?.id) throw new Error(mensagemErroAsaas(r));
  return lerTransferencia(r.corpo);
}
// ---- CANCELAR o que ainda não saiu (agendado) ----
// Transferência: DELETE /transfers/{id}/cancel. Pagamento de conta: POST /bill/{id}/cancel. Pix de QR Code agendado:
// POST /pix/transactions/{id}/cancel. Recarga: POST /mobilePhoneRecharges/{id}/cancel. { ok:false } = o Asaas recusou
// (já saiu, já está no banco...); erro de rede LANÇA (não dá pra saber se cancelou).
export async function cancelarNoAsaas(forma: string, id: string, cred: CredAsaas): Promise<{ ok: true } | { ok: false; erro: string }> {
  const e = encodeURIComponent(id);
  const r = forma === "boleto" ? await chamarAsaas("POST", `/bill/${e}/cancel`, {}, cred)
    : forma === "pix_qr" ? await chamarAsaas("POST", `/pix/transactions/${e}/cancel`, {}, cred)
    : forma === "recarga" ? await chamarAsaas("POST", `/mobilePhoneRecharges/${e}/cancel`, {}, cred)
    : await chamarAsaas("DELETE", `/transfers/${e}/cancel`, undefined, cred);
  return r.ok ? { ok: true } : { ok: false, erro: mensagemErroAsaas(r) };
}
// ---- RECARGA DE CELULAR ----
// Operadora do número e os valores que ela aceita (GET /mobilePhoneRecharges/{telefone}/provider).
export interface OperadoraRecarga { operadora: string; valores: { nome: string; descricao: string; bonus: string; min: number | null; max: number | null }[] }
export async function consultarOperadoraRecarga(telefone: string, cred: CredAsaas): Promise<OperadoraRecarga> {
  const r = await chamarAsaas("GET", `/mobilePhoneRecharges/${encodeURIComponent(telefone)}/provider`, undefined, cred);
  if (!r.ok || !r.corpo || typeof r.corpo !== "object") throw new Error(mensagemErroAsaas(r));
  const num = (v: any) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
  return { operadora: String(r.corpo.name || "").trim(), valores: (Array.isArray(r.corpo.values) ? r.corpo.values : []).map((v: any) => ({ nome: String(v?.name || "").trim(), descricao: String(v?.description || "").trim(), bonus: String(v?.bonus || "").trim(), min: num(v?.minValue), max: num(v?.maxValue) })) };
}
// Situações da recarga traduzidas pras da transferência: CONFIRMED = feita; REFUNDED = estornada (não aconteceu).
function lerRecarga(c: any): TransferenciaAsaas {
  const st = String(c.status || "");
  const status = st === "CONFIRMED" ? "DONE" : st === "CANCELLED" ? "CANCELLED" : st === "REFUNDED" ? "FAILED" : "PENDING";
  return { id: String(c.id), status, autorizada: st !== "WAITING_CRITICAL_ACTION", valor: Number(c.value) || 0, taxa: 0, efetivadaEm: status === "DONE" ? new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10) : null,
    motivoFalha: st === "REFUNDED" ? "A recarga foi estornada pela operadora (o valor voltou para o saldo)." : null, comprovanteUrl: null, cpfCnpjDestino: null, agendadoPara: null };
}
export async function fazerRecarga(params: { valor: number; telefone: string }, cred: CredAsaas): Promise<{ ok: true; transferencia: TransferenciaAsaas } | { ok: false; erro: string }> {
  const r = await chamarAsaas("POST", "/mobilePhoneRecharges", { value: params.valor, phoneNumber: params.telefone }, cred);
  if (!r.ok || !r.corpo?.id) return { ok: false, erro: mensagemErroAsaas(r) };
  return { ok: true, transferencia: lerRecarga(r.corpo) };
}
export async function consultarRecarga(id: string, cred: CredAsaas): Promise<TransferenciaAsaas> {
  const r = await chamarAsaas("GET", `/mobilePhoneRecharges/${encodeURIComponent(id)}`, undefined, cred);
  if (!r.ok || !r.corpo?.id) throw new Error(mensagemErroAsaas(r));
  return lerRecarga(r.corpo);
}
export interface CobrancaAsaas {
  id: string;
  status: string;
  invoiceUrl: string | null;
  bankSlipUrl: string | null;
}
// Cria a cobrança com billingType "UNDEFINED": a fatura hospedada (invoiceUrl) passa a oferecer as
// TRÊS formas (Pix, boleto e cartão) e o boleto fica disponível via bankSlipUrl/identificationField.
// O QR code Pix continua acessível imediatamente via GET /payments/{id}/pixQrCode (Asaas gera o Pix
// para qualquer cobrança que aceite Pix, UNDEFINED incluído) — o server ainda tenta algumas vezes.
export async function criarCobranca(params: { customerId: string; valor: number; vencimento: string; descricao: string; forma?: "UNDEFINED" | "BOLETO" | "PIX"; multaPercentual?: number; jurosPercentualMes?: number; referencia?: string }, cred?: CredAsaas): Promise<CobrancaAsaas> {
  const r = await chamarAsaas("POST", "/payments", {
    customer: params.customerId,
    billingType: params.forma || "UNDEFINED",
    value: params.valor,
    dueDate: params.vencimento,
    description: params.descricao,
    ...(params.referencia ? { externalReference: params.referencia } : {}),
    ...(params.multaPercentual ? { fine: { value: params.multaPercentual, type: "PERCENTAGE" } } : {}),
    ...(params.jurosPercentualMes ? { interest: { value: params.jurosPercentualMes } } : {}),
  }, cred);
  if (!r.ok) throw new Error(`Não consegui gerar a cobrança no Asaas: ${mensagemErroAsaas(r)}`);
  return { id: r.corpo.id, status: r.corpo.status, invoiceUrl: r.corpo.invoiceUrl || null, bankSlipUrl: r.corpo.bankSlipUrl || null };
}
// Boleto da cobrança: URL do PDF (bankSlipUrl) + linha digitável/código de barras (identificationField).
export interface BoletoAsaas { bankSlipUrl: string | null; linhaDigitavel: string | null; codigoBarras: string | null; }
export async function obterBoleto(paymentId: string, cred?: CredAsaas): Promise<BoletoAsaas> {
  const pg = await chamarAsaas("GET", `/payments/${encodeURIComponent(paymentId)}`, undefined, cred);
  const bankSlipUrl = pg.ok ? pg.corpo?.bankSlipUrl || null : null;
  const idf = await chamarAsaas("GET", `/payments/${encodeURIComponent(paymentId)}/identificationField`, undefined, cred);
  const linhaDigitavel = idf.ok ? idf.corpo?.identificationField || null : null;
  const codigoBarras = idf.ok ? idf.corpo?.barCode || null : null;
  if (!bankSlipUrl && !linhaDigitavel) throw new Error(`Não consegui obter o boleto: ${mensagemErroAsaas(idf.ok ? pg : idf)}`);
  return { bankSlipUrl, linhaDigitavel, codigoBarras };
}

export interface PixQrCode {
  payload: string; // código copia-e-cola
  imagemBase64: string; // PNG em base64, pronto pra <img src="data:image/png;base64,...">
}
export async function obterQrCodePix(paymentId: string): Promise<PixQrCode> {
  const r = await chamarAsaas("GET", `/payments/${paymentId}/pixQrCode`);
  if (!r.ok) throw new Error(`Não consegui obter o QR code Pix: ${mensagemErroAsaas(r)}`);
  return { payload: r.corpo.payload, imagemBase64: r.corpo.encodedImage };
}

export async function consultarCobranca(paymentId: string, cred?: CredAsaas): Promise<{ status: string; dataPagamento: string | null; forma: string | null; removida: boolean }> {
  const r = await chamarAsaas("GET", `/payments/${paymentId}`, undefined, cred);
  if (!r.ok) throw new Error(`Não consegui consultar a cobrança no Asaas: ${mensagemErroAsaas(r)}`);
  return { status: r.corpo.status, dataPagamento: r.corpo.paymentDate || r.corpo.clientPaymentDate || null, forma: r.corpo.billingType || null, removida: !!r.corpo.deleted };
}

// ---------------- Conta do escritório (honorários contábeis) ----------------
// Dados cadastrais da conta dona da chave — serve pra validar a chave e mostrar de quem é a conta.
export async function contaInfo(cred: CredAsaas): Promise<{ nome: string; cpfCnpj: string; email: string | null; status: string }> {
  const r = await chamarAsaas("GET", "/myAccount/commercialInfo", undefined, cred);
  if (!r.ok) throw new Error(r.status === 401 ? "O Asaas recusou a chave de API (inválida, desabilitada ou expirada)." : `Não consegui validar a chave no Asaas: ${mensagemErroAsaas(r)}`);
  return { nome: r.corpo.companyName || r.corpo.name || "", cpfCnpj: String(r.corpo.cpfCnpj || ""), email: r.corpo.email || null, status: String(r.corpo.status || "") };
}
// Remove (cancela) uma cobrança ainda não paga.
export async function cancelarCobranca(paymentId: string, cred?: CredAsaas): Promise<void> {
  const r = await chamarAsaas("DELETE", `/payments/${encodeURIComponent(paymentId)}`, undefined, cred);
  if (!r.ok && r.status !== 404) throw new Error(`Não consegui cancelar a cobrança no Asaas: ${mensagemErroAsaas(r)}`);
}
// Recebido por fora (dinheiro, transferência direta): dá baixa na cobrança sem avisar o cliente e sem tarifa.
export async function receberEmDinheiro(paymentId: string, valor: number, data: string, cred?: CredAsaas): Promise<void> {
  const r = await chamarAsaas("POST", `/payments/${encodeURIComponent(paymentId)}/receiveInCash`, { paymentDate: data, value: valor, notifyCustomer: false }, cred);
  if (!r.ok) throw new Error(`Não consegui dar baixa na cobrança no Asaas: ${mensagemErroAsaas(r)}`);
}
// PDF do boleto (bankSlipUrl é um endereço público do Asaas que devolve o PDF).
export async function baixarPdfBoleto(url: string): Promise<Buffer> {
  if (!/^https:\/\/([a-z0-9-]+\.)*asaas\.com\//i.test(url)) throw new Error("Endereço do boleto fora do Asaas.");
  const r = await fetch(url, { redirect: "follow", headers: { "User-Agent": "SimplesContabeis" }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`O Asaas não entregou o PDF do boleto (HTTP ${r.status}).`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.subarray(0, 5).toString("latin1") !== "%PDF-") throw new Error("O Asaas devolveu algo que não é o PDF do boleto.");
  return buf;
}
// ---- NEGATIVAÇÃO / PROTESTO (Serasa via Asaas — /paymentDunnings) ----
// Só cobrança VENCIDA e não paga. Simula antes (o Asaas diz se pode e quanto cobra) e só então pede.
export async function simularNegativacao(paymentId: string, cred: CredAsaas): Promise<{ permitido: boolean; motivo: string | null; taxa: number | null }> {
  const r = await chamarAsaas("POST", `/paymentDunnings/simulate`, { payment: paymentId }, cred);
  if (!r.ok) return { permitido: false, motivo: mensagemErroAsaas(r), taxa: null };
  const sims = Array.isArray(r.corpo?.typeSimulations) ? r.corpo.typeSimulations : [];
  const s = sims.find((x: any) => x.type === "CREDIT_BUREAU") || sims[0];
  if (!s) return { permitido: false, motivo: "O Asaas não liberou negativação para esta cobrança.", taxa: null };
  return { permitido: s.isAllowed !== false, motivo: s.notAllowedReason ? String(s.notAllowedReason) : null, taxa: s.feeValue != null ? Number(s.feeValue) : null };
}
export async function solicitarNegativacao(p: { paymentId: string; descricao: string; nome: string; cpfCnpj: string; telefone: string; cep: string; endereco: string; numero: string; bairro: string }, cred: CredAsaas): Promise<{ id: string; status: string }> {
  const r = await chamarAsaas("POST", "/paymentDunnings", {
    payment: p.paymentId, type: "CREDIT_BUREAU", description: p.descricao.slice(0, 250),
    customerName: p.nome, customerCpfCnpj: p.cpfCnpj.replace(/\D/g, ""), customerPrimaryPhone: p.telefone.replace(/\D/g, ""),
    customerPostalCode: p.cep.replace(/\D/g, ""), customerAddress: p.endereco, customerAddressNumber: p.numero || "S/N", customerProvince: p.bairro,
  }, cred);
  if (!r.ok || !r.corpo?.id) throw new Error(`O Asaas recusou a negativação: ${mensagemErroAsaas(r)}`);
  return { id: String(r.corpo.id), status: String(r.corpo.status || "") };
}
export async function consultarNegativacao(id: string, cred: CredAsaas): Promise<string> {
  const r = await chamarAsaas("GET", `/paymentDunnings/${encodeURIComponent(id)}`, undefined, cred);
  if (!r.ok) throw new Error(mensagemErroAsaas(r));
  return String(r.corpo?.status || "");
}
export async function cancelarNegativacao(id: string, cred: CredAsaas): Promise<void> {
  const r = await chamarAsaas("POST", `/paymentDunnings/${encodeURIComponent(id)}/cancel`, {}, cred);
  if (!r.ok) throw new Error(`Não consegui cancelar a negativação: ${mensagemErroAsaas(r)}`);
}
// Aviso de pagamento (webhook) da conta do escritório: cria se ainda não existir um apontando pra esta URL.
const EVENTOS_WEBHOOK_HONORARIOS = ["PAYMENT_CONFIRMED", "PAYMENT_RECEIVED", "PAYMENT_OVERDUE", "PAYMENT_DELETED", "PAYMENT_RESTORED", "PAYMENT_REFUNDED", "PAYMENT_UPDATED"];
export async function garantirWebhook(params: { url: string; token: string; email: string; nome: string }, cred: CredAsaas): Promise<string> {
  const lista = await chamarAsaas("GET", "/webhooks?limit=100", undefined, cred);
  const existente = lista.ok && Array.isArray(lista.corpo?.data) ? lista.corpo.data.find((w: any) => w.url === params.url) : null;
  const corpo = { name: params.nome, url: params.url, email: params.email, enabled: true, interrupted: false, apiVersion: 3, authToken: params.token, sendType: "SEQUENTIALLY", events: EVENTOS_WEBHOOK_HONORARIOS };
  const r = existente ? await chamarAsaas("PUT", `/webhooks/${existente.id}`, corpo, cred) : await chamarAsaas("POST", "/webhooks", corpo, cred);
  if (!r.ok) throw new Error(mensagemErroAsaas(r));
  return String(r.corpo.id || existente?.id || "");
}
