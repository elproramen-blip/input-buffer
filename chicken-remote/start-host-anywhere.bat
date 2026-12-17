@echo off
rem Same as start-host.bat, plus a free Cloudflare tunnel so the Chromebook can
rem connect from a different network (school Wi-Fi, mobile hotspot, ...).
cd /d "%~dp0"

where cloudflared >nul 2>nul
if errorlevel 1 (
  echo cloudflared is not installed. Install it with:
  echo     winget install --id Cloudflare.cloudflared
  echo then close and reopen this window.
  pause
  exit /b 1
)

set TUNNEL=cloudflared
call "%~dp0start-host.bat"
