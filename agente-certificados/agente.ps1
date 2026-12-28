# Agente de Certificados - Simples Contabeis
# Instala no Windows (usuario atual, chave NAO exportavel) so os certificados liberados pra chave do
# colaborador, remove o que for retirado, e registra o rastro de uso (evento 5061) e copia dos
# documentos assinados fora do navegador.
$ErrorActionPreference = 'Stop'
$VERSAO = '1.0.6'
$SERVIDOR = '__SERVIDOR__'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$script:CacheChave = @{}
$DIR = Join-Path $env:LOCALAPPDATA 'AgenteCertificados'
New-Item -ItemType Directory -Force -Path $DIR | Out-Null
$ARQ_ESTADO = Join-Path $DIR 'estado.json'
$ARQ_LOG = Join-Path $DIR 'agente.log'

# uma instancia so
$mutexNovo = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\AgenteCertificadosSimples', [ref]$mutexNovo)
if (-not $mutexNovo) { exit 0 }

Add-Type -AssemblyName Microsoft.VisualBasic
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices;
public static class JanelaAtiva {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public static string Titulo(){ var h=GetForegroundWindow(); var sb=new StringBuilder(512); GetWindowText(h,sb,512); return sb.ToString(); }
  public static uint Pid(){ uint p; GetWindowThreadProcessId(GetForegroundWindow(), out p); return p; }
}
'@

function Log($msg) {
  try {
    $linha = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '  ' + $msg
    Add-Content -Path $ARQ_LOG -Value $linha -Encoding UTF8
    if ((Get-Item $ARQ_LOG).Length -gt 2MB) { Move-Item $ARQ_LOG ($ARQ_LOG + '.old') -Force }
  } catch {}
}
function Aviso($msg, $titulo = 'Agente de Certificados') {
  try { [System.Windows.Forms.MessageBox]::Show($msg, $titulo, 'OK', 'Information') | Out-Null } catch {}
}

function LerEstado {
  if (Test-Path $ARQ_ESTADO) {
    try {
      $j = Get-Content $ARQ_ESTADO -Raw -Encoding UTF8 | ConvertFrom-Json
      $inst = @{}
      if ($j.instalados) { foreach ($p in $j.instalados.PSObject.Properties) { $inst[$p.Name] = $p.Value } }
      $env = @{}
      if ($j.enviados) { foreach ($h in $j.enviados) { $env[$h] = 1 } }
      return @{ token = $j.token; colaborador = $j.colaborador; ultimoSyncOk = $j.ultimoSyncOk; offlineDias = $j.offlineDias; instalados = $inst; enviados = $env }
    } catch { Log "estado corrompido: $_" }
  }
  return @{ token = $null; colaborador = ''; ultimoSyncOk = $null; offlineDias = 3; instalados = @{}; enviados = @{} }
}
function SalvarEstado {
  $obj = [ordered]@{
    token = $script:E.token; colaborador = $script:E.colaborador; ultimoSyncOk = $script:E.ultimoSyncOk
    offlineDias = $script:E.offlineDias; instalados = $script:E.instalados
    enviados = @($script:E.enviados.Keys | Select-Object -Last 2000)
  }
  $tmp = $ARQ_ESTADO + '.tmp'
  ($obj | ConvertTo-Json -Depth 6) | Set-Content -Path $tmp -Encoding UTF8
  Move-Item $tmp $ARQ_ESTADO -Force
}

function Api($metodo, $caminho, $corpo = $null) {
  $h = @{}
  if ($script:E.token) { $h['Authorization'] = 'Bearer ' + $script:E.token }
  $p = @{ Method = $metodo; Uri = ($SERVIDOR + '/api' + $caminho); Headers = $h; TimeoutSec = 60; UseBasicParsing = $true }
  if ($corpo -ne $null) {
    $p['Body'] = [Text.Encoding]::UTF8.GetBytes(($corpo | ConvertTo-Json -Depth 6 -Compress))
    $p['ContentType'] = 'application/json; charset=utf-8'
  }
  try { return Invoke-RestMethod @p }
  catch {
    $status = $null
    try { $status = [int]$_.Exception.Response.StatusCode } catch {}
    $err = New-Object Exception ("HTTP " + $status + ": " + $_.Exception.Message)
    $err.Data['status'] = $status
    throw $err
  }
}

