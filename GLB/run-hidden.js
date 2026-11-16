/**
 * run-hidden.js —— 静默拉起后台服务（start-glb.cmd 专用）
 *
 * 用法：node.exe run-hidden.js <工作目录> <exe 路径> [参数...]
 *
 * 为什么需要它：cmd 的 `start "" xxx.exe` 每个都会立一个控制台窗口
 * —— Ollama / 守护 / Hermes 三个服务就是任务栏上常驻的三个黑窗口。
 * cmd 自己没有"无窗口启动"的能力；PowerShell 的 -WindowStyle Hidden
 * 每次要冷启动一个解释器（慢，且偶发闪窗）。全家桶自带 Node，
 * 而 child_process.spawn({ detached, windowsHide, stdio:'ignore' })
 * 在 Win32 上就是 CREATE_NO_WINDOW —— 真·零窗口。
 * 守护 hermes-guard.js 早就是用同一组参数拉起 Hermes/Ollama 的，
 * 本脚本只是把"启动脚本首次拉起"这一段补齐，两条路径行为一致。
 *
 * stdio 一律 ignore：服务输出走各自日志（guard.log、Ollama 自己的日志），
 * 不再依赖那个被关掉的窗口；启动进度只在启动器窗口里显示。
 */
const { spawn } = require('child_process');

const [cwd, exe, ...rest] = process.argv.slice(2);



/*
 * 服务进程一律不带代理环境变量启动。
 *
 * Node 在进程启动时就按 HTTP_PROXY + NODE_USE_ENV_PROXY 建好 globalAgent，
 * 之后再补 NO_PROXY 是无效的（hermes-guard.js 里那段补 NO_PROXY 的保护因此白写）。
 * 被带代理的终端/工具链启动时，守护会把活着的 Hermes/Ollama 探成死的，
 * 于是不停拉僵尸实例、还杀掉正常的 Ollama —— 界面上就是状态灯反复红。
 * 代理该不该给云端用，由守护自己按 config 优先、系统代理兜底去算（proxyEnv()），
 * 不需要从这里偷渡进去。
 */
const childEnv = { ...process.env };
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy',
  'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY']) delete childEnv[k];
childEnv.NO_PROXY = '127.0.0.1,localhost,::1';
if (!cwd || !exe) {
  console.error('usage: run-hidden.js <cwd> <exe> [args...]');
  process.exit(2);
}
try {
  const child = spawn(exe, rest, {
    cwd,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: childEnv,
  });
  child.unref();
} catch (err) {
  console.error('launch failed: ' + (err && err.message));
  process.exit(1);
}