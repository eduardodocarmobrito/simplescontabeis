#Requires AutoHotkey v2.0
#SingleInstance Force
; ============================================================================
;  ROBO: DEMONSTRATIVO MENSAL
;  robo-demonstrativo.ahk            roda agora
;  robo-demonstrativo.ahk /ligado    fica ligado, esperando a ordem do site
;  robo-demonstrativo.ahk /so 137,50 teste      /diagnostico  mostra o que ele le
;  Durante o trabalho: Ctrl+Alt+Q para, Ctrl+Alt+P pausa/continua
;  Posicoes medidas em 26/12/2026, tela 2560x1440, escala 100%.
; ============================================================================
SetTitleMatchMode 2
SetKeyDelay 60, 60
SendMode "Event"
CoordMode "Mouse", "Screen"
CoordMode "Pixel", "Screen"

Arg(nome) {
    for i, a in A_Args
        if (a = nome)
            return A_Args.Length > i ? A_Args[i + 1] : "sim"
    return ""
}

; ------------------------------------------------- o que muda de um robo para outro
NOME          := "Demonstrativo Mensal"
CHAVE         := "demonstrativo"                        ; nome nas rotas do site
MODULO_TITULO := "i)Escrita"
MODULO_MENU   := "i)Escrita\s*Fiscal"
ITEM_FAVORITO := "i)demonstrativo\s+mensal"
FAV_X         := 577
JANELA_PARAM  := { x: 1112, y: 662, w: 226, h: 28, t: "i)demonstrativo" }
OK_X := 1383, OK_Y := 715
FECHAR_X := 1383, FECHAR_Y := 749
LER_PARAM     := [1126, 700, 186, 98]
TITULO_REL    := "demonstrativo\s+mensal"
; ---------------------------------------------------------------------------------

EXE        := "ahk_exe AppController.exe"
CFG        := Arg("/cfg") != "" ? Arg("/cfg") : A_ScriptDir "\config.ini"
TOKEN      := Trim(IniRead(CFG, "Robo", "Token", ""))
if (TOKEN = "" && Arg("/cfg") = "")               ; usa o mesmo token ja guardado no robo de Ferias
    TOKEN  := Trim(IniRead(A_ScriptDir "\..\Robo-Programacao-Ferias\config.ini", "Robo", "Token", ""))
