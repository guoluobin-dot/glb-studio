/**
 * Content Generator - 字幕/标题/封面生成器
 *
 * For each clip project, generates:
 * 1. Subtitle (.srt) from ASR transcript aligned with clip timestamps
 * 2. Video title overlay (text at top of video, styled)
 * 3. First-frame cover image with title text burned in
 *
 * All powered by Ollama for text generation, ffmpeg for video/image processing.
 */

import { existsSync, mkdirSync, writeFileSync, readFileSync, statSync, readdirSync, unlinkSync, copyFileSync } from 'fs';
import { join, dirname, basename, extname } from 'path';
import { fileURLToPath } from 'url';
import { createHash } from 'crypto';
import { tmpdir } from 'os';
import { FFmpegHelper, escapeDrawtext, escapeSubtitlesPath, escapeFilterPath } from '../analyzer/ffmpeg-helper.js';
import { ASRHelper } from '../analyzer/asr-helper.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const TITLE_GENERATION_PROMPT = `You are a viral short video title writer. Create compelling, click-worthy titles for short videos.

Given a video's theme, transcript summary, and learned patterns from historical hit videos, generate titles.

Output strict JSON:
{
  "titles": [
    {
      "text": "The title text (can include emoji)",
      "style": "shocking | curiosity | benefit | urgency | story | question",
      "target_emotion": "surprise | curiosity | excitement | FOMO | empathy",
      "character_count": number
    }
  ],
  "recommendation": "which title to use and why"
}

Rules:
- Titles should be 15-30 Chinese characters or 30-60 English characters
- Use psychological hooks: numbers, questions, "you won't believe", "secret", "finally", "stop doing X", "the real reason"
- Match the emotional tone of the video content
- Can include 1-2 relevant emoji for visual impact`;

const COVER_PROMPT = `You are a thumbnail/cover designer AI. Given a video's theme and key moments, suggest how to design an eye-catching first-frame cover.

