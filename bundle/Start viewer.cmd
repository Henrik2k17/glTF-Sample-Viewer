@echo off
title MSFS viewer
if not exist "%~dp0viewer\index.html" (
    echo The viewer files are missing. Extract the whole zip file first, then start it from the extracted folder.
    pause
    exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0serve.ps1"
if errorlevel 1 pause
