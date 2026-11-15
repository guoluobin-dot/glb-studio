/**
 * 措辞自动体检：从素材里认出"同一个词被听成好几种写法"，沉淀成更正建议
 * © 2026 郭洛斌
 *
 * ## 为什么不能只做"后缀前取 1~3 个字"
 * 实测一场 1772 句的直播，那样抽出 178 种"称谓"，绝大多数是句子碎片
 * （「同学说老师」「不要说老师」「如果说老师」——那是"说：老师，……"）。
 * 拿这种结果去自动改文案，等于批量制造新的错字。
 *
 * ## 真正靠得住的三个信号
 *   1. 姓氏锚点：词干必须是常见姓氏（祝/周/陈/汪…），才可能是人名；
 *   2. 同音混淆表：config/singing-terms.json 的 corrections 是老板手改的
 *      「错写法 → 正写法」样本，从中自动学出"哪些字互为同音混淆"
 *      （生↔声、因↔音、息↔习、鸣↔名…）。变体与正词只在混淆位上不同 → 几乎可以断定是听错；
 *   3. 人称语境框：「跟X老师」「买到X老师的课」「告诉X老师」这类位置必须是人，
 *      X 不是姓氏时（「这老师」）就是可疑，但也可能真是口语指代 → 只建议，不自动。
 *
 * ## 分级（这是本模块最重要的一条）
 *   auto   ：变体与锚点只差同音混淆位，且目标就是本场素材自己的 IP 名 —— 直接入库；
 *   review：其余一律只出建议，附次数与例句，一键采纳。
 * 把「周老师」「郑老师」这种"可能是另一位真人"的判定自动改掉，是不可接受的。
 */

const SUFFIXES = ['老师', '教练', '导师'];

/** 常见姓氏（覆盖普通话人口 95%+ 的单姓；复合姓名单独列） */
const SURNAMES = new Set(('王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏'
  + '魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤'
  + '祝倪舒尹温康施文')
  .split(''));
const COMPOUND_SURNAMES = ['欧阳', '司马', '上官', '诸葛', '东方', '皇甫', '尉迟', '公孙', '令狐', '慕容'];

/** 指示代词/口语高频词：出现在人名位置上很可疑，但也常常真是口语，绝不自动改 */
const GENERIC = new Set(['这', '那', '你', '我', '他', '她', '咱', '俺', '大家', '各位', '所有', '每个', '任何', '我们', '你们', '他们', '同学', '学生', '一位', '那个', '这个']);

/** 必须是人名的语境框（用于把「这老师」这类抓出来） */
const PERSON_FRAMES = ['跟', '跟着', '找', '找到', '买到', '买了', '告诉', '信任', '听', '听过', '预约', '问', '叫', '是', '成为', '要给', '认识'];

/** 不是人名的常见后缀搭配（助教老师/心理学老师是真的词，不能当错字） */
const ROLE_WORDS = ['助教', '助理', '班主任', '主讲', '心理', '心理学', '声乐', '音乐', '专业', '大学', '学院', '金牌', '指导'];

/**
 * 从 corrections 里学出同音混淆字对。
 * 只看等长的「错→正」对，逐位取差异字符，双向登记。
 * @param {Record<string,string>|Array<{from:string,to:string}>} corrections
 *        也可以直接传 hotwords 表（用户已确认的更正）：老板确认过一次的字对，
 *        就是这台机器认可的"这两个字在这个位置是同音混淆"，下次同类变体可以自动落地。
 * @returns {Map<string, Set<string>>}
 */
export function buildConfusables(corrections = {}) {
  const map = new Map();
  const add = (a, b) => {
    if (!map.has(a)) map.set(a, new Set());
    map.get(a).add(b);
  };
  const pairs = Array.isArray(corrections)
    ? (corrections || []).map((h) => [String(h?.from || ''), String(h?.to || '')])
    : Object.entries(corrections);
  for (const [wrong, right] of pairs) {
    const w = String(wrong || '');
    const r = String(right || '');
    if (!w || !r || w === r || w.length !== r.length) continue;
    for (let i = 0; i < w.length; i++) {
      if (w[i] !== r[i]) { add(w[i], r[i]); add(r[i], w[i]); }
    }
  }
  return map;
}

