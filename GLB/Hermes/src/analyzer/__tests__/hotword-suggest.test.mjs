import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import {
  buildConfusables,
  extractAppellations,
  suggestCorrections,
  buildAnchors,
  sameSurnameSound,
} from '../hotword-suggest.js';
import { MemoryStore } from '../../memory/store.js';

/*
 * 措辞自动体检（2026-11-15）。
 *
 * 目标不是"多一个建议功能"，而是把老板从一个个手打更正里解放出来：
 * 她给祝老师加的 陈老师/汪老师/周老师/这老师 四条本来就是同一类听错。
 * 但自动改文案的代价不对称 —— 改对没人察觉，改错会把真人名字写进稿子，
 * 所以这里同时钉死"该建议的必须建议"和"不该自动的绝不自动"。
 */
const S = (...texts) => texts.map((t) => ({ text: t }));

test('混淆字对能从词表学出来，也能从老板确认过的更正里学出来', () => {
  const fromLex = buildConfusables({ 假生: '假声', 气习: '气息' });
  assert.ok(fromLex.get('生')?.has('声'), '生↔声 应该从词表学到');
  assert.ok(fromLex.get('声')?.has('生'), '要双向');
  const fromRules = buildConfusables([{ from: '这老师', to: '祝老师' }]);
  assert.ok(fromRules.get('这')?.has('祝'), '确认过的更正就是本机认可的同音对');
  assert.equal(buildConfusables({ 混声: '混声' }).size, 0, '改前改后一样的不该产混淆');
  assert.equal(buildConfusables({ 生: '声音' }).size, 0, '长度不同的不做逐位配对');
});

test('称谓抽取只认中文人名的形状，不把句子上下文当名字', () => {
  const found = extractAppellations(S(
    '同学们，常听祝老师讲这句',
    '因为祝老师是北京大学的老师',
    '有个同学说老师我觉得好烦',
    '你找一下我们的助教老师',
    '然后老师会马上找到你',
  ));
  const tokens = found.map((f) => f.token);
  assert.ok(tokens.includes('祝老师'), '真人名必须抓到：' + tokens.join(','));
  assert.ok(!tokens.includes('听祝老师') && !tokens.includes('为祝老师'), '不能把句子碎片当称谓：' + tokens.join(','));
  assert.ok(!tokens.includes('说老师'), '"说：老师，……"不是称谓：' + tokens.join(','));
  assert.ok(!tokens.includes('教老师') && !tokens.includes('助教老师'), '助教老师是岗位不是人名：' + tokens.join(','));
  assert.equal(found.find((f) => f.token === '祝老师').count, 2);
});

test('人称位置上的非姓氏字要抓到，但只给建议', () => {
  const sents = S(
    ...Array.from({ length: 20 }, () => '同学们跟祝老师练一遍'),
    '大家能够信任陈祝老师，然后买到这老师的课程好不好',
    '同学们，然后如果大家说后边还要跟祝老师聊天',
  );
  const found = extractAppellations(sents);
  assert.ok(found.some((f) => f.token === '这老师'), '「买到这老师的课程」要抓到');
  const out = suggestCorrections(sents, {
    anchors: buildAnchors(found, { ipName: '祝老师' }),
    ipName: '祝老师',
    confusables: buildConfusables({}),
    existing: [],
  });
  const hit = out.find((x) => x.from === '这老师');
  assert.ok(hit, '应给出建议：' + JSON.stringify(out.map((x) => x.from)));
  assert.equal(hit.to, '祝老师');
  assert.equal(hit.autoAccept, false, '没教过的泛指字绝不自动落地');
});