SITE       := RTrim(IniRead(CFG, "Robo", "Site", "https://simplescontabeis.com.br"), "/")
PASTA      := RTrim(IniRead(CFG, "Robo", "Pasta", "G:\Meu Drive\Relatorios Dominio"), "\")
LIMITE_MIN := Number(IniRead(CFG, "Robo", "LimiteRepeticaoMinutos", "120"))
MODO_LIGADO     := Arg("/ligado") != ""
SO         := Arg("/so")
HOJE := "", HOJE_BARRA := "", PER_INI := "", PER_FIM := "", ARQ_LOG := ""
RODANDO := false, PARAR := ""                     ; PARAR = quem mandou parar
P_TOTAL := 0, P_FEITAS := 0, P_ATUAL := ""        ; andamento mostrado no site
ULT_CMD := 0, ULT_PROG := 0
DirCreate(A_ScriptDir "\logs")
DirCreate(A_ScriptDir "\guardados")
NovoDia()

NovoDia() {
    global HOJE, HOJE_BARRA, ARQ_LOG
    HOJE := FormatTime(A_Now, "ddMMyyyy"), HOJE_BARRA := FormatTime(A_Now, "dd/MM/yyyy")
    ARQ_LOG := A_ScriptDir "\logs\" FormatTime(A_Now, "yyyy-MM-dd_HHmmss") ".txt"
}

; So o robo que esta trabalhando responde as teclas (os outros ligados ignoram)
#HotIf RODANDO
^!q:: {
    global PARAR
    PARAR := "voce (Ctrl+Alt+Q)"
}
^!p:: Pause(-1)
#HotIf

; ------------------------------------------------------------------------ site
Http(metodo, rota, corpo := "") {
    q := ComObject("WinHttp.WinHttpRequest.5.1")
    if InStr(SITE, "https:")
        q.Option[9] := 0x800
    q.Open(metodo, SITE rota, false)
    q.SetTimeouts(5000, 5000, 8000, 10000)
    q.SetRequestHeader("X-Agent-Token", TOKEN)
    if (corpo != "")
        q.SetRequestHeader("Content-Type", "application/json; charset=utf-8")
    q.Send(corpo)
    if (q.Status != 200)
        throw Error("o site respondeu " q.Status (q.Status = 401 || q.Status = 403 ? " (token recusado)" : ""))
    return q.ResponseText
}

J(t) {
    t := StrReplace(StrReplace(t, "\", "\\"), '"', '\"')
    return '"' RegExReplace(t, "[\x00-\x1F]", " ") '"'
}

UsaSite() => TOKEN != "" && SO = ""

Progresso(rodando, iniciando := false) {
    global ULT_PROG
    if !UsaSite()
        return
    ULT_PROG := A_TickCount
    try Http("POST", "/api/dominio-agent/" CHAVE "-progresso", '{"rodando":' (rodando ? "true" : "false")
        . ',"total":' P_TOTAL ',"feitas":' P_FEITAS ',"atual":' (P_ATUAL = "" ? "null" : J(P_ATUAL))
        . ',"iniciando":' (iniciando ? "true" : "false") "}")
    catch as e
        Logar("   site: " e.Message)
}

Resultado(codigo, ok, erro := "") {
    if !UsaSite()
        return
    try Http("POST", "/api/dominio-agent/" CHAVE "-status", '{"itens":[{"codigoDominio":' J(codigo)
        . ',"ok":' (ok ? "true" : "false") (erro != "" ? ',"erro":' J(erro) : "") "}]}")
    catch as e
        Logar("   site: " e.Message)
}

; Mantem o robo "online" no site e obedece ao botao Parar. Chamado o tempo todo durante o trabalho.
Checar() {
    global ULT_CMD, PARAR
    if (UsaSite() && RODANDO) {
        if (A_TickCount - ULT_CMD > 20000) {
            ULT_CMD := A_TickCount
            try if InStr(Http("GET", "/api/dominio-agent/" CHAVE "-comando"), '"parar":true')
                PARAR := "site (botao Parar)"
        }
        if (A_TickCount - ULT_PROG > 60000)
            Progresso(true)
    }
    if (PARAR != "")
        throw Error("parado por: " PARAR)
}

Aguardar(ms) {
    fim := A_TickCount + ms
    while (A_TickCount < fim) {
        Checar()
        Sleep Min(1000, Max(1, fim - A_TickCount))
    }
}

; ---------------------------------------------------------------- utilidades
Logar(t) => FileAppend(FormatTime(A_Now, "HH:mm:ss") "  " t "`n", ARQ_LOG, "UTF-8")

Status(t) {
    static g := 0, c := 0
    A_IconTip := "Robo " NOME ": " SubStr(t, 1, 100)
    if (t = "") {
        if g
            g.Hide()
        return
    }
    if !g {
        g := Gui("+AlwaysOnTop -Caption +ToolWindow +E0x08000020")   ; nao rouba foco nem clique
        g.BackColor := "202020"
        g.SetFont("s11 cWhite", "Segoe UI")
        c := g.AddText("w620 h24", "")
    }
    c.Text := t
    g.Show("NoActivate x" (A_ScreenWidth - 660) " y" (A_ScreenHeight - 110))
}

Titulo(h) {
    try return WinGetTitle("ahk_id " h)
    return ""
}

; O Dominio Web desenha tudo dentro de UMA janela grande e sem titulo; as janelinhas
; (F8, parametros, avisos) nao existem para o Windows. Por isso sao reconhecidas pela imagem.
JanelaPrincipal() {
    for h in WinGetList(EXE) {
        try {
            WinGetPos(, , &w, , "ahk_id " h)
            if ((w > 1500 || WinGetMinMax("ahk_id " h) = -1) && !InStr(Titulo(h), "Lista de Programas"))
                return h
        }
    }
    return 0
}

; Onde cada janelinha aparece (tela 2560x1440) e o texto que a identifica
JANELAS := Map(
    "troca",  { x: 1020, y: 148, w: 420, h: 34, t: "i)troca\s+de\s+emp" },
    "param",  JANELA_PARAM,
    "info",   { x: 1037, y: 640, w: 490, h: 165, t: "i)on\s*balance" },
    "erro",   { x: 1086, y: 645, w: 395, h: 100, t: "i)erro\s+na\s+grava" },
    "aviso",  { x: 1150, y: 640, w: 270, h: 165, t: "i)sem\s*dados|aviso" },
    "salvar", { x: 0,    y: 22,  w: 330, h: 32, t: "i)salvar\s+em" })

Aberta(nome) {
    j := JANELAS[nome]
    return RegExMatch(Texto(Ler(j.x, j.y, j.w, j.h)), j.t) > 0
}

TituloTela() => Texto(Ler(0, 0, 900, 23))

; Tela inicial limpa = nada branco/cinza sobre o fundo verde
Limpa() {
    return !PixelSearch(&a, &b, 110, 135, 2450, 1310, 0xF0F0F0, 2)
        && !PixelSearch(&a, &b, 110, 135, 2450, 1310, 0xFFFFFF, 2)
}

Esperar(nome, seg, sumir := false) {
    fim := A_TickCount + seg * 1000
    while (A_TickCount < fim) {
        if (sumir ? !Aberta(nome) : Aberta(nome))
            return true
        Sleep 300
    }
    return false
}

ConexaoCaiu() => WinExist("GO-Global", "reconnect") || WinExist("GO-Global", "dropped")

; So digita/clica se o Dominio estiver na frente. Se voce mexer em outra janela, ele traz de volta.
Foco() {
    Checar()
    if ConexaoCaiu()
        throw Error("a conexao do Dominio Web caiu")
    p := JanelaPrincipal()
    if !p
        throw Error("o Dominio foi fechado")
    if WinActive(EXE) && !InStr(Titulo(WinExist("A")), "Lista de Programas")
        return
    try WinActivate("ahk_id " p)
    if !WinWaitActive("ahk_id " p, , 5)
        throw Error("nao consegui trazer o Dominio para a frente")
    Sleep 500
}

Tecla(k) {
    Foco()
    Send k
    Sleep 250
}

Digitar(t) {
    Foco()
    SendText t
    Sleep 400
}

Clicar(x, y) {
    Foco()
    Click(x, y)
    Sleep 400
}

; ------------------------------------------------------------- leitura de tela
Ler(x, y, w, h, zoom := 3) {
    saida := A_Temp "\robo-" CHAVE "-ocr.txt"
    try FileDelete(saida)
    RunWait('powershell.exe -NoProfile -ExecutionPolicy Bypass -File "' A_ScriptDir '\ler-tela.ps1" '
        . x " " y " " w " " h ' "' saida '" ' zoom, , "Hide")
    r := []
    if !FileExist(saida)
        return r
    for l in StrSplit(FileRead(saida, "UTF-8"), "`n", "`r") {
        p := StrSplit(l, "|", , 5)
        if (p.Length = 5)
            r.Push({ x: Integer(p[1]), y: Integer(p[2]), w: Integer(p[3]), h: Integer(p[4]), t: p[5] })
    }
    return r
}

Texto(linhas) {
    s := ""
    for l in linhas
        s .= l.t " / "
    return s
}

; A empresa ativa aparece no canto superior direito: "NOME - 137"
EmpresaAtiva(codigo) {
    lido := ""
    ; 1o a linha inteira; depois so o pedaco do codigo, bem ampliado (com nome curto e codigo
    ; afastado, ex. "JB RODRIGUES      - 14012", o OCR perde o codigo na linha inteira)
    for r in [[290, 66, 285, 30, 3], [290, 66, 285, 30, 4], [80, 64, 76, 34, 8], [60, 64, 56, 34, 8], [90, 64, 86, 34, 8], [70, 64, 66, 34, 10]] {
        for l in Ler(A_ScreenWidth - r[1], r[2], r[3], r[4], r[5]) {
            lido .= l.t " / "
            t := RegExReplace(l.t, "[\s.]")
            t := StrReplace(StrReplace(StrReplace(t, "O", "0", true), "l", "1", true), "I", "1", true)
            if RegExMatch(t, "[-–—¯−_~](\d+)$", &m) && m[1] = codigo
                return true
        }
    }
    Logar("   canto da tela: " lido "(esperava " codigo ")")
    return false
}

; --------------------------------------------------------------------- passos
; Aviso so informativo da Escrita Fiscal ("A integracao com o OnBalance sera descontinuada"): da OK
FecharInfo() {
    if !Aberta("info")
        return false
    Clicar(1470, 779)
    Sleep 3000
    return true
}

; Espera sumir qualquer janela inesperada (rotina automatica do Dominio etc.). Nao clica nela.
TelaLivre() {
    fim := A_TickCount + 15 * 60000
    Loop {
        if Limpa()
            return
        if FecharInfo()
            continue
        if (A_Index <= 3) {                       ; avisos simples fecham com Esc
            Tecla("{Esc}")
            Sleep 1200
            continue
        }
        if (A_Index = 4)
            Logar("   janela inesperada: " SubStr(Texto(Ler(110, 135, 2340, 1170, 2)), 1, 600) " - aguardo fechar (ate 15 min)")
        Status("Ha uma janela aberta no Dominio. Aguardando fechar...")
        Checar()
        if (A_TickCount > fim)
            throw Error("uma janela inesperada continua aberta no Dominio")
        Sleep 5000
    }
}

FecharTudo() {
    Foco()
    if Limpa()
        return
    FecharInfo()
    if Aberta("salvar")
        Tecla("{Esc}"), Sleep(1200)
    if Aberta("erro")
        Clicar(1426, 775), Sleep(1500)
    if Aberta("aviso")
        Clicar(1334, 772), Sleep(1500)            ; OK do aviso
    if InStr(TituloTela(), "[") || PreviaAberta() {
        Clicar(49, 141)                           ; X pequeno da previa do relatorio
        Sleep 2500
    }
    Loop 3 {
        if !Aberta("param")
            break
        Clicar(FECHAR_X, FECHAR_Y)
        Sleep 1500
    }
}

; Previa do relatorio: folha branca encostada na barra lateral
PreviaAberta() => PixelGetColor(2000, 1000) = 0xFFFFFF && PixelGetColor(2300, 1000) = 0xFFFFFF

TrocarEmpresa(codigo) {
    Clicar(1230, 1250)                            ; area vazia: da foco
    Tecla("{F8}")
    if !Esperar("troca", 20)
        throw Error("a troca de empresa (F8) nao abriu")
    Sleep 800
    Tecla("^a")
    Digitar(codigo)
    Sleep 1800
    Tecla("{Enter}")
    fim := A_TickCount + 45000
    Loop {
        Sleep 500
        if FecharInfo()
            continue
        if !Aberta("troca")
            break
        if (A_TickCount > fim)
            throw Error("a troca de empresa nao fechou (o codigo existe neste modulo?)")
    }
    Sleep 4000
    TelaLivre()                                   ; avisos de vencimento de contrato etc.
    Loop 4 {
        if EmpresaAtiva(codigo) {
            TelaLivre()
            return
        }
        Sleep 3000
        TelaLivre()
    }
    throw Error("nao confirmei a empresa " codigo " no canto da tela")
}

; Le o menu Favoritos e clica no item certo, em qualquer posicao que ele esteja
AbrirRelatorio() {
    Loop 2 {
        Clicar(FAV_X, 53)                           ; menu Favoritos
        Sleep 1500
        linhas := Ler(FAV_X - 36, 68, 420, 420)
        for l in linhas {
            if RegExMatch(l.t, ITEM_FAVORITO) {
                Clicar(l.x + l.w // 2, l.y + l.h // 2)
                if Esperar("param", 20) {
                    Sleep 800
                    return
                }
                break
            }
        }
        Logar("   menu Favoritos lido: " Texto(linhas))
        Tecla("{Esc}"), Tecla("{Esc}")
        Sleep 1000
    }
    throw Error("nao achei '" NOME "' em Favoritos")
}

; "ok" = tem relatorio; "vazio" = Sem dados para emitir
Gerar() {
    PreencherParametros()
    Logar("   tela de parametros: " Texto(Ler(LER_PARAM*)))
    Clicar(OK_X, OK_Y)
    fim := A_TickCount + 300000
    pronto := 0
    while (A_TickCount < fim) {
        Checar()
        Sleep 800
        if Aberta("aviso") {
            t := Texto(Ler(1150, 640, 270, 165))
            if RegExMatch(t, "i)sem\s*dados|emitir")
                return "vazio"
            throw Error("aviso do Dominio: " t)
        }
        if Aberta("param") {                      ; o clique se perdeu
            if (Mod(A_Index, 5) = 0)
                Clicar(OK_X, OK_Y)
            continue
        }
        if (PreviaAberta() && RegExMatch(Texto(Ler(66, 129, 1440, 130, 2)), "i)emiss.o|" TITULO_REL)) {
            if (++pronto >= 2)
                return "ok"
        } else
            pronto := 0
    }
    throw Error("o relatorio nao apareceu em 5 minutos")
}

; O OCR troca letras (leu "Relatonos" por "Relatorios"): aceita ate 3 diferencas
Parecido(a, b) {
    a := RegExReplace(StrLower(a), "[^\p{L}\d]"), b := RegExReplace(StrLower(b), "[^\p{L}\d]")
    ant := []
    Loop StrLen(b) + 1
        ant.Push(A_Index - 1)
    Loop Parse, a {
        i := A_Index, ca := A_LoopField, cur := [i]
        Loop Parse, b
            cur.Push(Min(ant[A_Index + 1] + 1, cur[A_Index] + 1, ant[A_Index] + (ca = A_LoopField ? 0 : 1)))
        ant := cur
    }
    return ant[ant.Length] <= 3
}

; Ctrl+D. Se o Dominio responder "Ocorreu um erro na gravacao do relatorio", da OK e pede de novo
AbrirSalvar() {
    Loop 3 {
        if (CHAVE = "comparativo")                ; na Contabilidade: botao PDF da lateral
            Clicar(33, 348)
        else
            Tecla("^d")
        fim := A_TickCount + 90000
        while (A_TickCount < fim) {
            Checar()
            if Aberta("salvar")
                return
            if Aberta("erro") {
                Logar("   o Dominio avisou erro na gravacao do relatorio - dei OK e vou tentar salvar de novo")
                Clicar(1426, 775)
                if Esperar("salvar", 8)
                    return
                break
            }
            Sleep 500
        }
    }
    throw Error("a janela Salvar em PDF nao abriu")
}

IrParaPasta() {
    nome := RegExReplace(PASTA, "^.*\\")
    Loop 2 {
        linhas := Ler(100, 54, 262, 28), lido := Texto(linhas)
        for l in linhas
            if Parecido(l.t, nome)
                return
        Logar("   pasta na janela de salvar: " lido)
        if (A_Index = 2)
            break
        Clicar(52, 265)                           ; This PC
        Sleep 4000
        Tecla("+{Tab}")
        Sleep 1500
        for parte in StrSplit("client " StrLower(StrReplace(PASTA, ":")), "\") {
            for ch in StrSplit(parte)
                Foco(), SendText(ch), Sleep(80)
            Sleep 1200
            Tecla("{Enter}")
            Sleep 4000
        }
    }
    throw Error("a janela de salvar nao esta na pasta " nome)
}

Salvar(codigo, arquivo) {
    if !EmpresaAtiva(codigo)
        throw Error("empresa na tela diferente de " codigo " - nao salvei")
    AbrirSalvar()
    Sleep 2500
    IrParaPasta()
    Clicar(299, 388)                              ; campo File name
    Tecla("{Home}")
    Tecla("+{End}")
    Digitar(arquivo)
    Tecla("{Enter}")
    fim := A_TickCount + 90000
    while (A_TickCount < fim) {
        Checar()
        if FileExist(PASTA "\" arquivo) && FileGetSize(PASTA "\" arquivo) > 0 {
            Sleep 1500
            return
        }
        Sleep 1000
    }
    throw Error("o PDF nao apareceu na pasta")
}

; Confere a data dentro do PDF (usa o pdftotext do Git, se existir)
ConferirPdf(caminho) {
    exe := "C:\Program Files\Git\mingw64\bin\pdftotext.exe"
    if !FileExist(exe)
        return "sem conferencia do conteudo"
    out := A_Temp "\robo-" CHAVE "-pdf.txt"
    try FileDelete(out)
    RunWait('"' exe '" -layout -enc UTF-8 "' caminho '" "' out '"', , "Hide")
    t := FileExist(out) ? FileRead(out, "UTF-8") : ""
    if !RegExMatch(t, PadraoPdf())
        throw Error("o PDF nao esta com a data/periodo pedido")
    return "data/periodo conferido"
}

Processar(codigo, tentativas) {
    arquivo := NomeArquivo(codigo)
    destino := PASTA "\" arquivo
    guardado := ""
    if FileExist(destino) {                       ; ja existe de hoje: guarda copia ate o novo dar certo
        guardado := A_ScriptDir "\guardados\" A_TickCount "_" arquivo
        FileMove(destino, guardado)
    }
    erro := "", res := ""
    Loop tentativas {
        try {
            FecharTudo()
            TelaLivre()
            TrocarEmpresa(codigo)
            AbrirRelatorio()
            res := Gerar()
            if (res = "ok") {
                Salvar(codigo, arquivo)
                Logar("   PDF salvo, " ConferirPdf(destino))
            } else if !EmpresaAtiva(codigo)
                throw Error("sem dados, mas a empresa na tela nao e a " codigo)
            FecharTudo()
            return { r: res, e: "" }
        } catch as e {
            erro := e.Message, res := ""
            Logar("   tentativa " A_Index " falhou: " erro)
            if FileExist(destino)                 ; salvou algo que nao passou na conferencia
                FileMove(destino, A_ScriptDir "\guardados\SUSPEITO_" A_TickCount "_" arquivo)
            if (PARAR != "" || ConexaoCaiu() || !JanelaPrincipal())
                break
            Sleep 3000
        }
    }
    if (guardado != "" && !FileExist(destino))
        FileMove(guardado, destino)
    try FecharTudo()
    return { r: "falhou", e: erro }
}

PreencherParametros() {
    Clicar(1221, 740)                               ; periodo inicial
    Tecla("{Home}")
    Digitar(StrReplace(PER_INI, "/"))
    Clicar(1221, 764)                               ; periodo final
    Tecla("{Home}")
    Digitar(StrReplace(PER_FIM, "/"))
}
NomeArquivo(codigo) => "demonstrativo_mensal_" codigo "_" StrReplace(PER_INI, "/") "_" StrReplace(PER_FIM, "/") ".pdf"
PadraoPdf() => "i)\b01/" PER_INI "\s*(a|-)\s*" UltimoDia(PER_FIM)
DescPeriodo() => ", periodo " PER_INI " a " PER_FIM

; Periodo "MM/AAAA" mandado pelo site; sem site: janeiro ate o mes anterior
DefinirPeriodo(body) {
    global PER_INI, PER_FIM
    PER_FIM := FormatTime(DateAdd(FormatTime(A_Now, "yyyyMM") "01", -1, "Days"), "MM/yyyy")
    PER_INI := "01/" SubStr(PER_FIM, 4)
    if RegExMatch(body, '"periodoFim":"(\d\d/\d{4})"', &f) && RegExMatch(body, '"periodoIni":"(\d\d/\d{4})"', &i)
        PER_INI := i[1], PER_FIM := f[1]
    ; em janeiro o padrao do site sai invertido (01/2027 a 12/2026): usa o ano do mes final
    if (SubStr(PER_INI, 4) SubStr(PER_INI, 1, 2) > SubStr(PER_FIM, 4) SubStr(PER_FIM, 1, 2))
        PER_INI := "01/" SubStr(PER_FIM, 4)
}

UltimoDia(mmaaaa) {
    d := SubStr(mmaaaa, 4) SubStr(mmaaaa, 1, 2) "01"
    return FormatTime(DateAdd(SubStr(DateAdd(d, 32, "Days"), 1, 6) "01", -1, "Days"), "dd/MM/yyyy")
}

; ------------------------------------------------------------ lista de empresas
ListaEmpresas() {
    r := []
    if (TOKEN != "") {
        body := Http("GET", "/api/dominio-agent/empresas-" CHAVE), pos := 1
        while (pos := RegExMatch(body, '"codigoDominio":"(\d+)","nome":"((?:[^"\\]|\\.)*)"', &m, pos))
            r.Push({ c: m[1], n: StrReplace(StrReplace(m[2], '\"', '"'), "\\", "\") }), pos += m.Len[0]
        return r
    }
    for l in StrSplit(FileRead(A_ScriptDir "\empresas.txt", "UTF-8"), "`n", "`r")
        if RegExMatch(l, "^\s*(\d+)\s*;?\s*(.*)$", &m)
            r.Push({ c: m[1], n: m[2] })
    return r
}

Diagnostico() {
    s := "Tela " A_ScreenWidth "x" A_ScreenHeight " escala " Round(A_ScreenDPI / 96 * 100) "%`n"
    p := JanelaPrincipal()
    s .= "Dominio: " (p ? "aberto" : "NAO ENCONTRADO") "`n"
    s .= "Barra de titulo: " TituloTela() "`n"
    s .= "Tela limpa: " (Limpa() ? "sim" : "nao") "`n"
    s .= "Canto direito: " Texto(Ler(A_ScreenWidth - 290, 66, 285, 30)) "`n"
    Logar(s)
    FileOpen(A_ScriptDir "\diagnostico.txt", "w", "UTF-8").Write(s)
}

; ------------------------------------------------------------------- principal
; Clica no logo DOMINIO e escolhe o modulo pelo nome lido no menu
EntrarNoModulo() {
    if PreviaAberta() {
        Clicar(49, 141)
        Sleep 2500
    }
    TelaLivre()
    Logar("entrando no modulo (estava em: " TituloTela() ")")
    Clicar(49, 77)
    Sleep 2500
    linhas := Ler(50, 178, 125, 560)
    for l in linhas {
        if RegExMatch(l.t, MODULO_MENU) {
            Clicar(l.x + l.w // 2, l.y + l.h // 2)
            fim := A_TickCount + 60000
            while (A_TickCount < fim) {
                Aguardar(2000)
                FecharInfo()
                if RegExMatch(TituloTela(), MODULO_TITULO) {
                    Aguardar(5000)
                    TelaLivre()
                    return true
                }
            }
            return false
        }
    }
    Logar("menu de modulos lido: " Texto(linhas))
    Tecla("{Esc}")
    return false
}

; Traz o Dominio (no modulo certo) para a frente; se estiver fechado, espera voce abrir ate o prazo
EsperarDominio(fim) {
    global P_ATUAL
    Loop {
        Checar()
        p := ConexaoCaiu() ? 0 : JanelaPrincipal()
        if p {
            try {
                WinActivate("ahk_id " p)
                WinMaximize("ahk_id " p)
                Sleep 1500
                t := TituloTela()
                if RegExMatch(t, MODULO_TITULO)
                    return
                if RegExMatch(t, "i)vers.o") && EntrarNoModulo()
                    return
            }
        }
        if (A_TickCount > fim)
            throw Error("o Dominio nao esta aberto na tela")
        if (A_Index = 1)
            Logar("aguardando o Dominio aberto e logado")
        P_ATUAL := "Aguardando o Dominio ser aberto"
        Status("Abra o Dominio e faca o login. Eu continuo sozinho.")
        Aguardar(10000)
    }
}

; Executa tudo: 1a passada em todas e depois repete so as que deram erro.
; Devolve o texto do resultado.
Executar(body := "") {
    static trava := DllCall("CreateMutex", "ptr", 0, "int", 0, "str", "RoboDominioTela", "ptr")
    global RODANDO, PARAR, P_TOTAL, P_FEITAS, P_ATUAL
    NovoDia()
    RODANDO := true, PARAR := "", P_TOTAL := 0, P_FEITAS := 0, P_ATUAL := "Preparando"
    com := "", sem := "", motivo := "", nc := 0, ns := 0, fila := [], erros := Map()
    DllCall("SetThreadExecutionState", "uint", 0x80000003)          ; nao deixa a tela apagar
    Progresso(true, MODO_LIGADO)                                         ; avisa o site que comecou
    comTrava := false
    try {
        while !comTrava {                                           ; nunca dois robos na tela ao mesmo tempo
            x := DllCall("WaitForSingleObject", "ptr", trava, "uint", 0, "uint")
            if (comTrava := (x = 0 || x = 0x80))
                break
            if (A_Index = 1)
                Logar("esperando outro robo do Dominio terminar")
            P_ATUAL := "Esperando outro robo terminar"
            Status(P_ATUAL "...")
            Aguardar(5000)
        }
        if (body = "" && UsaSite())
            body := Http("GET", "/api/dominio-agent/" CHAVE "-comando")
        DefinirPeriodo(body)
        if !DirExist(PASTA)
            throw Error("nao encontrei a pasta " PASTA " - abra o Google Drive")
        if (A_ScreenWidth != 2560 || A_ScreenHeight != 1440 || A_ScreenDPI != 96)
            throw Error("a tela precisa estar em 2560x1440, escala 100% (agora " A_ScreenWidth "x" A_ScreenHeight ", " Round(A_ScreenDPI / 96 * 100) "%)")
        if (SO != "") {
            for c in StrSplit(SO, ",", " ")
                fila.Push({ c: c, n: "(teste)" })
        } else
            fila := ListaEmpresas()
        if (fila.Length = 0)
            throw Error("nenhuma empresa marcada para exportar")
        P_TOTAL := fila.Length
        Logar("Lista: " fila.Length " empresa(s), origem: " (SO != "" ? "teste" : TOKEN != "" ? "site" : "empresas.txt") DescPeriodo())
        EsperarDominio(A_TickCount + 15 * 60000)
        limite := 0
        Loop {
            rodada := A_Index, falhas := []
            if (rodada > 1) {
                if !limite
                    limite := A_TickCount + Round(LIMITE_MIN * 60000)
                if (A_TickCount >= limite) {
                    motivo := "Repeti as que falharam por " LIMITE_MIN " minutos e parei."
                    break
                }
                espera := Min([15, 60, 120, 300][Min(rodada - 1, 4)] * 1000, Max(1000, limite - A_TickCount))
                P_ATUAL := "Vou repetir " fila.Length " empresa(s) com erro"
                Status(P_ATUAL " (rodada " rodada ")")
                Logar("--- rodada " rodada ": repetindo " fila.Length " com erro, em " espera // 1000 " s")
                Aguardar(espera)
                EsperarDominio(Max(limite, A_TickCount + 1000))
            }
            for i, e in fila {
                P_ATUAL := e.c " - " e.n (rodada > 1 ? " (repeticao " rodada - 1 ")" : "")
                Status(i "/" fila.Length "  " P_ATUAL "   (parar: Ctrl+Alt+Q)")
                Logar(i "/" fila.Length " empresa " P_ATUAL)
                Progresso(true)
                try
                    x := (ConexaoCaiu() || !JanelaPrincipal()) ? { r: "falhou", e: "o Dominio fechou ou a conexao caiu" }
                        : Processar(e.c, rodada = 1 ? 2 : 1)
                catch as er
                    x := { r: "falhou", e: er.Message }
                Logar("   resultado: " x.r " " x.e)
                if (x.r = "falhou") {
                    falhas.Push(e), erros[e.c] := x.e
                    if (PARAR != "") {                              ; as que nem comecaram tambem ficam pendentes
                        Loop fila.Length - i
                            falhas.Push(fila[i + A_Index]), erros[fila[i + A_Index].c] := "nao processada"
                        fila := falhas
                        Checar()
                    }
                    continue
                }
                if (x.r = "ok")
                    com .= "   " e.c " - " e.n "`n", nc++, Resultado(e.c, true)
                else
                    sem .= "   " e.c " - " e.n "`n", ns++, Resultado(e.c, false, "Sem dados para emitir")
                P_FEITAS++
            }
            fila := falhas
            if (fila.Length = 0)
                break
        }
    } catch as err
        motivo := err.Message
    fal := ""
    for e in fila {
        m := erros.Has(e.c) ? erros[e.c] : "nao processada"
        fal .= "   " e.c " - " e.n ": " m "`n"
        if (m != "nao processada" && !InStr(m, "parado por"))      ; so erro de verdade vai para o site
            Resultado(e.c, false, m)
    }
    rel := StrUpper(NOME) " - " FormatTime(A_Now, "dd/MM/yyyy HH:mm") "`n"
        . (motivo != "" ? "ATENCAO: " motivo "`n" : "") "`n"
        . "PDF SALVO (" nc ")`n" com "`nSEM DADOS PARA EMITIR (" ns ")`n" sem "`nFALTARAM (" fila.Length ")`n" fal
    arq := A_ScriptDir "\logs\resultado_" FormatTime(A_Now, "yyyy-MM-dd_HHmmss") ".txt"
    FileAppend(rel, arq, "UTF-8")
    Logar("concluido: " nc " salvos, " ns " sem dados, " fila.Length " faltaram. " motivo)
    RODANDO := false, PARAR := "", P_ATUAL := ""
    if comTrava
        DllCall("ReleaseMutex", "ptr", trava)
    Progresso(false)                                                ; por ultimo: libera os outros robos
    DllCall("SetThreadExecutionState", "uint", 0x80000000)
    Status("")
    return arq
}

PedirToken() {
    global TOKEN
    c := InputBox("Cole aqui o token do agente do Dominio.`nE o mesmo dos seus outros robos (linha AGENTE_TOKEN).`n`nEle fica guardado so neste computador, no config.ini.",
        "Robo " NOME " - ligar ao site", "w460 h190 Password")
    if (c.Result != "OK" || Trim(c.Value, " `t`"") = "")
        return false
    TOKEN := Trim(c.Value, " `t`"")
    try Http("GET", "/api/dominio-agent/empresas-" CHAVE)
    catch as e {
        TOKEN := ""
        MsgBox("Nao deu certo: " e.Message "`n`nConfira o token e tente de novo.", "Robo " NOME, "Icon! 0x40000")
        return PedirToken()
    }
    IniWrite(TOKEN, CFG, "Robo", "Token")
    return true
}

; Fica ligado: pergunta ao site a cada 10 s
Ligado() {
    global TOKEN
    while (TOKEN = "")
        if !PedirToken()
            ExitApp
    ultimo := ""
    zerou := false
    Loop {
        aviso := "ligado, aguardando a ordem do site"
        try {
            if !zerou {                           ; ligar o robo nunca dispara um pedido antigo
                Http("POST", "/api/dominio-agent/" CHAVE "/boot", "{}")
                zerou := true
            }
            body := Http("GET", "/api/dominio-agent/" CHAVE "-comando")
            if InStr(body, '"deveRodar":true')
                Executar(body)
        } catch as e {
            aviso := "sem contato com o site: " e.Message
        }
        if (aviso != ultimo) {
            Logar(aviso)
            ultimo := aviso
        }
        A_IconTip := "Robo " NOME ": " SubStr(aviso, 1, 100)
        Sleep 10000
    }
}

AoSair(*) {
    if RODANDO
        Progresso(false)
}
OnExit(AoSair)

if (Arg("/diagnostico") != "") {
    Diagnostico()
    ExitApp
}
if MODO_LIGADO
    Ligado()
arq := Executar()
Run('notepad.exe "' arq '"')
if UsaSite()                                      ; volta a ficar ligado, esperando o site
    Run('"' A_AhkPath '" "' A_ScriptFullPath '" /ligado')
ExitApp
