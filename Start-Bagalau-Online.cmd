@echo off
setlocal
cd /d "%~dp0"

where node.exe >nul 2>&1
if errorlevel 1 (
    echo Node.js is required. Install Node.js 24 or newer.
    goto done
)
where cloudflared.exe >nul 2>&1
if errorlevel 1 (
    echo Install Cloudflare Tunnel, then reopen this file:
    echo winget install --id Cloudflare.cloudflared --exact
    goto done
)

set "PORT=3000"
set "PUBLIC_HTTPS=1"
node -e "const s=require('node:net').createServer(); s.on('error',()=>process.exit(1)); s.listen(3000,'127.0.0.1',()=>s.close());"
if errorlevel 1 (
    echo Close the existing Bagalau Lab server window and try again.
    goto done
)

start "Bagalau Lab Server" cmd.exe /d /c call "%~dp0Start-SYNAQ.cmd"
powershell.exe -NoLogo -NoProfile -Command "for ($i=0; $i -lt 16; $i++) { try { $app = Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/status' -TimeoutSec 1; if ($app.configured -is [bool] -and $app.teacher -is [bool]) { exit 0 } } catch {}; Start-Sleep -Milliseconds 500 }; exit 1"
if errorlevel 1 (
    echo Bagalau Lab did not start. Check the server window.
    goto done
)

echo Copy the https://...trycloudflare.com address when it appears.
echo Keep this window and the server window open during the test.
cloudflared.exe tunnel --url http://127.0.0.1:3000

:done
pause