test('教过一次之后，同类变体可以自动入库；另一个姓氏永远不行', () => {
  const sents = S(
    ...Array.from({ length: 20 }, () => '同学们跟祝老师练一遍'),
    '买到这老师的课程好不好',
    '今天我们跟着周老师复习一下',
  );
  const found = extractAppellations(sents);
  const anchors = buildAnchors(found, { ipName: '祝老师' });
  const existing = [{ from: '这老师', to: '祝老师' }];
  const out = suggestCorrections(sents, {
    anchors,
    ipName: '祝老师',
    confusables: buildConfusables(existing),
    existing,
    confirmedPairs: ['祝>这'],
    minAnchorCount: 8,
  });
  const zhe = out.find((x) => x.from === '这老师');
  assert.ok(!zhe, '已经在规则里的词不该再建议一遍：' + JSON.stringify(out.map((x) => x.from)));
  // 换一种变体写法（同样只差一个已确认的同音位），应当自动落地
  const sents2 = S(
    ...Array.from({ length: 20 }, () => '同学们跟祝老师练一遍'),
    '买到这老师的课程好不好',
  );
  const found2 = extractAppellations(sents2);
  const out2 = suggestCorrections(sents2, {
    anchors: buildAnchors(found2, { ipName: '祝老师' }),
    ipName: '祝老师',
    confusables: buildConfusables(existing),
    existing: [],
    confirmedPairs: ['祝>这'],
    minAnchorCount: 8,
  });
  const auto = out2.find((x) => x.from === '这老师');
  assert.ok(auto, '没加过规则时应给出建议');
  assert.equal(auto.autoAccept, true, '老板确认过这个同音对，就该自动落地');
  const zhou = suggestCorrections(S(
    ...Array.from({ length: 20 }, () => '同学们跟祝老师练一遍'),
    '今天我们跟着周老师复习一下',
  ), {
    anchors: buildAnchors(extractAppellations(S('今天我们跟着周老师复习一下', ...Array.from({ length: 20 }, () => '跟祝老师练'))), { ipName: '祝老师' }),
    ipName: '祝老师',
    confusables: buildConfusables({}),
    existing: [],
    confirmedPairs: [],
  }).find((x) => x.from === '周老师');
  assert.ok(zhou, '另一个姓氏应给建议');
  assert.equal(zhou.autoAccept, false, '可能是真人，永远不许自动改');
  assert.match(zhou.reason, /真人|姓氏/);
});

test('IP 正名优先：ASR 把祝老师听成朱老师 57 次，也不能反客为主（2026-12-30）', () => {
  assert.equal(sameSurnameSound('朱', '祝'), true, '朱/祝 是同音姓氏');
  assert.equal(sameSurnameSound('周', '祝'), false);
  const sents = S(
    ...Array.from({ length: 57 }, () => '同学们跟着朱老师练一遍'),
    ...Array.from({ length: 12 }, () => '同学们跟着祝老师练一遍'),
    '今天让江老师给大家示范',
  );
  const found = extractAppellations(sents);
  const anchors = buildAnchors(found, { ipName: '祝老师' });
  assert.ok(!anchors.some((a) => a.stem === '朱' && a.suffix === '老师'), '同后缀不再把高频错写朱老师当锚点');
  const out = suggestCorrections(sents, {
    anchors,
    ipName: '祝老师',
    confusables: buildConfusables({}),
    existing: [],
    minAnchorCount: 8,
  });
  const zhu = out.find((x) => x.from === '朱老师');
  assert.ok(zhu, '朱老师应被当成听错给出建议：' + JSON.stringify(out.map((x) => x.from + '→' + x.to)));
  assert.equal(zhu.to, '祝老师', '目标必须是 IP 正名');
  assert.equal(zhu.autoAccept, true, '同音姓氏 + IP 正名 + 正名出现≥8次 → 自动入库记忆');
  const jiang = out.find((x) => x.from === '江老师');
  assert.ok(jiang && jiang.to === '祝老师', '其它姓氏也只指向 IP 正名');
  assert.equal(jiang.autoAccept, false, '非同一读音的姓氏仍只建议');
  assert.ok(!out.some((x) => x.from === '祝老师'), '绝不能反过来建议 祝老师→朱老师');
});

/* ── 台账与采纳/忽略（临时库，绝不碰 hermes.db） ───────────────── */
const REL = `data/.tmp-test-sugg-${process.pid}`;
const store = new MemoryStore({ memory: { dbPath: `${REL}/t.db`, similarityThreshold: 0.75 } });
test.after(() => {
  try { store.close?.(); } catch { /* ignore */ }
  try { rmSync(join(import.meta.dirname, '..', '..', '..', REL), { recursive: true, force: true }); } catch { /* ignore */ }
});

