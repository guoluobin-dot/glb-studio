/**
 * 桌面端引擎设置合并的回归测试（2026-12-31）。
 *
 * 真实故障：默认配置已迁到 LocModel（OpenAI 兼容，127.0.0.1:8686，gemma-4-e4b），
 * 但 %APPDATA%\glb-studio\engine-settings.json 里还躺着旧版桌面端保存的
 * local.baseUrl=11434 + model=qwen3:8b-chat。每次 Hermes 启动/热重载都会
 * applyDesktopEngineSettings()，把正确配置覆盖回已经退役的 Ollama 地址。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyDesktopEngineSettings,
  isLocModelConfig,
} from '../engine-settings.js';

function withSettings(content, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'glb-engine-settings-'));
  const file = join(dir, 'engine-settings.json');
  writeFileSync(file, JSON.stringify(content), 'utf8');
  try { return fn(file); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function locModelCfg() {
  return {
    llm: { provider: 'ollama' },
    ollama: {
      baseUrl: 'http://127.0.0.1:8686/v1',
      apiMode: 'openai',
      chatModel: 'gemma-4-e4b',
      visionModel: 'gemma-4-e4b',
      enableThinking: true,
    },
  };
}

test('显式 LocModel 配置不被旧的 11434 / qwen3:8b-chat 桌面设置覆盖', () => {
  const cfg = locModelCfg();
  withSettings({
    defaultEngine: 'local',
    local: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b-chat' },
  }, (file) => {
    const r = applyDesktopEngineSettings(cfg, file);
    assert.equal(r.applied, true);
    assert.equal(cfg.ollama.baseUrl, 'http://127.0.0.1:8686/v1');
    assert.equal(cfg.ollama.chatModel, 'gemma-4-e4b');
    assert.equal(cfg.llm.provider, 'ollama');
  });
});

test('显式 LocModel 配置下，旧桌面文件只改 11434 地址也不会把模型换回旧名', () => {
  const cfg = locModelCfg();
  withSettings({
    defaultEngine: 'local',
    local: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'gemma-4-e4b' },
  }, (file) => {
    applyDesktopEngineSettings(cfg, file);
    assert.equal(cfg.ollama.baseUrl, 'http://127.0.0.1:8686/v1');
    assert.equal(cfg.ollama.chatModel, 'gemma-4-e4b');
  });
});

test('桌面端已同步到 8686 的新设置可以正常覆盖（含思考开关）', () => {
  const cfg = locModelCfg();
  withSettings({
    defaultEngine: 'local',
    local: { baseUrl: 'http://127.0.0.1:8686/v1', model: 'qwen3.5-4b', think: false },
  }, (file) => {
    applyDesktopEngineSettings(cfg, file);
    assert.equal(cfg.ollama.baseUrl, 'http://127.0.0.1:8686/v1');
    assert.equal(cfg.ollama.chatModel, 'qwen3.5-4b');
    assert.equal(cfg.ollama.enableThinking, false);
  });
});

test('非 LocModel 的旧配置仍按桌面端设置覆盖，不破坏原有行为', () => {
  const cfg = { llm: {}, ollama: { baseUrl: 'http://127.0.0.1:11434/v1', chatModel: 'qwen3:8b-chat' } };
  withSettings({
    defaultEngine: 'local',
    local: { baseUrl: 'http://127.0.0.1:11435/v1', model: 'my-local-model' },
  }, (file) => {
    applyDesktopEngineSettings(cfg, file);
    assert.equal(cfg.ollama.baseUrl, 'http://127.0.0.1:11435/v1');
    assert.equal(cfg.ollama.chatModel, 'my-local-model');
  });
});

test('isLocModelConfig 识别 apiMode 与 8686 地址', () => {
  assert.equal(isLocModelConfig({ ollama: { apiMode: 'openai' } }), true);
  assert.equal(isLocModelConfig({ ollama: { apiMode: 'locmodel' } }), true);
  assert.equal(isLocModelConfig({ ollama: { baseUrl: 'http://127.0.0.1:8686/v1' } }), true);
  assert.equal(isLocModelConfig({ ollama: { baseUrl: 'http://127.0.0.1:11434/v1' } }), false);
  assert.equal(isLocModelConfig({}), false);
});
