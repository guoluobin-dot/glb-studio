import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickTier, tuneBundleModels, LIGHT_CHAT_DEFAULT, LIGHT_VISION_DEFAULT } from '../hardware-tier.js';

const GB = 1024 * 1024 * 1024;

const cfgWith = (chat, vision = 'qwen2.5vl:7b') => ({
  ollama: { chatModel: chat, visionModel: vision },
  copywriting: { extractionModel: chat },
});

test('RAM>=16 不降档', () => {
  const r = pickTier(17 * GB, cfgWith('qwen3:8b-chat'));
  assert.equal(r.downgradeChat, false);
  assert.equal(r.downgradeVision, false);
});

test('RAM<16 降到 qwen3:4b，文案同源；RAM<12 vision 也降', () => {
  const cfg = cfgWith('qwen3:8b-chat', 'qwen2.5vl:7b');
  const r = pickTier(9.5 * GB, cfg);
  assert.equal(r.downgradeChat, true);
  assert.equal(r.downgradeVision, true);
  assert.equal(r.lightChat, LIGHT_CHAT_DEFAULT);
  assert.equal(r.lightVision, LIGHT_VISION_DEFAULT);
});

test('轻模型不命中重判定（重复启动不切来切去）', () => {
  const cfg = cfgWith(LIGHT_CHAT_DEFAULT, LIGHT_VISION_DEFAULT);
  const r = pickTier(8 * GB, cfg);
  assert.equal(r.downgradeChat, false);
  assert.equal(r.downgradeVision, false);
});

test('autoTune.enabled=false 整体跳过', () => {
  const cfg = { ...cfgWith('qwen3:8b-chat'), autoTune: { enabled: false } };
  const r = pickTier(5 * GB, cfg);
  assert.equal(r.downgradeChat, false);
  assert.equal(r.downgradeVision, false);
});

test('轻模型已在 tags → 直接切换并同步文案抽取模型', async () => {
  const cfg = cfgWith('qwen3:8b-chat');
  const after = { pulls: [] };
  const out = await tuneBundleModels(cfg, {
    totalRamBytes: 14 * GB, // <16 降 chat，>=12 不动 vision，聚焦 chat 链
    availableModels: ['qwen3:4b', 'qwen3:8b-chat', 'qwen2.5vl:7b'],
    pull: (m) => after.pulls.push(m),
    log: () => {},
  });
  assert.equal(cfg.ollama.chatModel, LIGHT_CHAT_DEFAULT);
  assert.equal(cfg.copywriting.extractionModel, LIGHT_CHAT_DEFAULT);
  assert.equal(cfg.ollama.visionModel, 'qwen2.5vl:7b', 'vision 不该被顺手改');
  assert.equal(out.pulls.length, 0);
  assert.deepEqual(after.pulls, []);
});

test('轻模型不在 tags → 不切（避免 404），只发起后台 pull', async () => {
  const cfg = cfgWith('qwen3:8b-chat', LIGHT_VISION_DEFAULT); // vision 已是轻的，隔离 chat 链
  const pulled = [];
  const out = await tuneBundleModels(cfg, {
    totalRamBytes: 14 * GB,
    availableModels: ['qwen3:8b-chat', 'qwen2.5vl:3b'],
    pull: (m) => pulled.push(m),
    log: () => {},
  });
  assert.equal(cfg.ollama.chatModel, 'qwen3:8b-chat', '文件里必须还留着能用的模型');
  assert.deepEqual(pulled, ['qwen3:4b']);
  assert.deepEqual(out.pulls, ['qwen3:4b']);
});

test('轻 vision 在 tags 且 RAM<12 → vision 切换', async () => {
  const cfg = cfgWith(LIGHT_CHAT_DEFAULT, 'qwen2.5vl:7b');
  const out = await tuneBundleModels(cfg, {
    totalRamBytes: 9.5 * GB,
    availableModels: ['qwen2.5vl:3b'],
    pull: () => {},
    log: () => {},
  });
  assert.equal(cfg.ollama.visionModel, LIGHT_VISION_DEFAULT);
  assert.ok(out.changed.some((c) => c.startsWith('ollama.visionModel')));
});

test('fetchTags 失败 → 保守不动', async () => {
  const cfg = cfgWith('qwen3:8b-chat');
  const out = await tuneBundleModels(cfg, {
    totalRamBytes: 9.5 * GB,
    fetchTags: async () => { throw new Error('connection refused'); },
    log: () => {},
  });
  assert.equal(cfg.ollama.chatModel, 'qwen3:8b-chat');
  assert.equal(out.changed.length, 0);
});
