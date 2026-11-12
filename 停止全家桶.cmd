@echo off
rem ============================================================================
rem  GLB family bucket - stop the stack (project root).
rem
rem  Pairs with the launcher beside this file so the root folder explains
rem  itself: one file to start, one file to stop. Same ASCII-only rule - see
rem  the header of the launcher for why non-ASCII breaks a .cmd on codepage 936.
rem
rem  Stops GLB Studio + Hermes + guard + Ollama and their child processes
rem  (including the llama-server workers Ollama leaves behind on aborted
rem  requests, which otherwise eat the whole GPU until inference starts
rem  failing with CUDA out of memory while health still reports OK).
rem ============================================================================
title Stop GLB Suite

set "SUITE=%~dp0GLB\stop-glb.cmd"
if not exist "%SUITE%" (
    echo [ERROR] Cannot find %SUITE%
    pause
    exit /b 1
)
call "%SUITE%"
exit /b %errorlevel%