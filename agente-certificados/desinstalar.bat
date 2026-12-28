@echo off
echo Removendo o Agente de Certificados e os certificados que ele instalou...
taskkill /F /FI "WINDOWTITLE eq Agente*" >nul 2>&1
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | ? { $_.CommandLine -like '*AgenteCertificados*agente.ps1*' } | % { Stop-Process -Id $_.ProcessId -Force }; $f=Join-Path $env:LOCALAPPDATA 'AgenteCertificados\estado.json'; if(Test-Path $f){ $j=Get-Content $f -Raw | ConvertFrom-Json; foreach($p in $j.instalados.PSObject.Properties){ $c='Cert:\CurrentUser\My\'+$p.Name; if(Test-Path $c){ Remove-Item $c -DeleteKey -Force } } }"
del "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Agente de Certificados.lnk" >nul 2>&1
rmdir /S /Q "%LOCALAPPDATA%\AgenteCertificados" >nul 2>&1
echo Concluido.
pause
