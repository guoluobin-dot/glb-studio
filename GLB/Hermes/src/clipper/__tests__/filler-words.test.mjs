/**
 * 口水词（嗯/啊/哦/呃…）粗剪剔除的回归测试（2027-01-02）
 *
 * 需求：粗剪时自动剔除语气词/口水词，但语句要顺、要保留适当"呼吸感"，并且规则能沉淀下来
 * 给项目和本地模型读懂（data/clip-rules.json 的 filler 段 + docs/粗剪经验-口水词与呼吸感.md）。
 *
 * 锁死的口径：
 *   1) 独立成词、短短一截的语气字才剪；下刀不吃到相邻的字；
 *   2) 拖长（示范音/唱音/笑声）、带问号感叹号、keepAlways 词、同字连串被保护的，不剪；
 *   3) 柔和语气词按 keepOneEveryMs 留呼吸；纯迟疑词不占呼吸名额；
 *   4) 一段最多剪 maxRemoveRatio；剪完不够 minKeepAfterMs 就整段不剪（不丢段）；
 *   5) 没有词级时间戳、enabled=false 时什么都不做。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Clipper, getClipRules } from '../index.js';

function mkClipper() {
  const c = Object.create(Clipper.prototype);
  c.config = { clipper: {} };
  return c;
}

const PUNCT = '，。！？、；：…,.!?;:';

/**
 * 逐字词槽：一个字一个槽、首尾相接；标点并到前一个槽尾且不占时间（和桌面端逐句稿一致）。
 * @param {string} text
 * @param {number} startMs
 * @param {number|number[]|Record<string,number>} dur 每个字(不含标点)的时长：数字=统一；数组=按字序；对象=按字
 */
function mkWords(text, startMs, dur = 180) {
  const words = [];
  let t = startMs;
  let k = 0;
  for (const ch of text) {
    if (PUNCT.includes(ch) && words.length) {
      words[words.length - 1].text += ch;
      continue;
    }
    const d = Array.isArray(dur) ? (dur[k] ?? 180) : (typeof dur === 'object' && dur !== null ? (dur[ch] ?? 180) : dur);
    words.push({
      text: ch,
      startSec: Math.round(t) / 1000,
      endSec: Math.round(t + d) / 1000,
    });
    t += d;
    k++;
  }
  return { words, endMs: t, text };
}
const mkTx = (...parts) => ({
  segments: parts.map((p) => ({
    startSec: p.words[0].startSec,
    endSec: p.endMs / 1000,
    text: p.text,
    words: p.words,
  })),
});
const coreOf = (w) => w.text.replace(/[，。！？、；：…,.!?;:]/g, '');
const ms = (w) => [Math.round(w.startSec * 1000), Math.round(w.endSec * 1000)];

test('句尾语气词"啊"被抠掉：其余字一个不少、时间接得上、保留区间不重叠', () => {
  const c = mkClipper();
  const p = mkWords('来听一下啊，来感受一下啊，同学们。', 10000);
  // 合成稿只有 2.5 秒：单独关掉「呼吸/比例上限/最短保留」这几道安全阀，只验下刀本身
  const plan = c._planFillerCuts(mkTx(p), [{ st: 10000, en: p.endMs }], { filler: { keepOneEveryMs: 0, maxRemoveRatio: 1, minKeepAfterMs: 0 } });
  assert.ok(plan, '应该剔除了两处"啊"');
  assert.equal(plan.removed.length, 2);
  assert.ok(plan.removed.every((x) => x.core === '啊'));
  assert.equal(plan.lenBefore - plan.lenAfter, 360, '两个"啊"各 180ms，首尾相接时下刀精确、不多吃');
  for (const w of p.words) {
    const [s, e] = ms(w);
    const mid = (s + e) / 2;
    if (coreOf(w) === '啊') {
      assert.ok(!plan.cuts.some((x) => mid > x.st && mid < x.en), '"啊"没被剪掉');
    } else {
      assert.ok(plan.cuts.some((x) => x.st <= s && x.en >= e), `「${w.text}」被切到了`);
    }
  }
  for (let i = 1; i < plan.cuts.length; i++) {
    assert.ok(plan.cuts[i].st >= plan.cuts[i - 1].en, '保留区间不许重叠');
  }
});

