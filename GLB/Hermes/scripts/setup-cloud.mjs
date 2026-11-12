#!/usr/bin/env node
/**
 * 配置云端通道（一条命令，不用手改 JSON）。
 *
 * 为什么要有这个：
 *   1) 手改 config/default.json 很容易带上 UTF-8 BOM —— 而 BOM 会让 JSON.parse
 *      直接抛错，服务起不来（这个坑踩过一次，症状是"改了配置之后一切都不对了"）。
 *   2) 密钥写在 default.json 里等于跟着版本库走，.gitignore 明确禁止。
 *   3) 桌面端面板只有 Gemini 一栏，DeepSeek / 自定义中转没有地方填。
 *
 * 用法：
 *   node scripts/setup-cloud.mjs deepseek <key>
 *   node scripts/setup-cloud.mjs relay <名称> <baseUrl> <key> [模型]
 *   node scripts/setup-cloud.mjs gemini <key> [baseUrl] [模型]
 *   node scripts/setup-cloud.mjs list
 *   node scripts/setup-cloud.mjs test
 *
 * 密钥一律写进 config/secrets.local.json（已被 .gitignore 忽略），
 * default.json 里只留 {env:NAME} 占位符 / 中转地址等非机密信息。
 * 改完不用重启：调度器每 30 秒检查一次配置变更并热重载。
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { readJsonFile, stripBom } from '../src/utils/read-config.js';
import { applyDesktopEngineSettings, findEngineSettingsFile } from '../src/utils/engine-settings.js';
import { buildCloudCandidates, cloudSummary } from '../src/llm/cloud-chain.js';
import { resolveProxy } from '../src/llm/proxy.js';
import { spawnSync } from 'child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const CONFIG = join(ROOT, 'config', 'default.json');
const SECRETS = join(ROOT, 'config', 'secrets.local.json');

function readSecrets() {
  if (!existsSync(SECRETS)) return {};
  try { return readJsonFile(SECRETS) || {}; } catch { return {}; }
}
/**
 * 读出"真实生效的配置"。
 * 桌面端面板保存的引擎设置也是配置来源（它的同步通道写死了旧盘符，一直是坏的），
 * 不叠加它的话这里会漏掉用户刚在面板里填的那把 key —— 明明服务能用，脚本报"没配"。
 */
