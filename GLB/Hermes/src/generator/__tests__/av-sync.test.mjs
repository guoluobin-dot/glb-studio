/**
 * 音画时间轴回归（2026-12-31）
 *
 * 旧版切段用 `-c:a copy`，每个切片开头藏着约 1 秒负 PTS 预卷；
 * 拼接后粗剪视频起点被推后 1.011s、音频比视频长近 1s，合成时按样本重排后
 * 每切一刀音频就多约 1 秒 —— 表现为“播着播着视频比音频快”。
 * 这里锁住出片前的粗剪体检：旧粗剪必须判异常，修复后的粗剪必须放行。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { roughcutTimingIssue } from '../index.js';

const meta = ({ vStart = 0, aStart = 0, vDur = 217.8, aDur = 217.78, fmtDur = 217.8 } = {}) => ({
  format: { duration: String(fmtDur) },
  streams: [
    { codec_type: 'video', start_time: String(vStart), duration: String(vDur) },
    { codec_type: 'audio', start_time: String(aStart), duration: String(aDur) },
  ],
});

test('旧切片预卷导致的粗剪偏移会被体检拦下', () => {
  const issue = roughcutTimingIssue(meta({ vStart: 1.011003, aStart: 0, vDur: 217.811979, aDur: 218.79, fmtDur: 218.822982 }));
  assert.ok(issue, '旧粗剪必须判为异常');
  assert.ok(issue.issues.some((s) => s.includes('起点')));
  assert.ok(issue.issues.some((s) => s.includes('时长')));
  assert.ok(issue.issues.some((s) => s.includes('容器')));
});

test('安全重编码拼接后的粗剪时间轴通过体检', () => {
  assert.equal(roughcutTimingIssue(meta({ vStart: 0, aStart: 0, vDur: 217.8, aDur: 217.779, fmtDur: 217.8 })), null);
});

test('正常 copy 拼接的 AAC priming 偏移（~21ms）不误报', () => {
  assert.equal(roughcutTimingIssue(meta({ vStart: 0.021029, aStart: 0, vDur: 217.8, aDur: 217.781333, fmtDur: 217.821029 })), null);
});

test('没有音轨或没有视频轨时不做音画判定', () => {
  assert.equal(roughcutTimingIssue({ format: { duration: '10' }, streams: [{ codec_type: 'video', duration: '10' }] }), null);
  assert.equal(roughcutTimingIssue({}), null);
});
