// Consulta automática de Alvará de Funcionamento e Licença Sanitária na Prefeitura de Redenção-PA,
// via o portal "Empresa Digital" (mesmo fornecedor "Desenvolve Cidade" do cnd-redencao.ts, mas um
// app separado — login por CNPJ+senha PRÓPRIOS da empresa, não é consulta pública por CNPJ como a
// certidão). Também PrimeFaces/JSF com captcha ALTCHA (proof-of-work que o navegador resolve
// sozinho) — por isso Playwright, não requisição HTTP crua. Fluxo validado ao vivo (2026-11-26):
// aba "CNPJ" → preenche usuarioCnpj/senhaCnpj → marca o ALTCHA → "Entrar" → vai pra home.jsf →
// abre a página "Consultar Licenças e Documentos" → lista agrupada por órgão (SEFAZ: Alvará de
// Funcionamento + Laudo de Vistoria; SMS: Licença Sanitária), cada item com nome, tipo
// (Licença/Documento), nº do processo e status (Vigente/Vencida) — seletores confirmados:
// ".card-licenca" por item, ".font-weight-bold" nome, ".tipo-doc" tipo, ".card-text" (2º) processo,
// "[class*=badge-]" status ("badge-vigente"/"badge-vencida").
import fs from "fs";

const URL_LOGIN = "https://redencao-pa.desenvolvecidade.com.br/empresadigital/acessoSistema.jsf";
const URL_LICENCAS = "https://redencao-pa.desenvolvecidade.com.br/empresadigital/pages/consulta/licenca/consultarLicencas.jsf";

export type ItemLicencaRedencao = {
  grupo: string;
  nome: string;
  tipo: "licenca" | "documento";
  processo: string;
  status: "vigente" | "vencida" | string;
};

export class LoginRedencaoFalhouError extends Error {}

export async function abrirNavegadorRedencao(): Promise<any> {
  const { chromium } = require("playwright");
  // O portal bloqueia IP estrangeiro (403 para a VPS) — sai pelo mesmo túnel brasileiro da SEFA (liberado em 2026-12-31).
  const proxy = (process.env.SEFA_PROXY || "").trim();
  return chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage"], ...(proxy ? { proxy: { server: proxy } } : {}) });
}

// Traduz qualquer falha técnica numa mensagem clara: o que houve e onde resolver.
export function erroClaroRedencao(e: any): string {
  const m = String(e?.message || e || "");
  if (e instanceof LoginRedencaoFalhouError) return m;
  if (/ERR_SOCKS|ERR_PROXY|ERR_TUNNEL/i.test(m)) return "Sem conexão com o túnel do Brasil (o portal da prefeitura só aceita acesso de dentro do país). Problema no servidor — avise o suporte do sistema.";
  if (/403|Forbidden/i.test(m)) return "O portal da prefeitura bloqueou o acesso do nosso servidor (erro 403). Problema no servidor — avise o suporte do sistema.";
  if (/ERR_NAME_NOT_RESOLVED|ERR_CONNECTION|ECONNRESET|ENOTFOUND/i.test(m)) return "Não consegui conectar ao portal da prefeitura (fora do ar ou instável). Tente de novo mais tarde.";
  if (/Timeout|timed out/i.test(m)) return "O portal da prefeitura demorou demais para responder (lento ou fora do ar). Tente de novo mais tarde; se repetir, confira se o portal abre no navegador.";
  return "Falha inesperada ao consultar o portal da prefeitura: " + m.split("\n")[0].slice(0, 200);
}

async function logar(page: any, cnpj: string, senha: string): Promise<void> {
  const resp = await page.goto(URL_LOGIN, { waitUntil: "networkidle", timeout: 40000 });
  if (resp && resp.status() === 403) throw new Error("403 Forbidden");
  if (resp && resp.status() >= 500) throw new Error(`ERR_CONNECTION portal respondeu ${resp.status()}`);
  await page.waitForTimeout(1200);
  await page.click("text=CNPJ");
  await page.waitForTimeout(300);
  await page.fill("#usuarioCnpj", cnpj);
  await page.fill("#senhaCnpj", senha);
  // ALTCHA é proof-of-work resolvido pelo próprio JS da página ao marcar o checkbox — validado ao
  // vivo (2026-11-26) que ~3s de espera fixa é suficiente; o campo que de fato acusa "resolvido"
  // não é o #altchaPayloadInput (ele só é preenchido no submit), por isso espera fixa em vez de polling.
  await page.click("#altcha_checkbox_87539759").catch(() => {});
  await page.waitForTimeout(3000);
  await page.click("#botaoCapcthaCnpj");
  await page.waitForTimeout(3500);
  if (!/\/empresadigital\/(home\.jsf|pages\/)/.test(page.url())) {
    const aviso = await page.evaluate(() => (document.querySelector(".ui-messages-error, .ui-growl-message, .alert-danger, .ui-message-error")?.textContent || "").trim()).catch(() => "");
    throw new LoginRedencaoFalhouError(`O portal da prefeitura recusou o login${aviso ? ` ("${aviso.slice(0, 150)}")` : ""}. Confira o CNPJ e a senha em Empresas › Checklist › Portal Prefeitura (Redenção) — teste a mesma senha no site da prefeitura.`);
  }
}

