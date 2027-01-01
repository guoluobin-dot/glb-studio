/**
 * 自动变焦关键帧查询回归（2026-12-31）
 *
 * 原 bug 三连：
 *   1) generateAll 里在 project 变量尚未赋值前就访问 project.live_video_id
 *      → ReferenceError 被内层 catch 吞掉 → keyframes 永远为空；
 *   2) SQL 查了 live_segments 不存在的 emotion 列 → prepare 抛错同样被吞；
 *   3) 只取 status='draft'，且没有提示日志，出问题完全不可见。
 * 这里直接调用 generateAll 并截获传给 _generateAllInner 的 opts，锁住修复。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ContentGenerator } from '../index.js';

function mkGenerator({ rows = [], prepareThrows = null } = {}) {
  const calls = [];
  const g = Object.create(ContentGenerator.prototype);
  g._running = new Set();
  g.store = {
    getClipProject(id) {
      return id === 7 ? { id: 7, live_video_id: 66 } : null;
    },
    db: {
      prepare(sql) {
        calls.push(sql);
        if (prepareThrows) throw prepareThrows;
        return { all: (liveVideoId) => rows.filter(() => liveVideoId === 66) };
      }
    }
  };
  g.captured = null;
  g._generateAllInner = async (_id, opts) => {
    g.captured = opts;
    return { ok: true };
  };
  g.calls = calls;
  return g;
}

test('generateAll 用真实列查出 keyframes 并传给合成阶段', async () => {
  const g = mkGenerator({
    rows: [
      { start_ms: 0, end_ms: 40000, hook_quality: 0.9, viral_potential: 0.8, theme_confidence: 0.7 },
      { start_ms: 40000, end_ms: 80000, hook_quality: 0.2, viral_potential: 0.1, theme_confidence: 0.5 }
    ]
  });
  await g.generateAll(7, { autoZoom: true });
  const sql = g.calls[0] || '';
  assert.ok(!/\bemotion\b/.test(sql), '不得再查询不存在的 emotion 列');
  assert.ok(/hook_quality/.test(sql) && /viral_potential/.test(sql), '应使用 live_segments 的真实评分列');
  assert.equal(g.captured.keyframes.length, 2);
  const [k0, k1] = g.captured.keyframes;
  assert.equal(k0.sec, 20, '中点秒数 = (start+end)/2000');
  assert.ok(k0.score > k1.score, '高钩子/高传播段分数应更高');
  assert.ok(k0.score <= 1 && k1.score >= 0, '分值必须归一化在 0~1');
});

test('generateAll 查询失败时仍继续出片（keyframes 为空，不阻断）', async () => {
  const g = mkGenerator({ prepareThrows: new Error('no such column: emotion') });
  const res = await g.generateAll(7, { autoZoom: true });
  assert.equal(res.ok, true);
  assert.deepEqual(g.captured.keyframes, []);
  assert.equal(g._running.has(7), false, 'finally 必须释放并发锁');
});

test('generateAll 对不存在的项目直接抛错且不占并发锁', async () => {
  const g = mkGenerator({ rows: [] });
  await assert.rejects(() => g.generateAll(999, {}), /Clip project not found/);
  assert.equal(g._running.has(999), false);
});
