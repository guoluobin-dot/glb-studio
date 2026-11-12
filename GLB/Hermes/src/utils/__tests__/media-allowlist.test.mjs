import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyAllowDir, isDriveRoot } from '../media-allowlist.js';

const fresh = () => ({});

test('普通目录：写进白名单并返回目录', () => {
  const config = fresh();
  const r = applyAllowDir(config, 'C:\\Users\\someone\\Videos\\直播回放\\part1.mp4');
  assert.equal(r.changed, true);
  assert.ok(r.dir.includes('直播回放'));
  assert.deepEqual(config.security.extraAllowedDirs, [r.dir]);
});

test('重复添加幂等', () => {
  const config = fresh();
  const p = 'D:/replays/daily/live1.mp4';
  const first = applyAllowDir(config, p);
  const second = applyAllowDir(config, p);
  assert.equal(first.changed, true);
  assert.equal(second.changed, false);
  assert.equal(config.security.extraAllowedDirs.length, 1);
});

test('盘根拒绝自动放行', () => {
  for (const p of ['E:/vid1.mp4', 'E:\\vid1.mp4', 'e:\\vid1.mp4']) {
    const config = fresh();
    const r = applyAllowDir(config, p);
    assert.equal(r.changed, false, p);
    assert.equal(config.security?.extraAllowedDirs, undefined, p);
  }
  assert.equal(isDriveRoot('E:'), true);
  assert.equal(isDriveRoot('E:/'), true);
  assert.equal(isDriveRoot('C:\\Users\\a\\b'), false);
});

test('上限保护：满了拒绝且不动现有条目', () => {
  const config = { security: { extraAllowedDirs: [] } };
  for (let i = 0; i < 64; i++) applyAllowDir(config, `C:\\replay${i}\\v.mp4`);
  assert.equal(config.security.extraAllowedDirs.length, 64);
  const r = applyAllowDir(config, 'C:\\final\\v.mp4');
  assert.equal(r.changed, false);
  assert.ok(String(r.why).includes('上限'));
  assert.equal(config.security.extraAllowedDirs.length, 64);
});

test('已有同名目录（大小写/斜杠差异）不重复', () => {
  const config = { security: { extraAllowedDirs: ['C:\\Users\\a\\Vid'] } };
  const r = applyAllowDir(config, 'c:/users/a/vid/v2.mp4');
  assert.equal(r.changed, false);
});

test('security 结构缺失也能安全落位', () => {
  const config = {};
  const r = applyAllowDir(config, 'E:\\回放\\a.mp4');
  assert.equal(r.changed, true);
  assert.ok(Array.isArray(config.security.extraAllowedDirs));
});
