// SPDX-License-Identifier: GPL-3.0-only
// openhongguo 取流源：第三方匿名 SDK（beilunyang/openhongguo，Apache-2.0，WASM 版，
// 无原生模块，跨平台可用）。上游自 2026-10-29 起基本只给每台匿名设备一次播放模型，
// 之后同一设备取流只得到空响应；SDK 内置"播放空结果/设备被拒 → 注册新设备重试"
// （deviceResets），因此作为第一取流源，SDK helper 与 App 签名通道降为回落。
const path = require('node:path');
const logger = require('../services/logger');
const { normalizeDownloadQuality, meetsDownloadQuality } = require('./download-quality');
const { isValidVid } = require('./vid-format');

const H264_CODECS = ['h264', 'avc', 'avc1'];
const HEVC_CODECS = ['hevc', 'h265', 'hvc1', 'hev1', 'bytevc1'];
const BYTEVC2_CODECS = ['bytevc2', 'bvc2'];
// 与 app-source 的片源域名白名单保持一致（外加 openhongguo 可能返回的字节 CDN）。
const MEDIA_HOSTS = ['qznovelvod.com', 'fqnovelvod.com', 'douyinvod.com', 'bytecdn.cn', 'bytecdn.com', 'ibytedtos.com', 'bdcgslb.com'];
const PLAYBACK_UA = 'okhttp/4.12.0';
const CLIENT_TIMEOUT_MS = 15000;
// 一次调用最多换几台匿名设备：上游每台设备基本只给一次播放模型，必须允许换设备。
const DEVICE_RESETS = 2;

function str(value) { return String(value == null ? '' : value).trim(); }

function profilePath() {
    const dataDir = process.env.HONGGUO_DATA_DIR || path.join(__dirname, '..', '..', '..', 'data');
    return path.join(dataDir, 'openhongguo-anonymous.json');
}

function checkedMediaUrl(value) {
    const url = new URL(str(value));
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')
        || !MEDIA_HOSTS.some(host => url.hostname === host || url.hostname.endsWith(`.${host}`))) {
        throw Object.assign(new Error('openhongguo 片源地址不在允许的 CDN 列表内'), { code: 'SECURITY_BLOCKED' });
    }
    return url.href;
}

let clientPromise = null;
async function defaultGetClient() {
    if (!clientPromise) {
        clientPromise = (async () => {
            // openhongguo 是 ESM 包，本项目为 CommonJS，只能动态 import。
            const { createClient, fileProfileStore } = await import('openhongguo');
            return createClient({
                profile: fileProfileStore(profilePath()),
                retryAttempts: 1,
                deviceResets: DEVICE_RESETS,
                timeoutMs: CLIENT_TIMEOUT_MS,
                log: line => logger.info('Openhongguo', line),
            });
        })().catch(error => { clientPromise = null; throw error; });
    }
    return clientPromise;
}

// SDK 调用本身不接受 signal：这里只中断本次等待，底层请求由 SDK 自己的超时收尾。
function withAbort(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            value => { signal.removeEventListener('abort', onAbort); resolve(value); },
            error => { signal.removeEventListener('abort', onAbort); reject(error); },
        );
    });
}

function toPlayInfoError(error) {
    if (error?.name === 'AbortError' || /abort/i.test(String(error?.message || ''))) return error;
    const code = str(error?.code) || 'UNKNOWN';
    return Object.assign(new Error(`openhongguo 取源失败：${str(error?.message) || code}（${code}）`), {
        code: `OPENHONGGUO_${code}`,
        retryable: error?.retryable === true,
        retryAfterMs: Number(error?.retryAfterMs) || 0,
    });
}

// 清晰度与编码筛选规则与 app-source.parseEntryPlayInfo 保持一致，保证两条通道行为同构。
function selectStreams(playback, requestedQuality, allowLowerQuality, allowBytevc2, allowHevc, allowHevcTranscode) {
    const candidates = (Array.isArray(playback?.streams) ? playback.streams : [])
        // 本项目只有 MP4 Range 播放能力，HLS/DASH 流直接排除。
        .filter(stream => stream && !stream.hls && !stream.dash && (stream.url || stream.backup_url))
        .map(stream => {
            const codec = str(stream.codec).toLowerCase();
            let codecRank = 3;
            if (H264_CODECS.includes(codec)) {
                codecRank = 0;
            } else if (allowHevc) {
                if (HEVC_CODECS.includes(codec)) codecRank = 1;
                else if (allowBytevc2 && BYTEVC2_CODECS.includes(codec)) codecRank = 2;
            } else if (allowBytevc2 && BYTEVC2_CODECS.includes(codec)) {
                codecRank = 1;
            } else if (allowBytevc2 && allowHevcTranscode && HEVC_CODECS.includes(codec)) {
                codecRank = 2;
            }
            const width = Number(stream.width) || 0;
            const height = Number(stream.height) || 0;
            const quality = str(stream.definition || stream.quality);
            const pixels = width && height ? Math.min(width, height) : Number(quality.match(/\d+/)?.[0] || 0);
            return { stream, codec, codecRank, width, height, pixels, quality };
        });
    const maxAcceptedRank = allowHevc
        ? (candidates.some(row => row.codecRank < 2) ? 2 : 3)
        : (candidates.some(row => row.codecRank === 0) ? 1 : candidates.some(row => row.codecRank === 1) ? 2 : 3);
    const rows = candidates
        .filter(row => row.codecRank < maxAcceptedRank && (allowLowerQuality || meetsDownloadQuality(row, requestedQuality)))
        .sort((a, b) => {
            if (requestedQuality === 'auto') return b.pixels - a.pixels || a.codecRank - b.codecRank;
            const aMeets = meetsDownloadQuality(a, requestedQuality);
            const bMeets = meetsDownloadQuality(b, requestedQuality);
            if (aMeets !== bMeets) return Number(bMeets) - Number(aMeets);
            return (aMeets ? a.pixels - b.pixels : b.pixels - a.pixels) || a.codecRank - b.codecRank;
        });
    return { candidates, rows };
}

