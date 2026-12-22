@echo off
echo.
echo  City Council Meeting System
echo  ============================
echo.

where node >nul 2>nul
if %errorlevel% neq 0 (
    echo  ERROR: Node.js not found.
    echo  Download it from https://nodejs.org
    pause
    exit /b 1
)

echo  Starting server...
echo.
echo  Open in browser: http://localhost:3000
echo.
echo  Press Ctrl+C to stop.
echo.

cd /d "%~dp0"
node server.js
pause
