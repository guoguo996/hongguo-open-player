const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeVersion, compareVersions, pickWindowsInstaller, parseLatestRelease, fetchLatestRelease } = require('../../src/server/native/app-update');

test('normalizeVersion 提取三段数字并容忍 v 前缀与预发布段', () => {
  assert.deepEqual(normalizeVersion('v1.2.3'), [1, 2, 3]);
  assert.deepEqual(normalizeVersion('1.2.3-rc.1'), [1, 2, 3]);
  assert.deepEqual(normalizeVersion('  v10.0.2  '), [10, 0, 2]);
  assert.equal(normalizeVersion('abc'), null);
  assert.equal(normalizeVersion(''), null);
  assert.equal(normalizeVersion(null), null);
});

test('compareVersions 按三段语义比较', () => {
  assert.equal(compareVersions('1.0.2', '1.0.1'), 1);
  assert.equal(compareVersions('v1.1.0', '1.0.9'), 1);
  assert.equal(compareVersions('1.0.1', '1.0.1'), 0);
  assert.equal(compareVersions('0.9.9', '1.0.0'), -1);
  assert.equal(compareVersions('bad', '1.0.0'), 0);
});

test('pickWindowsInstaller 优先 setup/install 命名的 exe', () => {
  const assets = [
    { name: 'hongguo-player-plus-1.0.2.zip', browser_download_url: 'https://example.com/a.zip' },
    { name: 'hongguo-player-plus-1.0.2.exe', browser_download_url: 'https://example.com/b.exe' },
    { name: 'hongguo-player-plus-Setup-1.0.2.exe', browser_download_url: 'https://example.com/c.exe' },
  ];
  assert.equal(pickWindowsInstaller(assets).browser_download_url, 'https://example.com/c.exe');
  assert.equal(pickWindowsInstaller(assets.slice(0, 2)).browser_download_url, 'https://example.com/b.exe');
  assert.equal(pickWindowsInstaller([]), null);
  assert.equal(pickWindowsInstaller(undefined), null);
});

const releasePayload = {
  tag_name: 'v1.0.2',
  body: '## 更新内容\n- 修复切集卡顿',
  html_url: 'https://github.com/guoguo996/hongguo-open-player/releases/tag/v1.0.2',
  published_at: '2026-12-01T00:00:00Z',
  assets: [{ name: 'hongguo-player-plus-Setup-1.0.2.exe', browser_download_url: 'https://example.com/setup.exe' }],
};

test('parseLatestRelease 输出新版信息并判定 hasUpdate', () => {
  const info = parseLatestRelease(releasePayload, '1.0.1');
  assert.equal(info.latest, '1.0.2');
  assert.equal(info.hasUpdate, true);
  assert.equal(info.releaseUrl, releasePayload.html_url);
  assert.equal(info.downloadUrl, 'https://example.com/setup.exe');
  assert.ok(info.notes.includes('修复切集卡顿'));
});

test('parseLatestRelease 同版本与降级均判定无更新', () => {
  assert.equal(parseLatestRelease(releasePayload, '1.0.2').hasUpdate, false);
  assert.equal(parseLatestRelease(releasePayload, '1.1.0').hasUpdate, false);
});

test('parseLatestRelease 缺少有效 tag 时抛错', () => {
  assert.throws(() => parseLatestRelease({ tag_name: 'not-a-version' }, '1.0.1'), /有效版本号/);
});

test('fetchLatestRelease 非 200 响应抛出 UPDATE_CHECK_FAILED', async () => {
  await assert.rejects(
    fetchLatestRelease(async () => ({ ok: false, status: 403 })),
    /HTTP 403/,
  );
});

test('fetchLatestRelease 注入的 fetch 缺失时报错', async () => {
  // null 不触发默认参数（undefined 才会回退到全局 fetch），用于验证无 fetch 环境的报错
  await assert.rejects(fetchLatestRelease(null), /fetch/);
});
