@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Install Node.js 20 or newer first: https://nodejs.org & pause & exit /b 1)
call npm install --no-fund --no-audit || (pause & exit /b 1)
node paint.mjs %*
pause
