@echo off
setlocal enabledelayedexpansion
title Solana Sniper Terminal
cd /d "%~dp0"

echo ========================================================
echo   Solana Memecoin Trading Terminal (Live WebSocket UI)
echo ========================================================

where py >nul 2>&1
if %errorlevel%==0 (
    set PY_CMD=py -3
) else (
    where python >nul 2>&1
    if %errorlevel%==0 (
        set PY_CMD=python
    ) else (
        echo [ERROR] Python 3.10+ is not installed or not on PATH.
        echo Download Python from https://www.python.org/downloads/ and check "Add Python to PATH".
        pause
        exit /b 1
    )
)

if not exist ".venv\Scripts\python.exe" (
    echo [1/3] Creating virtual environment (.venv)...
    %PY_CMD% -m venv .venv
    if errorlevel 1 (
        echo [ERROR] Failed to create .venv.
        pause
        exit /b 1
    )
)

echo [2/3] Installing / verifying dependencies...
".venv\Scripts\python.exe" -m pip install --quiet --upgrade pip
".venv\Scripts\python.exe" -m pip install --quiet -r requirements.txt
if errorlevel 1 (
    echo [ERROR] Dependency installation failed.
    pause
    exit /b 1
)

echo [3/3] Starting Live Terminal on http://localhost:8765 ...
start "" /b cmd /c "timeout /t 2 /nobreak >nul && start http://localhost:8765"
".venv\Scripts\python.exe" -m uvicorn server:app --host 127.0.0.1 --port 8765
pause
