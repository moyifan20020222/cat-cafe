@echo off
rem Clowder AI one-click launcher for Windows.
rem Double-click this file, or run it from a terminal with any of the flags
rem understood by scripts\start-local.ps1 (for example: start.cmd -Quick).
setlocal
set "PROJECT_DIR=%~dp0"

where powershell >nul 2>nul
if errorlevel 1 (
    echo [ERR] Windows PowerShell was not found on PATH.
    exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%PROJECT_DIR%scripts\start-local.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
    echo.
    echo Launcher exited with code %EXIT_CODE%.
    pause
)

exit /b %EXIT_CODE%
