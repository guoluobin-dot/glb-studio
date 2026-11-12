#!/usr/bin/env node
/**
 * npm test 的唯一入口：清掉外界代理环境变量，再跑全部 node:test 用例。
 *
 * 为什么要清：多数用例会在 127.0.0.1 起一个桩服务然后用 fetch 打它。
 * 只要环境里有 NODE_USE_ENV_PROXY=1 + HTTPS_PROXY（挂代理的机器直接开
 * 终端跑 npm test 就是这种状态），Node 的 fetch 对回环地址也会绕道代理
 * —— undici 的 EnvHttpProxyAgent 不豁免 localhost —— 于是云转写那 12 个
 * 用例全假失败（2026-11-11 实测：代理开着 322/334，清掉 334/334）。
 *
 * 真需要代理的代码路径（src/llm/proxy.js、各用例里的手填 proxy）不受影响：
 * 它们在用例内部自己配，不依赖外界环境变量。
 */
import { spawnSync } from 'node:child_process';

const env = { ...process.env };
for (const k of [
  'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy',
  'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY',
]) delete env[k];

const extra = process.argv.slice(2); // 支持 npm run test:watch → --watch
const r = spawnSync(process.execPath, ['--test', ...extra, 'src/**/*.test.mjs'], {
  stdio: 'inherit',
  env,
});
process.exit(r.status ?? 1);