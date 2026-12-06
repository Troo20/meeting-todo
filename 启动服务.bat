@echo off
cd /d "%~dp0"
setlocal EnableExtensions

set "NODE_EXE="
where node >nul 2>nul
if not errorlevel 1 set "NODE_EXE=node"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"

if not defined NODE_EXE (
  echo.
  echo [ERROR] Node.js not found.
  echo Install Node.js 18 or newer from https://nodejs.org/ then double-click this file again.
  echo.
  pause
  exit /b 1
)

echo.
echo ==========================================
echo   Meeting notes to action items
echo ==========================================
echo.
echo Starting server. Your browser should open http://localhost:3123
echo.
echo Keep this window open: it IS the server.
echo Closing the browser is fine. Closing this window stops the service.
echo To reopen the page later, run the open-page file.
echo.

"%NODE_EXE%" server.js

echo.
echo Server stopped.
pause
