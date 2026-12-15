import https from "https";
import tls from "tls";
import * as nfse from "./nfse";
import { ICP_BRASIL_RAIZ_V10 } from "./nfe";

/**
 * Consulta da situação de uma NF-e/NFC-e/CT-e pela chave (NFeConsultaProtocolo4 / CTeConsultaV4) no autorizador da UF
 * emitente. Quando a nota foi cancelada, a resposta traz o EVENTO oficial de cancelamento (procEventoNFe/procEventoCTe,
 * assinado e homologado) — o arquivo que o Domínio precisa importar pra marcar a nota como cancelada. O Extrato NFE só
 * informa "cancelada: sim", sem o XML do evento. Conferido ao vivo em 2026-12-15 (SVRS, NF-e 128 da Go Color).
 */
const SVRS_NFE = "https://nfe.svrs.rs.gov.br/ws/NfeConsulta/NfeConsulta4.asmx";
// Chave = código IBGE da UF. UF que não está aqui é atendida pela SVRS.
const NFE_URL: Record<string, string> = {
  "13": "https://nfe.sefaz.am.gov.br/services2/services/NfeConsulta4",
  "21": "https://www.sefazvirtual.fazenda.gov.br/NFeConsultaProtocolo4/NFeConsultaProtocolo4.asmx",
  "26": "https://nfe.sefaz.pe.gov.br/nfe-service/services/NFeConsultaProtocolo4",
  "29": "https://nfe.sefaz.ba.gov.br/webservices/NFeConsultaProtocolo4/NFeConsultaProtocolo4.asmx",
  "31": "https://nfe.fazenda.mg.gov.br/nfe2/services/NFeConsultaProtocolo4",
  "35": "https://nfe.fazenda.sp.gov.br/ws/nfeconsultaprotocolo4.asmx",
  "41": "https://nfe.sefa.pr.gov.br/nfe/NFeConsultaProtocolo4",
  "43": "https://nfe.sefazrs.rs.gov.br/ws/NfeConsulta/NfeConsulta4.asmx",
  "50": "https://nfe.sefaz.ms.gov.br/ws/NFeConsultaProtocolo4",
  "51": "https://nfe.sefaz.mt.gov.br/nfews/v2/services/NfeConsulta4",
  "52": "https://nfe.sefaz.go.gov.br/nfe/services/NFeConsultaProtocolo4",
};
const SVRS_NFCE = "https://nfce.svrs.rs.gov.br/ws/NfeConsulta/NfeConsulta4.asmx";
const NFCE_PROPRIA = new Set(["13", "31", "35", "41", "43", "50", "51", "52"]); // NFC-e em servidor próprio: ainda não atendida aqui
const SVRS_CTE = "https://cte.svrs.rs.gov.br/ws/CTeConsultaV4/CTeConsultaV4.asmx";
const SVSP_CTE = "https://nfe.fazenda.sp.gov.br/CTeWS/WS/CTeConsultaV4.asmx";
const CTE_URL: Record<string, string> = {
  "14": SVSP_CTE, "16": SVSP_CTE, "26": SVSP_CTE, "35": SVSP_CTE,
  "31": "https://cte.fazenda.mg.gov.br/cte/services/CTeConsultaV4",
  "41": "https://cte.fazenda.pr.gov.br/cte4/CTeConsultaV4",
  "50": "https://producao.cte.ms.gov.br/ws/CTeConsultaV4",
  "51": "https://cte.sefaz.mt.gov.br/ctews2/services/CTeConsultaV4",
};
function urlDaChave(chave: string): string | null {
  const uf = chave.slice(0, 2), modelo = chave.slice(20, 22);
  if (modelo === "55") return NFE_URL[uf] || SVRS_NFE;
  if (modelo === "65") return NFCE_PROPRIA.has(uf) ? null : SVRS_NFCE;
  if (modelo === "57") return CTE_URL[uf] || SVRS_CTE;
  return null;
}
export interface SituacaoNota {
  cStat: string;
  xMotivo: string;
  eventoCancelamento: string | null; // procEventoNFe/procEventoCTe completo, pronto pra gravar em arquivo
}
export async function consultarSituacao(chave: string, cert: nfse.CertificadoInfo): Promise<SituacaoNota> {
  const endereco = /^\d{44}$/.test(chave) ? urlDaChave(chave) : null;
  if (!endereco) throw new Error("Modelo/UF sem consulta de situação.");
  const cte = chave.slice(20, 22) === "57";
  const ns = cte ? "http://www.portalfiscal.inf.br/cte/wsdl/CTeConsultaV4" : "http://www.portalfiscal.inf.br/nfe/wsdl/NFeConsultaProtocolo4";
  const dados = cte
    ? `<cteDadosMsg xmlns="${ns}"><consSitCTe xmlns="http://www.portalfiscal.inf.br/cte" versao="4.00"><tpAmb>1</tpAmb><xServ>CONSULTAR</xServ><chCTe>${chave}</chCTe></consSitCTe></cteDadosMsg>`
    : `<nfeDadosMsg xmlns="${ns}"><consSitNFe xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00"><tpAmb>1</tpAmb><xServ>CONSULTAR</xServ><chNFe>${chave}</chNFe></consSitNFe></nfeDadosMsg>`;
  const envelope = `<?xml version="1.0" encoding="utf-8"?><soap12:Envelope xmlns:soap12="http://www.w3.org/2003/05/soap-envelope"><soap12:Body>${dados}</soap12:Body></soap12:Envelope>`;
  const { status, corpo } = await new Promise<{ status: number; corpo: string }>((resolve, reject) => {
    const url = new URL(endereco);
    const req = https.request(
      {
        hostname: url.hostname, path: url.pathname, method: "POST", cert: cert.certPem, key: cert.privateKeyPem, rejectUnauthorized: true,
        ca: [...tls.rootCertificates, ICP_BRASIL_RAIZ_V10], timeout: 30000,
        headers: { "Content-Type": `application/soap+xml; charset=utf-8; action="${ns}/${cte ? "cteConsultaCT" : "nfeConsultaNF"}"`, "Content-Length": String(Buffer.byteLength(envelope)) },
      },
      (res) => {
        const partes: Buffer[] = [];
        res.on("data", (c) => partes.push(c));
        res.on("end", () => resolve({ status: res.statusCode || 0, corpo: Buffer.concat(partes).toString("utf8") }));
      }
    );
    req.on("timeout", () => req.destroy(new Error("Tempo esgotado ao consultar a nota na Sefaz.")));
    req.on("error", reject);
    req.end(envelope);
  });
  if (status !== 200) throw new Error(`A Sefaz respondeu HTTP ${status} na consulta da nota.`);
  return lerRespostaSituacao(corpo, chave);
}
export function lerRespostaSituacao(corpo: string, chave: string): SituacaoNota {
  const ret = /<(?:\w+:)?retConsSit(?:NFe|CTe)[\s>][\s\S]*/.exec(corpo)?.[0];
  if (!ret) throw new Error("Resposta da Sefaz em formato inesperado na consulta da nota.");
  const tag = (x: string, n: string) => new RegExp(`<(?:\\w+:)?${n}>([^<]*)<`).exec(x)?.[1] || "";
  let evento: string | null = null;
  for (const m of ret.matchAll(/<((?:\w+:)?procEvento(NFe|CTe))(\s[^>]*)?>[\s\S]*?<\/\1>/g)) {
    const x = m[0];
    // Só o cancelamento desta nota (110111, ou 110112 = por substituição) e já homologado.
    if (!/<(?:\w+:)?tpEvento>11011[12]</.test(x) || !/<(?:\w+:)?cStat>(134|135|136|155)</.test(x) || !x.includes(chave)) continue;
    const nsDoc = m[2] === "CTe" ? "http://www.portalfiscal.inf.br/cte" : "http://www.portalfiscal.inf.br/nfe";
    const abre = `<${m[1]}${m[3] || ""}>`;
    const comNs = m[1].includes(":") || /\sxmlns=/.test(m[3] || "") ? x : x.replace(abre, `<${m[1]}${m[3] || ""} xmlns="${nsDoc}">`);
    evento = `<?xml version="1.0" encoding="UTF-8"?>${comNs}`;
  }
  return { cStat: tag(ret, "cStat"), xMotivo: tag(ret, "xMotivo"), eventoCancelamento: evento };
}