const row = (over = {}) => ({
  from: '周老师', to: '祝老师', count: 3, anchorCount: 64, confidence: 0.54,
  reason: '另一个姓氏，可能是真人', examples: ['今天我们跟着周老师复习'], autoAccept: false, ...over,
});

test('建议落库按 (素材, 错词, 正词) 去重，忽略过的不再问', () => {
  const key = 'live-A.mp4';
  assert.deepEqual(store.listHotwordSuggestions({ videoKey: key }), []);
  store.saveHotwordSuggestions({ videoKey: key, collection: '祝老师', rows: [row()] });
  let list = store.listHotwordSuggestions({ videoKey: key });
  assert.equal(list.length, 1);
  assert.equal(list[0].status, 'pending');
  // 重扫只更新指标，不新增重复
  store.saveHotwordSuggestions({ videoKey: key, collection: '祝老师', rows: [row({ count: 5 })] });
  list = store.listHotwordSuggestions({ videoKey: key });
  assert.equal(list.length, 1, '同一建议不该堆成两条');
  assert.equal(list[0].count, 5);
  // 忽略后不再出现，且重扫也不复活
  const id = list[0].id;
  assert.equal(store.dismissHotwordSuggestion(id), true);
  assert.equal(store.listHotwordSuggestions({ videoKey: key }).length, 0, 'dismissed 不该再进默认列表');
  store.saveHotwordSuggestions({ videoKey: key, collection: '祝老师', rows: [row({ count: 9 })] });
  assert.equal(store.listHotwordSuggestions({ videoKey: key }).length, 0, '老板说不是错，就不该再问');
  assert.equal(store.listHotwordSuggestions({ videoKey: key, status: 'dismissed' })[0].count, 9, '指标仍要更新，便于复查');
});

test('采纳 = 落成规则，作用域跟着这场素材走，绝不写进通用', () => {
  const key = 'live-B.mp4';
  store.saveHotwordSuggestions({ videoKey: key, collection: '祝老师', rows: [row({ from: '汪老师' })] });
  const s = store.listHotwordSuggestions({ videoKey: key })[0];
  const r = store.acceptHotwordSuggestion(s.id);
  assert.equal(r.ok, true);
  assert.equal(store.listHotwordSuggestions({ videoKey: key })[0].status, 'accepted');
  const rules = store.getHotwords('祝老师');
  const hit = rules.find((x) => x.from === '汪老师');
  assert.ok(hit, '规则应能按该 IP 读到');
  assert.equal(hit.collection, '祝老师', '不能存成通用，否则会改到别的老师的稿子');
  assert.equal(store.getHotwords(null).find((x) => x.from === '汪老师'), undefined, '通用作用域里不该出现它');
  // 重复采纳同一建议：覆盖而不是造第二条
  store.acceptHotwordSuggestion(s.id);
  assert.equal(store.getHotwords('祝老师').filter((x) => x.from === '汪老师').length, 1);
});

/*
 * 2026-11-15 顺带查出并修掉的既有缺陷：
 * getHotwords/getReviewEdits 的 SQL 原本是
 *     WHERE (@col IS NULL OR collection IS NULL OR collection = @col)
 * @col 为 null 时第一个条件恒真 —— "只要通用"的调用会拿到**所有老师**的规则与样本。
 * 后果：没绑定归属的素材会被套上别人的错字更正；打分提示词里混进别的老师的删减口味。
 * 接口注释（"?collection= 省略 = 通用 + 当前 IP；传空串 = 纯通用"）早就写明了正确语义，
 * 只是实现没做到。
 */
test('显式要"通用"时只能拿到通用，不许把别的老师的规则也带进来', () => {
  store.addHotword('祝老师', '祝老师A', '正A');
  store.addHotword('李老师', '李老师B', '正B');
  store.addHotword(null, '公共词', '正C');
  const generic = store.getHotwords(null);
  assert.deepEqual(generic.map((h) => h.from).sort(), ['公共词'], '通用查询混进了 IP 规则：' + JSON.stringify(generic.map((h) => h.from)));
  const zhu = store.getHotwords('祝老师');
  assert.deepEqual(zhu.map((h) => h.from).sort(), ['公共词', '汪老师', '祝老师A'], '按 IP 查询应=通用+该 IP');
  assert.ok(!zhu.some((h) => h.from === '李老师B'), '别的老师的规则不该进来');
});
