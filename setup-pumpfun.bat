@echo off
echo ========================================
echo   Pump.fun API Setup Script
echo ========================================
echo.

REM Check if .env.example exists
if not exist "backend\.env.example" (
    echo ERROR: backend\.env.example not found!
    echo Please make sure you're in the AlphaDegen directory.
    pause
    exit /b 1
)

REM Check if .env already exists
if exist "backend\.env" (
    echo .env file already exists!
    echo.
    choice /C YN /M "Do you want to overwrite it"
    if errorlevel 2 goto :skip_copy
)

REM Copy .env.example to .env
echo Creating backend\.env file...
copy "backend\.env.example" "backend\.env" >nul
echo ✓ Created backend\.env
echo.

:skip_copy

REM Prompt for API key
echo.
echo ========================================
echo   Enter Your PumpPortal API Key
echo ========================================
echo.
echo If you don't have one yet:
echo 1. Visit: https://pumpportal.fun/
echo 2. Sign up (free)
echo 3. Generate API key
echo 4. Come back here
echo.
set /p API_KEY="Paste your API key here (or press Enter to skip): "

if "%API_KEY%"=="" (
    echo.
    echo Skipped API key setup.
    echo You can add it manually to backend\.env later.
    goto :test_skip
)

REM Update .env file with API key
echo.
echo Updating backend\.env with your API key...
powershell -Command "(Get-Content 'backend\.env') -replace 'PUMPPORTAL_API_KEY=.*', 'PUMPPORTAL_API_KEY=%API_KEY%' | Set-Content 'backend\.env'"
echo ✓ API key added to backend\.env
echo.

REM Test the API key
echo ========================================
echo   Testing Your API Key
echo ========================================
echo.
cd backend
call node test_pumpfun.js
cd ..
echo.

:test_skip

echo ========================================
echo   Setup Complete!
echo ========================================
echo.
echo Next steps:
echo 1. Start your app: npm run dev
echo 2. Click "Pump.fun" button in sidebar
echo 3. See fresh tokens!
echo.
echo Need help? Read GET_PUMPFUN_API.md
echo.
pause
