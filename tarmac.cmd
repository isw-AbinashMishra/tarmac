@echo off
rem Starts the tarmac server in this window (close the window to stop it) and opens the dashboard.
rem It opens the numeric address on purpose: that hands any data this browser still holds there
rem to the server, then lands on http://tarmac.localhost:%PORT%/.
cd /d "%~dp0"
set "PORT=8765"
if not "%TARMAC_PORT%"=="" set "PORT=%TARMAC_PORT%"
netstat -ano | findstr /R /C:"127.0.0.1:%PORT% .*LISTENING" >nul
if not errorlevel 1 (
  start "" "http://127.0.0.1:%PORT%/"
  exit /b
)
title tarmac server
start "" "http://127.0.0.1:%PORT%/"
node server\server.js
pause
