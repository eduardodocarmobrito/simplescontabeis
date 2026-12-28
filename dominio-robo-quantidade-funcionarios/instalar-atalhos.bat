@echo off
setlocal
REM Cria os atalhos "Robo Quantidade de Funcionarios" e "Robo Quantidade de Funcionarios Ligado" na Area de Trabalho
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
 "A (Join-Path $d 'Robo Quantidade de Funcionarios.lnk') '\"%DIR%robo-quantidade.ahk\"';" ^
 "A (Join-Path $d 'Robo Quantidade de Funcionarios Ligado.lnk') '\"%DIR%robo-quantidade.ahk\" /ligado';" ^
 "A (Join-Path $i 'Robo Quantidade de Funcionarios Ligado.lnk') '\"%DIR%robo-quantidade.ahk\" /ligado'"
echo.
python -c "import openpyxl" >nul 2>&1
if errorlevel 1 echo ATENCAO: falta o Python com a biblioteca openpyxl. Instale o Python em python.org e rode: python -m pip install openpyxl
if not exist "C:\Program Files\Git\mingw64\bin\pdftotext.exe" echo ATENCAO: falta o Git para Windows (git-scm.com), de onde vem o leitor de PDF.
echo Atalhos criados. Para ligar agora: duplo clique em "Robo Quantidade de Funcionarios Ligado".
pause
