@echo off
setlocal enabledelayedexpansion
title Start GLB Suite
rem ---------------------------------------------------------------------
rem All lines below are intentionally ASCII-only.
rem Reason: this console runs code page 936 (GBK). A .cmd saved as UTF-8
rem without BOM makes the GBK parser mis-read non-ASCII bytes, which
rem corrupts whole lines (we saw "'_GUARD' is not recognized", "syntax
rem error at ..."). That broke the launcher completely.
rem Chinese text lives in the .ps1 / .vbs files, which handle Unicode.
rem ---------------------------------------------------------------------
rem This script now runs HIDDEN: the root launcher detaches it via
rem run-hidden.js, so nobody ever sees this console. Two consequences:
rem   1) NEVER use "pause" - it would hang forever with no window.
rem      Failures go through :fail (start-error.log + popup dialog).
rem   2) "timeout" refuses to run when stdin has no console; use ping.
rem There is no readiness wait loop either: closing a visible launcher
rem window mid-wait used to skip the "start GUI" line entirely, which
rem looked exactly like "close the black window, app disappears".
rem ---------------------------------------------------------------------
set "BASE=%~dp0"
set "GUARD=%BASE%hermes-guard.js"
set "APP=%BASE%GLB\GLB Studio.exe"
set "HERMES_PORT=17841"

if not exist "%GUARD%" (call :fail "Missing guard script: %GUARD%" & exit /b 1)
if not exist "%APP%" (call :fail "Missing app: %APP%" & exit /b 1)
if not exist "%BASE%run-hidden.js" (call :fail "Missing helper: %BASE%run-hidden.js" & exit /b 1)

rem Note on ordering: the "already running" check must NOT short-circuit here.
rem It used to exit before starting Hermes/Ollama, so a machine where only the
rem UI was left running ended up with a half-dead stack: window open, every
rem analysis failing with connection refused, and no obvious way to recover.
rem So: bring the services up first, then decide about the window.

set "OLLAMA_MODELS=%BASE%Ollama\models"
rem Keep one model resident at a time: on an 8GB GPU a second resident model pushes the
rem newly requested one onto CPU (qwen3.5-4b measured 60 tok/s alone vs 2-3 tok/s alongside gemma4-e4b).
set "OLLAMA_MAX_LOADED_MODELS=1"
set "GLB_BUNDLE_ROOT=%BASE%"

