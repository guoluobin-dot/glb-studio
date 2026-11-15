import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * 守护的探测必须分清"服务死了"和"本机建不出 socket"（2026-11-14 事故）。
 *
 * 当晚本地代理软件把自己设成系统代理形成自环，TCP 连接表被顶到 2.9 万条，
 * 任何新建 socket 一律 WSAENOBUFS。守护老写法是 catch { return false }，
 * 于是把活得好好的 Hermes/Ollama 判成死的：杀掉、重拉、新实例撞端口退出、再杀，
 * 每 60 秒一轮 —— 用户侧的表现就是"反复弹框、状态灯一直红、服务一直起不来"。
 * 分类错了会双向出事：把资源问题当服务死 = 乱杀；把服务死当资源问题 = 不自愈。
 */
const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(__dirname, '..', '..', '..', '..', 'hermes-guard.js'), 'utf8');

function loadClassifier() {
  const fi = SRC.indexOf('function classifyProbeError');
  assert.ok(fi >= 0, 'hermes-guard.js 里必须有 classifyProbeError');
  const fj = SRC.indexOf('\n}', fi);
  assert.ok(fj > fi, 'classifyProbeError 的方法体收尾没找到');
  return new Function('return ' + SRC.slice(fi, fj + 2))();
}

/** 取守护里某个顶层函数的原文（顶层函数收尾是第 0 列的 }）。sig 形如 'async function probe()' */
function fnText(sig) {
  const name = sig.replace(/\(\s*\)/, '');
  const fi = SRC.indexOf('\n' + name + '(');
  assert.ok(fi >= 0, 'hermes-guard.js 里必须有 ' + name);
  const fj = SRC.indexOf('\n}', fi);
  assert.ok(fj > fi, name + ' 的函数体收尾没找到');
  return SRC.slice(fi + 1, fj + 2);
}

test('今晚那种 ECONNREFUSED 文案 + ENOBUFS 错误码要判成本机资源问题', () => {
  const fn = loadClassifier();
  assert.equal(fn({ message: '由于系统缓冲区空间不足或队列已满，不能执行套接字上的操作。 (127.0.0.1:17841)' }), 'local-resource');
  assert.equal(fn(Object.assign(new Error('no buffer space available'), { code: 'ENOBUFS' })), 'local-resource');
});

/*
 * 这条是修自己修出来的坑（2026-11-15）。
 * 第一版把 errno -4078 当 WSAENOBUFS 的证据，但这台机器的 Node 上
 * "端口根本没人监听"也是 ECONNREFUSED/-4078 —— 照 errno 判，守护会把
 * 真死掉的服务当成本机资源问题，从此不再自愈，比乱杀乱拉更糟。
 * 所以判据只能是错误文案。
 */
test('端口没人监听（服务真死了）绝不能误判成本机资源问题', () => {
  const fn = loadClassifier();
  assert.equal(fn({ code: 'ECONNREFUSED', errno: -4078, message: 'connect ECONNREFUSED 127.0.0.1:17999' }), 'down',
    'ECONNREFUSED/-4078 是最常见的"服务没起"，必须让守护重拉');
  assert.equal(fn(new Error('connect EADDRNOTAVAIL 127.0.0.1:17841')), 'down');
  assert.equal(fn(new Error('HTTP 500')), 'down');
});

test('真的连不上（服务没起来）必须仍然判成 down，否则守护不再自愈', () => {
  const fn = loadClassifier();
  assert.equal(fn({ code: 'ECONNREFUSED', errno: -4074, message: 'connect ECONNREFUSED 127.0.0.1:17841' }), 'down');
  assert.equal(fn(new Error('timeout')), 'down');
  assert.equal(fn({ code: 'UND_ERR_CONNECT_TIMEOUT', message: 'Connect Timeout Error' }), 'down');
  assert.equal(fn(new Error('Unexpected token < in JSON')), 'down');
});

test('探测不再把失败原因吞掉', () => {
  assert.match(SRC, /return \{ up: false, why: classifyProbeError\(err\) \}/, 'probe 要把原因带出来');
  assert.match(SRC, /health\.why === 'local-resource'/, '主循环要按原因决定是否重拉');
  // 只约束两个探测函数：bundleModelsReady 之类的 catch { return false } 是读目录失败，正当。
  for (const name of ['async function probe()', 'async function probeOllama()']) {
    const body = fnText(name);
    assert.ok(body.includes('classifyProbeError(err)'), name + ' 必须记录失败原因');
    assert.ok(!/return false;/.test(body), name + ' 不许再把原因吞成一句 false');
  }
});
