@echo off
setlocal
REM Cria os atalhos "Robo Comparativo" e "Robo Comparativo Ligado" na Area de Trabalho
REM e faz o modo ligado iniciar sozinho com o Windows (pasta Inicializar).
set "DIR=%~dp0"
set "AHK=C:\Program Files\AutoHotkey\v2\AutoHotkey64.exe"
if not exist "%AHK%" set "AHK=C:\Program Files\AutoHotkey\AutoHotkey64.exe"
if not exist "%AHK%" (
  echo Nao encontrei o AutoHotkey v2. Instale em https://www.autohotkey.com e rode de novo.
  pause
  exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
 "$s=New-Object -ComObject WScript.Shell; $d=[Environment]::GetFolderPath('Desktop'); $i=[Environment]::GetFolderPath('Startup');" ^
 "function A($p,$a){ $l=$s.CreateShortcut($p); $l.TargetPath='%AHK%'; $l.Arguments=$a; $l.WorkingDirectory='%DIR:~0,-1%'; $l.Save() };" ^
 "A (Join-Path $d 'Robo Comparativo.lnk') '\"%DIR%robo-comparativo.ahk\"';" ^
 "A (Join-Path $d 'Robo Comparativo Ligado.lnk') '\"%DIR%robo-comparativo.ahk\" /ligado';" ^
 "A (Join-Path $i 'Robo Comparativo Ligado.lnk') '\"%DIR%robo-comparativo.ahk\" /ligado'"
echo.
echo Atalhos criados. Para ligar agora: duplo clique em "Robo Comparativo Ligado".
schtasks /delete /tn "Robo Comparativo Dominio" /f >nul 2>&1
pause
