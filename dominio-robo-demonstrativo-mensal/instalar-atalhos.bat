@echo off
setlocal
REM Cria os atalhos "Robo Demonstrativo" e "Robo Demonstrativo Ligado" na Area de Trabalho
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
 "A (Join-Path $d 'Robo Demonstrativo.lnk') '\"%DIR%robo-demonstrativo.ahk\"';" ^
 "A (Join-Path $d 'Robo Demonstrativo Ligado.lnk') '\"%DIR%robo-demonstrativo.ahk\" /ligado';" ^
 "A (Join-Path $i 'Robo Demonstrativo Ligado.lnk') '\"%DIR%robo-demonstrativo.ahk\" /ligado'"
echo.
echo Atalhos criados. Para ligar agora: duplo clique em "Robo Demonstrativo Ligado".
schtasks /delete /tn "Robo Demonstrativo Mensal Dominio" /f >nul 2>&1
pause
