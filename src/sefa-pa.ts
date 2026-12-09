// Consulta de obrigações em aberto na SEFA-PA (Portal de Serviços › "Consulta de Débitos") — a mesma
// fonte do PDF "Consulta de Débitos / Obrigações Acessórias". Restrições do portal, validadas ao vivo
// em 2026-11-28: só responde a IP do Brasil e a navegador de verdade (por isso Playwright + SEFA_PROXY,
// o túnel SOCKS do serviço systemd "sefa-tunel" da VPS); o login por certificado A1 não tem CAPTCHA;
// cada certificado só enxerga os estabelecimentos do próprio CNPJ; e poucos logins seguidos fazem o
// portal bloquear o IP com "410 Gone" — daí carregar só documento + API e nunca consultar em rajada.
import crypto from "crypto";

const HOST = "app.sefa.pa.gov.br";
const ORIGEM = `https://${HOST}`;
const SERVICO = `${ORIGEM}/consulta-todas-obrigacoes/#/consulta`;
const API = "/consulta-todas-obrigacoes-api/api";

// Portal fora do ar, inalcançável ou bloqueando o IP: não é problema da empresa consultada.
export class SefaPaIndisponivel extends Error {
  constructor(mensagem: string, public bloqueio = false) {
    super(mensagem);
  }
}

export type AcessoriaSefaPa = { cnpj: string; inscricao: string | null; codigo: string; nome: string; competencia: string | null; situacao: string | null };
// Obrigação principal em aberto (dívida ativa, IPVA, ICMS...). Valores em reais; vencimento em AAAA-MM-DD (Brasília).
export type DebitoSefaPa = {
  cnpj: string; // CNPJ, ou o CPF quando a obrigação é de pessoa física (produtor rural)
  inscricao?: string | null; // IE do estabelecimento, quando o portal informa (separa as fazendas do mesmo CPF)
  codigoImposto: number | null;
  conta: string;
  cda: string | null;
  documento: string | null;
  placa: string | null;
  competencia: string | null;
  vencimento: string | null;
  codigoSituacao: number | null;
  situacaoPortal: string | null;
  valorOriginal: number;
  valorAtualizado: number;
  execucao: boolean;
  judicial: boolean;
  protestado: boolean;
};
// Extrato Fiscal (Portal › "Procedimentos Fiscais / Autorregularização / Extrato Fiscal do Simples
// Nacional"): a SEFA cruza as notas emitidas (DF-e), os recebimentos em cartão/Pix (DIMP) e o faturamento
// declarado no PGDAS. `anos` é a lista dos últimos 5 anos como o portal devolve; `detalhes` traz, só dos
// anos inconsistentes, os meses e o PDF "Extrato Mensal Detalhado". Endereços lidos do próprio aplicativo
// do portal (extratoFiscalSimplesNacionalService.js) em 2026-12-02.
export type ExtratoFiscalSefaPa = {
  cnpjBase: string;
  anos: any[];
  detalhes: { ano: string; meses: any[]; pdfBase64: string | null }[];
  erro: string | null;
};
export type ConsultaSefaPa = {
  login: string;
  cnpjsVinculados: string[];
  // CPFs que o login enxerga (o do próprio titular e os de quem ele representa) — produtor rural tem a
  // inscrição estadual no CPF; as obrigações vêm de /obrigacoes/cpf, com `cnpj` = o CPF.
  cpfsVinculados?: string[];
  erroCpf?: string | null;
  acessorias: AcessoriaSefaPa[];
  debitos: DebitoSefaPa[];
  extratoFiscal?: ExtratoFiscalSefaPa[];
  procedimentos?: ProcedimentoSefaPa[];
};
// Autorregularização (malha fiscal com prazo pra regularizar antes do auto) e AINF (auto de infração)
// de um estabelecimento. `processos` e `ainfs` vão como o portal devolve.
export type ProcedimentoSefaPa = {
  cnpj: string; inscricao: string;
  autorregEmAndamento: number; autorregConcluidos: number; processos: any[];
  ainfPendentes: number; ainfValor: number; ainfs: any[];
  erro: string | null;
};
export const anoDoExtrato = (item: any): string => (/^(20\d{2})/.exec(String(item?.ano ?? item?.referencia ?? item?.anoReferencia ?? "")) || [])[1] || "";
export const extratoInconsistente = (item: any): boolean => /inconsist/i.test(String(item?.status ?? item?.situacao ?? ""));

