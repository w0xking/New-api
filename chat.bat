@echo off
chcp 65001 >nul
title New API - Multi-turn Chat
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0chat.ps1"
