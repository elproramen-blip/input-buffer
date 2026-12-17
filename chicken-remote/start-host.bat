@echo off
title Chicken Remote Host
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Download the LTS version from https://nodejs.org and run this again.
  pause
  exit /b 1
)

if not exist node_modules (
  echo Installing dependencies, first run only...
  call npm install --omit=dev --no-audit --no-fund
  if errorlevel 1 ( echo npm install failed. & pause & exit /b 1 )
)

if not exist .env copy .env.example .env >nul

echo Starting Chicken Remote. Keep this window open while hosting. Press Ctrl+C to stop.
node server\index.js
pause
