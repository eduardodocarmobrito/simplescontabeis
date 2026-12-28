#Requires AutoHotkey v2.0
#SingleInstance Force
; ============================================================================
;  ROBO: QUANTIDADE DE FUNCIONARIOS POR EMPRESA (ativos, ferias e afastados)
;  robo-quantidade.ahk               roda agora
;  robo-quantidade.ahk /ligado       fica ligado, esperando a ordem do site
;  robo-quantidade.ahk /diagnostico  mostra o que ele le
;  Caminho: Folha > Relatorios > Cadastrais > Empresas    (codigo e nome)
;           Folha > Relatorios > Cadastrais > Empregados  (modelo Simples, todas as empresas)
;  So emite relatorio; nao altera nada no Dominio.
;  Durante o trabalho: Ctrl+Alt+Q para, Ctrl+Alt+P pausa/continua
;  Posicoes medidas em 28/12/2026, tela 2560x1440, escala 100%.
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

NOME          := "Quantidade de Funcionarios"
CHAVE         := "quantidade"
MODULO_TITULO := "i)Folha"
MODULO_MENU   := "i)^\W*Folha"
; As duas telas de relatorio: item do menu, titulo, botoes OK/Fechar e o que aparece na previa
REL_EMPRESAS   := { item: "i)^\W*Empresas\W*$", jan: { x: 985, y: 498, w: 480, h: 150, t: "i)quadro\s+societ" },
    ok: [1526, 527], fechar: [1526, 682], previa: "i)cadastro\s+de\s+emp" }
REL_EMPREGADOS := { item: "i)^\W*Empregados\W*$", jan: { x: 955, y: 579, w: 400, h: 26, t: "i)^\W*Empregados" },
    ok: [1547, 639], fechar: [1547, 730], previa: "i)empregados\W+simples" }
JANELA_PARAM  := REL_EMPREGADOS.jan
FECHAR_X := 1547, FECHAR_Y := 730

EXE        := "ahk_exe AppController.exe"
CFG        := Arg("/cfg") != "" ? Arg("/cfg") : A_ScriptDir "\config.ini"
TOKEN      := Trim(IniRead(CFG, "Robo", "Token", ""))
if ((TOKEN = "" || InStr(TOKEN, "COLE_AQUI")) && Arg("/cfg") = "")   ; usa o mesmo token ja guardado no robo de Ferias
    TOKEN  := Trim(IniRead(A_ScriptDir "\..\Robo-Programacao-Ferias\config.ini", "Robo", "Token", ""))