Output strict JSON:
{
  "suggested_layout": "center_text | split_screen | reaction_face | product_focus | before_after",
  "title_placement": "top | center | bottom",
  "color_scheme": {
    "background": "hex color",
    "text": "hex color",
    "accent": "hex color"
  },
  "text_elements": [
    {
      "text": "main title text",
      "position": "top_center | center | bottom_center",
      "font_size": "large | medium | small"
    }
  ],
  "visual_elements": ["arrows", "circles", "contrast", "blur_background", "bright_colors"],
  "notes": "design reasoning"
}`;

/** 声乐教学领域词表（字幕纠错用，2026-09-27）：老板给定 + 领域扩充。ASR 同音字错误（混声→混生、声带→生带）对照此表由 LLM 纠正。 */
const SINGING_TERMS = [
  '混声', '声带', '关闭唱法', '气息', '共鸣', '假声', '真声', '头声', '咽音', '开嗓', '护嗓',
  '胸腔共鸣', '鼻腔共鸣', '头腔共鸣', '口腔共鸣', '喉头', '喉位', '声带闭合', '闭合不良',
  '音准', '音域', '音色', '节拍', '节奏', '咬字', '吐字', '归韵', '字头', '字腹', '字尾',
  '前鼻音', '后鼻音', '翘舌音', '平舌音', '开口音', '闭口音',
  '高音', '低音', '中音', '强混', '弱混', '平衡混', '气声', '气泡音', '颤音', '滑音', '转音', '尾音',
  '横膈膜', '丹田', '腹式呼吸', '胸式呼吸', '偷气', '换气', '叹气',
  '哼鸣', '唇颤音', '打嘟', '麦克风', '返听', '修音', '跑调', '破音', '走音', '音阶', '调式', '五音不全',
  '洪湖水浪打浪', '月亮在天上', '五星红旗', '我和我的祖国', '搀扶',
];

/* ────────────────── ASS 字幕样式辅助 ────────────────── */

/**
 * #RRGGBB -> ASS 的 &HAABBGGRR。
 *
 * ASS 是 **BGR** 不是 RGB。直接把 #RRGGBB 塞给 PrimaryColour 会得到
 * 红蓝互换的颜色。以前字幕固定白色（#FFFFFF 两种写法一样）所以一直没暴露，
 * 一旦用户选了别的颜色就会发现"颜色不对"。
 * alpha 在 ASS 里是**反向**的：00 = 不透明，FF = 全透明。
 */
function assColorFromHex(hex) {
  const h = String(hex).replace('#', '');
  const r = h.slice(0, 2);
  const g = h.slice(2, 4);
  const b = h.slice(4, 6);
  return `00${b}${g}${r}`.toUpperCase();
}

/**
 * ASS 的 force_style 用逗号分隔字段，值里带逗号/等号/花括号会把整串解析搞乱
 * （表现为字幕样式全部丢失或 ffmpeg 直接报错）。
 */
function sanitizeAssField(v) {
  return String(v ?? '').replace(/[,=}{]/g, ' ').trim();
}

/* ────────────────── 渲染文案 & 字体工具（2026-12-31） ────────────────── */

/**
 * drawtext（libfreetype + 中文字体）画不了 emoji / 象形符号 / 变体选择符，
 * 留着就会在封面和标题上变成一排「□」。渲染前统一去掉，只保留能正常显示的字符。
 * 标题数据本身（给平台填的文案）不受影响，这里只处理烧进画面的文本。
 */
export function sanitizeRenderText(input) {
  return String(input ?? '')
    .replace(/[\u200D\u20E3\uFE0E\uFE0F]/g, '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{1F1E6}-\u{1F1FF}]/gu, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

const CJK_TEXT_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/;

function hasCJK(text) {
  return CJK_TEXT_RE.test(String(text || ''));
}

/* ────────────────── 画面文字智能换行（2026-12-31） ────────────────── */

/** 估算单个字符宽度（以字号为 1em 单位）：中文/全角 1em，英文数字约 0.55em */
function charWidthEm(ch) {
  if (!ch) return 0;
  const code = ch.codePointAt(0);
  if (code >= 0x2E80) return 1; // CJK / 全角标点
  if (ch === ' ') return 0.32;
  if (/[iIl1.,:;'!|]/.test(ch)) return 0.34;
  if (/[A-Z]/.test(ch)) return 0.68;
  if (/[a-z0-9]/.test(ch)) return 0.56;
  return 0.6;
}

function measureTextEm(text) {
  let w = 0;
  for (const ch of Array.from(String(text || ''))) w += charWidthEm(ch);
  return w;
}

const WRAP_CLOSE_PUNCT_RE = /^[，。！？；：、,.!?;:）)】》”’…—]+$/;
const WRAP_OPEN_PUNCT_RE = /^[（(【《“‘]+$/;
const WRAP_ENDS_PUNCT_RE = /[，。！？；：、,.!?;:）)】》”’…—]$/;

/**
 * 把文案切成“不可再拆的词”：
 * 优先用 Intl.Segmenter 做中文分词（声带/激活/只是 等词不会被拆到两行），
 * 标点粘在前一个词上，开引号/括号粘在后一个词上；没有 Segmenter 时回退成
 * ASCII 单词整体 + 中文单字。词内绝不换行，除非整个词本身宽过一行。
 */
function wrapTextUnits(clean) {
  let raw = [];
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      const seg = new Intl.Segmenter('zh', { granularity: 'word' });
      for (const part of seg.segment(clean)) {
        if (part && part.segment) raw.push(part.segment);
      }
    }
  } catch { raw = []; }
  if (!raw.length) {
    let i = 0;
    while (i < clean.length) {
      const ch = clean[i];
      if (/\s/.test(ch)) {
        raw.push(' ');
        i++;
      } else if (/[A-Za-z0-9]/.test(ch)) {
        let j = i + 1;
        while (j < clean.length && /[A-Za-z0-9'’_-]/.test(clean[j])) j++;
        raw.push(clean.slice(i, j));
        i = j;
      } else {
        raw.push(ch);
        i++;
      }
    }
  }
  const units = [];
  let pendingOpen = '';
  const pushUnit = (text) => {
    if (!text) return;
    units.push({
      text,
      space: false,
      width: measureTextEm(text),
      punctEnd: WRAP_ENDS_PUNCT_RE.test(text),
    });
  };
  for (const seg of raw) {
    if (!seg) continue;
    if (/^\s+$/.test(seg)) {
      if (pendingOpen) {
        pushUnit(pendingOpen);
        pendingOpen = '';
      }
      units.push({ text: ' ', space: true, width: charWidthEm(' '), punctEnd: false });
      continue;
    }
    if (WRAP_OPEN_PUNCT_RE.test(seg)) {
      pendingOpen += seg;
      continue;
    }
    if (WRAP_CLOSE_PUNCT_RE.test(seg)) {
      while (units.length && units[units.length - 1].space) units.pop();
      if (units.length && !pendingOpen) {
        const prev = units[units.length - 1];
        prev.text += seg;
        prev.width = measureTextEm(prev.text);
        prev.punctEnd = true;
      } else {
        pushUnit(pendingOpen + seg);
        pendingOpen = '';
      }
      continue;
    }
    const text = pendingOpen ? pendingOpen + seg : seg;
    pendingOpen = '';
    const prev = units.length ? units[units.length - 1] : null;
    if (prev && !prev.space && Array.from(text).length === 1 && CJK_TEXT_RE.test(text) && prev.text === text) {
      // 分词器会把“试试”拆成两个“试”，合并同字叠词，避免在叠词中间断行
      prev.text += text;
      prev.width = measureTextEm(prev.text);
      continue;
    }
    pushUnit(text);
  }
  if (pendingOpen) pushUnit(pendingOpen);
  while (units.length && units[0].space) units.shift();
  while (units.length && units[units.length - 1].space) units.pop();
  return units;
}

/**
 * 按像素宽度把文案折成多行：
 * 1) 只在词边界/标点后断行，绝不把“声带”“激活”这类词拆开；
 * 2) 行数取能放下的最少行数；
 * 3) 同样行数下用 DP 把每行宽度尽量均分，并优先在标点后断行。
 */
function wrapTextLines(text, fontSize, maxWidth) {
  const clean = String(text || '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const maxEm = Math.max(1, maxWidth / Math.max(1, fontSize));
  const units = wrapTextUnits(clean);
  if (!units.length) return [];

  // 单个词本身宽过一行时，才允许按字符拆开（例如超长英文单词/网址）
  const tokens = [];
  for (const u of units) {
    if (u.space || u.width <= maxEm + 1e-6) {
      tokens.push(u);
      continue;
    }
    let cur = '';
    let curW = 0;
    for (const ch of Array.from(u.text)) {
      const cw = charWidthEm(ch);
      if (cur && curW + cw > maxEm) {
        tokens.push({ text: cur, space: false, width: curW, punctEnd: WRAP_ENDS_PUNCT_RE.test(cur) });
        cur = '';
        curW = 0;
      }
      cur += ch;
      curW += cw;
    }
    if (cur) tokens.push({ text: cur, space: false, width: curW, punctEnd: WRAP_ENDS_PUNCT_RE.test(cur) });
  }

  const n = tokens.length;
  const totalWidth = measureTextEm(clean);
  const minL = Math.max(1, Math.ceil((totalWidth - 1e-6) / maxEm));

  // 贪心行数作为可行上界，DP 只需要在 minL..greedyL 之间找
  let greedyL = 0;
  for (let i = 0; i < n;) {
    while (i < n && tokens[i].space) i++;
    if (i >= n) break;
    let w = 0;
    let j = i;
    for (; j < n; j++) {
      if (tokens[j].space) { w += tokens[j].width; continue; }
      if (w + tokens[j].width > maxEm + 1e-6 && j > i) break;
      w += tokens[j].width;
    }
    greedyL++;
    i = j > i ? j : i + 1;
  }
  if (!greedyL) return [clean];
  const maxL = Math.min(n, Math.max(greedyL, minL));

  const lineInfo = (start, end) => {
    const rawText = tokens.slice(start, end).map((t) => t.text).join('');
    const line = rawText.trim();
    let next = end;
    let spaced = false;
    while (next < n && tokens[next].space) { spaced = true; next++; }
    const lastNonSpace = (() => {
      let k = end - 1;
      while (k >= start && tokens[k].space) k--;
      return k >= start ? tokens[k] : null;
    })();
    const goodBreak = next >= n || spaced || Boolean(lastNonSpace && lastNonSpace.punctEnd);
    return { line, width: measureTextEm(line), next, goodBreak };
  };

  for (let L = minL; L <= maxL; L++) {
    const target = totalWidth / L;
    const dp = Array.from({ length: L + 1 }, () => new Array(n + 1).fill(Infinity));
    const prev = Array.from({ length: L + 1 }, () => new Array(n + 1).fill(-1));
    dp[0][0] = 0;
    for (let l = 1; l <= L; l++) {
      for (let state = 0; state <= n; state++) {
        const baseCost = dp[l - 1][state];
        if (!Number.isFinite(baseCost)) continue;
        let start = state;
        while (start < n && tokens[start].space) start++;
        if (start >= n) continue;
        let w = 0;
        for (let j = start; j < n; j++) {
          if (tokens[j].space) { w += tokens[j].width; continue; }
          if (w + tokens[j].width > maxEm + 1e-6) break;
          w += tokens[j].width;
          const info = lineInfo(start, j + 1);
          if (!info.line || info.width > maxEm + 1e-6) continue;
          const diff = info.width - target;
          const cost = baseCost + diff * diff + (info.goodBreak ? 0 : 0.04);
          if (cost < dp[l][info.next]) {
            dp[l][info.next] = cost;
            prev[l][info.next] = start;
          }
        }
      }
    }
    if (Number.isFinite(dp[L][n])) {
      const lines = [];
      let end = n;
      for (let l = L; l >= 1; l--) {
        const start = prev[l][end];
        if (start < 0) break;
        lines.unshift(tokens.slice(start, end).map((t) => t.text).join('').trim());
        end = start;
      }
      if (lines.length === L && lines.every(Boolean)) return lines;
    }
  }

  // 极端情况兜底：按词贪心折行，仍然不拆词
  const lines = [];
  for (let i = 0; i < n;) {
    while (i < n && tokens[i].space) i++;
    if (i >= n) break;
    let w = 0;
    let j = i;
    let text = '';
    for (; j < n; j++) {
      if (tokens[j].space) {
        if (text) { w += tokens[j].width; text += tokens[j].text; }
        continue;
      }
      if (w + tokens[j].width > maxEm + 1e-6 && text) break;
      w += tokens[j].width;
      text += tokens[j].text;
    }
    const line = text.trim();
    if (line) lines.push(line);
    i = j > i ? j : i + 1;
  }
  return lines.length ? lines : [clean];
}

/**
 * 封面文字投影参数（0=关闭；1..10 越大投影越重）。
 * 偏移按实际字号缩放，保证 720p/1080p/横竖屏观感一致；预览端使用同一公式。
 */
function coverTextShadowSpec(textShadow, fontSize) {
  const s = Number.isFinite(Number(textShadow)) ? Math.max(0, Math.min(10, Number(textShadow))) : 4;
  if (!(s > 0)) return null;
  const offset = Math.max(1, Math.round(Math.max(1, fontSize) * (0.05 + s * 0.008)));
  const opacity = Math.min(0.85, 0.25 + s * 0.06);
  return { offset, opacity: Math.round(opacity * 100) / 100 };
}

/**
 * 自动换行 + 自动缩字号：从 baseSize 往下试，直到行数 ≤ maxLines 且每行都不超宽。
 * autoWrap=false 时按单行处理（只缩字号不换行），仍然保证不会左右被裁。
 */
function fitTextBlock(text, baseSize, maxWidth, { maxLines = 3, autoWrap = true, minRatio = 0.55 } = {}) {
  const clean = String(text || '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  const maxSize = Math.max(10, Math.round(baseSize));
  if (!clean) return { fontSize: maxSize, lines: [] };
  const minSize = Math.max(8, Math.round(baseSize * minRatio));
  const lineCap = autoWrap ? maxLines : 1;
  for (let size = maxSize; size >= minSize; size--) {
    const lines = wrapTextLines(clean, size, maxWidth);
    if (lines.length <= lineCap) return { fontSize: size, lines };
    if (!autoWrap) continue;
  }
  // 缩到最小字号仍多于 maxLines：允许自然多行（宁可多一行，也不能丢字/裁字）
  const lines = wrapTextLines(clean, minSize, maxWidth);
  return { fontSize: minSize, lines };
}

/** 只带拉丁字形的字体：标题/字幕里有中文时不能选它们，否则整行变豆腐块 */
const LATIN_ONLY_FONTS = new Set(['Arial', 'Times New Roman', 'Segoe UI', 'Impact']);

/** 剪映模板字体缓存里那些文件名 → 展示名（界面下拉用的名字） */
const JIANYING_FONT_ALIASES = {
  'SmileySans-Oblique': '得意黑',
  'SourceHanSansCN-Heavy': '思源黑体 Heavy',
  'SourceHanSerifCN-Heavy': '思源宋体 Heavy',
  'HelloFont ID DunDunTi': '钝钝体',
  'HelloFont ID HeiTang': '黑糖体',
  'HelloFont ID JiXieTi': '机械体',
  'HelloFont ID JiangHuTi': '江湖体',
  'HelloFont ID YouQiTi': '油漆体',
  'HelloFont ID Pinocchio': '匹诺曹体',
  'Hellofont ID DaZiBao': '大字报体',
  'Hellofont ID LieJinTi': '烈金体',
};

/** 系统字体显示名 → ASS/libass 能认的家族名（drawtext 走 fontfile 用不到这层） */
const ASS_SYSTEM_FAMILY = {
  '微软雅黑': 'Microsoft YaHei',
  '微软雅黑粗体': 'Microsoft YaHei',
  '黑体': 'SimHei',
  '宋体': 'SimSun',
  '楷体': 'KaiTi',
  '仿宋': 'FangSong',
  '思源黑体': 'Noto Sans SC',
  '思源宋体': 'Noto Serif SC',
  '苹方': 'PingFang SC',
  'Arial': 'Arial',
  'Times New Roman': 'Times New Roman',
  'Segoe UI': 'Segoe UI',
  'Impact': 'Impact',
};

/**
 * 读字体文件 name 表里的家族名（libass 的 FontName 必须写字体内部家族名，
 * 而不是文件名：新青年体.ttf 的家族名是 "WenYue XinQingNianTi (Non-Commercial Use) W8"）。
 * 支持 ttf/otf/ttc；解析失败返回空串，调用方回退到展示名。
 */
export function readFontFamilyName(file) {
  try {
    const b = readFileSync(file);
    let base = 0;
    if (b.toString('ascii', 0, 4) === 'ttcf') base = b.readUInt32BE(12);
    if (b.length < base + 12) return '';
    const numTables = b.readUInt16BE(base + 4);
    let nameOff = -1;
    for (let i = 0; i < numTables; i++) {
      const p = base + 12 + i * 16;
      if (p + 16 > b.length) break;
      if (b.toString('ascii', p, p + 4) === 'name') {
        nameOff = b.readUInt32BE(p + 8);
        break;
      }
    }
    if (nameOff < 0 || nameOff + 6 > b.length) return '';
    const count = b.readUInt16BE(nameOff + 2);
    const strOff = nameOff + b.readUInt16BE(nameOff + 4);
    const recs = [];
    for (let i = 0; i < count; i++) {
      const r = nameOff + 6 + i * 12;
      if (r + 12 > b.length) break;
      const platform = b.readUInt16BE(r);
      const lang = b.readUInt16BE(r + 4);
      const nameId = b.readUInt16BE(r + 6);
      const len = b.readUInt16BE(r + 8);
      const off = strOff + b.readUInt16BE(r + 10);
      if (![1, 16].includes(nameId) || off + len > b.length) continue;
      let s = '';
      if (platform === 3 || platform === 0) {
        const raw = b.subarray(off, off + len);
        const sw = Buffer.alloc(len);
        for (let k = 0; k + 1 < len; k += 2) { sw[k] = raw[k + 1]; sw[k + 1] = raw[k]; }
        s = sw.toString('utf16le');
      } else if (platform === 1) {
        s = b.toString('latin1', off, off + len);
      }
      if (s) recs.push({ platform, lang, nameId, s: s.trim() });
    }
    // 优先英文家族名（libass 在无 fontconfig 配置时对英文名匹配最稳）
    const pick = (cond) => recs.find(cond)?.s || '';
    return (
      pick((x) => x.nameId === 16 && x.platform === 3 && x.lang === 0x409)
      || pick((x) => x.nameId === 1 && x.platform === 3 && x.lang === 0x409)
      || pick((x) => x.nameId === 16 && x.platform === 3)
      || pick((x) => x.nameId === 1 && x.platform === 3)
      || pick((x) => x.nameId === 1)
      || ''
    );
  } catch {
    return '';
  }
}

/**
 * 检查粗剪/成片音画时间轴是否异常（旧切片预卷、拼接错位、容器时长虚长等）。
 * 返回 null 表示通过；否则返回问题列表与实测值，供出片前自动重建/告警。
 */
export function roughcutTimingIssue(meta) {
  const streams = Array.isArray(meta?.streams) ? meta.streams : [];
  const v = streams.find((s) => s.codec_type === 'video');
  const a = streams.find((s) => s.codec_type === 'audio');
  if (!v || !a) return null;
  const vStart = Number(v.start_time) || 0;
  const aStart = Number(a.start_time) || 0;
  const vDur = Number(v.duration) || 0;
  const aDur = Number(a.duration) || 0;
  const fmtDur = Number(meta?.format?.duration) || 0;
  const issues = [];
  if (Math.abs(vStart - aStart) > 0.12) issues.push(`音画起点差 ${(vStart - aStart).toFixed(3)}s`);
  if (vDur > 0 && aDur > 0 && Math.abs(vDur - aDur) > 0.25) issues.push(`音画时长差 ${(aDur - vDur).toFixed(3)}s`);
  if (fmtDur > 0 && vDur > 0 && Math.abs(fmtDur - vDur) > 0.5) issues.push(`容器比视频长 ${(fmtDur - vDur).toFixed(3)}s`);
  return issues.length ? { issues, vStart, aStart, vDur, aDur, fmtDur } : null;
}

export class ContentGenerator {
  constructor(ollama, store, config) {
    this.ollama = ollama;
    this.store = store;
    this.config = config;
    this.ffmpeg = new FFmpegHelper();
    this.asr = new ASRHelper(config);
    this.finishedDir = config.output?.finishedDir || join(__dirname, '..', '..', 'output', 'finished');
    this._running = new Set(); // 防并发：同一项目同时只允许一个包装任务（看板手动+调度器自动会撞车）
  }

  /**
   * Generate all content for a clip project.
   *
   * @param {number} projectId
   * @param {object} [options]
   * @param {boolean} [options.subtitles=true]  是否产出字幕
   * @param {boolean} [options.covers=true]      是否产出封面
   * @param {boolean} [options.title=true]       是否烧标题（关掉只给文案不合成）
   * @param {string}  [options.titleText]        指定标题文案（不指定则由模型生成）
   * @returns {Promise<{outputDir: string, titles: Array, subtitles: Array, covers: Array, finalVideos: Array}>}
   */
  async generateAll(projectId, options = {}) {
    if (this._running.has(projectId)) {
      throw new Error('该项目正在包装中（可能调度器也在跑），请稍候再试');
    }
    // 归一化:调用方可能传字符串("false")或干脆不传,不归一化会把关掉的开关当真值用
    const want = (v, dflt) => {
      if (v === undefined || v === null) return dflt;
      if (typeof v === 'string') return v !== 'false' && v !== '0' && v !== '';
      return Boolean(v);
    };
    this._running.add(projectId);
    try {
      const project = this.store.getClipProject(projectId);
      if (!project) throw new Error(`Clip project not found: ${projectId}`);
      // 视频信息:自动变焦要用关键帧(情绪/能量峰),没有依据就只能在整片上乱推
      // 2026-12-31 修复：原先把 project 写在后面导致 ReferenceError，且查询了不存在的
      // emotion 列、只取 draft，异常又被静默吞掉，keyframes 永远是空的。改用真实列：
      // hook_quality(钩子强度) + viral_potential(传播潜力) + theme_confidence(主题置信度)。
      let keyframes = [];
      try {
        const segs = this.store.db
          .prepare(
            `SELECT start_ms, end_ms, hook_quality, viral_potential, theme_confidence FROM live_segments
              WHERE live_video_id = ? AND status != 'superseded' ORDER BY segment_index`
          )
          .all(project.live_video_id) || [];
        keyframes = segs
          .map((s) => ({
            sec: ((Number(s.start_ms) || 0) + (Number(s.end_ms) || 0)) / 2000,
            score: Math.max(0, Math.min(1,
              (Number(s.hook_quality) || 0) * 0.55
              + (Number(s.viral_potential) || 0) * 0.3
              + (Number(s.theme_confidence) || 0) * 0.15))
          }))
          .filter((k) => k.sec > 0 && k.score > 0);
      } catch (err) {
        console.warn(`[ContentGenerator] 取自动变焦关键帧失败（跳过自动变焦）: ${err.message}`);
      }

      return await this._generateAllInner(projectId, {
        transcript: options.transcript,
        subtitles: want(options.subtitles, true),
        covers: want(options.covers, true),
        title: want(options.title, true),
        titleText: typeof options.titleText === 'string' ? options.titleText.trim() : '',

        // 画面处理
        vertical: want(options.vertical, true),
        captionStyle: typeof options.captionStyle === 'string' ? options.captionStyle : 'auto',
        coldOpen: want(options.coldOpen, false),
        titleCard: want(options.titleCard, false),
        autoZoom: want(options.autoZoom, false),
        keyframes,
        watermark: typeof options.watermark === 'string' ? options.watermark.trim() : '',

        // 音频
        bgmPath: typeof options.bgmPath === 'string' && options.bgmPath.trim() ? options.bgmPath.trim() : '',
        bgmVolume: Number.isFinite(Number(options.bgmVolume)) ? Math.max(0, Math.min(1, Number(options.bgmVolume))) : 0.22,
        duckBgm: want(options.duckBgm, true),
        sfx: want(options.sfx, false),
        sfxAt: Array.isArray(options.sfxAt) ? options.sfxAt.map(Number).filter(Number.isFinite) : [],
        // 2026-10-21：响度标准化开关。直播录音电平忽大忽小（口播远麦/近麦混着来），
        // 原先主音轨一路直通，成片音量全凭运气。默认关，不开就不动原生音频行为。
        audioNormalize: want(options.audioNormalize, false),

        // 字幕 / 标题样式（2026-10-02）
        // 只做浅归一化：具体样式项在 _composeFinalVideo 里逐个判，
        // 因为缺省值和画面高度有关（字号要按 1080p 基准等比缩放）。
        captionFontStyle: options.captionFontStyle && typeof options.captionFontStyle === 'object'
          ? options.captionFontStyle
          : null,
        titleFontStyle: options.titleFontStyle && typeof options.titleFontStyle === 'object'
          ? options.titleFontStyle
          : null,
        // 老字段也要进来：以前只在客户端透传，generator 这层从没读过，
        // 于是"标题卡停留 3 秒"和"冷开场 2 秒"这两个设置存了也白存。
        titleCardSeconds: Number.isFinite(Number(options.titleCardSeconds)) ? Number(options.titleCardSeconds) : undefined,
        coldOpenSeconds: Number.isFinite(Number(options.coldOpenSeconds)) ? Number(options.coldOpenSeconds) : undefined,

        // 用户上传的封面图 / 结尾藏带货视频
        // 主进程已经选好了具体那一条（assetPick），这里只管有没有效。
        coverImage: options.coverImage && typeof options.coverImage === 'object' ? options.coverImage : null,
        tailVideo: options.tailVideo && typeof options.tailVideo === 'object' ? options.tailVideo : null
      });
    } finally {
      this._running.delete(projectId);
    }
  }

  async _generateAllInner(projectId, opts = {}) {
    const project = this.store.getClipProject(projectId);
    if (!project) {
      throw new Error(`Clip project not found: ${projectId}`);
    }

    console.log(`[ContentGenerator] Generating content for project ${projectId}`);

    // 成片合成降级的原因（非空 = 只产出了粗剪副本，没有标题/字幕）。
    // 2026-09-24：以前这种情况照样写 status:'finished'，用户以为成功了。
    let degradedReason = null;

    const liveVideo = this.store.getLiveVideoById?.(project.live_video_id);
    if (!liveVideo) {
      throw new Error(`Source video not found for project ${projectId}`);
    }

    const videoPath = liveVideo.video_path;
    const videoName = basename(videoPath, extname(videoPath));
    const projectName = project.project_name || `project_${projectId}`;

    // Ensure output directory
    const outputDir = join(this.finishedDir, projectName);
    mkdirSync(outputDir, { recursive: true });

    const results = {
      subtitlePath: null,
      titleText: null,
      coverPath: null,
      finalVideoPath: null
    };

    try {
      // Step 1: Get ASR transcript for the source video
      /*
       * 2026-11-12：桌面端出片请求带逐句稿时直接用它，不再对整场原片重跑 ASR。
       * 以前的痛：出片第一步 = 3 小时原片 360 个云端转写请求（key 失效时整条链路
       * 静默挂死 5 分钟）；而界面内存里躺着现成的 1772 句带词级时间戳的稿子。
       * 时间统一毫秒 {start,end}；words 原样带上供词级打轴。
       */
      let asrResult = null;
      if (Array.isArray(opts.transcript?.segments) && opts.transcript.segments.length) {
        asrResult = {
          source: 'desktop',
          transcript: opts.transcript.segments.map((s) => ({
            start: Math.round((Number(s.startSec) || 0) * 1000),
            end: Math.round((Number(s.endSec) || 0) * 1000),
            text: String(s.text || ''),
            words: Array.isArray(s.words) ? s.words : void 0,
          })),
        };
        console.log('[ContentGenerator] 用桌面端逐句稿出字幕：' + asrResult.transcript.length + ' 句（跳过重复转写）');
      }
      if (!asrResult) asrResult = await this.asr.getTranscript(videoPath);
      /*
       * 热词硬纠正（按 IP 老师归档的那份）。
       *
       * 为什么必须在这里再套一次，而不能指望 ASRHelper：
       * ASRHelper._withTermCorrection 只走 singing-terms.json 那份**全局**词表，
       * 它不认识用户在出片台里为某位老师加的热词。
       * 结果就是审片台文案是纠正过的、成片字幕却是带错字的 ——
       * 两边看起来各自正常，肉眼很难同时比对出来。
       *
       * collection 取这条素材自己的归属（跟分析时用同一份），
       * 不能读"当前选中的 IP"：素材 A 是上一位老师的，
       * 切到 B 之后再出片，不该把 B 的词套到 A 上。
       */
      try {
        const collection = liveVideo?.collection || null;
        const rules = this.store?.getHotwords?.(collection) || [];
        if (rules.length) {
          const before = asrResult?.transcript?.length ?? 0;
          const { applyHotwords } = await import('../analyzer/hotwords.js');
          const fired = new Set();
          /*
           * 纠正改的是整句 text，词级时间戳里的字还是错的。
           * 而字幕是按词成行的（2026-11-13 起），于是「这老师→祝老师」生效后，
           * srt 里照样打出「这老师」—— 2026-11-15 实机出片实测到。
           * 词槽和整句字数对不上（ASR 的词表不含标点）时没法把新字准确回填，
           * 所以改过的句子一律丢掉词级时间，退回整句字幕：
           * 宁可少一层逐词对齐，也不把用户明确要纠正的错字再烧回画面。
           */
          const transcript = (asrResult?.transcript || []).map((s) => {
            const raw = String(s?.text || '');
            const fixed = applyHotwords(raw, rules, fired);
            if (fixed === raw) return s;
            const out = { ...s, text: fixed };
            if (Array.isArray(out.words) && out.words.length) out.words = undefined;
            return out;
          });
          asrResult = { ...asrResult, transcript };
          /*
           * 命中计数（2026-11-14）：hotwords.hits 这列建了很久但一直没人写，
           * 于是"长期 0 命中的死规则应该能被发现"这条设计等于没实现。
           * 这里按素材去重记一笔：同一场直播重出片只算一次，
           * 统计的是"多少条素材真正用到过这条纠正"，不是读取次数。
           */
          let hitRules = 0;
          try {
            if (fired.size) hitRules = this.store?.recordHotwordHits?.([...fired], videoPath) ?? 0;
          } catch (err) {
            console.warn(`[ContentGenerator] 热词命中计数失败（不影响出片）: ${err.message}`);
          }
          console.log(
            `[ContentGenerator] 热词已套用(${collection || '通用'})：${rules.length} 条规则`
            + ` / ${before} 句 / 本次真正改到 ${fired.size} 个词`
            + (hitRules ? `，新增命中记录 ${hitRules} 条` : '')
          );
        }
      } catch (err) {
        // 套用失败不该挡住出片：字幕带错字远好过出不了片
        console.warn(`[ContentGenerator] 热词套用失败（不影响出片）: ${err.message}`);
      }
      const hasTranscript = Array.isArray(asrResult?.transcript) && asrResult.transcript.length > 0;
      // 字幕和标题文案都依赖转写。两者都关掉时,转写缺失不该阻断出片
      // (用户可能只是想导出裸粗剪),所以只在真需要时才拦。
      const needsTranscript = opts.subtitles || opts.titleText;
      if (needsTranscript && !hasTranscript) {
        throw new Error(
          asrResult?.reason ||
            '这条素材没有可用的转写文本,字幕无法生成。请先重新跑一次「找爆点」完成转写。'
        );
      }

      // Step 2: segments（已按 hook→正文→closer 排好序，缺 role 的老项目按原序当正文）
      const segments = project.selected_segments || [];
      // 补上每段的历史爆款匹配（封面“同款”用）
      try {
        const liveSegs = this.store.getLiveSegmentsByVideo?.(project.live_video_id) || [];
        const byId = new Map(liveSegs.map(s => [s.id, s]));
        for (const seg of segments) {
          const full = byId.get(seg.segmentId);
          if (full?.matched_hit_themes) seg.matchedHitThemes = full.matched_hit_themes;
        }
      } catch { /* ignore */ }
      if (!segments.length) throw new Error('项目没有选中片段，无法包装');

      // Step 2b: 找到粗剪单文件（clip 阶段已按角色拼好）；没有就现场拼
      // 兼容老项目：output_path 可能指向 finished，draft 片段在 output/draft/project_{id}
      const clipDir = project.output_path || join(this.config.output?.draftDir || '', `project_${projectId}`);
      const draftDir = join(this.config.output?.draftDir || '', `project_${projectId}`);
      const searchDirs = [clipDir, draftDir].filter((d, i, a) => d && a.indexOf(d) === i);
      let roughcutPath = null;
      let clipFiles = [];
      try {
        const { readdirSync } = await import('fs');
        for (const dir of searchDirs) {
          if (!existsSync(dir)) continue;
          const files = readdirSync(dir);
          const found = files.filter(f => /roughcut\.mp4$/i.test(f));
          if (found.length && !roughcutPath) roughcutPath = join(dir, found[0]);
          if (!clipFiles.length) {
            /*
             * 2026-10-05 修：原来的 `/_clip\d+\.mp4$/` 漏掉了多区间段。
             *
             * clipper 给"带 cuts 的段"产出的是 clip1_1.mp4 / clip1_2.mp4
             * （见 clipper 里 `${videoName}_clip${i+1}${ranges.length>1?`_${k+1}`:''}.mp4`），
             * 而这个正则只匹配 clip1.mp4。
             *
             * 于是重建缺失的粗剪时，**恰好是那些被删过字的段被整段漏掉** ——
             * 最需要保留的内容反而消失了，而且不报任何错。
             *
             * 排序也不能靠 localeCompare：clip1_10 会被排到 clip1_2 前面，
             * 于是子区间顺序错乱、拼接出音画错位的片子。这里按数字排。
             */
            const key = (name) => {
              const m = /_clip(\d+)(?:_(\d+))?\.mp4$/i.exec(name);
              return m ? [Number(m[1]), Number(m[2] ?? 1)] : [0, 0];
            };
            clipFiles = files
              .filter(f => /_clip\d+(?:_\d+)?\.mp4$/i.test(f))
              .sort((a, b) => {
                const ka = key(a), kb = key(b);
                return ka[0] - kb[0] || ka[1] - kb[1];
              })
              .map(f => join(dir, f));
            if (clipFiles.length) {
              console.log(`[ContentGenerator] 重建粗剪素材：找到 ${clipFiles.length} 个切片（含多区间的 clipN_M.mp4）`);
            }
          }
        }
      } catch { /* ignore */ }
      if (!roughcutPath && this.ffmpeg.isAvailable) {
        // 注意：draft 文件名顺序 clip1..N 即角色顺序（clip 阶段已按 hook→正文→closer 切）
        const clips = clipFiles.filter(p => existsSync(p));
        if (clips.length) {
          roughcutPath = join(clipDir, `${videoName}_roughcut.mp4`);
          await this.ffmpeg.concatCopy(clips, roughcutPath);
          console.log(`[ContentGenerator] Built missing roughcut: ${roughcutPath}`);
        }
      }
      if (!roughcutPath) throw new Error('找不到粗剪视频（draft 目录无片段），请先回到粗剪页重新剪');

      // 2026-12-31 出片前粗剪体检：旧版切片音频直通会在每段开头留下约 1s 隐藏预卷，
      // 拼接后表现为"越播视频越快/音画越来越不同步"。检测到时间轴异常且有切片时，
      // 自动用切片重建一条音画对齐的粗剪（旧切片由 concatCopy 的安全拼接兜底修复）。
      if (roughcutPath && this.ffmpeg.isAvailable) {
        try {
          const roughMeta = await this.ffmpeg.getMetadata(roughcutPath);
          const issue = roughcutTimingIssue(roughMeta);
          if (issue) {
            const usableClips = clipFiles.filter((p) => existsSync(p));
            if (usableClips.length > 1) {
              console.warn(`[ContentGenerator] 粗剪音画时间轴异常（${issue.issues.join('，')}），改用 ${usableClips.length} 个切片重建对齐粗剪`);
              // 先写独立对齐副本，避免预览播放器占用原粗剪时覆盖失败；成功后再尽量回写原文件
              const alignedPath = roughcutPath.replace(/\.mp4$/i, '') + '.aligned.mp4';
              await this.ffmpeg.concatCopy(usableClips, alignedPath);
              const fixedMeta = await this.ffmpeg.getMetadata(alignedPath).catch(() => null);
              const still = fixedMeta ? roughcutTimingIssue(fixedMeta) : null;
              if (still) {
                console.log(`[ContentGenerator] 粗剪重建后仍异常（${still.issues.join('，')}），交给合成阶段继续兜底`);
                roughcutPath = alignedPath;
              } else {
                try {
                  copyFileSync(alignedPath, roughcutPath);
                  try { unlinkSync(alignedPath); } catch { /* ignore */ }
                } catch (copyErr) {
                  console.warn(`[ContentGenerator] 原粗剪被占用，改用对齐副本继续出片: ${copyErr.message}`);
                  roughcutPath = alignedPath;
                }
                console.log('[ContentGenerator] 粗剪已重建并通过音画时间轴检查');
              }
            } else {
              console.warn(`[ContentGenerator] 粗剪音画时间轴异常（${issue.issues.join('，')}），但缺少多段切片可重建`);
            }
          }
        } catch (err) {
          console.warn(`[ContentGenerator] 粗剪时间轴检查失败（继续出片）: ${err.message}`);
        }
      }

      // Step 2c: 时间轴偏移（第 i 段在成片中的起始 = 前面各段时长之和）
      //
      // 2026-09-30 逐句裁剪对齐：段若带 cuts,实际进成片的是各子区间拼接,
      // 时长必须按 cuts 求和,不能用 endMs-startMs。否则字幕时间轴整体偏移,
      // 表现为"字幕跟画面对不上、越到后面差得越多"。
      const segDurationMs = (seg) => {
        if (Array.isArray(seg.cuts) && seg.cuts.length) {
          return seg.cuts.reduce((a, c) => a + Math.max(0, Number(c.en) - Number(c.st)), 0);
        }
        return Math.max(0, Number(seg.endMs) - Number(seg.startMs));
      };
      let acc = 0;
      for (const seg of segments) {
        seg._offsetMs = acc;
        acc += segDurationMs(seg);
      }

      // Step 3: 标题（整条成片一个主标题，取 hook 段驱动，closer 段的卖点做副标题参考）
      // 用户在界面里手写了标题就用手写的,不再让模型覆盖——否则用户改的字会被冲掉。
      const hookSeg = segments.find(s => s.role === 'hook') || segments[0];
      let title;
      if (opts.titleText) {
        title = { text: opts.titleText, alternatives: [], recommendation: '用户在界面指定' };
        console.log(`[ContentGenerator] 使用界面指定的标题: ${opts.titleText}`);
      } else {
        // 没有转写时模型写不出贴切的标题,退回中性文案而不是抛错卡住整条流水线
        title = hasTranscript
          ? await this._generateTitle(hookSeg, liveVideo, asrResult.transcript)
          : { text: `${hookSeg.themeName || '精彩片段'}`, alternatives: [], recommendation: '无转写,使用主题名兜底' };
      }
      const titles = [{ segmentIndex: 0, ...title }];

      // Step 4: 字幕（整条 srt，各段按偏移重排）
      let subtitles = [];
      if (opts.subtitles) {
        const srtPath = join(outputDir, `${videoName}_final.srt`);
        const subtitle = await this._generateJoinedSubtitle(segments, asrResult.transcript, srtPath);
        subtitles = [{ segmentIndex: 0, path: srtPath, ...subtitle }];
      } else {
        console.log('[ContentGenerator] 字幕已关闭,跳过 srt 生成');
      }

      // Step 5: 封面
      // 2026-12-31：用户上传了封面图时，不再从粗剪里「莫名其妙截一帧」当封面文件，
      // 而是用上传的封面图 + 同一句标题合成 _cover.jpg（与成片第一帧一致）。
      // 没上传封面图才走原来的抽帧挑封面逻辑。
      let covers = [];
      if (opts.covers) {
        const coverPath = join(outputDir, `${videoName}_cover.jpg`);
        const upCover = opts.coverImage && opts.coverImage.usePath ? String(opts.coverImage.usePath).trim() : '';
        const cover = upCover && existsSync(upCover)
          ? await this._generateCoverFromUpload(upCover, coverPath, title, roughcutPath, opts)
          : await this._generateCover(hookSeg, roughcutPath, coverPath, title);
        covers = [{ segmentIndex: 0, path: coverPath, ...cover }];
      } else {
        console.log('[ContentGenerator] 封面已关闭,跳过封面生成');
      }

      // Step 6: 合成最终成片（粗剪 + 画面处理 + 文字叠加 + 音频混合）
      //
      // 短路条件以前只有 title/subtitles 两个,于是"关掉字幕和标题但要竖屏/加水印/加 BGM"
      // 会直接跳过合成 —— 那些开关等于白勾。现在把所有会改变画面的开关都算进去。
      const needsCompose =
        opts.title ||
        opts.subtitles ||
        opts.vertical !== undefined ||
        opts.coldOpen ||
        opts.titleCard ||
        opts.watermark ||
        opts.autoZoom ||
        opts.bgmPath ||
        opts.sfx ||
        // 拼接类需求：用户传了封面图或藏带货就必须走合成，
        // 否则那几秒素材被静默丢掉（而且成片看起来完全正常）
        (opts.coverImage && opts.coverImage.usePath) ||
        (opts.tailVideo && opts.tailVideo.usePath);

      let finalPath = null;
      if (!needsCompose) {
        finalPath = roughcutPath;
        console.log('[ContentGenerator] 无任何画面/音频处理,直接使用粗剪作为成片');
      } else if (this.ffmpeg.isAvailable) {
        finalPath = join(outputDir, `${videoName}_final.mp4`);
        try {
          await this._composeFinalVideo(roughcutPath, title, subtitles[0] ?? null, finalPath, {
            burnTitle: opts.title,
            vertical: opts.vertical,
            captionStyle: opts.captionStyle,
            coldOpen: opts.coldOpen,
            titleCard: opts.titleCard,
            autoZoom: opts.autoZoom,
            keyframes: opts.keyframes,
            bgmPath: opts.bgmPath,
            bgmVolume: opts.bgmVolume,
            duckBgm: opts.duckBgm,
            sfx: opts.sfx,
            sfxAt: opts.sfxAt,
            /* 2026-10-21 响度标准化：曾漏传进合成端, loudnorm 永远不触发 —— 现补上 */
            audioNormalize: opts.audioNormalize,
            watermark: opts.watermark,
            durationSec: project.total_duration_ms ? project.total_duration_ms / 1000 : undefined,
            // ↓ 下面这几个曾经漏在这里，于是"存了设置但出片没变化"
            // 字幕 / 标题样式
            captionFontStyle: opts.captionFontStyle,
            titleFontStyle: opts.titleFontStyle,
            // 时长可配（以前只有硬编码默认值）
            titleCardSeconds: opts.titleCardSeconds,
            coldOpenSeconds: opts.coldOpenSeconds,
            // 用户上传的封面图（首帧）/ 结尾藏带货
            coverImage: opts.coverImage,
            tailVideo: opts.tailVideo
          });
        } catch (err) {
          // 2026-09-24 修：以前合成失败就 copyFileSync 一个粗剪当"成片"，后面照样写 status:'finished'，
          // 老板拿到一条没有标题、没有字幕的片子却以为成功（最坑的是没有任何提示）。
          // 现在把降级事实记下来，状态标成 finished_degraded，看板/日志都能看出来。
          console.warn(`[ContentGenerator] 成片合成失败，降级为粗剪副本: ${err.message}`);
          degradedReason = `合成失败降级：${String(err.message).slice(0, 200)}`;
          try {
            const { copyFileSync } = await import('fs');
            copyFileSync(roughcutPath, finalPath);
          } catch {
            finalPath = roughcutPath;
          }
        }
      } else {
        finalPath = roughcutPath;
      }
      const finalVideos = finalPath ? [{ segmentIndex: 0, path: finalPath }] : [];

      // 2026-12-31：字幕已经烧进成片，.srt 只是合成用的中间产物。
      // 用户反馈成片目录里多一个「不知道干嘛用的」srt 文件 —— 默认合成完就删掉，
      // 只有显式要求保留字幕文件（opts.exportSrt / opts.subtitlesFile）才留在成片目录。
      const keepSrtFile = opts.exportSrt === true || opts.exportSrt === 'true'
        || opts.subtitlesFile === true || opts.subtitlesFile === 'true';
      if (!keepSrtFile && subtitles.length) {
        for (const sub of subtitles) {
          try {
            if (sub.path && existsSync(sub.path)) unlinkSync(sub.path);
          } catch { /* 删不掉不影响成片 */ }
        }
        subtitles = [];
      }

      // Store outputs
      for (const sub of subtitles) {
        if (sub.path) {
          this.store.addClipOutput({
            clipProjectId: projectId,
            outputType: 'subtitle',
            filePath: sub.path,
            metadata: { segmentIndex: sub.segmentIndex }
          });
        }
      }
      for (const cover of covers) {
        if (cover.path) {
          this.store.addClipOutput({
            clipProjectId: projectId,
            outputType: 'cover',
            filePath: cover.path,
            metadata: { segmentIndex: cover.segmentIndex, title: titles[cover.segmentIndex]?.text, retroFrom: cover.retroFrom || null }
          });
        }
      }
      for (const vid of finalVideos) {
        if (vid.path) {
          this.store.addClipOutput({
            clipProjectId: projectId,
            outputType: 'video',
            filePath: vid.path,
            metadata: { segmentIndex: vid.segmentIndex }
          });
        }
      }

      // Update project status
      this.store.updateClipProject(projectId, {
        status: degradedReason ? 'finished_degraded' : 'finished',
        outputPath: outputDir
      });

      console.log(`[ContentGenerator] Complete: ${titles.length} titles, ${subtitles.length} subtitles, ${covers.length} covers, ${finalVideos.length} final videos`);

      return {
        outputDir,
        titles,
        subtitles,
        covers,
        finalVideos
      };

    } catch (err) {
      console.error(`[ContentGenerator] Failed for project ${projectId}:`, err.message);
      this.store.updateClipProject(projectId, {
        status: 'failed'
      });
      throw err;
    }
  }

  /**
   * Generate a compelling title for a video segment.
   */
  async _generateTitle(segment, liveVideo, transcript) {
    const theme = segment.themeName || 'unknown';
    const summary = segment.transcriptSummary || '';

    // Get learned patterns for this genre
    const genre = liveVideo.genre || 'general';
    const hooks = this.store.getStyleProfile()['hooks_' + genre] || [];
    const copyPatterns = this.store.getCopywritingByType('hook', 5);
    const softCtas = this.store.getCopywritingByType('soft_cta', 3);
    // 过往爆款主题：标题要往这些验证过的主题上靠
    let hitThemeNames = [];
    try {
      hitThemeNames = (this.store.getAllHitThemes(50) || [])
        .sort((a, b) => (b.confidence || 0) - (a.confidence || 0))
        .slice(0, 5).map(t => t.theme_name);
    } catch { /* ignore */ }

    // Get the transcript text around this segment for context
    const segStartMs = segment.startMs || 0;
    const segEndMs = segment.endMs || segStartMs + 60000;
    const segmentText = this._extractSegmentText(transcript, segStartMs, segEndMs);

    const userPrompt = `Create viral video titles for this short video segment.

