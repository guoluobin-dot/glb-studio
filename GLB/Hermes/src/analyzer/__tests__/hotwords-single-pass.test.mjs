import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { applyHotwords } from '../hotwords.js';
import { MemoryStore } from '../../memory/store.js';

/*
 * 热词纠正的两条底线（2026-11-14 审计后钉死）：
 *
 * 1) 一次扫描改完，不许串改。
 *    老实现逐条 split/join，后一条规则会改到前一条刚写进去的字：
 *    「这老师→祝老师」+「祝老师→朱老师」作用在「这老师讲得好」上，
 *    按行序可能直接得到「朱老师讲得好」。而行序来自数据库返回顺序
 *    （getHotwords 只按长度排，同长不分先后），等于同一份稿子两次出片
 *    文案可能不一样 —— 静默改错，事后查不出是谁的问题。
 *
 * 2) hits 必须是真统计。
 *    hotwords.hits 这列建了很久，全仓库没有任何一处写它，
 *    于是"长期 0 命中的规则是死规则，应该能被发现"这条设计等于没实现。
 */
const R1 = { from: '这老师', to: '祝老师' };
const R2 = { from: '祝老师', to: '朱老师' };

test('同长规则不串改：A→B 写完的字不再被 B→C 吃掉', () => {
  assert.equal(applyHotwords('这老师讲得好', [R1, R2]), '祝老师讲得好');
  assert.equal(applyHotwords('这老师讲得好', [R2, R1]), '祝老师讲得好', '结果不能依赖规则行序');
});

test('最长优先的老语义保持不变', () => {
  assert.equal(
    applyHotwords('这是老师办公室', [{ from: '这是老师', to: '这是祝老师' }, R1]),
    '这是祝老师办公室',
  );
});

test('规则里带正则元字符不能炸也不能漏改', () => {
  assert.equal(applyHotwords('u-u-ha-ha 练法', [{ from: 'u-u-ha-ha', to: '呜—哈' }]), '呜—哈 练法');
  assert.equal(applyHotwords('课程《真声(一)》', [{ from: '真声(一)', to: '真声（一）' }]), '课程《真声（一）》');
  assert.equal(applyHotwords('a+b 与 a*b', [{ from: 'a+b', to: '甲' }, { from: 'a*b', to: '乙' }]), '甲 与 乙');
});

test('空文本与无效规则的行为不变', () => {
  assert.equal(applyHotwords('文本', []), '文本');
  assert.equal(applyHotwords('文本', null), '文本');
  assert.equal(applyHotwords('文本', [{ from: '', to: 'x' }, { from: '文', to: '文' }]), '文本');
  assert.equal(applyHotwords('', [{ from: '文', to: '章' }]), '');
});

test('fired 只收真正改到过的那个词', () => {
  const fired = new Set();
  const out = applyHotwords('这老师讲得好', [R1, R2, { from: '汪老师', to: '祝老师' }], fired);
  assert.equal(out, '祝老师讲得好');
  assert.deepEqual([...fired], ['这老师'], '没出现的词、被串改出来的词都不该计入命中');
});

/* 用临时库，绝不碰 data/hermes.db。dbPath 必须给相对路径（store 按 Hermes 根 join）。 */
const REL = `data/.tmp-test-hw-${process.pid}`;
const store = new MemoryStore({ memory: { dbPath: `${REL}/t.db`, similarityThreshold: 0.75 } });

test.after(() => {
  try { store.close?.(); } catch { /* ignore */ }
  try { rmSync(join(import.meta.dirname, '..', '..', '..', REL), { recursive: true, force: true }); } catch { /* ignore */ }
});

test('hits 记的是多少条素材用到过，同一场直播重出片只算一次', () => {
  assert.equal(store.addHotword('祝老师', '猪老师', '祝老师').ok, true);
  const hit = () => store.getHotwords('祝老师').find((r) => r.from === '猪老师').hits;
  assert.equal(hit(), 0, '刚加的规则就该是 0');
  assert.equal(store.recordHotwordHits(['猪老师'], 'E:/fake/直播A.mp4'), 1);
  assert.equal(store.recordHotwordHits(['猪老师'], 'E:/fake/直播A.mp4'), 0, '同一场直播重复出片不能重复计数');
  assert.equal(store.recordHotwordHits(['猪老师'], 'D:/别的盘/直播A.mp4'), 0, '按文件名去重，换盘符算同一场');
  assert.equal(store.recordHotwordHits(['猪老师'], 'E:/fake/直播B.mp4'), 1);
  assert.equal(hit(), 2);
  assert.equal(store.recordHotwordHits(['库里没有这个词'], 'E:/fake/直播C.mp4'), 0);
  assert.equal(store.recordHotwordHits([], 'E:/fake/直播D.mp4'), 0);
  assert.equal(store.recordHotwordHits(['猪老师'], ''), 0, '没有素材标识就不记，免得攒出一条说不清的账');
  assert.equal(hit(), 2, '上面的无效调用不该改变计数');
});
