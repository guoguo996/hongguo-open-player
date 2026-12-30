// SPDX-License-Identifier: GPL-3.0-only
const express = require('express');
const http = require('node:http');
const path = require('path');
const fsSync = require('node:fs');
const { randomBytes } = require('node:crypto');
const sessionToken = randomBytes(32).toString('hex');
const dramaService = require('./services/dramaService');
const streamService = require('./services/streamService');
const storeService = require('./services/storeService');
const downloadService = require('./services/downloadService');
const logger = require('./services/logger');
const { isValidVid } = require('./native/vid-format');
const { normalizeDownloadQuality } = require('./native/download-quality');

const app = express();
// Plus 版默认 8900，避免与原版 hongguo-open-player（8899）同时运行时冲突。
const PORT = process.env.PORT || 8900;

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    // Vue's local template compiler currently requires unsafe-eval.
    'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"
  });
  next();
});

// Only the local application's own origin may access personal data or trigger downloads.
app.use((req, res, next) => {
  const hosts = [`127.0.0.1:${req.socket.localPort}`, `localhost:${req.socket.localPort}`];
  if (!hosts.includes(req.headers.host) ||
      (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) ||
      ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) {
    return res.status(403).json({ error: '仅允许本地播放器访问' });
  }
  next();
});
// 核心 API 请求访问与耗时日志中间件 (用于日常排错与运行诊断，置于最前以确保 401/403 等均被完整记录)
app.use((req, res, next) => {
  if (req.path.toLowerCase().startsWith('/api/')) {
    const t0 = Date.now();
    res.on('finish', () => {
      const duration = Date.now() - t0;
      const msg = `${req.method} ${req.originalUrl || req.url} -> ${res.statusCode} (${duration}ms)`;
      if (res.statusCode >= 500) {
        logger.error('API', msg);
      } else if (res.statusCode >= 400 && res.getHeader('X-Stream-Mode') !== 'bytevc2-progressive') {
        logger.warn('API', msg);
      } else {
        logger.info('API', msg);
      }
    });
  }
  next();
});

app.use((req, res, next) => {
  const normalizedPath = req.path.toLowerCase();
  const port = req.socket?.localPort;
  const portCookieName = port ? `player_session_${port}` : null;
  if (normalizedPath.startsWith('/api/')) {
    const cookies = String(req.headers.cookie || '').split(';').map(value => value.trim());
    const hasValidSession = (portCookieName && cookies.includes(`${portCookieName}=${sessionToken}`)) ||
                            cookies.includes(`player_session=${sessionToken}`);
    if (!hasValidSession) return res.status(401).json({ error: '请从播放器首页建立本地会话' });
  } else if (normalizedPath === '/' || normalizedPath === '/index.html') {
    if (portCookieName) {
      res.cookie(portCookieName, sessionToken, { httpOnly: true, sameSite: 'strict', path: '/' });
    }
    res.cookie('player_session', sessionToken, { httpOnly: true, sameSite: 'strict', path: '/' });
    res.set('Cache-Control', 'no-store');
  }
  next();
});
// 请求体限制放宽到 1MB：批量下载会一次携带整季数百集的 vid/标题列表
app.use(express.json({ limit: '1mb' }));

// 静态前端资源目录
const clientDir = path.join(__dirname, '../client');
app.use(express.static(clientDir));