SITE       := RTrim(IniRead(CFG, "Robo", "Site", "https://simplescontabeis.com.br"), "/")
MODO_LIGADO := Arg("/ligado") != ""
PASTA      := RTrim(IniRead(CFG, "Robo", "Pasta", "G:\Meu Drive\Relatorios Dominio"), "\")
PYTHON     := IniRead(CFG, "Robo", "Python", "python")
HOJE := "", HOJE_BARRA := "", ARQ_LOG := ""
RODANDO := false, PARAR := ""                     ; PARAR = quem mandou parar
P_TOTAL := 3, P_FEITAS := 0, P_ATUAL := ""        ; etapa mostrada no site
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
UsaSite() => TOKEN != ""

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

Resultado(erro) {
    if !UsaSite()
        return
    if (erro != "")
        corpo := '{"ok":false,"erro":' J(erro) "}"
    else if RegExMatch(RESUMO, "empresas=(\d+) ativos=(\d+) ferias=(\d+) afastados=(\d+)", &m)
        corpo := '{"ok":true,"empresas":' m[1] ',"ativos":' m[2] ',"ferias":' m[3] ',"afastados":' m[4] "}"
    else
        return
    try Http("POST", "/api/dominio-agent/" CHAVE "-resultado", corpo)
    catch as e
        Logar("   site: " e.Message)
}

; Mantem o robo "online" no site e obedece ao pedido de parar. Chamado o tempo todo durante o trabalho.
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

Etapa(n, texto) {
    global P_FEITAS, P_ATUAL
    P_FEITAS := n, P_ATUAL := texto
    Progresso(true)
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

; ------------------------------------------------------------ lista de empresas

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

; ------------------------------------------------------------------- relatorios
; Procura o item pelo nome lido na tela, em qualquer altura que ele esteja no menu
ItemMenu(x, y, w, h, padrao) {
    linhas := Ler(x, y, w, h)
    for l in linhas
        if RegExMatch(l.t, padrao) {
            Clicar(l.x + l.w // 2, l.y + l.h // 2)
            Sleep 1500
            return true
        }
    Logar("   menu lido: " Texto(linhas))
    return false
}

AbrirRelatorio(r) {
    global FECHAR_X, FECHAR_Y
    JANELAS["param"] := r.jan, FECHAR_X := r.fechar[1], FECHAR_Y := r.fechar[2]
    Loop 2 {
        Clicar(388, 53)                           ; menu Relatorios
        Sleep 1500
        if ItemMenu(345, 68, 320, 460, "i)^\W*Cadastrais") && ItemMenu(705, 305, 300, 480, r.item) {
            if Esperar("param", 20) {
                Sleep 800
                return
            }
        }
        Loop 3
            Tecla("{Esc}")
        Sleep 1000
    }
    throw Error("nao consegui abrir Relatorios > Cadastrais")
}

; Modelo Simples, ordem de codigo e todas as empresas
ParametrosEmpregados() {
    Clicar(1547, 669)                             ; Empresas...
    ok := false
    Loop 20 {
        Sleep 500
        if (ok := RegExMatch(Texto(Ler(1098, 505, 300, 26)), "i)selecionar"))
            break
    }
    if !ok
        throw Error("a lista de empresas nao abriu")
    Clicar(1408, 614)                             ; Todas
    Sleep 1200
    if !PixelSearch(&a, &b, 1110, 662, 1330, 880, 0x0078D7, 20)
        throw Error("as empresas nao ficaram marcadas")
    Clicar(1407, 552)                             ; OK
    if !Esperar("param", 15)
        throw Error("a lista de empresas nao fechou")
    Sleep 1000
    if !RegExMatch(Texto(Ler(1240, 742, 225, 30)), "i)simples") {
        Clicar(1458, 759)
        Sleep 1000
        if !ItemMenu(1304, 768, 164, 110, "i)^\W*simples")
            throw Error("nao achei o modelo Simples")
    }
    t := Texto(Ler(1240, 742, 225, 30)), o := Texto(Ler(1240, 640, 230, 24))
    Logar("   modelo: " t " ordem: " o)
    if !RegExMatch(t, "i)simples")
        throw Error("o modelo nao ficou em Simples (li " t ")")
    if !RegExMatch(o, "i)c.digo")
        throw Error("a ordem das empresas nao esta por Codigo (li " o ")")
}

; A copia do Dominio para o Google Drive as vezes para no meio. Aqui so olha o tamanho e abre para
; conferir a marca de fim depois de 8 s sem crescer. true = completo, false = veio pela metade
EsperarPdf(arq, fim) {
    ant := -1, parado := A_TickCount
    Loop {
        Sleep 1000
        Checar()
        t := FileExist(arq) ? FileGetSize(arq) : 0
        if (t != ant)
            ant := t, parado := A_TickCount
        else if (t > 0 && A_TickCount - parado > 8000) {
            h := FileOpen(arq, "r")
            h.Pos := Max(0, t - 1000)
            b := Buffer(1000, 0), h.RawRead(b), h.Close()
            if InStr(StrGet(b, 1000, "CP1252"), "%%EOF")
                return true
            if (A_TickCount - parado > 15000)
                return false
            Sleep 5000
        }
        if (A_TickCount > fim)
            throw Error("o PDF nao apareceu na pasta")
    }
}

; Emite o relatorio, salva o PDF e devolve o texto dele
Emitir(r, nome) {
    Status("Emitindo: " nome "   (parar: Ctrl+Alt+Q)")
    FecharTudo()
    TelaLivre()
    AbrirRelatorio(r)
    if (r = REL_EMPREGADOS)
        ParametrosEmpregados()
    Clicar(r.ok*)
    fim := A_TickCount + 600000, pronto := 0
    Loop {
        Sleep 1000
        Checar()
        if (A_TickCount > fim)
            throw Error("o relatorio de " nome " nao apareceu em 10 minutos")
        if Aberta("aviso")
            throw Error("aviso do Dominio: " Texto(Ler(1150, 640, 270, 165)))
        if (PreviaAberta() && RegExMatch(Texto(Ler(66, 129, 1440, 130, 2)), r.previa)) {
            if (++pronto >= 2)
                break
        } else {
            pronto := 0
            if (Mod(A_Index, 15) = 0 && Aberta("param"))   ; o clique se perdeu
                Clicar(r.ok*)
        }
    }
    Status("Salvando: " nome)
    destino := A_ScriptDir "\guardados\" nome "_" HOJE ".pdf"
    Loop {
        vez := A_Index
        arquivo := "robo_" nome "_" FormatTime(A_Now, "ddMMyyyy_HHmmss") ".pdf", origem := PASTA "\" arquivo
        Logar("salvando " nome (vez > 1 ? " de novo" : ""))
        AbrirSalvar()
        Sleep 2500
        IrParaPasta()
        Clicar(299, 388)                          ; campo File name
        Tecla("{Home}")
        Tecla("+{End}")
        Digitar(arquivo)
        Tecla("{Enter}")
        if EsperarPdf(origem, A_TickCount + 240000)
            break
        Logar("   o arquivo chegou pela metade no Google Drive")
        GuardarSobras()
        if (vez = 4)
            throw Error("o PDF de " nome " chegou pela metade 4 vezes")
    }
    Loop 10 {
        try {
            FileMove(origem, destino, true)
            break
        } catch as e {
            if (A_Index = 10)
                throw Error("nao consegui mover o PDF de " nome ": " e.Message)
            Sleep 2000
        }
    }
    txt := A_ScriptDir "\guardados\" nome ".txt"
    try FileDelete(txt)
    RunWait('"' PDFTOTEXT '" -table -enc UTF-8 "' destino '" "' txt '"', , "Hide")
    if !FileExist(txt)
        throw Error("nao consegui ler o PDF de " nome)
    FecharTudo()
    return txt
}

; Tira da pasta do Drive PDFs que este robo deixou la (interrompidos ou pela metade)
GuardarSobras() {
    Loop Files PASTA "\robo_emp*.pdf"
        try FileMove(A_LoopFileFullPath, A_ScriptDir "\guardados\sobra_" A_LoopFileName, true)
}

Contar(empregados, empresas) {
    global RESUMO
    destino := PASTA "\quantidade_de_funcionarios_" HOJE ".xlsx"
    novo := A_ScriptDir "\guardados\nova.xlsx", saida := A_ScriptDir "\guardados\contagem.txt"
    for a in [novo, saida]
        try FileDelete(a)
    RunWait(A_ComSpec ' /c ""' PYTHON '" "' A_ScriptDir '\montar-planilha.py" "' empregados '" "' empresas '" "' novo '" ' HOJE_BARRA ' > "' saida '" 2>&1"', , "Hide")
    RESUMO := FileExist(saida) ? Trim(FileRead(saida, "UTF-8"), " `r`n") : ""
    Logar("contagem: " RESUMO)
    if (SubStr(RESUMO, 1, 2) != "OK" || !FileExist(novo))
        throw Error("a conferencia da contagem nao fechou: " RESUMO)
    try FileMove(novo, destino, true)
    catch {                                       ; planilha de hoje aberta no Excel
        destino := PASTA "\quantidade_de_funcionarios_" HOJE "_" FormatTime(A_Now, "HHmm") ".xlsx"
        FileMove(novo, destino, true)
    }
    return destino
}

; ------------------------------------------------------------------- principal
Executar() {
    global RODANDO, PARAR, RESUMO, P_FEITAS, P_ATUAL
    NovoDia()
    RODANDO := true, PARAR := "", RESUMO := "", P_FEITAS := 0, P_ATUAL := "Preparando"
    Progresso(true, true)                         ; avisa o site que comecou (cancela o pedido)
    trava := DllCall("CreateMutex", "ptr", 0, "int", 0, "str", "RoboDominioTela", "ptr"), comTrava := false
    DllCall("SetThreadExecutionState", "uint", 0x80000003)
    planilha := "", erro := "", empresas := "", dia := ""
    try {
        if !FileExist(PDFTOTEXT)
            throw Error("nao encontrei o pdftotext (vem com o Git para Windows)")
        if !DirExist(PASTA)
            throw Error("nao encontrei a pasta " PASTA " - abra o Google Drive")
        if (A_ScreenWidth != 2560 || A_ScreenHeight != 1440 || A_ScreenDPI != 96)
            throw Error("a tela precisa estar em 2560x1440, escala 100%")
        while !comTrava {                         ; nunca dois robos na tela ao mesmo tempo
            x := DllCall("WaitForSingleObject", "ptr", trava, "uint", 0, "uint")
            if (comTrava := (x = 0 || x = 0x80))
                break
            if (A_Index = 1)
                Logar("esperando outro robo do Dominio terminar")
            P_ATUAL := "Esperando outro robo terminar"
            Status(P_ATUAL "...")
            Aguardar(5000)
        }
        Loop 4 {
            NovoDiaSeVirou()
            try {
                EsperarDominio(A_TickCount + 15 * 60000)
                if (empresas = "" || dia != HOJE) {
                    Etapa(0, "Emitindo a relacao de empresas")
                    empresas := Emitir(REL_EMPRESAS, "empresas"), dia := HOJE
                }
                Etapa(1, "Emitindo a relacao de empregados")
                empregados := Emitir(REL_EMPREGADOS, "empregados")
                Etapa(2, "Contando e conferindo")
                planilha := Contar(empregados, empresas)
                erro := ""
                break
            } catch as e {
                erro := e.Message
                Logar("tentativa " A_Index " falhou: " erro)
                if (PARAR != "" || A_Index = 4)
                    break
                try FecharTudo()
                Status("Deu erro, vou tentar de novo...")
                Aguardar([15, 60, 120][A_Index] * 1000)
            }
        }
    } catch as e
        erro := e.Message
    PARAR := ""
    Resultado(erro)
    if comTrava {
        try FecharTudo()
        GuardarSobras()
        DllCall("ReleaseMutex", "ptr", trava)
    }
    RODANDO := false, P_ATUAL := ""
    Progresso(false)                              ; por ultimo: libera os outros robos
    DllCall("SetThreadExecutionState", "uint", 0x80000000)
    Status("")
    Logar(erro = "" ? "concluido: " planilha : "NAO CONCLUIDO: " erro)
    return { arq: planilha, erro: erro }
}

; A situacao muda com a data do dia: se passou da meia-noite, usa a data nova
NovoDiaSeVirou() {
    global HOJE, HOJE_BARRA
    HOJE := FormatTime(A_Now, "ddMMyyyy"), HOJE_BARRA := FormatTime(A_Now, "dd/MM/yyyy")
}

; Fica ligado: pergunta ao site a cada 10 s
Ligado() {
    if (TOKEN = "") {
        MsgBox("Falta o Token no config.ini. Ele ja vem preenchido quando o robo e baixado pelo site.", "Robo " NOME, "Icon! 0x40000")
        ExitApp
    }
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
                Executar(), ultimo := ""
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

RESUMO := ""
PDFTOTEXT := IniRead(CFG, "Robo", "PdfToText", "C:\Program Files\Git\mingw64\bin\pdftotext.exe")
if (Arg("/diagnostico") != "") {
    Diagnostico()
    ExitApp
}
if MODO_LIGADO
    Ligado()
r := Executar()
if (Arg("/silencioso") = "") {
    if (r.erro = "")
        Run('"' r.arq '"')
    else
        MsgBox("Nao consegui terminar: " r.erro "`n`nDetalhes em " ARQ_LOG, "Robo " NOME, "Icon! 0x40000")
}
if UsaSite()                                      ; volta a ficar ligado, esperando o site
    Run('"' A_AhkPath '" "' A_ScriptFullPath '" /ligado')
ExitApp(r.erro = "" ? 0 : 1)