test('呼吸感：柔和语气词按 keepOneEveryMs 留一处，不一口气全剪光', () => {
  const c = mkClipper();
  // 0.5s 处"啊，"；6s 处"唉，"；26s 处"诶，"
  const a = mkWords('来听一下啊，', 500);
  const b = mkWords('唉，这两个声音对比一下。', 6000);
  const d = mkWords('诶，你吃饭了没有。', 26000);
  const plan = c._planFillerCuts(mkTx(a, b, d), [{ st: 400, en: d.endMs }]);
  assert.ok(plan);
  assert.deepEqual(plan.removed.map((x) => x.core), ['唉'], '离上一个留下的语气词不到 20 秒的"唉"要剪掉');
  assert.deepEqual(plan.keptSoft.map((x) => x.text), ['啊，', '诶，'], '头一处和超过 20 秒后的"诶"留作呼吸');
  const reasons = Object.fromEntries(plan.decisions.map((x) => [x.text, x.reason]));
  assert.equal(reasons['啊，'], '呼吸');
  assert.equal(reasons['诶，'], '呼吸');

  // 配额为 0：一处也不留
  const off = c._planFillerCuts(mkTx(a, b, d), [{ st: 400, en: d.endMs }], { filler: { keepOneEveryMs: 0 } });
  assert.deepEqual(off.removed.map((x) => x.core), ['啊', '唉', '诶']);
});

test('纯迟疑词（嗯/呃）不占呼吸名额：见到就剪，后面的柔和语气词照常留呼吸', () => {
  const c = mkClipper();
  const a = mkWords('嗯，我们开始吧。', 1000);
  const b = mkWords('啊，同学们好。', 3000);
  const plan = c._planFillerCuts(mkTx(a, b), [{ st: 1000, en: b.endMs }], { filler: { minKeepAfterMs: 0 } });
  assert.ok(plan);
  assert.deepEqual(plan.removed.map((x) => x.text), ['嗯，']);
  assert.deepEqual(plan.keptSoft.map((x) => x.text), ['啊，']);
});

test('拖长音不剪：示范长音、比周边语速慢 3 倍以上的都留着', () => {
  const c = mkClipper();
  // ① 示范长音：周边字各 180ms，接着 1200ms 的"啊，" —— 听感上那就是示范音本身
  const w1 = mkWords('来听一下啊，来感受一下', 1000, { 啊: 1200 });
  const p1 = c._planFillerCuts(mkTx(w1), [{ st: 1000, en: w1.endMs }], { filler: { keepOneEveryMs: 0, minKeepAfterMs: 0 } });
  assert.equal(p1, null, '只有一处拖长的"啊"时什么都不剪');

  // ② 相对语速：周边字都是 100ms，"啊，" 400ms（>3 倍）→ 当拖长保留；后面 5 秒的"唉，"照剪
  const w2 = mkWords('来听一下啊，来感受一下', 1000, [100, 100, 100, 100, 400, 100, 100, 100, 100, 100]);
  const w3 = mkWords('唉，就这样。', 5000);
  const plan = c._planFillerCuts(mkTx(w2, w3), [{ st: 1000, en: w3.endMs }], { filler: { keepOneEveryMs: 0, minKeepAfterMs: 0 } });
  assert.ok(plan);
  assert.deepEqual(plan.removed.map((x) => x.text), ['唉，']);
  const z = plan.decisions.find((x) => x.text === '啊，');
  assert.equal(z.decision, 'keep');
  assert.equal(z.reason, '拖长');
});

test('疑问/感叹语气词是句子的一部分，不剪', () => {
  const c = mkClipper();
  const a = mkWords('你吃饭了没有啊，', 1000);
  const b = mkWords('咱们今天吃什么呀？', 2000);
  const e = mkWords('唉，好的。', 4000);
  // 单字成句的"啊！"加个前缀字让标点有处可挂
  const f = mkWords('哇啊！', 3000);
  const plan = c._planFillerCuts(mkTx(a, b, f, e), [{ st: 1000, en: e.endMs }], { filler: { keepOneEveryMs: 0, minKeepAfterMs: 0 } });
  assert.ok(plan);
  assert.deepEqual(plan.removed.map((x) => x.text), ['啊，', '唉，'], '只剪非疑问/非感叹的"啊，"与"唉，"');
  const z = plan.decisions.find((x) => x.text === '呀？');
  assert.equal(z.decision, 'keep');
  assert.equal(z.reason, '疑问感叹');
  // "哇"不在可剪词表里；"啊！"带感叹号也必须保留
  const bang = plan.decisions.find((x) => x.text === '啊！');
  assert.equal(bang.decision, 'keep');
});

test('keepAlways 的句尾语气词和笑声字永远不自动剪', () => {
  const c = mkClipper();
  const a = mkWords('好不好吧，走啦，来嘛，好吗，哈哈哈哈。', 1000);
  const p = c._planFillerCuts(mkTx(a), [{ st: 1000, en: a.endMs }]);
  assert.equal(p, null, '吧/啦/嘛/吗/哈 一个都不能剪');

  const b = mkWords('唉，好不好吧。', 1000);
  const plan = c._planFillerCuts(mkTx(b), [{ st: 1000, en: b.endMs }], { filler: { keepOneEveryMs: 0, maxRemoveRatio: 1, minKeepAfterMs: 0 } });
  assert.ok(plan);
  assert.deepEqual(plan.removed.map((x) => x.text), ['唉，']);
});