function sendApiError(res, error) {
  const status = error.status >= 400 && error.status < 600 ? error.status : 500;
  if (error.type === 'entity.too.large') {
    return res.status(413).json({ error: '请求数据超过大小限制，请减少单次提交的集数' });
  }
  const messages = {
    RATE_LIMIT_COOLDOWN: '上游风控冷却中，请稍候自动重试',
    EMPTY_RESPONSE: '上游接口返回空响应，请尝试点击右上角菜单中的“生成新的设备ID”后重试',
    DEVICE_REGISTRATION_FAILED: '播放设备注册暂时失败，请稍后重试',
    ETIMEDOUT: '上游请求超时，请稍后重试',
    SECURITY_BLOCKED: '视频源地址未通过安全检查',
    EACCES: '无法访问本地数据目录，请检查写入权限',
    EPERM: '无法保存本地数据，请稍后重试',
    EBUSY: '本地数据文件正被占用，请稍后重试',
    USER_DATA_CORRUPT: '本地数据文件已损坏，需修复 data/user_data.json'
  };
  logger.error('API', `${error.code || 'REQUEST_FAILED'} - ${error.message}`);
  res.status(status).json({ error: status === 400 ? error.message : messages[error.code] || '操作失败，请稍后重试' });
}

// 版本来自打包时写入的 package.json，开发模式同样使用该文件。
app.get('/api/system/version', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ version: require('../../package.json').version });
});

// 手动检查应用更新：对比 GitHub Releases 最新版本与本地版本。
// 成功结果短缓存 5 分钟，避免频繁点击耗尽 GitHub 匿名 API 限额（60 次/小时）。
const UPDATE_CHECK_CACHE_MS = 5 * 60 * 1000;
let updateCheckCache = { at: 0, data: null };
app.get('/api/system/update-check', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const current = require('../../package.json').version;
    if (updateCheckCache.data && Date.now() - updateCheckCache.at < UPDATE_CHECK_CACHE_MS) {
      return res.json({ current, ...updateCheckCache.data });
    }
    const appUpdate = require('./native/app-update');
    const payload = await appUpdate.fetchLatestRelease();
    const data = appUpdate.parseLatestRelease(payload, current);
    updateCheckCache = { at: Date.now(), data };
    res.json({ current, ...data });
  } catch (err) {
    logger.warn('API', `检查更新失败: ${err.message}`);
    res.status(502).json({ error: '检查更新失败，请确认本机可访问 GitHub 后重试' });
  }
});

/**
 * 获取当前活跃匿名设备信息
 */
