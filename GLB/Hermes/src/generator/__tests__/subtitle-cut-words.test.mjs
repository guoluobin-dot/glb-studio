import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * 逐句裁剪后，字幕必须跟着词走（2026-11-13）。
 *
 * 用户原话：「选中文本删除对应视频片段没有完全对齐，删除后播放还是从删除结尾的
 * 前一句开始播放。」根因在 generator 的 cuts 分支：整句按保留子区间两端做比例
 * 插值，被删掉的那半截照样烧进字幕，而且整句在保留片段一开头就放完了。
 * 这里钉死四件事，重构时不许悄悄退回去：
 *   1) 有词级时间戳 -> 只出落在保留子区间里的词，时间不越出成片该段；
 *   2) 没有词级时间戳（云端稿/老稿）-> 保持老的整句行为，不许变得更差；
 *   3) 无裁剪分支的词级分组不许退化，两条路径共用同一套成行规则；
 *   4) 噪音闸门在裁剪分支同样生效。
 */
const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(__dirname, '..', 'index.js'), 'utf8');

/** 从源码里抠出一个类方法的原文（不 import 整个模块：它会拉起 ffmpeg/Ollama 依赖） */
function method(name) {
  let i = SRC.indexOf('\n  async ' + name + '(');
  if (i < 0) i = SRC.indexOf('\n  ' + name + '(');
  assert.ok(i >= 0, 'generator 里必须还有方法 ' + name);
  const j = SRC.indexOf('\n  }', i);
  assert.ok(j > i, name + ' 的方法体收尾没找到');
  return SRC.slice(i + 1, j + 4);
}

/** 只把字幕这条纯函数链拼出来，writeFileSync 换成内存捕获 */
function makeGen(cap) {
  const names = [
    '_generateJoinedSubtitle',
    '_extractSegmentTranscript',
    '_splitCueByWords',
    '_groupWordRows',
    '_wordRowsInCut',
    '_splitLongCues',
    '_isJunkCue',
    '_msToSRT',
  ];
  const body = names.map(method).join(',\n');
  return new Function('writeFileSync', 'console', 'return {\n' + body + '\n}')
    ((path, srt) => { cap.path = path; cap.srt = srt; }, { warn() {}, log() {} });
}

/** 一句 30 秒、每秒 1 个词、每词 2 字：句01 [0,1000) … 句30 [29000,30000) */
function sent30() {
  const words = Array.from({ length: 30 }, (_, i) => ({
    text: '句' + String(i + 1).padStart(2, '0'),
    startSec: i,
    endSec: i + 1,
  }));
  return { start: 0, end: 30000, text: words.map((w) => w.text).join(''), words };
}

function parseSrt(srt) {
  const toMs = (s) => {
    const [h, m, rest] = s.split(':');
    const [sec, ms] = rest.split(',');
    return ((Number(h) * 60 + Number(m)) * 60 + Number(sec)) * 1000 + Number(ms);
  };
  return srt.trim().split(/\r?\n\r?\n/).map((blk) => {
    const ls = blk.split(/\r?\n/);
    const [a, b] = ls[1].split(' --> ');
    return { start: toMs(a), end: toMs(b), text: ls[2] };
  });
}

const textOf = (rows) => rows.map((r) => r.text).join('');

test('cuts 分支只出保留区间里的词（词级稿）', async () => {
  const cap = {};
  const gen = makeGen(cap);
  const seg = { startMs: 0, endMs: 30000, _offsetMs: 0, cuts: [{ st: 20000, en: 25000 }] };
  const res = await gen._generateJoinedSubtitle([seg], [sent30()], 'out.srt');
  assert.equal(res.path, 'out.srt');

  const rows = parseSrt(cap.srt);
  const all = textOf(rows);
  for (const gone of ['句01', '句12', '句19', '句20', '句26', '句30']) {
    assert.ok(!all.includes(gone), gone + ' 属于被删区间，不该出现在字幕里');
  }
  for (const kept of ['句21', '句22', '句23', '句24', '句25']) {
    assert.ok(all.includes(kept), kept + ' 在保留区间里，字幕必须有');
  }
  assert.ok(rows.length >= 2, '词级成行应产出多条短字幕，而不是一整句堆在开头');
  for (const r of rows) {
    assert.ok(r.start >= 0, '字幕起点为负：' + JSON.stringify(r));
    assert.ok(r.end <= 5000, '字幕越出保留片段的 5 秒：' + JSON.stringify(r));
  }
  for (let i = 1; i < rows.length; i++) {
    assert.ok(rows[i].start >= rows[i - 1].start, '成片时间轴不单调');
  }
});

