/**
 * 自动学习闭环回归测试（2027-01-01）
 *
 * 守的是这次修的三件事：
 *   1) review_edits 写入幂等：同一场审片反复保存不再堆积重复样本；
 *   2) 历史重复可统计、可预览、可备份后清理（去重视图让档案统计先诚实）；
 *   3) 学习结果真的被消费：editPrefs 打分生效、editLearningPrompt 带出删留/标题改写、
 *      指纹在"只有重复保存"时不变、learning_events 台账可查。
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'fs';
import { join } from 'path';

const dbPath = 'data/hermes-test-learning-loop.db';
let MemoryStore;
let store;
let sg;

function rawEdit(r) {
  store.db.prepare(
    `INSERT INTO review_edits (clip_project_id, live_video_id, collection, kind, segment_id, role,
                               theme_name, text, char_from, char_to, start_ms, end_ms, score, reason, by, created_at)
     VALUES (NULL, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL, ?, ?, 0.5, NULL, ?, datetime('now'))`
  ).run(r.live ?? 1, r.col, r.kind, r.role ?? null, r.theme ?? null, r.text, r.start ?? null, r.end ?? null, r.by ?? 'picked');
}

describe('自动学习闭环', () => {
  before(async () => {
    ({ MemoryStore } = await import('../../memory/store.js'));
    sg = await import('../../memory/style-guide.js');
    const json = JSON.parse(readFileSync(join(process.cwd(), 'config', 'default.json'), 'utf8'));
    json.memory = { ...json.memory, dbPath };
    store = new MemoryStore(json);
    // deep_memory 在生产库是按需建表的；全新测试库里补上，风格手册指纹才能正常计算（否则返回 'na'）
    store.db.exec("CREATE TABLE IF NOT EXISTS deep_memory (id INTEGER PRIMARY KEY AUTOINCREMENT, hit_video_id INTEGER, structure TEXT, keep_list TEXT, note TEXT, clean_transcript TEXT, updated_at TEXT)");
  });

  after(() => {
    try { store?.db?.close(); } catch { /* ignore */ }
    for (const s of ['', '-wal', '-shm']) {
      try { rmSync(join(process.cwd(), 'data', `hermes-test-learning-loop.db${s}`), { force: true }); } catch { /* ignore */ }
    }
  });

  it('addReviewEdits 幂等：同一批写两次，第二次全部跳过', () => {
    const batch = [
      { liveVideoId: 174, collection: '祝老师', kind: 'cut', text: '同学们欢迎来到直播间', startMs: 100, endMs: 900, by: 'picked' },
      { liveVideoId: 174, collection: '祝老师', kind: 'keep', text: '你只要没有从低音去练起，你的声带都没有被激活', startMs: 900, endMs: 1900, by: 'picked' },
      { liveVideoId: 174, collection: '祝老师', kind: 'title', themeName: '高音唱不上去？你可能只是没激活声带，试试这个方法', text: '高音唱不上去？是没激活声带', by: 'edited' },
    ];
    assert.equal(store.addReviewEdits(batch), 3);
    assert.deepEqual({ written: store.lastEditWriteStats.written, skipped: store.lastEditWriteStats.skipped }, { written: 3, skipped: 0 });

    assert.equal(store.addReviewEdits(batch), 0, '同一批再写一次不应新增');
    assert.deepEqual({ written: store.lastEditWriteStats.written, skipped: store.lastEditWriteStats.skipped }, { written: 0, skipped: 3 });

    // 批内重复也只写一条
    const n = store.addReviewEdits([
      { liveVideoId: 174, collection: '祝老师', kind: 'cut', text: '嗓子痛嗓子哑嗓子挤', startMs: 2000, endMs: 2600 },
      { liveVideoId: 174, collection: '祝老师', kind: 'cut', text: '嗓子痛嗓子哑嗓子挤', startMs: 2000, endMs: 2600 },
    ]);
    assert.equal(n, 1);
    assert.equal(store.lastEditWriteStats.skipped, 1);

    // 换了直播/时间轴/内容就是新样本
    assert.equal(store.addReviewEdits([{ liveVideoId: 175, collection: '祝老师', kind: 'cut', text: '同学们欢迎来到直播间', startMs: 100, endMs: 900 }]), 1);
    assert.equal(store.addReviewEdits([{ liveVideoId: 174, collection: '祝老师', kind: 'cut', text: '同学们欢迎来到直播间', startMs: 5000, endMs: 5800 }]), 1);
  });

  it('历史重复：统计准确、默认只预览、确认后备份再删', () => {
    const col = '重复老师';
    for (let copy = 0; copy < 3; copy++) {
      for (let i = 0; i < 2; i++) rawEdit({ col, kind: 'cut', text: `同学们好我们开始${i}`, start: 1000 * i, end: 1000 * i + 500 });
    }
    rawEdit({ col, kind: 'keep', text: '这句是正样本请留下', start: 9000, end: 9800 });

    const dup = store.countDuplicateReviewEdits(col);
    assert.equal(dup.total, 7);
    assert.equal(dup.unique, 3);
    assert.equal(dup.duplicates, 4);
    // 视图让档案统计先按去重后算：3 条而不是 7 条
    assert.equal(store.getEditArchive(col).totalSamples, 3);

    const peek = store.dedupeReviewEdits({ collection: col });
    assert.equal(peek.removed, 4);
    assert.equal(peek.groups, 2);
    assert.equal(peek.dryRun, true);
    assert.equal(store.countDuplicateReviewEdits(col).duplicates, 4, 'dryRun 不能动数据');

    const real = store.dedupeReviewEdits({ collection: col, dryRun: false });
    assert.equal(real.removed, 4);
    assert.equal(real.backupTable, 'review_edits_dedupe_backup');
    assert.equal(store.countDuplicateReviewEdits(col).duplicates, 0);
    assert.equal(store.db.prepare('SELECT COUNT(*) c FROM review_edits WHERE collection = ?').get(col).c, 3);
    // 被删的每一行都备了份，且每组保留的是最早的 id
    const backup = store.db.prepare('SELECT * FROM review_edits_dedupe_backup WHERE kept_id IN (SELECT id FROM review_edits WHERE collection = ?)').all(col);
    assert.equal(backup.length, 4);
    assert.ok(backup.every((b) => b.orig_id > b.kept_id));
    // 清理后统计不变（去重视图与真删结果一致）
    assert.equal(store.getEditArchive(col).totalSamples, 3);
    // 再清一次无事可做
    assert.equal(store.dedupeReviewEdits({ collection: col, dryRun: false }).removed, 0);
  });

  it('learning_events 台账可写可查，按老师过滤', () => {
    const id = store.logLearningEvent({ collection: '台账老师', type: 'edit_saved', status: 'ok', summary: '新增 3 条', detail: { written: 3 } });
    assert.ok(id > 0);
    store.logLearningEvent({ collection: '别人', type: 'style_relearn', status: 'ok', summary: '别人学的' });
    store.logLearningEvent({ collection: null, type: 'compact', status: 'ok', summary: '通用事件' });
    const mine = store.listLearningEvents({ collection: '台账老师', limit: 10 });
    const saved = mine.find((e) => e.type === 'edit_saved');
    assert.equal(saved.summary, '新增 3 条');
    assert.equal(saved.detail, JSON.stringify({ written: 3 }));
    assert.ok(mine.some((e) => e.type === 'compact'), '通用事件也应可见');
    assert.ok(!mine.some((e) => e.summary === '别人学的'), '别的老师的事件不能串进来');
    // 按时间倒序：通用事件最后写入，排在最前
    assert.equal(mine[0].type, 'compact');
  });

  it('风格手册：指纹对真样本敏感、对重复保存不敏感；审片档案进入提示词', () => {
    const col = '指纹老师';
    const fp0 = sg.hitLibraryFingerprint(store);
    assert.equal(store.addReviewEdits([
      { liveVideoId: 9, collection: col, kind: 'cut', text: '家人们点点关注', startMs: 0, endMs: 800 },
      { liveVideoId: 9, collection: col, kind: 'keep', text: '气息要往下沉，肚子要撑住', startMs: 800, endMs: 1800 },
    ]), 2);
    const fp1 = sg.hitLibraryFingerprint(store);
    assert.notEqual(fp0, fp1, '真新增样本，指纹必须变（触发重学）');

    // 重复保存同一批：一行没写进去，指纹不能变（否则每次都白跑 20 多秒模型）
    assert.equal(store.addReviewEdits([
      { liveVideoId: 9, collection: col, kind: 'cut', text: '家人们点点关注', startMs: 0, endMs: 800 },
      { liveVideoId: 9, collection: col, kind: 'keep', text: '气息要往下沉，肚子要撑住', startMs: 800, endMs: 1800 },
    ]), 0);
    assert.equal(sg.hitLibraryFingerprint(store), fp1);

    store.addReviewEdits([{ liveVideoId: 9, collection: col, kind: 'title', themeName: '气息怎么练？三个方法让你唱得更稳更好听', text: '气息往下沉，高音才稳', by: 'edited' }]);

    const ed = sg.collectEditLearning(store, { collection: col });
    assert.equal(ed.totalSamples, 3);
    assert.ok(ed.cutOpenings.includes('家人们点点关'), '开头聚类取前 6 字');
    assert.ok(ed.titleEdits.some((t) => t.newTitle === '气息往下沉，高音才稳'));

    const prompt = sg.editLearningPrompt(store, col, { maxChars: 2000 });
    assert.match(prompt, /你删掉过的开头/);
    assert.match(prompt, /家人们点点/);
    assert.match(prompt, /你明确保留过的句子/);
    assert.match(prompt, /气息要往下沉/);
    assert.match(prompt, /你亲手改过的标题/);
    assert.match(prompt, /气息往下沉，高音才稳/);

    const pref = sg.editPrefsFromArchive(store.getEditArchive(col));
    assert.ok(pref.cutOpenings.length > 0 && pref.cutPhrases.length > 0 && pref.keepSamples.length > 0);
    assert.equal(sg.editPrefsFromArchive(null), null);
    assert.equal(sg.editLearningPrompt(store, '查无此人'), '');
    // 全局汇总（风格手册用）应包含所有老师的档案
    const all = sg.collectEditLearning(store, {});
    assert.ok(all.totalSamples >= 3);
  });

  it('memorySentenceSegments 吃 editPrefs：删过的扣分、留过的加分，不传则分数不变', () => {
    const SRC = readFileSync(join(process.cwd(), 'src', 'orchestrator', 'index.js'), 'utf8');
    const bi = SRC.indexOf('function buildEditPrefs');
    const fi = SRC.indexOf('function memorySentenceSegments');
    assert.ok(bi >= 0 && fi > bi, 'buildEditPrefs / memorySentenceSegments 必须存在');
    const end = SRC.indexOf('\n}\n', fi);
    const code = SRC.slice(bi, end + 3) + '\nreturn { memorySentenceSegments, buildEditPrefs };';
    const isJunkSentence = (t) => {
      const x = String(t || '').replace(/\s/g, '');
      const cjk = (x.match(/[\u4e00-\u9fff]/g) || []).length;
      const latin = (x.match(/[A-Za-z]/g) || []).length;
      return cjk === 0 || (cjk <= 1 && latin >= 6);
    };
    const { memorySentenceSegments } = new Function('isJunkSentence', code)(isJunkSentence);
    const rows = [
      { start: 0, end: 3000, text: '家人们点点关注，今天讲气息怎么往下沉' },
      { start: 3000, end: 6000, text: '气息要往下沉，肚子要撑住，这样高音才稳' },
    ];
    const kw = [{ kw: '气息', w: 3, theme: '气息' }];
    const base = memorySentenceSegments('t.mp4', rows, 'mid', kw, [], {});
    const prefs = {
      cutOpenings: ['家人们点点'],
      cutPhrases: ['今天讲气息怎么往下沉'],
      keepSamples: ['气息要往下沉，肚子要撑住'],
    };
    const tuned = memorySentenceSegments('t.mp4', rows, 'mid', kw, [], { editPrefs: prefs });
    assert.equal(base.length, 2);
    assert.equal(tuned.length, 2, '偏好只改分数，不直接删句');
    // 第一句：句首命中避雷开头（-2），且与删过的句子共享长片段（只扣一次）→ 比原来低 2
    assert.equal(tuned[0].score, base[0].score - 2);
    // 第二句：与保留正例高度重合（+1）→ 比原来高 1
    assert.equal(tuned[1].score, base[1].score + 1);
    assert.equal(tuned.editCutHits, 1);
    assert.equal(tuned.editKeepHits, 1);
    assert.equal(tuned.editPrefsApplied, true);
    assert.equal(base.editPrefsApplied, false);
    assert.equal(base.editCutHits, 0);
  });

  it('接口源码含学习状态/重学/清理三个端点，且清理必须显式 confirm', () => {
    const SRC = readFileSync(join(process.cwd(), 'src', 'orchestrator', 'index.js'), 'utf8');
    for (const p of ["'/api/learning/status'", "'/api/learning/relearn'", "'/api/learning/compact'"]) {
      assert.ok(SRC.includes(p), '缺少端点 ' + p);
    }
    const ci = SRC.indexOf("'/api/learning/compact'");
    const around = SRC.slice(ci - 1800, ci + 200);
    assert.match(around, /confirm/, '清理重复样本必须显式 confirm');
    assert.match(around, /dryRun: true/, '默认先预览');
    assert.match(around, /review_edits_dedupe_backup|dedupeReviewEdits/, '必须先备份再删');
    // 重挑片段主路径必须消费审片偏好
    const ri = SRC.indexOf('async pickFreeByStyle');
    assert.ok(ri > 0);
    const pickCall = SRC.slice(SRC.indexOf('pickFreeByStyle(segs, {'), ri + 6000);
    assert.match(pickCall, /editBlock/, 'pickFreeByStyle 必须接收审片偏好块');
    assert.match(SRC.slice(SRC.indexOf('editInfo = this._editPrefsForSelection'), SRC.indexOf('editInfo = this._editPrefsForSelection') + 1200), /editPrefs: editInfo.prefs/, '打分必须吃 editPrefs');
  });
});
