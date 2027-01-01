# ============================================================================
#  停止 GLB 全家桶：GLB Studio + Hermes(API) + hermes-guard + Ollama
#
#  为什么要有这个文件：GLB\stop-glb.cmd 一直在调 stop-glb-stack.ps1，
#  但这个文件在全家桶从 D: 挪到 E: 的过程中丢了 —— 于是停止按钮点下去
#  只会打印一句 "stop-glb-stack.ps1 not found next to this script"，
#  看起来像"点了没反应"，实际是脚本根本不在。启动侧没人发现，是因为
#  启动侧是另一套文件（start-glb.cmd + hermes-guard.js）且是自包含了。
#
#  杀进程的匹配方式：按**命令行**匹配，不是按进程名。
#  进程名 node.exe 是所有 Node 程序共用的（编辑器的语言服务器、
#  各种 CLI 工具），按进程名会把用户正在跑的别的东西一起杀掉。
#  这里只认 "跑 hermes.js 的 node" / "跑 hermes-guard.js 的 node" /
#  ollama.exe / llama-server.exe / GLB Studio.exe。
#
#  顺序：先杀界面，再杀 guard，再杀 Hermes，最后才是 Ollama。
#  反过来的话 guard 会在 Ollama 死掉之后又把 Hermes 拉起来，白干。
#
#  编码：UTF-8 带 BOM。PowerShell 5.1 不带 BOM 会把中文读成乱码，
#  而 .cmd 那侧是 GBK，所以中文只放在这里，cmd 保持纯 ASCII。
# ============================================================================

$ErrorActionPreference = 'Continue'
$base = Split-Path -Parent $MyInvocation.MyCommand.Path

function Test-IsOurNode($cmdLine) {
    $c = [string]$cmdLine
    if (-not $c) { return $false }
    # 只认这两个脚本，避免误伤其它 Node 程序
    return ($c -match 'hermes-guard\.js') -or ($c -match 'hermes\.js')
}

$stopped = @()

# 1) 界面进程
$ui = Get-Process -Name 'GLB Studio' -ErrorAction SilentlyContinue
if ($ui) {
    $ui | Stop-Process -Force
    $stopped += "GLB Studio ($($ui.Count) 个进程)"
}

# 2) guard + Hermes：按命令行匹配，不用进程名
$nodes = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue
$targets = $nodes | Where-Object { Test-IsOurNode $_.CommandLine }
foreach ($p in $targets) {
    try {
        # taskkill /T 连子进程一起收。单纯 Stop-Process 会留下 ffmpeg/sherpa 孤儿
        $r = & taskkill /PID $p.ProcessId /T /F 2>&1
        $stopped += "Hermes 链路 pid=$($p.ProcessId)"
    } catch {
        # 进程可能在我们枚举完之后自己退了，那不是错误
    }
}

# 3) Ollama 与它的模型进程
#    llama-server 是 Ollama 每次请求拉起的 worker；中止/超时的请求会留下
#    僵尸进程，几个就能把整块显存吃光，之后每次推理都 CUDA OOM，而
#    健康检查仍然显示正常 —— 所以这里必须连它一起清。
#    2027-01-01：本地模型已由 LocModel 托管，它的 llama-server.exe 同名且
#    常驻 8686；误杀会让顶栏「本地模型」变红并重新加载几十秒。只清非 LocModel
#    的残留 worker，保留正在服务 LocModel 的进程。
$locModelPids = @()
$lmConn = Get-NetTCPConnection -LocalPort 8686 -State Listen -ErrorAction SilentlyContinue
if ($lmConn) { $locModelPids = @($lmConn.OwningProcess | Select-Object -Unique) }
$llamaProcs = Get-CimInstance Win32_Process -Filter "Name='llama-server.exe'" -ErrorAction SilentlyContinue
$killedWorkers = 0
$keptWorkers = 0
foreach ($p in @($llamaProcs)) {
    $cmd = [string]$p.CommandLine
    if (($locModelPids -contains $p.ProcessId) -or ($cmd -match 'LocModelData') -or ($cmd -match '--port\s+8686')) {
        $keptWorkers++
        continue
    }
    try {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop
        $killedWorkers++
    } catch {}
}
if ($killedWorkers -gt 0) { $stopped += "llama-server 残留 worker ($killedWorkers 个)" }
if ($keptWorkers -gt 0) { Write-Host "   [保留] LocModel 本地模型进程 ($keptWorkers 个)，停止 GLB 不影响本地模型" }
$ollamaProcs = Get-Process -Name 'ollama' -ErrorAction SilentlyContinue
if ($ollamaProcs) {
    $ollamaProcs | Stop-Process -Force
    $stopped += "ollama ($($ollamaProcs.Count) 个进程)"
}

# 4) 保险：Hermes 端口还在占用的话，说明有漏网的进程占了它
Start-Sleep -Milliseconds 800
$stillUp = $false
foreach ($port in @(17841, 11434)) {
    $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
    if ($conn) {
        $stillUp = $true
        Write-Host ("   [WARN] 端口 {0} 仍被占用 (pid {1})" -f $port, ($conn.OwningProcess -join ','))
    }
}

if ($stopped.Count -eq 0) {
    Write-Host '   没有发现正在运行的 GLB 进程（可能本来就没启动）。'
} else {
    foreach ($s in $stopped) { Write-Host "   已停止: $s" }
}

if ($stillUp) {
    Write-Host '   有端口仍在监听，建议重启电脑或手工确认上面列出的 pid。'
    exit 1
}

Write-Host '   GLB 全家桶已停止。'
exit 0