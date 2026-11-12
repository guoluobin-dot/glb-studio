/**
 * 硬件档位自适配（batch9d：全家桶搬运便携化）。
 *
 * 场景：16GB 全家桶可能被压缩包发给任何人。本机满配能跑 qwen3:8b-chat，
 * 但内存 12/8GB 的机器让 8b 上了就是高峰期爆内存、推理十几分钟一条。
 * 这里的职责：启动时按物理内存判断要不要降档，降不降、降到谁，都写成
 * 一个纯函数（可注入可单测），真实的拉模型动作由调用方（hermes.js）做。
 *
 * 降档原则（只降不升）：
 *   - RAM ≥ 16GB：保持现状（8b-chat + qwen2.5vl:7b 是本桶的既定配比）
 *   - RAM < 16GB：chat 换 qwen3:4b（官方 tag，~2.6GB）
 *   - RAM < 12GB：vision 也换 qwen2.5vl:3b（官方 tag，~3.2GB）
 *   - autoTune.enabled === false 时整体不动（用户显式关闭）
 *
 * "重模型"的判定用名字里的档位（8b/14b/32b/72b）；轻模型（4b/3b）天然不命中，
 * 所以重复启动不会来回切。
 */
import os from "node:os";

export const LIGHT_CHAT_DEFAULT = "qwen3:4b";
export const LIGHT_VISION_DEFAULT = "qwen2.5vl:3b";

/** 名字带 8b/14b/32b/72b 的一律算重模型 */
function isHeavyChatModel(name) {
  const s = String(name || "").toLowerCase();
  return /(^|[^0-9])(8b|14b|32b|72b)([^0-9]|$)/.test(s);
}

function isHeavyVisionModel(name) {
  const s = String(name || "").toLowerCase();
  return /(^|[^0-9])(7b|8b|14b|32b|72b)([^0-9]|$)/.test(s);
}

/**
 * 纯判定，不碰网络不碰磁盘。
 * @returns {{gb: number, downgradeChat: boolean, downgradeVision: boolean,
 *            lightChat: string, lightVision: string, reason: string}}
 */
export function pickTier(totalRamBytes, config = {}) {
  const gb = Math.round(((totalRamBytes ?? os.totalmem()) / (1024 * 1024 * 1024)) * 10) / 10;
  const auto = config?.autoTune || {};
  const lightChat = String(auto.lightChat || LIGHT_CHAT_DEFAULT);
  const lightVision = String(auto.lightVision || LIGHT_VISION_DEFAULT);
  if (auto.enabled === false) {
    return { gb, downgradeChat: false, downgradeVision: false, lightChat, lightVision, reason: "autoTune.enabled=false，跳过" };
  }
  const chat = String(config?.ollama?.chatModel || "");
  const vision = String(config?.ollama?.visionModel || "");
  const downgradeChat = gb < 16 && isHeavyChatModel(chat);
  const downgradeVision = gb < 12 && isHeavyVisionModel(vision);
  const reason = downgradeChat || downgradeVision
    ? `RAM=${gb}GB → chat${downgradeChat ? ` ${chat}→${lightChat}` : "保持"} / vision${downgradeVision ? ` ${vision}→${lightVision}` : "保持"}`
    : `RAM=${gb}GB，现有模型不用降档`;
  return { gb, downgradeChat, downgradeVision, lightChat, lightVision, reason };
}

/**
 * 实际调档。
 * @param {object} config  Hermes 配置（原地改写 ollama.chatModel / visionModel / copywriting.extractionModel）
 * @param {object} opts
 *   - totalRamBytes: 由调用方传 os.totalmem()（保持无全局状态）
 *   - availableModels: 本机 ollama 已拉下来的模型名列表；缺省时调 opts.fetchTags() 现取
 *   - fetchTags(): async () => string[]（生产实现打 11434 /api/tags）
 *   - pull(model): (name) => void（生产实现后台 spawn ollama pull，拉完下次启动切换）
 *   - log(msg)
 * @returns {Promise<{changed: string[], pulls: string[], gb: number, reason: string}>}
 */
export async function tuneBundleModels(config, opts = {}) {
  const log = opts.log || (() => {});
  const tier = pickTier(opts.totalRamBytes ?? os.totalmem(), config);
  const out = { changed: [], pulls: [], gb: tier.gb, reason: tier.reason };
  if (!tier.downgradeChat && !tier.downgradeVision) {
    log(tier.reason);
    return out;
  }

  let models = Array.isArray(opts.availableModels) ? opts.availableModels : null;
  if (!models && typeof opts.fetchTags === "function") {
    try { models = await opts.fetchTags(); } catch (err) {
      log(`Ollama /api/tags 探不到（${err?.message || err}），这次不降档，保持现有模型`);
      return out;
    }
  }
  models = Array.isArray(models) ? models : [];

  const HEAVY_CHAT = /(^|[^0-9])(8b|14b|32b|72b)([^0-9]|$)/;
  const HEAVY_VISION = /(^|[^0-9])(7b|8b|14b|32b|72b)([^0-9]|$)/;
  const trySwitch = (apply, from, light, label, heavy) => {
    const fromStr = String(from || "");
    if (!fromStr || !heavy.test(fromStr.toLowerCase()) || fromStr === light) return false;
    if (models.includes(light)) {
      apply(light);
      out.changed.push(`${label}: ${fromStr} → ${light}`);
      return true;
    }
    // 轻模型本机还没有：发起后台下载，等下次启动自动切。
    // 现在就切会让每次生成 404，比"慢"更糟。
    out.pulls.push(light);
    return false;
  };

  if (tier.downgradeChat && config?.ollama) {
    const switched = trySwitch(
      (m) => { config.ollama.chatModel = m; },
      config.ollama.chatModel,
      tier.lightChat,
      "ollama.chatModel",
      HEAVY_CHAT
    );
    if (switched) {
      // 文案抽取里的模型跟主 chat 同源降级，别出现"正文 4b、文案回填 8b"的组合
      if (config?.copywriting?.extractionModel && HEAVY_CHAT.test(String(config.copywriting.extractionModel).toLowerCase())) {
        config.copywriting.extractionModel = tier.lightChat;
        out.changed.push(`copywriting.extractionModel: → ${tier.lightChat}`);
      }
    }
  }
  if (tier.downgradeVision && config?.ollama) {
    trySwitch(
      (m) => { config.ollama.visionModel = m; },
      config.ollama.visionModel,
      tier.lightVision,
      "ollama.visionModel",
      HEAVY_VISION
    );
  }

  for (const m of out.pulls) {
    try { opts.pull?.(m); } catch (err) { log(`后台拉取 ${m} 失败：${err?.message || err}`); }
  }
  log(tier.reason + (out.changed.length ? `（已切换 ${out.changed.length} 项）` : "") +
    (out.pulls.length ? `（后台下载 ${out.pulls.join(", ")}，完成后下次启动自动切换）` : ""));
  return out;
}
