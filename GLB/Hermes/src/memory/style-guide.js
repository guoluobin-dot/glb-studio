/**
 * 爆款风格手册（hit_style_guide）  2026-12-30
 *
 * 目的：让本地模型（Gemma 4）通读这位老师全部历史爆款，搞清楚「历史爆款到底挑了
 * 什么样的内容、怎么开头、讲多细、留什么」，提炼成一份可执行的手册，存进
 * user_style_profile（key = hit_style_guide，user_style_profile 只被当 KV 用，
 * 不影响 getStyleProfile 其它键）。
 *
 * 语料：hit_videos（标题/时长/类型）+ hit_themes（主题）+ deep_memory（结构 /
 *      保留片段及理由 / 深读笔记）+ opening_script。
 * 刷新：hitLibraryFingerprint() 变化（新增爆款、深读更新、主题/审片编辑变化）
 *      才重新学习，平时直接读缓存。
 * 注入：1) /highlight/rerank 不限时长挑选（pickFreeByStyle）与起名（renameMemoryPicksWithLlm）
 *      2) clipper._llmSelectSegments（自动选段提示词）
 */
import crypto from 'node:crypto';

const PROFILE_KEY = 'hit_style_guide';

function safeJson(s, fb) {
  try {
    const v = JSON.parse(s);
    return v ?? fb;
  } catch {
    return fb;
  }
}