Theme: ${theme}
Content summary: ${summary}
Key transcript excerpt: ${segmentText.substring(0, 300)}

Learned hook patterns from historical hits:
${hooks.slice(0, 3).map(h => `- ${h.hook_text || h}`).join('\n')}

Popular hook patterns in database:
${copyPatterns.slice(0, 3).map(p => `- ${p.text_content || ''}`).join('\n')}

Proven hit themes from past viral videos (angle the title toward these):
${hitThemeNames.slice(0, 5).map(t => `- ${t}`).join('\n') || '- (no hit themes learned yet)'}

Soft follow-up invitations that worked before (weave the vibe into titles, not ads):
${softCtas.slice(0, 3).map(p => `- ${p.text_content || ''}`).join('\n')}

Generate 3 title options. Output as specified JSON.`;

    try {
      const result = await this.ollama.generate(TITLE_GENERATION_PROMPT, userPrompt, {
        maxTokens: 1024,
        temperature: 0.7,
        parseJson: true
      });

      const titles = result?.titles || [];
      const bestTitle = titles[0]?.text || `${theme} 精彩内容`;

      return {
        text: bestTitle,
        allOptions: titles.map(t => t.text),
        style: titles[0]?.style || 'general',
        recommendation: result?.recommendation || 'Use first title'
      };
    } catch (err) {
      console.warn(`[ContentGenerator] Title generation failed: ${err.message}`);
      return {
        text: `${theme} 精彩片段`,
        allOptions: [`${theme} 精彩片段`],
        style: 'fallback',
        recommendation: 'Fallback title used'
      };
    }
  }

  /**
   * 整条成片的字幕：各段转写按 _offsetMs 重偏置后合并成一个 srt。
   */
  async _generateJoinedSubtitle(segments, transcript, outputPath) {
    const rows = [];
    for (const seg of segments) {
      const segStartMs = seg.startMs || 0;
      const segEndMs = seg.endMs || segStartMs + 60000;
      const offset = (seg._offsetMs || 0) - segStartMs;
      // 逐句裁剪后,段被切成若干子区间,成片时间轴与原素材不再线性对应。
      // 这里把句子按"落在哪个子区间"分别映射,并在区间内重新计时,
      // 否则被剔除的句子仍会出现在字幕里(用户听到的没有、字幕却有)。
      const cuts = Array.isArray(seg.cuts) && seg.cuts.length
        ? seg.cuts
            .map((c) => ({ st: Number(c.st), en: Number(c.en) }))
            .filter((c) => Number.isFinite(c.st) && Number.isFinite(c.en) && c.en > c.st)
        : null;

      const cues = this._extractSegmentTranscript(transcript, segStartMs, segEndMs);
      if (!cuts) {
        /*
         * 2027-01-02：句界是 ASR/VAD 切的，常在词中间（「…直播间分」|「享给你的爱人，」）。
         * 所以把同一段里前后紧挨着、都有词级时间的句子并成一条词流再成行，
         * 被句界劈开的词才有机会回到同一行；没有词级时间的句子（云端稿/热词改过的）
         * 仍走 _splitCueByWords 整句成行，中间的词流先断开，避免错位。
         */
        let pool = [];
        const flushPool = () => {
          if (!pool.length) return;
          for (const row of this._groupWordRows(pool)) rows.push({ start: row.start + offset, end: row.end + offset, text: row.text });
          pool = [];
        };
        for (const t of cues) {
          const ws = (Array.isArray(t.words) ? t.words : []).filter((w) => String(w.text || '').trim());
          if (ws.length >= 2) {
            for (const w of ws) pool.push(w);
            continue;
          }
          flushPool();
          for (const row of this._splitCueByWords(t, offset, segStartMs, segEndMs)) rows.push(row);
        }
        flushPool();
        continue;
      }

      // 每个子区间起点在成片中的位置
      let cutAcc = seg._offsetMs || 0;
      for (const c of cuts) {
        const cutStart = Math.max(c.st, segStartMs);
        const cutEnd = Math.min(c.en, segEndMs);
        if (cutEnd <= cutStart) continue;
        for (const t of cues) {
          const ts = t.start ?? t.start_ms ?? cutStart;
          const te = t.end ?? t.end_ms ?? cutEnd;
          const text = t.text || t.word || '';
          if (!text.trim()) continue;
          // 只保留与该子区间有实际重叠的句子
          if (te <= cutStart || ts >= cutEnd) continue;
          /*
           * 2026-11-13 词级对齐：删掉的半句不许留在字幕上。
           * 以前这里是整句按比例插值——一句 30 秒只保留最后 5 秒时,成片一开头
           * 就把整句念完,画面、声音、字幕三张皮,正是用户说的"删除后播放还是
           * 从删除结尾的前一句开始播"。现在只让落在保留子区间里的词参与成行。
           */
          const wordRows = this._wordRowsInCut(t, cutStart, cutEnd);
          if (wordRows) {
            let placed = false;
            for (const w of wordRows) {
              const ws = Math.max(w.start, cutStart);
              const we = Math.min(w.end, cutEnd);
              if (we <= ws) continue;
              rows.push({
                start: cutAcc + (ws - cutStart),
                end: cutAcc + (we - cutStart),
                text: w.text,
              });
              placed = true;
            }
            // 词全被裁光的边界句:退回整句插值,别把字幕整条弄丢
            if (placed) continue;
          }
          const from = Math.max(ts, cutStart);
          const to = Math.min(te, cutEnd);
          rows.push({
            start: cutAcc + (from - cutStart),
            end: cutAcc + (to - cutStart),
            text,
          });
        }
        cutAcc += cutEnd - cutStart;
      }
    }
    rows.sort((a, b) => a.start - b.start);
    const split = this._splitLongCues(rows);
    if (!split.length) {
      // 2026-09-30 不再静默失败。
      // 以前这里只 console.warn 然后返回 path:null,端点照样回 ok:true,
      // 界面上"字幕已勾选"但目录里没有 srt,用户只能猜哪里出了问题。
      // 现在把真实原因带回去,由界面显示。
      const hasTranscript = Array.isArray(transcript) && transcript.length > 0;
      const reason = !hasTranscript
        ? '这段素材没有可用的转写文本(ASR 未生成或路径失效),字幕无法生成。请先重新跑一次「找爆点」完成转写。'
        : `转写文本有 ${transcript.length} 句,但没有一句落在选中区间内(可能被逐句裁剪剔完了)。`;
      console.warn(`[ContentGenerator] No transcript rows for joined subtitle: ${reason}`);
      return { path: null, segmentCount: 0, totalText: '', error: reason };
    }
    /*
     * 出片字幕两道闸（2026-11-12）：
     *   1) 剔掉幻觉噪音条（_isJunkCue）——音乐段的拉丁幻觉不该烧进画面；
     *   2) 最短时长钳到 600ms ——词级分组 + 负偏移钳位会出 0 时长条目。
     * 全被剔光时保留原样（宁可少修不可误杀整段）。
     */
    let cleaned = split.filter((r) => !this._isJunkCue(r.text));
    if (cleaned.length === 0) cleaned = split;
    /*
     * 边界句去重（2026-11-12）：一句横跨两个选中分段的边界时，
     * _extractSegmentTranscript 会把它收进每一段（重叠即入选），于是同文本
     * 同时间的行出两遍。词级短句让这种重复肉眼可见（短句时代整句一条不容易
     * 看出来，其实老字幕就有）。出口按 start+text 去重，不动分段语义。
     */
    {
      const seen = new Set();
      cleaned = cleaned.filter((r) => {
        const k = r.start + '|' + r.text;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    }
    /*
     * 2027-01-02：短行保底 600ms，但绝不越过下一行的起点。
     * 以前直接 r.end = r.start + 600，480ms 的短行被拉长后和下一行时间重叠，
     * libass 同时渲染两条 → 画面上并列两个字幕框、文案像跳脱开。
     * 顺手把真实重叠（上一行拖进下一行）也截到下一行起点。
     */
    cleaned.sort((a, b) => a.start - b.start);
    for (let i = 0; i < cleaned.length; i++) {
      const r = cleaned[i];
      const nextStart = i + 1 < cleaned.length ? cleaned[i + 1].start : Infinity;
      if (r.end - r.start < 600) r.end = Math.min(r.start + 600, Math.max(r.end, nextStart));
      if (nextStart > r.start && r.end > nextStart) r.end = nextStart;
    }
    const srtLines = [];
    cleaned.forEach((r, i) => {
      srtLines.push(`${i + 1}`);
      srtLines.push(`${this._msToSRT(r.start)} --> ${this._msToSRT(r.end)}`);
      srtLines.push(r.text);
      srtLines.push('');
    });
    writeFileSync(outputPath, srtLines.join('\n'), 'utf-8');
    return {
      path: outputPath,
      segmentCount: cleaned.length,
      totalText: cleaned.map(r => r.text).join(' ').slice(0, 200),
    };
  }

  /**
   * 长句拆条：Sherpa 按 60s 切片转写，一条 cue 常是 200 字段落，烧出来糊成一片。
   * 按标点拆成 ≤36 字短条，时长按字数比例分，每条至少 800ms，保证单调不重叠。
   */
  _splitLongCues(rows, maxChars = 36) {
    const out = [];
    for (const r of rows) {
      const text = String(r.text || '').trim();
      if (!text) continue;
      if (text.length <= maxChars) { out.push({ ...r, text }); continue; }
      const parts = text.split(/(?<=[。！？!?；;…,.，、\s])/).map(s => s.trim()).filter(Boolean);
      // 无标点超长：硬切
      const pieces = [];
      for (const p of parts) {
        if (p.length <= maxChars) { pieces.push(p); continue; }
        for (let i = 0; i < p.length; i += maxChars) pieces.push(p.slice(i, i + maxChars));
      }
      if (pieces.length <= 1) { out.push({ ...r, text }); continue; }
      const total = pieces.reduce((a, p) => a + p.length, 0) || 1;
      const dur = Math.max(0, (r.end ?? 0) - (r.start ?? 0));
      let cursor = r.start ?? 0;
      pieces.forEach((p, i) => {
        const last = i === pieces.length - 1;
        let d = last ? ((r.end ?? cursor) - cursor) : Math.max(800, Math.round(dur * (p.length / total)));
        d = Math.min(d, (r.end ?? cursor + d) - cursor);
        if (d < 400 && !last) d = 400;
        const end = last ? (r.end ?? cursor + d) : cursor + d;
        if (end > cursor) out.push({ start: Math.round(cursor), end: Math.round(end), text: p });
        cursor = end;
      });
    }
    out.sort((a, b) => a.start - b.start);
    return out;
  }

  /**
   * 字幕领域纠错层（2026-09-27）：对照唱歌领域词表纠正 ASR 同音字错误。
   * 一次成片一次 LLM 调用，句边界与时间戳不动；失败/关闭时原样返回不阻塞。
   */
  async _correctSubtitleText(items) {
    try {
      if (this.config.generator?.subtitleCorrect === false) return items;
      if (!Array.isArray(items) || items.length === 0) return items;
      const slice = items.slice(0, 400);
      const numbered = slice.map((t, i) => `${i + 1}. ${String(t.text || '')}`).join('\n');
      const out = await this.ollama.generate(
        '你是视频字幕校对员。输入是声乐教学视频的语音识别转写（编号句子列表），可能有同音字/错别字。\n' +
        '【领域词表】' + SINGING_TERMS.join('、') + '\n' +
        '规则：只纠正明显的同音字/错别字（对照词表与上下文），绝不改变句子意思、不增删字词、不动标点和序号。' +
        '输出严格 JSON 数组：[{"id":1,"text":"纠正后的句子"}]，id 与输入一一对应，所有句子都要输出。',
        numbered,
        { parseJson: true, maxTokens: 4096, temperature: 0.1 }
      );
      const arr = Array.isArray(out) ? out : null;
      if (!arr) return items;
      const map = new Map();
      for (const r of arr) {
        const id = Number(r?.id);
        const text = String(r?.text ?? '');
        if (Number.isFinite(id) && text) map.set(id, text);
      }
      let fixed = 0;
      const result = slice.map((t, i) => {
        const nt = map.get(i + 1);
        if (typeof nt === 'string' && nt !== t.text) fixed++;
        return { ...t, text: typeof nt === 'string' ? nt : t.text };
      });
      console.log(`[ContentGenerator] 字幕纠错：${items.length} 句里修正 ${fixed} 处`);
      return result.concat(items.slice(slice.length));
    } catch (err) {
      console.warn('[ContentGenerator] 字幕纠错失败（用原文继续）:', err.message);
      return items;
    }
  }

  /**
   * Generate .srt subtitle file for a segment.
   */
  async _generateSubtitle(segment, transcript, outputPath) {
    const segStartMs = segment.startMs || 0;
    const segEndMs = segment.endMs || segStartMs + 60000;

    // Extract transcript segments within this time range
    let segmentTranscript = this._extractSegmentTranscript(transcript, segStartMs, segEndMs);

    if (segmentTranscript.length === 0) {
      console.warn(`[ContentGenerator] No transcript found for segment ${segment.segmentId}`);
      return { path: null, segmentCount: 0, totalText: '' };
    }

    // 2026-09-27：字幕领域纠错层（老板指令③）——ASR 同音字错误（混声→混生、声带→生带）
    // 在生成 srt 前由 LLM 对照领域词表纠正一次；失败/关闭时原样返回，不阻塞出片。
    segmentTranscript = await this._correctSubtitleText(segmentTranscript);

    // Generate SRT content
    const cues = this._splitLongCues(segmentTranscript.map(t => ({
      start: t.start || t.start_ms || segStartMs,
      end: t.end || t.end_ms || segEndMs,
      text: t.text || t.word || '',
    })));
    const srtLines = [];
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      srtLines.push(`${i + 1}`);
      srtLines.push(`${this._msToSRT(c.start)} --> ${this._msToSRT(c.end)}`);
      srtLines.push(c.text);
      srtLines.push('');
    }

    writeFileSync(outputPath, srtLines.join('\n'), 'utf-8');

    const totalText = cues.map(c => c.text).join(' ');
    return {
      path: outputPath,
      segmentCount: cues.length,
      totalText: totalText.substring(0, 200)
    };
  }

  /**
   * 封面帧挑选：在 hook 段内抽多个候选帧，交视觉模型挑最有"爆款感"的一张。
   *
   * 2026-09-27 修：以前永远用视频第 0 帧（extractFirstFrame → ffmpeg -ss 00:00:00），
   * 而第 0 帧通常是黑场/转场/主播还没进入状态——"封面总截不相关的图"的直接原因。
   * 另注意坐标陷阱：segment.startMs 属于原始直播时间轴，拿去 seek 粗剪成片会指错地方，
   * 必须用 Step 2c 预先算好的 _offsetMs（成片时间轴）。
   *
   * @returns {Promise<string|null>} 选中帧绝对路径（调用方负责最后删除）
   */
  async _pickCoverFrame(videoPath, segment, outDir, stamp) {
    const ff = this.ffmpeg;
    if (!ff?.isAvailable) return null;

    const startSec = Number(segment?._offsetMs ?? 0) / 1000;
    const rawDur = (Number(segment?.endMs ?? 0) - Number(segment?.startMs ?? 0)) / 1000;
    // 只从开场这一段里挑封面：实测 clip1 曾被当成 hook 段传进来（4740 秒），
    // 候选帧一路散布到第 79 分钟，而封面要代表钩子、必须在观众最先看到那几秒里选。
    const MAX_SPAN = Number(this.config.generator?.coverSpanSeconds ?? 30);
    const durSec = Math.max(1, Math.min(rawDur > 0 ? rawDur : 1, MAX_SPAN));
    const N = Number(this.config.generator?.coverCandidates ?? 6);
    const SHIFT = 0.4; // 跳过段首：剪辑点上经常是半个动作或还没张嘴

    let shots = [];
    try { mkdirSync(outDir, { recursive: true }); } catch { /* ignore */ }
    for (let i = 0; i < N; i++) {
      const step = Math.max(0, durSec - SHIFT - 0.2) / Math.max(1, N - 1);
      const t = Math.max(0, startSec + SHIFT + step * i);
      const f = join(outDir, `${stamp}_${i}.jpg`);
      try {
        await ff.extractFrameAt(videoPath, t, f, 720);
        if (existsSync(f)) shots.push(f);
      } catch (err) {
        console.warn(`[ContentGenerator] 封面候选帧 ${i} 抽取失败：${String(err.message).slice(0, 80)}`);
      }
    }
    if (!shots.length) {
      // 一帧都抽不出来时退回老办法，至少保证封面文件存在（不阻塞出片）
      try {
        const fb = join(outDir, `${stamp}_fallback.jpg`);
        await ff.extractFirstFrame(videoPath, fb);
        return existsSync(fb) ? fb : null;
      } catch { return null; }
    }

    // 视觉不可用时的兜底："开场后不久的那一帧"通常也好过第 0 帧
    let bestIdx = Math.min(shots.length - 1, Math.max(0, Math.floor(shots.length / 3)));

    // 视觉模型打分（DeepSeek 是纯文本模型，describe 会自动回落本地 qwen2.5vl 看图）
    try {
      if (typeof this.ollama?.describe === 'function' && shots.length > 1) {
        const { readFileSync: rf } = await import('fs');
        const images = shots.map((f) => { try { return rf(f).toString('base64'); } catch { return null; } }).filter(Boolean);
        if (images.length) {
          const prompt = '你是短视频封面导演。给每张候选封面按"能不能让人想点进来"打分（人物是否在画面中/表情张力/是否正脸/画面是否清晰/有没有黑场或转场模糊）。只输出 JSON：{"scores":[{"idx":序号,"score":0-1,"note":"十字内点评"}]}。共 ' + images.length + ' 张，idx 从 0 开始。';
          const txt = await this.ollama.describe(images, prompt, { timeout: 300000, maxTokens: 1024 });
          const m = txt ? String(txt).match(/\{[\s\S]*\}/) : null;
          if (m) {
            const arr = JSON.parse(m[0])?.scores;
            if (Array.isArray(arr) && arr.length) {
              let top = null;
              for (const r of arr) {
                const i = Number(r?.idx); const s = Number(r?.score);
                if (Number.isInteger(i) && i >= 0 && i < shots.length && Number.isFinite(s) && (!top || s > top.s)) top = { i, s };
              }
              if (top) {
                bestIdx = top.i;
                console.log(`[ContentGenerator] 封面视觉挑选：第 ${bestIdx + 1}/${shots.length} 张得分最高（${top.s}）`);
              }
            }
          }
        }
      }
    } catch (err) {
      console.warn(`[ContentGenerator] 封面视觉挑选失败，回退默认帧：${String(err.message).slice(0, 80)}`);
    }

    // 落选候选帧立刻删掉，别在输出目录里堆垃圾
    const { unlinkSync } = await import('fs');
    for (let i = 0; i < shots.length; i++) {
      if (i === bestIdx) continue;
      try { unlinkSync(shots[i]); } catch { /* ignore */ }
    }
    return shots[bestIdx];
  }

  /**
   * Generate cover image for a segment.
   * retroFrom: 该段最匹配的历史爆款主题（封面即“历史同款”风格），写入输出元数据供看板展示。
   */
  async _generateCover(segment, videoPath, outputPath, titleInfo) {
    if (!this.ffmpeg.isAvailable) {
      console.warn('[ContentGenerator] ffmpeg not available, skipping cover generation');
      return { path: null, layout: 'unavailable' };
    }

    try {
      // 2026-12-31 提速：原来抽 6 张候选帧再调视觉模型打分（实测 ~20s）+ 再调一次版式 LLM。
      // 现在直接取成片前段 1 帧（跳过开场转场/黑场），封面文件 0.3s 内产出。
      const coverDir = dirname(outputPath);
      const framePath = join(coverDir, `coverpick_${Date.now()}.jpg`);
      const meta = await this.ffmpeg.getMetadata(videoPath).catch(() => ({}));
      const vs = (Array.isArray(meta?.streams) ? meta.streams : []).find((s) => s.codec_type === 'video');
      const fw = Number(vs?.width) || 1080;
      const fh = Number(vs?.height) || 1920;
      const totalSec = Number(meta?.format?.duration) || 0;
      const pickAt = Math.min(Math.max(0.8, 1.2), Math.max(0.8, totalSec - 0.5));
      await this.ffmpeg.run(this.ffmpeg.ffmpegPath, [
        '-ss', pickAt.toFixed(2), '-i', videoPath, '-frames:v', '1', '-q:v', '2', '-y', framePath,
      ]);
      if (!existsSync(framePath) || statSync(framePath).size < 100) {
        await this.ffmpeg.run(this.ffmpeg.ffmpegPath, ['-ss', '0', '-i', videoPath, '-frames:v', '1', '-q:v', '2', '-y', framePath]);
      }
      if (!existsSync(framePath) || statSync(framePath).size < 100) {
        console.warn('[ContentGenerator] 封面抽帧失败（ffmpeg 不可用或源视频损坏），跳过封面生成');
        return { path: null, layout: 'no_frame', retroFrom: null };
      }
      const design = null;

      // 历史同款：找该段匹配过的爆款主题，封面设计往同款上靠
      let retroFrom = null;
      try {
        const matched = segment.matchedHitThemes || segment.matched_hit_themes;
        const arr = typeof matched === 'string' ? JSON.parse(matched) : (matched || []);
        if (arr.length) {
          arr.sort((a, b) => (b.similarity_score || 0) - (a.similarity_score || 0));
          retroFrom = arr[0].theme_name || null;
        }
      } catch { /* ignore */ }
      if (!retroFrom) {
        try {
          const top = (this.store.getAllHitThemes(5) || [])[0];
          retroFrom = top ? top.theme_name : null;
        } catch { /* ignore */ }
      }

      // 用 ffmpeg 把标题烧到封面上：自动换行 + 自适应字号，长标题不会被左右裁掉
      const safeCoverTitle = sanitizeRenderText(titleInfo?.text || '') || 'Video';
      const coverScale = fh / 1920 || 1;
      const fit = fitTextBlock(safeCoverTitle, Math.max(16, Math.round(48 * coverScale)), fw * 0.9, {
        maxLines: 3, autoWrap: true, minRatio: 0.55,
      });
      // 字体走 _resolveFontFile（会把冒号正确转义；找不到/中文选了拉丁字体时回退微软雅黑）
      const fontFile = this._resolveFontFile('', safeCoverTitle);
      const fontParam = fontFile ? `:fontfile='${escapeFilterPath(fontFile)}'` : '';
      const tmpFiles = [];
      try {
        const txt = this._writeTempText(fit.lines.join('\n'), tmpFiles);
        const drawtext =
          `drawtext=textfile='${escapeFilterPath(txt)}':expansion=none:fontsize=${fit.fontSize}:line_spacing=${Math.max(2, Math.round(fit.fontSize * 0.16))}:` +
          `fontcolor=white:box=1:boxcolor=#FF6B35@0.8:boxborderw=${Math.max(8, Math.round(14 * coverScale))}:` +
          `x=(w-text_w)/2:y=${Math.round(20 * coverScale)}${fontParam}`;
        await this.ffmpeg.run(this.ffmpeg.ffmpegPath, ['-i', framePath, '-vf', drawtext, '-frames:v', '1', '-q:v', '2', '-y', outputPath]);
      } finally {
        for (const f of tmpFiles) { try { if (existsSync(f)) unlinkSync(f); } catch { /* ignore */ } }
        try { if (existsSync(framePath)) unlinkSync(framePath); } catch { /* ignore */ }
      }

      return {
        path: outputPath,
        layout: design?.suggested_layout || 'center_text',
        titleText: titleInfo?.text,
        retroFrom, // 历史同款主题
        colorScheme: design?.color_scheme || { background: '#000000', text: '#FFFFFF', accent: '#FF6B35' }
      };
    } catch (err) {
      console.error(`[ContentGenerator] Cover generation failed: ${err.message}`);
      return { path: null, layout: 'failed', error: err.message };
    }
  }

  /**
   * 用「用户上传的封面图」合成成片目录里的 _cover.jpg（2026-12-31）。
   *
   * 以前不管有没有上传封面，都会从粗剪里抽一帧 + 调视觉模型挑「最好看的一帧」当封面文件，
   * 于是用户看到成片旁边躺着一张「莫名其妙截的图」。现在有上传封面时：
   * 同一张封面图 + 同一句标题文案 + 同一画幅 → 与成片第一帧完全一致。
   * 同时保持原图颜色（不做任何压暗/调色）。
   */
  async _generateCoverFromUpload(coverPath, outputPath, titleInfo, roughcutPath, opts = {}) {
    try {
      const coverCfg = opts.coverImage && typeof opts.coverImage === 'object' ? opts.coverImage : {};
      const ts = opts.titleFontStyle && typeof opts.titleFontStyle === 'object' ? opts.titleFontStyle : {};
      const meta = await this.ffmpeg.getMetadata(roughcutPath).catch(() => ({}));
      const vStream = (Array.isArray(meta?.streams) ? meta.streams : []).find((s) => s.codec_type === 'video');
      const w0 = Number(vStream?.width) || 1080;
      const h0 = Number(vStream?.height) || 1920;
      const wantVertical = opts.vertical !== false;
      const outW = wantVertical ? Math.floor((h0 * 9) / 16 / 2) * 2 : Math.ceil((h0 * 16) / 9 / 2) * 2;
      const outH = wantVertical ? h0 : Math.ceil((outW * 9) / 16 / 2) * 2;

      const safeTitle = sanitizeRenderText(titleInfo?.text || '');
      const font = this._resolveFontFile(ts.font, safeTitle);
      const fontParam = font ? `:fontfile='${escapeFilterPath(font)}'` : '';
      const textY = Math.max(0.02, Math.min(0.98, Number(coverCfg.textY ?? 0.68)));
      const scaleY = outH / 1920 || 1;
      const basePx = Number(coverCfg.textSize) > 0 ? Number(coverCfg.textSize) * scaleY : 46 * scaleY;
      // 2026-12-31：封面文案按画面宽度自动换行 + 自适应字号，长标题不会再左右被裁掉
      const fit = fitTextBlock(safeTitle, Math.max(14, basePx), outW * 0.9, {
        maxLines: 3, autoWrap: coverCfg.autoWrap !== false, minRatio: 0.55,
      });
      const color = /^#[0-9a-fA-F]{6}$/.test(String(coverCfg.textColor || '')) ? String(coverCfg.textColor) : 'white';
      const outline = Number(coverCfg.textOutline) > 0
        ? Math.max(1, Math.round(Number(coverCfg.textOutline) * scaleY))
        : Math.max(2, Math.round(3 * scaleY));
      const shadow = coverTextShadowSpec(coverCfg.textShadow, fit.fontSize);
      const shadowPart = shadow
        ? `:shadowcolor=black@${shadow.opacity.toFixed(2)}:shadowx=${shadow.offset}:shadowy=${shadow.offset}`
        : '';

      const vf = [
        `scale=${outW}:${outH}:force_original_aspect_ratio=decrease`,
        `pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2:black`,
        'setsar=1',
      ];
      const tmpFiles = [];
      try {
        if (fit.lines.length) {
          const txtFile = this._writeTempText(fit.lines.join('\n'), tmpFiles);
          vf.push(
            `drawtext=textfile='${escapeFilterPath(txtFile)}':expansion=none:fontsize=${fit.fontSize}:line_spacing=${Math.max(2, Math.round(fit.fontSize * 0.16))}:` +
              `fontcolor=${color}:borderw=${outline}:bordercolor=black@0.85${shadowPart}:` +
              `x=(w-text_w)/2:y=(h-text_h)*${textY.toFixed(3)}${fontParam}`
          );
        }
        await this.ffmpeg.run(this.ffmpeg.ffmpegPath, [
          '-i', coverPath,
          '-vf', vf.join(','),
          '-frames:v', '1',
          '-q:v', '2',
          '-y', outputPath,
        ]);
      } finally {
        for (const f of tmpFiles) { try { if (existsSync(f)) unlinkSync(f); } catch { /* ignore */ } }
      }
      return { path: outputPath, layout: 'uploaded_cover', titleText: titleInfo?.text || '' };
    } catch (err) {
      console.warn(`[ContentGenerator] 上传封面合成失败，退回使用原图: ${err.message}`);
      try {
        copyFileSync(coverPath, outputPath);
        return { path: outputPath, layout: 'uploaded_cover_raw', titleText: titleInfo?.text || '' };
      } catch {
        return { path: null, layout: 'failed', error: err.message };
      }
    }
  }

  /**
   * Compose final video with title overlay and subtitles.
   *
   * @param {string} clipPath
   * @param {{text?: string}|null} titleInfo
   * @param {{path?: string}|null} subtitleInfo  可为 null(字幕关闭)
   * @param {string} outputPath
   * @param {{burnTitle?: boolean}} [opts] burnTitle=false 时不烧标题,只烧字幕
   */
  /**
   * 合成最终成片：把画面处理与文字叠加一次性做完。
   *
   * 这里以前只支持"标题 + 字幕"两个叠加,界面上另外十几个开关（竖屏、
   * 冷开场、闪前、标题卡、自动变焦、BGM、音效、水印…）在后端完全没有实现,
   * 勾了不生效也不报错 —— 用户以为生效了,拿到的还是同一个片子。
   * 现在逐项落地,每项都能在成片上看出来。
   *
   * @param {object} opts
   *   burnTitle  烧标题
   *   vertical   竖屏(不竖屏时加上下黑边,而不是拉伸变形)
   *   titleCard  开头标题卡
   *   coldOpen   冷开场:前 N 秒定格首帧并叠大字
   *   flashForward 闪前:开头插一段后面出现的画面(先给结果再讲过程)
   *   autoZoom   关键帧自动推近
   *   keyframes  [{ sec, score }] 自动变焦依据(情绪/能量峰)
   *   bgmPath    背景音乐
   *   bgmVolume  BGM 音量(0~1)
   *   duckBgm    人声出现时压低 BGM
   *   sfx        爆点音效
   *   sfxAt      [sec] 音效插入点
   *   watermark  水印文字
   *   captionStyle 字幕样式: auto|none|bold|karaoke
   *   captionSize  字幕字号
   *   flashSeconds 闪前时长(秒)
   *   durationSec 粗剪时长(用于兜底计算)
   */
  /**
   * 生成最终成片（2026-12-31 重写）。
   * 提速：视频(NVENC p1) 与音频(loudnorm/混音 + aac_coder fast) 并行编码，最后 -c copy 封装；
   *       没有音频处理需求时音频直接 copy 不重编码（原来音频独占 ~11s）。
   * 修复：标题/封面/尾标智能换行+自适应字号（不再左右被裁）；
   *       字幕先转带 PlayRes 的 ASS 再烧（字号/MarginV/描边坐标正确，BorderStyle=1 不再黑块/飞出画面）；
   *       结尾藏带货片段保留原声（以前 concat a=0 把声音丢了）。
   */
  async _composeFinalVideo(clipPath, titleInfo, subtitleInfo, outputPath, opts = {}) {
    if (!this.ffmpeg.isAvailable) throw new Error('ffmpeg not available');
    const tmpFiles = [];
    try {
      return await this._composeFinalVideoRun(clipPath, titleInfo, subtitleInfo, outputPath, opts, tmpFiles);
    } finally {
      for (const f of tmpFiles) {
        try { if (existsSync(f)) unlinkSync(f); } catch { /* ignore */ }
      }
    }
  }

  /** 写一个临时 UTF-8 文本文件给 drawtext 的 textfile 用（多行文字用 textfile 最稳，不怕转义/换行） */
  _writeTempText(text, tmpFiles) {
    const dir = join(tmpdir(), 'glb-render-tmp');
    mkdirSync(dir, { recursive: true });
    const f = join(dir, `dt_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.txt`);
    writeFileSync(f, String(text ?? ''), 'utf8');
    if (Array.isArray(tmpFiles)) tmpFiles.push(f);
    return f;
  }

  /**
   * SRT -> ASS（带明确的 PlayResX/PlayResY = 输出分辨率）。
   * libass 解析 SRT 时默认 PlayRes 是 384x288，之前 force_style 里的 FontSize / MarginV
   * 是按像素算的，放到 288 坐标系里会被放大好几倍 —— 用户把「字幕位置」拉到 740px 时
   * 字幕直接飞出画面（成片里看不到字幕）。转成 ASS 并声明 PlayRes 后，所有数值都是像素。
   */
  _srtToAss(srtPath, assPath, width, height) {
    const raw = readFileSync(srtPath, 'utf8').replace(/^\uFEFF/, '');
    const blocks = raw.split(/\r?\n\r?\n+/);
    const toAssTime = (t) => {
      const m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(t);
      if (!m) return '0:00:00.00';
      return `${Number(m[1])}:${String(m[2]).padStart(2, '0')}:${String(m[3]).padStart(2, '0')}.${String(m[4]).slice(0, 2).padEnd(2, '0')}`;
    };
    const events = [];
    for (const b of blocks) {
      const lines = b.split(/\r?\n/).filter((l) => l.trim() !== '');
      const ti = lines.findIndex((l) => l.includes('-->'));
      if (ti < 0) continue;
      const [a, z] = lines[ti].split('-->').map((s) => s.trim());
      const text = lines.slice(ti + 1).join('\\N').replace(/[{}]/g, '').trim();
      if (!text) continue;
      events.push(`Dialogue: 0,${toAssTime(a)},${toAssTime(z)},Default,,0,0,0,,${text}`);
    }
    const W = width || 720;
    const H = height || 1280;
    const fs = Math.max(12, Math.round(H * 0.045));
    const mv = Math.round(H * 0.06);
    const ass = [
      '[Script Info]',
      'ScriptType: v4.00+',
      `PlayResX: ${W}`,
      `PlayResY: ${H}`,
      'ScaledBorderAndShadow: yes',
      'WrapStyle: 0',
      'YCbCr Matrix: TV.709',
      '',
      '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      `Style: Default,Microsoft YaHei,${fs},&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,1,2,24,24,${mv},1`,
      '',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      ...events,
      '',
    ].join('\n');
    writeFileSync(assPath, ass, 'utf8');
    return assPath;
  }

  async _composeFinalVideoRun(clipPath, titleInfo, subtitleInfo, outputPath, opts, tmpFiles) {
    const rawTitle = String(titleInfo?.text || '');
    const safeTitle = sanitizeRenderText(rawTitle);
    const subtitlePath = subtitleInfo?.path;
    const ts = opts.titleFontStyle && typeof opts.titleFontStyle === 'object' ? opts.titleFontStyle : {};

    const meta = await this.ffmpeg.getMetadata(clipPath).catch(() => ({}));
    const vStream = (Array.isArray(meta?.streams) ? meta.streams : []).find((s) => s.codec_type === 'video');
    const aStream = (Array.isArray(meta?.streams) ? meta.streams : []).find((s) => s.codec_type === 'audio');
    const w0 = Number(vStream?.width) || 1080;
    const h0 = Number(vStream?.height) || 1920;
    const dur = Number(opts.durationSec) || Number(meta?.format?.duration) || 0;
    const fmtDur = Number(meta?.format?.duration) || 0;
    const vStreamDur = Number(vStream?.duration) || 0;
    const aStreamDur = Number(aStream?.duration) || 0;
    const vStart = Number(vStream?.start_time) || 0;
    const aStart = Number(aStream?.start_time) || 0;
    // 以视频流时长为主时间轴：容器时长可能包含音频预卷/尾巴，按它裁音频会让音画逐段错位
    const mainDur = vStreamDur > 0.05 ? vStreamDur : (fmtDur || aStreamDur || dur || 0);
    // copy 拼接的粗剪视频首帧会晚 ~21ms（AAC priming 对齐），旧粗剪甚至晚 ~1s；
    // 音频同步裁掉这段起点（配合 aresample async），即使切片缺失无法重建也能把错位压到最小
    const audioStartTrim = vStart > 0.005 && vStart < 2.5 ? vStart : 0;
    // 保留源帧率（原来强制 25fps 会丢帧/卡顿，还多一次 fps 重采样）
    const FPS = (() => {
      const r = String(vStream?.avg_frame_rate || vStream?.r_frame_rate || '30/1');
      const [n, d] = r.split('/').map(Number);
      const fps = d ? n / d : n;
      return Number.isFinite(fps) && fps >= 15 && fps <= 60 ? Math.round(fps) : 30;
    })();

    // ── ① 画幅：先算出目标 outW×outH，后面文字换行/字幕 ASS 都要用 ──
    const filters = [];
    const zoomFilters = [];
    const wantVertical = opts.vertical !== false;
    let outW = w0;
    let outH = h0;
    if (wantVertical) {
      if (w0 > h0) {
        outW = Math.floor((h0 * 9) / 16 / 2) * 2;
        outH = h0;
        filters.push(`crop=${outW}:${outH}:(in_w-${outW})/2:0`);
      } else if (w0 !== h0) {
        outW = Math.floor((h0 * 9) / 16 / 2) * 2;
        outH = h0;
        if (w0 !== outW) {
          filters.push(`scale=${outW}:${outH}:force_original_aspect_ratio=decrease,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2:black`);
        }
      }
    } else if (h0 > w0) {
      outW = Math.ceil((h0 * 16) / 9 / 2) * 2;
      outH = Math.ceil((outW * 9) / 16 / 2) * 2;
      filters.push(`scale=${outW}:${outH}:force_original_aspect_ratio=decrease,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2:black`);
    }
    const scaleY = outH / 1920 || 1;

    // ── ② 冷开场：开头定格首帧 ──────────────────────────────────
    const coldSec = Number(opts.coldOpenSeconds) || (opts.coldOpen ? 1.2 : 0);
    const coldOn = Boolean(opts.coldOpen && coldSec > 0);
    if (coldOn) {
      filters.push(`tpad=start_mode=clone:start_duration=${coldSec}`);
    }

    // ── ③ 自动变焦（只对 ≤60s 短视频启用）────────────────────────
    // 实测 zoompan 在 3 分钟以上长片上会跑飞（输出暴涨、时长多出 8s），且整段极慢。
    // 长片直接跳过，保证时长准确与出片速度。
    const kf = Array.isArray(opts.keyframes) ? opts.keyframes : [];
    if (opts.autoZoom && kf.length > 0 && dur > 0 && dur <= 60) {
      const peaks = kf
        .filter((k) => Number.isFinite(Number(k.sec)) && Number(k.sec) > 1 && Number(k.sec) < dur - 1)
        .sort((a, b) => Number(b.score) - Number(a.score))
        .slice(0, 3);
      if (peaks.length > 0) {
        const terms = peaks.map((p) => {
          const s = Math.max(0, Number(p.sec) - 1.5);
          const e = Math.min(dur, Number(p.sec) + 1.5);
          const span = Math.max(0.5, e - s);
          return `between(in_time,${s.toFixed(2)},${e.toFixed(2)})*0.12*(in_time-${s.toFixed(2)})/${span.toFixed(2)}`;
        });
        zoomFilters.push(
          `zoompan=z='1+${terms.join('+')}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${w0}x${h0}:fps=${FPS}`
        );
      }
    }

    // ── ④ 标题：智能换行 + 自适应字号（不再单行超出画面被裁）──────
    const titleAutoWrap = ts.autoWrap !== false;
    const baseTitlePx = Number(ts.size) > 0 ? Number(ts.size) * scaleY : 36 * scaleY;
    const titleFit = fitTextBlock(safeTitle, Math.max(10, baseTitlePx), outW * 0.9, {
      maxLines: 3, autoWrap: titleAutoWrap, minRatio: 0.55,
    });
    const titleColor = /^#[0-9a-fA-F]{6}$/.test(String(ts.color || '')) ? String(ts.color) : 'white';
    const titleShadow = Number.isFinite(Number(ts.shadow)) ? Math.max(0, Number(ts.shadow)) : 0;
    const titleShadowPart = titleShadow > 0 ? `:shadowcolor=black@${Math.min(1, titleShadow / 10).toFixed(2)}:shadowx=2:shadowy=2` : '';
    const titleBoxPart = (() => {
      const c = String(ts.boxColor || '#FF6B35');
      const o = Number.isFinite(Number(ts.boxOpacity)) ? Math.max(0, Math.min(1, Number(ts.boxOpacity))) : 0.8;
      if (!(o > 0)) return ''; // 底板完全透明就别加 box 了，省一层绘制
      return `:box=1:boxcolor=${c}@${o.toFixed(2)}:boxborderw=${Math.max(6, Math.round(14 * scaleY))}`;
    })();
    const titleFontResolved = this._resolveFontFile(ts.font, safeTitle);
    const titleFontParam = titleFontResolved ? `:fontfile='${escapeFilterPath(titleFontResolved)}'` : '';
    const titleMarginTop = Math.round(20 * scaleY);
    const titleMarginBottom = Math.round(140 * scaleY);
    const titleYExpr = (() => {
      const pos = String(ts.position || 'top');
      const off = Number.isFinite(Number(ts.offsetY)) ? Number(ts.offsetY) : 0;
      const offPx = Math.round(off * scaleY);
      const plus = (n) => (n >= 0 ? `+${n}` : `${n}`);
      if (pos === 'bottom') return `h-text_h-${titleMarginBottom}${plus(offPx)}`;
      if (pos === 'middle') return `(h-text_h)/2${plus(offPx)}`;
      return `${titleMarginTop + offPx}`;
    })();
    const titleFile = titleFit.lines.length ? this._writeTempText(titleFit.lines.join('\n'), tmpFiles) : '';
    const titleBase = titleFile
      ? `drawtext=textfile='${escapeFilterPath(titleFile)}':expansion=none:fontsize=${titleFit.fontSize}:line_spacing=${Math.max(2, Math.round(titleFit.fontSize * 0.16))}`
      : '';
    const cardSec = Number(opts.titleCardSeconds) || 1.8;
    if (opts.titleCard && titleBase && cardSec > 0) {
      filters.push(
        `${titleBase}:fontcolor=${titleColor}${titleShadowPart}:box=1:boxcolor=black@0.55:boxborderw=${Math.max(8, Math.round(18 * scaleY))}:` +
        `x=(w-text_w)/2:y=(h-text_h)/2-40:enable='between(t,0,${cardSec})'${titleFontParam}`
      );
    }
    const burnTitle = opts.burnTitle !== false;
    if (burnTitle && titleBase && !opts.titleCard) {
      filters.push(
        `${titleBase}:fontcolor=${titleColor}${titleShadowPart}${titleBoxPart}:` +
        `x=(w-text_w)/2:y=${titleYExpr}${titleFontParam}`
      );
    }

    // ── ⑤ 字幕：先转 ASS（带 PlayRes=outW×outH）再烧，坐标/字号才正确 ──
    const hasSubtitle = Boolean(subtitlePath && existsSync(subtitlePath));
    if (hasSubtitle) {
      const cs = opts.captionFontStyle && typeof opts.captionFontStyle === 'object' ? opts.captionFontStyle : {};
      const style = String(opts.captionStyle || 'auto');
      const rawSize = Number.isFinite(Number(opts.captionSize)) && Number(opts.captionSize) > 0
        ? Number(opts.captionSize)
        : (Number(cs.size) > 0 ? Number(cs.size) : 0);
      const size = rawSize > 0 ? Math.max(10, Math.round(rawSize * scaleY)) : 0;

      const parts = [];
      let subFontFile = '';
      if (cs.font) {
        const af = this._assFontFor(cs.font);
        if (af) {
          parts.push(`FontName=${sanitizeAssField(af.family)}`);
          if (af.file) subFontFile = af.file;
        } else {
          parts.push(`FontName=${sanitizeAssField(cs.font)}`);
        }
      }
      if (size > 0) parts.push(`FontSize=${size}`);
      if (cs.bold) parts.push(`Bold=1`);
      if (/^#[0-9a-fA-F]{6}$/.test(String(cs.color || ''))) {
        parts.push(`PrimaryColour=&H${assColorFromHex(String(cs.color))}`);
        parts.push(`OutlineColour=&H00000000`);
      }
      // 描边：BorderStyle=1 才是"描边"；原来写成 3 是"不透明底框"，自定义描边时字幕会变成黑块/位置异常
      const outlineRaw = Number.isFinite(Number(cs.outline))
        ? Math.max(0, Number(cs.outline))
        : (style === 'bold' ? 3 : undefined);
      if (outlineRaw !== undefined) {
        const outlinePx = outlineRaw > 0 ? Math.max(1, Math.round(outlineRaw * scaleY)) : 0;
        parts.push(`BorderStyle=1`);
        parts.push(`Outline=${outlinePx}`);
      }
      const shadowRaw = Number.isFinite(Number(cs.shadow)) ? Math.max(0, Number(cs.shadow)) : undefined;
      if (shadowRaw !== undefined) parts.push(`Shadow=${shadowRaw > 0 ? Math.max(1, Math.round(shadowRaw * scaleY)) : 0}`);
      // MarginV 距底部像素（按 1080p 基准值缩放到实际 outH）
      if (Number.isFinite(Number(cs.marginV)) && Number(cs.marginV) > 0) {
        parts.push(`MarginV=${Math.round(Number(cs.marginV) * scaleY)}`);
      }
      // 底部底条：BorderStyle=3 不透明框；libass 用 OutlineColour 填框色
      if (cs.box) {
        const op = Number.isFinite(Number(cs.boxOpacity)) ? Math.max(0, Math.min(1, Number(cs.boxOpacity))) : 0.5;
        const alpha = Math.round((1 - op) * 255).toString(16).toUpperCase().padStart(2, '0');
        parts.push('BorderStyle=3');
        parts.push(`Outline=${Math.max(2, Math.round(6 * scaleY))}`);
        parts.push(`OutlineColour=&H${alpha}000000`);
      }

      // SRT -> 带 PlayRes 的 ASS（放到同目录临时文件，compose 结束自动删）
      let burnSubPath = subtitlePath;
      if (/\.srt$/i.test(subtitlePath)) {
        const assPath = join(dirname(subtitlePath), basename(subtitlePath).replace(/\.[^.]+$/, '') + '.burn.ass');
        try {
          this._srtToAss(subtitlePath, assPath, outW, outH);
          tmpFiles.push(assPath);
          burnSubPath = assPath;
        } catch (err) {
          console.warn(`[ContentGenerator] SRT→ASS 失败，回退直烧 SRT：${err.message}`);
        }
      }
      const fontsDirPart = subFontFile ? `:fontsdir='${escapeFilterPath(dirname(subFontFile))}'` : '';
      const subBase = `subtitles='${escapeSubtitlesPath(burnSubPath)}'${fontsDirPart}`;
      if (parts.length > 0) {
        filters.push(`${subBase}:force_style='${parts.join(',')}'`);
      } else if (style === 'bold') {
        filters.push(`${subBase}:force_style='FontSize=${Math.max(12, Math.round(22 * scaleY))},PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=3,Shadow=1'`);
      } else {
        filters.push(subBase);
      }
    }

    // ── ⑥ 水印 ──────────────────────────────────────────────────
    const wm = sanitizeRenderText(opts.watermark || '');
    if (wm) {
      const wmText = escapeDrawtext(wm);
      const wmFont = this._resolveFontFile('', wm);
      const wmFontParam = wmFont ? `:fontfile='${escapeFilterPath(wmFont)}'` : '';
      filters.push(
        `drawtext=text='${wmText}':fontsize=${Math.max(12, Math.round(22 * scaleY))}:fontcolor=white@0.7:box=1:boxcolor=black@0.35:` +
        `x=w-tw-24:y=h-th-24${wmFontParam}`
      );
    }

    // ── 拼接素材：封面图(仅第 1 帧) / 结尾藏带货（保留原声）────────────
    const coverCfg = opts.coverImage && typeof opts.coverImage === 'object' ? opts.coverImage : null;
    const coverPath = coverCfg && coverCfg.usePath ? String(coverCfg.usePath).trim() : '';
    const hasCover = Boolean(coverPath && existsSync(coverPath));
    if (coverCfg && !hasCover && coverPath) {
      console.warn(`[ContentGenerator] 封面图不存在，已忽略: ${coverPath}`);
    }
    const tailCfg = opts.tailVideo && typeof opts.tailVideo === 'object' ? opts.tailVideo : null;
    const tailPath = tailCfg && tailCfg.usePath ? String(tailCfg.usePath).trim() : '';
    const hasTail = Boolean(tailPath && existsSync(tailPath));
    if (tailCfg && !hasTail && tailPath) {
      console.warn(`[ContentGenerator] 藏带货视频不存在，已忽略: ${tailPath}`);
    }
    let tailMeta = {};
    if (hasTail) tailMeta = await this.ffmpeg.getMetadata(tailPath).catch(() => ({}));
    const tailVStream = (Array.isArray(tailMeta?.streams) ? tailMeta.streams : []).find((s) => s.codec_type === 'video');
    const tailDur = Number(tailVStream?.duration)
      || Number(tailMeta?.format?.duration)
      || 0;
    const tailHasAudio = (Array.isArray(tailMeta?.streams) ? tailMeta.streams : []).some((s) => s.codec_type === 'audio');
    const coverSec = hasCover ? Number((1 / FPS).toFixed(4)) : 0;
    const tailTotal = hasTail ? (tailDur > 0 ? tailDur : 3) : 0;
    // 总时长 = 封面首帧 + 冷开场定格 + 主片 + 藏带货尾巴；音视频两端都按这个值对齐
    const totalDur = coverSec + (coldOn ? coldSec : 0) + mainDur + tailTotal;

    // 封面/尾标文案：同样做换行+自适应，不再左右溢出
    const baseCoverPx = Number(coverCfg?.textSize) > 0 ? Number(coverCfg.textSize) * scaleY : 46 * scaleY;
    const coverFit = hasCover
      ? fitTextBlock(safeTitle, Math.max(14, baseCoverPx), outW * 0.9, {
          maxLines: 3, autoWrap: coverCfg?.autoWrap !== false, minRatio: 0.55,
        })
      : { fontSize: 0, lines: [] };
    const coverFile = coverFit.lines.length ? this._writeTempText(coverFit.lines.join('\n'), tmpFiles) : '';
    const tailLabel = hasTail ? sanitizeRenderText(tailCfg?.labelText || '') : '';
    const baseTailPx = Number(tailCfg?.labelSize) > 0 ? Number(tailCfg.labelSize) * scaleY : 40 * scaleY;
    const tailFit = tailLabel
      ? fitTextBlock(tailLabel, Math.max(12, baseTailPx), outW * 0.9, { maxLines: 2, autoWrap: true, minRatio: 0.6 })
      : { fontSize: 0, lines: [] };
    const tailTextFile = tailFit.lines.length ? this._writeTempText(tailFit.lines.join('\n'), tmpFiles) : '';

    // ── 视频输入与滤镜图 ─────────────────────────────────────────
    const videoArgs = ['-i', clipPath];
    let vInputCount = 1;
    let idxCover = -1;
    if (hasCover) {
      // 封面图只作为成片第 1 帧（1/FPS 秒），不额外占时长
      videoArgs.push('-loop', '1', '-framerate', String(FPS), '-t', String(coverSec), '-i', coverPath);
      idxCover = vInputCount++;
    }
    let idxTail = -1;
    if (hasTail) {
      videoArgs.push('-i', tailPath);
      idxTail = vInputCount++;
    }

    const hasVideoFilter = filters.length > 0 || zoomFilters.length > 0;
    const vf = [...zoomFilters, ...filters].join(',');
    const chains = [];
    let videoOut = null;
    if (hasCover || hasTail) {
      const fullNorm = `scale=${outW}:${outH}:force_original_aspect_ratio=decrease,pad=${outW}:${outH}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=${FPS},format=yuv420p`;
      // 主片：画幅已在 ① 处理过，这里只做像素/帧率归一（不再二次 scale+pad，省一层重采样）
      const mainChain = [...zoomFilters, ...filters];
      chains.push(`[0:v]setpts=PTS-STARTPTS,${mainChain.length ? mainChain.join(',') + ',' : ''}setsar=1,fps=${FPS},format=yuv420p[vmain]`);
      const parts = [];
      if (hasCover) {
        const textY = Math.max(0.02, Math.min(0.98, Number(coverCfg?.textY ?? 0.68)));
        const color = /^#[0-9a-fA-F]{6}$/.test(String(coverCfg?.textColor || '')) ? String(coverCfg.textColor) : 'white';
        const outline = Number(coverCfg?.textOutline) > 0 ? Math.max(1, Math.round(Number(coverCfg.textOutline) * scaleY)) : Math.max(2, Math.round(3 * scaleY));
        const coverShadow = coverTextShadowSpec(coverCfg?.textShadow, coverFit.fontSize);
        const coverShadowPart = coverShadow
          ? `:shadowcolor=black@${coverShadow.opacity.toFixed(2)}:shadowx=${coverShadow.offset}:shadowy=${coverShadow.offset}`
          : '';
        const coverFont = this._resolveFontFile(ts.font, safeTitle);
        const coverFontParam = coverFont ? `:fontfile='${escapeFilterPath(coverFont)}'` : '';
        const cvf = [fullNorm];
        if (coverFile) {
          cvf.push(
            `drawtext=textfile='${escapeFilterPath(coverFile)}':expansion=none:fontsize=${coverFit.fontSize}:line_spacing=${Math.max(2, Math.round(coverFit.fontSize * 0.16))}:` +
            `fontcolor=${color}:borderw=${outline}:bordercolor=black@0.85${coverShadowPart}:` +
            `x=(w-text_w)/2:y=(h-text_h)*${textY.toFixed(3)}${coverFontParam}`
          );
        }
        chains.push(`[${idxCover}:v]setpts=PTS-STARTPTS,${cvf.join(',')}[vcover]`);
        parts.push('[vcover]');
      }
      parts.push('[vmain]');
      if (hasTail) {
        const tvf = [fullNorm];
        if (tailTextFile) {
          const tFont = this._resolveFontFile(ts.font, tailLabel);
          const tFontParam = tFont ? `:fontfile='${escapeFilterPath(tFont)}'` : '';
          tvf.push(
            `drawtext=textfile='${escapeFilterPath(tailTextFile)}':expansion=none:fontsize=${tailFit.fontSize}:line_spacing=${Math.max(2, Math.round(tailFit.fontSize * 0.16))}:fontcolor=white:` +
            `borderw=${Math.max(2, Math.round(3 * scaleY))}:bordercolor=black@0.85:x=(w-text_w)/2:y=h-text_h-${Math.round(60 * scaleY)}${tFontParam}`
          );
        }
        chains.push(`[${idxTail}:v]setpts=PTS-STARTPTS,${tvf.join(',')}[vtail]`);
        parts.push('[vtail]');
      }
      const trimTotal = totalDur > 0 ? `,trim=duration=${totalDur.toFixed(3)}` : '';
      chains.push(`${parts.join('')}concat=n=${parts.length}:v=1:a=0${trimTotal},setpts=PTS-STARTPTS[vcat]`);
      videoOut = '[vcat]';
    }
    const videoGraph = chains.length ? chains.join(';') : null;

    // ── 音频规划：有没有需要重编码的音频处理 ─────────────────────
    const bgmPath = String(opts.bgmPath || '').trim();
    const hasBgm = Boolean(bgmPath && existsSync(bgmPath));
    if (opts.bgmPath && !hasBgm) console.warn(`[ContentGenerator] BGM 文件不存在，已忽略: ${opts.bgmPath}`);
    const wantSfx = opts.sfx !== false;
    let sfxAt = Array.isArray(opts.sfxAt) ? opts.sfxAt.map(Number).filter((n) => Number.isFinite(n) && n >= 0) : [];
    if (wantSfx) {
      if (sfxAt.length === 0 && dur > 8) sfxAt = [3, 8];
      sfxAt = sfxAt.slice(0, 4);
    }
    const wantSfxHere = wantSfx && sfxAt.length > 0;
    const wantNormalize = Boolean(opts.audioNormalize);
    // 纯直通音频：没有任何音频处理、也没有任何会改变时间轴的操作（封面/冷开场/尾巴/自动变焦）→ 才可直接 copy 原声
    const audioCopyFast = !hasBgm && !wantSfxHere && !wantNormalize && !hasTail && !hasCover && !coldOn && zoomFilters.length === 0;
    const needAudioEncode = !audioCopyFast && Boolean(aStream || hasBgm || hasTail);

    // 完全无事可做：直接复制粗剪
    if (!hasVideoFilter && !hasCover && !hasTail && audioCopyFast) {
      copyFileSync(clipPath, outputPath);
      console.log(`[ContentGenerator] No processing requested, copied roughcut: ${outputPath}`);
      return outputPath;
    }

    const vTmp = join(dirname(outputPath), `.v_tmp_${process.pid}_${Date.now()}.mp4`);
    const aTmp = join(dirname(outputPath), `.a_tmp_${process.pid}_${Date.now()}.m4a`);
    tmpFiles.push(vTmp, aTmp);
    const videoNeedsEncode = hasVideoFilter || hasCover || hasTail;

    // ── 视频编码（只编画面 -an；NVENC p1 → QSV → x264 梯子）────────
    const ladders = [
      ['-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'hq', '-cq', '23'],
      ['-c:v', 'h264_qsv', '-preset', 'medium', '-global_quality', '23'],
      ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23'],
    ];
    const encodeVideo = async () => {
      let lastErr = null;
      for (const enc of ladders) {
        const args = [...videoArgs];
        if (videoGraph) args.push('-filter_complex', videoGraph);
        // 有拼接素材时画面已在 filter_complex 里拼好，不能再叠 -vf
        if (hasVideoFilter && !videoOut) args.push('-vf', vf ? `setpts=PTS-STARTPTS,${vf}` : 'setpts=PTS-STARTPTS');
        args.push('-map', videoOut || '0:v:0');
        if (totalDur > 0) args.push('-t', totalDur.toFixed(3));
        args.push('-an', ...enc, '-pix_fmt', 'yuv420p', '-y', vTmp);
        try {
          await this.ffmpeg.run(this.ffmpeg.ffmpegPath, args);
          console.log(`[ContentGenerator] Video encoded with ${enc[1]} → ${basename(vTmp)}`);
          return;
        } catch (err) {
          lastErr = err;
          const msg = String(err.message || '');
          if (/(fontfile|drawtext|subtitles|filter|Invalid data|No such filter|filter_complex)/i.test(msg)) {
            console.warn(`[ContentGenerator] 滤镜错误，不再试其它编码器：${msg.slice(0, 200)}`);
            throw err;
          }
          console.warn(`[ContentGenerator] Encoder ${enc[1]} failed, trying next: ${msg.slice(0, 150)}`);
        }
      }
      throw lastErr || new Error('all encoders failed');
    };

    // ── 音频编码（独立 ffmpeg，与视频并行；含主声/BGM/音效/响度/封面静音/冷开场静音/藏带货原声）──
    const encodeAudio = async () => {
      const audioArgs = ['-i', clipPath];
      let aIdx = 1;
      let bgmIdx = -1;
      let tailIdx = -1;
      if (hasBgm) { audioArgs.push('-stream_loop', '-1', '-i', bgmPath); bgmIdx = aIdx++; }
      if (hasTail) { audioArgs.push('-i', tailPath); tailIdx = aIdx++; }
      const achains = [];
      const duckBgm = hasBgm && opts.duckBgm !== false;
      // 主声先归零时间轴：粗剪可能带极小的 AAC priming 偏移，不归零会和视频起点越差越多
      const audioStartPart = audioStartTrim > 0 ? `atrim=start=${audioStartTrim.toFixed(6)},` : '';
      if (duckBgm) {
        achains.push(`[0:a]${audioStartPart}asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0,asplit=2[a0mix][a0sc]`);
      } else {
        achains.push(`[0:a]${audioStartPart}asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0[a0mix]`);
      }
      let aOut = '[a0mix]';
      if (hasBgm) {
        const vol = Math.max(0, Math.min(1, Number(opts.bgmVolume ?? 0.22)));
        achains.push(`[${bgmIdx}:a]asetpts=PTS-STARTPTS,volume=${vol},aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[bgmraw]`);
        if (duckBgm) {
          achains.push(`[bgmraw][a0sc]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=300[bgmduck]`);
          achains.push(`[a0mix][bgmduck]amix=inputs=2:duration=first:dropout_transition=0[amixout]`);
        } else {
          achains.push(`[a0mix][bgmraw]amix=inputs=2:duration=first:dropout_transition=0[amixout]`);
        }
        aOut = '[amixout]';
      }
      if (wantSfxHere) {
        for (const at of sfxAt) {
          const ms = Math.round(at * 1000);
          const label = (aOut || '[a0mix]').replace(/^\[|\]$/g, '');
          achains.push(
            `sine=frequency=1200:duration=0.18,volume=0.35,aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,adelay=${ms}|${ms}[sfx${ms}]`
          );
          achains.push(`[${label}][sfx${ms}]amix=inputs=2:duration=first:dropout_transition=0[amix${ms}]`);
          aOut = `[amix${ms}]`;
        }
      }
      if (wantNormalize) {
        const srcLabel = (aOut || '[a0mix]').replace(/^\[|\]$/g, '');
        achains.push(`[${srcLabel}]loudnorm=I=-16:TP=-1.5:LRA=11,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[aout]`);
        aOut = '[aout]';
      }
      // 主声归一到 48k 立体声并裁/补到【视频主片时长】，保证与画面逐帧对齐
      const mainLabel = aOut || '[a0mix]';
      const mainDurPart = mainDur > 0 ? `,apad,atrim=duration=${mainDur.toFixed(3)}` : '';
      achains.push(`${mainLabel}aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo${mainDurPart},asetpts=N/SR/TB[amain]`);
      const audioParts = [];
      if (hasCover) {
        // 封面 1 帧（coverSec 秒）对应静音，保证主声与画面零偏移
        achains.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${coverSec.toFixed(4)},asetpts=N/SR/TB[acover]`);
        audioParts.push('[acover]');
      }
      if (coldOn) {
        // 冷开场视频 tpad 定格 coldSec 秒，音频必须同步补等长静音，否则整片音画会提前 coldSec 秒
        achains.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${coldSec.toFixed(3)},asetpts=N/SR/TB[acold]`);
        audioParts.push('[acold]');
      }
      audioParts.push('[amain]');
      if (hasTail) {
        const td = tailTotal;
        if (tailHasAudio) {
          // 2026-12-31：藏带货保留原声（之前 concat a=0 把声音丢了）
          achains.push(`[${tailIdx}:a]asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,apad,atrim=duration=${td.toFixed(3)},asetpts=N/SR/TB[atail]`);
        } else {
          achains.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${td.toFixed(3)},asetpts=N/SR/TB[atail]`);
        }
        audioParts.push('[atail]');
      }
      let aMix = '[amain]';
      if (audioParts.length > 1) {
        achains.push(`${audioParts.join('')}concat=n=${audioParts.length}:v=0:a=1[amixed]`);
        aMix = '[amixed]';
      }
      // 最终再按总时长统一裁/补一次：和视频端 trim 到同一个 totalDur，避免容器时长差造成尾部漂移
      const totalDurPart = totalDur > 0 ? `,apad,atrim=duration=${totalDur.toFixed(3)}` : '';
      achains.push(`${aMix}aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo${totalDurPart},asetpts=N/SR/TB[aoutfinal]`);
      await this.ffmpeg.run(this.ffmpeg.ffmpegPath, [
        ...audioArgs,
        '-filter_complex', achains.join(';'),
        '-map', '[aoutfinal]',
        '-vn',
        '-c:a', 'aac', '-aac_coder', 'fast', '-b:a', '192k', '-ar', '48000', '-ac', '2',
        ...(totalDur > 0 ? ['-t', totalDur.toFixed(3)] : []),
        '-y', aTmp,
      ], 600000);
      console.log('[ContentGenerator] Audio encoded (fast coder, parallel)');
    };

    // 并行跑视频与音频编码（两条 ffmpeg 互不依赖）
    const jobs = [];
    if (videoNeedsEncode) jobs.push(encodeVideo());
    if (needAudioEncode) jobs.push(encodeAudio());
    if (jobs.length) await Promise.all(jobs);

    // ── 封装：视频 + 音频 -c copy 进最终 mp4 ─────────────────────
    const videoSrc = videoNeedsEncode ? vTmp : clipPath;
    const muxArgs = ['-i', videoSrc];
    if (needAudioEncode) {
      muxArgs.push('-i', aTmp);
      muxArgs.push('-map', '0:v:0', '-map', '1:a:0');
    } else if (aStream || audioCopyFast) {
      // 音频直通：从粗剪复制原声（零重编码）
      if (videoSrc === clipPath) {
        copyFileSync(clipPath, outputPath);
        console.log(`[ContentGenerator] No processing needed, copied roughcut: ${outputPath}`);
        return outputPath;
      }
      muxArgs.push('-i', clipPath);
      muxArgs.push('-map', '0:v:0', '-map', '1:a:0?');
    }
    if (totalDur > 0) muxArgs.push('-t', totalDur.toFixed(3));
    muxArgs.push('-c', 'copy', '-movflags', '+faststart', '-y', outputPath);
    await this.ffmpeg.run(this.ffmpeg.ffmpegPath, muxArgs, 600000);

    // 成片交付前强制量一次时间轴：起点/时长偏差超过阈值就按较短轨裁齐并告警，绝不静默交付音画错位片
    try {
      const outMeta = await this.ffmpeg.getMetadata(outputPath);
      const streams = Array.isArray(outMeta?.streams) ? outMeta.streams : [];
      const ov = streams.find((s) => s.codec_type === 'video');
      const oa = streams.find((s) => s.codec_type === 'audio');
      if (ov && oa) {
        const ovStart = Number(ov.start_time) || 0;
        const oaStart = Number(oa.start_time) || 0;
        const ovDur = Number(ov.duration) || 0;
        const oaDur = Number(oa.duration) || 0;
        if (Math.abs(ovStart - oaStart) > 0.12 || Math.abs(ovDur - oaDur) > 0.25) {
          console.warn(`[ContentGenerator] 成片音画时间轴异常：v=${ovDur.toFixed(3)}s@${ovStart.toFixed(3)} a=${oaDur.toFixed(3)}s@${oaStart.toFixed(3)}（预期 ${totalDur.toFixed(3)}s）`);
          const minDur = Math.min(ovDur || totalDur, oaDur || totalDur);
          if (minDur > 0.1) {
            const fixTmp = outputPath + '.syncfix.mp4';
            await this.ffmpeg.run(this.ffmpeg.ffmpegPath, [
              '-i', outputPath,
              '-map', '0:v:0', '-map', '0:a:0',
              '-c', 'copy', '-t', minDur.toFixed(3),
              '-movflags', '+faststart', '-y', fixTmp,
            ], 600000);
            copyFileSync(fixTmp, outputPath);
            try { unlinkSync(fixTmp); } catch { /* ignore */ }
            console.warn(`[ContentGenerator] 已按较短轨裁齐成片时长到 ${minDur.toFixed(3)}s`);
          }
        }
      }
    } catch (err) {
      console.warn(`[ContentGenerator] 成片时间轴校验失败（保留成片）: ${err.message}`);
    }
    console.log(`[ContentGenerator] Composed (parallel A/V) → ${outputPath}`);
    return outputPath;
  }

  /**
   * Find a usable TrueType font on Windows for ffmpeg drawtext.
   */
  _findFontFile() {
    // 2026-09-24：以前硬编码 C:/Windows/Fonts，系统盘不是 C、或者字体被精简掉的机器上
    // 会全部落空返回 null → drawtext 拿不到 fontfile，依赖 fontconfig（ffmpeg-static 通常没有）
    // → 成片直接失败，然后被降级成没标题没字幕的副本。改为按 SystemRoot 拼 + 多几个候选。
    return this._resolveFontFile() || null;
  }

  /** 纯 ASCII 字体缓存目录（放 LOCALAPPDATA 下，路径不含中文/空格更稳） */
  _fontCacheDir() {
    const base = process.env.LOCALAPPDATA || process.env.APPDATA || tmpdir();
    const dir = join(base, 'GLBStudio', 'font-cache');
    try { mkdirSync(dir, { recursive: true }); } catch { /* 建不了就让调用方失败 */ }
    return dir;
  }

  _isAsciiPath(p) {
    return /^[\x20-\x7E]+$/.test(String(p || ''));
  }

  /**
   * 把字体复制到纯 ASCII 路径再交给 ffmpeg。
   * 实机踩坑：剪映下载的字体在 `.../后现代体.otf` 这类中文路径下，
   * ffmpeg 的 FreeType 在 Windows 上打不开 → 字体回退 fontconfig 默认字体 → 中文全变「□」。
   * 用路径+大小+mtime 算 hash 当文件名，换字体/更新字体会自动重新复制。
   */
  _cacheFontFile(file) {
    const st = statSync(file);
    const ext = (extname(file) || '.ttf').toLowerCase();
    const key = createHash('sha1').update(`${file}|${st.size}|${st.mtimeMs}`).digest('hex').slice(0, 12);
    const dest = join(this._fontCacheDir(), `f_${key}${ext}`);
    if (!existsSync(dest) || statSync(dest).size !== st.size) {
      copyFileSync(file, dest);
    }
    return dest;
  }

  /**
   * 剪映字体目录扫描：用户自己下载的字体（Resources/Font/*.ttf|otf）
   * + 剪映模板缓存里常见的中文字体（AITextTemplate/Resource/<id>/*.ttf|otf）。
   * 返回 { 展示名: { file, family } }，展示名同时支持带「剪映·」前缀。
   */
  _jianyingFontCatalog() {
    if (this._jyFontCatalog) return this._jyFontCatalog;
    const map = {};
    const local = process.env.LOCALAPPDATA || '';
    const roots = [
      join(local, 'JianyingPro', 'User Data', 'Resources', 'Font'),
      join(local, 'JianyingPro', 'User Data', 'Cache', 'AITextTemplate', 'Resource'),
    ];
    const walk = (dir, depth) => {
      let ents = [];
      try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of ents) {
        if (ent.name === '__MACOSX' || ent.name.startsWith('.')) continue;
        const full = join(dir, ent.name);
        if (ent.isDirectory()) { if (depth < 3) walk(full, depth + 1); continue; }
        if (!/\.(ttf|otf|ttc)$/i.test(ent.name)) continue;
        const base = basename(ent.name, extname(ent.name));
        const alias = JIANYING_FONT_ALIASES[base] || (/[\u4e00-\u9fff]/.test(base) ? base : '');
        if (!alias) continue;
        let size = 0;
        try { size = statSync(full).size; } catch { continue; }
        // 小于 300KB 的基本都是纯拉丁字体，中文必然缺字，直接不收录
        if (size < 300 * 1024) continue;
        const entry = { file: full, family: readFontFamilyName(full) || alias };
        map[alias] = entry;
        map[`剪映·${alias}`] = entry;
      }
    };
    roots.forEach((r) => walk(r, 0));
    this._jyFontCatalog = map;
    return map;
  }

  /**
   * 按字体名解析出一个真实的字体文件路径（可直接给 drawtext 的 fontfile）。
   *
   * @param {string} [name] 界面上的字体显示名，如 "微软雅黑" / "剪映·后现代体"
   * @param {string} [text] 要渲染的文案；含中文时禁止落到纯拉丁字体（否则整行豆腐块）
   */
  _resolveFontFile(name = '', text = '') {
    const raw = String(name || '').trim();
    const want = raw.replace(/^剪映[·・.\-]?/, '');
    const cjk = hasCJK(text);

    // 1) 剪映字体（用户下载的 + 模板缓存中文字体）
    if (want) {
      const jy = this._jianyingFontCatalog();
      const hit = jy[raw] || jy[want];
      if (hit?.file && existsSync(hit.file)) {
        try { return this._isAsciiPath(hit.file) ? hit.file : this._cacheFontFile(hit.file); }
        catch { return hit.file; }
      }
    }

    // 2) 系统字体
    const root = (process.env.SystemRoot || 'C:////Windows').replace(/[\\/]+$/, '');
    const FONT_MAP = {
      '微软雅黑': ['msyhbd.ttc', 'msyh.ttc'],
      '微软雅黑粗体': ['msyhbd.ttc'],
      '黑体': ['simhei.ttf'],
      '宋体': ['simsun.ttc', 'simsun.ttf'],
      '楷体': ['simkai.ttf'],
      '仿宋': ['simfang.ttf'],
      '思源黑体': ['NotoSansSC-VF.ttf', 'SourceHanSansSC-Regular.otf', 'NotoSansSC-Regular.otf'],
      '苹方': ['PingFang.ttc'],
      '思源宋体': ['NotoSerifSC-VF.ttf', 'SourceHanSerifSC-Regular.otf', 'NotoSerifSC-Regular.otf'],
      'Arial': ['arial.ttf', 'arialbd.ttf'],
      'Times New Roman': ['times.ttf'],
      'Segoe UI': ['segoeui.ttf', 'segoeuib.ttf'],
      'Impact': ['impact.ttf']
    };
    // 中文文案选了纯拉丁字体 → 忽略该选择，走默认中文字体
    const wantUsable = want && !(cjk && LATIN_ONLY_FONTS.has(want));
    const candidates = wantUsable
      ? [...(FONT_MAP[want] || []), ...FONT_MAP['微软雅黑'], 'arial.ttf']
      : ['msyhbd.ttc', 'msyh.ttc', 'simhei.ttf', 'simsun.ttc', 'msyh.ttf', 'NotoSansSC-VF.ttf', 'arial.ttf', 'segoeui.ttf'];
    for (const n of candidates) {
      const p = `${root}/Fonts/${n}`;
      if (existsSync(p)) return p;
    }
    if (want && !wantUsable) console.warn(`[ContentGenerator] 字体「${want}」不含中文字形，已回退默认中文字体`);
    else if (raw) console.warn(`[ContentGenerator] 找不到字体「${raw}」，回退默认字体`);
    return null;
  }

  /**
   * 字幕（libass）用的字体：返回 { family, file }。
   * - 剪映字体：复制到 ASCII 缓存目录（同时作为 subtitles 的 fontsdir），FontName 用字体内部家族名。
   * - 系统字体：映射成 ASS 认识的家族名（Microsoft YaHei / SimHei ...）。
   */
  _assFontFor(name = '') {
    const raw = String(name || '').trim();
    if (!raw) return null;
    const want = raw.replace(/^剪映[·・.\-]?/, '');
    const jy = this._jianyingFontCatalog();
    const hit = jy[raw] || jy[want];
    if (hit?.file && existsSync(hit.file)) {
      try {
        return { family: hit.family || want, file: this._cacheFontFile(hit.file) };
      } catch {
        return { family: hit.family || want, file: '' };
      }
    }
    if (ASS_SYSTEM_FAMILY[raw]) return { family: ASS_SYSTEM_FAMILY[raw], file: '' };
    if (ASS_SYSTEM_FAMILY[want]) return { family: ASS_SYSTEM_FAMILY[want], file: '' };
    return null;
  }

  /** 列出可用的字体名（界面/接口用）：系统常见字体 + 剪映字体 */
  listAvailableFonts() {
    const out = new Set();
    for (const n of ['微软雅黑', '微软雅黑粗体', '黑体', '宋体', '楷体', '仿宋', '思源黑体', '思源宋体', 'Arial', 'Segoe UI', 'Impact']) out.add(n);
    for (const k of Object.keys(this._jianyingFontCatalog())) {
      if (k.startsWith('剪映·')) out.add(k);
    }
    return [...out];
  }

  // ─── Helpers ───

  _extractSegmentText(transcript, startMs, endMs) {
    if (!Array.isArray(transcript)) return '';
    // 用“区间重叠”而非“严格包含”：跨段边界的句子以前会被两边同时丢掉，导致字幕断档。
    const text = transcript
      .filter(t => {
        const tStart = (t.start ?? t.start_ms ?? 0);
        const tEnd = (t.end ?? t.end_ms ?? tStart);
        return tStart < endMs && tEnd > startMs;
      })
      .map(t => t.text || t.word || '')
      .join(' ');
    return text;
  }

  _extractSegmentTranscript(transcript, startMs, endMs) {
    if (!Array.isArray(transcript)) return [];
    return transcript.filter(t => {
      const tStart = (t.start ?? t.start_ms ?? 0);
      const tEnd = (t.end ?? t.end_ms ?? tStart);
      return tStart < endMs && tEnd > startMs;
    });
  }

  /**
   * 词级字幕分组（2026-11-12）：有词级时间戳时把长句拆成可阅读的短句
   * （≤14 字、≤4 秒）。以前整句一条字幕——200 字的讲解就是一屏字幕墙，
   * 而且时间用的是句首，句尾的字幕早就该换了。
   * 没有词级时间戳的句子（云端稿/老稿）保持整句输出。
   */
  _splitCueByWords(t, offset, fallbackStart, fallbackEnd) {
    const text = String(t.text || t.word || '').trim();
    if (!text) return [];
    const words = (Array.isArray(t.words) ? t.words : []).filter((w) => String(w.text || '').trim());
    if (words.length < 2) {
      return [{
        start: (t.start ?? t.start_ms ?? fallbackStart) + offset,
        end: (t.end ?? t.end_ms ?? fallbackEnd) + offset,
        text,
      }];
    }
    // 分组规则抽到 _groupWordRows，裁剪分支要拿同一套规则去裁词
    const out = this._groupWordRows(words);
    return out.map((r) => ({ ...r, start: r.start + offset, end: r.end + offset }));
  }

  /**
   * 词级成行的唯一规则（2026-11-13 抽出；2027-01-02 重写为「按语义断句」）。
   * 时间取首词起点到末词终点。无裁剪与逐句裁剪两条路径共用，避免两套规则漂移。
   * 入参 words 需按时间升序，返回**源素材时间轴**上的短句。
   *
   * 老规则是纯贪心计字：满 14 字或超 4 秒就切，不看标点 —— 于是出现
   * 「你只要没 / 有从低音去练起」「你会出现什 / 么问题？」这种断在词中间、
   * 时间又短到和下一行重叠的碎行，看着跳脱。现在分三层：
   *   1) 先把词槽按标点聚成语义小节（，、；：。！？…），标点跟着前一个词走；
   *   2) 相邻小节在 ≤14 字、≤4 秒、且不跨句末标点（。！？…）的前提下合并成一行，
   *      短句不再被拆散；
   *   3) 无标点超长分句用动态规划切：行数尽量少、长短尽量匀，并偏好「的/了」之后、
   *      「你/我/就/都/不/没…」之前、停顿之后这类语义断点，而不是数到第 14 个字下刀。
   * 阈值全留在方法内部：两条调用路径共用这一套，不再有第二套。
   */
  _groupWordRows(words) {
    const MAXC = 14;        // 单行最多字数（含标点）
    const MAXD = 4000;      // 单行最长时长（毫秒）
    const TARGET = 8;       // 超长无标点分句的理想行长
    const ROWPEN = 6;       // 每多切一行的代价，避免长句被切成细碎小条
    const STRONG = '。！？!?…';             // 句末标点：到此收行，不再与后文合并
    const BREAK = '，,、；;：:。！？!?…';    // 任意标点先切成语义小节
    const PUNCT_ONLY = /^[，,、；;：:。！？!?…]+$/;
    const TAIL_OK = '的了着过吗呢吧啊嘛呀';   // 这些字之后断开读着顺
    const HEAD_OK = '你我他她它咱您这那谁什么怎为因所但可不然就都也还很更最太才只又再要会能在是有把被给让对跟和与而或如虽即从到向往用来去请其当每各某第好嗯啊哦哎';
    const HEADS = ['所以', '因为', '但是', '然后', '如果', '不过', '其实', '就是', '比如', '或者', '而且', '并且', '那么', '这个', '那个', '什么', '怎么', '时候', '现在', '大家', '同学', '我们', '你们', '他们', '直接', '一定'];

    // 词槽归一化。静音占位 <sil> 不是人说的话：丢掉，否则一行里凭空多个 <sil>；
    // 单独成词的标点并回前一个词，免得出现一行只有「，」。
    const toks = [];
    for (const w of words) {
      const wt = String(w.text || '').trim();
      if (!wt || /^<[^>]*>$/.test(wt)) continue;
      const ws = Math.round((Number(w.startSec) || 0) * 1000);
      const we = Math.round((Number(w.endSec) || 0) * 1000);
      if (toks.length && PUNCT_ONLY.test(wt)) {
        const prev = toks[toks.length - 1];
        prev.text += wt;
        prev.end = Math.max(prev.end, we, ws + 40);
        continue;
      }
      toks.push({ text: wt, start: ws, end: Math.max(we, ws + 40) });
    }
    if (!toks.length) return [];

    // 1) 按标点聚成语义小节
    const clauses = [];
    let cl = null;
    for (const tk of toks) {
      if (!cl) cl = { toks: [], text: '', start: tk.start, end: tk.end, strong: false };
      cl.toks.push(tk);
      cl.text += tk.text;
      cl.end = Math.max(cl.end, tk.end);
      const last = tk.text[tk.text.length - 1];
      if (BREAK.includes(last)) {
        cl.strong = STRONG.includes(last);
        clauses.push(cl);
        cl = null;
      }
    }
    if (cl) clauses.push(cl);

    // 3) 无标点超长分句：动态规划平衡切分
    const splitClause = (list) => {
      const n = list.length;
      const pref = [0];
      for (let k = 0; k < n; k++) pref.push(pref[k] + list[k].text.length);
      // 行首断点得分：越像「一句说完了、要起新话题」分越高
      const bonus = new Array(n + 1).fill(0);
      for (let j = 1; j < n; j++) {
        const prev = list[j - 1];
        const cur = list[j];
        let sc = 0;
        if (TAIL_OK.includes(prev.text[prev.text.length - 1])) sc += 2;
        if (HEAD_OK.includes(cur.text[0])) sc += 2;
        if (HEADS.some((h) => cur.text.startsWith(h))) sc += 2;
        if (HEADS.some((h) => prev.text.endsWith(h))) sc += 1;
        const gap = cur.start - prev.end;
        if (gap >= 300) sc += 3;
        else if (gap >= 120) sc += 2;
        bonus[j] = sc;
      }
      /*
       * 词槽是逐字的，光靠位置看不出「什么时|候」「从来没|有」是拦腰截断。
       * 借运行环境自带的 Intl.Segmenter 中文分词（Node 全量 ICU，零依赖）把
       * 「落在词中间」的断点重罚：–12 分。拿不到分词能力就跳过，只用位置打分。
       */
      try {
        if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
          const full = list.map((t) => t.text).join('');
          const inner = new Set();
          const seg = new Intl.Segmenter('zh-CN', { granularity: 'word' });
          for (const s of seg.segment(full)) {
            if (!s.isWordLike) continue;
            for (let k = 1; k < s.segment.length; k++) inner.add(s.index + k);
          }
          for (let j = 1; j < n; j++) {
            if (inner.has(pref[j])) bonus[j] -= 12;
          }
        }
      } catch (e) { /* 分词不可用：不影响成行 */ }
      const INF = 1e15;
      const dp = new Array(n + 1).fill(INF);
      const from = new Array(n + 1).fill(-1);
      dp[0] = 0;
      for (let i = 1; i <= n; i++) {
        // j 从小到大：同分时让最后一行取长的那半（15 字切 7+8 而不是 8+7，少把词拦腰截断）
        for (let j = 0; j < i; j++) {
          const len = pref[i] - pref[j];
          const dur = list[i - 1].end - list[j].start;
          // 超限只在「一个词就超」时放行，宁可一行长一点也不能把词丢掉
          if (i - j > 1 && (len > MAXC || dur > MAXD)) continue;
          if (dp[j] >= INF) continue;
          const d = len - TARGET;
          let cost = dp[j] + d * d + ROWPEN - (j > 0 ? bonus[j] : 0);
          if (j > 0 && len <= 2) cost += 25;   // 孤零零 1~2 个字的小尾巴
          if (cost < dp[i]) {
            dp[i] = cost;
            from[i] = j;
          }
        }
      }
      const out = [];
      let i = n;
      while (i > 0) {
        const j = from[i] >= 0 ? from[i] : i - 1;
        out.unshift({
          start: list[j].start,
          end: list[i - 1].end,
          text: list.slice(j, i).map((t) => t.text).join(''),
        });
        i = j;
      }
      return out;
    };

    // 2) 小节 → 行：短小节合并，超长小节平衡切
    const rows = [];
    let row = null;
    const flush = () => {
      if (row) rows.push({ start: row.start, end: row.end, text: row.text });
      row = null;
    };
    for (const c of clauses) {
      if (c.toks.length > 1 && (c.text.length > MAXC || c.end - c.start > MAXD)) {
        flush();
        for (const seg of splitClause(c.toks)) rows.push(seg);
        continue;
      }
      if (row && !row.strong && row.text.length + c.text.length <= MAXC && c.end - row.start <= MAXD) {
        row.text += c.text;
        row.end = Math.max(row.end, c.end);
        row.strong = c.strong;
        if (row.strong) flush();
        continue;
      }
      flush();
      row = { start: c.start, end: c.end, text: c.text, strong: c.strong };
      if (row.strong) flush();
    }
    flush();
    return rows;
  }

  /**
   * 逐句裁剪后的词级字幕（2026-11-13）：先拿保留子区间过滤词，
   * 再用同一套分组规则成行——被删掉的词根本不该出现在成片里。
   * 返回 null 表示这句没有可用的词级时间戳（云端稿/老稿），调用方退回整句插值。
   */
  _wordRowsInCut(t, cutStart, cutEnd) {
    const kept = (Array.isArray(t.words) ? t.words : [])
      .filter((w) => String(w.text || '').trim())
      .filter((w) => {
        const ws = Math.round((Number(w.startSec) || 0) * 1000);
        const we = Math.round((Number(w.endSec) || 0) * 1000);
        return we > cutStart && ws < cutEnd;
      });
    if (!kept.length) return null;
    return this._groupWordRows(kept);
  }

  /**
   * 幻觉/音乐噪音判定（2026-11-12）：ASR 对唱歌前奏、氛围音乐段会产出
   * "S ONG 李ABWHATWRONG WITHME YOU" 这类整条无中文的拉丁幻觉（实测烧进
   * 成片字幕，观感极差）。与其烧垃圾，不如不出这条字幕。
   * 判据：去掉标点空格后 —— 纯拉丁即噪音；汉字 ≤1 且拉丁 ≥6 也是噪音
   * （正常教学句哪怕夹英文术语，汉字也不会只有一两个）。
   */
  _isJunkCue(text) {
    const t = String(text || '').replace(/[\s\u3000-\u303F\uFF00-\uFFEF\u2018-\u201D"'\\\-—·~…]/g, '');
    if (!t) return true;
    const cjk = (t.match(/[\u3400-\u4DBF\u4E00-\u9FFF\u3040-\u30FF]/g) || []).length;
    const latin = (t.match(/[A-Za-z]/g) || []).length;
    if (cjk === 0 && latin >= 1) return true;
    if (cjk <= 1 && latin >= 6) return true;
    return false;
  }

  _msToSRT(ms) {
    // SRT 要求 HH:MM:SS,mmm（毫秒 3 位）。以前按厘秒输出 2 位（如 ,12），
    // 播放器/ffmpeg 会解析错乱或丢字幕。
    ms = Math.max(0, Math.round(ms));
    const totalSeconds = Math.floor(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const millis = ms % 1000;
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
  }
}

export default ContentGenerator;
