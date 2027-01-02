/**
 * Clipper - 直播粗剪引擎
 *
 * Reads analyzed live stream segments, selects best combinations based on
 * learned hit video patterns, extracts golden 3-second hooks, and creates
 * clip projects ready for content generation.
 *
 * Workflow:
 * 1. Read live_segments for a live_video_id
 * 2. Score each segment by: theme match strength, hook quality, viral potential
 * 3. Select top segments (up to maxClipsPerLive)
 * 4. Extract hook candidates (first 3 seconds of each selected segment)
 * 5. Create clip_project with selected segments
 * 6. If uncertain, create user_queries and pause
 */

import { existsSync, mkdirSync, readFileSync } from 'fs';
import { join, dirname, basename } from 'path';
import { fileURLToPath } from 'url';
import { FFmpegHelper } from '../analyzer/ffmpeg-helper.js';
import { ASRHelper } from '../analyzer/asr-helper.js';
import { isInteractionSentence } from '../analyzer/sentence-cutter.js';
import { styleGuidePrompt, styleExemplarsPrompt } from '../memory/style-guide.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const HOOK_EXTRACT_PROMPT = `你是一位短视频爆款钩子评估专家。下面给你一段声乐教学直播切片「开头 3~5 秒的逐字稿原文」，请判断它作为短视频开场钩子的强弱，并给出改进建议。

评分标准（hook_quality，0~1 必须落在下列档位）：
- 0.85~1.0 强钩子：反常识观点 / 结果先亮出来 / 直接点名错误示范 / 强冲突或强好奇，第一句话就抓住人
- 0.60~0.84 有效钩子：有明确问题、痛点或利益点，但表达较平
- 0.35~0.59 平铺直叙：正常讲课开头，没有特别抓人的设计
- 0.00~0.34 无钩子：纯寒暄、招呼、过渡语、念标题，或完全不是讲内容

只输出严格 JSON（不要解释文字）：
{
  "has_hook": true | false,
  "hook_type": "question | shock_value | story | benefit | urgency | curiosity | none",
  "hook_quality": 0.0-1.0,
  "suggested_hook_text": "改写后更抓人的一句开场白（中文，可选）",
  "notes": "40 字以内中文点评"
}`;

const SEGMENT_SELECTION_PROMPT = `你是一位专为【声乐教学直播】剪爆款短片的资深剪辑师。下面给你一场直播的全部分段（每段含主题、摘要、钩子分、传播分），以及本主播历史爆款总结出的选段标准。请挑出最能组合成爆款短片的段。

选段硬规则（违反任何一条都算选错）：
1.【运营话术段一票否决】主要内容为 预约直播/点亮灯牌/加粉丝团/私我/扣1/刷礼物/加微信/挑战群/欢迎进直播间 的段，一律不选——这些是直播运营动作，不是观众想看的内容。
2.【教学主体优先】优先选有实操价值的段：现场示范、逐句教唱、学员纠错、技巧拆解（气息/混声/共鸣/关闭唱法/高音等）、成果对比。教学密度越高越优先。
3.【爆款开头】开头段必须有强钩子：反常识观点、成果先亮出来、学员翻车、一句话颠覆认知。
4.【完整可看】每条成片 = 强钩子开场 → 内容推进 → 自然收尾，段与段连着看不能断。
5.【宁缺毋滥】没有合格的段就少选，绝不允许拿运营段、寒暄段、水段凑数。
6.【时长】成片总时长以用户消息里的"时长硬约束"为准（随选题档位变化，不是固定 30-90 秒）。