rem BASE ends with a backslash. Handing "%BASE%" as an argv to node breaks under
rem the Windows C runtime quoting rules (trailing backslash escapes the closing
rem quote, the child sees E:\...\GLB" and spawn fails with a bogus cwd). Strip the
rem final backslash before passing it as a quoted argument.
set "BASENC=%BASE:~0,-1%"

rem ---------------------------------------------------------------------
rem Export the Windows system proxy to child processes.
rem
rem Why: the "Test connection" button in the analysis-engine panel runs in the
rem Electron main process, and its fetch is undici, which only reads
rem HTTPS_PROXY/HTTP_PROXY and never reads the Windows system proxy. Meanwhile
rem Node does not read env proxies unless NODE_USE_ENV_PROXY=1.
rem Result: the proxy software is up, the port is right, yet the button reports
rem "fetch failed" and every cloud request times out.
rem (undici's connect timeout surfaces only as "fetch failed", which also fails
rem  to match that button's timeout branch, so not a single useful clue is left.)
rem
rem Hermes resolves it by itself in js, but Electron has no such fallback --
rem it can only be helped from here, before the process starts.
rem ---------------------------------------------------------------------
set "GLB_PROXY="
for /f "tokens=3,3" %%c in ('reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings" /v ProxyServer 2^>nul') do set "GLB_PROXY=%%c"
if defined GLB_PROXY for /f "tokens=1" %%a in ("!GLB_PROXY!") do set "GLB_PROXY=%%a"
rem Accept a clean host:port only. A wrong proxy address is worse than no proxy at all:
rem every request then fails fast instead of going direct.
rem No pipes/child processes in this block: the script runs in a HIDDEN console and
rem "echo x | find y" deadlocks there (find.exe waits for a console stdin that does
rem not exist - 2026-11-11 incident froze the launcher on exactly that line).
rem Pure substring substitution checks: VAR:x= strips every "x"; if the string is
rem unchanged, "x" was absent. First-char checks catch leading "=" or ":" garbage;
rem ";" means a per-protocol proxy list that cannot be exported as one URL.
set "GLB_PROXY_BAD="
if defined GLB_PROXY (
    if "!GLB_PROXY:~0,1!"=="=" set "GLB_PROXY_BAD=1"
    if "!GLB_PROXY:~0,1!"==":" set "GLB_PROXY_BAD=1"
    if not "!GLB_PROXY:;=!"=="!GLB_PROXY!" set "GLB_PROXY_BAD=1"
    if "!GLB_PROXY::=!"=="!GLB_PROXY!" set "GLB_PROXY_BAD=1"
)
if defined GLB_PROXY if not defined GLB_PROXY_BAD (
    set "HTTPS_PROXY=http://!GLB_PROXY!"
    set "HTTP_PROXY=http://!GLB_PROXY!"
    echo       System proxy exported to child processes: http://!GLB_PROXY!
)
if defined GLB_PROXY if defined GLB_PROXY_BAD echo       [WARN] Unrecognised ProxyServer format, skipping: !GLB_PROXY!
if not defined GLB_PROXY echo       No Windows system proxy found; child processes will connect directly
rem Loopback must never be routed through the proxy: the health-check curl below and
rem every internal probe hits 127.0.0.1. If a proxy that mangles loopback CONNECT is
rem on, curl exits non-zero, this script thinks Ollama/Hermes are down, and starts a
rem second instance fighting for the port. undici (Node fetch) honours NO_PROXY too.
if not defined NO_PROXY set "NO_PROXY=127.0.0.1,localhost"
rem Required for Node to actually use the env vars above (parsed once at startup)
set "NODE_USE_ENV_PROXY=1"

rem Ollama must be started explicitly. hermes-guard.js only supervises the
rem Hermes API (17841)... actually it supervises Ollama too since 2026-10-05,
rem but the first launch still belongs here so cold start does not wait 60s.
rem
rem The stale-worker cleanup below matters: Ollama leaves llama-server processes
rem behind whenever a request is aborted (timeout / cancel / crash). A dozen of
rem them eat the whole 8GB card, and every later inference then fails with
rem "CUDA out of memory" while ollama health still reports OK.
rem Kill stale llama-server workers - but NOT the one LocModel is serving on 8686:
rem LocModel ships the same llama-server.exe name. Killing it silently kills the
rem local LLM that Hermes now calls (OpenAI-compatible API on 8686).
curl.exe -s --max-time 3 "http://127.0.0.1:8686/v1/models" >nul 2>&1
if errorlevel 1 (
    rem Do NOT taskkill all llama-server.exe: LocModel ships the same binary and may
    rem still be loading its model on 8686. Only clean stale non-LocModel workers.
    powershell -NoProfile -Command "$n=0; Get-CimInstance Win32_Process -Filter 'Name=''llama-server.exe''' | ForEach-Object { $c=[string]$_.CommandLine; if ($c -notmatch 'LocModelData' -and $c -notmatch '--port\s+8686') { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $n++ } }; if ($n -gt 0) { Write-Host ('      Cleaned stale model workers: ' + $n) }" >nul 2>&1
) else (
    echo       LocModel model server is running on 8686, keeping llama-server workers.
)

rem 2026-12-30: local LLM is served by LocModel (OpenAI-compatible API on 8686) only.
rem The bundled Ollama (11434) is no longer part of the pipeline -- do not start it.
echo       Local LLM = LocModel on 8686 (start the model in LocModel app if needed); bundled Ollama is retired.

rem The algorithm service needs to go through the local proxy to reach the cloud model.
rem Without this switch Node's built-in fetch connects directly and every cloud
rem request times out, which looks exactly like "the API key doesn't work".
rem Placed here as well so the guard keeps working even if started standalone.
set "NODE_USE_ENV_PROXY=1"

echo [1/2] Starting Hermes guard (supervises the algorithm API)...
"%BASE%node\node.exe" "%BASE%run-hidden.js" "%BASENC%" "%BASE%node\node.exe" "%GUARD%"

rem Hermes can take a while to initialise, and the guard only polls every 60s.
rem Nudge it directly if the API is still silent after a few seconds, so the
rem user does not sit through a two minute wait on a cold start.
rem Must run inside the Hermes folder: hermes.js resolves its config/DB relative
rem to the process working directory, not to the script location.
curl.exe -s --max-time 3 "http://127.0.0.1:%HERMES_PORT%/health" >nul 2>&1
if errorlevel 1 (
    if exist "%BASE%Hermes\src\hermes.js" (
        echo       Starting Hermes API directly...
        "%BASE%node\node.exe" "%BASE%run-hidden.js" "%BASE%Hermes" "%BASE%node\node.exe" "src\hermes.js"
    )
)

rem Only now check the window: services are guaranteed up regardless of outcome.
set "GUI_RUNNING="
for /f "tokens=1 delims=," %%i in ('tasklist /nh /fo csv /fi "imagename eq GLB Studio.exe" 2^>nul') do if %%i=="GLB Studio.exe" set "GUI_RUNNING=1"
if defined GUI_RUNNING (
    echo [OK] GLB Studio already running, services checked
    goto wait
)

:wait
echo [2/2] Starting GLB Studio...
start "" "%APP%"
endlocal
exit /b 0

:fail
rem %~1 = message. Never pause in a hidden console: log it and show a dialog.
echo [%date% %time%] [ERROR] %~1>> "%BASE%start-error.log"
powershell -NoProfile -Command "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show('Startup failed:' + [Environment]::NewLine + '%~1' + [Environment]::NewLine + 'Details: GLB\start-error.log', 'GLB Studio', 'OK', 'Error')" >nul 2>&1
exit /b 1
