import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * 用户勾选的分段必须解析成"这场素材的那一段"（2026-11-15 实机出片撞出来的）。
 *
 * 现场：POST /pipeline/clip 传 segmentIds:[105]（意思是 segment_index=105，
 * 覆盖 4870~4900s）+ cutsByIndex 要留 4878~4890 这 12 秒。结果工程里记的是
 * 6120~6210s 共 90 秒、主题"待分类"、cuts 整个不见 —— 因为 superseded 段回捞
 * 走的是全局按 id 查询，另一场直播（live_video_id=66）恰好有一条 id=105 的行被顶上。
 * 表现就是"删掉的句子还在成片里、时长也不对"，而且全程零报错。
 */
const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(__dirname, '..', 'index.js'), 'utf8');

function loadResolver() {
  const fi = SRC.indexOf('_segmentsByIndex(liveVideoId');
  assert.ok(fi >= 0, 'orchestrator 里必须还有 _segmentsByIndex');
  const start = SRC.lastIndexOf('\n', fi) + 1;
  const end = SRC.indexOf('\n  }', fi);
  assert.ok(end > start, '_segmentsByIndex 的方法体收尾没找到');
  // 类方法的收尾是缩进两格的 }，切片要把它带上，否则拼出来的对象字面量少一个括号
  return new Function('console', 'return { ' + SRC.slice(start, end + 4) + ' };')({ warn() {}, log() {} });
}

const DRAFT_105 = { id: 3897, live_video_id: 174, segment_index: 105, start_ms: 4870000, end_ms: 4900000 };
const FOREIGN_105 = { id: 105, live_video_id: 66, segment_index: 68, start_ms: 6120000, end_ms: 6210000 };
const SUPERSEDED_SAME_VIDEO = { id: 2730, live_video_id: 174, segment_index: 85, start_ms: 4870000, end_ms: 4930000 };

function makeStore(extraRefetch = []) {
  return {
    obj: null,
    getLiveSegmentsByVideo() { return [DRAFT_105, SUPERSEDED_SAME_VIDEO]; },
    getLiveSegmentsByIds() { return extraRefetch; },
  };
}

test('segment_index 不能被另一场直播的同名 id 顶掉', () => {
  const api = loadResolver();
  const warns = [];
  api.store = makeStore([FOREIGN_105]);
  const out = api._segmentsByIndex(174, [105], [{ index: 105, cuts: [{ st: 4878000, en: 4890000 }] }], warns);
  assert.equal(out.length, 1);
  assert.equal(out[0].startMs, 4870000, '解析到了另一场直播的时间轴：' + out[0].startMs);
  assert.equal(out[0].endMs, 4900000);
  assert.deepEqual(out[0].cuts, [{ st: 4878000, en: 4890000 }], '跨视频的段顶上后 cuts 会静默失效，这条必须保住');
  assert.ok(warns.some((w) => w.includes('另一场素材')), '跨视频顶替必须报出来：' + JSON.stringify(warns));
});

test('同一场直播里被标 superseded 的段仍然要能回捞（原设计意图不能丢）', () => {
  const api = loadResolver();
  const warns = [];
  api.store = makeStore([SUPERSEDED_SAME_VIDEO]);
  const out = api._segmentsByIndex(174, [2730], [], warns);
  assert.equal(out.length, 1);
  assert.equal(out[0].startMs, 4870000);
  assert.equal(warns.length, 0, '同场回捞是正当路径，不该报警：' + JSON.stringify(warns));
});

test('cutsByIndex 没匹配上任何段时必须警告，不许静默丢掉用户的删除', () => {
  const api = loadResolver();
  const warns = [];
  api.store = makeStore([]);
  const out = api._segmentsByIndex(174, [105], [{ index: 999, cuts: [{ st: 4878000, en: 4890000 }] }], warns);
  assert.equal(out.length, 1);
  assert.equal(out[0].cuts, undefined, '没匹配上的键不该把 cuts 挂上去');
  assert.ok(warns.some((w) => w.includes('999') && w.includes('不会生效')), JSON.stringify(warns));
});

test('删除区间整段落在段边界外时也要警告', () => {
  const api = loadResolver();
  const warns = [];
  api.store = makeStore([]);
  const out = api._segmentsByIndex(174, [105], [{ index: 105, cuts: [{ st: 1, en: 2 }] }], warns);
  assert.equal(out[0].cuts, undefined);
  assert.ok(warns.some((w) => w.includes('等于没删')), JSON.stringify(warns));
});

test('解析不到的分段必须说明，而不是悄悄少一段', () => {
  const api = loadResolver();
  const warns = [];
  api.store = makeStore([]);
  const out = api._segmentsByIndex(174, [105, 424242], [], warns);
  assert.equal(out.length, 1);
  assert.ok(warns.some((w) => w.includes('424242') && w.includes('找不到')), JSON.stringify(warns));
});
