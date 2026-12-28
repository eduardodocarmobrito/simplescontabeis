// Agente de Certificados (Windows) — distribui os certificados A1 das empresas pras máquinas dos
// colaboradores SEM entregar o .pfx nem a senha real:
//   • o colaborador instala o agente e entra com a chave dele (certificados_colaboradores.chave);
//   • cada máquina recebe um token próprio (só o hash fica aqui) — limite de máquinas por chave;
//   • o agente baixa só os certificados das empresas liberadas pra ele, reembrulhados com uma senha
//     aleatória de uso único (a senha real do .pfx nunca sai do servidor), e instala como NÃO exportável;
//   • a cada sincronização o servidor diz o que a máquina pode ter — o que sair da lista é removido;
//     chave revogada / máquina bloqueada → 401 → o agente apaga tudo;
//   • rastro: instalação, remoção, cada uso da chave privada (evento 5061 do Windows, com a janela em
//     primeiro plano no momento) e cópia dos documentos assinados fora do navegador.
// Por que não extensão de navegador: no Windows a extensão não consegue apresentar certificado cliente
// no TLS (a API certificateProvider só existe no ChromeOS) — os sites (e-CAC, SEFAZ…) leem do
// repositório do Windows, que é onde o agente instala.
import type express from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import forge from "node-forge";
import archiver from "archiver";

type Deps = {
  sqlite: any;
  blockCliente: express.RequestHandler;
  requireAdmin: express.RequestHandler;
  requirePermissao: (modulo: "certificados", acao: "visualizar" | "postar" | "editar") => express.RequestHandler;
  podeAcessarEmpresa: (user: any, empresaId: number) => boolean;
  decifrarTexto: (hex: string) => string;
  lerCertificadoCifradoDoDisco: (p: string) => Buffer;
  uploadsDir: string;
};

// Certificado de cada empresa: o deste módulo (certificados_empresas) ou, se não houver, o que já
// está cadastrado na Busca de NF-e (nfe_busca_config) — assim não precisa subir o mesmo .pfx 2 vezes.
export const SQL_CERT_EMPRESA = `
  SELECT empresa_id, arquivo_path, senha_cifrada, validade_ate, titular, cnpj_certificado, 'certificados' as origem
    FROM certificados_empresas WHERE ativo = 1 AND arquivo_path IS NOT NULL
  UNION ALL
  SELECT nb.empresa_id, nb.arquivo_path, nb.senha_cifrada, nb.validade_ate, nb.titular, nb.cnpj_certificado, 'busca_nfe' as origem
    FROM nfe_busca_config nb
   WHERE nb.arquivo_path IS NOT NULL AND nb.senha_cifrada IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM certificados_empresas ce WHERE ce.empresa_id = nb.empresa_id AND ce.ativo = 1 AND ce.arquivo_path IS NOT NULL)`;

const sha256 = (s: string | Buffer) => crypto.createHash("sha256").update(s).digest("hex");

// Lê o .pfx original e devolve { thumbprint, pfx reembrulhado com senha nova }. A senha nova é
// aleatória e vale só pra essa entrega (o agente importa e descarta).
export function reembrulharPfx(pfx: Buffer, senhaOriginal: string, senhaNova: string | null): { thumbprint: string; pfx?: Buffer } {
  const asn1 = forge.asn1.fromDer(forge.util.createBuffer(pfx.toString("binary")));
  const p12 = forge.pkcs12.pkcs12FromAsn1(asn1, false, senhaOriginal);
  const keyBags = [
    ...(p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] || []),
    ...(p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] || []),
  ];
  const key: any = keyBags.find((b) => b.key)?.key;
  if (!key) throw new Error("Certificado sem chave privada.");
  const certs: any[] = (p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] || []).map((b) => b.cert).filter(Boolean);
  const folha = certs.find((c) => c.publicKey?.n && key.n && c.publicKey.n.equals(key.n)) || certs[0];
  if (!folha) throw new Error("Certificado não encontrado no arquivo.");
  const der = forge.asn1.toDer(forge.pki.certificateToAsn1(folha)).getBytes();
  const thumbprint = crypto.createHash("sha1").update(Buffer.from(der, "binary")).digest("hex").toUpperCase();
  if (senhaNova === null) return { thumbprint };
  // Sem as ACs RAIZ (autoassinadas): o certutil as jogaria no repositório "Raiz" do usuário e o Windows
  // abre um "Aviso de Segurança" pedindo confirmação — travaria a instalação silenciosa. Os sites só
  // precisam do certificado da empresa + intermediárias; a raiz ICP-Brasil vem da própria máquina.
  const autoassinado = (c: any) => { try { return c.isIssuer(c); } catch { return false; } };
  const cadeia = [folha, ...certs.filter((c) => c !== folha && !autoassinado(c))];
  const novo = forge.pkcs12.toPkcs12Asn1(key, cadeia, senhaNova, { algorithm: "3des" });
  return { thumbprint, pfx: Buffer.from(forge.asn1.toDer(novo).getBytes(), "binary") };
}

