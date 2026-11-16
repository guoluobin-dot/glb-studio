import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import http from 'node:http';

/*
 * 守护的探测不能被环境变量代理骗掉（2026-11-16 的根因）。
 *
 * 实测：Node 在进程启动时就把 HTTP_PROXY + NODE_USE_ENV_PROXY 读进 globalAgent。
 * 之后再补 NO_PROXY、或者把变量从 process.env 删掉，都救不回来 ——
 * 守护里那段"没有 NO_PROXY 就补一个"的保护因此一直是空的。
 * 后果不是难看一点，而是守护把活着的 Hermes/Ollama 判成死的：
 * 每 60s 拉一个撞端口秒退的僵尸实例，还把已经就绪的 Ollama 杀掉重启两次。
 * 唯一可靠的办法是每次请求显式传 agent。
 */
const __dirname = dirname(fileURLToPath(import.meta.url));
// 守护和启动器都在桶根的 GLB/ 下：从 src/memory/__tests__ 上溯 4 级
const GUARD = readFileSync(join(__dirname, '..', '..', '..', '..', 'hermes-guard.js'), 'utf8');
const RUNHIDDEN = readFileSync(join(__dirname, '..', '..', '..', '..', 'run-hidden.js'), 'utf8');
const NODE_EXE = process.execPath;

function extractFn(name) {
  const fi = GUARD.indexOf('function ' + name);
  assert.ok(fi >= 0, name + ' 必须存在');
  return GUARD.slice(fi, GUARD.indexOf('\n}', fi) + 2);
}

test('httpGetJson 必须显式传 agent，并留好解释为什么的证据', () => {
  const body = extractFn('httpGetJson');
  assert.match(body, /agent:\s*new http\.Agent\(/, '探测要显式指定 agent');
  assert.match(body, /globalAgent|启动时|读走/, '注释要写清为什么不能只靠 NO_PROXY');
});

test('run-hidden 不给服务进程留代理变量，并显式设 NO_PROXY', () => {
  assert.match(RUNHIDDEN, /'HTTP_PROXY',\s*'HTTPS_PROXY'/, '要剥掉代理变量');
  assert.match(RUNHIDDEN, /NODE_USE_ENV_PROXY/, '连开关一起剥');
  assert.match(RUNHIDDEN, /childEnv\.NO_PROXY\s*=/, '还要显式给一个覆盖回环的 NO_PROXY');
  assert.match(RUNHIDDEN, /env:\s*childEnv/, '并且真的传给 spawn');
});

test('真跑一个子进程：环境被代理污染时，守护的探测仍然连得上本地服务', () => {
  const script = [
    'const http = require("node:http");',
    'const srv = http.createServer((q, r) => { r.writeHead(200); r.end("{\\"ok\\":true}"); });',
    'srv.listen(0, "127.0.0.1", async () => {',
    '  const port = srv.address().port;',
    '  ' + extractFn('httpGetJson').replace(/^function httpGetJson/, 'function httpGetJson'),
    '  const out = { env: { HTTP_PROXY: process.env.HTTP_PROXY, NO_PROXY: process.env.NO_PROXY } };',
    '  try { const j = await httpGetJson("http://127.0.0.1:" + port + "/health", 4000); out.ok = true; out.j = j; }',
    '  catch (e) { out.ok = false; out.err = e.code + " " + e.message; }',
    '  srv.close();',
    '  console.log(JSON.stringify(out));',
    '});',
  ].join('\n');
  const tmp = join(dirname(fileURLToPath(import.meta.url)), '.tmp-probe-child.cjs');
  writeFileSync(tmp, script, 'utf8');
  try {
    const stdout = execFileSync(NODE_EXE, [tmp], {
      encoding: 'utf8',
      timeout: 30000,
      env: { ...process.env, HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NODE_USE_ENV_PROXY: '1', NO_PROXY: '' },
    });
    const r = JSON.parse(stdout.trim().split('\n').pop());
    assert.equal(r.env.HTTP_PROXY, 'http://127.0.0.1:1', '子进程确实带着污染环境');
    assert.equal(r.ok, true, '污染环境下探测必须仍然成功，实际: ' + r.err);
    assert.deepEqual(r.j, { ok: true });
  } finally {
    try { rmSync(tmp); } catch { /* ignore */ }
  }
});
