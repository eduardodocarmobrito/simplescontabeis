// Natureza da operação pelo CFOP — regra ÚNICA usada por toda análise de compras/vendas do sistema.
// Pedido do usuário (2026-11-30): "toda e qualquer análise, sempre olhar para o CFOP, para entender qual o
// tipo de operação que está sendo feita" — simples remessa, transferência, parceria rural, diferido etc.
// não são compra nem venda e não podem inflar "compras", "receita", crédito ou o volume de um fornecedor.
//
// O CFOP tem 4 dígitos: o 1º é a direção/origem (1/2/3 entrada, 5/6/7 saída — dentro do estado, outro
// estado, exterior) e os 3 últimos a operação, que é espelhada entre entrada e saída (x101 compra/venda de
// produção, x151 transferência, x9xx remessas...). Por isso a classificação usa os 3 últimos dígitos e só
// olha a direção nos poucos códigos em que entrada e saída significam coisas diferentes (ex.: 1556 compra de
// material de uso e consumo × 5556 devolução dessa compra). Numa nota RECEBIDA o CFOP é o do EMITENTE
// (série 5/6/7) — a natureza é a mesma operação vista do outro lado.
//
// "onerosa" = há contraprestação (é compra/venda/serviço de verdade): entra em compras, receita e crédito.
// Tabela oficial de CFOP (Convênio s/nº de 1970, Ajuste SINIEF 07/01 e alterações).

export type Natureza =
  | "compra_venda" | "uso_consumo" | "ativo" | "combustivel" | "energia" | "servico" // onerosas
  | "faturamento_futuro" | "outra" // onerosas (outra = CFOP 949 sem pista na natureza da operação — conferir)
  | "devolucao" | "transferencia" | "remessa" | "parceria" | "bonificacao" | "ajuste"; // sem contraprestação

export interface Operacao { natureza: Natureza; onerosa: boolean; rotulo: string }

export const ROTULO_NATUREZA: Record<Natureza, string> = {
  compra_venda: "Compra / venda de mercadoria",
  uso_consumo: "Material de uso e consumo",
  ativo: "Ativo imobilizado",
  combustivel: "Combustível",
  energia: "Energia elétrica",
  servico: "Serviço (frete, comunicação, ISS)",
  faturamento_futuro: "Faturamento de entrega futura",
  outra: "Outra operação (CFOP 949 — conferir)",
  devolucao: "Devolução",
  transferencia: "Transferência entre estabelecimentos",
  remessa: "Remessa / retorno (depósito, industrialização, conserto, comodato, demonstração…)",
  parceria: "Parceria / integração rural",
  bonificacao: "Bonificação, doação, brinde ou amostra",
  ajuste: "Ajuste / lançamento sem mercadoria",
};
export const NATUREZA_ONEROSA: Record<Natureza, boolean> = {
  compra_venda: true, uso_consumo: true, ativo: true, combustivel: true, energia: true, servico: true, faturamento_futuro: true, outra: true,
  devolucao: false, transferencia: false, remessa: false, parceria: false, bonificacao: false, ajuste: false,
};
const op = (n: Natureza): Operacao => ({ natureza: n, onerosa: NATUREZA_ONEROSA[n], rotulo: ROTULO_NATUREZA[n] });

const sem = (s: string) => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase();

// Natureza pela descrição da operação (natOp) — só decide os CFOPs genéricos (x949 "outra") ou reforça
// casos ambíguos. Ordem importa: "RETORNO DE REMESSA PARA PARCERIA" é parceria, não remessa genérica.
export function naturezaPorTexto(natOp: string | null | undefined): Natureza | null {
  const t = sem(natOp || "");
  if (!t) return null;
  // Descrição padrão do próprio CFOP 949 ("outra saída/entrada... não especificada") não diz nada.
  if (/NAO ESPECIFICAD/.test(t)) return null;
  if (/PARCERIA|INTEGRACAO|INTEGRADO|MEACAO|MEEIRO|ARRENDAMENTO RURAL/.test(t)) return "parceria";
  if (/DEVOLU/.test(t)) return "devolucao";
  if (/TRANSFER/.test(t)) return "transferencia";
  if (/BONIFICA|DOACAO|BRINDE|AMOSTRA/.test(t)) return "bonificacao";
  if (/REMESSA|RETORNO|COMODATO|EMPRESTIMO|DEMONSTRA|CONSERTO|REPARO|DEPOSITO|ARMAZE|INDUSTRIALIZ|CONSIGNA|VASILHAME|EXPOSICAO|FEIRA|ENGORDA|PASTOREIO|PASTAGEM|CONFINAMENTO|RECRIA|LOCACAO|SIMPLES FATURAMENTO DE REMESSA/.test(t)) return "remessa";
  if (/ESTORNO|AJUSTE|COMPLEMENTO DE ICMS|CREDITO DE ICMS|BAIXA DE ESTOQUE|PERDA|ROUBO|PERECIMENTO/.test(t)) return "ajuste";
  if (/VENDA|COMPRA|AQUISICAO|FORNECIMENTO/.test(t)) return "compra_venda";
  return null;
}