app.get('/api/device', async (_req, res) => {
  try {
    const { getPlaybackDevice } = require('./native/playback-device');
    const { requestJson } = require('./native/app-source');
    const device = await getPlaybackDevice(requestJson);
    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      device_id: device.device_id,
      iid: device.iid,
      created_at: device.created_at,
      session: getPlaybackDevice.diagnostics(device, require('./native/device-session').PLAYBACK_URL)
    });
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 用户主动生成并切换新设备
 */
app.post('/api/device/reset', async (_req, res) => {
  try {
    const { getPlaybackDevice } = require('./native/playback-device');
    const { requestJson } = require('./native/app-source');
    const danmakuService = require('./native/danmaku');
    logger.info('Device', '收到用户主动更换设备指令，开始注册全新的独立匿名设备...');
    const newDevice = await getPlaybackDevice.rotateDevice(requestJson);
    danmakuService.resetDanmakuCache();
    logger.info('Device', `新设备生成成功: device_id=${newDevice.device_id}, iid=${newDevice.iid}`);
    res.set('Cache-Control', 'no-store');
    res.json({
      success: true,
      device: {
        device_id: newDevice.device_id,
        iid: newDevice.iid,
        created_at: newDevice.created_at
      }
    });
  } catch (err) {
    sendApiError(res, err);
  }
});

app.get('/api/danmaku/:seriesId/:vid', async (req, res) => {
  const { seriesId, vid } = req.params;
  if (!/^\d{6,30}$/.test(seriesId) || !/^\d{6,30}$/.test(vid)) return res.status(400).json({ error: '剧集编号无效' });
  const result = await require('./native/danmaku').fetchDanmaku({ seriesId, vid, fresh: req.query.fresh === '1' });
  res.set('Cache-Control', 'no-store');
  res.json(result);
});

// 视频评论（只读，与弹幕同端点不同通道）。cursor 原样回传翻页。
app.get('/api/video-comments/:seriesId/:vid', async (req, res) => {
  const { seriesId, vid } = req.params;
  if (!/^\d{6,30}$/.test(seriesId) || !/^\d{6,30}$/.test(vid)) return res.status(400).json({ error: '剧集编号无效' });
  const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : '';
  const result = await require('./native/video-comments').fetchVideoComments({ seriesId, vid, cursor });
  res.set('Cache-Control', 'no-store');
  res.json(result);
});

// 剧评（整季评论，只读，匿名可调用）：与分集评论不同通道（source=1011/gt=2）。
app.get('/api/series-comments/:seriesId', async (req, res) => {
  const { seriesId } = req.params;
  if (!/^\d{6,30}$/.test(seriesId)) return res.status(400).json({ error: '剧集编号无效' });
  const cursor = typeof req.query.cursor === 'string' && req.query.cursor.length <= 40 ? req.query.cursor : '';
  const result = await require('./native/video-comments').fetchSeriesComments({ seriesId, cursor, fresh: req.query.fresh === '1' });
  res.set('Cache-Control', 'no-store');
  res.json(result);
});

// 剧评回评列表（只读）：上游对剧评回复通道灰度未放行时返回友好 notice
app.get('/api/series-comment-replies/:seriesId/:commentId', async (req, res) => {
  const { seriesId, commentId } = req.params;
  if (!/^\d{6,30}$/.test(seriesId) || !/^\d{6,30}$/.test(commentId)) return res.status(400).json({ error: '参数无效' });
  const cursor = typeof req.query.cursor === 'string' && req.query.cursor.length <= 40 ? req.query.cursor : '';
  const result = await require('./native/video-comments').fetchSeriesCommentReplies({ seriesId, commentId, cursor });
  res.set('Cache-Control', 'no-store');
  res.json(result);
});

// 评论写操作（点赞 / 回复）：仅由用户 UI 主动触发，需登录态（sessionid Cookie）。
const videoCommentsService = () => require('./native/video-comments');
const commentSessionCookie = () => {
  const account = accountService();
  return account.loggedIn() ? account._jar.cookieString() : '';
};

app.post('/api/video-comments/:seriesId/:vid/:commentId/like', async (req, res) => {
  const { seriesId, vid, commentId } = req.params;
  const liked = req.body?.liked;
  if (!/^\d{6,30}$/.test(seriesId) || !/^\d{6,30}$/.test(vid) || !/^\d{6,30}$/.test(commentId)) {
    return res.status(400).json({ error: '参数无效' });
  }
  if (typeof liked !== 'boolean') return res.status(400).json({ error: '点赞动作无效' });
  const result = await videoCommentsService().likeVideoComment({
    seriesId, vid, commentId, liked, cookie: commentSessionCookie(),
  });
  res.set('Cache-Control', 'no-store');
  res.json(result);
});

// 评论回复列表（只读，匿名可调用）。
app.get('/api/video-comments/:seriesId/:vid/:commentId/replies', async (req, res) => {
  const { seriesId, vid, commentId } = req.params;
  if (!/^\d{6,30}$/.test(seriesId) || !/^\d{6,30}$/.test(vid) || !/^\d{6,30}$/.test(commentId)) {
    return res.status(400).json({ error: '参数无效' });
  }
  // 游标为上游原样透传的字符串偏移，只限制长度防滥用
  const cursor = typeof req.query.cursor === 'string' && req.query.cursor.length <= 40 ? req.query.cursor : '';
  const result = await videoCommentsService().fetchCommentReplies({ seriesId, vid, commentId, cursor });
  res.set('Cache-Control', 'no-store');
  res.json(result);
});

// ================= 账号：扫码登录 / 云端记录 / 预约 / 发弹幕 =================
// 服务内部把所有失败转成中文 notice（success:false），路由只负责参数校验与兜底。
const accountService = () => require('./native/account').getAccountService();
const clearSeriesSocialCache = seriesId => require('./native/app-source').clearSeriesSocialCache(seriesId);
const validSeriesId = value => typeof value === 'string' && /^\d{6,30}$/.test(value.trim());

app.get('/api/account/status', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(accountService().status());
});

