// play-source 取源编排离线单测：mock openhongguo/app/sdk 三个通道，不访问网络、不启动 helper。
// 顺序：openhongguo → App → SDK helper（SDK helper 单次失败可白等 20s+，放最后）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// 通过 require 缓存注入 mock 的 openhongguo-source、sdk-playback 与 app-source。
// 缓存键必须是 require.resolve 规范化后的本地路径（不能用 file:// URL）。
const ROOT = path.join(__dirname, '..', '..');
const SDK_PATH = path.join(ROOT, 'src', 'server', 'native', 'sdk-playback.js');
const APP_PATH = path.join(ROOT, 'src', 'server', 'native', 'app-source.js');
const OHG_PATH = path.join(ROOT, 'src', 'server', 'native', 'openhongguo-source.js');
const PS_PATH = path.join(ROOT, 'src', 'server', 'native', 'play-source.js');

function loadPlaySource({ sdkImpl, appImpl, ohgImpl, lastReason = null }) {
  const sdkMock = {
    fetchSdkPlayUrl: sdkImpl,
    lastSdkFailureReason: () => lastReason,
    clearSdkModelCache: () => {},
    shutdownSdkPlayback: () => {},
  };
  const appMock = { fetchAppPlayUrl: appImpl };
  // 默认让 openhongguo 快速失败，验证回落链时不引入真实网络。
  const ohgMock = {
    fetchOpenhongguoPlayUrl: ohgImpl || (async () => {
      throw Object.assign(new Error('openhongguo 未启用（单测）'), { code: 'OPENHONGGUO_DISABLED' });
    }),
  };
  require.cache[SDK_PATH] = Object.assign(new (require('module').Module)(SDK_PATH), { loaded: true, exports: sdkMock });
  require.cache[APP_PATH] = Object.assign(new (require('module').Module)(APP_PATH), { loaded: true, exports: appMock });
  require.cache[OHG_PATH] = Object.assign(new (require('module').Module)(OHG_PATH), { loaded: true, exports: ohgMock });
  delete require.cache[PS_PATH];
  return require(PS_PATH);
}

const info = { quality: 'auto', variants: [{ url: 'https://x/1.mp4' }] };

test('openhongguo 成功时直接返回，不触达 App/SDK 通道', async () => {
  let appCalled = false;
  let sdkCalled = false;
  const ps = loadPlaySource({
    ohgImpl: async () => info,
    appImpl: async () => { appCalled = true; return info; },
    sdkImpl: async () => { sdkCalled = true; return info; },
  });
  const result = await ps.fetchPlayUrl('123');
  assert.equal(result, info);
  assert.equal(appCalled, false);
  assert.equal(sdkCalled, false);
});

test('openhongguo 失败回落 App 成功时正常返回，不触达 SDK helper', async () => {
  let sdkCalled = false;
  const ps = loadPlaySource({
    ohgImpl: async () => { throw Object.assign(new Error('匿名设备额度用尽'), { code: 'OPENHONGGUO_ANONYMOUS_LIMITED' }); },
    appImpl: async () => info,
    sdkImpl: async () => { sdkCalled = true; return info; },
  });
  const result = await ps.fetchPlayUrl('123');
  assert.equal(result, info);
  assert.equal(sdkCalled, false);
});

test('openhongguo 取消时原样抛出，不回落后续通道', async () => {
  let appCalled = false;
  const ps = loadPlaySource({
    ohgImpl: async () => { throw Object.assign(new Error('取源已取消'), { name: 'AbortError' }); },
    appImpl: async () => { appCalled = true; return info; },
    sdkImpl: async () => info,
  });
  await assert.rejects(() => ps.fetchPlayUrl('123'), error => {
    assert.equal(error.name, 'AbortError');
    assert.equal(appCalled, false);
    return true;
  });
});

test('App 成功时直接返回，不触达 SDK helper', async () => {
  let sdkCalled = false;
  const ps = loadPlaySource({
    appImpl: async () => info,
    sdkImpl: async () => { sdkCalled = true; return info; },
  });
  const result = await ps.fetchPlayUrl('123');
  assert.equal(result, info);
  assert.equal(sdkCalled, false);
});

test('App 失败回落 SDK helper 成功时正常返回', async () => {
  const ps = loadPlaySource({
    appImpl: async () => { throw Object.assign(new Error('boom'), { code: 'EMPTY_RESPONSE' }); },
    sdkImpl: async () => info,
  });
  const result = await ps.fetchPlayUrl('123');
  assert.equal(result, info);
});

test('三通道全败时保留 App 错误码并拼接 openhongguo 与 SDK 根因', async () => {
  const ps = loadPlaySource({
    ohgImpl: async () => { throw Object.assign(new Error('anonymous response was empty'), { code: 'OPENHONGGUO_ANONYMOUS_LIMITED' }); },
    appImpl: async () => { throw Object.assign(new Error('上游风控冷却中，稍后自动恢复'), { code: 'RATE_LIMIT_COOLDOWN', status: 503 }); },
    sdkImpl: async () => { throw Object.assign(new Error('SDK helper 需要可用的 Python 3'), { code: 'SDK_UNAVAILABLE' }); },
  });
  await assert.rejects(
    () => ps.fetchPlayUrl('123'),
    error => {
      assert.equal(error.code, 'RATE_LIMIT_COOLDOWN'); // 客户端长退避逻辑依赖该码
      assert.equal(error.status, 503);
      assert.ok(error.message.includes('上游风控冷却中'));
      assert.ok(error.message.includes('openhongguo 通道亦不可用'));
      assert.ok(error.message.includes('SDK 通道亦不可用'));
      assert.ok(error.message.includes('需要可用的 Python 3'));
      return true;
    }
  );
});

test('SDK 处于冷却态时取模块记录的真实根因', async () => {
  const ps = loadPlaySource({
    appImpl: async () => { throw Object.assign(new Error('上游风控冷却中，稍后自动恢复'), { code: 'RATE_LIMIT_COOLDOWN', status: 503 }); },
    sdkImpl: async () => { throw Object.assign(new Error('SDK helper 暂不可用，稍后自动重试'), { code: 'SDK_COOLDOWN' }); },
    lastReason: { code: 'SDK_HELPER_FAILED', message: 'helper 崩溃：阶段 2（unicorn digest）' },
  });
  await assert.rejects(
    () => ps.fetchPlayUrl('123'),
    error => {
      assert.ok(error.message.includes('helper 崩溃：阶段 2'));
      return true;
    }
  );
});

test('App 通道错误是客户端取消时原样抛出，不回落也不拼接', async () => {
  let sdkCalled = false;
  const ps = loadPlaySource({
    appImpl: async () => { throw Object.assign(new Error('取源已取消'), { name: 'AbortError' }); },
    sdkImpl: async () => { sdkCalled = true; return info; },
  });
  await assert.rejects(
    () => ps.fetchPlayUrl('123'),
    error => {
      assert.equal(error.name, 'AbortError');
      assert.ok(!error.message.includes('SDK'));
      assert.equal(sdkCalled, false);
      return true;
    }
  );
});
