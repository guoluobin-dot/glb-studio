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
  });
  child.unref();
} catch (err) {
  console.error('launch failed: ' + (err && err.message));
  process.exit(1);
}