test('同字连串：短促连说只留第一个；串里有拖长的（笑/唱/长应答）整串保留', () => {
  const c = mkClipper();
  // "嗯嗯，对。"→ 留第一个"嗯"，剪第二个（应答语气还在）
  const a = mkWords('嗯嗯，对。', 1000);
  const p1 = c._planFillerCuts(mkTx(a), [{ st: 1000, en: a.endMs }], { filler: { keepOneEveryMs: 0, maxRemoveRatio: 1, minKeepAfterMs: 0 } });
  assert.ok(p1);
  assert.equal(p1.removed.length, 1);
  const d1 = p1.decisions;
  assert.equal(d1[0].reason, '连串-留首个');
  assert.equal(d1[1].decision, 'remove');

  // "啊(1500ms) 啊(250) 啊(250)" → 第一声是长音/唱，整串都留；后面的"唉，"照剪
  const b = mkWords('啊啊啊', 1000, [1500, 250, 250]);
  const e = mkWords('唉，好。', 5000);
  const plan = c._planFillerCuts(mkTx(b, e), [{ st: 1000, en: e.endMs }], { filler: { keepOneEveryMs: 0, minKeepAfterMs: 0 } });
  assert.ok(plan);
  assert.deepEqual(plan.removed.map((x) => x.text), ['唉，'], '带长音的"啊啊啊"整串保留');
  for (const x of plan.decisions.filter((x) => x.text.startsWith('啊') && x.t < 5000)) {
    assert.equal(x.decision, 'keep');
  }
});

test('下刀只向空隙里多伸 padMs，绝不啃到相邻的字', () => {
  const c = mkClipper();
  // 有空隙："下"(1000-1200) 「啊，」(1320-1520) "来"(1700-1900)：前后各 120/180ms 空隙
  const words = [
    { text: '下', startSec: 1.0, endSec: 1.2 },
    { text: '啊，', startSec: 1.32, endSec: 1.52 },
    { text: '来', startSec: 1.7, endSec: 1.9 },
  ];
  const loose = { filler: { keepOneEveryMs: 0, maxRemoveRatio: 1, minKeepAfterMs: 0 } };
  const p1 = c._planFillerCuts({ segments: [{ words }] }, [{ st: 1000, en: 1900 }], loose);
  assert.ok(p1);
  assert.deepEqual(p1.cuts, [{ st: 1000, en: 1280 }, { st: 1560, en: 1900 }], '刀口吃到空隙里 40ms 为止');

  // 首尾相接：只切 [起点, 终点]，前后两个字完整保留
  const words2 = words.map((w, i) => ({ ...w, startSec: 1.0 + i * 0.2, endSec: 1.2 + i * 0.2 }));
  const p2 = c._planFillerCuts({ segments: [{ words: words2 }] }, [{ st: 1000, en: 1600 }], loose);
  assert.ok(p2);
  assert.deepEqual(p2.cuts, [{ st: 1000, en: 1200 }, { st: 1400, en: 1600 }]);
});

test('一段最多剪掉 maxRemoveRatio 的时长；剪完不够 minKeepAfterMs 就整段不剪', () => {
  const c = mkClipper();
  // 20 秒里塞 10 个 300ms 的"嗯，"：最多剪 12%（2.4 秒 → 8 个），多出来的留
  const parts = [];
  for (let i = 0; i < 10; i++) parts.push(mkWords('嗯，', 1000 + i * 2000, 300));
  const tx = mkTx(...parts);
  const plan = c._planFillerCuts(tx, [{ st: 1000, en: 20800 }], { filler: { keepOneEveryMs: 0 } });
  assert.ok(plan);
  assert.ok(plan.removed.length < 10, '比例上限要拦住一部分');
  assert.ok(plan.removedMs <= 19800 * 0.12 + 1, '剪掉的总时长不超过 12%：' + plan.removedMs);
  assert.ok(plan.decisions.some((x) => x.reason === '比例上限'));

  // 只有 3 秒的段，剪掉一个"啊，"后剩不到 6 秒 → 整段不动（返回 null，不丢段）
  const a = mkWords('来听一下啊。', 1000, { 啊: 200 });
  const p2 = c._planFillerCuts(mkTx(a), [{ st: 1000, en: a.endMs }], { filler: { keepOneEveryMs: 0 } });
  assert.equal(p2, null);
});