const soDigitos = (v: any) => String(v ?? "").replace(/\D/g, "");

export async function abrirNavegadorSefaPa(): Promise<any> {
  const { chromium } = require("playwright");
  const proxy = (process.env.SEFA_PROXY || "").trim();
  return chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"], ...(proxy ? { proxy: { server: proxy } } : {}) });
}

// Mesma regra do portal: situação 1-3 vira VENCIDO/A VENCER pela data de vencimento; o resto tem nome fixo.
export function rotuloSituacaoDebito(codigo: number | null, vencimentoIso: string | null, hojeIso: string, textoPortal: string | null): string {
  if (codigo === 1 || codigo === 2 || codigo === 3) return vencimentoIso ? (vencimentoIso > hojeIso ? "A VENCER" : "VENCIDO") : String(textoPortal || "VENCIDO").toUpperCase();
  if (codigo === 4) return "SUSPENSO";
  if (codigo === 5) return "AGUARDANDO PRAZO";
  if (codigo === 6) return "AGUARDANDO ACEITAÇÃO";
  if (codigo === 7) return "AGUARDANDO CONCILIAÇÃO";
  if (codigo === 8) return "A VENCER";
  return String(textoPortal || "—").toUpperCase();
}

function competenciaDe(a: any): string | null {
  const p = String(a?.periodo ?? "");
  if (/^20\d{2}(0[1-9]|1[0-2])$/.test(p)) return p;
  const m = /^(0[1-9]|1[0-2])\/(20\d{2})$/.exec(String(a?.periodoFormatado ?? "").trim());
  return m ? `${m[2]}${m[1]}` : null;
}

function statusIndisponivel(status: number, onde: string): SefaPaIndisponivel {
  const bloqueio = status === 410 || status === 429 || status === 403;
  return new SefaPaIndisponivel(`Portal da SEFA-PA respondeu ${status} ${onde}${bloqueio ? " — bloqueio temporário por excesso de acessos" : ""}.`, bloqueio);
}