app.post('/api/account/login/qrcode', async (_req, res) => {
  try {
    const result = await accountService().startLogin();
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } catch (err) { sendApiError(res, err); }
});

app.post('/api/account/login/poll', async (req, res) => {
  const token = req.body?.token;
  if (typeof token !== 'string' || !token.trim() || token.length > 200) {
    return res.status(400).json({ error: '二维码会话标识无效' });
  }
  try {
    const result = await accountService().pollLogin(token.trim());
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } catch (err) { sendApiError(res, err); }
});

// 手机号 + 短信验证码登录（与扫码登录并存，成功后同样接管账号会话）
app.post('/api/account/login/sms/send', async (req, res) => {
  try {
    const result = await require('./native/account-sms').sendCode(req.body?.mobile);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(err.code === 'RATE_LIMIT' ? 429 : 400).json({ error: err.message, code: err.code, retry_after: err.retryAfter });
  }
});

app.post('/api/account/login/sms/verify', async (req, res) => {
  try {
    const status = await require('./native/account-sms').verify(req.body?.code);
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, ...status });
  } catch (err) {
    res.status(err.code === 'RATE_LIMIT' ? 429 : 400).json({ error: err.message, code: err.code, retry_after: err.retryAfter });
  }
});

app.post('/api/account/logout', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(accountService().logout());
});

app.get('/api/account/profile', async (_req, res) => {
  try { res.json(await accountService().profile()); }
  catch (err) { sendApiError(res, err); }
});

app.get('/api/account/history', async (req, res) => {
  try {
    // 滚动分页：limit 尽量大（上游不认 offset），续拉用 before 时间戳游标。
    const offset = Number(req.query?.offset);
    const limit = Number(req.query?.limit);
    const before = Number(req.query?.before);
    const result = await accountService().history({
      offset: Number.isInteger(offset) && offset >= 0 ? offset : 0,
      limit: Number.isInteger(limit) && limit > 0 && limit <= 500 ? limit : 50,
      before: Number.isFinite(before) && before > 0 ? before : 0,
    });
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } catch (err) { sendApiError(res, err); }
});

app.get('/api/account/likes', async (_req, res) => {
  try {
    const result = await accountService().likes();
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } catch (err) { sendApiError(res, err); }
});

app.get('/api/account/favorites', async (_req, res) => {
  try {
    const result = await accountService().favorites();
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } catch (err) { sendApiError(res, err); }
});

app.get('/api/account/reserves', async (_req, res) => {
  try {
    const result = await accountService().reserves();
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } catch (err) { sendApiError(res, err); }
});

// 写操作：仅由用户 UI 主动触发。code=0 只是回执，服务内部会回读预约列表确认。
app.post('/api/account/reserve', async (req, res) => {
  const seriesId = req.body?.series_id;
  if (!validSeriesId(seriesId)) return res.status(400).json({ error: '剧集编号无效' });
  try {
    logger.info('Account', `用户触发预约下一季: series_id=${seriesId.trim()}`);
    const result = await accountService().reserve(seriesId.trim());
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } catch (err) { sendApiError(res, err); }
});

// 写操作：点赞/取消点赞（ugc set action_type 3/4），需登录，仅由用户 UI 主动触发。
app.post('/api/account/like', async (req, res) => {
  const vid = req.body?.vid;
  const action = req.body?.action;
  if (!validSeriesId(vid)) return res.status(400).json({ error: '视频编号无效' });
  if (!['like', 'unlike'].includes(action)) return res.status(400).json({ error: '点赞动作无效' });
  try {
    logger.info('Account', `用户触发点赞: vid=${vid.trim()} action=${action}`);
    const result = await accountService().setSocialAction({ vid: vid.trim(), actionType: action === 'like' ? 3 : 4 });
    if (result?.success !== false) clearSeriesSocialCache(req.body?.series_id);
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } catch (err) { sendApiError(res, err); }
});

