@echo off
chcp 65001 >nul
title New API - Local Server
cd /d "%~dp0"

set PORT=3000
set SQLITE_PATH=%~dp0data\one-api.db
rem Set your own secret before running, e.g. edit the line below or: set SESSION_SECRET=your-random-secret
set SESSION_SECRET=CHANGE_ME_TO_A_RANDOM_SECRET
set DEFAULT_LANGUAGE=zh-CN
set TZ=Asia/Shanghai
set ERROR_LOG_ENABLED=true

echo ==================================================
echo   New API starting at http://localhost:3000
echo   Database: %SQLITE_PATH%
echo   Press Ctrl+C to stop
echo ==================================================
echo.

new-api.exe
pause
