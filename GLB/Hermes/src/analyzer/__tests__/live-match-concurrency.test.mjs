/**
 * 主题匹配阶段的批量并发 & 强制关思考 单元测试（2026-12-30）
 *
 * 背景：3 小时直播分段后 100+ 段要逐批做"匹配历史爆款主题"，每批 20 段要写 2~3k tokens。
 * 串行时这一阶段就要 ~10 分钟；现在改为与分块分析共用 chunkConcurrency 并行跑批。
 * 同时流水线的结构化调用必须带 think:false —— 思考模式下实测匹配批 111s→463s 且覆盖率 0/20。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LiveAnalyzer } from '../live-analyzer.js';

function makeAnalyzer({ concurrency = 3, delayMs = 60 } = {}) {
  const a = Object.create(LiveAnalyzer.prototype);
  a.matchBatchSize = 20;
  a.chunkConcurrency = concurrency;
  a.llmTimeoutMs = 5000;
  a._run = null;
  let active = 0;
  a.observed = { maxActive: 0, calls: 0, thinks: [] };
  a.ollama = {
    async generate(_sys, user, opts) {
      a.observed.calls++;
      a.observed.thinks.push(opts?.think);
      active++;
      if (active > a.observed.maxActive) a.observed.maxActive = active;
      await new Promise((r) => setTimeout(r, delayMs));
      active--;
      const n = (user.match(/^\d+\. 主题=/gm) || []).length;
      return {
        results: Array.from({ length: n }, (_, i) => ({
          idx: i,
          matched_themes: [{ theme_id: 1, theme_name: '气息', similarity_score: 0.8, reason: 'test' }],
          best_match_theme_id: 1,
          overall_viral_potential: 0.8,
          recommended_action: 'consider_clipping'
        }))
      };
    }
  };
  return a;
}

test('主题匹配批应并行执行（3 批 20 段 → 并发达到上限、全部由 LLM 覆盖）', async () => {
  const a = makeAnalyzer({ concurrency: 3 });
  const themes = [{ id: 1, theme_name: '气息', keywords: '["气息"]', confidence: 0.9 }];
  const segs = Array.from({ length: 60 }, (_, i) => ({
    theme_name: `主题${i}`,
    hook_quality: 0.7,
    transcript_summary: `摘要${i}`
  }));
  await a._matchAllWithHitThemes(segs, themes, null);
  assert.equal(a.observed.calls, 3, '60 段 / 每批 20 = 3 批');
  assert.ok(a.observed.maxActive >= 2, `应并发执行，实际最大并发 ${a.observed.maxActive}`);
  assert.equal(segs.filter((s) => s._matchSource === 'llm').length, 60);
  assert.deepEqual(a.observed.thinks, [false, false, false], '结构化匹配必须传 think:false');
});

test('匹配并发不超过配置上限', async () => {
  const a = makeAnalyzer({ concurrency: 2 });
  const themes = [{ id: 1, theme_name: '气息', keywords: '["气息"]', confidence: 0.9 }];
  const segs = Array.from({ length: 60 }, (_, i) => ({
    theme_name: `主题${i}`, hook_quality: 0.7, transcript_summary: `摘要${i}`
  }));
  await a._matchAllWithHitThemes(segs, themes, null);
  assert.ok(a.observed.maxActive <= 2, `并发不应超过 2，实际 ${a.observed.maxActive}`);
});
