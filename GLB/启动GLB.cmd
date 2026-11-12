@echo off
rem ============================================================================
rem  GLB family bucket - launcher shim (inside GLB folder).
rem  Same behavior as the root 启动GLB.cmd: hand start-glb.cmd to a hidden
rem  detached process and close this console immediately. ASCII only.
rem ============================================================================
title Start GLB Suite

set "ROOT=%~dp0"
set "SUITE=%ROOT%start-glb.cmd"
set "NODE=%ROOT%node\node.exe"
set "HELPER=%ROOT%run-hidden.js"
rem strip trailing backslash: "%ROOT%" as a quoted argv breaks Windows C runtime
rem quoting (backslash escapes the closing quote) and the child gets a bogus cwd
set "ROOTNC=%ROOT:~0,-1%"

if not exist "%SUITE%" (
    echo [ERROR] Cannot find %SUITE%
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

"%NODE%" "%HELPER%" "%ROOTNC%" "%SystemRoot%\System32\cmd.exe" /c "%SUITE%"
exit /b 0