function IdMaquina {
  try { return (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Cryptography').MachineGuid } catch { return $env:COMPUTERNAME }
}

function Registrar {
  while ($true) {
    $chave = [Microsoft.VisualBasic.Interaction]::InputBox("Digite a sua chave de acesso aos certificados (ex.: COL-1A2B3C4D).`n`nA chave e fornecida pelo administrador em Simples Contabeis > Certificados > Colaboradores.", 'Agente de Certificados', '')
    if (-not $chave) { return $false }
    try {
      $r = Api 'POST' '/cert-agente/registrar' @{ chave = $chave.Trim(); maquinaId = (IdMaquina); nomeMaquina = $env:COMPUTERNAME; usuarioWindows = $env:USERNAME; versao = $VERSAO }
      $script:E.token = $r.token; $script:E.colaborador = $r.colaborador; SalvarEstado
      Aviso ("Conectado como " + $r.colaborador + ".`nOs certificados liberados serao instalados em instantes.")
      return $true
    } catch {
      $m = $_.Exception.Message
      Aviso ("Nao foi possivel conectar: " + $m)
    }
  }
}

# ------------------------------------------------ certificados
# O proprio agente abrir a chave gera evento 5061 no Windows: marca a janela de tempo pra ignorar.
$script:AutoDe = [datetime]::MinValue
$script:AutoAte = [datetime]::MinValue
function NomeChave($thumb) {
  if ($script:CacheChave -and $script:CacheChave.ContainsKey($thumb) -and $script:CacheChave[$thumb]) { return $script:CacheChave[$thumb] }
  $ini = Get-Date
  if ($ini -gt $script:AutoAte.AddSeconds(1)) { $script:AutoDe = $ini.AddSeconds(-1) }
  try {
    $c = Get-Item ("Cert:\CurrentUser\My\" + $thumb) -ErrorAction Stop
    $k = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($c)
    if ($k -and $k.Key) { $n = $k.Key.KeyName; $k.Dispose(); if ($script:CacheChave) { $script:CacheChave[$thumb] = $n }; return $n }
  } catch {} finally { $script:AutoAte = (Get-Date).AddSeconds(2) }
  return $null
}

function Instalar($item) {
  $tmp = Join-Path $env:TEMP ([IO.Path]::GetRandomFileName() + '.pfx')
  try {
    $r = Api 'GET' ('/cert-agente/certificado/' + $item.empresaId)
    [IO.File]::WriteAllBytes($tmp, [Convert]::FromBase64String($r.pfxBase64))
    $saida = & certutil.exe -f -user -p $r.senha -csp 'Microsoft Software Key Storage Provider' -importPFX My $tmp NoExport 2>&1
    if ($LASTEXITCODE -ne 0) { throw ("certutil: " + (($saida | Out-String).Trim())) }
    if (-not (Test-Path ("Cert:\CurrentUser\My\" + $r.thumbprint))) { throw 'certificado nao apareceu no repositorio' }
    $script:E.instalados[$r.thumbprint] = @{ empresaId = $item.empresaId; empresa = $item.empresaNome; chave = (NomeChave $r.thumbprint) }
    SalvarEstado
    Log ("instalado " + $item.empresaNome)
    return @{ tipo = 'instalado'; empresaId = $item.empresaId; detalhe = ('Certificado instalado (nao exportavel) - validade ' + $item.validadeAte); quando = (Get-Date).ToString('o') }
  } catch {
    Log ("ERRO instalando " + $item.empresaNome + ": " + $_.Exception.Message)
    return @{ tipo = 'erro'; empresaId = $item.empresaId; detalhe = ('Falha ao instalar: ' + $_.Exception.Message); quando = (Get-Date).ToString('o') }
  } finally {
    if (Test-Path $tmp) { Remove-Item $tmp -Force -ErrorAction SilentlyContinue }
  }
}

function Remover($thumb, $motivo) {
  $info = $script:E.instalados[$thumb]
  try {
    $p = "Cert:\CurrentUser\My\" + $thumb
    if (Test-Path $p) { Remove-Item $p -DeleteKey -Force }
    $script:E.instalados.Remove($thumb); SalvarEstado
    Log ("removido " + $info.empresa + " (" + $motivo + ")")
    return @{ tipo = 'removido'; empresaId = $info.empresaId; detalhe = ('Certificado removido: ' + $motivo); quando = (Get-Date).ToString('o') }
  } catch {
    Log ("ERRO removendo " + $thumb + ": " + $_.Exception.Message)
    return @{ tipo = 'erro'; empresaId = $info.empresaId; detalhe = ('Falha ao remover: ' + $_.Exception.Message); quando = (Get-Date).ToString('o') }
  }
}

function RemoverTodos($motivo) {
  $evs = @()
  foreach ($t in @($script:E.instalados.Keys)) { $evs += Remover $t $motivo }
  return $evs
}

$script:Fila = New-Object System.Collections.ArrayList
function Enfileirar($ev) { if ($ev) { [void]$script:Fila.Add($ev) } }
function EnviarFila {
  if ($script:Fila.Count -eq 0 -or -not $script:E.token) { return }
  $lote = @($script:Fila | Select-Object -First 400)
  try {
    Api 'POST' '/cert-agente/eventos' @{ eventos = $lote } | Out-Null
    $script:Fila.RemoveRange(0, $lote.Count)
  } catch { Log ("falha ao enviar rastro (vai tentar de novo): " + $_.Exception.Message) }
}

function Sincronizar {
  try {
    $r = Api 'GET' '/cert-agente/sync'
  } catch {
    if ($_.Exception.Data['status'] -eq 401) {
      Log 'chave/maquina revogada - removendo tudo'
      foreach ($ev in (RemoverTodos 'acesso revogado')) { }  # servidor ja nao aceita eventos deste token
      $script:E.token = $null; SalvarEstado
      Aviso 'Seu acesso aos certificados foi revogado. Os certificados foram removidos deste computador.'
      return
    }
    Log ("sem contato com o servidor: " + $_.Exception.Message)
    if ($script:E.ultimoSyncOk) {
      $dias = ((Get-Date) - [datetime]$script:E.ultimoSyncOk).TotalDays
      if ($dias -gt [double]$script:E.offlineDias -and $script:E.instalados.Count -gt 0) {
        foreach ($ev in (RemoverTodos ('sem contato com o servidor ha mais de ' + $script:E.offlineDias + ' dia(s)'))) { Enfileirar $ev }
      }
    }
    return
  }
  $script:E.ultimoSyncOk = (Get-Date).ToString('o'); $script:E.offlineDias = $r.offlineDias; $script:E.colaborador = $r.colaborador
  $script:CopiarDocs = [bool]$r.copiarDocumentos
  $permitidos = @{}
  foreach ($c in $r.certificados) { $permitidos[$c.thumbprint.ToUpper()] = $c }
  foreach ($t in @($script:E.instalados.Keys)) {
    if (-not $permitidos.ContainsKey($t)) { Enfileirar (Remover $t 'acesso retirado, trocado ou vencido') }
  }
  foreach ($t in $permitidos.Keys) {
    $jaNoWindows = Test-Path ("Cert:\CurrentUser\My\" + $t)
    if ($script:E.instalados.ContainsKey($t)) {
      if (-not $jaNoWindows) { $script:E.instalados.Remove($t); Enfileirar (Instalar $permitidos[$t]) }
      elseif (-not $script:E.instalados[$t].chave) { $script:E.instalados[$t].chave = NomeChave $t }
    } elseif (-not $jaNoWindows) {
      Enfileirar (Instalar $permitidos[$t])
    }
  }
  # Mapa chave privada -> empresa pra o rastro: os instalados pelo agente E os liberados que ja
  # estavam no Windows antes (esses so sao acompanhados, nunca apagados pelo agente).
  $mon = @{}
  foreach ($t in $permitidos.Keys) {
    if ($script:E.instalados.ContainsKey($t)) { $info = $script:E.instalados[$t]; if ($info.chave) { $mon[$info.chave] = $info } }
    elseif (Test-Path ("Cert:\CurrentUser\My\" + $t)) {
      $kn = NomeChave $t
      if ($kn) { $mon[$kn] = @{ empresaId = $permitidos[$t].empresaId; empresa = $permitidos[$t].empresaNome; chave = $kn } }
    }
  }
  $script:Monitorados = $mon
  # Certificados do Windows que NAO sao de empresa liberada no site -> rastro como "externo".
  $ext = @{}
  try {
    foreach ($c in (Get-ChildItem Cert:\CurrentUser\My | Where-Object { $_.HasPrivateKey })) {
      if ($permitidos.ContainsKey($c.Thumbprint)) { continue }
      if (-not $script:CacheChave.ContainsKey($c.Thumbprint)) { $script:CacheChave[$c.Thumbprint] = NomeChave $c.Thumbprint }
      $kn = $script:CacheChave[$c.Thumbprint]
      if ($kn -and -not $mon.ContainsKey($kn)) {
        $cn = $c.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
        $ext[$kn] = @{ empresaId = $null; externo = $true; nome = $cn; id = ('ext:' + $c.Thumbprint) }
      }
    }
  } catch { Log ("falha ao listar certificados externos: " + $_.Exception.Message) }
  $script:Externos = $ext
  SalvarEstado
}

# ------------------------------------------------ rastro de uso (evento 5061 = operacao com a chave)
$script:Agreg = @{}
$NAVEGADORES = @('chrome', 'msedge', 'firefox', 'opera', 'brave', 'iexplore', 'vivaldi')
$script:Vigia = $null
function LigarVigia {
  try {
    $q = New-Object System.Diagnostics.Eventing.Reader.EventLogQuery('Security', [System.Diagnostics.Eventing.Reader.PathType]::LogName, '*[System[(EventID=5061)]]')
    $script:Vigia = New-Object System.Diagnostics.Eventing.Reader.EventLogWatcher($q)
    Register-ObjectEvent -InputObject $script:Vigia -EventName EventRecordWritten -SourceIdentifier 'CertUso' | Out-Null
    $script:Vigia.Enabled = $true
    Log 'rastro de uso ligado'
    return $true
  } catch {
    Log ("rastro de uso indisponivel (rode o instalar.bat como administrador e reinicie a sessao): " + $_.Exception.Message)
    return $false
  }
}

function TratarUso($rec) {
  try {
    $xml = [xml]$rec.ToXml()
    $dados = @{}
    foreach ($dd in $xml.Event.EventData.Data) { $dados[$dd.Name] = $dd.'#text' }
    if ($dados['SubjectUserName'] -and $dados['SubjectUserName'] -ne $env:USERNAME) { return }
    if ($rec.TimeCreated -ge $script:AutoDe -and $rec.TimeCreated -le $script:AutoAte) { return }  # foi o proprio agente
    $nome = $dados['KeyName']
    $alvo = $null
    if ($nome -and $script:Monitorados -and $script:Monitorados.ContainsKey($nome)) { $alvo = $script:Monitorados[$nome] }
    if (-not $alvo -and $nome -and $script:Externos -and $script:Externos.ContainsKey($nome)) { $alvo = $script:Externos[$nome] }
    if (-not $alvo) { return }
    $id = if ($alvo.externo) { $alvo.id } else { [string]$alvo.empresaId }
    $tipoUso = if ($alvo.externo) { 'uso_externo' } else { 'uso' }
    $desc = if ($alvo.externo) { 'Certificado externo do site: ' + $alvo.nome } else { 'Operacao com a chave privada (assinatura)' }
    $janela = [JanelaAtiva]::Titulo()
    $proc = ''
    try { $proc = (Get-Process -Id ([JanelaAtiva]::Pid())).ProcessName } catch {}
    # Com a pessoa na tela: janela de site/programa fiscal, ou 1o uso depois de 5 min parado.
    # O resto (renovacao automatica de conexao, a cada ~1 min) vai pra "segundo plano", agrupado.
    $agora = Get-Date
    # Varredura: tela de escolha de certificado (Foxit, Adobe, navegador...) toca TODAS as chaves de
    # uma vez. 4+ certificados diferentes em 3 s = uma linha so, nao um uso de cada.
    $script:Recentes = @($script:Recentes | Where-Object { ($agora - $_.t).TotalSeconds -lt 3 })
    $script:Recentes += , @{ t = $agora; id = $id; k = $null; fundo = $false }
    $distintos = @($script:Recentes | ForEach-Object { $_.id } | Select-Object -Unique).Count
    if ($distintos -ge 4 -or $agora -lt $script:VarreduraAte) {
      if (-not $script:Varr) { $script:Varr = @{ inicio = $agora; processo = $proc; janela = $janela; ids = @{} } }
      foreach ($x in $script:Recentes) {
        $script:Varr.ids[$x.id] = 1
        if ($x.k -and $script:Agreg.ContainsKey($x.k)) { $script:Agreg[$x.k].operacoes--; if ($script:Agreg[$x.k].operacoes -le 0) { $script:Agreg.Remove($x.k) } ; $x.k = $null }
        if ($x.fundo -and $script:Fundo.ContainsKey($x.id)) { $fx = $script:Fundo[$x.id]; $fx.n--; if ($fx.n -le 0) { $script:Fundo.Remove($x.id) }; $x.fundo = $false }
      }
      $script:VarreduraAte = $agora.AddSeconds(5)
      return
    }
    $marca = $script:Recentes[-1]
    $ultimo = $script:UltimoUso[$id]
    $script:UltimoUso[$id] = $agora
    # Rajada: assinatura de documento faz varias operacoes em 1-2 s; renovacao automatica faz 1 por minuto.
    $rajada = $ultimo -and (($agora - $ultimo).TotalSeconds -lt 3)
    $fiscal = $janela -match $PADRAO_FISCAL
    $navegador = $NAVEGADORES -contains $proc.ToLower()
    # programa de assinatura (Adobe, Foxit, assinadores...) ou janela com documento aberto
    $assinando = ((-not $navegador) -and ($janela -match $PADRAO_DOC)) -or $rajada
    if ($rajada -and $script:Fundo.ContainsKey($id)) {
      # a 1a operacao da rajada tinha ido pro segundo plano: tira de la
      $f0 = $script:Fundo[$id]; $f0.n--; if ($f0.n -le 0) { $script:Fundo.Remove($id) }
    }
    if ($script:CopiarDocs -and -not $navegador -and -not $script:BuscaRecente.ContainsKey($id)) {
      foreach ($at in 20, 120) { $script:BuscarDocs += , @{ quando = $agora; atraso = $at; empresaId = $alvo.empresaId; processo = $proc; janela = $janela; certificado = $alvo.nome } }
      $script:BuscaRecente[$id] = $agora
    }
    $aposPausa = (-not $ultimo) -or (($agora - $ultimo).TotalMinutes -ge 5)
    if (-not $fiscal -and -not $assinando -and -not $aposPausa) {
      $kf = $id
      if (-not $script:Fundo.ContainsKey($kf)) { $script:Fundo[$kf] = @{ empresaId = $alvo.empresaId; nome = $alvo.nome; externo = [bool]$alvo.externo; n = 0; de = $agora; ate = $agora; janelas = @{} } }
      $f = $script:Fundo[$kf]; $f.n++; $f.ate = $agora; $marca.fundo = $true
      if ($janela -and $f.janelas.Count -lt 3) { $f.janelas[$janela] = 1 }
      return
    }
    if ($rajada -and -not $navegador) { $desc = $desc + ' - varias operacoes seguidas (provavel assinatura de documento)'; if (-not $script:BuscaRecente.ContainsKey('r' + $id)) { foreach ($at in 20, 120) { $script:BuscarDocs += , @{ quando = $agora; atraso = $at; empresaId = $alvo.empresaId; processo = $proc; janela = $janela; certificado = $alvo.nome } }; $script:BuscaRecente['r' + $id] = $agora } }
    $k = $id + '|' + $proc + '|' + $janela
    $marca.k = $k
    if ($script:Agreg.ContainsKey($k)) { $script:Agreg[$k].operacoes++; if ($rajada) { $script:Agreg[$k].detalhe = $desc } }
    else {
      $script:Agreg[$k] = @{ tipo = $tipoUso; empresaId = $alvo.empresaId; processo = $proc; janela = $janela; operacoes = $(if ($rajada) { 2 } else { 1 }); quando = $rec.TimeCreated.ToString('o'); detalhe = $desc; inicio = Get-Date }
    }
  } catch { Log ("erro lendo evento de uso: " + $_.Exception.Message) }
}

$PADRAO_FISCAL = '(?i)gov\.br|e-?cac|receita|sefaz|nf-?e|nfs-?e|nfc-?e|prefeitura|esocial|e-social|sped|fgts|caixa|conectividade|dom[ií]nio|receitanet|pgfn|regularize|simples nacional|junta comercial|jucesp|jucego|redesim|detran|sintegra|tribut|fazenda|dctf|reinf|gissonline|assinador'
$PADRAO_DOC = '(?i)\.pdf|\.xml|\.docx?|\.p7s|acrobat|adobe|foxit|assinador|signer|assinatura|pdf'
$script:UltimoUso = @{}
$script:Recentes = @()
$script:VarreduraAte = [datetime]::MinValue
$script:Varr = $null
$script:BuscaRecente = @{}
$script:Externos = @{}
$script:Fundo = @{}
function FecharFundo {
  foreach ($kf in @($script:Fundo.Keys)) {
    $f = $script:Fundo[$kf]
    if (((Get-Date) - $f.de).TotalMinutes -ge 10) {
      Enfileirar @{ tipo = 'uso_fundo'; empresaId = $f.empresaId; operacoes = $f.n; quando = $f.de.ToString('o')
        detalhe = ($(if ($f.externo) { 'Certificado externo do site: ' + $f.nome + ' - ' } else { '' }) + $f.n + ' uso(s) automatico(s) em segundo plano entre ' + $f.de.ToString('HH:mm') + ' e ' + $f.ate.ToString('HH:mm'))
        janela = ('Janelas na frente: ' + (($f.janelas.Keys) -join ' | ')) }
      $script:Fundo.Remove($kf)
    }
  }
}
function FecharAgregados {
  FecharFundo
  if ($script:Varr -and (Get-Date) -gt $script:VarreduraAte) {
    $v = $script:Varr; $script:Varr = $null
    Enfileirar @{ tipo = 'varredura'; empresaId = $null; processo = $v.processo; janela = $v.janela; operacoes = $v.ids.Count; quando = $v.inicio.ToString('o')
      detalhe = ('O programa consultou ' + $v.ids.Count + ' certificados de uma vez (tela de escolha do certificado) - nao e uso de cada um') }
  }
  foreach ($b in @($script:BuscaRecente.Keys)) { if (((Get-Date) - $script:BuscaRecente[$b]).TotalMinutes -ge 2) { $script:BuscaRecente.Remove($b) } }
  foreach ($k in @($script:Agreg.Keys)) {
    $a = $script:Agreg[$k]
    if (((Get-Date) - $a.inicio).TotalSeconds -ge 60) {
      $a.Remove('inicio'); Enfileirar $a; $script:Agreg.Remove($k)
    }
  }
}

# ------------------------------------------------ copia dos documentos assinados fora do navegador
$script:BuscarDocs = @()
function PastasUsuario {
  $p = @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('MyDocuments'), (Join-Path $env:USERPROFILE 'Downloads'))
  return $p | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique
}
function PareceAssinado($arq) {
  $ext = $arq.Extension.ToLower()
  if ($ext -eq '.p7s' -or $ext -eq '.p7m') { return $true }
  try {
    $txt = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($arq.FullName))
    if ($ext -eq '.pdf') { return $txt.Contains('/ByteRange') }
    if ($ext -eq '.xml') { return $txt.Contains('<Signature') }
  } catch {}
  return $false
}
function ProcessarDocs {
  $pend = @()
  foreach ($b in $script:BuscarDocs) {
    $idade = ((Get-Date) - $b.quando).TotalSeconds
    if ($idade -lt $(if ($b.atraso) { $b.atraso } else { 20 })) { $pend += , $b; continue }   # da tempo do programa gravar o arquivo
    try {
      $desde = $b.quando.AddMinutes(-3)
      $arqs = foreach ($pasta in (PastasUsuario)) {
        Get-ChildItem -Path $pasta -File -Recurse -Depth 1 -ErrorAction SilentlyContinue |
          Where-Object { $_.LastWriteTime -ge $desde -and $_.Length -gt 0 -and $_.Length -le 12MB -and @('.pdf', '.xml', '.p7s', '.p7m') -contains $_.Extension.ToLower() }
      }
      foreach ($a in ($arqs | Sort-Object LastWriteTime -Descending | Select-Object -First 5)) {
        if (-not (PareceAssinado $a)) { continue }
        $bytes = [IO.File]::ReadAllBytes($a.FullName)
        $hash = [BitConverter]::ToString((New-Object Security.Cryptography.SHA256Managed).ComputeHash($bytes)).Replace('-', '').ToLower()
        if ($script:E.enviados.ContainsKey($hash)) { continue }
        Api 'POST' '/cert-agente/documento' @{ nome = $a.Name; conteudoBase64 = [Convert]::ToBase64String($bytes); empresaId = $b.empresaId; processo = $b.processo; janela = $b.janela; quando = $a.LastWriteTime.ToString('o'); detalhe = ($(if ($b.certificado) { 'Certificado externo do site: ' + $b.certificado + ' - ' } else { '' }) + 'Arquivo assinado encontrado em ' + $a.DirectoryName) } | Out-Null
        $script:E.enviados[$hash] = 1
        Log ("copia enviada: " + $a.Name)
      }
      SalvarEstado
    } catch { Log ("falha ao copiar documento: " + $_.Exception.Message) }
  }
  $script:BuscarDocs = $pend
}

# ------------------------------------------------ laco principal
$script:Monitorados = @{}
$script:E = LerEstado
$script:CopiarDocs = $true
Log ("agente iniciado v" + $VERSAO)
if (-not $script:E.token) {
  if (-not (Registrar)) { Log 'sem chave - encerrando'; exit 0 }
}
$script:VigiaOk = LigarVigia
$proxSync = Get-Date
while ($true) {
  try {
    if ((Get-Date) -ge $proxSync) {
      Sincronizar
      if (-not $script:VigiaOk) { try { Unregister-Event -SourceIdentifier 'CertUso' -ErrorAction SilentlyContinue } catch {}; $script:VigiaOk = LigarVigia }
      if (-not $script:E.token) { break }
      $proxSync = (Get-Date).AddSeconds(60)
    }
    $ev = Wait-Event -SourceIdentifier 'CertUso' -Timeout 5 -ErrorAction SilentlyContinue
    while ($ev) {
      if ($ev.SourceEventArgs.EventRecord) { TratarUso $ev.SourceEventArgs.EventRecord }
      Remove-Event -EventIdentifier $ev.EventIdentifier
      $ev = Get-Event -SourceIdentifier 'CertUso' -ErrorAction SilentlyContinue | Select-Object -First 1
    }
    FecharAgregados
    ProcessarDocs
    EnviarFila
  } catch {
    Log ("erro no laco: " + $_.Exception.Message)
    Start-Sleep -Seconds 10
  }
}
Log 'agente encerrado (acesso revogado)'
