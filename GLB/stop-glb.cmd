@echo off
rem ============================================================================
rem  Stop the GLB stack (GLB Studio + Hermes + Ollama + guard).
rem
rem  WHY THIS FILE IS ASCII-ONLY:
rem  A .cmd file is read by cmd.exe using the OEM codepage (936 on this machine).
rem  UTF-8 bytes WITHOUT a BOM get decoded as GBK, which corrupts the text and
rem  can produce stray backslashes that swallow the next line - the stop button
rem  then dies with something like "'icy' is not recognized as an internal or
rem  external command" and the app never closes.
rem  start-glb.cmd already learned this lesson; this file now follows it.
rem  Never add non-ASCII characters here, not even in comments.
rem
rem  Chinese notes live in the .ps1 file instead, which is read by PowerShell
rem  (UTF-8 WITH BOM), so it decodes correctly.
rem ============================================================================
title Stop GLB Stack

if not exist "%~dp0stop-glb-stack.ps1" (
  echo [FAIL] stop-glb-stack.ps1 not found next to this script.
  pause
  exit /b 1
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0stop-glb-stack.ps1"
if errorlevel 1 (
  echo.
  echo [FAIL] Stop script returned an error. Please check processes manually.
) else (
  echo.
  echo [OK] Stack stopped.
)
rem timeout fails with "not supported" when stdin is redirected (e.g. run from
rem another script or piped). ping -n works in both cases.
ping -n 4 127.0.0.1 >nul
exit /b 0