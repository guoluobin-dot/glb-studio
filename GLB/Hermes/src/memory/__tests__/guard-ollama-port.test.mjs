import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * 守护抢 Ollama 端口前必须确认端口真的空了（2026-11-16）。
 *
 * 老代码 taskkill 失败也照样往下 launchOllama()，而新实例 bind 不到 11434 会秒退，
 * 于是变成守护自己注释里写的那个老鼠夹：每 60s 拉一个、每个都死、日志刷满。
 * 今天日志里就有一条 "清理卡死的 Ollama 失败: Command failed: taskkill /PID 23080 /T /F"。
 */
const __dirname = dirname(fileURLToPath(import.meta.url));
// 守护在桶根的 GLB/hermes-guard.js：从 src/memory/__tests__ 上溯 4 级才是 GLB
const SRC = readFileSync(join(__dirname, '..', '..', '..', '..', 'hermes-guard.js'), 'utf8');

function loadKiller({ owners, killThrows = false }) {
  const fi = SRC.indexOf('function killStuckOllama()');
  assert.ok(fi >= 0, 'killStuckOllama 必须存在');
  const fj = SRC.indexOf('\n}', fi);
  assert.ok(fj > fi, '函数体收尾没找到');
  const lines = [];
  const log = (m) => lines.push(String(m));
  const calls = [];
  const fn = new Function(
    'log', 'execFileSync', 'ollamaPortOwner', 'Atomics',
    'return ' + SRC.slice(fi, fj + 2),
  )(
    log,
    (cmd, args) => { calls.push(args.join(' ')); if (killThrows) throw new Error('Command failed: taskkill'); },
    () => (owners.length ? owners.shift() : 0),
    // 别让测试真等 5 秒
    { wait: () => 'ok' },
  );
  return { fn, lines, calls };
}

test('没人占端口：直接判定可用，不 taskkill', () => {
  const { fn, lines, calls } = loadKiller({ owners: [0] });
  assert.deepEqual(fn(), { free: true, pid: 0 });
  assert.equal(calls.length, 0);
  assert.equal(lines.length, 0);
});

test('杀成功且端口空出来：可以拉起', () => {
  const { fn, calls } = loadKiller({ owners: [23080, 0] });
  assert.deepEqual(fn(), { free: true, pid: 23080 });
  assert.match(calls[0], /\/PID 23080/);
});

test('taskkill 失败且端口还被同一个进程占着：必须判定不可用并说明原因', () => {
  const { fn, lines } = loadKiller({ owners: [23080, 23080, 23080, 23080], killThrows: true });
  const r = fn();
  assert.equal(r.free, false, '杀不掉还说端口空了，调用方就会去抢端口');
  assert.equal(r.pid, 23080);
  assert.ok(lines.some((l) => l.includes('清理卡死的 Ollama 失败')), '要记下 taskkill 失败');
  assert.ok(lines.some((l) => l.includes('本轮不拉起新 Ollama')), '要说清这轮不抢端口');
  assert.ok(lines.some((l) => l.includes('Ollama 桌面版') || l.includes('开机自启')), '要给出用户能做的下一步');
});

test('杀掉旧的但马上有别的进程顶上：也算没空出来，且报新 pid', () => {
  const { fn } = loadKiller({ owners: [23080, 9999] });
  const r = fn();
  assert.equal(r.free, false);
  assert.equal(r.pid, 9999, '日志要指向真正占着端口的那个进程');
});

test('两个拉起入口都要先看端口是否真空出来', () => {
  assert.match(SRC, /const cleared = killStuckOllama\(\);/, '主失败分支要接住返回值');
  assert.match(SRC, /if \(!cleared\.free\) return;/, '没空出来就别拉');
  // 那段在 ensureOllama 内部，往后取窗口（往前取会切成空串，断言就变成永远通过）
  const at = SRC.indexOf('Ollama 在跑但 0 个模型');
  assert.ok(at > 0, '先确认这段还在');
  const emptyModel = SRC.slice(at, at + 1600);
  assert.match(emptyModel, /if \(ollamaPortOwner\(\)\) \{[\s\S]{0,200}return;[\s\S]{0,80}\}[\s\S]{0,80}launchOllama\(\);/,
    '切自带 Ollama 那条路同样要先确认端口已释放');
});

/*
 * 2026-11-16 实测到的另一件事：守护重启后第一轮 /api/tags 超时一次，
 * 就把已经"就绪（2 个模型）"的 Ollama 杀掉重启。GPU 忙时这种超时是常态，
 * 代价却是一次十几秒的模型重新加载 + 算力灯先绿后红。
 * 卡死的服务会连续多轮不响应，所以判定要按"连续几次"，不是"这一次"。
 */
test('单次探测失败不许动 Ollama 进程，要连续两轮才算卡死', () => {
  const at = SRC.indexOf('// 端口有人占但不响应 = 卡死');
  assert.ok(at > 0, '找不到那段拉起前的处理');
  const window = SRC.slice(at - 900, at);
  assert.match(window, /if \(ollamaFails < 2\) return;/, '杀进程/重拉之前必须先看连续失败次数');
  // 探测超时也要放宽：GPU 忙时 /api/tags 5 秒回不来是常态
  assert.match(SRC, /httpGetJson\(OLLAMA_TAGS_URL,\s*9000\)/, 'Ollama 探测超时不该还是 5 秒');
  // 反过来也要成立：真失联仍然要自愈，不能因为加了门槛就不管了
  const after = SRC.slice(at, at + 900);
  assert.match(after, /launchOllama\(\);/, '连续失败后仍然要拉起');
  assert.match(after, /waitOllamaReady/, '拉起后仍然要等到就绪');
});