/** 两个词干是否"只在同音混淆位上不同"（长度相同，差异位全部成对可混淆） */
function differsOnlyByConfusables(a, b, conf) {
  if (!a || !b || a.length !== b.length || a === b) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    diff++;
    if (diff > 2) return false;
    const set = conf.get(a[i]);
    if (!set || !set.has(b[i])) return false;
  }
  return diff > 0;
}

/** 抽取称谓：词干必须是姓氏/复合姓，或落在人称语境框里 */
export function extractAppellations(sentences = []) {
  const tally = new Map();
  for (const raw of sentences) {
    const t = String(raw?.text ?? raw ?? '');
    if (!t) continue;
    for (const suf of SUFFIXES) {
      let from = 0;
      for (;;) {
        const at = t.indexOf(suf, from);
        if (at < 0) break;
        from = at + suf.length;
        /*
         * 词干只能按中文人名的形状取：复合姓（2 字）或单姓（1 字）。
         *
         * 以前是"后缀前取 2 字，不够再取 1 字"，结果 「常听祝老师」被记成
         * 「听祝老师」、「因为祝老师」被记成「为祝老师」—— 把句子上下文当成了名字，
         * 一场直播抽出 63 种"称谓"，其中绝大多数是这种碎片。
         * 收紧之后：2 字词干只认复合姓，其余一律看最后那一个字。
         */
        const w2 = t.slice(Math.max(0, at - 2), at);
        const c1 = t.slice(Math.max(0, at - 1), at);
        if (!/^[\u4e00-\u9fa5]+$/.test(c1)) continue;
        const frame = PERSON_FRAMES.some((f) => t.slice(Math.max(0, at - c1.length - f.length), at - c1.length) === f);
        let stem = '';
        if (COMPOUND_SURNAMES.includes(w2)) stem = w2;
        else if (SURNAMES.has(c1)) stem = c1;
        else if (GENERIC.has(c1) && frame) stem = c1;   // 「这老师」：不是姓，但站在人名的位置上
        else continue;
        if (ROLE_WORDS.some((r) => t.slice(Math.max(0, at - r.length - suf.length), at - suf.length) === r)) continue;
        const key = stem + suf;
        const cur = tally.get(key) || { stem, suffix: suf, token: key, count: 0, frameCount: 0, examples: [] };
        cur.count++;
        if (frame) cur.frameCount++;
        if (cur.examples.length < 2) cur.examples.push(t.slice(0, 46));
        tally.set(key, cur);
      }
    }
  }
  return [...tally.values()].sort((a, b) => b.count - a.count);
}

/**
 * 生成建议。
 * @param {Array} sentences 逐句稿（{text} 或字符串）
 * @param {Object} opts { anchors:[{stem,suffix,count}], ipName, confusables, existing:[{from,to}], minCount }
 */
