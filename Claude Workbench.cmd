@echo off
setlocal
rem Double-click launcher for Claude Workbench (the desktop app).
rem %~dp0-relative so the folder can be renamed or moved. This window closes
rem by itself once the app is open; the app lives in its own window and tray.
title Claude Workbench

cd /d "%~dp0workbench"
if errorlevel 1 (
  echo Could not find the workbench folder next to this launcher.
  echo Expected: %~dp0workbench
  goto :failed
)

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js is not installed, or not on your PATH.
  echo Install Node 20.10 or newer from https://nodejs.org then run this again.
  goto :failed
)

if not exist "node_modules\" (
  echo First run - installing dependencies, this takes a few minutes...
  call npm install
  if errorlevel 1 (
    echo.
    echo npm install failed. Scroll up for the reason.
    goto :failed
  )
)

node scripts\vendor.mjs
if errorlevel 1 (
  echo.
  echo Could not prepare the app files. Scroll up for the reason.
  goto :failed
)

start "" "node_modules\electron\dist\electron.exe" .
exit /b 0

:failed
echo.
pause
exit /b 1
