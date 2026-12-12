@echo off
cd /d "%~dp0"
echo Starting CloudDeck on http://127.0.0.1:7788 ...
start "" /min cmd /c "timeout /t 2 >nul & start http://127.0.0.1:7788"
node server.js