function clip(s, n) {
  // 模型偶尔带 LaTeX 箭头（$\rightarrow$），统一成正向箭头再入库
  const t = String(s || '')
    .replace(/\$?\\?(?:rightarrow|Rightarrow|to)\$?/g, '→')
    .replace(/\$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

const TYPE_CN = {
  hook_opening: '开头钩子',
  build_up: '铺垫',
  peak_moment: '核心高潮',
  resolution_cta: '收束/引导',
  outro: '结尾',
};
const typeCn = (t) => TYPE_CN[t] || String(t || '段落');

/** 爆款库指纹：新增/修改爆款、深读记忆、主题、审片编辑都会变，变了才重新学习 */
export function hitLibraryFingerprint(store) {
  try {
    const h = store.db.prepare("SELECT COUNT(*) c, MAX(id) m, MAX(COALESCE(analyzed_at,'')) a FROM hit_videos WHERE analysis_status = 'completed'").get() || {};
    const dm = store.db.prepare("SELECT COUNT(*) c, MAX(COALESCE(updated_at,'')) u FROM deep_memory").get() || {};
    const th = store.db.prepare('SELECT COUNT(*) c FROM hit_themes').get() || {};
    // review_edits：count + max(id) 一起进指纹 —— 只要真的新增了一条审片样本（或清理/重建导致 id 变化）就重学；
    // 幂等写入跳过的重复保存不产生新行，指纹不变，不会每次都白跑 20 多秒的本地模型重学。
    const re = store.db.prepare('SELECT COUNT(*) c, MAX(id) m FROM review_edits').get() || {};
    return crypto.createHash('sha1').update([h.c, h.m, h.a, dm.c, dm.u, th.c, re.c, re.m].join('|')).digest('hex').slice(0, 16);
  } catch {
    return 'na';
  }
}

export function getStyleGuide(store) {
  try {
    return store.getStyleProfile?.()?.[PROFILE_KEY] || null;
  } catch {
    return null;
  }
}

/** 喂给 prompt 的文本块（没有手册就返回空串，调用方保持老行为） */
export function styleGuidePrompt(store, opts = {}) {
  const g = getStyleGuide(store);
  if (!g || !g.text) return '';
  const max = opts.maxChars || 1200;
  const body = String(g.text).slice(0, max);
  const editNote = g.editSampleCount ? `，并吸收了 ${g.editSampleCount} 条你的审片样本` : '';
  return `【历史爆款风格手册（从 ${g.hitCount || '若干'} 条已发布爆款通读提炼${editNote}，选内容/排序/起名必须遵循）】\n${body}`;
}

/** 把爆款库压缩成给 LLM 读的档案（每条 ≤ ~420 字） */
export function collectHitCorpus(store) {
  let rows = [];
  try {
    rows = store.db.prepare(
      "SELECT id, video_name, title, duration_ms, genre, collection, opening_script FROM hit_videos WHERE analysis_status = 'completed' ORDER BY id"
    ).all();
  } catch {
    rows = [];
  }
  const hits = rows.map((h) => {
    const parts = [];
    const durS = Math.round((Number(h.duration_ms) || 0) / 1000);
    parts.push(`标题：${clip(h.title || h.video_name, 34)}｜时长${durS}秒${h.genre ? '｜类型:' + h.genre : ''}`);
    try {
      const th = store.db.prepare('SELECT theme_name, confidence FROM hit_themes WHERE hit_video_id = ? ORDER BY confidence DESC LIMIT 5').all(h.id);
      if (th.length) parts.push('主题：' + th.map((t) => t.theme_name).join('、'));
    } catch { /* ignore */ }
    try {
      const dm = store.db.prepare('SELECT structure, keep_list, note, clean_transcript FROM deep_memory WHERE hit_video_id = ?').get(h.id);
      if (dm) {
        if (dm.note && String(dm.note).trim()) parts.push('深读笔记：' + clip(dm.note, 80));
        const keep = safeJson(dm.keep_list, []);
        if (Array.isArray(keep) && keep.length) {
          const rs = keep.slice(0, 6).map((k) => clip(k.reason || k.summary || '', 40)).filter(Boolean);
          if (rs.length) parts.push('保留片段理由：' + rs.join('；'));
        }
        const st = safeJson(dm.structure, []);
        if (Array.isArray(st) && st.length) {
          parts.push('结构：' + st.slice(0, 8).map((x) => `${typeCn(x.type)}:${clip(x.title || x.summary || '', 18)}`).join(' → '));
        }
      }
    } catch { /* ignore */ }
    if (h.opening_script && String(h.opening_script).trim()) parts.push('开场文案：' + clip(h.opening_script, 60));
    /*
     * 2026-12-30 深度学习：把爆款成片里「真正留下来的原话」（deep_memory.clean_transcript keep=true）
     * 也喂给模型——之前只有结构标题/理由，模型并不知道爆款留下的内容长什么样、怎么开口。
     */
    try {
      const dm2 = store.db.prepare('SELECT clean_transcript FROM deep_memory WHERE hit_video_id = ?').get(h.id);
      const arr = safeJson(dm2?.clean_transcript, []);
      if (Array.isArray(arr)) {
        const kept = arr.filter((x) => x && x.keep !== false && String(x.text || '').trim().length >= 8).slice(0, 5);
        const sample = kept.map((x) => clip(x.text, 46)).join(' / ');
        if (sample) parts.push('保留原话：' + clip(sample, 240));
      }
    } catch { /* ignore */ }
    return { id: h.id, name: clip(h.video_name, 30), durS, text: parts.join('\n') };
  });
  return { hits, fingerprint: hitLibraryFingerprint(store) };
}

/** 真实爆款示例库：标题 / 开场钩子 / 成片保留原话（给提示词做 few-shot，学语感不照抄） */
export function collectStyleExemplars(store, opts = {}) {
  try {
    const titles = store.db.prepare(
      "SELECT title FROM hit_videos WHERE analysis_status = 'completed' AND title IS NOT NULL AND title <> '' ORDER BY id DESC LIMIT 12"
    ).all().map((r) => String(r.title).replace(/\s+/g, ' ').trim().slice(0, 34)).filter((t) => t.length >= 6);
    let hooks = [];
    try {
      const collection = String(opts.collection || '').trim();
      const rows = collection
        ? (store.getCollectionHooks?.(collection, 10) || []).map((h) => String(h?.text || '').replace(/\s+/g, '').slice(0, 50))
        : store.db.prepare(
            "SELECT text_content FROM copywriting_patterns WHERE pattern_type = 'hook' AND length(text_content) >= 8 ORDER BY effectiveness DESC LIMIT 10"
          ).all().map((r) => String(r.text_content || '').replace(/\s+/g, '').slice(0, 50));
      hooks = rows.filter((t) => t.length >= 8);
    } catch { /* ignore */ }
    const snippets = [];
    try {
      const rows = store.db.prepare('SELECT clean_transcript FROM deep_memory').all();
      for (const r of rows) {
        const arr = safeJson(r.clean_transcript, []);
        if (!Array.isArray(arr)) continue;
        const k = arr.find((x) => x && x.keep && String(x.text || '').trim().length >= 12);
        if (k) snippets.push(clip(k.text, 44));
        if (snippets.length >= 6) break;
      }
    } catch { /* ignore */ }
    return {
      titles: [...new Set(titles)].slice(0, 8),
      hooks: [...new Set(hooks)].slice(0, 6),
      snippets: [...new Set(snippets)].slice(0, 5),
    };
  } catch {
    return { titles: [], hooks: [], snippets: [] };
  }
}

/** 给提示词用的真实样例块（标题/钩子/保留原话） */
export function styleExemplarsPrompt(store, opts = {}) {
  const ex = (getStyleGuide(store) && getStyleGuide(store).examples) || collectStyleExemplars(store, opts);
  const parts = [];
  if (ex.titles?.length) parts.push('【真实爆款标题（学句式和语感，不要照抄原句）】\n' + ex.titles.slice(0, 6).map((t, i) => `${i + 1}. ${t}`).join('\n'));
  if (ex.hooks?.length) parts.push('【真实爆款开场钩子（学语气，不要照抄）】\n' + ex.hooks.slice(0, 5).map((t, i) => `${i + 1}. ${clip(t, 46)}`).join('\n'));
  if (ex.snippets?.length) parts.push('【爆款成片保留的原话（感受留下的是什么内容）】\n' + ex.snippets.slice(0, 4).map((t, i) => `${i + 1}. ${t}`).join('\n'));
  return parts.join('\n');
}

/**
 * 审片学习档案（cut / keep / title / segment 四类真实样本）  2027-01-01
 *
 * 为什么单独抽出来：以前 review_edits 只被 live-analyzer（整场直播自动分段）用，
 * 桌面端「用爆款记忆重挑片段」/「按记忆起名」完全没消费它 ——
 * 用户刚删掉的句子、刚改好的标题，下一次挑选一点都没影响，学习闭环是断的。
 * 现在挑选打分（memorySentenceSegments 的 editPrefs）、剪辑设计（pickFreeByStyle）、
 * 起名（renameMemoryPicksWithLlm）和风格手册语料都从这里取同一份档案。
 */
function editMaxId(store) {
  try {
    const r = store.db.prepare('SELECT COUNT(*) c, MAX(id) m FROM review_edits').get() || {};
    return { count: Number(r.c) || 0, maxId: Number(r.m) || 0 };
  } catch {
    return { count: 0, maxId: 0 };
  }
}

/** 汇总剪辑档案：给 collection 就拿这位老师的；不给就合并所有老师（风格手册是全局的） */
export function collectEditLearning(store, { collection = '' } = {}) {
  const merge = (archives) => {
    const cutOpenings = [];
    const cutPhrases = [];
    const keepSamples = [];
    const titleEdits = [];
    const roleOrder = [];
    let totalSamples = 0;
    for (const arc of archives) {
      if (!arc) continue;
      totalSamples += Number(arc.totalSamples) || 0;
      for (const r of arc.cutOpenings || []) if (r?.opening && !cutOpenings.includes(r.opening)) cutOpenings.push(r.opening);
      for (const r of arc.cutPhrases || []) if (r?.text && !cutPhrases.includes(r.text)) cutPhrases.push(r.text);
      for (const r of arc.keepSamples || []) if (r?.text && !keepSamples.includes(r.text)) keepSamples.push(r.text);
      for (const r of arc.titleEdits || []) {
        if (r?.newTitle && !titleEdits.some((x) => x.newTitle === r.newTitle && (x.oldTitle || '') === (r.oldTitle || ''))) titleEdits.push(r);
      }
      for (const r of arc.roleOrder || []) {
        if (r?.role) roleOrder.push({ role: r.role, n: Number(r.n) || 0, avg_score: r.avg_score });
      }
    }
    roleOrder.sort((x, y) => (Number(y.avg_score) || 0) - (Number(x.avg_score) || 0) || (y.n - x.n));
    return { cutOpenings, cutPhrases, keepSamples, titleEdits, roleOrder, totalSamples };
  };
  try {
    const name = String(collection || '').trim();
    if (name) {
      const arc = store.getEditArchive?.(name);
      if (!arc) return null;
      return { ...merge([arc]), collection: name, stage: arc.stage };
    }
    const list = store.listEditArchives?.() || [];
    if (!list.length) return null;
    const archives = list.map((r) => { try { return store.getEditArchive?.(r.name); } catch { return null; } }).filter(Boolean);
    if (!archives.length) return null;
    return { ...merge(archives), collection: null, collections: list.map((r) => r.name) };
  } catch {
    return null;
  }
}

/** 审片档案 → 可读提示词块（避雷开头/避雷句/保留正例/标题改写/结构偏好） */
export function editLearningText(ed, { maxChars = 900, titlesOnly = false } = {}) {
  if (!ed || !(Number(ed.totalSamples) > 0)) return '';
  const parts = [];
  if (!titlesOnly) {
    const openings = (ed.cutOpenings || []).slice(0, 8).map((t) => clip(t, 12));
    if (openings.length) parts.push('【你删掉过的开头（审片里亲手删的，挑选/起名都要避开这种起手式）】' + openings.join('、'));
    const cuts = (ed.cutPhrases || []).slice(0, 6).map((t) => clip(t, 34));
    if (cuts.length) parts.push('【你删掉过的句子（同类型的话不要再选进来）】\n' + cuts.map((t, i) => `${i + 1}. ${t}`).join('\n'));
    const keeps = (ed.keepSamples || []).slice(0, 6).map((t) => clip(t, 40));
    if (keeps.length) parts.push('【你明确保留过的句子（这类内容就是你要的正例，优先选同风格）】\n' + keeps.map((t, i) => `${i + 1}. ${t}`).join('\n'));
  }
  const titles = (ed.titleEdits || []).slice(0, 6).filter((t) => t?.newTitle);
  if (titles.length) parts.push('【你亲手改过的标题（AI 原题 → 你改成；学你改后的句式、口吻和长度，别写回原题那种啰嗦说法）】\n' + titles.map((t, i) => `${i + 1}. ${clip(t.oldTitle || '(AI未命名)', 30)} → ${clip(t.newTitle, 30)}`).join('\n'));
  if (!titlesOnly) {
    const roles = (ed.roleOrder || []).slice(0, 4).map((r) => `${r.role}(${r.n}次)`);
    if (roles.length) parts.push('【你认可过的段落结构偏好排序】' + roles.join(' > '));
  }
  if (!parts.length) return '';
  let out = '【从你的审片里学到的偏好（共 ' + (ed.totalSamples || 0) + ' 条样本' + (ed.collection ? ' · ' + ed.collection : '') + '）】\n' + parts.join('\n');
  if (out.length > maxChars) out = out.slice(0, maxChars) + '…';
  return out;
}

/** 给挑选/起名提示词用：某位老师的审片偏好块（没样本返回空串） */
export function editLearningPrompt(store, collection, opts = {}) {
  try {
    const ed = collectEditLearning(store, { collection: collection || '' });
    return editLearningText(ed, opts);
  } catch {
    return '';
  }
}

/** 给 memorySentenceSegments 打分用的精简版偏好（数组，越小越快） */
export function editPrefsFromArchive(archive) {
  if (!archive || !(Number(archive.totalSamples) > 0)) return null;
  const cutOpenings = (archive.cutOpenings || []).map((r) => r?.opening).filter((t) => t && t.length >= 2);
  const cutPhrases = (archive.cutPhrases || []).map((r) => String(r?.text || '').replace(/\s+/g, '')).filter((t) => t.length >= 4);
  const keepSamples = (archive.keepSamples || []).map((r) => String(r?.text || '').replace(/\s+/g, '')).filter((t) => t.length >= 6);
  if (!cutOpenings.length && !cutPhrases.length && !keepSamples.length) return null;
  return { cutOpenings, cutPhrases, keepSamples, totalSamples: Number(archive.totalSamples) || 0, collection: archive.collection || null };
}

/**
 * 通读全部历史爆款 → 分批提炼观察 → 归纳成风格手册，存 user_style_profile。
 * @returns {Promise<object>} guide（结构见文件尾部保存的对象）
 */
export async function learnStyleGuide(store, ollama, { force = false } = {}) {
  if (!ollama) throw new Error('没有可用的本地模型');
  const corpus = collectHitCorpus(store);
  if (!corpus.hits.length) throw new Error('爆款库里还没有已完成的爆款素材，无法学习');
  // 审片语料：用户亲手删/留的句子、改过的标题（review_edits 去重后的真实样本）。
  // 以前手册只读爆款库，审片改了手册指纹却学不到任何新东西 —— 指纹白变、模型白跑。
  const editCorpus = (() => {
    try {
      const ed = collectEditLearning(store, {});
      return { block: ed ? editLearningText(ed, { maxChars: 1400 }) : '', total: Number(ed?.totalSamples) || 0 };
    } catch { return { block: '', total: 0 }; }
  })();
  const cached = getStyleGuide(store);
  if (!force && cached && cached.fingerprint === corpus.fingerprint) return cached;

  const t0 = Date.now();
  const BATCH = 4;
  const observations = [];
  const EXTRACT_SYS =
    '你是短视频爆款研究员，正在深度学习一个老师的已发布爆款。下面每条档案含：标题、时长、主题、讲解结构、保留片段理由、保留原话、开场文案。\n'
    + '请逐条精读，提炼可复制的规律：1)这些爆款最终选了什么样的内容（题材/颗粒度/示范方式）；2)开头钩子怎么说话；3)结构和节奏怎么走；4)标题怎么写（句式/语气/长度）；5)放弃了什么。\n'
    + '如果还附了【审片样本】（用户亲手删掉/保留的句子、亲手改过的标题），必须把其中的偏好也提炼成观察（删掉的起手式/句子 = 明确不要，留下的句子 = 正例，标题改写 = 用户认可的写法）。\n'
    + '只输出 JSON：{"observations":["规律1","规律2",...]}，每条 15-50 字、具体可执行、能直接指导剪辑与起标题（不要“内容要好”这种空话）。';

  for (let i = 0; i < corpus.hits.length; i += BATCH) {
    let batch = corpus.hits
      .slice(i, i + BATCH)
      .map((h, k) => `爆款${i + k + 1}：${h.text}`)
      .join('\n\n');
    // 审片样本只附在第一批发给模型：不重复占上下文，又能让观察里带上"用户亲手教的东西"
    if (i === 0 && editCorpus.block) batch = editCorpus.block + '\n\n' + batch;
    let out = null;
    for (let attempt = 0; attempt < 2 && !out; attempt++) {
      try {
        const r = await ollama.generate(EXTRACT_SYS, batch, {
          parseJson: true,
          think: false,
          temperature: 0.25,
          maxTokens: 1200,
          timeout: 300000,
        });
        const list = Array.isArray(r) ? r : (r && Array.isArray(r.observations) ? r.observations : null);
        if (list && list.length) {
          out = list.map((x) => clip(typeof x === 'string' ? x : (x.text || x.note || ''), 90)).filter(Boolean);
        }
      } catch (e) {
        console.warn(`[StyleGuide] 第 ${Math.floor(i / BATCH) + 1} 批学习失败:`, e.message);
      }
    }
    if (out) observations.push(...out);
    else console.warn(`[StyleGuide] 第 ${Math.floor(i / BATCH) + 1} 批没学到东西，跳过`);
  }
  if (!observations.length) throw new Error('模型没有产出任何风格观察（可能被其他任务占满或输出被截断）');

  const uniq = [...new Set(observations)].slice(0, 60);
  const MERGE_SYS =
    '你是短视频爆款总编。下面是从多条历史爆款里分别提炼的观察。请归纳成一份可执行的《历史爆款风格手册》，之后的选段/剪辑/起名都要照着它做。\n'
    + '只输出 JSON：{"summary":"一句话总纲(≤60字)","content_prefs":["选什么内容"],"structure":["开头/展开/收尾怎么做"],"hook_style":["开头钩子怎么说话"],"title_patterns":["标题怎么写：句式/口吻/长度/禁忌"],"duration_note":"时长规律","avoid":["明确不要什么"],"edit_prefs":["从用户审片删留/改标题里学到的偏好"],"checklist":["挑选片段时的判断清单"]}。\n'
    + '要求：每个数组 3-6 条，每条 10-35 字，具体、来自观察、不要模板话；必须贴合这些历史爆款的实际规律。';
  let finalObj = null;
  try {
    const r = await ollama.generate(MERGE_SYS, '历史爆款观察：\n' + uniq.map((x, i) => `${i + 1}. ${x}`).join('\n'), {
      parseJson: true,
      think: false,
      temperature: 0.3,
      maxTokens: 1600,
      timeout: 300000,
    });
    if (r && typeof r === 'object' && !Array.isArray(r)) finalObj = r;
  } catch (e) {
    console.warn('[StyleGuide] 归纳失败，用原始观察拼手册:', e.message);
  }

  const arr = (x) => (Array.isArray(x) ? x.map((v) => clip(v, 60)).filter(Boolean) : []);
  const lines = [];
  const o = finalObj || {};
  if (o.summary) lines.push(`总纲：${clip(o.summary, 90)}`);
  if (arr(o.content_prefs).length) lines.push('【选什么内容】' + arr(o.content_prefs).join('；'));
  if (arr(o.structure).length) lines.push('【结构节奏】' + arr(o.structure).join('；'));
  if (arr(o.hook_style).length) lines.push('【开头钩子】' + arr(o.hook_style).join('；'));
  if (arr(o.title_patterns).length) lines.push('【标题写法】' + arr(o.title_patterns).join('；'));
  if (o.duration_note) lines.push(`【时长规律】${clip(o.duration_note, 80)}`);
  if (arr(o.avoid).length) lines.push('【不要什么】' + arr(o.avoid).join('；'));
  if (arr(o.checklist).length) lines.push('【挑选清单】' + arr(o.checklist).join('；'));
  if (arr(o.edit_prefs).length) lines.push('【从审片学到的偏好】' + arr(o.edit_prefs).join('；'));
  if (editCorpus.block) {
    // 不管模型有没有归纳出 edit_prefs，用户亲手删留/改标题的事实都要留在手册里：
    // 这是最直接、最不会被模型编造的偏好，挑选时必须看得到。
    lines.push(editCorpus.block.split('\n').slice(1).join('\n').slice(0, 700));
  }
  if (lines.length < 2) lines.push('【原始观察】' + uniq.slice(0, 16).join('；'));

  const guide = {
    fingerprint: corpus.fingerprint,
    generatedAt: new Date().toISOString(),
    hitCount: corpus.hits.length,
    hitIds: corpus.hits.map((h) => h.id),
    // 审片样本数 + 学到的 review_edits 最大 id：状态接口据此算"还有几条新样本没学进去"
    editSampleCount: editCorpus.total,
    editMaxId: editMaxId(store).maxId,
    takeMs: Date.now() - t0,
    text: lines.join('\n'),
    raw: finalObj || null,
    observations: uniq.slice(0, 24),
    examples: collectStyleExemplars(store),
  };
  store.setStyleProfile(PROFILE_KEY, guide);
  console.log(`[StyleGuide] 已学习 ${guide.hitCount} 条历史爆款 + ${guide.editSampleCount} 条审片样本并更新手册（${guide.takeMs} ms，${guide.text.length} 字）`);
  return guide;
}

/**
 * 同一时刻只允许一次学习（2027-01-01）。
 * 以前重挑片段（同步 await）和审片后后台重学可能同时撞上，各自跑一遍 20~30 秒的本地模型，
 * 既抢显存又互相覆盖手册。改成按 store 复用同一个进行中的 Promise：后到的直接等前一个的结果。
 */
const _inflight = new WeakMap();

/** 手册是最新的就复用；缺失/过期时重新学（失败保留旧手册，不抛给调用方） */
export async function ensureStyleGuide(store, ollama, { force = false } = {}) {
  const cached = getStyleGuide(store);
  const fp = hitLibraryFingerprint(store);
  if (!force && cached && cached.fingerprint === fp) return cached;
  const running = _inflight.get(store);
  if (running) return running;
  const task = (async () => {
    try {
      return await learnStyleGuide(store, ollama, { force: !!force });
    } catch (e) {
      console.warn('[StyleGuide] 学习失败（保留旧手册）:', e.message);
      return cached || null;
    } finally {
      _inflight.delete(store);
    }
  })();
  _inflight.set(store, task);
  return task;
}

/** 当前是否有学习任务在跑（状态接口用） */
export function isStyleGuideLearning(store) {
  return _inflight.has(store);
}
