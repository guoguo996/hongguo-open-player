// SPDX-License-Identifier: GPL-3.0-only
const axios = require('axios');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const rangeMedia = require('./rangeMedia');
const appSource = require('../native/app-source');
const playSource = require('../native/play-source');
const { decryptMp4Buffer } = require('../native/hongguo');
const { transcodeBytevc2, streamBytevc2, supportsHevcDecoder } = require('../native/bytevc2-transcode');
const { normalizeDownloadQuality } = require('../native/download-quality');
const { webMediaRequestOptions } = require('../native/web-media-guard');
const { isValidVid } = require('../native/vid-format');
const logger = require('./logger');

class StreamService {
  constructor(options = {}) {
    const { requestOptions = webMediaRequestOptions, transcode = transcodeBytevc2, progressiveTranscode = streamBytevc2 } = options;
    this.requestOptions = requestOptions;
    this.transcode = transcode;
    this.progressiveTranscode = progressiveTranscode;
    this.hasCustomTranscoder = Boolean(options.transcode || options.progressiveTranscode);
    // 内存 LRU 缓存：vid -> { buffer, size, timestamp }
    this.cache = new Map();
    this.fragmentCache = new Map();
    this.maxCacheBytes = 128 * 1024 * 1024;
    this.maxCacheCount = 15; // 保持最近播放的 15 集，约 100MB 内存占用
    // 单集转码结果超过内存上限时落盘，避免被 LRU 立刻淘汰导致每次 Range 请求重新转码
    this.diskCacheDir = options.diskCacheDir || path.join(os.tmpdir(), 'hongguo-player-plus', 'full-transcode');
    // 正在下载解密中的 Promise 映射，避免并发 Range 请求重复下载
    this.inFlight = new Map();
    this.prefetchTimers = new Map();
    this.queue = [];
    this.activeJob = null;
    this.maxPending = 8;
    this.plans = new Map();
    this.maxPlanBytes = 32 * 1024 * 1024;
    this.activeStreams = 0;
    this.waitingStreams = [];
    this.streamControllers = new Set();
    this.consumedRefreshes = new Map();
  }

  /**
   * 并发分片加速拉取：突破字节 CDN 单连接 256KB/s 限速，多连接跑满本地带宽 (1~1.5秒拉取整集)
   */
  async downloadWithParallelRanges(url, userAgent, timeoutMs = 20000, signal = null) {
    const headers = {
      'User-Agent': userAgent || 'com.phoenix.read/71532 (Linux; U; Android 9; SM-N9860; Build/PQ3A.190705.10241111;tt-ok/3.12.13.20)',
      'Accept-Encoding': 'identity'
    };

    // 媒体 CDN 节点（如 *videocdn302*）会按需 302 跳转到实际存储节点：沿用 guard 的
    // maxRedirects + beforeRedirect（跳转目标仍强制公网校验），不要在这里关掉重定向，
    // 否则 axios 会把 302 当成错误抛出，整集直接播放失败。
    const guarded = { ...this.requestOptions(url) };
    const fragments = new AbortController();
    const transferSignal = signal ? AbortSignal.any([signal, fragments.signal]) : fragments.signal;
    const tasks = [];
    try {
      // 探测文件大小
      const probe = await axios.get(url, {
        ...guarded,
        headers: { ...headers, Range: 'bytes=0-0' },
        timeout: 4000,
        responseType: 'arraybuffer',
        maxContentLength: 64 * 1024 * 1024,
        signal
      });

      const rangeHeader = probe.headers['content-range'];
      if (!rangeHeader) {
        if (probe.status === 200) return Buffer.from(probe.data);
        throw new Error('Invalid range probe');
      }

      const total = parseInt(rangeHeader.split('/')[1], 10);
      if (!Number.isSafeInteger(total) || total <= 0 || total > 64 * 1024 * 1024) {
        if (probe.status === 200) return Buffer.from(probe.data);
        throw new Error('Invalid range probe');
      }

      // 并发 6~8 个连接分段下载
      const concurrency = Math.min(total, 8, Math.max(4, Math.ceil(total / (1024 * 1024))));
      const chunkSize = Math.ceil(total / concurrency);

      for (let i = 0; i < concurrency; i++) {
        const start = i * chunkSize;
        const end = Math.min(start + chunkSize - 1, total - 1);
        if (start > end) break;
        tasks.push(
          axios.get(url, {
            ...guarded,
            responseType: 'arraybuffer',
            headers: { ...headers, Range: `bytes=${start}-${end}` },
            maxContentLength: 64 * 1024 * 1024,
            timeout: timeoutMs,
            signal: transferSignal
          }).then(r => {
            const chunk = Buffer.from(r.data);
            if (r.status !== 206 || r.headers['content-range'] !== `bytes ${start}-${end}/${total}` || chunk.length !== end - start + 1) {
              throw new Error('Invalid media range response');
            }
            return chunk;
          })
        );
      }

      const chunks = await Promise.all(tasks);
      return Buffer.concat(chunks);
    } catch (e) {
      fragments.abort();
      await Promise.allSettled(tasks);
      if (signal && signal.aborted) throw e;
      // 兜底降级为普通全量下载
      const fallback = await axios.get(url, { ...guarded, responseType: 'arraybuffer', headers, timeout: timeoutMs, maxContentLength: 64 * 1024 * 1024, signal });
      return Buffer.from(fallback.data);
    }
  }

