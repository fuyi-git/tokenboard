@echo off
rem ============================================================
rem  tokenboard  Windows 保活脚本（可选）
rem  Keep-alive loop. Double-click = ensure service + open page.
rem  Pass "noopen" to skip opening the browser (used at logon).
rem  Port comes from config.json (listen.port) or TB_PORT env; logs rotate at 5MB.
rem ============================================================
setlocal enabledelayedexpansion
cd /d "%~dp0"
set "NODE_OPTIONS="
set "NODE_NO_WARNINGS=1"
set "NOOPEN="
if /i "%~1"=="noopen" set "NOOPEN=1"
set "OPENED="

set "USERDIR=%USERPROFILE%"
set "NODEVER="
if exist "%USERDIR%\.workbuddy\binaries\node\versions\current" (
  set /p NODEVER=<"%USERDIR%\.workbuddy\binaries\node\versions\current"
)
set "NODE=%USERDIR%\.workbuddy\binaries\node\versions\%NODEVER%\node.exe"
if not exist "%NODE%" set "NODE=node"

if not exist "logs" mkdir "logs"

rem 端口口径与 server.mjs 一致：TB_PORT > config.json listen.port > 3081
set "PORT="
if defined TB_PORT set "PORT=%TB_PORT%"
if not defined PORT (
  for /f "usebackq delims=" %%p in (`"%NODE%" port.mjs 2^>nul`) do set "PORT=%%p"
)
if not defined PORT set "PORT=3081"
title tokenboard-!PORT!

:loop
rem 用 HTTP 健康探测判活：只认真正的看板接口，不是「端口被谁占着」
"%NODE%" port.mjs --check >nul 2>&1
if not errorlevel 1 (
  if not defined OPENED (
    set "OPENED=1"
    if not defined NOOPEN start "" "http://127.0.0.1:!PORT!/"
  )
  ping -n 16 127.0.0.1 >nul
  goto loop
)

rem 日志轮转：超过 5MB 轮成 svc.old.log，只留一份旧的
for %%F in ("logs\svc.log") do if %%~zF GTR 5242880 move /y "logs\svc.log" "logs\svc.old.log" >nul 2>&1

echo [%DATE% %TIME%] starting tokenboard port=!PORT! (node=%NODE%) >> "logs\svc.log"
"%NODE%" server.mjs >> "logs\svc.log" 2>&1
echo [%DATE% %TIME%] tokenboard exited code=%ERRORLEVEL%, restart in 5s >> "logs\svc.log"
ping -n 6 127.0.0.1 >nul
goto loop
