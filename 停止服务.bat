@echo off
cd /d "%~dp0"

if exist "data\server.pid" goto killit

echo.
echo No running record found (data\server.pid missing).
echo The server is probably not running. If a console window is still open, close it.
echo.
pause
exit /b 0

:killit
set /p SRVPID=<"data\server.pid"
echo Stopping process %SRVPID% ...
taskkill /PID %SRVPID% /F >nul 2>nul
if errorlevel 1 (
  echo That process already exited. Cleaning up the record file.
) else (
  echo Stopped.
)
del "data\server.pid" >nul 2>nul
timeout /t 2 >nul
