// openhongguo 取流源离线单测：注入假 client，不加载 SDK、不访问网络。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createOpenhongguoSource } = require('../../src/server/native/openhongguo-source');

const VID = '7678798351566916632';

function playbackWith(streams, overrides = {}) {
  return {
    playback: {
      episode_id: VID,
      video_id: VID,
      media_type: 'mp4',
      duration_seconds: 46,
      protected: true,
      streams,
      ...overrides,
    },
    contentKey: { key: '152ad28487b23973b12af13b0364bf53', version: '1' },
  };
}

const DEFAULT_STREAMS = [
  { definition: '360p', codec: 'bytevc1', width: 640, height: 360, url: 'https://v5.qznovelvod.com/a/360.mp4', backup_url: 'https://v26.qznovelvod.com/b/360.mp4' },
  { definition: '720p', codec: 'bytevc1', width: 1280, height: 720, url: 'https://v5.qznovelvod.com/a/720.mp4' },
  { definition: '1080p', codec: 'bytevc1', width: 1920, height: 1080, url: 'https://v5.qznovelvod.com/a/1080.mp4' },
];

function sourceWith(result, calls = []) {
  return createOpenhongguoSource({
    getClient: async () => ({
      resolvePlayback: async vid => {
        calls.push(vid);
        if (result instanceof Error) throw result;
        return result;
      },
    }),
  });
}

test('auto 档返回最高分辨率层级并映射编码、密钥与时长', async () => {
  const calls = [];
  const source = sourceWith(playbackWith(DEFAULT_STREAMS), calls);
  const info = await source.fetchPlayUrl(VID);
  assert.equal(info.codec, 'hevc');
  assert.equal(info.contentKey, '152ad28487b23973b12af13b0364bf53');
  assert.equal(info.duration, 46);
  assert.equal(info.source, 'openhongguo');
  assert.equal(info.userAgent, 'okhttp/4.12.0');
  assert.equal(info.quality, '1080p');
  assert.ok(info.url.includes('/1080.mp4'));
  assert.deepEqual(calls, [VID]);
});

test('指定清晰度时只返回满足档位且按像素升序', async () => {
  const source = sourceWith(playbackWith(DEFAULT_STREAMS));
  const info = await source.fetchPlayUrl(VID, { quality: '720p' });
  assert.equal(info.variants.length, 2, '720p 与 1080p 满足，360p 不满足');
  assert.equal(info.width, 1280);
  assert.equal(info.height, 720);
  assert.ok(info.variants.every(variant => Math.min(variant.width, variant.height) >= 720));
});

test('allowLowerQuality 时按实际尺寸标注清晰度', async () => {
  const source = sourceWith(playbackWith(DEFAULT_STREAMS));
  const info = await source.fetchPlayUrl(VID, { quality: '1080p', allowLowerQuality: true });
  assert.equal(info.quality, '1080p');
  const lower = await source.fetchPlayUrl(VID, { quality: '1080p', allowLowerQuality: true, refresh: true });
  assert.ok(lower.variants.length >= 1);
});

test('客户端不支持 HEVC 且本集只有 HEVC 时抛 UNSUPPORTED_HEVC', async () => {
  const source = sourceWith(playbackWith(DEFAULT_STREAMS));
  await assert.rejects(source.fetchPlayUrl(VID, { allowHevc: false }), { code: 'UNSUPPORTED_HEVC' });
});

test('加密分集缺少有效内容密钥时拒绝', async () => {
  const result = playbackWith(DEFAULT_STREAMS);
  result.contentKey = { key: 'not-a-key' };
  const source = sourceWith(result);
  await assert.rejects(source.fetchPlayUrl(VID), { code: 'INVALID_RESPONSE' });
});

test('片源域名不在白名单时抛 SECURITY_BLOCKED', async () => {
  const source = sourceWith(playbackWith([
    { definition: '1080p', codec: 'bytevc1', width: 1920, height: 1080, url: 'https://evil.example.com/a/1080.mp4' },
  ]));
  await assert.rejects(source.fetchPlayUrl(VID), { code: 'SECURITY_BLOCKED' });
});

test('HLS 与 DASH 流被排除', async () => {
  const source = sourceWith(playbackWith([
    { definition: '1080p', codec: 'bytevc1', width: 1920, height: 1080, url: 'https://v5.qznovelvod.com/a/1080.m3u8', hls: true },
    { definition: '720p', codec: 'bytevc1', width: 1280, height: 720, url: 'https://v5.qznovelvod.com/a/720.mpd', dash: true },
  ]));
  await assert.rejects(source.fetchPlayUrl(VID), /未降级|片源/);
});

test('同一 vid 命中结果缓存时不重复消耗匿名设备额度', async () => {
  const calls = [];
  const source = sourceWith(playbackWith(DEFAULT_STREAMS), calls);
  const first = await source.fetchPlayUrl(VID);
  const second = await source.fetchPlayUrl(VID);
  assert.equal(second, first);
  assert.deepEqual(calls, [VID], '缓存命中不得再次调用 resolvePlayback');
  await source.fetchPlayUrl(VID, { refresh: true });
  assert.deepEqual(calls, [VID, VID], 'refresh 必须绕过缓存');
});

test('SDK 错误码映射为 OPENHONGGUO_ 前缀并保留可重试信息', async () => {
  const error = Object.assign(new Error('anonymous response was empty'), {
    name: 'OpenhongguoError', code: 'ANONYMOUS_LIMITED', retryable: false, retryAfterMs: 0,
  });
  const source = sourceWith(error);
  await assert.rejects(source.fetchPlayUrl(VID), failure => {
    assert.equal(failure.code, 'OPENHONGGUO_ANONYMOUS_LIMITED');
    assert.equal(failure.retryable, false);
    assert.ok(failure.message.includes('ANONYMOUS_LIMITED'));
    return true;
  });
});

test('调用方取消时原样抛出，不包装成取源失败', async () => {
  const controller = new AbortController();
  const source = createOpenhongguoSource({
    getClient: async () => ({
      resolvePlayback: () => new Promise(() => {}),
    }),
  });
  const pending = source.fetchPlayUrl(VID, { signal: controller.signal });
  controller.abort(Object.assign(new Error('取源已取消'), { name: 'AbortError' }));
  await assert.rejects(pending, failure => {
    assert.equal(failure.name, 'AbortError');
    return true;
  });
});

test('分集编号非法时直接拒绝', async () => {
  const source = sourceWith(playbackWith(DEFAULT_STREAMS));
  await assert.rejects(source.fetchPlayUrl('not-a-vid'), /分集编号无效/);
});
