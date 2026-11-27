@echo off
chcp 65001 >nul
cd /d "%~dp0"
title MDreader
set "URL=http://localhost:4731/"

where npm >nul 2>&1
if errorlevel 1 (
  echo Node.js가 필요합니다.
  pause
  exit /b 1
)

if not exist node_modules call npm install
if not exist dist\index.html call npm run build

call :port_open
if not errorlevel 1 (
  call :open_app
  exit /b 0
)

start "MDreader" /b cmd /c "npx vite preview --port 4731 --strictPort"

for /L %%i in (1,1,40) do (
  call :port_open
  if not errorlevel 1 goto ready
  ping -n 2 127.0.0.1 >nul
)

echo 서버가 열리지 않았습니다.
pause
exit /b 1

:ready
call :open_app
echo.
echo 이 창을 닫으면 뷰어도 멈춥니다.
:hold
ping -n 3 127.0.0.1 >nul
call :port_open
if errorlevel 1 exit /b 0
goto hold

:port_open
netstat -ano | findstr "LISTENING" | findstr /C:":4731 " >nul
exit /b

:open_app
set "APP="
if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" set "APP=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not defined APP if exist "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe" set "APP=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
if not defined APP if exist "%LocalAppData%\Microsoft\Edge\Application\msedge.exe" set "APP=%LocalAppData%\Microsoft\Edge\Application\msedge.exe"
if not defined APP if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "APP=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not defined APP if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "APP=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not defined APP if exist "%LocalAppData%\Google\Chrome\Application\chrome.exe" set "APP=%LocalAppData%\Google\Chrome\Application\chrome.exe"
if not defined APP goto open_default
start "" "%APP%" --app=%URL%
exit /b 0

:open_default
start "" "%URL%"
exit /b 0