输出严格 JSON（不要任何解释文字）：
{
  "selected_segment_ids": [1, 5, 8, 12],
  "reasoning": "简述选段策略",
  "uncertainties": [
    {
      "segment_id": 5,
      "question": "针对某段的确认问题",
      "options": ["选项A", "选项B"]
    }
  ],
  "confidence": 0.0-1.0
}`;

/**
 * 直播运营话术词表（段级过滤用）。
 * 按老板 2026-09-26 在 sentence-cutter.js 里定的口径分三档：
 *   hard  —— 导流交易型：预约下期 / 灯牌 / 粉丝团 / 刷礼物 / 私我 / 出片订单 / 挑战群 / 加微信 / 扣1
 *            命中一次就说明这段在"要东西"，直接剔除。
 *   soft  —— 需要看密度：连续要订单、催单发货这类，单独一句不算，扎堆才算。
 *   keep  —— 氛围型：点亮小红心 / 关注 / 点赞 / 评论 / 转发 / 收藏。
 *            老板明确要留——直播间人设和真实感靠它们，不能一刀切。
 */
const OP_HARD = ['预约', '灯牌', '粉丝团', '刷礼物', '刷个礼物', '礼物刷起来', '礼物走起来',
  '扣1', '扣个1', '打个1', '私我', '私信我', '加我微信', '加微信',
  '出品订单', '出片订单', '挑战群', '七天挑战', '小黄车', '下单', '发货'];
const OP_SOFT = ['导购', '优惠券', '限时', '名额有限', '今天仅此一次', '原价', '秒杀'];
/*
 * 【2026-10-05 口径变更，老板明确要求】
 *
 * 原来这里是 OP_KEEP = ['点亮小红心','点点关注','点个赞','收藏','转发','评论区']，
 * 理由是"直播间人设和真实感靠互动氛围撑着，不能一刀切"。
 * **老板现在明确要求：这些必须剪掉。**
 *
 * 所以互动引导话术从"保留"改为"剔除"。保留列表保留为空 —— 需要留的话
 * 往 data/clip-rules.json 的 keepPhrases 里加，不用改代码。
 */
const OP_KEEP = [];
// 句级额外剔除项（sentence-cutter 的历史词表里有、段级表没有的）：
// 无教学信息的寒暄与开场白。
const OP_SENTENCE_EXTRA = ['进直播间', '欢迎来到直播间', '欢迎新来的', '欢迎刚来的'];

/**
 * 剔除规则（可编辑）——读 data/clip-rules.json。
 *
 * 为什么做成文件而不是写死在代码里：
 * 每个老师的直播话术都不一样，"双击屏幕"在别的直播间叫"点一下右边的love"。
 * 写死在代码里就得改代码重新打包；而这只是一串词，放文件里最省事：
 * 用户自己改 → 下次出粗剪就生效。
 *
 * 文件缺失/写坏都必须**退回内置默认**，不能让粗剪整个挂掉 ——
 * 这条链路是出片的必经步骤。
 */
/**
 * 口水词（嗯/啊/哦/呃…）剔除 —— 默认口径。
 *
 * 思路（人话版见 docs/粗剪经验-口水词与呼吸感.md，规则也在 data/clip-rules.json 的 filler 里）：
 *   ① 只切"独立成词"的单个语气字，而且要短（≤maxFillerMs、不快过周边语速的 maxRate 倍）。
 *      拖长的、唱的、笑的，一律不碰 —— 声乐直播间里「啊/哦/呜」常常是示范音本身。
 *      （试过"紧挨长音的语气词也不剪"，但长音字常把句尾停顿算进时长，误保护太多，放弃。）
 *   ② 带问号/感叹号的语气词（"什么呀？""啊！"）是句子的一部分，不剪。
 *   ③ 同字连串（"嗯嗯""哈哈哈哈"）：带保护的整串留；短促连说只留第一个（应答的语气还在）。
 *   ④ 呼吸感：柔和的语气词（啊/哦/哎/唉/诶…）每 keepOneEveryMs 至少留一处，不把话说成机关枪。
 *      纯粹的迟疑词（嗯/呃/额/唔）不占呼吸名额，见到就剪（除非被①②③保护）。
 *   ⑤ 一段里最多剪掉 maxRemoveRatio 的语音时长；剪完不够 minKeepAfterMs 就整段不剪（退回原样，不丢段）。
 */
const DEFAULT_FILLER_RULES = {
  enabled: true,
  hesitation: ['嗯', '呃', '额', '唔', '呣'],
  interjection: ['啊', '哦', '噢', '喔', '哎', '唉', '诶', '呀', '呐'],
  keepAlways: ['哈', '嘿', '哼', '嚯', '哇', '哟', '嘛', '啦', '吧', '呢', '吗', '呗', '咯', '喽'],
  maxFillerMs: 520,
  maxRate: 3.0,
  minFillerMs: 70,
  padMs: 40,
  keepOneEveryMs: 20000,
  maxRemoveRatio: 0.12,
  minKeepAfterMs: 6000
};

/** 逐字稿词槽里的标点/空白：剥掉后剩下的才算"字"（"啊，" → "啊"） */
const FILLER_PUNCT_RE = /[，。！？、；：…,.!?;:—\-~～“”"'‘’（）()《》【】\[\]\s]/g;

const DEFAULT_CLIP_RULES = {
  enabled: true,
  dropPhrases: [...OP_HARD, ...OP_SENTENCE_EXTRA],
  greetingPatterns: [],
  keepPhrases: OP_KEEP,
  requireNoTeachingSignalForGreeting: true,
  minKeepAfterCutMs: 8000,
  filler: { ...DEFAULT_FILLER_RULES }
};

let _clipRulesCache = null;
/** @returns {typeof DEFAULT_CLIP_RULES} */
function loadClipRules() {
  if (_clipRulesCache) return _clipRulesCache;
  const r = { ...DEFAULT_CLIP_RULES };
  try {
    const p = join(__dirname, '..', '..', 'data', 'clip-rules.json');
    if (existsSync(p)) {
      const raw = JSON.parse(readFileSync(p, 'utf-8'));
      const str = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()) : null);
      if (typeof raw.enabled === 'boolean') r.enabled = raw.enabled;
      /*
       * 剔除词 = 内置默认 + 文件里加的，**取并集而不是覆盖**。
       *
       * 原来这里是"文件里有就用文件里的"，于是用户往 dropPhrases 里加一句话词，
       * 内置的 `私我 / 预约 / 加微信 / 小黄车` 就**全丢了** —— 防护网被自己拆掉。
       * 而且这个坑很难发现：用户只是加了个词，导流话术就悄悄不剪了。
       *
       * 合并之后：内置那套始终兜底，用户只管往上加。
       * 要删某个内置词仍需改这里，但那是少数情况，且有注释标着。
       */
      r.dropPhrases = [...new Set([...r.dropPhrases, ...(str(raw.dropPhrases) || [])])];
      r.greetingPatterns = [...new Set([...(str(raw.greetingPatterns) || [])])];
      // keepPhrases 允许显式给空数组（那就是"什么都不留"），所以不合并
      if (Array.isArray(raw.keepPhrases)) r.keepPhrases = raw.keepPhrases.filter((x) => typeof x === 'string');
      if (typeof raw.requireNoTeachingSignalForGreeting === 'boolean') {
        r.requireNoTeachingSignalForGreeting = raw.requireNoTeachingSignalForGreeting;
      }
      if (Number(raw.minKeepAfterCutMs) > 0) r.minKeepAfterCutMs = Number(raw.minKeepAfterCutMs);
      /*
       * 口水词规则：词表取并集（内置兜底 + 文件里加的），数值项在文件里给了合法值就覆盖。
       * 文件里没有 filler 这一段时保持内置默认，老规则文件不用改也能用。
       */
      const rf = raw.filler && typeof raw.filler === 'object' ? raw.filler : null;
      if (rf) {
        const fl = { ...r.filler };
        if (typeof rf.enabled === 'boolean') fl.enabled = rf.enabled;
        for (const k of ['hesitation', 'interjection', 'keepAlways']) {
          const add = str(rf[k]);
          if (add && add.length) fl[k] = [...new Set([...fl[k], ...add])];
        }
        for (const k of Object.keys(DEFAULT_FILLER_RULES)) {
          if (typeof DEFAULT_FILLER_RULES[k] !== 'number') continue;
          if (rf[k] === undefined || rf[k] === null || rf[k] === '') continue;
          const v = Number(rf[k]);
          if (Number.isFinite(v) && v >= 0) fl[k] = v;
        }
        r.filler = fl;
      }
    }
  } catch (err) {
    console.warn(`[Clipper] clip-rules.json 读取失败，用内置默认规则：${err.message}`);
  }
  _clipRulesCache = r;
  return r;
}

/** 供测试/接口读取当前生效的规则 */
export function getClipRules() {
  return { ...loadClipRules() };
}

/** 热词式刷新：用户在界面上改了规则后调用，不必重启进程 */
export function reloadClipRules() {
  _clipRulesCache = null;
  return loadClipRules();
}

/** 反爬变体：主播常把敏感词拆开念（"私\我\开\出\品\订\单"），剥离分隔符后再匹配 */
function normalizeVariant(text) {
  return String(text || '').replace(/[\\/|·・\s]/g, '');
}

/**
 * 教学信号词（确定性识别，不靠 LLM 猜）。
 * 来自 data/clip-standard.json 的 teaching_signals——那份标准是 DeepSeek 从你的爆款里
 * 学出来的，写得很准；缺的是"代码里没用"。这里把它落成规则：
 * 命中越多 = 这段实操密度越高，越该优先选。
 */
const TEACHING_SIGNALS = [
  { name: '指令+示范', re: /(看着我|看这里|听一下|来一遍|再来一遍|往下听|跟我唱|跟着我|来试试|你听)/, w: 1 },
  { name: '纠错对比', re: /(不对|错了|你这是在|这是错的|很多人|误区|别再|而不是)/, w: 1 },
  { name: '逐字拆解', re: /(这个字|字头|字腹|字尾|前鼻音|后鼻音|开口音|闭口音|翘舌|平舌|归韵|咬字|吐字)/, w: 1.2 },
  { name: '生活类比', re: /(就像|像.{0,6}一样|打个比方|想象一下|打喷嚏|走路|穿衣服)/, w: 0.8 },
  { name: '跟练步骤', re: /(第一步|第二步|第三步|来三组|每天十组|十组到二十组|再来一次)/, w: 1 },
  { name: '歌曲示范', re: /(《[^》]{2,12}》)/, w: 0.6 },
  { name: '体感引导', re: /(手放在|放在鼻|放在你的|感受.{0,4}振动|感觉到|笑肌|抬起来|撑开)/, w: 1 },
  { name: '口诀总结', re: /(记住一句话|总结|口诀|公式|记住.{0,6}就|咬住.{0,4}拉开)/, w: 0.9 },
  { name: '声乐术语', re: /(混声|声带|关闭唱法|共鸣|气息|假声|真声|头声|咽音|横膈膜|哼鸣|鼻咽腔|位置|关闭)/, w: 1.1 },
];

/**
 * 成片时长档位（秒）。
 * 为什么要有档位：以前提示词里写死「每条 30-90 秒」，而 targetClipDurationMs 定义了从不使用，
 * 结果成片多长完全取决于模型心情。老板的爆款素材本身横跨 0.8~15 分钟四个量级，
 * 一刀切的平均数没有意义——时长必须由「这条片讲多大的选题」决定。
 * 档位值来自老板 15 条爆款实测时长的自然分布：
 *   0.8~0.9 分 / 3.7~4.4 分 / 6.3~8.8 分 / 11~15 分。
 */
const DURATION_PRESETS = {
  point:   { target: 50,  min: 30,  max: 90,   label: '单条成片' },
  compare: { target: 240, min: 180, max: 300,  label: '课程+对比' },
  song:    { target: 480, min: 360, max: 600,  label: '完整课程' },
  lesson:  { target: 780, min: 660, max: 960,  label: '长公开课' },
};

export class Clipper {
  constructor(ollama, store, config) {
    this.ollama = ollama;
    this.store = store;
    this.config = config;
    this.ffmpeg = new FFmpegHelper();
    this.maxClips = config.clipper?.maxClipsPerLive || 10;
    this.minHookQuality = config.clipper?.minHookQuality || 0.6;
    this.targetDuration = config.clipper?.targetClipDurationMs || 60000;
    this.draftDir = config.output?.draftDir || join(__dirname, '..', '..', 'output', 'draft');
    this.duration = this._resolveDurationProfile(config);
  }

  /**
   * 解析成片时长画像。优先级：显式秒数 > 档位 > 默认 point。
   * 允许 opts 覆盖（看板可按当次选题临时改，不落配置）。
   * @returns {{target:number,min:number,max:number,label:string,source:string}}
   */
  _resolveDurationProfile(config = this.config, opts = {}) {
    const c = config?.clipper || {};
    const n = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
    const explicit = n(opts.targetClipDurationSec ?? c.targetClipDurationSec);
    const presetKey = String(opts.durationPreset ?? c.durationPreset ?? 'point').toLowerCase();
    const preset = DURATION_PRESETS[presetKey] || DURATION_PRESETS.point;
    const target = explicit ?? preset.target;
    // 单段上下限：显式配置最优先。
    // 用档位时按 target 推导再被档位边界兜住（保证 point 档不会冒出 5 分钟的段）；
    // 显式指定秒数时围绕 target 推导（0.6~1.25 倍），此时档位边界反而会把区间撑得太宽。
    const min = n(c.clipDurationMinSec)
      ?? (explicit != null ? Math.round(target * 0.6) : Math.round(Math.min(preset.min, target * 0.6)));
    const max = n(c.clipDurationMaxSec)
      ?? (explicit != null ? Math.round(target * 1.25) : Math.round(Math.max(preset.max, target * 1.25)));
    return {
      target,
      min,
      max,
      label: preset.label,
      presetKey,
      source: explicit ? '显式秒数' : `档位 ${presetKey}`,
    };
  }

  /**
   * Create a clip project from an analyzed live video.
   * @param {number} liveVideoId
   * @param {Object} opts - { feedback: string[] (用户历史意见，必须遵守), excludeSegmentIds: number[] }
   * @returns {Promise<{projectId: number, segments: Array, pendingQueries: Array}>}
   */
  async createProject(liveVideoId, opts = {}) {
    const liveVideo = this.store.getLiveVideoById?.(liveVideoId) || this.store.getVideoById?.(liveVideoId);
    if (!liveVideo) {
      throw new Error(`Live video not found: ${liveVideoId}`);
    }

    const videoName = basename(liveVideo.video_path || '');
    console.log(`[Clipper] Creating project for live video: ${videoName}`);

    // 2026-09-30 用户已在界面上明确勾选片段时,直接用它的选段建工程。
    //
    // 为什么必须短路:下面的自动选段会做"逐句剔除运营话术",一旦判空
    // 就直接 throw。而用户的勾选恰恰说明"这几段我要",让模型再否决一次
    // 既不合理也拦死了整条流程(表现:界面选好了,出片永远失败)。
    if (Array.isArray(opts.presetSegments) && opts.presetSegments.length) {
      const videoPath = liveVideo.video_path;

      // 用户勾选路径也要支持"爆款开头前置"。
      // 不加的话,只有自动选段那条路有前置,用户手动挑反而没有 —— 行为不一致。
      const allSegs = this.store.getLiveSegmentsByVideo(liveVideoId) || [];
      const openingPlan = this._planViralOpening({
        allSegments: allSegs,
        picked: [],
        ruleText: opts.openingText || '',
        forcedSegmentId: opts.forcedOpeningSegmentId ?? null,
        enabled: opts.viralOpening !== false,
        maxSeconds: Number(opts.viralOpeningSeconds) || 15
      });

      const toRow = (s, role) => ({
        segmentId: s.id || s.segment_index,
        startMs: Number(s.startMs ?? s.start_ms ?? 0),
        endMs: Number(s.endMs ?? s.end_ms ?? 0),
        themeName: s.theme_name || s.themeName || '',
        role,
        hookQuality: Number(s.hook_quality ?? s.hookQuality ?? 0.5),
        cuts: Array.isArray(s.cuts) ? s.cuts : undefined,
        viralOpening: Boolean(s._viralOpening)
      });

      /*
       * 丢掉零长/反向段。
       *
       * 保留：presetSegments 这条路还有别的调用方（/pipeline/clip 的用户勾选路径），
       * 不只是已删除的打回重建。而 ffmpeg 切零长段会出黑帧，
       * 所以这个防护对所有 presetSegments 调用方都成立，不是打回专属。
       */
      const usable = opts.presetSegments.filter((s) => {
        const a = Number(s.startMs ?? s.start_ms ?? 0);
        const b = Number(s.endMs ?? s.end_ms ?? 0);
        if (b > a) return true;
        console.log(`[Clipper] 丢弃零长段 #${s.id ?? s.segment_index}（${a}~${b}）`);
        return false;
      });

      const selected = usable.map((s) => toRow(s, s.role || 'body'));
      if (!selected.length) {
        throw new Error('所选段落全是零长段（起止时间相同），没有可以剪出来的内容。请重新分析这场直播再出一次粗剪。');
      }
      if (openingPlan.prepend) {
        selected.unshift(toRow(openingPlan.prepend, 'hook'));
        console.log(
          `[Clipper] 爆款开头前置：${openingPlan.reason} → Segment ${openingPlan.prepend.id ?? openingPlan.prepend.segment_index}（${openingPlan.takenSec}s）`
        );
      } else if (openingPlan.enabled) {
        console.log(`[Clipper] 爆款开头前置：未找到合适的开头（${openingPlan.reason}）`);
      }

      // 2026-09-30 按目标时长裁剪。
      //
      // 不加这一步,presetSegments 路径会完全跳过 _trimToTargetDuration,
      // 于是"50 秒档"和"8 分钟档"产出完全一样的内容 ——
      // 多版本就退化成了"同一个文件复制三份",用户挑不出任何区别。
      // 片头段永远保留(它是用户要的开头),只裁正文。
      if (opts.durationPreset || opts.targetClipDurationSec) {
        const dur = this._resolveDurationProfile(this.config, opts);
        const hookIdx = selected.findIndex((s) => s.role === 'hook');
        const hookId = hookIdx >= 0 ? selected[hookIdx].segmentId : null;
        // 补段池 = 全场里还没被选中的段。
        // 传空数组的话,"时长不足自动补足"永远不生效 ——
        // 8 分钟档却只出 4 分钟内容,用户看到的是"多版本其实没区别"。
        const chosenIds = new Set(selected.map((s) => s.segmentId));
        const pool = (allSegs || [])
          .filter((s) => !chosenIds.has(s.id ?? s.segment_index))
          .map((s) => ({ ...s, startMs: Number(s.start_ms ?? 0), endMs: Number(s.end_ms ?? 0) }));

        const before = selected.length;
        this._trimToTargetDuration(selected, dur, { forcedHookId: hookId, pool });
        // 裁完开头段被误删就补回来(它不计入时长预算)
        if (hookIdx >= 0 && !selected.some((s) => s.role === 'hook')) {
          const hook = opts.presetSegments.find((s) => openingPlan.prepend && s.id === openingPlan.prepend.id);
          if (hook) selected.unshift(toRow(openingPlan.prepend, 'hook'));
        }
        if (selected.length !== before) {
          console.log(`[Clipper] 多版本时长裁剪 ${dur.label}(${dur.target}s)：${before} 段 → ${selected.length} 段`);
        }
      }

      // 2027-01-02：口水词剔除（嗯/啊/哦…）。桌面端出片时把带词级时间戳的逐句稿一起传来，
      // 这里按"保留呼吸感"的口径把纯语气词从每段里抠掉，结果直接写进 seg.cuts ——
      // 粗剪切片、粗剪成片、成片字幕就都跟着少这几个字。没有逐句稿（旧调用方）就跳过。
      this._applyFillerCuts(selected, opts.transcript, '勾选片');

      const draftDir = join(this.config.output?.draftDir || '', `project_pending`);
      mkdirSync(draftDir, { recursive: true });
      const projectId = this.store.createClipProject({
        liveVideoId,
        projectName: `Clip_${videoName}_${Date.now()}`,
        status: 'clipping',
        selectedSegments: selected
      });
      // 真实输出目录按 projectId 定,跟自动路径保持一致
      const dir = join(this.config.output?.draftDir || '', `project_${projectId}`);
      mkdirSync(dir, { recursive: true });
      try {
        this.store.db
          .prepare('UPDATE clip_projects SET output_path = ? WHERE id = ?')
          .run(dir, projectId);
      } catch { /* output_path 可后续补,不影响渲染 */ }
      console.log(`[Clipper] Project ${projectId} created from ${selected.length} segments (auto-select skipped, video=${videoPath})`);
      return { projectId, pendingQueries: [], usedUserSelection: true, viralOpening: openingPlan.prepend ? openingPlan.reason : null };
    }

    // 成片时长档位：opts 可临时覆盖（看板按当次选题改），不落配置文件。
    // 2026-09-28：以前提示词写死 30-90 秒且 targetClipDurationMs 从不生效，
    // 成片多长全看模型心情。现在目标时长一路贯穿到选段提示词和最终裁剪。
    const duration = this._resolveDurationProfile(this.config, opts);
    console.log(`[Clipper] 成片时长目标 ${duration.target}s（${duration.label} · ${duration.source}），单段 ${duration.min}-${duration.max}s`);

    // Read all segments for this live video
    let segments = this.store.getLiveSegmentsByVideo(liveVideoId);
    if (!segments || segments.length === 0) {
      throw new Error(`该直播还没有可用分段（转写可能为空或主题分析失败），请先点“重新分析”，成功出现分段数后再粗剪`);
    }

    /*
     * 剔除用户明确不要的段。
     *
     * 保留：打回重剪链路已下线，opts.excludeSegmentIds 现在没有新的调用方了
     * （曾由 recut 分支传入）。但 _rejectedSegmentIds 读的是 review_feedback 里
     * 历史写入的 segment_ids，库里已有数据还在，这层剔除仍然有意义；
     * 删掉会让历史上被打回的段重新被选进来。故整段保留。
     */
    const exclude = new Set([...(opts.excludeSegmentIds || []), ...this._rejectedSegmentIds(liveVideoId)]);
    if (exclude.size > 0) {
      const before = segments.length;
      segments = segments.filter(s => !exclude.has(s.id));
      console.log(`[Clipper] Excluded ${before - segments.length} user-rejected segments`);
    }
    // 运营话术段一票否决：整段以预约/灯牌/粉丝团/私我/扣1/挑战群等运营引导为主的直接剔除。
    // 2026-09-27 修：原来过滤只读 seg.summary（字段名笔误，DB 里叫 transcript_summary），
    // 等于这层保护从来没生效过；现在按时间窗把逐字稿原文切到每段上做真实判定。
    const segTexts = await this._loadSegmentFullTexts(liveVideo, segments);
    const opDropped = [];
    {
      const opBefore = segments.length;
      segments = segments.filter((s) => {
        const t = segTexts.get(s.id) || '';
        const drop = this._isOperationHeavySegment(s, t);
        if (drop) opDropped.push({ id: s.id, theme: s.theme_name || '(无主题)' });
        return !drop;
      });
      console.log(`[Clipper] 运营话术段过滤：剔除 ${opBefore - segments.length} 段` +
        (opDropped.length ? ` → ${opDropped.slice(0, 5).map((d) => `#${d.id}《${String(d.theme).slice(0, 14)}》`).join('、')}${opDropped.length > 5 ? ` 等 ${opDropped.length} 段` : ''}` : ''));
    }
    if (segments.length === 0) {
      throw new Error('所有分段都被你的历史意见排除了，换个直播或放宽要求再试');
    }

    // 教学密度：把"这段有多少实操"变成确定性的分，喂给选段模型。
    // 以前模型只能看到主题名（还常常是"待分类"）+ 摘要，等于凭感觉猜，
    // 这就是"为什么选不出有教学价值的内容"——它没有可判断的依据。
    let teachRank = [];
    {
      const scored = segments.map((s) => {
        // 逐字稿缺失（历史素材 asr_path 为空）时退回摘要：以前固定传空串，
        // 整场 teaching 全是 0，提示词里每段都变成【教学稀薄/慎选】，
        // 教学密度这个最重要的筛选信号直接失效。摘要里也有术语/教学词，能起到弱信号作用。
        const fullText = segTexts.get(s.id) || '';
        const r = this._scoreTeachingSignals(fullText || String(s.transcript_summary || ''));
        return { id: s.id, theme: s.theme_name || '(无主题)', ...r };
      });
      teachRank = scored.sort((a, b) => b.score - a.score).slice(0, 5);
      // 得分挂回原对象，供 _llmSelectSegments 用
      const byId = new Map(scored.map((x) => [x.id, x]));
      for (const s of segments) {
        const r = byId.get(s.id);
        s._teachingScore = r ? r.score : 0;
        s._teachingHits = r ? r.hits : [];
      }
      console.log(`[Clipper] 教学密度 TOP5：${teachRank.map((t) => `#${t.id}《${String(t.theme).slice(0, 12)}》${t.score}`).join('  ')}`);
    }

    // 用户历史意见（本场 + 全局经验），LLM 选择时必须遵守
    const pastFeedback = this.store.getFeedbackByLive?.(liveVideoId, 10) || [];
    const lessons = this.store.getReviewLessons?.() || [];
    const feedbackBlock = [...pastFeedback.map(f => f.comment), ...(opts.feedback || [])]
      .filter(Boolean).slice(-8);
    console.log(`[Clipper] ${segments.length} segments available`);

    // ★ 记忆硬约束：从历史评审意见里解析"指定开头《…》"，在全场分段中定位对应时间点，
    // 强制作为成片第一段。原实现只把这类意见拼进提示词当"建议"，模型完全可以忽略，
    // 结果就是"用户明确指定了开头，成片开头仍是随机段"。
    const openingRule = this._resolveOpeningRule(liveVideoId, feedbackBlock, lessons);
    const forcedSeg = openingRule.text ? this._locateOpeningSegment(segments, openingRule.text) : null;
    const forcedSegId = forcedSeg ? (forcedSeg.id ?? forcedSeg.segment_index) : null;
    if (openingRule.text) {
      console.log(`[Clipper] 记忆指定开头《${openingRule.text}》→ ${forcedSeg ? `已定位 Segment ${forcedSegId}（${Math.round((forcedSeg.start_ms || 0) / 1000)}s）` : '本场分段未定位到，降级为提示词约束'}`);
    }

    // Score and select segments
    const scoredSegments = this._scoreSegments(segments, { forcedSegmentId: forcedSegId });
    console.log(`[Clipper] Segments scored, top score: ${scoredSegments[0]?.compositeScore?.toFixed(2) || 'N/A'}`);

    // 2026-09-26（需求③）：弃段教训参与挑选——老板在审阅台"不选"过的内容，
    // 再次出现时（按《标题》或弃段正文关键词匹配 transcript_summary）直接降权，
    // 让"一切文本逻辑结构学习爆款记忆"里的弃段偏好真正生效。
    try {
      const lessons = (this.store.getReviewLessons?.() || []).map(l => l.text || '');
      const kws = [];
      for (const t of lessons) {
        if (!t.includes('不要') && !t.includes('弃段') && !t.includes('打回')) continue;
        const body = t.match(/——\s*"(.+?)"/); if (body) kws.push(body[1].slice(0, 14));
        const title = t.match(/《(.+?)》/); if (title) kws.push(title[1].slice(0, 14));
      }
      if (kws.length) {
        let demoted = 0;
        for (const seg of scoredSegments) {
          const hay = String(seg.transcript_summary || '') + String(seg.theme_name || '');
          if (kws.some(k => k && hay.includes(k))) { seg.compositeScore = (seg.compositeScore || 0) * 0.5; demoted++; }
        }
        if (demoted) console.log(`[Clipper] 弃段教训降权 ${demoted} 段（关键词 ${kws.length} 个）`);
      }
    } catch (err) { console.warn('[Clipper] 弃段教训降权失败（不阻塞）:', err.message); }


    // Use LLM to help with selection if we have enough segments
    let selectedIds = [];
    let uncertainties = [];
    let selectionConfidence = 0.8;

    // 记忆信号判定：有主题命中、或有历史评审意见/经验、或已定位到"指定开头"时，
    // 都应让 LLM 参与选段。原实现只认 themeMatch>0 —— 于是"用户明明给了意见、
    // 但该场主题没命中爆款库"的情况下会直接跳过 LLM，用户意见被无声丢弃。
    const hasMemorySignal = scoredSegments.some(s => (s.maxThemeSim || 0) > 0.05)
      || feedbackBlock.length > 0
      || lessons.length > 0
      || forcedSegId != null;
    if (!hasMemorySignal) {
      console.log('[Clipper] No memory match signal, skipping LLM selection (heuristic only, low confidence)');
      selectedIds = this._heuristicSelect(scoredSegments);
      selectionConfidence = 0.45;
    } else if (segments.length > 3 && this.ollama) {
      try {
        // 2026-12-29 候选预筛：长直播 250+ 段全量进提示词约 22k tokens，本地 8K 上下文装不下，
        // Ollama 直接 400（exceeds the available context size），被 catch 后静默退化成启发式。
        const llmCandidates = this._prescreenForLlm(scoredSegments, { forcedSegmentId: forcedSegId });
        if (llmCandidates.length < scoredSegments.length) {
          console.log(`[Clipper] LLM 选段候选预筛：${scoredSegments.length} → ${llmCandidates.length} 段（控制上下文长度）`);
        }
        const llmResult = await this._llmSelectSegments(llmCandidates, {
          feedbackBlock,
          lessons,
          forcedSegmentId: forcedSegId,
          openingText: openingRule.text || '',
          duration
        });
        selectedIds = this._mapSelectedIds(llmResult.selected_segment_ids, segments, llmCandidates);
        uncertainties = llmResult.uncertainties || [];
        selectionConfidence = llmResult.confidence || 0.8;
        console.log(`[Clipper] LLM selected ${selectedIds.length} segments, confidence: ${selectionConfidence}`);
      } catch (err) {
        console.warn(`[Clipper] LLM selection failed: ${err.message}, falling back to heuristic`);
        selectedIds = this._heuristicSelect(scoredSegments);
      }
    } else {
      selectedIds = this._heuristicSelect(scoredSegments);
    }
    // LLM 实在没选中（或返回的全是无效 id）时回退到启发式，保证永远有片可剪
    if (selectedIds.length === 0) {
      console.warn('[Clipper] LLM selection empty/invalid, falling back to heuristic');
      selectedIds = this._heuristicSelect(scoredSegments);
    }

    // ★ 记忆兜底：不管 LLM 有没有听话，记忆里指定的开头段必须入选（记忆不能被模型覆盖）
    if (forcedSegId != null && !selectedIds.includes(forcedSegId) && segments.some(s => (s.id ?? s.segment_index) === forcedSegId)) {
      console.warn(`[Clipper] LLM 未选中指定开头段 ${forcedSegId}，按记忆硬约束强制加入`);
      selectedIds = [forcedSegId, ...selectedIds.filter(id => id !== forcedSegId)].slice(0, this.maxClips);
    }

    // Get selected segment objects
    const picked = segments.filter(s => selectedIds.includes(s.id || s.segment_index));
    console.log(`[Clipper] Selected ${picked.length} segments`);

    // ★ 爆款开头前置（2026-09-30）
    //
    // 需求原话:"指定开头要能找到并前置"。现在只有 forcedHookId 一条路,
    // 而它依赖"评审意见里恰好写了这句",没写就退化成"选中的段里钩子最强的当开头" ——
    // 那不是前置,那只是排序。
    //
    // 真正要做的事:从全场(含未选中的段)里挑出最适合做爆款开头的那一段,
    // 剪到指定长度,前置到成片最前面。挑不到就用用户指定的,再挑不到就不前置。
    const openingPlan = this._planViralOpening({
      allSegments: segments,
      scored: scoredSegments,
      picked,
      ruleText: openingRule.text,
      forcedSegmentId: forcedSegId,
      enabled: opts.viralOpening !== false,
      maxSeconds: Number(opts.viralOpeningSeconds) || 15
    });
    if (openingPlan.prepend) {
      picked.unshift(openingPlan.prepend);
      console.log(
        `[Clipper] 爆款开头前置：${openingPlan.reason} → Segment ${openingPlan.prepend.id ?? openingPlan.prepend.segment_index}` +
          `（${Math.round(openingPlan.prepend.start_ms / 1000)}s 处，取 ${openingPlan.takenSec}s）`
      );
    } else if (openingPlan.enabled) {
      console.log(`[Clipper] 爆款开头前置：未找到合适的开头（${openingPlan.reason}），按原顺序出片`);
    }

    // 角色分配 + 成片排序：hook 开头（记忆指定的开头优先，其次钩子最强）→ 正文按时间 → closer 收尾
    const selectedSegments = this._assignRoles(picked, { forcedHookId: forcedSegId });
    console.log(`[Clipper] Order: ${selectedSegments.map(s => `${s.role}:${s.theme_name}`).join(' → ')}`);

    // 2026-09-27（老板指令①：逐字逐句剔除）——把每段按逐句稿拆开，运营互动句
    //（预约/灯牌/粉丝团/私我/扣1/挑战群/进直播间…）整句剔除，剩下的连续内容合并成子区间存进 seg.cuts。
    //
    // 二次修（同日）：旧实现在"剔完剩不到 40% 时整段原样保留"，等于那段运营话术
    // 原封不动进了成片——这正是"预约直播/点亮灯牌总被选上"的漏网路径。
    // 按老板口径改成：能剔多少剔多少，剔完不够最短时长就把这段判为不可用，
    // 而不是退回带脏话术的原段。宁缺毋滥。
    let rejectedBySentence = [];
    try {
      let sentences = [];
      const asrPath = liveVideo.asr_path;
      if (asrPath && existsSync(asrPath)) {
        const j = JSON.parse(readFileSync(asrPath, 'utf-8'));
        const list = Array.isArray(j) ? j : (j.segments || []);
        sentences = list.map(s => ({ st: Number(s.start_ms ?? s.start ?? 0), en: Number(s.end_ms ?? s.end ?? 0), text: String(s.text || s.word || '') }))
          .filter(x => x.en > x.st && x.text);
      }
      if (sentences.length) {
        let cutSegs = 0;
        let totalDropped = 0;
        for (const seg of selectedSegments) {
          // 字段兼容：自动选段路径的行是 live_segments 原始行（start_ms/end_ms），
          // 手动勾选/爆款开头前置的对象是 startMs/endMs —— 只读 startMs 时 undefined 会让
          // _planCutsWithoutOps 直接判 null，把全部选中段当成"剔完无内容"移出成片（338 全场失败即此）。
          const segSt = Number(seg.startMs ?? seg.start_ms ?? 0);
          const segEn = Number(seg.endMs ?? seg.end_ms ?? 0);
          const plan = this._planCutsWithoutOps(sentences, segSt, segEn);
          if (!plan) {
            rejectedBySentence.push({ id: seg.id, theme: seg.theme_name || '(无主题)', reason: '剔完运营话术后干净内容不足' });
            continue;
          }
          if (plan.droppedMs > 0) {
            seg.cuts = plan.cuts;
            cutSegs++;
            totalDropped += plan.droppedMs;
          }
        }
        for (const r of rejectedBySentence) {
          const i = selectedSegments.findIndex((s) => s.id === r.id);
          if (i >= 0) selectedSegments.splice(i, 1);
        }
        if (cutSegs) {
          console.log(`[Clipper] 逐句剔除运营话术：${cutSegs} 段切出 ${selectedSegments.reduce((a, s) => a + (s.cuts?.length || 0), 0)} 个子区间，共剔掉 ${Math.round(totalDropped / 1000)}s`);
        }
        if (rejectedBySentence.length) {
          console.log(`[Clipper] 逐句剔除后整段不可用、已移出成片：${rejectedBySentence.map((r) => `#${r.id}《${String(r.theme).slice(0, 12)}》`).join('、')}`);
        }
      }
    } catch (err) { console.warn('[Clipper] 逐句剔除失败（不阻塞）:', err.message); }

    if (!selectedSegments.length) {
      throw new Error('逐句剔除运营话术后没有可用内容了：这场直播的教学片段太少，换一场素材再剪');
    }

    // 2026-09-28：按目标成片时长收口。LLM 常常要么选太少、要么选到 6~9 分钟，
    // 以前没有任何一道关卡住总时长。这里在保留顺序的前提下增删，让成片落进目标区间。
    this._trimToTargetDuration(selectedSegments, duration, { forcedHookId: forcedSegId, pool: scoredSegments });

    // 2027-01-02：口水词剔除（同手动勾选路径）。自动选段这条路只有调用方带了逐句稿（opts.transcript）
    // 才有词级时间可用；后台调度器没带就静默跳过，不影响出粗剪。
    this._applyFillerCuts(selectedSegments, opts.transcript, '自动选段');

    // Extract hooks for each selected segment (待分类兜底段直接给中值：它的摘要是90s拼接，LLM打分纯噪音还烧10次调用)
    const hookResults = [];
    for (const seg of selectedSegments) {
      if ((seg.theme_name || '') === '待分类') {
        hookResults.push({ segmentId: seg.id || seg.segment_index, has_hook: false, hook_quality: seg.hook_quality || 0.5, notes: 'fallback segment, skipped LLM' });
        continue;
      }
      try {
        const hook = await this._extractHook(seg, liveVideo.video_path, { openingText: segTexts.get(seg.id) || '' });
        hookResults.push({ segmentId: seg.id || seg.segment_index, ...hook });
      } catch (err) {
        console.warn(`[Clipper] Hook extraction failed for segment ${seg.id}: ${err.message}`);
        hookResults.push({ segmentId: seg.id || seg.segment_index, has_hook: false, hook_quality: 0.5 });
      }
    }

    // Vision 复看（文本定稿之后）：用 vision 模型看一遍每段中点画面，一次批量调用。
    // 文本决策永远保底——模型缺失/失败直接跳过；画面明显拉胯的段转成待确认，不自动丢。
    // 调度器自动粗剪默认关闭（opts.visionReview=false），避免每单都倒腾 6GB 显存；看板手动粗剪/打回重剪默认开启。
    const wantVision = opts.visionReview ?? this.config.clipper?.visionReview ?? true;
    const visualVerdicts = new Map();
    if (wantVision && selectedSegments.length > 0 && this.ffmpeg.isAvailable) {
      try {
        const verdicts = await this._visionReview(liveVideo.video_path, selectedSegments);
        for (const v of verdicts) visualVerdicts.set(v.segmentId, v);
      } catch (err) {
        console.warn(`[Clipper] Vision review skipped: ${err.message}`);
      }
    }
    const weakThreshold = this.config.clipper?.visionWeakThreshold ?? 0.35;
    for (const [segId, v] of visualVerdicts) {
      if (v.visualScore != null && v.visualScore < weakThreshold) {
        uncertainties.push({
          segment_id: segId,
          question: `画面复看偏弱（${v.visualNote || '画面平淡'}，${v.visualScore.toFixed(2)}），保留这段吗？`,
          options: ['保留', '去掉']
        });
      }
    }
    if (visualVerdicts.size > 0) {
      console.log(`[Clipper] Vision reviewed ${visualVerdicts.size} segments, ${uncertainties.length} total uncertainties`);
    }

    // Calculate total duration
    // 2026-10-05 修：这里算出来的变量叫 totalDuration，下面却传了 totalDurationMs ——
    // 而 totalDurationMs 只在 clip() 内部声明过。所以**自动选段这条路 100% 抛
    // ReferenceError**，POST /pipeline/clip 直接 500，调度器的自动粗剪静默失败
    // （只在服务器日志里留一行，界面上看不出任何异常）。
    // 2027-01-02：带 cuts 的段（逐句剔除/口水词剔除后）按子区间求和，不能再用整段时长。
    const totalDuration = selectedSegments.reduce((sum, s) => {
      if (Array.isArray(s.cuts) && s.cuts.length) return sum + s.cuts.reduce((a, c) => a + Math.max(0, Number(c.en) - Number(c.st)), 0);
      return sum + (s.duration_ms || ((s.end_ms ?? s.endMs) - (s.start_ms ?? s.startMs)));
    }, 0);

    // Create clip project
    // 2026-09-24：建项目 / 建待确认问题 / 更新 clipCount 原来是三次独立提交，
    // 中途抛错会留下"有项目但没有 query"的孤儿项目（永远卡在 pending_review 且无人能推进）。
    // 包成一个事务：要么全成，要么什么都不写。
    let projectId = null;
    const pendingQueries = [];
    const createTx = this.store.db.transaction(() => {
    projectId = this.store.createClipProject({
      liveVideoId,
      projectName: `Clip_${videoName}_${Date.now()}`,
      status: uncertainties.length > 0 ? 'pending_review' : 'clipping',
      selectedSegments: selectedSegments.map(s => {
        const segId = s.id || s.segment_index;
        const v = visualVerdicts.get(segId);
        return {
          segmentId: segId,
          startMs: s.start_ms,
          endMs: s.end_ms,
          themeName: s.theme_name,
          role: s.role || 'body',
          hookQuality: hookResults.find(h => h.segmentId === segId)?.hook_quality || 0.5,
          visualScore: v?.visualScore ?? null,
          visualNote: v?.visualNote || null,
          /*
           * cuts 必须一起写库。
           * 上面 L543 给 seg.cuts 赋了值（逐句剔除运营话术后的子区间），
           * 但这个投影里没带上 → clip() 从库里重读项目时 seg.cuts 恒为 undefined
           * → ranges 永远走"整段"分支 → 整个逐句剔除阶段在成片上是**空转**。
           * 那些剔除（预约/加微信/刷礼物）原样留在粗剪里，而界面上完全看不出来，
           * 因为 cuts 只被拿去算时长预算了。
           */
          ...(Array.isArray(s.cuts) && s.cuts.length
            ? { cuts: s.cuts.map((c) => ({ st: Number(c.st), en: Number(c.en) })) }
            : {})
        };
      }),
      // 原来这里是裸的 totalDurationMs（未定义）→ ReferenceError，见上面 L614 的注释
      totalDurationMs: totalDuration
    });

    // Create user queries for uncertainties
    for (const u of uncertainties) {
      let seg = segments.find(s => (s.id ?? s.segment_index) === u.segment_id);
      if (!seg && Number.isFinite(Number(u.segment_id))) {
        // 兼容 LLM 返回列表序号的情况
        seg = scoredSegments[Number(u.segment_id) - 1];
      }
      // user_queries.question 是 NOT NULL，而 LLM 的 uncertainties 里可能没有 question
      // 字段（只给 segment_id + reason）。以前直接透传 undefined 会整条建工程失败：
      // NOT NULL constraint failed: user_queries.question，整场直播出不了片。
      // 这里兜一句可读文案，让"模型没写问题"退化成"这句要你确认"，而不是崩掉。
      const fallbackQuestion = seg
        ? `第 ${u.segment_id} 段《${String(seg.theme_name || '未命名').slice(0, 12)}》要保留吗？${u.reason ? `（${String(u.reason).slice(0, 40)}）` : ''}`
        : '这一段不太确定，要保留吗？';
      const question = (typeof u.question === 'string' && u.question.trim()) || fallbackQuestion;
      const queryId = this.store.addUserQuery({
        projectId,
        queryType: 'segment_confirm',
        question,
        context: { segmentId: u.segment_id, themeName: seg?.theme_name, transcriptSummary: seg?.transcript_summary },
        options: u.options || ['Yes', 'No', 'Skip'],
        status: 'pending'
      });
      pendingQueries.push({ queryId, question, options: u.options || ['Yes', 'No', 'Skip'] });
    }

    // Update live video clip count
    // path 为空时不再写：以前会 upsert 出一条 video_path='' 的幽灵直播记录
    if (liveVideo.video_path) {
      this.store.upsertLiveVideo(liveVideo.video_path, {
        clipCount: selectedSegments.length
      });
    }
    return projectId;
    });
    projectId = createTx();
    console.log(`[Clipper] Project created: id=${projectId}, ${selectedSegments.length} segments, ${uncertainties.length} uncertainties`);

    return {
      projectId,
      segments: selectedSegments,
      hookResults,
      pendingQueries,
      selectionConfidence
    };
  }

  /**
   * Perform actual video clipping using ffmpeg.
   * @param {number} projectId
   * @returns {Promise<{clipPaths: Array<string>, totalDurationMs: number}>}
   */

  async clip(projectId) {
    const project = this.store.getClipProject(projectId);
    if (!project) {
      throw new Error(`Clip project not found: ${projectId}`);
    }
    if (!project.selected_segments || project.selected_segments.length === 0) {
      throw new Error(`No segments selected for project ${projectId}`);
    }

    const liveVideo = this.store.getLiveVideoById?.(project.live_video_id) || this.store.getVideoById?.(project.live_video_id);
    if (!liveVideo) {
      throw new Error(`Source video not found for project ${projectId}`);
    }

    const videoPath = liveVideo.video_path;
    const videoName = basename(videoPath, extname(videoPath));

    console.log(`[Clipper] Starting clip for project ${projectId}: ${videoName}`);

    // Ensure draft directory exists
    const projectDir = join(this.draftDir, `project_${projectId}`);
    mkdirSync(projectDir, { recursive: true });

    const clipPaths = [];
    // 记录真正切成功的段：下面要拿它收敛 selected_segments
    const okSegments = [];
    let totalDurationMs = 0;

    if (!this.ffmpeg.isAvailable) {
      console.warn('[Clipper] ffmpeg not available, skipping actual clipping');
      // Still create placeholder records
      for (let i = 0; i < project.selected_segments.length; i++) {
        const seg = project.selected_segments[i];
        const clipPath = join(projectDir, `${videoName}_clip${i + 1}.mp4`);
        clipPaths.push(clipPath);
        totalDurationMs += (seg.endMs - seg.startMs);
      }
    } else {
      /*
       * 2026-12-31 并行切段：以前逐段串行（3 段 11s+67s+140s 要 21s）。
       * 现在每段是独立 ffmpeg 任务，最多 4 路并发；配合 clipSegment 的
       * NVENC p1 + 音频直通，140s 片段约 3s，多段总耗时取决于最长那段。
       */
      const tasks = [];
      for (let i = 0; i < project.selected_segments.length; i++) {
        const seg = project.selected_segments[i];
        // 2026-09-27：段可带 cuts（逐句剔除运营话术后的子区间）——按子区间切多片再拼接，
        // 段中间的运营话术被真正"逐字逐句"剔除；无 cuts 的段保持原行为
        const ranges = Array.isArray(seg.cuts) && seg.cuts.length
          ? seg.cuts.map(c => ({ startSec: c.st / 1000, durationSec: (c.en - c.st) / 1000 }))
          : [{ startSec: seg.startMs / 1000, durationSec: (seg.endMs - seg.startMs) / 1000 }];
        for (let k = 0; k < ranges.length; k++) {
          const { startSec, durationSec } = ranges[k];
          const clipPath = join(projectDir, `${videoName}_clip${i + 1}${ranges.length > 1 ? `_${k + 1}` : ''}.mp4`);
          tasks.push({ segIndex: i, k, multi: ranges.length > 1, startSec, durationSec, clipPath, ok: false });
        }
      }
      const CONCURRENCY = Math.min(4, Math.max(1, tasks.length));
      let cursor = 0;
      const worker = async () => {
        while (true) {
          const at = cursor++;
          if (at >= tasks.length) return;
          const t = tasks[at];
          try {
            await this.ffmpeg.clipSegment(videoPath, t.startSec, t.durationSec, t.clipPath);
            t.ok = true;
          } catch (err) {
            console.error(`[Clipper] Failed to clip segment ${t.segIndex + 1}.${t.k + 1}: ${err.message}`);
          }
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

      // 按原顺序汇总：切片顺序必须保持 hook→正文→closer，不能受并发完成先后影响
      for (let i = 0; i < project.selected_segments.length; i++) {
        const seg = project.selected_segments[i];
        const segTasks = tasks.filter((t) => t.segIndex === i);
        let segOk = segTasks.length > 0;
        for (let k = 0; k < segTasks.length; k++) {
          const t = segTasks[k];
          if (!t.ok) {
            segOk = false;
            continue;
          }
          clipPaths.push(t.clipPath);
          // 只有这个片段的**所有**子区间都切成功，才算这一段成功
          totalDurationMs += t.durationSec * 1000;
          console.log(`[Clipper] Clip ${t.segIndex + 1}${t.multi ? `.${t.k + 1}` : ''}: ${t.startSec}s - ${t.startSec + t.durationSec}s`);
        }
        /*
         * 2026-10-05 修：okSegments 必须按"段"收录且只在全部子区间成功时收录一次。
         * 以前写在子区间循环体内导致重复段写回库 → 字幕错位、成片重复画面。
         */
        if (segOk) okSegments.push(seg);
      }
    }

    // 2026-09-24 修：以前单段切片失败只打一行日志就继续，最后无条件把项目置成 reviewing，
    // 但 selected_segments 还是全集 —— generator 按全集累计时长算字幕偏移（_offsetMs），
    // 缺失段之后的所有字幕会整体前移，成片字幕与画面对不上，却看不出哪里错了。
    if (clipPaths.length === 0) {
      this.store.updateClipProject(projectId, { status: 'failed' });
      throw new Error('所有片段都切片失败，项目已标记为 failed（不进审阅、不生成成片）');
    }
    /*
     * 只在段数**变少**时收敛。
     *
     * 原来写的是 !== ，于是"变多"也会走进来 —— 而段数变多只可能是上游重复收集了
     * （见上面 okSegments.push 处的注释）。那时把重复段写回库，
     * 后果是字幕错位和成片重复画面，且不报任何错。
     * 变多属于代码 bug，应该在这里炸出来，而不是悄悄写坏数据。
     */
    if (okSegments.length < project.selected_segments.length) {
      console.warn(`[Clipper] ${project.selected_segments.length - okSegments.length} 段切片失败，selected_segments 收敛为 ${okSegments.length} 段（避免字幕整体偏移）`);
      this.store.updateClipProject(projectId, { selectedSegments: JSON.stringify(okSegments) });
    } else if (okSegments.length > project.selected_segments.length) {
      console.error(
        `[Clipper] okSegments(${okSegments.length}) 比 selected_segments(${project.selected_segments.length}) 还多，`
        + `这是上游重复收集段的 bug。已按原数组继续，不写坏数据。`
      );
    }

    // Update project status
    this.store.updateClipProject(projectId, {
      status: 'reviewing',
      outputPath: projectDir,
      totalDurationMs
    });

    console.log(`[Clipper] Clipping complete: ${clipPaths.length} clips, ${Math.round(totalDurationMs / 1000)}s total`);

    // 拼成一条完整粗剪：hook 开头 → 正文 → closer 收尾（selected_segments 已按角色排好序）
    let roughcutPath = null;
    if (clipPaths.length > 0 && this.ffmpeg.isAvailable) {
      try {
        roughcutPath = join(projectDir, `${videoName}_roughcut.mp4`);
        await this.ffmpeg.concatCopy(clipPaths, roughcutPath);
        console.log(`[Clipper] Roughcut joined: ${roughcutPath}`);
      } catch (err) {
        console.warn(`[Clipper] Concat failed, keep individual clips: ${err.message}`);
        roughcutPath = clipPaths.length === 1 ? clipPaths[0] : null;
      }
    }

        /*
     * 2026-10-05 修：粗剪拼不出来时必须让调用方知道。
     *
     * 原来多段拼接失败只 set 成 null 并 return，
     * 而 POST /pipeline/clip 照样回 { ok:true, clipped:true }，
     * 桌面端于是提示"粗剪还没渲染出来，先播原始素材"——
     * 看起来像正常的降级，实际是**根本没出粗剪**。
     * 等到出片那一步 generator 才抛 '找不到粗剪视频'，
     * 用户已经等完整个审片流程才知道白干了。
     *
     * 单段的例外：那种情况下唯一的切片本身就是粗剪，直接用它。
     */
    const roughcutFailed = clipPaths.length > 1 && !roughcutPath;
    if (roughcutFailed) {
      console.error(
        `[Clipper] 工程#${projectId}：${clipPaths.length} 段切片都成功了，`
        + `但拼接粗剪失败。必须重跑出片，不能当成成功。`
      );
    }
    return {
      clipPaths,
      roughcutPath,
      totalDurationMs,
      roughcutFailed,
      // 给上层一句话能直接转给用户的原因
      ...(roughcutFailed
        ? { error: `${clipPaths.length} 段已切好但拼接失败，请重跑一次出片` }
        : {})
    };
  }

  /**
   * 角色分配：一条完整粗剪 = hook 开头 + 正文延续（时间序）+ closer 收尾。
   * closer 优先选带货/软CTA气质的段（主题名含促销/CTA/收尾/关注，或 viral 高的末段），
   * 藏带货内容放中后部，结构整洁。
   */
  /**
   * 爆款开头前置：决定要不要从全场挑一段优质开头剪到成片最前。
   *
   * 为什么必须单独做：
   * 原来的实现只是"把选中的段按 hook 分排序"，开头仍然来自用户已选的那些段。
   * 但真实的爆款逻辑是——全场 200 段里可能只有第 37 段那句话最抓人，
   * 即使用户没勾它，也应该把它剪出来前置。这是"选片"之外的一层加工。
   *
   * 优先级：
   *   ① 用户/记忆指定的原文（forcedSegmentId）—— 硬约束
   *   ② 全场钩子分最高的段 —— 自动挑
   *   ③ 都没有 → 不前置（宁可不做，也不要硬塞一段平庸的开头）
   *
   * 只会裁剪不删内容：prepend 段是复制一份并用 cuts 限定长度，
   * 原段仍在正文中（除非它本来就被选中，那会由去重逻辑处理）。
   *
   * @returns {{prepend: object|null, reason: string, enabled: boolean, takenSec: number}}
   */
  _planViralOpening({
    allSegments = [],
    scored = [],
    picked = [],
    ruleText = '',
    forcedSegmentId = null,
    enabled = true,
    maxSeconds = 15
  }) {
    if (!enabled) return { prepend: null, reason: '已关闭', enabled: false, takenSec: 0 };

    const pool = (allSegments.length ? allSegments : picked).filter(Boolean);
    if (!pool.length) return { prepend: null, reason: '没有可用分段', enabled: true, takenSec: 0 };

    // 运营话术段绝不能当开头（预约/灯牌/私我…），先滤掉
    const usable = pool.filter((s) => !this._isOperationHeavySegment(s));
    if (!usable.length) return { prepend: null, reason: '全场都是运营话术', enabled: true, takenSec: 0 };

    const segId = (s) => s.id ?? s.segment_index;
    const pickedIds = new Set(picked.map(segId));
    const startMs = (s) => Number(s.start_ms ?? s.startMs ?? 0);
    const endMs = (s) => Number(s.end_ms ?? s.endMs ?? 0);
    const durMs = (s) => Math.max(0, endMs(s) - startMs(s));

    // ① 指定开头（硬约束）
    let chosen = forcedSegmentId != null ? usable.find((s) => segId(s) === forcedSegmentId) : null;
    let reason = '命中指定开头';
    if (!chosen && ruleText) {
      const hit = this._locateOpeningSegment(usable, ruleText);
      if (hit) { chosen = hit; reason = '按指定原文在全场定位'; }
    }

    // ② 全场挑钩子最强的（避开纯"待分类"兜底段，它们没有真实钩子分）
    //    2026-12-29：只看 hook_quality 会把「人生无失败，过程最重要」这类高钩子分、
    //    但零教学价值的闲聊/感悟段推成开头（286 号直播实测选中了它，接不上正文）。
    //    改成 钩子分 + 记忆主题命中 + 教学密度 的综合分；拿不到教学分/主题分时
    //    退化成按钩子分排序，行为与旧版一致。
    if (!chosen) {
      const scoredById = new Map((scored || []).map((s) => [segId(s), s]));
      const openScore = (s) => {
        const sc = scoredById.get(segId(s)) || s;
        const hook = Number(sc.hook_quality ?? 0);
        const theme = Number(sc.maxThemeSim ?? 0);
        const teach = Number(sc._teachingScore ?? sc._teaching_score ?? 0);
        return hook * 0.45 + theme * 0.2 + teach * 0.35;
      };
      const candidates = usable
        .filter((s) => s.theme_name && s.theme_name !== '待分类' && durMs(s) >= 8000)
        .filter((s) => {
          // 钩子分只有中位数的多半是兜底段，排序时也压后
          return Number(s.hook_quality || 0) >= 0.5;
        })
        .sort((a, b) => openScore(b) - openScore(a)
          || Number(b.hook_quality || 0) - Number(a.hook_quality || 0)
          || startMs(a) - startMs(b));
      chosen = candidates[0] || null;
      reason = chosen ? '全场综合分最高（钩子×0.45 + 主题命中×0.2 + 教学密度×0.35）' : '没有值得前置的段落';
    }
    if (!chosen) return { prepend: null, reason, enabled: true, takenSec: 0 };

    // ③ 裁到 maxSeconds：用 cuts 表达"只取开头这么多秒"
    const takeMs = Math.min(durMs(chosen), Math.max(3000, maxSeconds * 1000));
    if (takeMs <= 0) return { prepend: null, reason: '开头段时长异常', enabled: true, takenSec: 0 };

    const s0 = startMs(chosen);
    const prepend = {
      ...chosen,
      // 标记来源，便于出片后追溯，也避免与正文里的同一段重复计入
      _viralOpening: true,
      _openingReason: reason,
      // 已经逐句挑过的段保留原 cuts；否则用 cuts 限定只取开头
      cuts: Array.isArray(chosen.cuts) && chosen.cuts.length
        ? [{ st: chosen.cuts[0].st, en: Math.min(chosen.cuts[0].en, chosen.cuts[0].st + takeMs) }].filter((c) => c.en - c.st >= 2000)
        : [{ st: s0, en: s0 + takeMs }]
    };

    // cuts 裁完太短就放弃（宁可没有，也不要半句话当开头）
    if (!prepend.cuts.length || prepend.cuts[0].en - prepend.cuts[0].st < 3000) {
      return { prepend: null, reason: '开头可用长度不足 3 秒', enabled: true, takenSec: 0 };
    }

    // 已经在正文里的同一段：把它从正文位置移走，避免同一句话出现两遍
    if (pickedIds.has(segId(chosen))) {
      const i = picked.findIndex((s) => segId(s) === segId(chosen));
      if (i >= 0) picked.splice(i, 1);
    }

    return { prepend, reason, enabled: true, takenSec: Math.round((prepend.cuts[0].en - prepend.cuts[0].st) / 100) / 10 };
  }

  /**
   * 角色分配与成片排序。
   * hook（开头）→ body（正文，按时间）→ closer（收尾）。
   * 指定开头优先当 hook；closer 避开运营话术段。
   */
  _assignRoles(picked, extra = {}) {
    if (!picked || picked.length === 0) return [];
    if (picked.length === 1) return [{ ...picked[0], role: 'hook' }];
    const byId = new Map(picked.map(s => [s.id ?? s.segment_index, s]));

    // ★ 记忆优先：历史评审/经验里指定的开头段直接当 hook（成片首段），
    // 不再由"谁 hook_quality 分高"决定 —— 用户说过"开头要这个"，就必须是它
    const forcedHook = extra?.forcedHookId != null
      ? picked.find(s => (s.id ?? s.segment_index) === extra.forcedHookId)
      : null;
    if (forcedHook) {
      console.log(`[Clipper] 记忆指定开头生效：Segment ${extra.forcedHookId} 作为成片 hook 首段`);
    }
    const hookSrc = forcedHook || [...picked].sort((a, b) =>
      (b.hook_quality || 0) - (a.hook_quality || 0) || (a.start_ms || 0) - (b.start_ms || 0))[0];
    // 2026-09-27：收尾段不再按"促销/CTA/关注"主题加分——那正是"预约直播/点亮灯牌被选上"的祸首。
    // 收尾 = 传播分高 + 时间靠后的段；运营话术段在选段阶段已被一票否决，这里再兜一道。
    const closerSrc = [...picked].filter(s => s !== hookSrc && !this._isOperationHeavySegment(s)).sort((a, b) => {
      const score = (s) => ((s.viral_potential || 0) > 0.7 ? 1 : 0) + (s.start_ms || 0) / 3600000;
      return score(b) - score(a);
    })[0];
    const hookId = hookSrc.id ?? hookSrc.segment_index;
    const closerId = closerSrc ? (closerSrc.id ?? closerSrc.segment_index) : null;
    const body = picked
      .filter(s => (s.id ?? s.segment_index) !== hookId && (s.id ?? s.segment_index) !== closerId)
      .sort((a, b) => (a.start_ms || 0) - (b.start_ms || 0));
    const ordered = [{ ...hookSrc, role: 'hook' }];
    for (const s of body) ordered.push({ ...s, role: 'body' });
    if (closerSrc && closerId !== hookId) ordered.push({ ...closerSrc, role: 'closer' });
    return ordered;
  }

  /**
   * Score segments based on learned hit patterns.
   */
  _scoreSegments(segments, extra = {}) {
    return segments.map(seg => {
      // Base scores from analysis
      const themeMatch = seg.matched_hit_themes ?
        (() => { try { return JSON.parse(seg.matched_hit_themes); } catch { return []; } })() : [];
      const maxThemeSim = themeMatch.length > 0 ?
        Math.max(...themeMatch.map(t => t.similarity_score || 0)) : 0;

      const hookQuality = seg.hook_quality || 0.5;
      const themeConfidence = seg.theme_confidence || 0.5;
      const viralBonus = seg.viral_potential || 0.5;

      // Composite score: 记忆主题匹配提到 0.45（以前 0.3 时 143 段全 0 匹配就零区分度，只能靠自嗨分选）
      let compositeScore = (
        maxThemeSim * 0.45 +
        hookQuality * 0.2 +
        themeConfidence * 0.15 +
        viralBonus * 0.2
      );

      // ★ 记忆硬约束：历史评审指定为开头的段直接置顶，保证它必然进候选池顶部。
      // 即使该段主题没命中爆款库，用户明确要的开头也不能被算法挤掉。
      const forced = extra?.forcedSegmentId != null && (seg.id ?? seg.segment_index) === extra.forcedSegmentId;
      if (forced) compositeScore = Math.max(compositeScore, 0.95);

      return { ...seg, maxThemeSim, compositeScore, forcedOpening: forced };
    }).sort((a, b) => b.compositeScore - a.compositeScore);
  }

  /**
   * 把 LLM 返回的 selected_segment_ids 映射到真实 DB id。
   * LLM 常把行首列表序号（1., 2.…）当成 id 返回，直接用会导致选中 0 段；
   * 这里先按 DB id 匹配，匹配不上再按“scoredSegments 排序后的 1-based 序号”换算。
   */
  _mapSelectedIds(rawIds, segments, scoredSegments) {
    if (!Array.isArray(rawIds) || rawIds.length === 0) return [];
    const byDbId = new Map(segments.map(s => [Number(s.id ?? s.segment_index), s]));
    const candidates = Array.isArray(scoredSegments) ? scoredSegments : [];
    const mapped = [];
    const seen = new Set();
    const unmapped = [];
    let usedIndexFallback = 0;
    for (const raw of rawIds) {
      const n = Number(raw);
      if (!Number.isFinite(n)) { unmapped.push(raw); continue; }
      // 1) 优先按真实 DB id 精确匹配
      if (byDbId.has(n)) {
        const id = Number(byDbId.get(n).id ?? byDbId.get(n).segment_index);
        if (!seen.has(id)) { seen.add(id); mapped.push(id); }
        continue;
      }
      // 2) 再按“候选列表 1-based 序号”换算（Qwen 等小模型常返回行首序号）
      //    逐条回退而不是“整批全是序号才回退”，兼容同一响应里混着 DB id 与序号的输出。
      const seg = candidates[n - 1];
      if (seg) {
        const id = Number(seg.id ?? seg.segment_index);
        usedIndexFallback++;
        if (!seen.has(id)) { seen.add(id); mapped.push(id); }
        continue;
      }
      unmapped.push(raw);
    }
    if (usedIndexFallback > 0) {
      console.warn(`[Clipper] LLM 返回中 ${usedIndexFallback} 项为列表序号而非 DB id，已换算: ${rawIds} -> ${mapped}`);
    }
    if (unmapped.length > 0) {
      console.warn(`[Clipper] ${unmapped.length} 个 LLM 返回 id 无匹配已丢弃: ${unmapped}`);
    }
    if (mapped.length === 0) console.warn(`[Clipper] LLM 返回的 id 全部无效: ${rawIds}`);
    return mapped;
  }

  /**
   * Heuristic segment selection (fallback when LLM unavailable).
   */
  _heuristicSelect(scoredSegments) {
    const selected = [];
    const usedThemes = new Set();

    for (const seg of scoredSegments) {
      if (selected.length >= this.maxClips) break;
      if (seg.compositeScore < 0.4) break; // quality threshold

      const theme = seg.theme_name || 'unknown';
      // Diversify: don't pick too many from same theme
      const themeCount = selected.filter(id => {
        const s = scoredSegments.find(x => (x.id || x.segment_index) === id);
        return s && s.theme_name === theme;
      }).length;

      if (themeCount < 2) {
        selected.push(seg.id || seg.segment_index);
        usedThemes.add(theme);
      }
    }

    // If we have very few, lower threshold and try again
    if (selected.length < 3 && scoredSegments.length > selected.length) {
      for (const seg of scoredSegments) {
        if (selected.length >= 5) break;
        const id = seg.id || seg.segment_index;
        if (!selected.includes(id)) {
          selected.push(id);
        }
      }
    }

    return selected;
  }

  /**
   * 选段 LLM 的候选预筛（2026-12-29）。
   *
   * 为什么要它：长直播一场 250+ 个分段，逐段列进提示词约 22k tokens，
   * 而本地 8K 上下文（performance.heavyCtx=8192）根本装不下 —— Ollama 直接回 400
   * "request exceeds the available context size"，异常被 catch 后静默退化成启发式选段，
   * 选段模型其实一次都没跑过（286 号直播实测：400 → heuristic）。
   * 这里按 综合分/主题多样性/教学密度 预筛到几十段，让提示词落回上下文里。
   * 规则保持确定性：强制开头段必进、每个主题最多 2 段、教学密度靠前的必进。
   */
  _prescreenForLlm(scoredSegments, extra = {}) {
    const total = scoredSegments.length;
    const rawLimit = Number(extra.limit) || Number(this.config.performance?.llmCandidateLimit) || 36;
    const limit = Math.max(8, Math.min(rawLimit, total));
    if (total <= limit) return scoredSegments;

    const keep = new Map();
    const segId = (s) => s.id ?? s.segment_index;
    const add = (s) => { if (s) keep.set(segId(s), s); };

    // ① 记忆指定开头必进
    if (extra.forcedSegmentId != null) {
      add(scoredSegments.find((s) => segId(s) === extra.forcedSegmentId));
    }
    // ② 综合分靠前 + 主题多样性（每个主题最多 2 段），占 60% 名额
    const quotaComposite = Math.max(4, Math.floor(limit * 0.6));
    const themeCount = new Map();
    for (const s of scoredSegments) {
      if (keep.size >= quotaComposite) break;
      const k = s.theme_name || '(无主题)';
      if (k === '待分类') continue;
      const n = themeCount.get(k) || 0;
      if (n >= 2) continue;
      add(s);
      themeCount.set(k, n + 1);
    }
    // ③ 教学密度靠前的补位（到 85%）
    const quotaTeach = Math.max(quotaComposite, Math.floor(limit * 0.85));
    const byTeach = [...scoredSegments].sort(
      (a, b) => (b._teachingScore || 0) - (a._teachingScore || 0) || (b.compositeScore || 0) - (a.compositeScore || 0)
    );
    for (const s of byTeach) {
      if (keep.size >= quotaTeach) break;
      add(s);
    }
    // ④ 综合分剩余补满
    for (const s of scoredSegments) {
      if (keep.size >= limit) break;
      add(s);
    }
    return [...keep.values()].sort((a, b) => (b.compositeScore || 0) - (a.compositeScore || 0));
  }

  /**
   * LLM-assisted segment selection.
   */
  async _llmSelectSegments(scoredSegments, extra = {}) {
    const dur = extra.duration || this.duration;
    const segmentList = scoredSegments.map((s, i) => {
      const id = s.id || s.segment_index;
      const tags = [];
      if (extra.forcedSegmentId != null && id === extra.forcedSegmentId) tags.push('★指定开头/必须作为成片第1段');
      if ((s.maxThemeSim || 0) > 0.5) tags.push('强记忆命中');
      else if ((s.maxThemeSim || 0) > 0) tags.push('弱记忆命中');
      const memo = (s.matched_themes || []).slice(0, 2)
        .map(t => `《${t.theme_name}》${Number(t.similarity_score || 0).toFixed(2)}`).join('/');
      // 2026-09-27：教学密度是确定性算出来的（见 _scoreTeachingSignals），
      // 必须摆到模型眼前。"缺唱歌实操教学"的根因之一就是模型压根没有判断依据。
      const teach = (s._teachingScore || 0) >= 0.5 ? '【高教学密度】' : ((s._teachingScore || 0) > 0.15 ? '【含教学】' : '【教学稀薄/慎选】');
      const teachHits = (s._teachingHits || []).slice(0, 3).join('/');
      return `${i + 1}. Segment ${id}: theme="${s.theme_name}", duration=${Math.round((s.duration_ms || (s.end_ms - s.start_ms)) / 1000)}s, hook=${(s.hook_quality || 0).toFixed(2)}, viral=${(s.viral_potential || 0).toFixed(2)}, themeMatch=${(s.maxThemeSim || 0).toFixed(2)}, teaching=${(s._teachingScore || 0).toFixed(2)}${teach}${teachHits ? `(${teachHits})` : ''}${memo ? `, 命中记忆主题=${memo}` : ''}, summary="${(s.transcript_summary || '').substring(0, 80)}"${tags.length ? ` [${tags.join('|')}]` : ''}`;
    }).join('\n');

    // 记忆硬约束：指定开头必须在第 1 段，历史评审经验逐条列为必守规则
    const hardRules = [];
    if (extra.forcedSegmentId != null) {
      hardRules.push(`- 必须把 Segment ${extra.forcedSegmentId} 选为第 1 段作为成片开头（创作者在历史评审中明确指定${extra.openingText ? `：《${extra.openingText}》` : ''}），不得替换、不得挪到中间`);
    }
    if (extra.feedbackBlock?.length) {
      hardRules.push(...extra.feedbackBlock.slice(-5).map(f => `- 本场评审意见：${f}`));
    }
    if (extra.lessons?.length) {
      hardRules.push(...extra.lessons.slice(-8).map(l => `- 历史经验：${l.text || l}`));
    }
    const userRules = hardRules.length
      ? `\n创作者的历史评审意见与记忆约束（优先级最高，违反会被打回）：
${hardRules.join('\n')}

选段时必须体现上述记忆：优先选命中记忆主题（themeMatch>0）的段；曾被评为"钩子不够炸/节奏拖/没人看"的方向要降级或排除。
`
      : '';

    // 2026-09-27：注入爆款结构标准（DeepSeek 学记忆库爆款提炼，产物 data/clip-standard.json）
    const standardBlock = this._clipStandardBlock();
    // 2026-12-30：再注入《历史爆款风格手册》——本地模型通读全部已发布爆款后提炼的选材规律
    const styleBlock = styleGuidePrompt(this.store, { maxChars: 1000 });
    const exemplarBlock = styleExemplarsPrompt(this.store, {});
    // 2027-01-02：口播剪辑口径（口水词与呼吸感）——和 clip-rules.json 的 filler 同源，模型选段时就知道
    // "哪些语气词是口水、哪些是必须留的示范音/语气，为什么还要留呼吸感"，不再只靠后处理硬剪。
    const fillerBlock = this._fillerPrincipleBlock();

    const userPrompt = `从下面这场直播的候选分段里（已按综合分/教学密度/主题多样性预筛），挑出最能组合成爆款短片的段。

【本主播历史爆款结构标准（由记忆库爆款学习提炼，必须遵守）】
${standardBlock}
${styleBlock ? `\n${styleBlock}\n` : ''}${exemplarBlock ? `\n${exemplarBlock}\n` : ''}${fillerBlock ? `\n【${fillerBlock}】\n` : ''}
【每段 teaching 字段怎么读】0~1，由该段逐字稿里的确定性信号算出（现场示范指令、纠错对比、逐字拆解、声乐术语、跟练步骤的出现密度），不是让你猜的。
teaching≥0.5 且标【高教学密度】= 实操密度高的候选，优先选；标【教学稀薄/慎选】的段基本是闲聊或纯运营，除非钩子极强否则不要。

Available segments:
${segmentList}
${userRules}
Target: 选出能拼成【一条】成片的段（成片目标 ${dur.target} 秒，允许区间 ${Math.round(dur.target * 0.7)}~${Math.round(dur.target * 1.3)} 秒），主题聚焦、段与段顺承，不要为凑数选平庸段。
★ 时长硬约束：这些片段拼起来是【一条】成片，目标总时长 ${dur.target} 秒（选题档位：${dur.label}）。
所有选中片段的时长加总必须落在 ${Math.round(dur.target * 0.7)}~${Math.round(dur.target * 1.3)} 秒之间——
不够就多选，超了就砍掉最弱的；宁可少选也不要为了凑数选平庸段。

IMPORTANT: "selected_segment_ids" and "uncertainties[].segment_id" MUST be the database Segment IDs
(the number right after the word "Segment ", e.g. "Segment 42" -> 42),
NOT the list numbers (1., 2., 3., ...) at the line starts.

输出紧凑 JSON，不要任何解释文字，uncertainties 最多 3 条。`;

    // 「思考模式」唯一接入的决策点：选段是整条链路里最需要权衡的一步。
    // 实测同一条 286 选段提示词：直出 8.2s / 373 tok / 选出 4 段；思考 38.8s / 2029 tok /
    // 选出 2 段（JSON 同样合法）。其余结构化调用（分段、主题匹配、钩子、字幕纠错）强制直出。
    const thinkOn = this.config?.ollama?.enableThinking === true;
    const selOpts = (think) => ({
      // 思考链也计入 max_tokens：开着时要比直出多留 2~3 倍预算，否则正文会被截空
      maxTokens: think ? 3200 : 900,
      timeout: 600000,
      temperature: 0.3,
      parseJson: true,
      think,
      // 与分段共用同一 num_ctx：切 tier 会改 num_ctx，导致 KV 缓存全部失效重新 prefill（实测 173ms → 38s）
      tier: 'heavy',
    });
    let result = await this.ollama.generate(SEGMENT_SELECTION_PROMPT, userPrompt, selOpts(thinkOn));
    const unusable = (r) => !r || typeof r !== 'object' || !Array.isArray(r.selected_segment_ids) || r.selected_segment_ids.length === 0;
    if (thinkOn && unusable(result)) {
      console.warn('[Clipper] 思考模式选段输出不可用，自动改直出重试一次');
      result = await this.ollama.generate(SEGMENT_SELECTION_PROMPT, userPrompt, selOpts(false));
    }

    return {
      selected_segment_ids: result?.selected_segment_ids || [],
      uncertainties: result?.uncertainties || [],
      confidence: result?.confidence || 0.8
    };
  }

  /**
   * 成片时长收口：把已选片段增删到目标区间内（就地修改数组）。
   *
   * 为什么需要：LLM 选段根本不受总时长约束——提示词以前只说「每条 30-90 秒」，
   * 而 targetClipDurationMs 定义了从不使用，实际常产出 6~9 分钟的成片。
   * 光靠改提示词不够（模型会忘），所以这里再做一道确定性收口。
   *
   * 策略：
   *   1. 按实际时长统计（段被逐句剔除过的话，用 cuts 子区间的真实时长）
   *   2. 超上限 → 从最弱的一段开始丢，指定开头段与开场段永不丢
   *   3. 低于下限 → 从候选池按综合分补足
   *   4. 已经落在区间内 → 不动
   */
  _trimToTargetDuration(picked, dur, opts = {}) {
    // 2026-12-30：配置 clipper.autoTrimToTarget=false 时跳过时长收口（以前这个开关没人读）
    if (this.config?.clipper?.autoTrimToTarget === false) return picked;
    const segMs = (s) => {
      if (Array.isArray(s.cuts) && s.cuts.length) {
        return s.cuts.reduce((a, c) => a + Math.max(0, (c.en ?? 0) - (c.st ?? 0)), 0);
      }
      return Math.max(0, (s.end_ms ?? s.endMs ?? 0) - (s.start_ms ?? s.startMs ?? 0));
    };
    const totalMs = () => picked.reduce((a, s) => a + segMs(s), 0);
    const loMs = dur.target * 0.7 * 1000;
    const hiMs = dur.target * 1.3 * 1000;

    let total = totalMs();
    if (total >= loMs && total <= hiMs) {
      console.log(`[Clipper] 成片 ${Math.round(total / 1000)}s，已在目标区间 ${Math.round(loMs / 1000)}~${Math.round(hiMs / 1000)}s 内`);
      return picked;
    }

    // 超上限：丢最弱段
    if (total > hiMs) {
      let guard = 0;
      while (total > hiMs && picked.length > 1 && guard++ < 50) {
        const idx = this._weakestIndex(picked, opts.forcedHookId);
        if (idx < 0) break;
        const [gone] = picked.splice(idx, 1);
        total = totalMs();
        console.log(`[Clipper] 超时长，移除最弱段 #${gone.id ?? gone.segment_index}（-${Math.round(segMs(gone) / 1000)}s → 剩 ${Math.round(total / 1000)}s）`);
      }
    }

    // 低于下限：从候选池补
    const pool = opts.pool || [];
    if (total < loMs && pool.length) {
      const have = new Set(picked.map((s) => s.id ?? s.segment_index));
      const cand = pool
        .filter((s) => !have.has(s.id ?? s.segment_index))
        // 补进来的段多半是 live_segments 原始行(start_ms / theme_name),
        // 不归一化的话 Clipper.clip 读 startMs 拿到 undefined,
        // 表现是"补段成功但那一片是空的"。
        .map((s) => ({
          ...s,
          segmentId: s.id ?? s.segment_index,
          startMs: Number(s.startMs ?? s.start_ms ?? 0),
          endMs: Number(s.endMs ?? s.end_ms ?? 0),
          themeName: s.theme_name ?? s.themeName ?? '',
          role: s.role || 'body',
          hookQuality: Number(s.hook_quality ?? s.hookQuality ?? 0.5)
        }))
        .sort((a, b) => (b.compositeScore || b.hookQuality || 0) - (a.compositeScore || a.hookQuality || 0));
      for (const c of cand) {
        if (total >= loMs) break;
        picked.push(c);
        have.add(c.id ?? c.segment_index);
        total = totalMs();
        console.log(`[Clipper] 时长不足，补入 #${c.id ?? c.segment_index}（+${Math.round(segMs(c) / 1000)}s → 剩 ${Math.round(total / 1000)}s）`);
      }
    }

    console.log(`[Clipper] 成片最终 ${Math.round(totalMs() / 1000)}s（目标 ${dur.target}s，区间 ${Math.round(loMs / 1000)}~${Math.round(hiMs / 1000)}s）`);
    return picked;
  }

  /** 找出最弱一段的下标：分数低者优先，指定开头段与开场段跳过。 */
  _weakestIndex(picked, forcedId) {
    let worst = -1;
    let worstScore = Infinity;
    for (let i = 0; i < picked.length; i++) {
      const s = picked[i];
      const id = s.id ?? s.segment_index;
      if (forcedId != null && id === forcedId) continue;      // 指定开头永不丢
      if (i === 0 && (s.role || '') === 'hook') continue;      // 开场段不丢
      const score = (s.compositeScore ?? s.hook_quality ?? 0.5) - (s._teachingScore || 0) * 0.5;
      if (score < worstScore) { worstScore = score; worst = i; }
    }
    return worst;
  }

  /**
   * 爆款结构标准（learn-hit-standard.cjs 的产物 data/clip-standard.json）：10 分钟缓存。
   * DeepSeek 学记忆库爆款提炼，选段指令自动注入 —— 爆款越多，标准会自己进化。
   */
  _clipStandardBlock() {
    try {
      const now = Date.now();
      if (!this._stdCache || now - this._stdAt > 600e3) {
        const p = join(__dirname, '..', '..', 'data', 'clip-standard.json');
        this._stdCache = existsSync(p) ? JSON.parse(readFileSync(p, 'utf-8')).standard : null;
        this._stdAt = now;
      }
      const st = this._stdCache;
      if (!st) return '（暂无爆款结构标准：先跑 learn-hit-standard.cjs 学习记忆库爆款）';
      const fmt = (arr) => (Array.isArray(arr) ? arr : []).map((x, i) => `  ${i + 1}. ${x}`).join('\n');
      return `必须选的段落特征：
${fmt(st.must_include)}
绝不选的段落：
${fmt(st.must_exclude)}
好开头的标准：
${fmt(st.opening_standard)}
段落衔接手法：${st.flow_standard || ''}
卖课/运营话术边界：
${fmt(st.selling_boundary)}
实操教学段特征（优先命中）：
${fmt(st.teaching_signals)}
主题设计共性：${st.theme_design || ''}
选段心法：${st.summary || ''}`;
    } catch { return ''; }
  }

  /**
   * 粗剪的「口水词与呼吸感」口径 —— 给本地模型看的选段心法，由 clip-rules.json 的 filler 生成。
   * 具体剔除由 _planFillerCuts 确定性完成（不靠模型逐词猜）；这里让模型选段时懂得：
   * 什么是废话语气词、什么是必须留的语气/示范音、为什么还要留一点呼吸感。
   */
  _fillerPrincipleBlock() {
    const F = { ...DEFAULT_FILLER_RULES, ...(loadClipRules().filler || {}) };
    if (F.enabled === false) return '';
    const soft = (F.interjection || []).join('、');
    const hard = (F.hesitation || []).join('、');
    const keep = (F.keepAlways || []).join('、');
    const every = Number(F.keepOneEveryMs) > 0 ? `每 ${Math.round(Number(F.keepOneEveryMs) / 1000)} 秒左右留一处当"呼吸"` : '可以全部剪掉';
    return `口播剪辑口径（口水词与呼吸感）：
- 纯迟疑词（${hard}）是口水，听到就剪；柔和语气词（${soft}）附在句首/句尾时多数也剪，但${every}——不把话剪成机关枪，要留人气。
- 必须留：带问号/感叹号的语气词（"什么呀？""啊！"）、拖长≥${F.maxFillerMs}毫秒的（多半是示范音/唱音/笑声）、连串同字（"嗯嗯""哈哈哈哈"）、句尾表语气的${keep}——这些是语法和情绪，不是口水。
- 声乐直播间里"啊/哦/呜"经常是练声示范音本身。选段时优先整段意思连贯、示范完整的段落，不要为了避开语气词去拆散"示范→纠错→再示范"的连续教学。`;
  }

  /**
   * 逐句剔除运营话术，规划这段该保留哪些时间区间。
   *
   * 与旧实现的两点不同：
   *  ① 句子归属改成"重叠"而不是"完整包含"。ASR 句子常跨段边界，
   *     旧写法要求 st>=段首-800 且 en<=段尾+800，跨界的句子直接被排除，
   *     里面的运营话术因此躲过了剔除。
   *  ② 删掉了"剔完剩不到 40% 就整段原样保留"的妥协。剩下的不够最短时长时返回 null，
   *     由调用方把这段移出成片——不能为了凑时长把脏话术放回去。
   *
   * @returns {null|{cuts:Array<{st:number,en:number}>, keptMs:number, droppedMs:number, dropped:string[]}}
   */
  _planCutsWithoutOps(sentences, segStartMs, segEndMs) {
    const st0 = Number(segStartMs || 0);
    const en0 = Number(segEndMs || 0);
    if (!(en0 > st0)) return null;

    // 与该段有重叠的句子都算进来（跨界句按重叠部分裁进段内）
    const inSeg = [];
    for (const s of sentences) {
      const ovSt = Math.max(s.st, st0);
      const ovEn = Math.min(s.en, en0);
      if (ovEn - ovSt >= 300) inSeg.push({ ...s, st: ovSt, en: ovEn });
    }
    if (inSeg.length < 1) return null;

    const dropped = [];
    const kept = [];
    /*
     * 开场寒暄只在"这段完全没有教学内容"时才剪。
     * 所以先拿整段原文判一次有没有教学信号，再传给每句判定 ——
     * 否则每句各自判，"大家好"被当成寒暄剪掉，
     * 而后面紧跟着的真教学内容会留在一个没有头的片段里。
     */
    const segHasTeaching = this._segHasTeachingSignal(inSeg.map((x) => x.text).join(''));
    for (const x of inSeg) {
      if (this._isOpSentence(x.text, { segHasTeaching })) {
        dropped.push(String(x.text).slice(0, 40));
      } else {
        kept.push(x);
      }
    }

    // 连续保留句合并成子区间；短于 1.5 秒的碎片丢掉（拼出来会跳）
    const cuts = [];
    let cur = null;
    for (const x of kept) {
      if (!cur) { cur = { st: x.st, en: x.en }; continue; }
      if (x.st - cur.en < 400) cur.en = x.en; // 间隙 <0.4s 视为连续
      else {
        if (cur.en - cur.st >= 1500) cuts.push(cur);
        cur = { st: x.st, en: x.en };
      }
    }
    if (cur && cur.en - cur.st >= 1500) cuts.push(cur);

    const keptMs = cuts.reduce((a, c) => a + (c.en - c.st), 0);
    const droppedMs = dropped.length ? (en0 - st0) - keptMs : 0;

    // 没剔除任何东西：返回 droppedMs=0，调用方不会覆盖 seg.cuts（保持整段）
    if (!dropped.length) return { cuts: [], keptMs: en0 - st0, droppedMs: 0, dropped: [] };

    // 剔过之后必须还剩下"能看"的长度，否则这段整体作废（不是退回原段）
    const MIN_KEEP_MS = Number(this.config.clipper?.minKeepAfterCutMs ?? loadClipRules().minKeepAfterCutMs);
    if (!cuts.length || keptMs < MIN_KEEP_MS) return null;

    return {
      cuts: cuts.map((c) => ({ st: Math.round(c.st), en: Math.round(c.en) })),
      keptMs, droppedMs: Math.max(0, droppedMs), dropped,
    };
  }

  /**
   * 句级运营/寒暄判定 —— 粗剪"逐字逐句剔除"的唯一判据。
   *
   * 三级判定（2026-10-05 按老板口径重写）：
   *
   *  ① **命中剔除词**（dropPhrases）→ 整句剪掉。
   *     包括点点关注/点亮小红心/点个赞/收藏/转发/评论区这类互动引导，
   *     以及预约/私我/微信这类导流 —— 老板明确要求互动话术也剪。
   *     匹配前先剥分隔符（主播常拆开念："私\我\开\出\品"）。
   *
   *  ② **命中开场寒暄**（greetingPatterns）→ 剪掉，但**必须整段没有教学信号**。
   *     这一条是防误伤的关键："大家好，接下来我们讲一讲混声"这种句子
   *     带着寒暄也带着教学内容，直接剪会把正片剪没。
   *     所以只有当**整段所有句子里一个教学信号都没有**时，
   *     才敢把寒暄句剪掉；有教学信号就全段保留。
   *
   *  ③ 其他情况 → 保留。
   *
   * 白名单（keepPhrases）默认空。想留某些话就往 clip-rules.json 里加。
   */
  _isOpSentence(text, opts = {}) {
    const rules = loadClipRules();
    if (rules.enabled === false) return false;
    const t = String(text || '');
    if (!t) return false;
    const flat = normalizeVariant(t);

    const hits = (list) => list.some((k) => k && (t.includes(k) || flat.includes(normalizeVariant(k))));

    // ① 剔除词
    if (hits(rules.dropPhrases)) return true;

    // ② 开场寒暄：只在"这段没有任何教学内容"时才敢剪
    if (rules.greetingPatterns.length && hits(rules.greetingPatterns)) {
      if (!rules.requireNoTeachingSignalForGreeting) return true;
      // opts.段里有教学信号吗？没有才剪这段的寒暄
      const segHasTeaching = opts.segHasTeaching;
      if (segHasTeaching === false) return true;
      if (segHasTeaching === true) return false;
      // 传不进来就保守：宁可留寒暄，也别把教学内容剪掉
      return false;
    }

    return false;
  }

  /** 这段文本里有没有教学信号（有就说明这段是在讲东西，别当寒暄剪掉） */
  _segHasTeachingSignal(text) {
    const t = String(text || '');
    if (!t) return false;
    return TEACHING_SIGNALS.some((s) => s.re.test(t));
  }

  /* ───────────────────── 口水词剔除（2027-01-02） ───────────────────── */

  /**
   * 把逐句稿摊平成逐字词槽（毫秒时间）。
   * 只认带词级时间的稿子（桌面端随出片请求传上来的 transcript.segments[].words）；
   * 没有词级时间（旧 asr 缓存、纯文本稿）就返回空数组 —— 宁可不动，也不靠猜时间乱剪。
   */
  _fillerTokens(transcript) {
    const segs = Array.isArray(transcript) ? transcript : (transcript?.segments || []);
    const out = [];
    for (const s of segs) {
      for (const w of (Array.isArray(s?.words) ? s.words : [])) {
        const text = String(w?.text ?? '');
        if (!text.trim()) continue;
        const st = Math.round(Number(w.startSec ?? w.start ?? 0) * 1000);
        const en = Math.round(Number(w.endSec ?? w.end ?? 0) * 1000);
        if (!(en > st)) continue;
        const sil = /^<[^>]*>$/.test(text.trim());
        out.push({ st, en, dur: en - st, text, core: text.replace(FILLER_PUNCT_RE, ''), sil });
      }
    }
    out.sort((a, b) => a.st - b.st || a.en - b.en);
    return out;
  }

  /**
   * 在给定的保留区间里挑出口水词，规划"再抠掉哪些小段"。
   *
   * @param {object|Array} transcript 桌面端逐句稿 { segments:[{words:[{text,startSec,endSec}]}] }
   * @param {Array<{st:number,en:number}>} ranges 这段当前要保留的区间（无 cuts 时就是整段）
   * @returns {null|{cuts:Array<{st:number,en:number}>, removed:Array, removedMs:number, keptMs:number, keptSoft:Array}}
   *          没有可剪的 / 剪完太短 → null（调用方保持原区间不动；不因口水词把整段判死）
   */
  _planFillerCuts(transcript, ranges, opts = {}) {
    const F = { ...DEFAULT_FILLER_RULES, ...(loadClipRules().filler || {}), ...(opts.filler || {}) };
    if (F.enabled === false) return null;
    const tokens = this._fillerTokens(transcript);
    if (!tokens.length) return null;
    const inRanges = (Array.isArray(ranges) ? ranges : [])
      .map((r) => ({ st: Number(r.st ?? r.startMs ?? r.start_ms ?? 0), en: Number(r.en ?? r.endMs ?? r.end_ms ?? 0) }))
      .filter((r) => r.en > r.st);
    if (!inRanges.length) return null;
    const totalMs = inRanges.reduce((a, r) => a + (r.en - r.st), 0);
    const inRange = (t) => inRanges.some((r) => t.st >= r.st - 40 && t.en <= r.en + 40 && t.en > r.st + 20 && t.st < r.en - 20);

    const hesitation = new Set(F.hesitation || []);
    const interjection = new Set(F.interjection || []);
    const keepAlways = new Set(F.keepAlways || []);
    const isCand = (t) => !t.sil && t.core.length === 1 && !keepAlways.has(t.core)
      && (interjection.has(t.core) || hesitation.has(t.core));
    const idxs = [];
    for (let i = 0; i < tokens.length; i++) if (isCand(tokens[i]) && inRange(tokens[i])) idxs.push(i);
    if (!idxs.length) return null;

    // 周边语速：前后各取至多 6 个普通字的时长中位数（排除语气词、<sil>、超长拖音）；样本不足 4 个就不判
    const localMedian = (i) => {
      const ds = [];
      for (let k = i - 1; k >= 0 && ds.length < 6; k--) {
        const t = tokens[k];
        if (t.sil || !t.core || isCand(t) || t.dur > 1500) continue;
        ds.push(t.dur);
      }
      for (let k = i + 1; k < tokens.length && ds.length < 12; k++) {
        const t = tokens[k];
        if (t.sil || !t.core || isCand(t) || t.dur > 1500) continue;
        ds.push(t.dur);
      }
      if (ds.length < 4) return null;
      ds.sort((a, b) => a - b);
      return ds[Math.floor(ds.length / 2)];
    };

    const state = new Map(); // token 下标 → { decision:'keep'|'remove', reason }
    const keep = (i, reason) => state.set(i, { decision: 'keep', reason });
    const drop = (i) => state.set(i, { decision: 'remove' });

    // ① 逐个看能不能剪 —— 拖长/示范/疑问感叹/太短，都不动
    for (const i of idxs) {
      const t = tokens[i];
      if (t.dur > F.maxFillerMs) { keep(i, '拖长'); continue; }
      if (t.dur < F.minFillerMs) { keep(i, '太短'); continue; }
      if (/[？?！!]/.test(t.text)) { keep(i, '疑问感叹'); continue; }
      const med = localMedian(i);
      if (med && t.dur > med * F.maxRate) { keep(i, '拖长'); continue; }
    }

    // ② 同字连串：串里有被保护的（多半是笑/唱/长应答）整串留；短促连说只留第一个
    for (let k = 0; k < idxs.length; k++) {
      if (k > 0 && tokens[idxs[k]].core === tokens[idxs[k - 1]].core && tokens[idxs[k]].st - tokens[idxs[k - 1]].en <= 150) continue;
      let j = k + 1;
      while (j < idxs.length && tokens[idxs[j]].core === tokens[idxs[k]].core && tokens[idxs[j]].st - tokens[idxs[j - 1]].en <= 150) j++;
      const run = idxs.slice(k, j);
      if (run.length < 2) { k = j - 1; continue; }
      if (run.some((x) => state.get(x)?.decision === 'keep')) {
        for (const x of run) if (state.get(x)?.decision !== 'keep') keep(x, '连串');
      } else {
        keep(run[0], '连串-留首个');
        for (const x of run.slice(1)) drop(x);
      }
      k = j - 1;
    }

    // ③ 按时间顺序分配呼吸名额和剔除比例：柔和的语气词每 keepOneEveryMs 至少留一处
    const removed = [];
    const keptSoft = [];
    let lastSoftAt = -Infinity;
    const budget = totalMs * (Number(F.maxRemoveRatio) >= 0 ? Number(F.maxRemoveRatio) : 0);
    let used = 0;
    for (const i of idxs) {
      const t = tokens[i];
      const soft = interjection.has(t.core);
      if (state.get(i)?.decision === 'keep') { if (soft) lastSoftAt = t.st; continue; }
      if (soft && F.keepOneEveryMs > 0 && t.st - lastSoftAt >= F.keepOneEveryMs) {
        keep(i, '呼吸');
        keptSoft.push({ t: t.st, text: t.text });
        lastSoftAt = t.st;
        continue;
      }
      if (used + t.dur > budget) { keep(i, '比例上限'); continue; }
      used += t.dur;
      drop(i);
      removed.push({ t: t.st, ms: t.dur, text: t.text, core: t.core });
    }
    if (!removed.length) return null;

    // ④ 把要剪的词落到时间轴：两侧只吃空隙里的 padMs，绝不啃到相邻的字；碎片里没有真字就不要
    const keptToks = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.sil || !t.core) continue;
      if (state.get(i)?.decision === 'remove') continue;
      keptToks.push(t);
    }
    const fragHasSpeech = (a, b) => {
      for (const t of keptToks) {
        if (t.st >= b) break;
        if (t.en <= a) continue;
        if (Math.min(t.en, b) - Math.max(t.st, a) >= 25) return true;
      }
      return false;
    };
    const cutsOut = [];
    for (const r of inRanges) {
      const inR = [];
      for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t.en <= r.st) continue;
        if (t.st >= r.en) break;
        if (t.st >= r.st - 40 && t.en <= r.en + 40) inR.push(i);
      }
      const regions = [];
      for (let k = 0; k < inR.length; k++) {
        if (state.get(inR[k])?.decision !== 'remove') continue;
        let j = k;
        while (j + 1 < inR.length && state.get(inR[j + 1])?.decision === 'remove'
          && tokens[inR[j + 1]].st - tokens[inR[j]].en <= 600) j++;
        const first = tokens[inR[k]];
        const last = tokens[inR[j]];
        const prev = k > 0 ? tokens[inR[k - 1]] : null;
        const next = j + 1 < inR.length ? tokens[inR[j + 1]] : null;
        let cs = Math.max(r.st, first.st - F.padMs);
        let ce = Math.min(r.en, last.en + F.padMs);
        if (prev) cs = Math.max(cs, prev.en);
        if (next) ce = Math.min(ce, next.st);
        if (ce > cs) regions.push({ st: Math.round(cs), en: Math.round(ce) });
        k = j;
      }
      if (!regions.length) { cutsOut.push({ st: Math.round(r.st), en: Math.round(r.en) }); continue; }
      regions.sort((a, b) => a.st - b.st);
      let cur = r.st;
      const frags = [];
      for (const c of regions) {
        if (c.st > cur) frags.push({ st: cur, en: c.st });
        cur = Math.max(cur, c.en);
      }
      if (cur < r.en) frags.push({ st: cur, en: r.en });
      for (const fr of frags) {
        if (fr.en - fr.st < 40) continue;
        if (!fragHasSpeech(fr.st, fr.en)) continue;
        cutsOut.push({ st: Math.round(fr.st), en: Math.round(fr.en) });
      }
    }
    cutsOut.sort((a, b) => a.st - b.st);
    const merged = [];
    for (const c of cutsOut) {
      const last = merged[merged.length - 1];
      if (last && c.st - last.en < 30 && c.st >= last.en - 1) last.en = Math.max(last.en, c.en);
      else merged.push({ ...c });
    }
    const keptMs = merged.reduce((a, c) => a + (c.en - c.st), 0);
    if (!merged.length || keptMs < F.minKeepAfterMs) return null;
    return {
      cuts: merged,
      removed,
      removedMs: removed.reduce((a, x) => a + x.ms, 0),
      keptMs,
      keptSoft,
      // 每个候选的判定结果（排查"为什么这个词没剪"用）
      decisions: idxs.map((i) => ({ t: tokens[i].st, ms: tokens[i].dur, text: tokens[i].text, ...(state.get(i) || {}) })),
      lenBefore: totalMs,
      lenAfter: keptMs
    };
  }

  /**
   * 对选中的段逐段做口水词剔除：有新 cuts 就替换 seg.cuts，没有就原样不动。
   * 提示词之外的第二道保险 —— 选段模型看的是摘要，不会知道哪儿有"嗯、啊"，这一步拿词级时间戳确定性处理。
   *
   * @param {Array<object>} selectedSegments createProject 里正在整理的段（startMs/start_ms 两种字段都认）
   * @param {object} transcript 逐句稿（带 words）
   * @param {string} [tag] 日志前缀
   */
  _applyFillerCuts(selectedSegments, transcript, tag = '') {
    const F = { ...DEFAULT_FILLER_RULES, ...(loadClipRules().filler || {}) };
    if (F.enabled === false) return null;
    if (!transcript || !Array.isArray(selectedSegments) || !selectedSegments.length) return null;
    let segs = 0;
    let count = 0;
    let removedMs = 0;
    let breathe = 0;
    let savedMs = 0;
    let keptSamples = [];
    try {
      for (const seg of selectedSegments) {
        const segSt = Number(seg.startMs ?? seg.start_ms ?? 0);
        const segEn = Number(seg.endMs ?? seg.end_ms ?? 0);
        if (!(segEn > segSt)) continue;
        const ranges = Array.isArray(seg.cuts) && seg.cuts.length
          ? seg.cuts.map((c) => ({ st: Number(c.st), en: Number(c.en) }))
          : [{ st: segSt, en: segEn }];
        const plan = this._planFillerCuts(transcript, ranges);
        if (!plan) continue;
        seg.cuts = plan.cuts;
        segs++;
        count += plan.removed.length;
        removedMs += plan.removedMs;
        breathe += plan.keptSoft.length;
        savedMs += Math.max(0, Number(plan.lenBefore) - Number(plan.lenAfter));
        keptSamples = keptSamples.concat(plan.keptSoft.map((k) => k.text));
      }
    } catch (err) {
      console.warn(`[Clipper] 口水词剔除失败（不阻塞）:`, err.message);
      return null;
    }
    if (!count) return null;
    console.log(`[Clipper] ${tag}口水词剔除：${segs} 段共剔除 ${count} 处（约 ${(removedMs / 1000).toFixed(1)}s，粗剪缩短 ${(savedMs / 1000).toFixed(1)}s），保留呼吸 ${breathe} 处${keptSamples.length ? '（' + keptSamples.slice(0, 8).join(' / ') + '）' : ''}`);
    return { segs, count, removedMs, breathe, savedMs };
  }

  /**
   * 加载直播逐字稿原文，按时间窗切到每个分段上。
   *
   * 为什么必须读原文：段库里只存了 transcript_summary（LLM 写的摘要，且分段失败时
   * 退化成原文前 200 字截断）。运营话术藏在原话里，摘要通常把它省略了——
   * 只看摘要，等于永远找不到"大家预约一下直播"这种句子。
   *
   * @returns {Promise<Map<number, string>>} segmentId → 该段原文
   */
  async _loadSegmentFullTexts(liveVideo, segments) {
    const map = new Map();
    const asrPath = liveVideo?.asr_path;
    if (!asrPath || !existsSync(asrPath) || !Array.isArray(segments)) return map;
    try {
      const data = JSON.parse(readFileSync(asrPath, 'utf-8'));
      const helper = new ASRHelper(this.config);
      const all = helper._normalizeTranscript(data);
      if (!all.length) return map;
      for (const seg of segments) {
        const st = Number(seg.start_ms ?? 0);
        const en = Number(seg.end_ms ?? 0);
        if (!(en > st)) continue;
        const text = all
          .filter((s) => (Number(s.start ?? s.start_ms ?? 0)) < en && (Number(s.end ?? s.end_ms ?? 0)) > st)
          .map((s) => s.text || '')
          .join('');
        if (text) map.set(seg.id, text);
      }
      console.log(`[Clipper] 逐字稿已按段切片：${map.size}/${segments.length} 段拿到原文`);
    } catch (err) {
      console.warn(`[Clipper] 逐字稿切片失败（退化为只看摘要）：${err.message}`);
    }
    return map;
  }

  /**
   * 运营话术段一票否决。
   *
   * 2026-09-27 修了三个问题：
   *  ① 原来写成 seg.summary，而 DB 字段是 transcript_summary——字段名笔误导致
   *     这层保护实际只在看 theme_name（还常常是"待分类"），运营段一路选进成片；
   *  ② 原来要求命中 ≥2 个关键词才否决，只提一次"记得预约直播"的段照样入选；
   *  ③ 原来只看摘要，读不到原文里的运营话术（见 _loadSegmentFullTexts）。
   *
   * @param {object} seg      分段行（DB 原始字段）
   * @param {string} segText  该段逐字稿原文
   */
  _isOperationHeavySegment(seg, segText = '') {
    const text = `${seg.theme_name || ''} ${seg.transcript_summary || ''} ${segText || ''}`;
    const norm = normalizeVariant(text);

    // ① 强运营词：命中一次即否决。
    // 两种形态都要查：原文形态 + 剥离分隔符后的形态（主播常拆字念躲审核，
    // "私\我\开\出\品\订\单" 或 "扣 1" 这种，只看原文必然漏网）。
    for (const k of OP_HARD) {
      if (text.includes(k)) return true;
      if (norm.includes(normalizeVariant(k))) return true;
    }
    // ② 主题名本身被标成运营性质（比如 DeepSeek 直接把它命名为"关注引导"）
    if (/预约|灯牌|粉丝团|私我|加微信|挑战群|关注引导|运营引导|引流转化|导流/i.test(seg.theme_name || '')) return true;
    // ③ 软运营词扎堆（≥2 种不同说法）才算成交煽动，单句不冤枉
    if (OP_SOFT.filter((k) => text.includes(k)).length >= 2) return true;
    return false;
  }

  /**
   * 教学密度打分：把 clip-standard.json 里的教学信号落成确定性规则，不靠 LLM 猜。
   * 手势引导、纠错对比、逐字拆解、声乐术语密度越高，越像能爆的实操段。
   * 分数会写进选段提示词，让 LLM 有据可依——以前它只能看到"待分类"+摘要，等于瞎选。
   */
  _scoreTeachingSignals(text) {
    const t = String(text || '');
    if (!t) return { score: 0, hits: [], density: 0 };
    const hits = [];
    let raw = 0;
    for (const s of TEACHING_SIGNALS) {
      const n = (t.match(new RegExp(s.re.source, 'g')) || []).length;
      if (n > 0) {
        raw += Math.min(n, 3) * s.w; // 同一信号重复最多计 3 次，防止刷分
        hits.push(`${s.name}×${n}`);
      }
    }
    const per100 = t.length > 0 ? (raw / t.length) * 100 : 0;
    // 归一化到 0~1：每百字约 8 次加权信号才算满密度。
    // 分母定 8 是实测出来的：定 3 时一句"我们在讲到混声"就能拉满，
    // 短句虚高会让所有段都变成"高教学密度"，筛选就失去意义了。
    const score = Math.max(0, Math.min(1, per100 / 8));
    return { score: Math.round(score * 100) / 100, hits, density: Math.round(per100 * 100) / 100 };
  }

  /**
   * Vision 复看：给已选中的每段抓一张中点小图，一次 describe 批量打分。
   * 返回 [{segmentId, visualScore 0-1, visualNote}]；模型缺失返回 []（上游按文本决策继续）。
   */
  async _visionReview(videoPath, selectedSegments) {
    // 预检：vision 模型未配置/未下载时连帧都不抓（省 IO）
    try {
      if (typeof this.ollama?.resolveModel === 'function' && !this.ollama.resolveModel('vision')) return [];
    } catch { return []; }
    const maxFrames = Math.min(this.config.clipper?.visionMaxFrames ?? 8, selectedSegments.length);
    const targets = selectedSegments.slice(0, maxFrames);
    const tempDir = this.config.upload?.tempDir || join(__dirname, '..', '..', 'upload', 'temp');
    try { mkdirSync(tempDir, { recursive: true }); } catch { /* ignore */ }
    const tag = Date.now();
    const shots = [];
    try {
      for (let i = 0; i < targets.length; i++) {
        const s = targets[i];
        const midSec = ((s.start_ms || 0) + (s.end_ms || 0)) / 2 / 1000;
        const out = join(tempDir, `vision_${tag}_${i}.jpg`);
        try {
          await this.ffmpeg.extractFrameAt(videoPath, midSec, out, 384);
          shots.push({ seg: s, file: out });
        } catch (err) {
          console.warn(`[Clipper] Frame grab failed seg ${s.id}: ${String(err.message).slice(0, 100)}`);
        }
      }
      if (!shots.length) return [];
      const { readFileSync } = await import('fs');
      const images = shots.map(x => { try { return readFileSync(x.file).toString('base64'); } catch { return null; } }).filter(Boolean);
      if (!images.length) return [];
      const list = shots.map((x, i) => `${i}号：${x.seg.role || 'body'}段《${(x.seg.theme_name || '').slice(0, 16)}》`).join('\n');
      const text = await this.ollama.describe(images,
        `你是短视频画面导演。给下面每张剧照的“视觉爆款价值”打分（人物状态/表情张力/画面信息量/封面潜力综合）。只输出JSON：{"verdicts":[{"idx":序号,"visual_score":0-1,"note":"十字内点评"}]}\n${list}`,
        { timeout: 300000, maxTokens: 1024, think: false });
      if (!text) return [];
      const fence = String(text).match(/```(?:json)?\s*([\s\S]*?)```/);
      const arr = (() => { try { return (JSON.parse((fence ? fence[1] : String(text).slice(String(text).indexOf('{'))).trim()).verdicts) || []; } catch { return []; } })();
      return arr.map(r => ({
        segmentId: shots[Number(r.idx)] ? (shots[Number(r.idx)].seg.id ?? shots[Number(r.idx)].seg.segment_index) : null,
        visualScore: Number(r.visual_score),
        visualNote: String(r.note || '').slice(0, 30),
      })).filter(v => v.segmentId != null && Number.isFinite(v.visualScore));
    } finally {
      const { unlinkSync } = await import('fs');
      for (const x of shots) { try { unlinkSync(x.file); } catch { /* ignore */ } }
    }
  }

  /**
   * 评估一段的开头钩子强弱（0~1）。
   *
   * 2026-12-29 修：
   *  ① 以前拿 transcript_summary（那是「讲解咬字清晰与腔体关系」这种主题摘要，不是开场白）
   *     当开场原文喂给英文提示词，模型只能回「太学术、不是钩子」→ 所有段一律 0.1~0.2，
   *     把分析阶段本来正常的 0.75 也覆盖成 0.2。
   *  ② 现在优先用该段逐字稿原文开头（options.openingText）；没有逐字稿时不再让模型凭摘要瞎打分，
   *     直接沿用分析阶段的 hook_quality（那时它看过原文）。提示词同步改成中文评分档位。
   */
  async _extractHook(segment, videoPath, options = {}) {
    const clamp01 = (x) => Math.max(0, Math.min(1, Number.isFinite(Number(x)) ? Number(x) : 0.5));
    const baseQ = clamp01(Number(segment.hook_quality ?? 0.5));
    const summary = String(segment.transcript_summary || '');
    const rawText = String(options.openingText || '').trim();
    // 历史素材 asr_path 为空时没有逐字稿；摘要偶有退化成本文前 200 字截断的（旧版分析），
    // 这种带口语特征/长度才当开场原文用，真正的主题摘要不冒充开场白。
    const summaryLooksRaw = summary.length >= 40 && /[我你他咱这那吧啊呢嘛？?]/.test(summary);
    const opening = rawText || (summaryLooksRaw ? summary : '');
    const fallback = (note) => ({
      has_hook: baseQ >= this.minHookQuality,
      hook_type: 'unknown',
      hook_quality: baseQ,
      suggested_hook_text: '',
      notes: note
    });
    if (!this.ollama) return fallback('No LLM available for hook analysis');
    if (!opening) return fallback(`无逐字稿原文（仅有主题摘要「${summary.slice(0, 20)}」），沿用分析阶段钩子分 ${baseQ.toFixed(2)}`);

    const hookText = opening.substring(0, 200);
    const userPrompt = `段主题：《${segment.theme_name || '未分类'}》
时长：${Math.round(((segment.end_ms || 0) - (segment.start_ms || 0)) / 1000)} 秒
开头原文：「${hookText}」

按系统提示的评分档位给出结果。`;

    try {
      const result = await this.ollama.generate(HOOK_EXTRACT_PROMPT, userPrompt, {
        maxTokens: 400,
        timeout: 300000,
        temperature: 0.3,
        parseJson: true,
        think: false,
        tier: 'heavy',
      });
      let q = Number(result?.hook_quality);
      if (!Number.isFinite(q)) q = baseQ;
      if (q > 1) q = q / 100;            // 兼容模型输出 0~100
      q = clamp01(q);
      return {
        has_hook: result?.has_hook === true || q >= this.minHookQuality,
        hook_type: result?.hook_type || 'none',
        hook_quality: Math.round(q * 100) / 100,
        suggested_hook_text: result?.suggested_hook_text || '',
        notes: result?.notes || ''
      };
    } catch (err) {
      console.warn(`[Clipper] Hook LLM analysis failed: ${err.message}`);
      return fallback(`Fallback: ${err.message}`);
    }
  }

  /**
   * 从历史评审意见 / 全局经验 / 记忆库里解析"指定开头《…》"的硬约束。
   * 支持写法：指定开头《x》 / 开头用《x》 / 必须以《x》开头 / 《x》作为开头。
   * 返回 { text, source }，text 为空表示本期无此约束。
   */
  _resolveOpeningRule(liveVideoId, feedbackBlock = [], lessons = []) {
    const patterns = [
      /(?:指定|要求|必须|请|要)?\s*开头(?:用|要|是|为|使用)?\s*[《【"“]([^》】"”]{1,40})[》】"”]/,
      /[《【"“]([^》】"”]{1,40})[》】"”]\s*(?:作为|当|做)\s*(?:开头|片头|首段|第一段)/,
    ];
    // 窗口法兜底：书名号内容前后 12 字窗口里出现"开头/开场/首段/片头"即视为指定开头。
    // 桌面端真实写法"[桌面端指定开头]…以它为开头剪出完整爆款：《我的老师是如何训练？》"
    // 严格式匹配不到；而"《直播分享故事》…指定新开头重找"这类打回意见窗口里没有"开头"，
    // 不会被误判成"以《直播分享故事》开头"。
    const openRe = /[《【"“]([^》】"”]{1,40})[》】"”]/g;
    const pickWindow = (t) => {
      openRe.lastIndex = 0;
      let m;
      while ((m = openRe.exec(t))) {
        const win = t.slice(Math.max(0, m.index - 12), m.index + m[0].length + 12);
        if (/开头|开场|首段|片头/.test(win)) return m[1].trim();
      }
      return null;
    };
    const scan = (texts) => {
      for (const raw of texts) {
        const t = String(raw || '');
        for (const re of patterns) {
          const m = t.match(re);
          if (m && m[1]) return m[1].trim();
        }
        const win = pickWindow(t);
        if (win) return win;
      }
      return null;
    };
    // 越靠后的意见越新，优先级更高 → 先扫最近的
    const texts = [
      ...(feedbackBlock || []).slice().reverse(),
      ...(lessons || []).map(l => l.text || l).reverse(),
    ];
    let text = scan(texts);
    if (!text) {
      try {
        const memOpening = this.store.getOpeningPreference?.();
        if (memOpening) text = String(memOpening).trim();
      } catch { /* ignore */ }
    }
    return { text: text || '', source: text ? 'history' : 'none' };
  }

  /**
   * 在本次直播的分段里定位"指定开头"对应的 Segment（主题名/摘要文本匹配）。
   * 命中多个时取钩子分最高、时间最靠前者；定位不到返回 null（降级为提示词约束）。
   */
  _locateOpeningSegment(segments, openingText) {
    if (!openingText || !segments?.length) return null;
    const clean = (s) => String(s || '').replace(/[《》【】"“”'\s]/g, '').toLowerCase();
    const needle = clean(openingText);
    if (!needle) return null;
    const hit = (seg) => {
      const theme = clean(seg.theme_name);
      const summary = clean(seg.transcript_summary);
      if (theme && (theme.includes(needle) || needle.includes(theme))) return true;
      if (summary.length >= 4 && (summary.includes(needle) || (needle.length >= 4 && needle.includes(summary.slice(0, 8))))) return true;
      return false;
    };
    const candidates = segments.filter(hit);
    if (candidates.length === 0) return null;
    return candidates.sort((a, b) =>
      (b.hook_quality || 0) - (a.hook_quality || 0) || (a.start_ms || 0) - (b.start_ms || 0))[0];
  }

  /**
   * 被用户打回过的分段 id（本场 feedback 里点名的），新建项目时自动排除。
   */
  _rejectedSegmentIds(liveVideoId) {
    try {
      const fb = this.store.getFeedbackByLive?.(liveVideoId, 20) || [];
      const ids = [];
      for (const f of fb) {
        try {
          const arr = JSON.parse(f.segment_ids || '[]');
          if (Array.isArray(arr)) ids.push(...arr);
        } catch { /* ignore */ }
      }
      return ids;
    } catch {
      return [];
    }
  }

  /**
   * Resume a paused project after user answers queries.
   */
  async resumeProject(projectId) {
    const pendingQueries = this.store.getPendingUserQueries(20);
    const projectQueries = pendingQueries.filter(q => q.project_id === projectId);

    if (projectQueries.length === 0) {
      // No pending queries, proceed to clipping
      console.log(`[Clipper] No pending queries for project ${projectId}, proceeding to clip`);
      return this.clip(projectId);
    }

    console.log(`[Clipper] Project ${projectId} still has ${projectQueries.length} pending queries`);
    return { projectId, status: 'pending_review', pendingQueries: projectQueries.length };
  }
}

function extname(path) {
  const lastDot = path.lastIndexOf('.');
  return lastDot >= 0 ? path.slice(lastDot) : '';
}

export default Clipper;