function readEffectiveConfig() {
  const cfg = readJsonFile(CONFIG);
  applyDesktopEngineSettings(cfg);
  const secrets = readSecrets();
  if (secrets.DEEPSEEK_API_KEY) cfg.deepseek = { ...(cfg.deepseek || {}), apiKey: secrets.DEEPSEEK_API_KEY };
  if (secrets.GEMINI_API_KEY) cfg.gemini = { ...(cfg.gemini || {}), apiKey: secrets.GEMINI_API_KEY };
  /*
   * 音频 key 也必须在这里灌进去。
   *
   * 漏了它的后果：`setup-cloud.mjs asr <url> <key> whisper-1` 明明写成功了，
   * 紧接着 `test-asr` 却报"未配置音频 key" —— 因为 CloudASR 里
   * apiKey 是 {env:CLOUD_ASR_API_KEY} 占位符，要靠 process.env 解析，
   * 而灌 secrets 的 loadLocalSecrets() 只在 hermes.js（服务进程）里跑，
   * 这个脚本自己不灌。
   */
  if (secrets.CLOUD_ASR_API_KEY) {
    cfg.analyzer = cfg.analyzer || {};
    cfg.analyzer.cloudAsr = { ...(cfg.analyzer.cloudAsr || {}), apiKey: secrets.CLOUD_ASR_API_KEY };
  }
  return cfg;
}
/** 写文件一律不带 BOM，且写之前确保父目录存在 */
function writeJsonNoBom(file, obj) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`, { encoding: 'utf-8' });
}

/**
 * 把 key 同步写进桌面「引擎」面板的设置文件。
 *
 * 2026-10-12 加。为什么必须同步：
 * Hermes 的配置有三个来源 —— config/default.json（占位符）、
 * config/secrets.local.json（本脚本写的地方）、%APPDATA%/glb-studio/engine-settings.json
 * （桌面面板写的地方）。原先 applyDesktopEngineSettings 是**无条件**用面板的 key
 * 覆盖配置里的占位符，于是"用脚本配了新 key，服务还在用面板里那把旧的"
 * —— 界面上完全看不出来，排查时只会以为新 key 也是坏的。
 *
 * 现在改成了按 mtime 判定谁更新（见 utils/engine-settings.js 的 panelKeyWins），
 * 但这里仍然主动写一份到面板：两边一致就没有歧义，
 * 用户打开面板看到的也是真正在用的那把 key。
 *
 * 备份再写：面板文件是 Electron 在用的，写坏了桌面端会读不到设置。
 */
function syncKeyToPanel(apiKey, { model, baseUrl, protocol } = {}) {
  const file = findEngineSettingsFile();
  if (!file) return { ok: false, reason: '找不到桌面端设置文件（可能没装 GLB Studio，不影响 Hermes）' };
  try {
    let s = {};
    try { s = readJsonFile(file) || {}; } catch { /* 内容坏了就重建 */ }
    if (!s.cloud || typeof s.cloud !== 'object') s.cloud = {};
    s.cloud.provider = 'cloud';
    if (apiKey) s.cloud.apiKey = apiKey;
    if (model) s.cloud.model = model;
    if (protocol) s.cloudProtocol = protocol;
    if (baseUrl) s.cloudBaseUrl = baseUrl;
    const backup = `${file}.bak`;
    try { copyFileSync(file, backup); } catch { /* 没有原文件就没有备份 */ }
    writeJsonNoBom(file, s);
    return { ok: true, file };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

function usage() {
  console.log(`用法:
  node scripts/setup-cloud.mjs deepseek <key>
  node scripts/setup-cloud.mjs relay <名称> <baseUrl> <key> [模型]
  node scripts/setup-cloud.mjs gemini <key> [baseUrl] [模型]
  node scripts/setup-cloud.mjs asr <baseUrl> <key> <音频模型> [语言]
  node scripts/setup-cloud.mjs asr-off
  node scripts/setup-cloud.mjs list
  node scripts/setup-cloud.mjs test
  node scripts/setup-cloud.mjs test-asr`);
}

const [cmd, ...args] = process.argv.slice(2);

/*
 * 代理自愈：Node 只认环境变量里的代理，而且要靠 NODE_USE_ENV_PROXY=1 才启用，
 * 这个开关**只在进程启动时解析一次**，脚本内部再设 process.env 是来不及的。
 * 所以需要代理时就用带环境变量的方式把自己再跑一遍。
 *
 * 不做这件事的后果：脚本会直连，然后在 10 秒后报
 * "已配置代理 http://127.0.0.1:7897 但仍超时" —— 一句自相矛盾的话，
 * 会把人引到"代理坏了"这个错误方向上去。
 */
if (process.env.SETUP_CLOUD_RESPAWNED !== '1') {
  let proxy = null;
  try { proxy = resolveProxy(readJsonFile(CONFIG)); } catch { /* 读不到就按无代理处理 */ }
  const needProxy = !!proxy;
  const haveProxy = !!process.env.HTTPS_PROXY || !!process.env.HTTP_PROXY;
  const proxyOn = process.env.NODE_USE_ENV_PROXY === '1';
  if (needProxy && !(haveProxy && proxyOn)) {
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
      stdio: 'inherit',
      env: {
        ...process.env,
        SETUP_CLOUD_RESPAWNED: '1',
        HTTPS_PROXY: proxy,
        HTTP_PROXY: proxy,
        NODE_USE_ENV_PROXY: '1',
      },
    });
    process.exit(r.status ?? 1);
  }
}

if (!cmd || cmd === '-h' || cmd === '--help') { usage(); process.exit(0); }

if (cmd === 'list') {
  const cfg = readEffectiveConfig();
  const cands = buildCloudCandidates(cfg);
  console.log(`云端通道（${cands.length} 条）：`);
  if (!cands.length) console.log('  （一条都没配）');
  for (const c of cands) {
    console.log(`  - ${c.name} [${c.kind}] ${c.client?.baseUrl || ''} 模型=${c.client?.model || '?'}${c.missing ? `  ⚠ ${c.missing}` : ''}`);
  }
  process.exit(0);
}

if (cmd === 'test') {
  const cfg = readEffectiveConfig();
  const cands = buildCloudCandidates(cfg);
  if (!cands.length) { console.log('没有配置任何云端通道'); process.exit(1); }
  const results = [];
  for (const c of cands) {
    if (!c.client) { results.push({ name: c.name, ok: false, error: c.missing }); continue; }
    const t0 = Date.now();
    try {
      const h = await c.client.health();
      results.push({ name: c.name, ok: !!h.ok, error: h.error || null, elapsedMs: Date.now() - t0, models: (h.models || []).length });
    } catch (err) {
      results.push({ name: c.name, ok: false, error: err.message, elapsedMs: Date.now() - t0 });
    }
  }
  for (const r of results) {
    console.log(`${r.ok ? '✅' : '❌'} ${r.name}  ${r.elapsedMs ?? 0}ms  ${r.ok ? `可用（${r.models ?? 0} 个模型）` : r.error}`);
  }
  console.log(`\n${cloudSummary(cfg, results).verdict}`);
  process.exit(results.some((r) => r.ok) ? 0 : 1);
}

const cfg = readJsonFile(CONFIG);
const secrets = readSecrets();

if (cmd === 'deepseek') {
  const key = (args[0] || '').trim();
  if (!key) { console.error('缺少 key'); usage(); process.exit(1); }
  secrets.DEEPSEEK_API_KEY = key;
  writeJsonNoBom(SECRETS, secrets);
  cfg.deepseek = { ...(cfg.deepseek || {}), apiKey: '{env:DEEPSEEK_API_KEY}' };
  writeJsonNoBom(CONFIG, cfg);
  console.log('✅ 已配置 DeepSeek。密钥写入 config/secrets.local.json（不进版本库）。');
  console.log('   服务会在 30 秒内自动热重载，无需重启。');
  process.exit(0);
}

if (cmd === 'gemini') {
  const key = (args[0] || '').trim();
  if (!key) { console.error('缺少 key'); usage(); process.exit(1); }
  secrets.GEMINI_API_KEY = key;
  writeJsonNoBom(SECRETS, secrets);
  cfg.gemini = { ...(cfg.gemini || {}), apiKey: '{env:GEMINI_API_KEY}' };
  if (args[1]) cfg.gemini.baseUrl = args[1];
  if (args[2]) cfg.gemini.model = args[2];
  writeJsonNoBom(CONFIG, cfg);

  /*
   * 必须同步一份到桌面面板。
   *
   * 不这么做的话：面板文件里还躺着旧 key，而 applyDesktopEngineSettings
   * 是"最近改的那份生效"（见 utils/engine-settings.js 的 panelKeyWins）。
   * 用户只要打开面板点一次"保存"，面板 mtime 变新，旧 key 立刻反杀 ——
   * 表现为"明明刚配好能用了，过两天又不行了"。
   * 两边一致就没这个歧义。
   */
  const sync = syncKeyToPanel(key, { model: args[2], baseUrl: args[1], protocol: args[1] ? 'openai-compatible' : undefined });
  if (sync.ok) console.log(`✅ 已同步到桌面「引擎」面板（${sync.file}）`);
  else console.log(`⚠️  未能同步面板：${sync.reason}`);

  console.log('✅ 已配置 Gemini。服务会在 30 秒内自动热重载。');
  process.exit(0);
}

if (cmd === 'relay') {
  const [name, baseUrl, key, model] = args;
  if (!name || !baseUrl || !key) { console.error('缺少参数'); usage(); process.exit(1); }
  const relays = Array.isArray(cfg.llm?.relay) ? cfg.llm.relay.filter((r) => r && r.name !== name) : [];
  relays.push({ name, baseUrl: baseUrl.replace(/\/$/, ''), apiKey: key, model: model || 'gpt-4o-mini', protocol: 'openai-compatible', auth: 'bearer' });
  cfg.llm = { ...(cfg.llm || {}), relay: relays };
  writeJsonNoBom(CONFIG, cfg);
  console.log(`✅ 已添加中转通道「${name}」→ ${baseUrl}`);
  console.log('   注意：中转的 key 存在 default.json 里（它不在 .gitignore 覆盖范围内）。');
  console.log('   如果这台机器会提交代码，建议改用 deepseek 那种走 secrets.local.json 的方式。');
  process.exit(0);
}

/*
 * 云端语音识别配置。
 *
 * 用法：asr <baseUrl> <key> <音频模型> [语言]
 *   node scripts/setup-cloud.mjs asr https://api.openai.com/v1 sk-xxx whisper-1 zh
 *   node scripts/setup-cloud.mjs asr https://api.groq.com/openai/v1 gsk-xxx whisper-large-v3 zh
 *
 * 注意音频模型名和聊天模型名不是同一个（这是最容易配错的一处）：
 * OpenAI 是 whisper-1，Groq 是 whisper-large-v3。
 * 第三方中转要先确认它到底代理不代理 audio —— 只支持 chat 的中转一大堆。
 */
if (cmd === 'asr') {
  const [baseUrl, key, model, language] = args;
  if (!baseUrl || !key || !model) { console.error('缺少参数'); usage(); process.exit(1); }

  /*
   * 只改这次明确指定的东西，其余（protocol / chunkSeconds / concurrency /
   * maxMinutesPerRun / priority…）全部保留。
   *
   * 踩过的坑：这里原来是"展开后再逐个赋值"，第二次执行 `asr` 就把用户手调过的
   * provider 从 gemini 冲成 openai-compatible —— 而 APIMart 的音频只走 Gemini
   * 原生那一路，于是 `test-asr` 突然开始报"云端服务异常 not implemented"，
   * 看起来像服务商挂了，实际是配置被自己的脚本冲掉了。
   *
   * protocol 只在**用户没显式写过**时才按地址猜：地址看着像 Google 官方
   * 原生才给 gemini，别的中转一律 openai-compatible。
   */
  cfg.analyzer = cfg.analyzer || {};
  const prev = cfg.analyzer.cloudAsr || {};
  cfg.analyzer.cloudAsr = {
    ...prev,
    enabled: true,
    baseUrl: baseUrl.replace(/\/+$/, ''),
    apiKey: '{env:CLOUD_ASR_API_KEY}',
    model,
    language: language || prev.language || 'zh',
    provider: prev.provider
      || (/generativelanguage\.googleapis\.com/.test(baseUrl) ? 'gemini' : 'openai-compatible'),
    inherit: false,
    priority: prev.priority || 'before-local',
    fallbackToLocal: prev.fallbackToLocal !== false,
  };

  // 音频 key 走同一个 secrets 文件（已被 .gitignore 忽略），不落到 default.json
  secrets.CLOUD_ASR_API_KEY = key;
  writeJsonNoBom(SECRETS, secrets);
  writeJsonNoBom(CONFIG, cfg);

  const sync = syncKeyToPanel(key, { model });
  if (sync.ok) console.log(`✅ 已同步到桌面「引擎」面板（${sync.file}）`);
  else console.log(`⚠️  未能同步面板：${sync.reason}`);

  console.log(`✅ 已启用云端语音识别`);
  console.log(`   接口：${baseUrl}`);
  console.log(`   模型：${model}（语言 ${language || 'zh'}）`);
  console.log(`   密钥：写入 config/secrets.local.json（CLOUD_ASR_API_KEY，不进版本库）`);
  console.log(`\n下一步：node scripts/setup-cloud.mjs test-asr   ← 真发一段音频验证通不通`);
  console.log(`服务会在 30 秒内热重载，无需重启。`);
  process.exit(0);
}

if (cmd === 'asr-off') {
  cfg.analyzer = cfg.analyzer || {};
  cfg.analyzer.cloudAsr = { ...(cfg.analyzer.cloudAsr || {}), enabled: false };
  writeJsonNoBom(CONFIG, cfg);
  console.log('✅ 已关闭云端语音识别，转写回到本地 sherpa）。');
  process.exit(0);
}

if (cmd === 'test-asr') {
  const { CloudASR } = await import('../src/analyzer/cloud-asr.js');
  const asr = new CloudASR(readEffectiveConfig());
  if (!asr.available) {
    console.log(`❌ 不可用：${asr.configError}`);
    console.log('   配置方法：node scripts/setup-cloud.mjs asr <baseUrl> <key> <音频模型>');
    process.exit(1);
  }
  console.log(`探测 ${asr.baseUrl} 模型=${asr.model} ...`);
  const t0 = Date.now();
  const r = await asr.probe();
  console.log(`${r.ok ? '✅' : '❌'} ${r.ok ? '音频接口可用' : r.error}  (${Date.now() - t0}ms)`);
  if (!r.ok && r.supported === false) {
    console.log('   这一路不支持音频：换一家支持转写的服务商（OpenAI / Groq / 确认代理 audio 的中转）。');
  }
  process.exit(r.ok ? 0 : 1);
}

usage();
process.exit(1);