// Entra no portal com o certificado informado e devolve as obrigações em aberto de todos os
// estabelecimentos que ele enxerga. Reaproveita um browser já aberto ou abre/fecha um só pra esta chamada.
export async function consultarObrigacoesSefaPa(cert: { privateKeyPem: string; certPem: string }, browserExterno?: any): Promise<ConsultaSefaPa> {
  const browser = browserExterno || (await abrirNavegadorSefaPa());
  const ctx = await browser.newContext({ locale: "pt-BR" });
  try {
    const page = await ctx.newPage();
    page.setDefaultTimeout(45000);
    await page.route("**/*", (r: any) => {
      const req = r.request();
      const tipo = req.resourceType();
      return new URL(req.url()).hostname === HOST && (tipo === "document" || tipo === "fetch" || tipo === "xhr") ? r.continue() : r.abort();
    });

    let resp: any;
    try {
      resp = await page.goto(`${ORIGEM}/pservicos/autenticacao?servico=${Buffer.from(SERVICO).toString("base64")}`, { waitUntil: "domcontentloaded", timeout: 60000 });
    } catch (e: any) {
      throw new SefaPaIndisponivel(`Portal da SEFA-PA não respondeu (${String(e.message).split("\n")[0].slice(0, 120)}).`);
    }
    if (!resp || resp.status() !== 200) throw statusIndisponivel(resp ? resp.status() : 0, "na tela de login");
    if (!(await page.evaluate(() => !!document.querySelector("#formulario input[name=assinatura]")))) {
      throw new SefaPaIndisponivel("A tela de login da SEFA-PA veio sem o formulário de certificado digital.");
    }

    const d: { s: number; t: string } = await page.evaluate(async () => {
      try {
        const x = await fetch("/pservicos/certificado/desafio?_=" + Date.now(), { credentials: "include", headers: { Accept: "application/json", "X-Requested-With": "XMLHttpRequest" } });
        return { s: x.status, t: await x.text() };
      } catch (e) {
        return { s: 0, t: String(e) };
      }
    });
    if (d.s !== 200) throw statusIndisponivel(d.s, "ao pedir o desafio do login");
    const desafio = String(JSON.parse(d.t).desafio || "");
    if (!desafio) throw new SefaPaIndisponivel("A SEFA-PA não devolveu o desafio do login por certificado.");
    // O mesmo que o plugin de certificado (Lacuna Web PKI) faz no navegador: assina os bytes do desafio.
    const assinatura = crypto.sign("RSA-SHA256", Buffer.from(desafio, "base64"), cert.privateKeyPem).toString("base64");
    const certificado = cert.certPem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");

    try {
      await Promise.all([
        page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 60000 }),
        page.evaluate(
          (v: any) => {
            const f = document.querySelector("#formulario") as any;
            f.querySelector("input[name=desafio]").value = v.desafio;
            f.querySelector("input[name=certificado]").value = v.certificado;
            f.querySelector("input[name=assinatura]").value = v.assinatura;
            f.submit();
          },
          { desafio, certificado, assinatura }
        ),
      ]);
    } catch (e: any) {
      throw new SefaPaIndisponivel(`A SEFA-PA não respondeu ao login (${String(e.message).split("\n")[0].slice(0, 120)}).`);
    }
    const token = ((await ctx.cookies(ORIGEM + "/")) as any[]).find((c) => c.name === "_const_autenticador_token_");
    if (!token) {
      const texto: string = await page.evaluate(() => {
        const avisos = Array.from(document.querySelectorAll(".alert, #notices")).map((e) => ((e as any).innerText || "").trim()).filter(Boolean);
        return (avisos.join(" | ") || (document.body ? document.body.innerText : "")).replace(/\s+/g, " ").slice(0, 200);
      });
      if (/410 Gone|no longer available/i.test(texto)) throw statusIndisponivel(410, "no login");
      throw new Error(`A SEFA-PA não aceitou o certificado: ${texto || "sem mensagem do portal"}`);
    }
    let login = "";
    try {
      login = String(JSON.parse(Buffer.from(String(token.value).split(".")[1], "base64").toString("utf8")).sub || "");
    } catch {
      /* cai no erro abaixo */
    }
    if (!login) throw new Error("A SEFA-PA abriu a sessão, mas não identificou o titular do certificado.");

    const api = async (method: "GET" | "POST", url: string, body?: any): Promise<any> => {
      const r: { s: number; t: string } = await page.evaluate(
        async (a: any) => {
          const ctl = new AbortController();
          const timer = setTimeout(() => ctl.abort(), 150000);
          try {
            const x = await fetch(a.url, {
              method: a.method,
              credentials: "include",
              signal: ctl.signal,
              headers: { Accept: "application/json, text/plain, */*", GetUrl: "consulta-todas-obrigacoes/#/consulta", usuarioLogado: a.login, ...(a.body ? { "Content-Type": "application/json" } : {}) },
              body: a.body ? JSON.stringify(a.body) : undefined,
            });
            return { s: x.status, t: await x.text() };
          } catch (e) {
            return { s: 0, t: String(e) };
          } finally {
            clearTimeout(timer);
          }
        },
        { method, url, body, login }
      );
      if (r.s === 200) return JSON.parse(r.t);
      if (r.s === 0 || r.s === 410 || r.s === 429 || r.s === 403 || r.s >= 500) throw r.s === 0 ? new SefaPaIndisponivel("A consulta na SEFA-PA não respondeu a tempo.") : statusIndisponivel(r.s, "na consulta");
      throw new Error(`A SEFA-PA recusou a consulta (${r.s}).`);
    };

    try {
      const vinculos: any[] = (await api("GET", `${API}/usuario/vinculos?usuarioLogado=${encodeURIComponent(login)}`))?.vinculos || [];
      // Vínculo vem com CNPJ (empresa) ou CPF (pessoa física — produtor rural, com uma IE por fazenda; os
      // sem IE são cadastros de IPVA/ITCD da mesma pessoa). Validado ao vivo em 2026-12-09 com e-CPF.
      const docDe = (v: any) => soDigitos(v?.cnpj ?? v?.cpfCnpj ?? v?.cpf);
      const vistos = new Set<string>();
      const estabelecimentos = vinculos
        .filter((v) => v && (docDe(v).length === 14 || docDe(v).length === 11))
        .map((v) => ({ cnpj: docDe(v), ie: soDigitos(v.inscricao), ruc: soDigitos(v.ruc) }))
        .filter((e) => { const k = `${e.cnpj}|${e.ie}|${e.ruc}`; if (vistos.has(k)) return false; vistos.add(k); return true; });
      const cnpjs = [...new Set(estabelecimentos.filter((e) => e.cnpj.length === 14).map((e) => e.cnpj))];
      // O CPF do titular entra sempre: mesmo sem vínculo listado, a consulta por CPF é a que diz "nada consta".
      const cpfs = [...new Set([...estabelecimentos.filter((e) => e.cnpj.length === 11).map((e) => e.cnpj), ...(soDigitos(login).length === 11 ? [soDigitos(login)] : [])])];
      if (!cnpjs.length && !cpfs.length) return { login, cnpjsVinculados: [], cpfsVinculados: [], acessorias: [], debitos: [] };

      let principais: any[] = [];
      let acessorias: any[] = [];
      if (cnpjs.length) {
        const resposta = await api("POST", `${API}/obrigacoes/cnpj_lista`, { cnpjs });
        if (Array.isArray(resposta)) {
          if (Array.isArray(resposta[0])) principais = resposta[0];
          if (Array.isArray(resposta[1])) acessorias = resposta[1];
        }
      }
      // Pessoa física: mesma resposta, por CPF (consultaService.js do portal › getObrigacoesPorCpf). Falha
      // aqui não derruba a parte dos CNPJs — só o CPF fica sem atualizar (e o erro vai no resultado).
      const cpfsLidos: string[] = [];
      let erroCpf: string | null = null;
      for (const cpf of cpfs) {
        try {
          const resposta = await api("GET", `${API}/obrigacoes/cpf?cpf=${cpf}`);
          if (!Array.isArray(resposta)) throw new Error("resposta da consulta por CPF em formato inesperado");
          const marca = (x: any) => ({ ...x, __cpf: cpf });
          if (Array.isArray(resposta[0])) principais = principais.concat(resposta[0].map(marca));
          if (Array.isArray(resposta[1])) acessorias = acessorias.concat(resposta[1].map(marca));
          cpfsLidos.push(cpf);
        } catch (e: any) {
          if (e instanceof SefaPaIndisponivel) throw e;
          erroCpf = `CPF ${cpf}: ${String(e?.message || e).slice(0, 160)}`;
        }
      }
      const cnpjPorIe = new Map(estabelecimentos.filter((e) => e.ie).map((e) => [e.ie, e.cnpj] as [string, string]));
      const iePorRuc = new Map(estabelecimentos.filter((e) => e.ie && e.ruc).map((e) => [e.ruc, e.ie] as [string, string]));
      const cnpjDe = (item: any): string => {
        const direto = soDigitos(item?.cnpj ?? item?.cpfCnpj);
        if (direto.length === 14 || direto.length === 11) return direto;
        if (item?.__cpf) return item.__cpf;
        return cnpjPorIe.get(soDigitos(item?.inscricao ?? item?.ie)) || (cnpjs.length === 1 ? cnpjs[0] : "");
      };
      // IE do item: a que o portal manda ou, faltando, a do vínculo com o mesmo RUC (o RUC é a IE sem o dígito).
      const ieDe = (item: any): string | null => soDigitos(item?.inscricao ?? item?.ie) || iePorRuc.get(soDigitos(item?.ruc)) || null;
      const numero = (v: any): number => (Number.isFinite(Number(v)) ? Number(v) : 0);
      const debitos: DebitoSefaPa[] = principais.map((p: any) => {
        const venc = Number(p?.dataVencimentoPersistido);
        const codImp = Number(p?.codigoImposto);
        const codSit = Number(p?.codigoSituacaoConta);
        return {
          cnpj: cnpjDe(p),
          inscricao: ieDe(p),
          codigoImposto: p?.codigoImposto != null && Number.isFinite(codImp) ? codImp : null,
          conta: String(p?.conta ?? "").trim(),
          cda: String(p?.cda ?? "").trim() || null,
          documento: p?.numeroDocumento ? `${p.numeroDocumento}-${p.digitoNumeroDocumento ?? ""}` : null,
          placa: String(p?.placa ?? "").trim() || null,
          competencia: competenciaDe({ periodo: p?.codigoPeriodo }),
          vencimento: Number.isFinite(venc) && venc > 0 ? new Date(venc).toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" }) : null,
          codigoSituacao: p?.codigoSituacaoConta != null && Number.isFinite(codSit) ? codSit : null,
          situacaoPortal: String(p?.situacaoConta ?? "").trim() || null,
          valorOriginal: numero(p?.totalmoeda),
          valorAtualizado: numero(p?.valorAtualizadoTotal),
          execucao: p?.execucao === true,
          judicial: p?.liminar != null && p.liminar != 0,
          protestado: p?.bloqueioContaCorrente === true || (p?.protestado != null && p.protestado != "NÃO"),
        };
      });
      // Extrato Fiscal: mesma sessão, sem login extra. Nunca derruba a consulta de obrigações — se o
      // serviço falhar, o erro vai junto no resultado e os dados antigos do extrato ficam como estavam.
      const EPF = "/e-procedimentos-fiscais-api/api/ext-fiscal-simples-nacional";
      const epf = async (caminho: string, binario = false): Promise<any> => {
        const r: { s: number; t: string } = await page.evaluate(
          async (a: any) => {
            const ctl = new AbortController();
            const timer = setTimeout(() => ctl.abort(), 120000);
            try {
              const x = await fetch(a.url, { credentials: "include", signal: ctl.signal, headers: { Accept: "application/json, text/plain, */*", GetUrl: "e-procedimentos-fiscais/#/opcoes/extrato-fiscal-consulta-ultimos-5-anos" } });
              if (!a.binario || x.status !== 200) return { s: x.status, t: await x.text() };
              const bytes = new Uint8Array(await x.arrayBuffer());
              let bin = "";
              for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)) as any);
              return { s: 200, t: btoa(bin) };
            } catch (e) {
              return { s: 0, t: String(e) };
            } finally {
              clearTimeout(timer);
            }
          },
          { url: caminho.startsWith("/e-procedimentos-fiscais-api/") ? caminho : EPF + caminho, binario }
        );
        if (r.s !== 200) throw new Error(`HTTP ${r.s || "sem resposta"} em ${caminho.split("?")[0]}`);
        return binario ? r.t : JSON.parse(r.t);
      };
      const extratoFiscal: ExtratoFiscalSefaPa[] = [];
      for (const cnpjBase of [...new Set(cnpjs.map((c) => c.slice(0, 8)))]) {
        const ext: ExtratoFiscalSefaPa = { cnpjBase, anos: [], detalhes: [], erro: null };
        try {
          const lista = await epf(`/ext-fiscal-ultimos-5-anos?cnpjBase=${cnpjBase}`);
          ext.anos = Array.isArray(lista) ? lista : [];
          for (const item of ext.anos.filter(extratoInconsistente).slice(0, 5)) {
            const ano = anoDoExtrato(item);
            if (!ano) continue;
            const meses = await epf(`/ext-fiscal-mensal-detalhe?ano=${ano}&cnpjBase=${cnpjBase}`);
            let pdfBase64: string | null = null;
            try { pdfBase64 = await epf(`/relatorio-extrato-fiscal-mensal-detalhado/pdf?ano=${ano}&cnpjBase=${cnpjBase}`, true); } catch { /* sem o PDF, ficam os números */ }
            ext.detalhes.push({ ano, meses: Array.isArray(meses) ? meses : [], pdfBase64 });
          }
        } catch (e: any) {
          ext.erro = String(e?.message || e).slice(0, 200);
        }
        extratoFiscal.push(ext);
      }
      // Autorregularização e Auto de Infração (AINF), por inscrição estadual: só os totais e, havendo algo
      // em aberto, a lista. Somente leitura — nada de agendar relatório, contestar ou impugnar.
      const PF = "/e-procedimentos-fiscais-api/api";
      const procedimentos: ProcedimentoSefaPa[] = [];
      for (const est of estabelecimentos.filter((e) => e.ie)) {
        const pr: ProcedimentoSefaPa = { cnpj: est.cnpj, inscricao: est.ie, autorregEmAndamento: 0, autorregConcluidos: 0, processos: [], ainfPendentes: 0, ainfValor: 0, ainfs: [], erro: null };
        try {
          const tot = await epf(`${PF}/autorregularizacao/totalprocessos?inscricaoEstadual=${est.ie}`);
          pr.autorregEmAndamento = Number(tot?.totalEmAndamento) || 0;
          pr.autorregConcluidos = Number(tot?.totalConcluido) || 0;
          if (pr.autorregEmAndamento > 0) {
            const lista = await epf(`${PF}/autorregularizacao/processosemandamento/${est.ie}?size=30&page=0&sort=${encodeURIComponent("dataCiencia,desc")}`);
            pr.processos = Array.isArray(lista?.content) ? lista.content : [];
          }
          const ainf = await epf(`${PF}/auto-infracao/total-ainf-contribuinte?inscricaoEstadual=${est.ie}`);
          pr.ainfPendentes = Number(ainf?.quantidadeAINF) || 0;
          pr.ainfValor = Number(ainf?.valorTotalAINF) || 0;
          if (pr.ainfPendentes > 0) {
            const lista = await epf(`${PF}/auto-infracao/auto-infracao-contribuinte-pendente?inscricaoEstadual=${est.ie}`);
            pr.ainfs = Array.isArray(lista) ? lista : [];
          }
        } catch (e: any) {
          pr.erro = String(e?.message || e).slice(0, 200);
        }
        procedimentos.push(pr);
      }
      return {
        login,
        cnpjsVinculados: cnpjs,
        cpfsVinculados: cpfsLidos,
        erroCpf,
        extratoFiscal,
        procedimentos,
        acessorias: acessorias.map((a: any) => ({
          cnpj: cnpjDe(a),
          inscricao: ieDe(a),
          codigo: String(a?.codigo ?? "").trim(),
          nome: String(a?.nome ?? "").trim(),
          competencia: competenciaDe(a),
          situacao: a?.situacao ? String(a.situacao) : null,
        })),
        debitos,
      };
    } finally {
      // Encerra a sessão no portal (o token valeria 24h); "manual" pra não seguir o redirecionamento.
      await page.evaluate(() => fetch("/pservicos/autenticacao/sair", { credentials: "include", redirect: "manual" }).then(() => null, () => null)).catch(() => {});
    }
  } finally {
    await ctx.close().catch(() => {});
    if (!browserExterno) await browser.close().catch(() => {});
  }
}