test('多段 cuts：时间按各保留区间累加，中间被删的词不出现', async () => {
  const cap = {};
  const gen = makeGen(cap);
  const seg = {
    startMs: 0, endMs: 30000, _offsetMs: 0,
    cuts: [{ st: 0, en: 5000 }, { st: 20000, en: 25000 }],
  };
  await gen._generateJoinedSubtitle([seg], [sent30()], 'out.srt');

  const rows = parseSrt(cap.srt);
  const all = textOf(rows);
  for (const gone of ['句06', '句12', '句20', '句26']) {
    assert.ok(!all.includes(gone), gone + ' 在被删的中间段，不该进字幕');
  }
  for (const kept of ['句01', '句05', '句21', '句25']) {
    assert.ok(all.includes(kept), kept + ' 在保留区间里，字幕必须有');
  }
  // 两段各 5 秒：第二段必须接着第一段的末尾走，不能重叠也不能留 15 秒空洞
  assert.equal(rows[rows.length - 1].end, 10000, '成片总时长应为两段之和 10 秒');
  for (let i = 1; i < rows.length; i++) {
    assert.ok(rows[i].start >= rows[i - 1].end - 600, '相邻字幕大面积重叠：' + JSON.stringify(rows[i]));
  }
});

test('没有词级时间戳的稿子：退回整句插值，不比修复前更差', async () => {
  const cap = {};
  const gen = makeGen(cap);
  const cue = { start: 0, end: 30000, text: '整句没有词级时间戳的老稿内容' };
  const seg = { startMs: 0, endMs: 30000, _offsetMs: 0, cuts: [{ st: 20000, en: 25000 }] };
  await gen._generateJoinedSubtitle([seg], [cue], 'out.srt');

  const rows = parseSrt(cap.srt);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, cue.text);
  assert.equal(rows[0].start, 0);
  assert.ok(rows[0].end <= 5000, '整句兜底也得留在保留片段内');
});

test('裁剪分支同样要过幻觉噪音闸门', async () => {
  const cap = {};
  const gen = makeGen(cap);
  const junkWords = [
    { text: 'SONG', startSec: 20, endSec: 21 },
    { text: 'OF', startSec: 21, endSec: 22 },
    { text: 'THE', startSec: 22, endSec: 23 },
  ];
  const junk = { start: 20000, end: 23000, text: junkWords.map((w) => w.text).join(' '), words: junkWords };
  const seg = { startMs: 0, endMs: 30000, _offsetMs: 0, cuts: [{ st: 20000, en: 25000 }] };
  await gen._generateJoinedSubtitle([seg], [sent30(), junk], 'out.srt');

  const all = textOf(parseSrt(cap.srt));
  assert.ok(!/SONG/i.test(all), '拉丁幻觉被烧进了裁剪后的字幕');
  assert.ok(all.includes('句21'), '正常中文句不能因为闸门被误杀');
});

test('无 cuts 分支：整句仍按词级分组（≤14 字 / ≤4 秒）', async () => {
  const cap = {};
  const gen = makeGen(cap);
  const seg = { startMs: 0, endMs: 30000, _offsetMs: 0 };
  await gen._generateJoinedSubtitle([seg], [sent30()], 'out.srt');

  const rows = parseSrt(cap.srt);
  assert.ok(rows.length >= 7, '30 秒词级稿应拆成多条短句，实际 ' + rows.length + ' 条');
  assert.equal(rows[0].start, 0);
  for (const r of rows) {
    assert.ok(r.text.length <= 14, '字幕行过长：' + r.text);
    assert.ok(r.end - r.start <= 4600, '字幕行过长：' + JSON.stringify(r));
  }
  assert.ok(textOf(rows).includes('句01'), '无裁剪时开头的词必须还在');
  assert.ok(textOf(rows).includes('句30'), '无裁剪时结尾的词必须还在');
});

test('成行规则只能有一套，裁剪分支必须走词级', () => {
  assert.ok(SRC.includes('_groupWordRows(words) {'), '词级成行规则必须集中在 _groupWordRows');
  const joined = method('_generateJoinedSubtitle');
  assert.ok(joined.includes('this._wordRowsInCut('), 'cuts 分支必须走词级对齐，不许退回整句插值');
  for (const name of ['_splitCueByWords', '_wordRowsInCut']) {
    const m = method(name);
    assert.ok(m.includes('this._groupWordRows('), name + ' 必须复用同一套成行规则');
    assert.ok(!/>\s*14\b/.test(m), name + ' 不得自带第二套分组阈值');
    assert.ok(!/>\s*4000\b/.test(m), name + ' 不得自带第二套时长阈值');
  }
});
