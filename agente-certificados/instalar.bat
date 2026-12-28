@echo off
chcp 65001 >nul
echo ================================================
echo   Agente de Certificados - Simples Contabeis
echo ================================================
set "DEST=%LOCALAPPDATA%\AgenteCertificados"
if not exist "%DEST%" mkdir "%DEST%"
copy /Y "%~dp0agente.ps1" "%DEST%\" >nul
copy /Y "%~dp0iniciar.vbs" "%DEST%\" >nul
copy /Y "%~dp0desinstalar.bat" "%DEST%\" >nul
copy /Y "%~dp0preparar-windows.ps1" "%DEST%\" >nul
powershell -NoProfile -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Startup')+'\Agente de Certificados.lnk'); $s.TargetPath='wscript.exe'; $s.Arguments='\"%DEST%\iniciar.vbs\"'; $s.Save()"
echo.
echo Agora o Windows vai pedir permissao de ADMINISTRADOR uma unica vez
echo (para ligar o registro de uso dos certificados). Clique em SIM.
powershell -NoProfile -Command "Start-Process powershell -Verb RunAs -Wait -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','\"%DEST%\preparar-windows.ps1\"','-Usuario','%USERDOMAIN%\%USERNAME%'"
echo.
echo Pronto. O agente vai abrir e pedir a sua chave.
echo IMPORTANTE: saia do Windows e entre de novo (ou reinicie) para o
echo registro de uso comecar a funcionar.
wscript.exe "%DEST%\iniciar.vbs"
pause
