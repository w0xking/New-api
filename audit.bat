@echo off
chcp 65001 >nul
if "%~1"=="" (
  python "%~dp0audit-analyze.py"
  echo.
  pause
  exit /b
)
python "%~dp0audit-analyze.py" %*