async function resolveWithClient(getClient, vid, options) {
    const requestedQuality = normalizeDownloadQuality(options.quality);
    const allowLowerQuality = options.allowLowerQuality === true && requestedQuality !== 'auto';
    const allowBytevc2 = options.allowBytevc2 === true;
    const allowHevc = options.allowHevc !== false;
    const allowHevcTranscode = options.allowHevcTranscode === true;

    const client = await withAbort(getClient(), options.signal);
    let result;
    try {
        result = await withAbort(client.resolvePlayback(vid), options.signal);
    } catch (error) {
        if (options.signal?.aborted) throw error;
        throw toPlayInfoError(error);
    }

    const playback = result?.playback;
    if (!playback || !Array.isArray(playback.streams) || !playback.streams.length) {
        throw Object.assign(new Error('openhongguo 未返回可播放片源'), { code: 'MISSING_MODEL' });
    }
    const contentKey = str(result.contentKey?.key);
    if (playback.protected && !/^[a-f0-9]{32}$/i.test(contentKey)) {
        throw Object.assign(new Error('openhongguo 未返回有效内容密钥'), { code: 'INVALID_RESPONSE' });
    }

    const { candidates, rows } = selectStreams(playback, requestedQuality, allowLowerQuality, allowBytevc2, allowHevc, allowHevcTranscode);
    if (!allowBytevc2 && !rows.length && candidates.some(row => BYTEVC2_CODECS.includes(row.codec))
        && !candidates.some(row => row.codecRank < 2)) {
        throw Object.assign(new Error('本集使用 ByteVC2 编码，当前播放器暂不支持'), { code: 'UNSUPPORTED_BYTEVC2' });
    }
    if (!allowHevc && !rows.length && candidates.some(row => HEVC_CODECS.includes(row.codec))
        && !candidates.some(row => H264_CODECS.includes(row.codec))) {
        throw Object.assign(new Error('当前设备不支持 HEVC (H.265) 硬件解码，且本集暂无兼容片源'), { code: 'UNSUPPORTED_HEVC' });
    }
    if (!rows.length) {
        throw new Error(requestedQuality === 'auto' || allowLowerQuality
            ? '本集暂未提供兼容的 H.264/HEVC 片源'
            : `本集暂无尺寸可确认且满足 ${requestedQuality} 的 H.264/HEVC 片源，未降级`);
    }

    // auto 档只保留最高分辨率层级（同层级不同编码都留），不静默降到更低清晰度。
    const bestPixels = rows[0].pixels;
    const selectedRows = requestedQuality === 'auto'
        ? (bestPixels > 0 ? rows.filter(row => row.pixels === bestPixels) : rows.slice(0, 1))
        : rows;

    let lastError;
    const variants = [];
    const seen = new Set();
    for (const selected of selectedRows) {
        for (const candidate of [selected.stream.url, selected.stream.backup_url]) {
            if (typeof candidate !== 'string' || !candidate) continue;
            try {
                const url = checkedMediaUrl(candidate);
                const identity = `${url}:${contentKey}`;
                if (seen.has(identity)) continue;
                seen.add(identity);
                variants.push({
                    url,
                    contentKey: contentKey || null,
                    codec: selected.codec === 'bytevc1' ? 'hevc' : selected.codec === 'bvc2' ? 'bytevc2' : selected.codec,
                    source: 'openhongguo',
                    vid,
                    userAgent: PLAYBACK_UA,
                    quality: allowLowerQuality
                        ? (selected.width && selected.height ? `${Math.min(selected.width, selected.height)}p` : '')
                        : requestedQuality === 'auto' ? selected.quality : requestedQuality,
                    ...(requestedQuality === 'auto' ? {} : { width: selected.width, height: selected.height }),
                });
            } catch (error) { lastError = error; }
        }
    }
    if (!variants.length) {
        throw lastError?.code === 'SECURITY_BLOCKED' ? lastError
            : Object.assign(new Error('openhongguo 片源地址或密钥无法解析'), { code: 'INVALID_RESPONSE' });
    }
    return { ...variants[0], variants, duration: Number(playback.duration_seconds) || 0 };
}

function createOpenhongguoSource({ getClient = defaultGetClient } = {}) {
    // 上游每台匿名设备基本只给一次播放模型，同一 vid 反复取源会白白消耗设备额度；
    // 这里按 vid 做短时结果缓存（与 streamService 播放计划 TTL 对齐），refresh 时绕过。
    const resultCache = new Map();
    const RESULT_TTL_MS = 90000;
    const MAX_CACHE = 16;
    return {
        async fetchPlayUrl(vid, options = {}) {
            vid = str(vid);
            if (!isValidVid(vid)) throw new Error('分集编号无效');
            const cached = resultCache.get(vid);
            if (cached && cached.expires > Date.now() && options.refresh !== true) return cached.info;
            if (cached) resultCache.delete(vid);
            const info = await resolveWithClient(getClient, vid, options);
            resultCache.set(vid, { info, expires: Date.now() + RESULT_TTL_MS });
            while (resultCache.size > MAX_CACHE) resultCache.delete(resultCache.keys().next().value);
            return info;
        },
    };
}

const defaultSource = createOpenhongguoSource();

module.exports = {
    fetchOpenhongguoPlayUrl: (vid, options) => defaultSource.fetchPlayUrl(vid, options),
    createOpenhongguoSource,
    profilePath,
    selectStreams,
    checkedMediaUrl,
};