// 写操作：收藏/取消收藏（视频书架 bookshelf/video/update，App 收藏夹可见），需登录，仅由用户 UI 主动触发。
app.post('/api/account/collect', async (req, res) => {
  const seriesId = req.body?.series_id;
  const action = req.body?.action;
  if (!validSeriesId(seriesId)) return res.status(400).json({ error: '剧集编号无效' });
  if (!['collect', 'uncollect'].includes(action)) return res.status(400).json({ error: '收藏动作无效' });
  try {
    logger.info('Account', `用户触发收藏: series_id=${seriesId.trim()} action=${action}`);
    const result = await accountService().setSocialAction({ seriesId: seriesId.trim(), actionType: action === 'collect' ? 1 : 2 });
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } catch (err) { sendApiError(res, err); }
});

// 写操作：播放进度云端上报（read_progress/upload，write_mode=1 同时写进度+历史），需登录。
// 由播放器在保存本地进度时随同节流上报，使官方 App 播放记录同步可见。
app.post('/api/account/progress', async (req, res) => {
  const { series_id: seriesId, vid, episode_index: episodeIndex, position_sec: positionSec, duration_sec: durationSec, episode_count: episodeCount } = req.body || {};
  if (!validSeriesId(seriesId) || !validSeriesId(vid)) return res.status(400).json({ error: '剧集或视频编号无效' });
  try {
    const result = await accountService().reportProgress({
      seriesId: seriesId.trim(), vid: vid.trim(), episodeIndex, positionSec, durationSec, episodeCount,
    });
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } catch (err) { sendApiError(res, err); }
});

// 相关作品（含待上线的下一季候选），匿名可读。
app.get('/api/series/:seriesId/related', async (req, res) => {
  const { seriesId } = req.params;
  if (!validSeriesId(seriesId)) return res.status(400).json({ error: '剧集编号无效' });
  try {
    const result = await accountService().related(seriesId);
    res.set('Cache-Control', 'no-store');
    res.json(result);
  } catch (err) { sendApiError(res, err); }
});

// ================= API 路由 =================

/**
 * 1. 剧场精选/分类列表
 */
