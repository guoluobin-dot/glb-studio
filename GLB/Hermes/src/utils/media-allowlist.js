/**
 * 首喂素材目录自动白名单（batch9d：全家桶搬运便携化）。
 *
 * 场景：安全加固后，Hermes 只读"配置里的工作目录 + extraAllowedDirs +
 * 数据库里登记过的素材父目录"。全家桶搬到别的电脑后，config 里的工作目录
 * 会被 resolveBundlePaths 自愈到新堆根 -- 但用户第一次放素材的目录
 * （比如 D:/直播回放/）默认不在任何名单里，/pipeline/analyze-* 直接 403,
 * 甚至本地信任链进不来。老机器上靠的是 config 里手写的 E:/ 全盘白名单。
 *
 * 解法：预存的信任面是"拿到 API key 的本机进程"（本机壳与用户同权限）。
 * 首喂 403 时，把素材的**直接父目录**自动加入 extraAllowedDirs 并落盘
 * （config.security.default 已是 true）-- 本地操作者本来就能改 config 文件，
 * 这是把既有事实白纸黑字化，同时拒绝把**盘根**一把放进名单（宁可手动）。
 *
 * 关键点：
 *   - 素材文件必须已存在（file-check 由调用方先做）
 *   - 只放直接父目录，不递归盘符根
 *   - extraAllowedDirs 有上限（64），满了就拒绝并打日志，别静默把最早的顶掉
 */
import { dirname, resolve } from "node:path";

/** dir 是盘符根（E:\、C:\、E:/）就不自动加 —— 一次性开全盘等于关掉白名单 */
export function isDriveRoot(abs) {
  const norm = String(abs || "").replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[a-zA-Z]:$/.test(norm);
}

/**
 * 把 mediaPath 的父目录写进 config.security.extraAllowedDirs（原地改）。
 * @returns {{changed: boolean, dir: string|null, why?: string}}
 */
export function applyAllowDir(config, mediaPath, { maxDirs = 64 } = {}) {
  let abs;
  try { abs = resolve(String(mediaPath || "")); } catch { return { changed: false, dir: null, why: "路径解析失败" }; }
  if (!abs) return { changed: false, dir: null, why: "空路径" };
  const dir = dirname(abs);
  if (isDriveRoot(dir)) return { changed: false, dir, why: "是盘根，不自动放全盘（需要在 config.security.extraAllowedDirs 手动加）" };

  config.security = config.security && typeof config.security === "object" ? config.security : {};
  const arr = Array.isArray(config.security.extraAllowedDirs) ? config.security.extraAllowedDirs : [];
  const norm = (x) => { try { return resolve(String(x)).toLowerCase(); } catch { return ""; } };
  if (arr.some((x) => norm(x) === norm(dir))) return { changed: false, dir, why: "已经在白名单里" };
  if (arr.length >= maxDirs) return { changed: false, dir, why: `extraAllowedDirs 已到上限 ${maxDirs} 条，请手动整理` };

  config.security.extraAllowedDirs = [...arr, dir];
  return { changed: true, dir };
}
