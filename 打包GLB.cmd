@echo off
setlocal
title Pack GLB Suite
rem ---------------------------------------------------------------------------
rem  Pack the whole family bucket into ONE portable zip you can send to anyone.
rem
rem  WHY THIS SCRIPT EXISTS:
rem  Right-click "compress to zip" on a running bucket fails - GLB Studio /
rem  Hermes / Ollama keep the DB and config files locked, the Explorer zip
rem  aborts mid-way with "file in use" / access denied. Also, recompressing
rem  10GB of model files takes hours for zero gain.
rem
rem  STEPS:
rem   1) stop the whole stack first (GLB Studio + Hermes + guard + Ollama)
rem   2) pack with Windows built-in tar.exe (Win10 1803+), STORE mode:
rem      no recompression - about 16GB copies in a few minutes
rem   3) skip temp/cache/backup files that do not need to travel
rem
rem  RECEIVING SIDE: unzip anywhere (no admin needed), then double-click
rem  GLB\GLB\GLB Studio.exe (or the root launcher). First boot auto-starts
rem  the local stack and auto-downgrades AI models on small-RAM machines.
rem
rem  ASCII-only rule: this console runs code page 936 - non-ASCII bytes in a
rem  .cmd corrupt whole lines. See GLB\start-glb.cmd header for history.
rem ---------------------------------------------------------------------------
set "BASE=%~dp0"
rem BASE ends with a backslash. As a quoted argv the trailing backslash escapes
rem the closing quote (MSVCRT rules) and tar.exe gets a mangled -C argument.
rem Same trap as GLB\start-glb.cmd - strip it before quoting.
set "BASENC=%BASE:~0,-1%"
set "SUITE=%BASE%GLB\stop-glb.cmd"
set "TAR=%SystemRoot%\System32\tar.exe"
if not exist "%SUITE%" (
    echo [ERROR] Cannot find %SUITE% - the bucket looks incomplete.
    pause
    exit /b 1
)
if not exist "%TAR%" (
    echo [ERROR] tar.exe not found - need Windows 10 1803 or later.
    pause
    exit /b 1
)

echo [1/3] Stopping the running stack (GLB Studio + Hermes + guard + Ollama)...
call "%SUITE%"
echo       ...stop script finished (code %errorlevel%).

rem STAMP must be locale independent. On zh-CN Windows %date% is like
rem "Fri 2026-11-13" with the weekday first, so the old slicing produced
rem garbage names such as "GLB-Studio-portable-Fri 22611.zip" (with a space).
set "STAMP="
for /f %%I in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd"') do set "STAMP=%%I"
if not defined STAMP set "STAMP=%RANDOM%"
set "OUT=%BASE%GLB-Studio-portable-%STAMP%.zip"
if exist "%OUT%" (
    echo [ERROR] Output already exists: %OUT%
    echo         Rename or delete it first^, then run this script again.
    pause
    exit /b 1
)

echo [2/3] Packing in STORE mode (no recompress, ~16GB, a few minutes)...
echo       Writing %OUT%
rem GLBUserData session dirs (render-cache, Local/Session Storage, Network,
rem shared_proto_db) are Electron login state: useless on another PC and
rem they can carry cookies. Everything else under GLBUserData MUST travel.
"%TAR%" -a -cf "%OUT%" --options zip:compression=store ^
  --exclude "GLB-Studio-portable-*.zip" ^
  --exclude "GLB/GLB/resources/app.asar.bak*" ^
  --exclude "GLB/Hermes/upload/temp" ^
  --exclude "GLB/Hermes/data/frames" ^
  --exclude "GLB/Hermes/data/.tmp-*" ^
  --exclude "*.log" ^
  --exclude "*.db-wal" ^
  --exclude "*.db-shm" ^
  --exclude "GLB/GLBUserData/render-cache" ^
  --exclude "GLB/GLBUserData/Local Storage" ^
  --exclude "GLB/GLBUserData/Session Storage" ^
  --exclude "GLB/GLBUserData/Network" ^
  --exclude "GLB/GLBUserData/shared_proto_db" ^
  -C "%BASENC%" .
if errorlevel 1 (
    echo [ERROR] Packing failed ^(code %errorlevel%^).
    echo         Check free disk space on this drive - about 16-17GB is needed.
    echo         ^(If services were re-started during packing, close them and retry.^)
    pause
    exit /b 1
)

echo [3/3] Done.
for %%F in ("%OUT%") do echo       Size: %%~zF bytes
echo.
echo       Send this zip file. On the other PC:
echo         1. make sure the drive has enough free space (~17GB after unzip)
echo         2. unzip KEEPING folder structure
echo         3. double-click GLB\GLB\GLB Studio.exe
echo            (first boot auto-starts Hermes+Ollama; AI models auto-downgrade
echo             on low-RAM machines, no manual setup needed)
pause
exit /b 0
