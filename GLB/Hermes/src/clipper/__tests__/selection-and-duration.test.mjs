/**
 * Clipper 选段 / 短名单 / 时长收口 回归测试（2026-12-31）
 *
 * 覆盖本地模型接入后最容易回归的四处纯逻辑：
 *   1) _prescreenForLlm：长直播 250+ 段必须压到候选短名单，且强制开头段必进；
 *   2) _mapSelectedIds：同时兼容真实 DB id、列表序号，以及两者混用的响应；
 *      且序号换算必须按“短名单”而非全量 segments，否则 Qwen 返回 1..24 会映射到别的段；
 *   3) _trimToTargetDuration：超长必须丢弃最弱段（保留开场与指定开头），
 *      不足必须从候选池补齐并带上 camelCase 字段供 clip() 使用；
 *   4) _trimToTargetDuration 统计时长要按 cuts 的真实保留下手，不能按原段时长虚算。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Clipper } from '../index.js';

function mkClipper(config = {}) {
  const c = Object.create(Clipper.prototype);
  c.config = {
    performance: { llmCandidateLimit: 24 },
    clipper: {},
    ...config
  };
  return c;
}

function seg(id, over = {}) {
  return {
    id,
    segment_index: id,
    theme_name: '歌曲演唱',
    start_ms: id * 1000,
    end_ms: id * 1000 + 30000,
    duration_ms: 30000,
    hook_quality: 0.5,
    viral_potential: 0.5,
    theme_confidence: 0.5,
    compositeScore: 0.5,
    transcript_summary: `segment ${id}`,
    ...over
  };
}

test('_prescreenForLlm 把 320 段压进 24 条候选，指定开头必进且限流到上限内', () => {
  const c = mkClipper();
  const all = Array.from({ length: 320 }, (_, i) => {
    const id = 1275 + i;
    return seg(id, {
      theme_name: i % 5 === 0 ? '歌曲演唱' : (i % 5 === 1 ? '气息训练' : (i % 5 === 2 ? '高音技巧' : (i % 5 === 3 ? '练声示范' : '互动问答'))),
      compositeScore: 1 - i / 1000,
      _teachingScore: (i % 7) / 7,
      maxThemeSim: 0.8
    });
  });
  const candidates = c._prescreenForLlm(all, { forcedSegmentId: 1275 + 319, limit: 24 });
  assert.equal(candidates.length, 24);
  assert.ok(candidates.some((s) => s.id === 1275 + 319), '指定开头段必须在短名单里');
  assert.ok(candidates.every((s) => Number.isFinite(s.id) && s.id >= 1275));
  // 返回顺序仍按综合分降序，便于模型优先看到强段
  for (let i = 1; i < candidates.length; i++) {
    assert.ok((candidates[i - 1].compositeScore || 0) >= (candidates[i].compositeScore || 0));
  }
  // 高教学密度段必须能被预筛选中（防止教学向候选被单一指标挤光）
  const topTeach = [...all].sort((a, b) => b._teachingScore - a._teachingScore).slice(0, 5);
  assert.ok(topTeach.some((s) => candidates.some((c) => c.id === s.id)), '教学密度最高的段应有入选者');
});

test('_mapSelectedIds：Qwen 返回列表序号时按短名单换算，而不是按全量 segments', () => {
  const c = mkClipper();
  const all = Array.from({ length: 10 }, (_, i) => seg(100 + i));
  // 短名单顺序 = [104, 101, 108]；LLM 返回 1,3 应映射到 104,108
  const shortlist = [all[4], all[1], all[8]];
  const mapped = c._mapSelectedIds([1, 3], all, shortlist);
  assert.deepEqual(mapped, [104, 108]);
  assert.notDeepEqual(mapped, [100, 102], '不能按全量 segments 的下标换算');
});

test('_mapSelectedIds：混合 DB id 与列表序号时逐条换算并去重保序', () => {
  const c = mkClipper();
  const all = Array.from({ length: 10 }, (_, i) => seg(100 + i));
  const shortlist = [all[4], all[1], all[8]];
  // 101 是真实 DB id（短名单第 2 项恰好也是 101），1 与 3 是列表序号
  const mapped = c._mapSelectedIds([2, 101, 3, 2, 999], all, shortlist);
  assert.deepEqual(mapped, [101, 108]);
});

test('_mapSelectedIds：全无效返回空数组，供调用方回落启发式', () => {
  const c = mkClipper();
  const all = [seg(100), seg(101)];
  assert.deepEqual(c._mapSelectedIds([0, 99, 'x'], all, all), []);
  assert.deepEqual(c._mapSelectedIds([], all, all), []);
  assert.deepEqual(c._mapSelectedIds(null, all, all), []);
});

test('_trimToTargetDuration：超长时丢弃最弱段，保留指定开头与开场 hook', () => {
  const c = mkClipper();
  const picked = [
    seg(1, { role: 'hook', compositeScore: 0.2 }),
    seg(2, { role: 'body', compositeScore: 0.9 }),
    seg(3, { role: 'body', compositeScore: 0.3 }),
    seg(4, { role: 'closer', compositeScore: 0.8 })
  ];
  // 总 120s，目标 60s（区间 42~78s）；3 号最弱（0.3）先被丢，剩 90s 仍超 → 2 号（0.9）与 closer 0.8 中…
  // _weakestIndex 按 (compositeScore - teaching影响) 打分，2 号和 4 号都是 0.9/0.8，这里直接断言丢掉了 3 号且落到区间内。
  c._trimToTargetDuration(picked, { target: 60 }, { forcedHookId: 2 });
  const ids = picked.map((s) => s.id);
  assert.ok(ids.includes(1), '开场 hook 永不丢');
  assert.ok(ids.includes(2), 'forcedHookId 永不丢');
  assert.ok(!ids.includes(3), '最弱段应被移除');
  const total = picked.reduce((a, s) => a + (s.end_ms - s.start_ms), 0) / 1000;
  assert.ok(total >= 42 && total <= 78, `最终时长 ${total}s 应落在 42~78s`);
});

test('_trimToTargetDuration：不足时从候选池补齐，并归一化 startMs/endMs 供 clip() 使用', () => {
  const c = mkClipper();
  const picked = [seg(1, { role: 'hook', start_ms: 1000, end_ms: 21000, duration_ms: 20000 })];
  const pool = [
    seg(2, { compositeScore: 0.7, start_ms: 50000, end_ms: 80000, duration_ms: 30000 }),
    seg(3, { compositeScore: 0.6, start_ms: 90000, end_ms: 120000, duration_ms: 30000 }),
    seg(4, { compositeScore: 0.5, start_ms: 130000, end_ms: 160000, duration_ms: 30000 })
  ];
  c._trimToTargetDuration(picked, { target: 40 }, { forcedHookId: 1, pool });
  assert.ok(picked.length >= 2, '20s < 下限 28s，必须补段');
  for (const s of picked.slice(1)) {
    assert.equal(typeof s.startMs, 'number');
    assert.equal(typeof s.endMs, 'number');
    assert.ok(s.endMs > s.startMs, '补入段必须有合法时间范围');
  }
  const total = picked.reduce((a, s) => a + ((s.endMs ?? s.end_ms) - (s.startMs ?? s.start_ms)), 0) / 1000;
  assert.ok(total >= 28, `补齐后 ${total}s 应不低于下限`);
});

test('_trimToTargetDuration：按 cuts 子区间真实时长统计，且 autoTrimToTarget=false 时不动', () => {
  const c = mkClipper();
  // 原段 60s，但 cuts 只剩 10s；目标 20s（区间 14~26s）→ 不算超，不应被删
  const picked = [seg(1, { role: 'hook', start_ms: 0, end_ms: 60000, cuts: [{ st: 0, en: 10000 }] })];
  c._trimToTargetDuration(picked, { target: 20 }, { forcedHookId: 1, pool: [] });
  assert.equal(picked.length, 1);

  const off = mkClipper({ clipper: { autoTrimToTarget: false } });
  const long = [seg(1, { role: 'hook' }), seg(2, { role: 'body' }), seg(3, { role: 'body' })];
  off._trimToTargetDuration(long, { target: 20 }, { forcedHookId: 1, pool: [] });
  assert.equal(long.length, 3, '关闭收口时不得增删');
});
