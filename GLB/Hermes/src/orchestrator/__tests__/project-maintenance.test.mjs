import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * 工程维护类接口的两条安全性质（2026-11-15）。
 *
 * 起因很实在：DELETE /projects/:id 写完不到十分钟，就被我自己的验证脚本
 * 用掉了 —— 本想验证"有学习记录就拒绝删除"的护栏，结果挑中的工程恰好
 * 一条学习记录都没有，护栏没拦住，#144 的工程记录被真删了。
 * 结论：删除不能靠间接条件兜底，必须让调用方显式表态。
 */
const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(__dirname, '..', 'index.js'), 'utf8');

/*
 * 取一段源码：从 startNeedle 到下一个 endNeedle。
 * endNeedle 一律用"下一个方法/路由的开头"这种结构锚点，
 * 不写多行注释内容 —— 文件是 CRLF，带换行的锚点匹配不上，
 * slice(i, -1) 会把整篇都当成本段，断言就变成随机通过。
 */
function routeBody(startNeedle, endNeedle) {
  const i = SRC.indexOf(startNeedle);
  assert.ok(i >= 0, '找不到 ' + startNeedle);
  const j = SRC.indexOf(endNeedle, i + startNeedle.length);
  assert.ok(j > i, startNeedle + ' 的结尾锚点「' + endNeedle + '」没找到');
  return SRC.slice(i, j);
}

test('删除工程必须显式 confirm=1，且这道闸在任何删除语句之前', () => {
  const body = routeBody("this.app.delete('/projects/:id'", 'GET /projects/:id/review-packet 已删除');
  assert.ok(body.length > 200 && body.length < 6000, '这段应该是删除路由本体，实际长度 ' + body.length);
  const gate = body.indexOf("String(req.query.confirm || '') !== '1'");
  assert.ok(gate > 0, 'confirm 闸门必须在');
  for (const stmt of ['DELETE FROM clip_outputs', 'DELETE FROM clip_projects', 'rmSync(']) {
    const at = body.indexOf(stmt);
    assert.ok(at > gate, stmt + ' 不能出现在 confirm 闸门之前');
  }
  // 预览响应必须如实说明"什么都没删"
  assert.match(body, /preview: true/);
  assert.match(body, /这次什么都没删/);
  // 学习记录仍要单独拦住（第二道，不是唯一一道）
  assert.match(body, /status\(409\)/);
  assert.match(body, /cascade/);
  // 删文件要限定在输出目录内
  assert.match(body, /拒绝删除输出目录之外的路径/);
});

test('重起标题只改 title，时间轴和 cuts 一律不碰', () => {
  const body = routeBody("this.app.post('/projects/:id/retitle'", "this.app.delete('/projects/:id'");
  assert.ok(body.length > 500 && body.length < 6000, '这段应该是 retitle 路由本体，实际长度 ' + body.length);
  assert.match(body, /\{ \.\.\.s, title: t \}/, '必须用展开保留原字段');
  assert.doesNotMatch(body, /startMs:\s/, '不许重写起点');
  assert.doesNotMatch(body, /endMs:\s/, '不许重写终点');
  assert.doesNotMatch(body, /cuts:\s/, '不许重写逐句删除');
  // 标题必须按保留区间取原文，否则会把用户删掉的话写进标题
  assert.match(body, /s\.cuts\) && s\.cuts\.length/, '有 cuts 时要只按保留区间回捞原文');
  // 起名失败不能把标题清空
  assert.match(body, /t \? \{ \.\.\.s, title: t \} : s/, '拿不到新标题就保留原样');
  // 如实说明生效时机
  assert.match(body, /appliesOn: 'next-read'/);
});

test('扫描器现在把时间也带出来（重起标题依赖它）', () => {
  const body = routeBody('_scanSentences(videoPath) {', '_scanHotwordSuggestions(videoPath)');
  const n = (body.match(/startSec:/g) || []).length;
  assert.ok(n >= 3, '三级来源都要带 startSec/endSec，实际 ' + n + ' 处');
});