export function suggestCorrections(sentences = [], opts = {}) {
  const conf = opts.confusables instanceof Map ? opts.confusables : buildConfusables(opts.confusables || {});
  // 老板确认过的"锚点字>变体字"对：只有它才允许把非姓氏变体自动落地
  const confirmed = new Set((opts.confirmedPairs || []).map((p) => String(p)));
  const found = extractAppellations(sentences);
  const byToken = new Map(found.map((f) => [f.token, f]));
  const anchors = (opts.anchors || []).length
    ? opts.anchors
    : found.slice(0, 3).map((f) => ({ stem: f.stem, suffix: f.suffix, count: f.count, auto: true }));
  const existing = new Set((opts.existing || []).map((h) => String(h.from || '')));
  const minCount = Number(opts.minCount || 1);
  const out = [];
  for (const cand of found) {
    if (existing.has(cand.token)) continue;
    if (cand.count < minCount) continue;
    let best = null;
    for (const a of anchors) {
      if (a.suffix !== cand.suffix || a.stem === cand.stem) continue;
      const anchorTok = a.stem + a.suffix;
      const anchorRec = byToken.get(anchorTok) || a;
      const anchorCount = Number(anchorRec.count || 0);
      if (anchorCount <= cand.count) continue; // 锚点必须明显更常见
      const dominance = anchorCount / (anchorCount + cand.count);
      let sim;
      let why;
      if (differsOnlyByConfusables(cand.stem, a.stem, conf)) { sim = 0.92; why = '与正名只差同音混淆位'; }
      else if (SURNAMES.has(cand.stem) && SURNAMES.has(a.stem)) { sim = 0.55; why = '另一个姓氏，可能是真人'; }
      else if (GENERIC.has(cand.stem) && cand.frameCount > 0) { sim = 0.62; why = '人称位置出现但不是姓氏，疑似听错'; }
      else if (cand.frameCount > 0) { sim = 0.5; why = '出现在必须是人名的语境里'; }
      else { sim = 0.3; why = '与正名不同'; }
      const conf0 = Math.min(0.95, sim * (0.55 + 0.45 * dominance));
      const score = conf0 * (anchorRec.auto ? 1 : 1.0);
      if (!best || score > best.confidence) {
        best = {
          from: cand.token,
          to: anchorTok,
          stem: cand.stem,
          suffix: cand.suffix,
          anchorStem: a.stem,
          count: cand.count,
          anchorCount: anchorCount,
          frameCount: cand.frameCount,
          confidence: Number(score.toFixed(3)),
          reason: why,
          examples: cand.examples,
        };
      }
    }
    if (!best) continue;
    /*
     * 自动入库只认最硬的一类，宁可漏不能错：
     *   目标必须是本场素材自己的 IP 名（改错了只影响这一位，作用域也跟着她走）；
     *   差异必须全部落在同音混淆位上；
     *   变体字干要么本身是姓氏，要么这个字对老板已经确认过一次。
     * 「另一个姓氏」（周/郑/马/张…）永远只给建议 —— 那很可能是真人，
     * 自动改掉等于把别人的名字写进她的稿子。
     */
    const ipStem = String(opts.ipName || '').replace(new RegExp('(' + SUFFIXES.join('|') + ')$'), '');
    const pairKey = best.anchorStem + '>' + best.stem;
    best.autoAccept = Boolean(
      opts.ipName
      && best.to === opts.ipName
      && best.reason === '与正名只差同音混淆位'
      && (SURNAMES.has(best.stem) || confirmed.has(pairKey))
      && SURNAMES.has(best.anchorStem)
      && best.count >= 1
      && best.anchorCount >= Number(opts.minAnchorCount || 8)
      && (!ipStem || best.anchorStem === ipStem || best.anchorStem.length === ipStem.length)
    );
    best.needsReview = !best.autoAccept;
    out.push(best);
  }
  return out.sort((a, b) => b.confidence - a.confidence || b.count - a.count);
}

/** 锚点：本场出现最多的称谓 + 记忆里的 IP 名 + 已有更正的目标词 */
export function buildAnchors(found = [], { ipName, existing = [], topN = 2 } = {}) {
  const set = new Map();
  for (const f of found.slice(0, topN)) set.set(f.token, { stem: f.stem, suffix: f.suffix, count: f.count, auto: true });
  const addNamed = (name) => {
    for (const suf of SUFFIXES) {
      if (!String(name || '').endsWith(suf)) continue;
      const stem = name.slice(0, -suf.length);
      if (!stem || set.has(name)) continue;
      set.set(name, { stem, suffix: suf, count: set.get(name)?.count || 0, auto: true });
    }
  };
  addNamed(ipName);
  for (const h of existing) addNamed(h.to);
  return [...set.values()];
}

export default { buildConfusables, extractAppellations, suggestCorrections, buildAnchors };
