import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * 挑选层噪音过滤 + 缓存单位契约的回归哨兵（2026-11-13 e2e 演练后加）。
 * 演练实测两个坑：46 秒素材被量级猜测放大成 46000 秒；<sil>/纯拉丁幻觉
 * 能被记忆挑句当填充收进块。这里把修复钉死，重构时不能悄悄退回去。
 */
const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(__dirname, '..', '..', 'orchestrator', 'index.js'), 'utf8');

test('isJunkSentence 判据与字幕层同源', () => {
  const fi = SRC.indexOf('function isJunkSentence');
  assert.ok(fi >= 0, 'isJunkSentence 必须存在于 orchestrator');
  const fj = SRC.indexOf('\n}', fi);
  const fn = new Function('return ' + SRC.slice(fi, fj + 2))();
  const junk = [
    'S ONG 李 AB WHAT WR ONG WITH ME YOU',
    '<sil> <sil> <sil> <sil>',
    'I。',
    'do re mi fa so',
    '12345',
  ];
  const real = [
    '同学们好，我们开始练声',
    'APA 唱法里的混声',
    '这个音要唱三遍',
    '大白嗓其实就是真声发音',
  ];
  for (const t of junk) assert.equal(fn(t), true, '应判噪音: ' + t);
  for (const t of real) assert.equal(fn(t), false, '误杀正常句: ' + t);
});

test('挑选主循环必须先过噪音句闸门', () => {
  const i = SRC.indexOf('function memorySentenceSegments');
  assert.ok(i >= 0);
  const body = SRC.slice(i, i + 6000);
  assert.match(body, /isJunkSentence\(text\)/, '句级挑选必须滤噪音句');
});

test('缓存兜底路径：读取器输出即毫秒，禁止二次量级猜测', () => {
  const i = SRC.indexOf("使用 live 转写缓存");
  assert.ok(i > 0, '缓存兜底日志应在');
  const around = SRC.slice(Math.max(0, i - 1600), i + 400);
  assert.match(around, /rawSegs = list;/, '兜底必须直接采用读取器结果');
  assert.doesNotMatch(around, /rawSegs\s*=\s*norm\.list/, '不得对读取器输出再套 normalizeToMs');
});

/* 下面两条是 2026-11-13 审计爆款挑选列表后补的：
 *   1) 清洗环节把逐句稿编号成 "[4019.9s] 文本" 喂模型，模型偶尔把标签一起抄回正文，
 *      标签于是被写进深度清洗缓存并出现在挑选列表里（实测 34 条中 3 条中招）；
 *   2) "你自己觉得好的同学你就给我打出一个字"这类口令句被挑进成片，
 *      而记忆库里的弃段记录恰恰就是这种互动话术。 */
function loadPicker() {
  const fi = SRC.indexOf('function memorySentenceSegments');
  assert.ok(fi >= 0, 'memorySentenceSegments 必须存在');
  const fj = SRC.indexOf('\n}', fi);
  const isJunkSentence = (t) => {
    const x = String(t || '').replace(/\s/g, '');
    const cjk = (x.match(/[\u4e00-\u9fff]/g) || []).length;
    const latin = (x.match(/[A-Za-z]/g) || []).length;
    return cjk === 0 || (cjk <= 1 && latin >= 6);
  };
  return new Function('isJunkSentence', 'return ' + SRC.slice(fi, fj + 2))(isJunkSentence);
}

test('喂料用的行首时间标签不得留在挑选文本里', () => {
  const fn = loadPicker();
  const rows = fn('测试.mp4', [
    { start: 4019900, end: 4027500, text: '[4019.9s] 就老师今天给大家讲一下气息怎么往下沉' },
  ], 'mid', [{ kw: '气息', w: 3, theme: '气息与腹式呼吸' }], [], {});
  const kept = rows.find((r) => r.text.includes('气息'));
  assert.ok(kept, '正常教学句不能因为带标签被丢掉');
  assert.ok(!/^\[\d/.test(kept.text), '挑选文本仍带着喂料标签: ' + kept.text);
  assert.ok(!kept.text.includes('[4019'), '挑选文本仍带着喂料标签: ' + kept.text);
});

test('口令式互动句必须被剪掉，教学句不受影响', () => {
  const fn = loadPicker();
  const rows = fn('测试.mp4', [
    { start: 4030000, end: 4036000, text: '你自己觉得好的同学你就给我打出一个字' },
    { start: 4040000, end: 4052000, text: '气息的重点是横膈膜控制，吸到最底再慢慢给出去，注意肋骨不要塌' },
  ], 'mid', [{ kw: '气息', w: 3, theme: '气息与腹式呼吸' }], [], {});
  assert.equal(rows.length, 1, '互动口令句应被剪掉，实际: ' + JSON.stringify(rows.map((r) => r.text)));
  assert.ok(rows[0].text.includes('横膈膜'), '留下的必须是教学句');
  assert.equal(rows.interactCount, 1, '互动计数要如实反映剪掉的条数');
});

/* 以下四条守住 4-gram 候选索引 + 阈值判定的去重语义（与旧版逐条 LCS 结果一致）。 */
test('4-gram 索引去重：重复句仍命中，且保留情绪更高的那句的时间位置', () => {
  const fn = loadPicker();
  const rows = fn('测试.mp4', [
    { start: 1000, end: 5000, text: '同学们，气息要吸到最底，然后慢慢给出去' },
    { start: 6000, end: 9000, text: '气息要吸到最底，然后慢慢给出去！' },
  ], 'mid', [], [], {});
  assert.equal(rows.length, 1);
  assert.equal(rows.dupCount, 1);
  assert.equal(rows[0].text, '气息要吸到最底，然后慢慢给出去！');
  assert.equal(rows[0].start, 6000, '替换后时间位置必须跟着新句走');
  assert.deepEqual(rows.droppedRanges, [[6000, 9000]]);
});

test('4-gram 索引去重：核心教学词不同（高音/低音）不能判成重复', () => {
  const fn = loadPicker();
  const rows = fn('测试.mp4', [
    { start: 1000, end: 5000, text: '每天练习气息的时候一定要把高音的位置稳住' },
    { start: 6000, end: 9000, text: '每天练习气息的时候一定要把低音的位置稳住' },
  ], 'mid', [], [], {});
  assert.equal(rows.length, 2);
  assert.equal(rows.dupCount, 0);
});

test('关闭重复话去除时退回整句复述严格去重（≥12 字）', () => {
  const fn = loadPicker();
  const rows = fn('测试.mp4', [
    { start: 1000, end: 5000, text: '每天练习气息的时候一定要把声音位置稳住' },
    { start: 6000, end: 9000, text: '每天练习气息的时候一定要把声音位置稳住！' },
  ], 'mid', [], [], { dedupRepeat: false });
  assert.equal(rows.length, 1);
  assert.equal(rows.dupCount, 1);
  assert.equal(rows.dedupRepeat, false);
});

test('去重池只保留最近 120 条：被淘汰的旧句不再拦截相同的新句', () => {
  const fn = loadPicker();
  const firstText = '讲解教学要点一方法步骤各不同';
  const segs = [{ start: 1000, end: 2500, text: firstText }];
  for (let i = 1; i <= 121; i++) {
    segs.push({ start: 3000 + i * 2000, end: 4500 + i * 2000, text: '讲解教学要点' + String.fromCharCode(0x4e00 + i) + '方法步骤各不同' });
  }
  segs.push({ start: 300000, end: 301500, text: firstText });
  const rows = fn('测试.mp4', segs, 'mid', [], [], {});
  assert.equal(rows.length, 123);
  assert.equal(rows.dupCount, 0);
});
