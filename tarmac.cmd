@echo off
rem tarmac launcher. Double-click it, or use the desktop shortcuts (see README, "Start and stop").
rem   tarmac.cmd           start the server if it is not running, then open the dashboard
rem   tarmac.cmd stop      stop the server
rem   tarmac.cmd restart   stop it, start it again, open the dashboard
rem The server runs in its own minimised window titled "tarmac server"; closing that window
rem also stops it. The dashboard is opened at the numeric address on purpose: that hands any
rem data this browser still holds there to the server, then lands on http://tarmac.localhost:%PORT%/.
setlocal
cd /d "%~dp0"
set "PORT=8765"
if not "%TARMAC_PORT%"=="" set "PORT=%TARMAC_PORT%"

if /i "%~1"=="stop" goto stop
if /i "%~1"=="restart" call :stop

:start
call :findpid
if defined PID goto open
rem "|| pause" keeps the window open only when the server exits with an error.
rem (The waits below use ping, which, unlike timeout, also works without a console.)
start "tarmac server" /min cmd /c "node server\server.js || pause"
for /l %%i in (1,1,20) do (
  call :findpid
  if defined PID goto open
  ping -n 2 127.0.0.1 >nul
)
echo tarmac did not start. Look at the "tarmac server" window for the reason.
pause
exit /b 1

:open
start "" "http://127.0.0.1:%PORT%/"
exit /b 0

:stop
call :findpid
if not defined PID (
  echo tarmac is not running.
  exit /b 0
)
rem Ask the server to close its database and exit; fall back to ending the process.
curl -s -m 5 -X POST "http://127.0.0.1:%PORT%/api/shutdown" >nul 2>&1
for /l %%i in (1,1,5) do (
  call :findpid
  if not defined PID goto stopped
  ping -n 2 127.0.0.1 >nul
)
taskkill /PID %PID% /F >nul 2>&1
:stopped
echo tarmac stopped.
exit /b 0

rem Sets PID to the process listening on the tarmac port, or leaves it undefined.
:findpid
set "PID="
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /R /C:"127.0.0.1:%PORT% .*LISTENING"') do set "PID=%%p"
exit /b 0
