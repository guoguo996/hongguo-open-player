const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const StreamService = require('../../src/server/services/streamService').constructor;

test('all CDN candidates fail promptly or reach a third working candidate', async () => {
  const service = new StreamService();
  const variants = [1, 2, 3].map(n => ({ url: `https://cdn.example/${n}` }));
  const seen = [];
  service.downloadWithParallelRanges = async url => {
    seen.push(url);
    if (!url.endsWith('/3')) throw new Error('offline');
    return Buffer.from('media');
  };
  const result = await service.downloadFastestMedia(variants);
  assert.equal(result.buffer.toString(), 'media');
  assert.equal(seen.length, 3);
  service.downloadWithParallelRanges = async () => { throw new Error('offline'); };
  await assert.rejects(service.downloadFastestMedia(variants), /offline/);
});

test('range downloads handle tiny files and CDNs ignoring or truncating ranges', async t => {
  const body = Buffer.from('abcdefghi');
  let mode = 'ranges';
  const server = http.createServer((req, res) => {
    const range = req.headers.range;
    if (!range || (mode === 'ignore' && range !== 'bytes=0-0')) return res.end(body);
    const [, a, b] = range.match(/bytes=(\d+)-(\d+)/);
    const start = Number(a), end = Number(b);
    assert.ok(start <= end && end < body.length);
    const chunk = body.subarray(start, end + 1);
    res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${body.length}` });
    res.end(mode === 'truncate' && end > start ? chunk.subarray(1) : chunk);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  for (mode of ['ranges', 'ignore', 'truncate']) {
    assert.deepEqual(await new StreamService({ requestOptions: () => ({ maxRedirects: 0 }) }).downloadWithParallelRanges(url), body);
  }
});


test('media downloads reject loopback destinations by default', async () => {
  await assert.rejects(new StreamService().downloadWithParallelRanges('http://127.0.0.1/'), /公网/);
});

test('pruneCache keeps the newest oversized entry instead of evicting it', () => {
  const service = new StreamService();
  service.maxCacheBytes = 10;
  service.cache.set('old', { buffer: Buffer.alloc(8), size: 8 });
  service.cache.set('new', { buffer: Buffer.alloc(20), size: 20 });
  service.pruneCache();
  assert.deepEqual([...service.cache.keys()], ['new']);
});

test('oversized results spill to disk and later requests read them back', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { normalizeDownloadQuality } = require('../../src/server/native/download-quality');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-stream-disk-'));
  const service = new StreamService({ diskCacheDir: dir });
  const key = service.cacheKey('123', normalizeDownloadQuality('auto'), true);
  const payload = Buffer.from('full-transcode-result');
  const file = await service.writeDiskCache(key, payload);
  service.cache.set(key, { path: file, size: payload.length });

  const buffer = await service.getDecryptedBuffer('123');
  assert.equal(buffer.toString(), 'full-transcode-result');

  service.shutdown();
  for (let i = 0; i < 50 && fs.existsSync(file); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(fs.existsSync(file), false, 'shutdown 应清理磁盘缓存文件');
  fs.rmSync(dir, { recursive: true, force: true });
});
