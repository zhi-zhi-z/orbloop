@echo off
rem Orbloop Windows one-click installer launcher.
rem Double-click this file. It calls install-windows.ps1 next to it with
rem -NoProfile -ExecutionPolicy Bypass, so no execution-policy change is needed.
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-windows.ps1"
set "EXITCODE=%ERRORLEVEL%"
if "%EXITCODE%"=="9009" (
  echo.
  echo PowerShell was not found on this computer.
  echo Open https://nodejs.org and install Node.js LTS first, then run this file again.
  pause
)
exit /b %EXITCODE%