// Consulta uma empresa: loga, abre "Consultar Licenças e Documentos" e lê a lista inteira de uma vez.
// `escolherParaBaixar(itens)` recebe a lista COMPLETA (não item a item) — importante pra decidir
// certo na virada de ano/renovação: pode haver mais de uma "Vigente" do mesmo tipo ao mesmo tempo
// (ex.: a de 2026 ainda não caiu pra "Vencida" no portal no instante em que a de 2027 já apareceu),
// então quem chama escolhe a de processo mais recente por tipo, não qualquer uma. Reaproveita um
// browser já aberto (bulk, ver licencaRedencaoConsultarTodas em server.ts) ou abre/fecha um só aqui.
export async function consultarLicencasRedencao(
  cnpj: string,
  senha: string,
  opts: { escolherParaBaixar?: (itens: ItemLicencaRedencao[]) => ItemLicencaRedencao[]; browserExterno?: any } = {}
): Promise<{ itens: (ItemLicencaRedencao & { pdfBase64?: string })[] }> {
  const browser = opts.browserExterno || (await abrirNavegadorRedencao());
  const ctx = await browser.newContext({ acceptDownloads: true });
  try {
    const page = await ctx.newPage();
    page.setDefaultTimeout(30000);
    await logar(page, cnpj, senha);
    await page.goto(URL_LICENCAS, { waitUntil: "networkidle", timeout: 30000 });
    await page.waitForTimeout(2000);
    const itensBase: ItemLicencaRedencao[] = await page.evaluate(() => {
      return Array.from(document.querySelectorAll(".card-licenca")).map((it) => {
        const badge = it.querySelector('[class*="badge-"]');
        const grupo = (it.closest(".card.new-box-outline")?.querySelector(".titulo-licenca")?.textContent || "").trim();
        const tipoClasse = it.querySelector(".tipo-doc")?.className || "";
        const statusClasse = badge?.className || "";
        return {
          grupo,
          nome: (it.querySelector(".font-weight-bold")?.textContent || "").trim(),
          tipo: /documento/.test(tipoClasse) ? "documento" : "licenca",
          processo: (it.querySelectorAll(".card-text")[1]?.textContent || "").replace("Processo:", "").trim(),
          status: /badge-vigente/.test(statusClasse) ? "vigente" : /badge-vencida/.test(statusClasse) ? "vencida" : (badge?.textContent || "").trim().toLowerCase() || "desconhecido",
        } as ItemLicencaRedencao;
      });
    });
    const paraBaixar = new Set(opts.escolherParaBaixar ? opts.escolherParaBaixar(itensBase) : []);
    const itens: (ItemLicencaRedencao & { pdfBase64?: string })[] = [];
    for (const item of itensBase) {
      let pdfBase64: string | undefined;
      if (paraBaixar.has(item)) {
        try {
          const card = page.locator(".card-licenca").filter({ hasText: item.processo }).filter({ hasText: item.nome }).first();
          const [dl] = await Promise.all([
            page.waitForEvent("download", { timeout: 20000 }),
            card.locator('a[title="Download"]').click(),
          ]);
          const p = await dl.path();
          if (p) {
            const buf = fs.readFileSync(p);
            if (buf.slice(0, 4).toString() === "%PDF") pdfBase64 = buf.toString("base64");
          }
        } catch (e: any) {
          console.error(`[licencas-redencao] falha ao baixar PDF de "${item.nome}" (${item.processo}):`, e.message);
        }
      }
      itens.push({ ...item, pdfBase64 });
    }
    return { itens };
  } finally {
    await ctx.close().catch(() => {});
    if (!opts.browserExterno) await browser.close().catch(() => {});
  }
}