export function registerCertificadosAgente(app: express.Express, d: Deps) {
  const { sqlite } = d;
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS certificados_agente_config (
      escritorio_id INTEGER PRIMARY KEY,
      max_maquinas INTEGER NOT NULL DEFAULT 2,
      offline_dias INTEGER NOT NULL DEFAULT 3,
      copiar_documentos INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS certificados_agente_maquinas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      escritorio_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      maquina_id TEXT NOT NULL,
      nome_maquina TEXT,
      usuario_windows TEXT,
      token_hash TEXT NOT NULL,
      versao TEXT,
      ip TEXT,
      criado_em TEXT DEFAULT (datetime('now')),
      ultimo_contato TEXT,
      bloqueada_em TEXT,
      bloqueada_por INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_cert_ag_maq_token ON certificados_agente_maquinas(token_hash);
    CREATE INDEX IF NOT EXISTS idx_cert_ag_maq_user ON certificados_agente_maquinas(user_id);
    -- Rastro append-only (nenhuma rota de UPDATE/DELETE).
    CREATE TABLE IF NOT EXISTS certificados_agente_eventos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      escritorio_id INTEGER NOT NULL,
      user_id INTEGER,
      maquina_id INTEGER,
      empresa_id INTEGER,
      tipo TEXT NOT NULL, -- conectou | instalado | removido | uso | documento | erro | bloqueado
      detalhe TEXT,
      processo TEXT,
      janela TEXT,
      operacoes INTEGER,
      arquivo_nome TEXT,
      arquivo_path TEXT,
      arquivo_hash TEXT,
      quando TEXT,
      criado_em TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_cert_ag_ev_esc ON certificados_agente_eventos(escritorio_id, criado_em);
  `);
  const DIR_COPIAS = path.join(d.uploadsDir, "certificados-rastro");
  fs.mkdirSync(DIR_COPIAS, { recursive: true });

  const cfgAgente = (esc: number): any =>
    sqlite.prepare(`SELECT * FROM certificados_agente_config WHERE escritorio_id = ?`).get(esc) || { max_maquinas: 2, offline_dias: 3, copiar_documentos: 1 };
  const registrar = (e: { esc: number; user?: number | null; maq?: number | null; emp?: number | null; tipo: string; detalhe?: string | null; processo?: string | null; janela?: string | null; operacoes?: number | null; quando?: string | null; arqNome?: string | null; arqPath?: string | null; arqHash?: string | null }) =>
    sqlite
      .prepare(
        `INSERT INTO certificados_agente_eventos (escritorio_id, user_id, maquina_id, empresa_id, tipo, detalhe, processo, janela, operacoes, quando, arquivo_nome, arquivo_path, arquivo_hash)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(e.esc, e.user ?? null, e.maq ?? null, e.emp ?? null, e.tipo, e.detalhe ?? null, e.processo ?? null, e.janela ?? null, e.operacoes ?? null, e.quando ?? null, e.arqNome ?? null, e.arqPath ?? null, e.arqHash ?? null);
  const corta = (v: any, n: number) => (v == null ? null : String(v).slice(0, n));

  // Thumbprint de cada certificado de empresa — cache por arquivo (o arquivo muda quando o cert é trocado).
  const cacheThumb = new Map<string, string>();
  const thumbDe = (row: any): string | null => {
    if (!row?.arquivo_path) return null;
    const c = cacheThumb.get(row.arquivo_path);
    if (c) return c;
    try {
      const t = reembrulharPfx(d.lerCertificadoCifradoDoDisco(row.arquivo_path), d.decifrarTexto(row.senha_cifrada), null).thumbprint;
      cacheThumb.set(row.arquivo_path, t);
      return t;
    } catch {
      return null;
    }
  };

  // Empresas que a chave do usuário libera AGORA (chave ativa + cert ativo + não vencido).
  const liberadasPara = (userId: number, esc: number): any[] => {
    const chave = sqlite.prepare(`SELECT 1 FROM certificados_colaboradores WHERE user_id = ? AND ativo = 1`).get(userId);
    if (!chave) return [];
    return (
      sqlite
        .prepare(
          `SELECT e.id as empresaId, e.nome as empresaNome, e.cnpj, c.arquivo_path, c.senha_cifrada, c.validade_ate as validadeAte, c.titular
           FROM certificados_colaboradores_empresas cce
           JOIN empresas e ON e.id = cce.empresa_id AND e.escritorio_id = ?
           JOIN (${SQL_CERT_EMPRESA}) c ON c.empresa_id = cce.empresa_id
           WHERE cce.user_id = ? ORDER BY e.nome`
        )
        .all(esc, userId) as any[]
    ).filter((r) => r.validadeAte && new Date(r.validadeAte).getTime() > Date.now());
  };

  // ------------------------------------------------ autenticação do agente (token da máquina)
  const requireMaquina: express.RequestHandler = (req, res, next) => {
    const m = /^Bearer (cag_[a-f0-9]{48})$/.exec(String(req.headers.authorization || ""));
    if (!m) return res.status(401).json({ error: "Agente sem token.", revogado: true });
    const maq = sqlite.prepare(`SELECT * FROM certificados_agente_maquinas WHERE token_hash = ?`).get(sha256(m[1])) as any;
    if (!maq || maq.bloqueada_em) return res.status(401).json({ error: "Máquina bloqueada ou removida.", revogado: true });
    const chave = sqlite.prepare(`SELECT 1 FROM certificados_colaboradores WHERE user_id = ? AND ativo = 1`).get(maq.user_id);
    const u = sqlite.prepare(`SELECT ativo FROM app_users WHERE id = ?`).get(maq.user_id) as any;
    if (!chave || !u?.ativo) return res.status(401).json({ error: "Chave do colaborador revogada.", revogado: true });
    sqlite.prepare(`UPDATE certificados_agente_maquinas SET ultimo_contato = datetime('now'), ip = ? WHERE id = ?`).run(corta(req.ip, 60), maq.id);
    (req as any).maquina = maq;
    next();
  };

  const tentativas = new Map<string, { n: number; ate: number }>();
  app.post("/api/cert-agente/registrar", (req, res) => {
    const ip = String(req.ip || "");
    const t = tentativas.get(ip);
    if (t && t.ate > Date.now() && t.n >= 10) return res.status(429).json({ error: "Muitas tentativas. Aguarde 15 minutos." });
    const chave = String(req.body?.chave || "").trim().toUpperCase();
    const maquinaId = corta(req.body?.maquinaId, 80);
    if (!chave || !maquinaId) return res.status(400).json({ error: "Informe a chave." });
    const col = sqlite.prepare(`SELECT * FROM certificados_colaboradores WHERE chave = ? AND ativo = 1`).get(chave) as any;
    if (!col) {
      const n = t && t.ate > Date.now() ? t : { n: 0, ate: Date.now() + 15 * 60_000 };
      n.n++; tentativas.set(ip, n);
      return res.status(403).json({ error: "Chave inválida ou revogada." });
    }
    const cfg = cfgAgente(col.escritorio_id);
    const existente = sqlite.prepare(`SELECT * FROM certificados_agente_maquinas WHERE user_id = ? AND maquina_id = ? AND bloqueada_em IS NULL`).get(col.user_id, maquinaId) as any;
    if (!existente) {
      const ativas = (sqlite.prepare(`SELECT COUNT(*) n FROM certificados_agente_maquinas WHERE user_id = ? AND bloqueada_em IS NULL`).get(col.user_id) as any).n;
      if (ativas >= cfg.max_maquinas) {
        registrar({ esc: col.escritorio_id, user: col.user_id, tipo: "bloqueado", detalhe: `Tentou conectar a máquina ${corta(req.body?.nomeMaquina, 80) || ""} além do limite de ${cfg.max_maquinas}` });
        return res.status(403).json({ error: `Limite de ${cfg.max_maquinas} computador(es) por chave atingido. Peça ao administrador pra remover um computador antigo em Certificados › Computadores.` });
      }
    }
    const token = "cag_" + crypto.randomBytes(24).toString("hex");
    let id: number;
    if (existente) {
      sqlite.prepare(`UPDATE certificados_agente_maquinas SET token_hash = ?, nome_maquina = ?, usuario_windows = ?, versao = ?, ultimo_contato = datetime('now') WHERE id = ?`)
        .run(sha256(token), corta(req.body?.nomeMaquina, 80), corta(req.body?.usuarioWindows, 80), corta(req.body?.versao, 20), existente.id);
      id = existente.id;
    } else {
      id = Number(
        sqlite.prepare(`INSERT INTO certificados_agente_maquinas (escritorio_id, user_id, maquina_id, nome_maquina, usuario_windows, token_hash, versao, ultimo_contato) VALUES (?,?,?,?,?,?,?,datetime('now'))`)
          .run(col.escritorio_id, col.user_id, maquinaId, corta(req.body?.nomeMaquina, 80), corta(req.body?.usuarioWindows, 80), sha256(token), corta(req.body?.versao, 20)).lastInsertRowid
      );
    }
    const u = sqlite.prepare(`SELECT nome FROM app_users WHERE id = ?`).get(col.user_id) as any;
    registrar({ esc: col.escritorio_id, user: col.user_id, maq: id, tipo: "conectou", detalhe: `Computador ${corta(req.body?.nomeMaquina, 80) || ""} (usuário Windows ${corta(req.body?.usuarioWindows, 80) || "?"})` });
    res.json({ ok: true, token, colaborador: u?.nome || "" });
  });

  app.get("/api/cert-agente/sync", requireMaquina, (req, res) => {
    const maq = (req as any).maquina;
    const cfg = cfgAgente(maq.escritorio_id);
    const u = sqlite.prepare(`SELECT nome FROM app_users WHERE id = ?`).get(maq.user_id) as any;
    const itens = liberadasPara(maq.user_id, maq.escritorio_id)
      .map((r) => ({ empresaId: r.empresaId, empresaNome: r.empresaNome, cnpj: r.cnpj, validadeAte: r.validadeAte, thumbprint: thumbDe(r) }))
      .filter((r) => r.thumbprint);
    res.json({ colaborador: u?.nome || "", offlineDias: cfg.offline_dias, copiarDocumentos: !!cfg.copiar_documentos, certificados: itens, agora: new Date().toISOString() });
  });

  app.get("/api/cert-agente/certificado/:empresaId", requireMaquina, (req, res) => {
    const maq = (req as any).maquina;
    const empresaId = Number(req.params.empresaId);
    const r = liberadasPara(maq.user_id, maq.escritorio_id).find((x) => x.empresaId === empresaId);
    if (!r) return res.status(403).json({ error: "Certificado não liberado pra esta chave." });
    try {
      const senha = crypto.randomBytes(18).toString("base64").replace(/[^A-Za-z0-9]/g, "x");
      const out = reembrulharPfx(d.lerCertificadoCifradoDoDisco(r.arquivo_path), d.decifrarTexto(r.senha_cifrada), senha);
      res.setHeader("Cache-Control", "no-store");
      res.json({ empresaId, thumbprint: out.thumbprint, senha, pfxBase64: out.pfx!.toString("base64") });
    } catch (e: any) {
      registrar({ esc: maq.escritorio_id, user: maq.user_id, maq: maq.id, emp: empresaId, tipo: "erro", detalhe: "Falha ao preparar o certificado: " + (e.message || e) });
      res.status(500).json({ error: "Não consegui preparar o certificado." });
    }
  });

  const TIPOS_AGENTE = new Set(["instalado", "removido", "uso", "uso_fundo", "uso_externo", "varredura", "erro"]);
  app.post("/api/cert-agente/eventos", requireMaquina, (req, res) => {
    const maq = (req as any).maquina;
    const lista = Array.isArray(req.body?.eventos) ? req.body.eventos.slice(0, 500) : [];
    const empresasOk = new Set((sqlite.prepare(`SELECT id FROM empresas WHERE escritorio_id = ?`).all(maq.escritorio_id) as any[]).map((r) => r.id));
    let n = 0;
    for (const ev of lista) {
      const tipo = String(ev?.tipo || "");
      if (!TIPOS_AGENTE.has(tipo)) continue;
      const emp = Number(ev.empresaId);
      registrar({
        esc: maq.escritorio_id, user: maq.user_id, maq: maq.id, emp: empresasOk.has(emp) ? emp : null, tipo,
        detalhe: corta(ev.detalhe, 500), processo: corta(ev.processo, 120), janela: corta(ev.janela, 300),
        operacoes: Number.isFinite(Number(ev.operacoes)) ? Number(ev.operacoes) : null, quando: corta(ev.quando, 40),
      });
      n++;
    }
    res.json({ ok: true, gravados: n });
  });

  app.post("/api/cert-agente/documento", requireMaquina, (req, res) => {
    const maq = (req as any).maquina;
    if (!cfgAgente(maq.escritorio_id).copiar_documentos) return res.json({ ok: true, ignorado: true });
    const nome = String(req.body?.nome || "documento").replace(/[\\/:*?"<>|\r\n]/g, "_").slice(0, 150);
    let buf: Buffer;
    try { buf = Buffer.from(String(req.body?.conteudoBase64 || ""), "base64"); } catch { return res.status(400).json({ error: "Arquivo inválido." }); }
    if (!buf.length || buf.length > 12 * 1024 * 1024) return res.status(400).json({ error: "Arquivo vazio ou maior que 12 MB." });
    const hash = sha256(buf);
    const ja = sqlite.prepare(`SELECT id FROM certificados_agente_eventos WHERE escritorio_id = ? AND tipo = 'documento' AND arquivo_hash = ?`).get(maq.escritorio_id, hash);
    if (ja) return res.json({ ok: true, duplicado: true });
    const destino = path.join(DIR_COPIAS, `${Date.now()}_${crypto.randomBytes(4).toString("hex")}${path.extname(nome).slice(0, 8)}`);
    fs.writeFileSync(destino, buf);
    const emp = Number(req.body?.empresaId);
    const empOk = emp && sqlite.prepare(`SELECT 1 FROM empresas WHERE id = ? AND escritorio_id = ?`).get(emp, maq.escritorio_id);
    registrar({
      esc: maq.escritorio_id, user: maq.user_id, maq: maq.id, emp: empOk ? emp : null, tipo: "documento",
      detalhe: corta(req.body?.detalhe, 300), processo: corta(req.body?.processo, 120), janela: corta(req.body?.janela, 300),
      quando: corta(req.body?.quando, 40), arqNome: nome, arqPath: destino, arqHash: hash,
    });
    res.json({ ok: true });
  });

  // ------------------------------------------------ telas do admin
  app.get("/api/certificados/agente/config", d.blockCliente, d.requireAdmin, (req, res) => {
    const c = cfgAgente((req as any).user.escritorioId);
    res.json({ maxMaquinas: c.max_maquinas, offlineDias: c.offline_dias, copiarDocumentos: !!c.copiar_documentos });
  });
  app.put("/api/certificados/agente/config", d.blockCliente, d.requireAdmin, (req, res) => {
    const esc = (req as any).user.escritorioId;
    const max = Math.min(10, Math.max(1, Math.round(Number(req.body?.maxMaquinas) || 2)));
    const off = Math.min(30, Math.max(1, Math.round(Number(req.body?.offlineDias) || 3)));
    const cop = req.body?.copiarDocumentos ? 1 : 0;
    sqlite.prepare(`INSERT INTO certificados_agente_config (escritorio_id, max_maquinas, offline_dias, copiar_documentos) VALUES (?,?,?,?)
      ON CONFLICT(escritorio_id) DO UPDATE SET max_maquinas=excluded.max_maquinas, offline_dias=excluded.offline_dias, copiar_documentos=excluded.copiar_documentos`).run(esc, max, off, cop);
    res.json({ ok: true });
  });

  app.get("/api/certificados/maquinas", d.blockCliente, d.requireAdmin, (req, res) => {
    const esc = (req as any).user.escritorioId;
    const rows = sqlite
      .prepare(
        `SELECT m.id, m.user_id as userId, u.nome as colaborador, m.nome_maquina as nomeMaquina, m.usuario_windows as usuarioWindows,
                m.versao, m.criado_em as criadoEm, m.ultimo_contato as ultimoContato, m.bloqueada_em as bloqueadaEm,
                (SELECT COUNT(*) FROM certificados_agente_eventos ev WHERE ev.maquina_id = m.id AND ev.tipo='uso') as usos
         FROM certificados_agente_maquinas m JOIN app_users u ON u.id = m.user_id
         WHERE m.escritorio_id = ? ORDER BY m.bloqueada_em IS NOT NULL, u.nome, m.nome_maquina`
      )
      .all(esc) as any[];
    res.json({ items: rows.map((r) => ({ ...r, certificados: r.bloqueadaEm ? 0 : liberadasPara(r.userId, esc).length })) });
  });
  app.delete("/api/certificados/maquinas/:id", d.blockCliente, d.requireAdmin, (req, res) => {
    const user = (req as any).user;
    const m = sqlite.prepare(`SELECT * FROM certificados_agente_maquinas WHERE id = ? AND escritorio_id = ?`).get(Number(req.params.id), user.escritorioId) as any;
    if (!m) return res.status(404).json({ error: "Computador não encontrado." });
    sqlite.prepare(`UPDATE certificados_agente_maquinas SET bloqueada_em = datetime('now'), bloqueada_por = ? WHERE id = ?`).run(user.id, m.id);
    registrar({ esc: user.escritorioId, user: m.user_id, maq: m.id, tipo: "bloqueado", detalhe: `Computador ${m.nome_maquina || ""} desconectado por ${user.nome || "administrador"} — o agente apaga os certificados no próximo contato` });
    res.json({ ok: true });
  });

  // Rastro: eventos do agente + assinaturas feitas pelo próprio site, numa lista só.
  app.get("/api/certificados/rastro", d.blockCliente, d.requireAdmin, (req, res) => {
    const user = (req as any).user;
    const { de, ate, userId, empresaId, tipo } = req.query as any;
    const filtros: string[] = [];
    const p: any[] = [];
    if (de) { filtros.push(`date(X.criado_em) >= date(?)`); p.push(String(de)); }
    if (ate) { filtros.push(`date(X.criado_em) <= date(?)`); p.push(String(ate)); }
    if (userId) { filtros.push(`X.user_id = ?`); p.push(Number(userId)); }
    if (empresaId) { filtros.push(`X.empresa_id = ?`); p.push(Number(empresaId)); }
    const w = (alias: string) => filtros.map((f) => " AND " + f.split("X.").join(alias + ".")).join("");
    const ag = tipo && tipo !== "assinatura_site"
      ? sqlite.prepare(`SELECT ev.*, u.nome as userNome, e.nome as empresaNome, m.nome_maquina as nomeMaquina FROM certificados_agente_eventos ev
          LEFT JOIN app_users u ON u.id = ev.user_id LEFT JOIN empresas e ON e.id = ev.empresa_id LEFT JOIN certificados_agente_maquinas m ON m.id = ev.maquina_id
          WHERE ev.escritorio_id = ? AND ev.tipo = ?${w("ev")} ORDER BY ev.id DESC LIMIT 2000`).all(user.escritorioId, String(tipo), ...p)
      : !tipo
      ? sqlite.prepare(`SELECT ev.*, u.nome as userNome, e.nome as empresaNome, m.nome_maquina as nomeMaquina FROM certificados_agente_eventos ev
          LEFT JOIN app_users u ON u.id = ev.user_id LEFT JOIN empresas e ON e.id = ev.empresa_id LEFT JOIN certificados_agente_maquinas m ON m.id = ev.maquina_id
          WHERE ev.escritorio_id = ?${w("ev")} ORDER BY ev.id DESC LIMIT 2000`).all(user.escritorioId, ...p)
      : [];
    const site = !tipo || tipo === "assinatura_site"
      ? sqlite.prepare(`SELECT cd.*, u.nome as userNome, e.nome as empresaNome FROM certificados_documentos cd
          JOIN app_users u ON u.id = cd.user_id LEFT JOIN empresas e ON e.id = cd.empresa_id
          WHERE cd.escritorio_id = ?${w("cd")} ORDER BY cd.id DESC LIMIT 2000`).all(user.escritorioId, ...p)
      : [];
    const itens = [
      ...(ag as any[]).map((r) => ({
        origem: "agente", id: r.id, tipo: r.tipo, quando: r.quando || r.criado_em, criadoEm: r.criado_em, colaborador: r.userNome, empresa: r.empresaNome,
        computador: r.nomeMaquina, detalhe: r.detalhe, processo: r.processo, janela: r.janela, operacoes: r.operacoes,
        arquivoNome: r.arquivo_nome, temArquivo: !!r.arquivo_path,
      })),
      ...(site as any[]).map((r) => ({
        origem: "site", id: r.id, tipo: "assinatura_site", quando: r.criado_em, criadoEm: r.criado_em, colaborador: r.userNome, empresa: r.empresaNome || "Escritório",
        computador: "Simples Contábeis", detalhe: r.status === "assinado" ? "PDF assinado pelo site" : "Falha: " + (r.erro || ""), processo: null, janela: null, operacoes: null,
        arquivoNome: r.nome_arquivo, temArquivo: !!r.arquivo_path,
      })),
    ].sort((a, b) => String(b.criadoEm).localeCompare(String(a.criadoEm)));
    res.json({ items: itens.slice(0, 3000) });
  });
  app.get("/api/certificados/rastro/:id/arquivo", d.blockCliente, d.requireAdmin, (req, res) => {
    const user = (req as any).user;
    const r = sqlite.prepare(`SELECT * FROM certificados_agente_eventos WHERE id = ? AND escritorio_id = ?`).get(Number(req.params.id), user.escritorioId) as any;
    if (!r?.arquivo_path || !fs.existsSync(r.arquivo_path)) return res.status(404).json({ error: "Cópia não encontrada." });
    res.setHeader("Content-Disposition", `attachment; filename="${String(r.arquivo_nome || "documento").replace(/["\r\n]/g, "")}"`);
    res.send(fs.readFileSync(r.arquivo_path));
  });

  // Pacote do agente: injeta o endereço do servidor; a chave o colaborador digita na 1ª abertura.
  app.get("/api/certificados/agente/download", d.blockCliente, d.requirePermissao("certificados", "visualizar"), (req, res) => {
    const pasta = [path.join(__dirname, "..", "agente-certificados"), path.join(__dirname, "agente-certificados")].find((p) => fs.existsSync(p));
    if (!pasta) return res.status(500).json({ error: "Pacote do agente não está disponível nesta versão do servidor." });
    const proto = String(req.get("x-forwarded-proto") || req.protocol).split(",")[0].trim();
    const servidor = `${/^(localhost|127\.)/.test(String(req.get("host"))) ? proto : "https"}://${req.get("host")}`;
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", 'attachment; filename="Agente-Certificados.zip"');
    const zip: any = archiver("zip", { zlib: { level: 9 } });
    zip.on("error", () => res.destroy());
    zip.pipe(res);
    for (const nome of fs.readdirSync(pasta)) {
      const full = path.join(pasta, nome);
      if (fs.statSync(full).isDirectory()) continue;
      if (/\.(ps1|json|txt|bat|vbs)$/i.test(nome)) zip.append(fs.readFileSync(full, "utf8").split("__SERVIDOR__").join(servidor), { name: nome });
      else zip.append(fs.createReadStream(full), { name: nome });
    }
    zip.finalize();
  });
}
