@echo off
chcp 65001 >nul
title Vixth Assist - Bot de Stickers con Sonido
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
    echo [ERROR] Node.js no esta instalado. Descargalo desde https://nodejs.org
    pause
    exit /b 1
)

if not exist "node_modules" (
    echo Instalando dependencias por primera vez...
    call npm install
    if %errorlevel% neq 0 (
        echo [ERROR] Fallo npm install.
        pause
        exit /b 1
    )
)

if "%~1"=="" (
    node src/index.js --qr
) else (
    node src/index.js %*
)
pause
