@echo off
rem ============================================================================
rem  GLB family bucket - unified launcher (project root).
rem
rem  WHY THIS FILE LIVES IN THE ROOT:
rem  The GLB Studio UI (hardcoded copy inside app.asar) shows a banner telling
rem  the user to double-click a launcher .cmd file once Hermes is down. That
rem  file name must exist here, in the first folder you open.
rem
rem  WHY IT NOW EXITS INSTANTLY (2026-11-11):
rem  This file used to CALL the real script and sit there as a black console
rem  for several seconds. Users developed the habit of closing that black
rem  window - and if they closed it before the script reached the "start GUI"
rem  line, the GUI simply never opened ("close the window, app is gone").
rem  Now this shim does one thing: hand everything to GLB\start-glb.cmd as a
rem  fully detached hidden process, then close itself. The double-click shows
rem  a console flash for under a second and nothing else. There is no window
rem  left that could be closed by mistake.
rem
rem  Errors are NOT lost: start-glb.cmd logs to GLB\start-error.log and pops a
rem  dialog on failure. Guard activity goes to GLB\Hermes\data\guard.log.
rem
rem  ASCII only: this console runs code page 936, non-ASCII breaks .cmd lines.
rem ============================================================================
title Start GLB Suite

set "ROOT=%~dp0"
set "SUITE=%ROOT%GLB\start-glb.cmd"
set "NODE=%ROOT%GLB\node\node.exe"
set "HELPER=%ROOT%GLB\run-hidden.js"

if not exist "%SUITE%" (
    echo [ERROR] Cannot find %SUITE%
    echo The bucket looks incomplete. Expected GLB\start-glb.cmd next to this file.
    pause
    exit /b 1
)
if not exist "%NODE%" (
    echo [ERROR] Cannot find %NODE%
    pause
    exit /b 1
)
if not exist "%HELPER%" (
    echo [ERROR] Cannot find %HELPER%
    pause
    exit /b 1
)

rem Detach the real launcher into a hidden process group, then vanish.
"%NODE%" "%HELPER%" "%ROOT%GLB" "%SystemRoot%\System32\cmd.exe" /c "%SUITE%"
exit /b 0