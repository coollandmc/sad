@echo off
echo Creating Startup Check Task...
echo This requires Administrator privileges. If it fails, right-click and 'Run as administrator'.

:: Create the task to run on user logon
schtasks /create /tn "AlchakStartupCheck" /tr "powershell.exe -ExecutionPolicy Bypass -WindowStyle Hidden -File 'C:\Users\djord\OneDrive\Documents\GitHub\alchakfederation.github.io\alchakfederation.github.io\startup_check.ps1'" /sc onlogon /f

if %errorlevel% neq 0 (
    echo.
    echo [ERROR] Failed to create task. Access Denied.
    echo Please right-click this file and select 'Run as administrator'.
    pause
) else (
    echo.
    echo [SUCCESS] Task 'AlchakStartupCheck' created successfully!
    timeout /t 5
)
