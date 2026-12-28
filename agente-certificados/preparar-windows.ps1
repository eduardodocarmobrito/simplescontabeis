# Roda como ADMINISTRADOR (o instalar.bat pede). Liga a auditoria de uso de chave (evento 5061) e
# deixa o usuario do colaborador ler o log de Seguranca (grupo "Leitores de Log de Eventos").
param([string]$Usuario)
$ErrorActionPreference = 'Continue'
auditpol.exe /set /subcategory:"{0CCE9212-69AE-11D9-BED3-505054503030}" /success:enable /failure:enable | Out-Null
try {
  $grupo = (New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-573')).Translate([System.Security.Principal.NTAccount]).Value.Split('\')[-1]
  net.exe localgroup "$grupo" "$Usuario" /add 2>$null | Out-Null
} catch {}
# log de Seguranca maior, pra nao perder evento
wevtutil.exe sl Security /ms:209715200 2>$null | Out-Null