  /**
   * CDN 智能排序：在保持编码（H.264/HEVC）与画质层级的前提下，在同一层级内将受限速的 v9-reading-video 节点降权
   */
  sortVariantsByCdnPriority(variants) {
    if (!Array.isArray(variants) || variants.length <= 1) return variants ? variants.slice() : [];

    const tierKey = (v) => {
      const codec = String(v?.codec || '').toLowerCase();
      const quality = String(v?.quality || '').toLowerCase();
      const width = Number(v?.width || 0);
      const height = Number(v?.height || 0);
      return `${codec}:${quality}:${width}x${height}`;
    };

    const tierOrder = [];
    const tierMap = new Map();
    for (const v of variants) {
      const key = tierKey(v);
      if (!tierMap.has(key)) {
        tierMap.set(key, []);
        tierOrder.push(key);
      }
      tierMap.get(key).push(v);
    }

    const result = [];
    for (const key of tierOrder) {
      const group = tierMap.get(key);
      const normal = [];
      const throttled = [];
      for (const v of group) {
        if (/v9-reading-video/i.test(v?.url || '')) {
          throttled.push(v);
        } else {
          normal.push(v);
        }
      }
      result.push(...normal, ...throttled);
    }
    return result;
  }

  /**
   * 智能下载：排序边缘 CDN 节点并支持 1.5s 备用节点竞速，解决个别主域名 (如 v9-reading-video) 限速 30 秒卡顿问题
   */
  async downloadFastestMedia(variants, defaultVariant, timeoutMs = 25000, signal) {
    const list = Array.isArray(variants) && variants.length > 0 ? variants : [defaultVariant];
    // 智能排序：在保持编码与画质层级的前提下，优先排除同层级受限速的节点
    const sorted = this.sortVariantsByCdnPriority(list);

    const abortControllers = sorted.map(() => new AbortController());

    const fetchOne = async (variant, index) => {
      const controller = abortControllers[index];
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const host = new URL(variant.url).hostname;
      const t0 = Date.now();
      const buffer = await this.downloadWithParallelRanges(variant.url, variant.userAgent, timeoutMs, combined);
      const duration = Date.now() - t0;
      const speed = (buffer.length / 1024 / 1024 / Math.max(0.001, duration / 1000)).toFixed(2);
      logger.info('StreamService', `⚡ 并发分片加速从 [${host}] 下载完毕: ${buffer.length} 字节, 耗时 ${duration}ms, 平均速率: ${speed} MB/s`);
      return { buffer, variant };
    };

    if (sorted.length === 1) {
      return await fetchOne(sorted[0], 0);
    }

    return await new Promise((resolve, reject) => {
      let settled = false;
      let next = 0;
      let failures = 0;
      let running = 0;
      let timer;
      const launch = () => {
        if (settled || next >= sorted.length || running >= 2) return;
        if (signal?.aborted) { settled = true; clearTimeout(timer); reject(signal.reason); return; }
        running++;
        const index = next++;
        clearTimeout(timer);
        if (next < sorted.length) timer = setTimeout(launch, 1200);
        fetchOne(sorted[index], index).then(result => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          abortControllers.forEach((controller, i) => { if (i !== index) controller.abort(); });
          resolve(result);
        }).catch(error => {
          if (settled) return;
          failures++;
          running--;
          if (failures === sorted.length) {
            settled = true;
            clearTimeout(timer);
            reject(error);
          } else {
            // A failed source should not delay the next available candidate.
            launch();
          }
        });
      };
      launch();
    });
  }

  cacheKey(vid, quality = 'auto', allowHevc = true) {
    return `${vid}:${quality}${allowHevc ? '' : ':nohevc'}`;
  }

  canTranscodeHevc() {
    return this.hasCustomTranscoder || supportsHevcDecoder();
  }

  needsTranscode(codec, allowHevc = true) {
    if (codec === 'bytevc2') return true;
    if (allowHevc) return false;
    return typeof appSource.isHevcCodec === 'function'
      ? appSource.isHevcCodec(codec)
      : ['hevc', 'h265', 'hvc1', 'hev1', 'bytevc1'].includes(String(codec || '').toLowerCase());
  }

  /**
   * 获取或解密得到指定 vid 的明文 MP4 Buffer
   */
  getDecryptedBuffer(vid, quality = 'auto', { signal, background = false, allowHevc = true } = {}) {
    quality = normalizeDownloadQuality(quality);
    const key = this.cacheKey(vid, quality, allowHevc);
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.cache.has(key)) {
      const entry = this.cache.get(key);
      this.cache.delete(key);
      this.cache.set(key, entry);
      if (entry.buffer) return Promise.resolve(entry.buffer);
      // 落盘条目：读回内存即可直接分片响应，不必重新下载+转码（4 分钟 1080p 约 39 秒）
      return fs.promises.readFile(entry.path).catch(error => {
        logger.warn('StreamService', `磁盘缓存读取失败，重新转码: vid=${vid}, ${error.message}`);
        this.dropCacheEntry(key);
        return this.getDecryptedBuffer(vid, quality, { signal, background, allowHevc });
      });
    }
    let job = this.inFlight.get(key);
    if (job?.controller.signal.aborted) { this.inFlight.delete(key); job = null; }
    if (!job) {
      if (this.inFlight.size >= this.maxPending) return Promise.reject(Object.assign(new Error('播放请求过多，请稍后重试'), { status: 503 }));
      job = { key, vid: String(vid), quality, allowHevc, background, controller: new AbortController(), clients: new Set() };
      job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
      this.inFlight.set(key, job);
      this.queue.push(job);
    } else if (!background) job.background = false;
    const client = Symbol();
    job.clients.add(client);
    if (!background && this.activeJob?.background && this.activeJob !== job) this.activeJob.controller.abort(new Error('Prefetch superseded'));
    queueMicrotask(() => this.runNext());
    return new Promise((resolve, reject) => {
      const release = () => {
        signal?.removeEventListener('abort', cancel);
        job.clients.delete(client);
      };
      const cancel = () => {
        release();
        if (!job.clients.size) job.controller.abort(signal.reason);
        reject(signal.reason);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      job.promise.then(value => { release(); resolve(value); }, error => { release(); reject(error); });
    });
  }

  runNext() {
    if (this.activeJob) return;
    this.queue.sort((a, b) => Number(a.background) - Number(b.background));
    const job = this.queue.shift();
    if (!job) return;
    if (job.controller.signal.aborted) {
      if (this.inFlight.get(job.key) === job) this.inFlight.delete(job.key);
      job.reject(job.controller.signal.reason);
      this.runNext();
      return;
    }
    this.activeJob = job;
    this.loadBuffer(job.vid, job.quality, job.controller.signal, job.allowHevc).then(job.resolve, job.reject).finally(() => {
      if (this.inFlight.get(job.key) === job) this.inFlight.delete(job.key);
      this.activeJob = null;
      this.runNext();
    });
  }

  async loadBuffer(vid, quality, signal, allowHevc = true) {
    const t0 = Date.now();
    logger.info('StreamService', `[Decrypt] 开始全量拉取并解密视频: vid=${vid}, quality=${quality}`);
    const playInfo = await playSource.fetchPlayUrl(vid, {
      quality,
      allowLowerQuality: true,
      allowBytevc2: true,
      allowHevc,
      allowHevcTranscode: this.canTranscodeHevc(),
      signal,
    });
    signal.throwIfAborted();
    if (!playInfo?.url) throw new Error('未获取到有效的视频流链接');
    const { buffer, variant } = await this.downloadFastestMedia(playInfo.variants, playInfo, 25000, signal);
    signal.throwIfAborted();
    const contentKey = variant.contentKey || playInfo.contentKey;
    const key = Buffer.isBuffer(contentKey) ? contentKey : Buffer.from(contentKey || '', 'hex');
    const tDecrypt = Date.now();
    const shouldTranscode = this.needsTranscode(variant.codec, allowHevc);
    const decrypted = shouldTranscode
      ? await this.transcode(buffer, key, signal, playInfo.duration)
      : decryptMp4Buffer(buffer, key);
    logger.info('StreamService', `[Decrypt] 全集视频${shouldTranscode ? '转码' : '解密'}完成: vid=${vid}, 输入=${buffer.length} 字节, 输出=${decrypted.length} 字节, 耗时=${Date.now() - tDecrypt}ms, 总耗时=${Date.now() - t0}ms`);
    const cacheKey = this.cacheKey(vid, quality, allowHevc);
    if (decrypted.length > this.maxCacheBytes) {
      // 单集结果超过内存缓存上限：落盘保存，避免 pruneCache 立刻淘汰后每次请求都重新转码
      try {
        const file = await this.writeDiskCache(cacheKey, decrypted);
        this.cache.set(cacheKey, { path: file, size: decrypted.length });
        logger.info('StreamService', `[Decrypt] 结果超过内存上限，已写入磁盘缓存: vid=${vid}, 文件=${file}`);
      } catch (error) {
        logger.warn('StreamService', `磁盘缓存写入失败，回退内存缓存: vid=${vid}, ${error.message}`);
        this.cache.set(cacheKey, { buffer: decrypted, size: decrypted.length });
      }
    } else {
      this.cache.set(cacheKey, { buffer: decrypted, size: decrypted.length });
    }
    this.pruneCache();
    return decrypted;
  }

  shutdown() {
    for (const waiter of [...this.waitingStreams]) waiter.finish(false);
    for (const timer of this.prefetchTimers.values()) clearTimeout(timer);
    this.prefetchTimers.clear();
    for (const job of this.inFlight.values()) job.controller.abort(new Error('Player stopped'));
    this.planPrefetch?.abort();
    for (const controller of this.streamControllers) controller.abort(new Error('Player stopped'));
    for (const key of [...this.cache.keys()]) this.dropCacheEntry(key);
    this.fragmentCache.clear();
    this.plans.clear();
    this.consumedRefreshes.clear();
  }

  /**
   * 预加载下一集 (Prefetch)
   */
  prefetch(vid, quality = 'auto', metadataOnly = false, minValidityMs = 0, nextVids = [], allowHevc = true) {
    if (!vid || !isValidVid(String(vid))) return;
    const key = this.cacheKey(vid, quality, allowHevc);
    if (metadataOnly && this.plans.get(key)?.expires > Date.now() + minValidityMs) return;
    if (this.cache.has(key) || this.inFlight.has(key) || this.prefetchTimers.has(key)) return;
    // Range and HEAD probes must not create a timer for every browser request.
    if (this.prefetchTimers.size >= 2) {
      const oldest = this.prefetchTimers.keys().next().value;
      clearTimeout(this.prefetchTimers.get(oldest));
      this.prefetchTimers.delete(oldest);
    }
    const timer = setTimeout(() => {
      this.prefetchTimers.delete(key);
      // 完整预解密（下载/转码整集）开销大，播放中避让；
      // 但元数据/播放计划预热只做上游签名与 CDN 元数据探测，不占流槽位、
      // 不下载数据，允许与播放并行——否则自动连播时预热永远被活动播放
      // 挡掉，切集时播放计划每次都要现场构建（上游取流+CDN 探测），集间卡顿。
      if (!metadataOnly && (this.activeStreams || (this.activeJob && !this.activeJob.background))) return;
      if (metadataOnly) {
        const controller = new AbortController();
        this.planPrefetch = controller;
        this.planPrefetchVid = String(vid);
        // progressive=true：ByteVC2 转码流的播放计划只在渐进式模式下构建并缓存；
        // 预热若传 false，构建结果会被直接丢弃（不写缓存），切集时仍要现场重建
        //（SDK 失败回落 App 时可达 10 秒），预热形同虚设。对普通 Range 流无影响。
        this.getStreamingPlan(String(vid), quality, controller.signal, minValidityMs, nextVids, true, allowHevc).then(() => {
          logger.info('StreamService', `[Prefetch] 成功预热下一集流分片元数据: vid=${vid}`);
        }).catch(error => {
          if (!controller.signal.aborted) logger.warn('StreamService', `[Prefetch] 下一集元数据预热失败: ${error.message}`);
        }).finally(() => {
          if (this.planPrefetch === controller) { this.planPrefetch = null; this.planPrefetchVid = null; }
        });
        return;
      }
      this.getDecryptedBuffer(vid, quality, { background: true, allowHevc }).then(() => {
        logger.info('StreamService', `[Prefetch] 成功后台预解密下一集视频: vid=${vid}`);
      }).catch(err => {
        logger.warn('StreamService', `[Prefetch] 预加载分集 ${vid} 失败: ${err.message}`);
      });
    }, 4000);
    timer.unref?.();
    this.prefetchTimers.set(key, timer);
  }

  /**
   * LRU 缓存修剪
   */
  pruneCache() {
    let bytes = [...this.cache.values()].reduce((sum, entry) => sum + entry.size, 0);
    // 永远保留最近一条：单集结果超过上限时若连它也淘汰，
    // 后续每次 Range 请求（续播/拖动）都会重新下载并转码（实测 4 分钟 1080p 约 39 秒）。
    while (this.cache.size > 1 && (this.cache.size > this.maxCacheCount || bytes > this.maxCacheBytes)) {
      const oldestKey = this.cache.keys().next().value;
      bytes -= this.cache.get(oldestKey).size;
      this.dropCacheEntry(oldestKey);
    }
  }

  diskCachePath(key) {
    const safe = String(key).replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.join(this.diskCacheDir, `${safe}.mp4`);
  }

  async writeDiskCache(key, buffer) {
    await fs.promises.mkdir(this.diskCacheDir, { recursive: true });
    const file = this.diskCachePath(key);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.promises.writeFile(tmp, buffer);
    await fs.promises.rename(tmp, file);
    return file;
  }

  dropCacheEntry(key) {
    const entry = this.cache.get(key);
    this.cache.delete(key);
    if (entry?.path) fs.promises.unlink(entry.path).catch(() => {});
  }

  /**
   * 处理 HTTP Range 播放请求 (边下边解边播的核心接口)
   */
  async getStreamingPlan(vid, quality, signal, minValidityMs = 0, nextVids = [], progressive = false, allowHevc = true) {
    const key = this.cacheKey(vid, quality, allowHevc);
    const cached = this.plans.get(key);
    if (cached && (cached.active || cached.expires > Date.now() + minValidityMs)) {
      // ByteVC2 渐进式计划只对 mse=1/mse=stream（progressive）请求有效：
      // mse=buffered 是客户端分片播放失败后的"完整转换"兜底请求，若也返回
      // 渐进式 409 指令，video 元素会把 JSON 当视频源报 Format error，兜底失效。
      if (cached.plan.bytevc2 && !progressive) return null;
      this.plans.delete(key); this.plans.set(key, cached); return cached.plan;
    }
    const t0 = Date.now();
    logger.info('StreamService', `开始构建流式分片播放计划: vid=${vid}, quality=${quality}`);
    const info = await playSource.fetchPlayUrl(vid, {
      quality,
      allowLowerQuality: true,
      allowBytevc2: true,
      allowHevc,
      allowHevcTranscode: this.canTranscodeHevc(),
      signal,
      nextVids,
    });
    if (this.needsTranscode(info.codec, allowHevc)) {
      if (!(progressive && Number.isFinite(info.duration) && info.duration > 0 && info.duration <= 86400)) return null;
      // ByteVC2 渐进式计划同样写入缓存：409 协议往返（mse=1 探测 → mse=stream 起播）
      // 与客户端重试会连续到达，同一 vid 短时间内要取源多次；不缓存则每次都重新走
      // 一遍上游取源（SDK 失败回落 App 时单次可达 10 秒以上），切集时表现为长时间加载。
      const bytevc2Plan = { bytevc2: true, info, bytes: 0 };
      const active = this.plans.get(key);
      if (active?.active) return active.plan;
      this.plans.set(key, { plan: bytevc2Plan, expires: Date.now() + 60000 });
      while (this.plans.size > 8 || [...this.plans.values()].reduce((sum, item) => sum + (item.plan.bytes || 0), 0) > this.maxPlanBytes) {
        this.plans.delete(this.plans.keys().next().value);
      }
      return bytevc2Plan;
    }
    let lastError;
    let hasRangeUnsupported = false;
    const rawVariants = info.variants?.length ? info.variants : [info];
    // 智能排序：在保持编码与画质层级的前提下，优先排除同层级受限速的节点 (如 v9-reading-video)
    const variants = this.sortVariantsByCdnPriority(rawVariants);
    for (const variant of variants) {
      signal.throwIfAborted();
      try {
        // 预热路径（minValidityMs>0）把首屏窗口扩大到 2MB：除 MP4 元数据外，
        // 开头的媒体数据也一并缓进计划内存，自动连播切集时首帧直接命中缓冲，
        // 无需再等 CDN 往返，实现秒切。
        const plan = await rangeMedia.prepareRangeMedia(
          { ...variant, contentKey: variant.contentKey || info.contentKey },
          this.requestOptions, signal,
          minValidityMs > 0 ? 2 * 1024 * 1024 : undefined,
        );
        // Another request may have started serving a plan while this one was preparing.
        const active = this.plans.get(key);
        if (active?.active) return active.plan;
        logger.info('StreamService', `流式分片计划构建完成: vid=${vid}, 大小=${plan.size} 字节, 耗时=${Date.now() - t0}ms`);
        this.plans.set(key, { plan, expires: Date.now() + 90000 });
        while (this.plans.size > 8 || [...this.plans.values()].reduce((sum, item) => sum + item.plan.bytes, 0) > this.maxPlanBytes) {
          this.plans.delete(this.plans.keys().next().value);
        }
        return plan;
      } catch (error) {
        if (error.code === 'RANGE_UNSUPPORTED') {
          hasRangeUnsupported = true;
          logger.warn('StreamService', `CDN节点不支持Range，尝试下一个候选: vid=${vid}`);
          continue;
        }
        lastError = error;
        logger.warn('StreamService', `候选CDN节点异常，尝试下一个候选: ${error.message}`);
      }
    }
    if (hasRangeUnsupported) {
      logger.warn('StreamService', `所有候选CDN节点均不支持Range，回退至内存缓冲模式: vid=${vid}`);
      return null;
    }
    throw lastError || new Error('视频源不可用');
  }

  acquireStreamSlot(res) {
    if (res.destroyed) return false;
    if (this.activeStreams < 3 && !this.waitingStreams.length) {
      this.activeStreams++;
      return true;
    }
    if (this.waitingStreams.length >= 6) return false;
    return new Promise(resolve => {
      let settled = false;
      const waiter = { finish: admitted => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        res.removeListener?.('close', disconnected);
        const index = this.waitingStreams.indexOf(waiter);
        if (index >= 0) this.waitingStreams.splice(index, 1);
        if (admitted) this.activeStreams++;
        resolve(admitted);
      } };
      const disconnected = () => waiter.finish(false);
      const timer = setTimeout(() => waiter.finish(false), 1500);
      timer.unref?.();
      this.waitingStreams.push(waiter);
      res.once?.('close', disconnected);
    });
  }

  releaseStreamSlot() {
    this.activeStreams--;
    while (this.activeStreams < 3 && this.waitingStreams.length) {
      this.waitingStreams[0].finish(true);
    }
  }

  async handleStream(req, res, vid) {
    // 清晰度校验必须放在占用流槽位之前：校验失败若发生在 try 之外，
    // finally 不会执行，槽位只加不减，3 次非法请求即可让后续播放全部排队 503。
    let quality;
    try {
      quality = normalizeDownloadQuality(req.query?.quality || 'auto');
    } catch (error) {
      if (!res.destroyed) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ code: 'INVALID_QUALITY', error: error.message }));
      }
      return;
    }
    const admitted = await this.acquireStreamSlot(res);
    if (!admitted) {
      if (!res.destroyed) { res.writeHead(503); res.end(); }
      return;
    }
    if (res.destroyed) { this.releaseStreamSlot(); return; }
    // 只打断"同一集"的计划预热：本请求马上就要为它构建计划；
    // 其它集（通常是下一集）的预热与本请求无冲突，Seek/补发 Range 不应把它杀掉。
    if (this.planPrefetch && this.planPrefetchVid === String(vid)) this.planPrefetch.abort();
    const controller = new AbortController();
    this.streamControllers.add(controller);
    const disconnected = () => { if (!res.writableEnded) controller.abort(new Error('Playback disconnected')); };
    res.once?.('close', disconnected);
    const t0 = Date.now();
    const refreshToken = req.query?.refresh ? String(req.query.refresh).trim() : '';
    const isRefresh = Boolean(refreshToken && refreshToken !== '0' && refreshToken !== 'false');
    const allowHevc = req.query?.hevc !== '0';
    const planKey = this.cacheKey(vid, quality, allowHevc);
    if (isRefresh) {
      const refreshKey = `${planKey}:${refreshToken}`;
      if (!this.consumedRefreshes.has(refreshKey)) {
        this.consumedRefreshes.set(refreshKey, Date.now());
        this.plans.delete(this.cacheKey(vid, quality, true));
        this.plans.delete(this.cacheKey(vid, quality, false));
        this.plans.delete(String(vid));
        this.dropCacheEntry(this.cacheKey(vid, quality, true));
        this.dropCacheEntry(this.cacheKey(vid, quality, false));
        this.fragmentCache.delete(this.cacheKey(vid, quality, true));
        this.fragmentCache.delete(this.cacheKey(vid, quality, false));
        this.dropCacheEntry(String(vid));
        appSource.clearEntryCache?.(vid);
        logger.info('StreamService', `收到单次有效刷新指令，已清空播放计划与模型缓存: vid=${vid}, token=${refreshToken}`);
        while (this.consumedRefreshes.size > 200) {
          this.consumedRefreshes.delete(this.consumedRefreshes.keys().next().value);
        }
      }
    }
    const nextVids = [];
    if (req.query?.next_vids) {
      for (const v of req.query.next_vids.split(',')) {
        const clean = v.trim();
        if (isValidVid(clean) && !nextVids.includes(clean)) nextVids.push(clean);
      }
    }
    if (req.query?.next_vid) {
      const clean = String(req.query.next_vid).trim();
      if (isValidVid(clean) && !nextVids.includes(clean)) nextVids.push(clean);
    }
    try {
      logger.info('StreamService', `收到流媒体Range请求: vid=${vid}, Range=${req.headers.range || '全量'}, quality=${quality}`);
      if (this.cache.has(planKey) || (allowHevc && this.cache.has(String(vid)))) {
        logger.info('StreamService', `命中完整视频内存缓存，直接进入缓冲分片播放: vid=${vid}, quality=${quality}`);
        return await this.handleBufferedStream(req, res, vid, allowHevc);
      }
      const cachedFragment = this.fragmentCache.get(planKey);
      if (cachedFragment && (req.query?.mse === '1' || req.query?.mse === 'stream')) {
        this.fragmentCache.delete(planKey);
        this.fragmentCache.set(planKey, cachedFragment);
        if (req.query.mse === 'stream') {
          res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': cachedFragment.buffer.length, 'Cache-Control': 'no-store' });
          res.end(cachedFragment.buffer);
        } else {
          res.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Stream-Mode': 'bytevc2-progressive' });
          res.end(JSON.stringify({ code: 'BYTEVC2_PROGRESSIVE', duration: cachedFragment.duration }));
        }
        return;
      }
      const progressive = req.query?.mse === '1' || req.query?.mse === 'stream';
      const plan = await this.getStreamingPlan(vid, quality, controller.signal, 0, nextVids, progressive, allowHevc);
      if (!plan) return await this.handleBufferedStream(req, res, vid, allowHevc);
      const planEntry = this.plans.get(planKey);
      if (planEntry?.plan === plan) planEntry.active = true;
      if (plan.bytevc2) {
        if (req.query?.mse !== 'stream') {
          res.writeHead(409, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Stream-Mode': 'bytevc2-progressive' });
          res.end(JSON.stringify({ code: 'BYTEVC2_PROGRESSIVE', duration: plan.info.duration }));
          return;
        }
        if (req.method === 'HEAD') { res.writeHead(405); res.end(); return; }
        const existing = this.inFlight.get(planKey);
        if (existing?.background) existing.controller.abort(new Error('Progressive playback started'));
        const { buffer, variant } = await this.downloadFastestMedia(plan.info.variants, plan.info, 25000, controller.signal);
        const rawKey = variant.contentKey || plan.info.contentKey;
        const key = Buffer.isBuffer(rawKey) ? rawKey : Buffer.from(rawKey || '', 'hex');
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' });
        const service = this;
        async function* collectFragments() {
          const started = Date.now();
          let size = 0;
          let chunks = [];
          for await (const chunk of service.progressiveTranscode(buffer, key, controller.signal, plan.info.duration)) {
            if (!size) logger.info('StreamService', `[ByteVC2] 首批转换数据就绪: vid=${vid}, 耗时=${Date.now() - started}ms`);
            size += chunk.length;
            if (chunks && size <= 64 * 1024 * 1024) chunks.push(chunk);
            else chunks = null;
            yield chunk;
          }
          if (chunks && !controller.signal.aborted) {
            service.fragmentCache.set(planKey, { buffer: Buffer.concat(chunks, size), duration: plan.info.duration });
            while (service.fragmentCache.size > 2 || [...service.fragmentCache.values()].reduce((n, item) => n + item.buffer.length, 0) > 64 * 1024 * 1024) {
              service.fragmentCache.delete(service.fragmentCache.keys().next().value);
            }
          }
          logger.info('StreamService', `[ByteVC2] 分片转换完成: vid=${vid}, 输出=${size} 字节, 耗时=${Date.now() - started}ms`);
        }
        await pipeline(Readable.from(collectFragments(), { objectMode: false }), res);
        return;
      }
      const total = plan.size;
      let start = 0, end = total - 1;
      if (req.headers.range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
        if (!match || (!match[1] && !match[2])) { res.writeHead(416, { 'Content-Range': `bytes */${total}` }); res.end(); return; }
        if (!match[1]) {
          const suffix = Number(match[2]);
          start = Number.isSafeInteger(suffix) && suffix > 0 ? Math.max(0, total - suffix) : NaN;
        } else { start = Number(match[1]); end = match[2] ? Number(match[2]) : total - 1; }
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= total) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` }); res.end(); return;
        }
        end = Math.min(end, total - 1);
      }
      if (res.destroyed) return;
      res.writeHead(req.headers.range ? 206 : 200, {
        'Content-Type': 'video/mp4', 'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store',
        ...(req.headers.range ? { 'Content-Range': `bytes ${start}-${end}/${total}` } : {})
      });
      if (req.method === 'HEAD') { res.end(); return; }
      await pipeline(Readable.from(plan.read(start, end, controller.signal), { objectMode: false, highWaterMark: 64 * 1024 }), res);
      logger.info('StreamService', `流式分片传输完成: vid=${vid}, 区间=${start}-${end}/${total}, 耗时=${Date.now() - t0}ms`);
      const followVids = nextVids.filter(v => v !== String(req.query?.next_vid) && v !== String(vid));
      if (allowHevc) this.prefetch(req.query?.next_vid, quality, true, 0, followVids);
      else this.prefetch(req.query?.next_vid, quality, true, 0, followVids, false);
    } catch (error) {
      const isClientAbort = controller.signal.aborted ||
        error.name === 'AbortError' ||
        error.code === 'ERR_STREAM_PREMATURE_CLOSE' ||
        error.code === 'ECONNRESET' ||
        error.message === 'Playback disconnected';

      if (!isClientAbort) {
        logger.error('StreamService', `流媒体播放异常 vid=${vid}: ${error.message}`);
        if (!res.destroyed) {
          if (!res.headersSent) {
            res.writeHead(500, {
              'Content-Type': 'application/json',
              'X-Stream-Error-Code': error.code || 'STREAM_ERROR',
            });
            res.end(JSON.stringify({
              code: error.code || 'STREAM_ERROR',
              error: error.message || '视频源加载失败，请稍后重试',
            }));
          }
          else res.destroy(error);
        }
      } else {
        logger.info('StreamService', `客户端断开连接 (Seek/切集): vid=${vid}`);
      }
    } finally {
      res.removeListener?.('close', disconnected);
      this.streamControllers.delete(controller);
      this.releaseStreamSlot();
    }
  }

  async handleBufferedStream(req, res, vid, allowHevc = req.query?.hevc !== '0') {
    try {
      const controller = new AbortController();
      const disconnected = () => { if (!res.writableEnded) controller.abort(new Error('Playback disconnected')); };
      res.once?.('close', disconnected);
      let buffer;
      try {
        buffer = await this.getDecryptedBuffer(vid, req.query?.quality || 'auto', { signal: controller.signal, allowHevc });
      } finally {
        res.removeListener?.('close', disconnected);
      }
      if (res.destroyed) return;
      const nextVids = [];
      if (req.query?.next_vids) {
        for (const v of req.query.next_vids.split(',')) {
          const clean = v.trim();
          if (isValidVid(clean) && !nextVids.includes(clean)) nextVids.push(clean);
        }
      }
      const followVids = nextVids.filter(v => v !== String(req.query?.next_vid) && v !== String(vid));
      if (req.method === 'GET' && !res.destroyed) {
        if (allowHevc) this.prefetch(req.query?.next_vid, req.query?.quality || 'auto', false, 0, followVids);
        else this.prefetch(req.query?.next_vid, req.query?.quality || 'auto', false, 0, followVids, false);
      }
      const total = buffer.length;
      const range = req.headers.range;

      if (!range) {
        // 无 Range 头，直接返回完整流
        res.writeHead(200, {
          'Content-Length': total,
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'private, no-store'
        });
        if (req.method === 'HEAD') return res.end();
        return res.end(buffer);
      }

      // 解析 Range 头，例如 "bytes=0-1048575"
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      let start = NaN, end = NaN;
      if (match && (match[1] || match[2])) {
        if (!match[1]) {
          const suffix = Number(match[2]);
          if (Number.isSafeInteger(suffix) && suffix > 0) {
            start = Math.max(0, total - suffix);
            end = total - 1;
          }
        } else {
          start = Number(match[1]);
          end = match[2] ? Number(match[2]) : total - 1;
        }
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        return res.end();
      }
      end = Math.min(end, total - 1);
      const chunkSize = (end - start) + 1;

      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunkSize,
        'Content-Type': 'video/mp4',
        'Cache-Control': 'private, no-store'
      });

      if (req.method === 'HEAD') return res.end();
      res.end(buffer.subarray(start, end + 1));
    } catch (err) {
      console.error(`[StreamService] 播放流服务异常 vid: ${vid}`, err);
      if (res.destroyed) return;
      // 上游 3xx（如 CDN 302）不能原样回给浏览器：<video> 会把 302 + JSON 当成视频源
      // 报 Format error，客户端也拿不到可判断的错误码。只透传 4xx/5xx，其余统一 500。
      const upstream = Number(err?.status);
      const status = Number.isInteger(upstream) && upstream >= 400 && upstream <= 599 ? upstream : 500;
      if (!res.headersSent) {
        res.writeHead(status, {
          'Content-Type': 'application/json',
          'X-Stream-Error-Code': err.code || 'STREAM_ERROR',
        });
        res.end(JSON.stringify({
          code: err.code || 'STREAM_ERROR',
          error: err.message || '视频源加载失败，请稍后重试',
        }));
      }
    }
  }
}

module.exports = new StreamService();
