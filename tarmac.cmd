@echo off
rem Starts the tarmac server in this window (close the window to stop it) and opens the dashboard.
cd /d "%~dp0"
set "PORT=8765"
if not "%TARMAC_PORT%"=="" set "PORT=%TARMAC_PORT%"
netstat -ano | findstr /R /C:"127.0.0.1:%PORT% .*LISTENING" >nul
if not errorlevel 1 (
  start "" "http://tarmac.localhost:%PORT%/"
  exit /b
)
title tarmac server
start "" "http://tarmac.localhost:%PORT%/"
node serverserver.js
pause