app.get('/api/catalog', async (req, res) => {
  try {
    const { page, category, genre, sort } = req.query;
    const data = await dramaService.catalog({ page, category, genre, sort });
    res.json(data);
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 1.5 首页推荐：每次返回一部未看过的推荐剧（按钮/滚轮触发换一个）
 */
app.get('/api/recommend/next', async (req, res) => {
  try {
    const data = await dramaService.recommendNext();
    res.set('Cache-Control', 'no-store');
    res.json(data);
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 2. 搜索短剧
 */
app.get('/api/search', async (req, res) => {
  try {
    const { keyword, page } = req.query;
    const data = await dramaService.search(keyword, page);
    res.json(data);
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 3. 获取剧集详情及全部分集列表
 */
app.get('/api/series/:seriesId', async (req, res) => {
  try {
    const { seriesId } = req.params;
    const savedProgress = storeService.getSeriesProgress(seriesId);
    // 预热起点：客户端指定（云端记录跳集）> 本地续播集 > 第一集。
    // 传给详情服务后在后台预热 SDK 模型，与响应并行，起播不再同步等冷解析。
    const startEp = Number(req.query?.start_ep) > 0
      ? Number(req.query.start_ep)
      : (Number(savedProgress?.episode_index) || 0);
    const detail = await dramaService.getSeriesDetail(seriesId, startEp);
    // 注入用户本地观看历史
    res.json({
      ...detail,
      saved_progress: savedProgress
    });
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 4. 解析单集播放元信息
 */
app.get('/api/play/:vid', async (req, res) => {
  try {
    const { vid } = req.params;
    const { quality } = req.query;
    const playInfo = await dramaService.getPlayInfo(vid, quality);
    res.json(playInfo);
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 5. 本地流媒体解密播放代理 (核心)
 * 支持 Range 请求，边下边解边播，支持预加载
 */
app.post('/api/prefetch/:vid', (req, res) => {
  const { vid } = req.params;
  if (!isValidVid(vid)) return res.status(400).json({ error: '无效的分集编号' });
  const nextVids = [];
  if (req.query?.next_vids) {
    for (const v of req.query.next_vids.split(',')) {
      const clean = v.trim();
      if (isValidVid(clean) && !nextVids.includes(clean)) nextVids.push(clean);
    }
  }
  const allowHevc = req.query?.hevc !== '0';
  // quality 必须与客户端实际播放请求一致（cacheKey 含 quality），否则用户设置过
  // 清晰度时预热的是 auto 档，切集时不命中，预热白做
  let quality;
  try {
    quality = normalizeDownloadQuality(req.query?.quality || 'auto');
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  if (allowHevc) streamService.prefetch(vid, quality, true, 45000, nextVids);
  else streamService.prefetch(vid, quality, true, 45000, nextVids, false);
  res.sendStatus(202);
});

app.get('/api/stream/:vid', (req, res) => {
  const { vid } = req.params;
  // 必须接住 Promise：handleStream 的异常若无人接管会变成 unhandledRejection，
  // 响应也会一直挂着直到客户端超时。
  streamService.handleStream(req, res, vid).catch(err => {
    logger.error('API', `流媒体请求异常 vid=${vid}: ${err?.message || err}`);
    if (res.destroyed || res.headersSent) return;
    res.writeHead(500, { 'Content-Type': 'application/json', 'X-Stream-Error-Code': err?.code || 'STREAM_ERROR' });
    res.end(JSON.stringify({ code: err?.code || 'STREAM_ERROR', error: err?.message || '视频源加载失败，请稍后重试' }));
  });
});

/**
 * 5.5 批量下载：选集解密为明文 MP4 落盘（前 200 / 前 400 / 全部）。
 * 目录优先级：请求 dir > 偏好 downloadDir > 数据目录 downloads/ 兜底。
 */
app.get('/api/downloads', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(downloadService.status());
});
app.post('/api/downloads', async (req, res) => {
  try {
    res.json(downloadService.enqueue({
      seriesId: req.body?.series_id,
      seriesTitle: req.body?.series_title,
      quality: req.body?.quality,
      dir: req.body?.dir,
      episodes: req.body?.episodes,
      // small_format=true：保留原始 HEVC（文件小）；默认 false 转码 H264（全兼容）
      smallFormat: req.body?.small_format === true,
    }));
  } catch (err) { sendApiError(res, err); }
});
app.post('/api/downloads/cancel', (req, res) => {
  const seriesId = String(req.body?.series_id || '');
  if (!/^\d{1,30}$/.test(seriesId)) return res.status(400).json({ error: '无效的剧集编号' });
  res.json({ canceled: downloadService.cancel(seriesId) });
});
app.post('/api/downloads/pause', (req, res) => {
  const seriesId = String(req.body?.series_id || '');
  if (!/^\d{1,30}$/.test(seriesId)) return res.status(400).json({ error: '无效的剧集编号' });
  res.json({ paused: downloadService.pause(seriesId) });
});
app.post('/api/downloads/resume', (req, res) => {
  const seriesId = String(req.body?.series_id || '');
  if (!/^\d{1,30}$/.test(seriesId)) return res.status(400).json({ error: '无效的剧集编号' });
  res.json({ resumed: downloadService.resume(seriesId) });
});
// 删除已下载分集：body.vid_indexes 缺省 = 删除该剧全部已下载集
app.post('/api/downloads/delete', (req, res) => {
  const seriesId = String(req.body?.series_id || '');
  if (!/^\d{1,30}$/.test(seriesId)) return res.status(400).json({ error: '无效的剧集编号' });
  const indexes = Array.isArray(req.body?.vid_indexes) ? req.body.vid_indexes : undefined;
  if (indexes && (indexes.length > 2000 || indexes.some(n => !Number.isInteger(Number(n)) || Number(n) < 1))) {
    return res.status(400).json({ error: '无效的集号列表' });
  }
  try {
    res.json(downloadService.deleteEpisodes(seriesId, indexes));
  } catch (error) {
    res.status(error?.status || 500).json({ error: error?.message || '删除失败' });
  }
});
// 已下载集数本地直连播放：sendFile 原生支持 Range，<video> 拖动进度条可用
app.get('/api/downloads/file/:seriesId/:vidIndex', (req, res) => {
  const seriesId = String(req.params.seriesId || '');
  const vidIndex = Number(req.params.vidIndex);
  if (!/^\d{1,30}$/.test(seriesId) || !Number.isInteger(vidIndex) || vidIndex < 1) {
    return res.status(400).json({ error: '无效的下载文件参数' });
  }
  const job = downloadService.status().jobs.find(item => item.series_id === seriesId);
  const entry = job?.episodes?.find(item => item.vid_index === vidIndex);
  if (!entry || entry.status !== 'done' || !entry.file || !fsSync.existsSync(entry.file)) {
    return res.status(404).json({ error: '本地文件不存在或尚未下载完成' });
  }
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(entry.file);
});

/**
 * 6. 播放进度与历史
 */
app.get('/api/preferences', (_req, res) => res.json(storeService.getPreferences()));
app.post('/api/preferences', async (req, res) => {
  try { res.json(await storeService.updatePreferences(req.body)); }
  catch (err) { sendApiError(res, err); }
});

app.get('/api/search-history', (_req, res) => res.json(storeService.getSearchHistory()));
app.post('/api/search-history', async (req, res) => {
  try {
    res.json(await storeService.updateSearchHistory(req.body?.action, req.body?.keyword));
  } catch (err) {
    sendApiError(res, err);
  }
});

app.get('/api/history', (req, res) => {
  res.json(storeService.getHistory());
});

app.post('/api/progress', async (req, res) => {
  try {
    const item = req.body;
    const updated = await storeService.updateProgress(item);
    res.json({ success: true, progress: updated });
  } catch (err) {
    sendApiError(res, err);
  }
});

/**
 * 11. 前端播放器核心事件/报错上报日志接口
 */
app.post('/api/client-log', (req, res) => {
  const { level = 'INFO', tag = 'ClientPlayer', message, extra } = req.body || {};
  if (message && typeof message === 'string') {
    const cleanMsg = message.slice(0, 500);
    if (level === 'ERROR') logger.error(tag, cleanMsg, extra);
    else if (level === 'WARN') logger.warn(tag, cleanMsg, extra);
    else logger.info(tag, cleanMsg, extra);
  }
  res.json({ success: true });
});

/**
 * 9. 系统诊断与日志排查接口
 */
app.get('/api/system/logs', (req, res) => {
  const limit = Math.min(500, Math.max(10, Number(req.query?.limit) || 100));
  res.json({
    logFile: logger.getLogFilePath(),
    logDir: logger.getLogDir(),
    recent: logger.getRecentLogs(limit)
  });
});

async function openSystemPath(targetPath, isDirectory = false) {
  if (process.env.NODE_ENV === 'test' || Boolean(process.env.CI)) {
    return true;
  }
  let opened = false;
  // 仅 Electron 主进程内尝试 shell.openPath：普通 Node 下 require('electron')
  // 会触发二进制下载，离线环境会挂起，直接走系统命令回退。
  if (process.versions.electron) {
    try {
      const electron = require('electron');
      if (electron?.shell?.openPath) {
        const errMsg = await electron.shell.openPath(targetPath);
        if (!errMsg) {
          opened = true;
        } else {
          logger.warn('System', `electron.shell.openPath 失败: ${errMsg}，尝试系统命令回退`);
        }
      }
    } catch (_) {}
  }

  if (!opened) {
    try {
      const { spawn } = require('node:child_process');
      let child;
      if (process.platform === 'win32') {
        if (isDirectory) {
          child = spawn('explorer', [targetPath], { detached: true, stdio: 'ignore' });
        } else {
          child = spawn('notepad', [targetPath], { detached: true, stdio: 'ignore' });
        }
      } else if (process.platform === 'darwin') {
        child = spawn('open', [targetPath], { detached: true, stdio: 'ignore' });
      } else {
        child = spawn('xdg-open', [targetPath], { detached: true, stdio: 'ignore' });
      }
      if (child && typeof child.unref === 'function') {
        child.unref();
      }
      opened = true;
    } catch (err) {
      logger.error('System', `调用系统命令打开路径失败: ${err.message}`);
    }
  }
  return opened;
}

app.post('/api/system/open-log-dir', async (req, res) => {
  try {
    const fs = require('node:fs');
    const logDir = logger.getLogDir();
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
    await openSystemPath(logDir, true);
    res.json({ success: true, logDir });
  } catch (err) {
    logger.error('System', `打开日志目录失败: ${err.message}`);
    res.status(500).json({ error: '无法打开日志目录' });
  }
});

app.post('/api/system/open-log-file', async (req, res) => {
  try {
    const fs = require('node:fs');
    const logFile = logger.getLogFilePath();
    const logDir = logger.getLogDir();
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
    if (!fs.existsSync(logFile)) {
      fs.writeFileSync(logFile, '', 'utf8');
    }
    await openSystemPath(logFile, false);
    res.json({ success: true, logFile });
  } catch (err) {
    logger.error('System', `打开日志文件失败: ${err.message}`);
    res.status(500).json({ error: '无法打开日志文件' });
  }
});

app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在' }));

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  sendApiError(res, error);
});

// 前端 SPA 页面兜底
app.use((req, res) => {
  res.sendFile(path.join(clientDir, 'index.html'));
});

// 启动服务函数封装
async function startServer(preferredPort = PORT) {
  function listen(port) {
    return new Promise((resolve, reject) => {
      const server = http.createServer(app);
      const onError = error => {
        server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(server);
      };
      // Express 5 also invokes its listen callback on failure. Only the actual
      // listening event guarantees that server.address() is available.
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });
  }

  let server;
  try {
    server = await listen(preferredPort);
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    logger.warn('Server', `端口 ${preferredPort} 已被占用，尝试使用动态空闲端口...`);
    server = await listen(0);
  }
  const actualPort = server.address().port;
  logger.info('Server', `🚀 红果播放器 Plus 服务已启动: http://127.0.0.1:${actualPort}`);
  logger.info('Server', `📄 运行日志文件: ${logger.getLogFilePath()}`);
  // 后台预热 SDK 取源通道：Python 探测 + helper 冷启动可达 20s+，
  // 提前完成避免服务启动后的首次播放长时间等待。异步执行不阻塞启动。
  setImmediate(() => require('./native/sdk-playback').warmup());
  return { app, server, port: actualPort };
}

// CLI 直接运行模式
if (require.main === module) {
  startServer().then(({ port }) => {
    if (process.argv.includes('--open') || process.env.HONGGUO_AUTO_OPEN === '1') {
      const url = `http://127.0.0.1:${port}`;
      const cmd = process.platform === 'darwin' ? `open "${url}"` :
                  process.platform === 'win32' ? `start "" "${url}"` :
                  `xdg-open "${url}"`;
      require('child_process').exec(cmd, (err) => {
        if (err) logger.warn('Server', `无法自动打开浏览器: ${err.message}`);
      });
    }
  }).catch((err) => {
    console.error('启动服务失败:', err);
    process.exit(1);
  });
}

module.exports = { app, startServer };