test('没有词级时间戳 / enabled=false：什么都不做', () => {
  const c = mkClipper();
  const words = [{ text: '啊，', startSec: 1, endSec: 1.2 }, { text: '来', startSec: 1.2, endSec: 1.4 }];
  // 纯文本稿（没有 words）不猜时间
  assert.equal(c._planFillerCuts({ segments: [{ startSec: 0, endSec: 5, text: '来听一下啊' }] }, [{ st: 0, en: 5000 }]), null);
  assert.equal(c._planFillerCuts(null, [{ st: 0, en: 5000 }]), null);
  assert.equal(c._planFillerCuts({ segments: [{ words }] }, [{ st: 0, en: 5000 }], { filler: { enabled: false } }), null);
  // <sil> 占位和拉丁幻觉字不会被当成语气词
  const junk = { segments: [{ words: [{ text: '<sil>', startSec: 1, endSec: 2 }, { text: 'HA', startSec: 2, endSec: 2.2 }, { text: '嗯，', startSec: 3, endSec: 3.1 }] }] };
  const pj = c._planFillerCuts(junk, [{ st: 0, en: 5000 }], { filler: { keepOneEveryMs: 0, minKeepAfterMs: 0 } });
  assert.equal(pj.removed.length, 1);
  assert.equal(pj.removed[0].text, '嗯，');
});

test('_applyFillerCuts：在已有 cuts（运营话术/手动裁剪）的基础上挖，不动区间外的语气词', () => {
  const c = mkClipper();
  // 0-12s 的段，手动保留 1-11s；"啊，"在 0.3s（区间外，不许动），纯迟疑词"嗯，"在 2.7s（区间内，该剪）
  const w1 = mkWords('啊，', 300, 180);
  const w2 = mkWords('来听一下嗯，', 2000, { 嗯: 200 });
  const w3 = mkWords('来感受一下。', 4000);
  const tx = mkTx(w1, w2, w3);
  const seg = { segmentId: 1, startMs: 0, endMs: 12000, cuts: [{ st: 1000, en: 11000 }] };
  const out = c._applyFillerCuts([seg], tx);
  assert.ok(out);
  assert.equal(out.count, 1, '只剪手动区间里的那一处');
  assert.equal(seg.cuts.length, 2, '1-11s 被挖成两段');
  assert.equal(seg.cuts[0].st, 1000);
  assert.equal(seg.cuts[seg.cuts.length - 1].en, 11000);
  const removed = out.removedMs;
  assert.equal(removed, 200);
  // 没有逐句稿时原样不动
  const seg2 = { segmentId: 2, startMs: 0, endMs: 12000 };
  assert.equal(c._applyFillerCuts([seg2], null), null);
  assert.equal(seg2.cuts, undefined);
  // 整段无 cuts 的段被剪后：cuts 一定是若干子区间，且总长变短
  const seg3 = { segmentId: 3, startMs: 1000, endMs: 11000 };
  const out3 = c._applyFillerCuts([seg3], tx);
  assert.ok(out3 && out3.count >= 1);
  assert.ok(seg3.cuts.every((x) => x.en > x.st && x.st >= 1000 && x.en <= 11000));
});

test('规则文件与提示词口径：filler 配置能被读取，给本地模型的口径与规则同源', () => {
  const rules = getClipRules();
  const f = rules.filler;
  assert.ok(f && typeof f === 'object', 'getClipRules().filler 必须存在');
  for (const k of ['enabled', 'hesitation', 'interjection', 'keepAlways', 'maxFillerMs', 'maxRate', 'minFillerMs', 'padMs', 'keepOneEveryMs', 'maxRemoveRatio', 'minKeepAfterMs']) {
    assert.ok(k in f, 'filler 缺少字段：' + k);
  }
  assert.ok(f.hesitation.includes('嗯') && f.hesitation.includes('呃'));
  assert.ok(f.interjection.includes('啊') && f.interjection.includes('哦'));
  assert.ok(f.keepAlways.includes('吧') && f.keepAlways.includes('吗') && f.keepAlways.includes('哈'));
  // 词表不能被配置吃掉内置默认（并集）
  const raw = getClipRules().dropPhrases;
  assert.ok(Array.isArray(raw) && raw.length > 0, 'dropPhrases 仍在');

  const c = mkClipper();
  const block = c._fillerPrincipleBlock();
  assert.ok(block.includes('嗯') && block.includes('啊') && block.includes('呼吸'), '口径要讲清哪些是口水、为什么要留呼吸');
  assert.ok(block.includes(String(Math.round(f.keepOneEveryMs / 1000)) + ' 秒'), '口径里的呼吸间隔要和规则一致');
  assert.ok(block.includes('示范'), '必须提醒模型：声乐直播间里"啊/哦/呜"常是示范音');
});