// ---- Extrato Financeiro (taxas de alvará / vigilância sanitária e suas guias) ----
// Validado ao vivo em 2026-12-31 (LIBRA): home › "Extrato Financeiro" lista uma linha por taxa (processo, tipo de
// débito, protocolo, vencimento, instituição, valor, situação); a seta da linha abre o quadro "Guias". Guia PAGA vem
// sem botão de ação — o botão de emitir/gerar só aparece em guia em aberto, por isso `diagnosticoDir`: para taxa em
// aberto, salva o HTML da linha expandida e da tela "Visualizar", pra mapear o botão do boleto.
export type TaxaRedencao = { tipoProcesso: string; tipoDebito: string; protocolo: string; vencimento: string | null; instituicao: string; valor: number; situacao: string; guiasTexto: string };
export const taxaRedencaoQuitada = (situacao: string) => /PAG|N[ÃA]O TRIBUT|CANCEL|ISENT/i.test(situacao);
export async function consultarExtratoRedencao(cnpj: string, senha: string, opts: { browserExterno?: any; diagnosticoDir?: string } = {}): Promise<{ taxas: TaxaRedencao[] }> {
  const browser = opts.browserExterno || (await abrirNavegadorRedencao());
  const ctx = await browser.newContext({ acceptDownloads: true });
  try {
    const page = await ctx.newPage();
    page.setDefaultTimeout(30000);
    await logar(page, cnpj, senha);
    const abrirExtrato = async () => {
      if (!/home\.jsf/.test(page.url())) await page.goto(URL_LOGIN.replace("acessoSistema.jsf", "home.jsf"), { waitUntil: "networkidle", timeout: 40000 });
      await page.waitForTimeout(1200);
      await page.locator("a", { hasText: "Extrato Financeiro" }).first().click();
      await page.waitForURL(/consultarExtratoFinanceiro/, { timeout: 30000 });
      await page.waitForTimeout(2500);
      // mostra até 30 por página, se o seletor existir
      await page.locator("select.ui-paginator-rpp-options").first().selectOption("30").catch(() => {});
      await page.waitForTimeout(1500);
    };
    await abrirExtrato();
    const linhas: string[][] = await page.evaluate(() =>
      Array.from(document.querySelectorAll("tbody.ui-datatable-data > tr.ui-widget-content")).map((tr) =>
        Array.from(tr.querySelectorAll(":scope > td")).map((td) => { const c = td.cloneNode(true) as HTMLElement; c.querySelectorAll(".ui-column-title").forEach((x) => x.remove()); return (c.textContent || "").replace(/\s+/g, " ").trim(); })));
    const iso = (d: string) => { const m = /(\d{2})\/(\d{2})\/(\d{4})/.exec(d); return m ? `${m[3]}-${m[2]}-${m[1]}` : null; };
    const taxas: TaxaRedencao[] = linhas.filter((c) => c.length >= 9).map((c) => ({ tipoProcesso: c[2], tipoDebito: c[3], protocolo: c[4], vencimento: iso(c[5]), instituicao: c[6], valor: Number(c[7].replace(/[^\d,]/g, "").replace(",", ".")) || 0, situacao: c[8], guiasTexto: "" }));
    for (let i = 0; i < taxas.length; i++) {
      if (taxaRedencaoQuitada(taxas[i].situacao)) continue;
      try {
        const tr = page.locator("tbody.ui-datatable-data > tr.ui-widget-content").nth(i);
        await tr.locator(".ui-row-toggler").click();
        await page.waitForTimeout(3000);
        const exp = page.locator("tr.ui-expanded-row-content").first();
        taxas[i].guiasTexto = ((await exp.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim().slice(0, 1500);
        if (opts.diagnosticoDir) {
          fs.mkdirSync(opts.diagnosticoDir, { recursive: true });
          const base = `${opts.diagnosticoDir}/${cnpj}-${taxas[i].protocolo}-${i}`;
          fs.writeFileSync(`${base}-guias.html`, (await exp.innerHTML().catch(() => "")) || "");
          await page.screenshot({ path: `${base}-extrato.png`, fullPage: true }).catch(() => {});
          const ver = tr.locator('a[id$="cmdVisualizar"]');
          if (await ver.count()) {
            await ver.click(); await page.waitForTimeout(5000);
            await page.locator(".ui-row-toggler").first().click().catch(() => {}); await page.waitForTimeout(2500);
            fs.writeFileSync(`${base}-visualizar.html`, (await page.locator("#formulario").innerHTML().catch(() => "")).slice(0, 400000));
            await page.screenshot({ path: `${base}-visualizar.png`, fullPage: true }).catch(() => {});
            await abrirExtrato();
          }
        }
        await tr.locator(".ui-row-toggler").click().catch(() => {});
      } catch (e: any) { console.error(`[licencas-redencao] extrato: falha ao abrir guias de ${taxas[i].protocolo}:`, String(e.message).split("\n")[0]); }
    }
    return { taxas };
  } finally {
    await ctx.close().catch(() => {});
    if (!opts.browserExterno) await browser.close().catch(() => {});
  }
}