// visao: de que lado da nota está a empresa analisada. Só muda o CFOP x929 (NF-e emitida sobre cupom fiscal já
// registrado em ECF/NFC-e): para o DESTINATÁRIO é o documento da compra (onerosa); para o EMITENTE repete o cupom
// (a venda já está no cupom — contar de novo dobraria a receita).
export type Visao = "destinatario" | "emitente";
export function classificarOperacao(cfop: string | number | null | undefined, natOp?: string | null, finNFe?: number | null, visao: Visao = "destinatario"): Operacao {
  if (finNFe === 4) return op("devolucao");
  if (finNFe === 3) return op("ajuste");
  const c = String(cfop ?? "").replace(/\D/g, "");
  const porTexto = naturezaPorTexto(natOp);
  if (c.length !== 4) return op(porTexto || "outra");
  const entrada = c[0] === "1" || c[0] === "2" || c[0] === "3";
  const x = Number(c.slice(1)); // 3 últimos dígitos
  const entre = (a: number, b: number) => x >= a && x <= b;
  // Compra/venda (x101-x126), com as remessas de entrega futura no meio.
  if (x === 116 || x === 117) return op("remessa"); // entrega de mercadoria já faturada antes (x922)
  if (entre(101, 126)) return op("compra_venda");
  if (entre(151, 159)) return op("transferencia");
  if (entre(201, 212)) return op("devolucao");
  if (entre(251, 258)) return op("energia");
  if (entre(301, 307) || entre(351, 360)) return op("servico"); // comunicação / transporte
  if (entre(401, 407)) return op(x === 406 ? "ativo" : x === 407 ? "uso_consumo" : "compra_venda"); // com ST
  if (x === 408 || x === 409) return op("transferencia");
  if (entre(410, 413)) return op("devolucao");
  if (x === 414 || x === 415) return op("remessa"); // consignação com ST
  if (x === 451 || x === 452) return op("parceria"); // sistema de integração (animais/insumos)
  if (x === 501 || x === 502) return op("compra_venda"); // fim específico de exportação (é venda)
  if (entre(503, 506)) return op(x === 503 || x === 506 ? "devolucao" : "remessa"); // formação de lote / retorno
  if (x === 551) return op("ativo");
  if (x === 552 || x === 557) return op("transferencia");
  if (x === 553) return op("devolucao");
  if (x === 554 || x === 555) return op("remessa"); // ativo/bem de terceiro para uso fora do estabelecimento
  if (x === 556) return op(entrada ? "uso_consumo" : "devolucao"); // 1556 compra × 5556 devolução da compra
  if (entre(601, 606)) return op("ajuste"); // transferência/ressarcimento de crédito de ICMS
  if (entre(651, 656) || x === 667) return op("combustivel");
  if (x === 657 || entre(663, 666)) return op("remessa");
  if (x === 658 || x === 659) return op("transferencia");
  if (entre(660, 662)) return op("devolucao");
  if (x === 910 || x === 911) return op("bonificacao");
  if (x === 922) return op("faturamento_futuro");
  if (x === 929) return op(visao === "emitente" ? "ajuste" : "compra_venda"); // NF-e sobre cupom fiscal (ver "visao")
  if (x === 926 || x === 927 || x === 928) return op("ajuste"); // reclassificação, baixa de estoque
  if (x === 931 || x === 932) return op("servico"); // transporte
  if (x === 933) return op("servico"); // serviço sujeito ao ISS
  if (entre(901, 934)) return op(porTexto === "parceria" ? "parceria" : "remessa"); // 901-921, 923-925, 934
  if (x === 949) return op(porTexto || "outra");
  return op(porTexto || "outra");
}

// ICMS diferido (CST 51) ou natureza "diferimento" — marca a nota (operação com imposto adiado; o ICMS não
// sai na nota). Não muda a natureza: uma venda diferida continua sendo venda.
export function icmsDiferido(cstIcms: string | null | undefined, natOp?: string | null): boolean {
  return String(cstIcms || "").replace(/\D/g, "").slice(-2) === "51" || /DIFERI/.test(sem(natOp || ""));
}

// Resumo da nota: quanto do valor é operação onerosa (pelo peso de cada item no total) e a natureza
// predominante. itens.valor = valor do item na nota (vProd − vDesc + frete/seguro/outras + ST + IPI).
export interface ResumoOperacaoNota { valorOneroso: number; natureza: Natureza; naturezas: Partial<Record<Natureza, number>>; diferido: boolean }
export function resumirOperacaoNota(itens: { cfop: string; valor: number; cstIcms?: string | null }[], natOp: string | null | undefined, finNFe: number | null | undefined, vNF: number, visao: Visao = "destinatario"): ResumoOperacaoNota {
  const naturezas: Partial<Record<Natureza, number>> = {};
  let soma = 0, somaOnerosa = 0, diferido = icmsDiferido(null, natOp);
  for (const it of itens) {
    const o = classificarOperacao(it.cfop, natOp, finNFe, visao);
    const v = Math.max(0, Number(it.valor) || 0);
    naturezas[o.natureza] = (naturezas[o.natureza] || 0) + v;
    soma += v;
    if (o.onerosa) somaOnerosa += v;
    if (icmsDiferido(it.cstIcms, null)) diferido = true;
  }
  if (!itens.length) { const o = classificarOperacao(null, natOp, finNFe, visao); naturezas[o.natureza] = vNF; return { valorOneroso: o.onerosa ? vNF : 0, natureza: o.natureza, naturezas, diferido }; }
  const fator = soma > 0 ? vNF / soma : 0;
  for (const k of Object.keys(naturezas) as Natureza[]) naturezas[k] = Math.round((naturezas[k] || 0) * fator * 100) / 100;
  const natureza = (Object.entries(naturezas).sort((a, b) => (b[1] || 0) - (a[1] || 0))[0]?.[0] || "outra") as Natureza;
  const valorOneroso = soma > 0 ? Math.round(vNF * (somaOnerosa / soma) * 100) / 100 : NATUREZA_ONEROSA[natureza] ? vNF : 0;
  return { valorOneroso, natureza, naturezas, diferido };
}
