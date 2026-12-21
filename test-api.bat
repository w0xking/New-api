@echo off
chcp 65001 >nul
title New API - Test Call
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0test-api.ps1"
echo.
echo ==================================================
echo   Done. Press any key to close.
echo ==================================================
pause >nul
