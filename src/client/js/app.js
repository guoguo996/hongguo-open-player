// SPDX-License-Identifier: GPL-3.0-only
const { createApp, ref, computed, onMounted, onUnmounted, nextTick, watch } = Vue;

// 自动识别 macOS / Windows / Linux 宿主平台并注入 root class
const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.userAgentData && navigator.userAgentData.platform === 'macOS');
const isDesktop = /Electron\//.test(navigator.userAgent);
document.documentElement.classList.add(isDesktop ? (isMac ? 'platform-mac' : /Windows/i.test(navigator.userAgent) ? 'platform-win' : 'platform-linux') : 'platform-browser');

const app = createApp({
  setup() {
    // 视图模式与导航状态
    const viewMode = ref('catalog'); // 'catalog' | 'theater'
    const currentTab = ref('recommend'); // 'recommend' | 'hot-drama' | 'real-drama' | 'comic-drama' | 'history' | 'search'
    const searchKeyword = ref('');
    const searchHistory = ref([]);
    const showSearchHistory = ref(false);
    let searchHistoryRevision = 0;
    let searchHistoryQueue = Promise.resolve();
    const hotTags = ref(['离婚', '战神', '重生', '逆袭', '神医', '千金', '豪门', '甜宠']);

    // 目录与短剧列表
    const currentDramas = ref([]);
    const currentPage = ref(1);
    const catalogSort = ref('hot_score');
    const catalogGenre = ref('');
    const sortableCatalog = computed(() => ['real-drama', 'comic-drama'].includes(currentTab.value));
    const catalogGenres = ref([]);
    const genreSlugs = computed(() => new Map(catalogGenres.value.map(({ label, slug }) => [label, slug])));
    const loadingCatalog = ref(false);
    const catalogError = ref(null);
    const hasMore = ref(false);
    let catalogRequest = 0;
    let submittedKeyword = '';

    // 首页推荐（红果式：页内预览自动播放，点画面播放/暂停，滚轮换一部，「观看完整视频」进剧场）
    const recommendItem = ref(null);
    const loadingRecommend = ref(false);
    const recommendError = ref('');
    const recommendVideoEl = ref(null);
    const recommendDetail = ref(null);
    const recommendEpIndex = ref(1);
    const recommendStreamUrl = ref('');
    const recommendPlaying = ref(false);
    const recommendBuffering = ref(false);
    // 启动首屏不自动取流：整集下载 + ffmpeg 全核转码会造成启动卡顿，第一部剧先展示封面，点击后再播
    const recommendIdle = ref(false);
    let recommendAutoStarted = false;
    let recommendRequest = 0;
    let lastRecommendWheelAt = 0;

    // 剧场模式与播放器
    const videoEl = ref(null);
    const activeSeries = ref(null);
    const activeEpisodes = ref([]);
    const activeEpisodeIndex = ref(1);
    const isPlaying = ref(false);
    const isBuffering = ref(false);
    const videoErrorMessage = ref('');
    const currentTime = ref(0);
    const duration = ref(0);
    const bufferedPercent = ref(0);
    const playbackRate = ref('1.0');
    const showSpeedMenu = ref(false);
    function selectSpeed(rate) {
      playbackRate.value = rate;
      savePreferences({ playbackRate: rate });
      showSpeedMenu.value = false;
      changeSpeed();
    }
    // 清晰度选择：与下游白名单一致（auto/1080p/720p/540p/480p/360p），
    // 非 auto 档会把 quality 参数带给 /api/stream，由服务端就近选档（allowLowerQuality）
    const videoQuality = ref('auto');
    const qualityOptions = [
      { value: 'auto', label: '自动' },
      { value: '1080p', label: '1080P' },
      { value: '720p', label: '720P' },
      { value: '540p', label: '540P' },
      { value: '480p', label: '480P' },
      { value: '360p', label: '360P' },
    ];
    const showQualityMenu = ref(false);
    const qualityLabel = computed(() => qualityOptions.find(q => q.value === videoQuality.value)?.label || '自动');
    function selectQuality(value) {
      showQualityMenu.value = false;
      if (videoQuality.value === value) return;
      const previousUrl = currentStreamUrl.value;
      videoQuality.value = value;
      savePreferences({ videoQuality: value });
      // 本地直连（已下载集）的流地址不含 quality：URL 不变、播放器不会按 :key 重建，
      // 此时置 isBuffering 会永远停在"正在加载中"遮罩上（没有 playing/canplay 来清除它）。
      const urlChanged = currentStreamUrl.value !== previousUrl;
      if (urlChanged) {
        // 旧的 ByteVC2 渐进式会话绑定在即将销毁的播放器上，必须先停掉并清空兜底状态，
        // 否则新播放器报错时会走旧兜底（video !== videoEl.value 直接静默返回）导致黑屏不播
        bytevc2Session?.stop();
        bytevc2Session = null;
        bytevc2Fallback = null;
        bytevc2FallbackActive = false;
        // 流 URL 变化会按 :key 重建播放器，先记录当前进度以便切换后续播
        if (videoEl.value && Number(videoEl.value.currentTime) > 0) pendingResumeSec = Number(videoEl.value.currentTime);
        isBuffering.value = true;
      }
      videoErrorMessage.value = '';
      nextTick(() => { videoEl.value?.play?.().catch(() => {}); });
    }
    const volume = ref(1.0);
    const volumePercent = computed(() => Math.round(volume.value * 100));
    const isMuted = ref(false);
    const watchedMap = ref(new Map()); // seriesId -> Set(epIndexes)
    let progressTimer = null;
    let pendingResumeSec = 0;
    let progressReady = false;
    let lastNearEndPrefetch = 0;
    let lastNearEndPrefetchKey = '';
    let theaterRequest = 0;
    let catalogScrollTop = 0;
    let fullscreenExitAt = 0;
    const toastText = ref('');
    const osdMessage = ref('');
    let toastTimer, osdTimer;
    const sidebarOpen = ref(true);
    const isScrubbing = ref(false);
    const isFullscreen = ref(false);
    const isControlsHidden = ref(false);
    let controlsHideTimer = null;
    // 切集/换源进行中：不吃中央 ▶ 大按钮、不上缓冲遮罩、不弹控制条（自动连播要无感衔接）
    const isSwitchingEpisode = ref(false);
    // 缓冲遮罩延迟显示：短暂加载不闪一块遮罩，真卡住超过 400ms 才出现
    const bufferingVisible = ref(false);
    let bufferingVisibleTimer = null;
    watch(isBuffering, (value) => {
      clearTimeout(bufferingVisibleTimer);
      if (!value) { bufferingVisible.value = false; return; }
      bufferingVisibleTimer = setTimeout(() => {
        if (isBuffering.value) bufferingVisible.value = true;
      }, 400);
    });
    // 自动连播"保持隐藏"保护：切集前若控制条是隐藏的，就钉住它直到播放稳定或用户真的操作。
    let continuityGuardUntil = 0;
    let continuityGuardHide = false;
    function armContinuityGuard() {
      continuityGuardHide = isControlsHidden.value;
      continuityGuardUntil = continuityGuardHide ? Date.now() + 8000 : 0;
    }
    function disarmContinuityGuard() {
      continuityGuardUntil = 0;
      continuityGuardHide = false;
    }
    function continuityGuardActive() {
      return continuityGuardHide && Date.now() < continuityGuardUntil;
    }
    let suppressControlsUntil = 0;
    function suppressControlsBriefly(ms = 1500) { suppressControlsUntil = Date.now() + ms; }
    function controlsSuppressed() { return isSwitchingEpisode.value || Date.now() < suppressControlsUntil; }
    function releaseControlsSuppression() { suppressControlsUntil = 0; }
    function idleControlsHideActive() {
      return (isFullscreen.value || viewMode.value === 'theater') && isPlaying.value && !isScrubbing.value;
    }
    // 状态级兜底：保护窗口内任何"显示控制条"的路径都被同步改回隐藏（不产生可见帧）
    watch(isControlsHidden, (hidden) => {
      if (!hidden && continuityGuardActive()) isControlsHidden.value = true;
    }, { flush: 'sync' });
    const previewTime = ref(0);
    const previewPercent = ref(0);
    const showPreview = ref(false);
    const showDramaDetailModal = ref(false);
    const relatedSeasons = ref([]);
    const isCheckingSeasons = ref(false);
    const seriesBaseTitle = ref('');
    const showSeasonsModal = ref(false);
    // 列表预览不改变剧场当前播放的剧集和侧栏。
    const listSeasonsTarget = ref(null);
    const seasonsModalTitle = computed(() => listSeasonsTarget.value?.title || seriesBaseTitle.value);
    let seasonsTrigger = null;
    let relatedWorksRequest = 0;
    const sidebarTab = ref('episodes'); // 'episodes' | 'seasons'
    const titleCopied = ref(false);
    let titleCopiedTimer = null;
    const seasonsCache = new Map();
    const relatedWorksCache = new Map();
    let currentSeasonsRequest = 0;
    const showAppMenu = ref(false);
    const currentDeviceId = ref('');
    const isResettingDevice = ref(false);
    const danmakuEnabled = ref(true);
    const showDanmakuSettings = ref(false);
    const danmakuLayer = ref(null);
    let danmakuEngine = null;
    let inheritedDanmaku = [];
    let danmakuResizeObserver = null;
    function stopDanmakuAnimation() {
      danmakuResizeObserver?.disconnect();
      danmakuResizeObserver = null;
      danmakuEngine?.destroy();
      danmakuEngine = null;
    }

    // 根据文本长度和点赞标识预估弹幕的物理渲染像素宽度
    function estimateDanmakuWidth(text, likes = 0, fontSize = 20) {
      // 以 20px 为基准按实际字号等比缩放
      const scale = Math.max(0.5, Number(fontSize) || 20) / 20;
      let width = 12 * scale; // 基础边距
      const str = String(text || '');
      for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        // ASCII 半角字符约 10px，全角/中文约 20px (对应 font-size: 20px)
        width += ((code >= 0x20 && code <= 0x7e) ? 10 : 20) * scale;
      }
      if (likes > 0) {
        const likeStr = '+' + likes;
        width += (6 + likeStr.length * 8) * scale;
      }
      return width;
    }

    // 计算两相邻弹幕在同一轨道上不发生碰撞（间距 >= 8px）所需的最小时间差（秒）
    function calculateRequiredGap(wPrev, wNext, screenWidth, duration) {
      const gapPrev = duration * (wPrev + 8) / (screenWidth + wPrev);
      const gapNext = duration * (wNext + 8) / (screenWidth + wNext);
      return Math.max(gapPrev, gapNext);
    }

    // 基于真实物理时空长度与多轨道连续调度的弹幕“高赞优先”优选算法
    function prioritizeDanmakuItems(items, options = {}) {
      if (!Array.isArray(items) || !items.length) return [];
      const likesPriority = options.likesPriority !== false;
      if (!likesPriority) return [...items];

      const rows = Math.max(1, Number(options.rows) || 3);
      const screenWidth = Math.max(320, Number(options.screenWidth) || 800);
      const speedOption = options.speed || 'medium';
      const fontSize = Number(options.fontSize) || 20;
      const speedFactor = { fast: 12, medium: 16, slow: 20 }[speedOption] || 16;
      const duration = speedFactor;

      // 提取并预估每条弹幕的物理属性
      const candidates = items.map((item, index) => {
        const likes = Number.isSafeInteger(item.likes) && item.likes > 0 ? item.likes : 0;
        const time = Number(item.time) || 0;
        const width = estimateDanmakuWidth(item.text, likes, fontSize);
        return {
          raw: item,
          time,
          likes,
          width,
          index
        };
      });

      // 严格按时间先后排序；同时间点按点赞数降序优先
      candidates.sort((a, b) => {
        if (a.time !== b.time) return a.time - b.time;
        if (b.likes !== a.likes) return b.likes - a.likes;
        return a.index - b.index;
      });

      // 初始化每一条轨道的排期列表
      const tracks = Array.from({ length: rows }, () => ({ items: [] }));

      for (const c of candidates) {
        let freeTrackIndex = -1;
        let minGapToLast = Infinity;

        // 1. 查找是否存在无需发生阻挡冲突即可容纳 c 的空闲轨道
        for (let k = 0; k < rows; k++) {
          const trackItems = tracks[k].items;
          if (trackItems.length === 0) {
            freeTrackIndex = k;
            break;
          }
          const prev = trackItems[trackItems.length - 1];
          const reqGap = calculateRequiredGap(prev.width, c.width, screenWidth, duration);
          if (c.time >= prev.time + reqGap) {
            const gap = c.time - (prev.time + reqGap);
            if (gap < minGapToLast) {
              minGapToLast = gap;
              freeTrackIndex = k;
            }
          }
        }

        if (freeTrackIndex !== -1) {
          tracks[freeTrackIndex].items.push(c);
          continue;
        }

        // 2. 所有轨道均处于阻挡期（发生同屏碰撞冲突！）
        // 若当前弹幕拥有更高的点赞数，则淘汰正在阻挡它的低赞/0赞弹幕
        if (c.likes > 0) {
          let bestReplaceTrack = -1;
          let minIncumbentLikes = c.likes; // 必须严格低于 c 的点赞数
          let maxRemainingBlock = -Infinity;

          for (let k = 0; k < rows; k++) {
            const trackItems = tracks[k].items;
            const incumbent = trackItems[trackItems.length - 1];
            if (incumbent.likes >= c.likes) continue; // 现有弹幕点赞数不低于 c，不能替代

            // 检查剔除现有弹幕后，c 与该轨道倒数第二条弹幕是否无冲突
            let canReplace = true;
            if (trackItems.length >= 2) {
              const prevBefore = trackItems[trackItems.length - 2];
              const reqGapWithPrev = calculateRequiredGap(prevBefore.width, c.width, screenWidth, duration);
              if (c.time < prevBefore.time + reqGapWithPrev) {
                canReplace = false;
              }
            }

            if (canReplace) {
              const reqGap = calculateRequiredGap(incumbent.width, c.width, screenWidth, duration);
              const remainingBlock = (incumbent.time + reqGap) - c.time;

              // 优选原则：优先淘汰点赞最低的；若同为 0 赞，淘汰阻挡时间最长的
              if (incumbent.likes < minIncumbentLikes ||
                  (incumbent.likes === minIncumbentLikes && remainingBlock > maxRemainingBlock)) {
                minIncumbentLikes = incumbent.likes;
                maxRemainingBlock = remainingBlock;
                bestReplaceTrack = k;
              }
            }
          }

          if (bestReplaceTrack !== -1) {
            // 舍弃并替换该轨道上的低赞/0赞弹幕，让高赞弹幕上屏
            tracks[bestReplaceTrack].items.pop();
            tracks[bestReplaceTrack].items.push(c);
          }
        }
      }

      // 收集所有成功上轨的弹幕并恢复严格的时间戳顺序
      const result = [];
      for (let k = 0; k < rows; k++) {
        for (const entry of tracks[k].items) {
          result.push(entry.raw);
        }
      }

      result.sort((a, b) => (Number(a.time) || 0) - (Number(b.time) || 0));
      return result;
    }

    function startDanmakuAnimation() {
      if (!danmakuEnabled.value || !videoEl.value || !danmakuLayer.value || typeof Danmaku === 'undefined') return;
      if (danmakuEngine) {
        if (videoEl.value && !videoEl.value.paused) {
          danmakuEngine.play?.();
        }
        return;
      }
      const layer = danmakuLayer.value;
      const prioritized = prioritizeDanmakuItems(danmakuItems.value, {
        rows: danmakuRows.value,
        speed: danmakuSpeed.value,
        fontSize: danmakuFontSize.value,
        screenWidth: layer.offsetWidth || 800,
        likesPriority: danmakuLikesPriority.value
      });
      const comments = prioritized.map(item => ({
        time: item.time,
        likes: Number(item.likes) || 0,
        render() {
          const text = document.createElement('span');
          text.className = 'danmaku-item';
          text.style.color = danmakuColor(item);
          text.textContent = item.text;
          if (item.likes > 0) {
            const likes = document.createElement('sup');
            likes.className = 'danmaku-likes';
            likes.textContent = '+' + item.likes;
            text.appendChild(likes);
          }
          return text;
        }
      }));
      // 引擎会写入节点和测量结果，重建时只传副本，避免复用旧节点。
      comments.unshift(...inheritedDanmaku.map(comment => ({ ...comment })));
      danmakuEngine = new Danmaku({ container: layer, media: videoEl.value, comments, speed: danmakuSpeedForWidth(layer.offsetWidth) });
      if (inheritedDanmaku.length || !videoEl.value.paused) danmakuEngine.seek?.();
      if (!videoEl.value.paused) danmakuEngine.play?.();
      const resize = () => {
        if (!danmakuEngine || !layer.offsetWidth || !layer.offsetHeight) return;
        danmakuEngine.speed = danmakuSpeedForWidth(layer.offsetWidth);
        danmakuEngine.resize();
      };
      if (typeof ResizeObserver !== 'undefined') {
        danmakuResizeObserver = new ResizeObserver(resize);
        danmakuResizeObserver.observe(layer);
      }
    }
    function refreshDanmakuEngine() {
      stopDanmakuAnimation();
      nextTick(startDanmakuAnimation);
    }
    const changedPreferences = new Set();
    let preferencesQueue = Promise.resolve();
    function savePreferences(values) {
      Object.keys(values).forEach(key => changedPreferences.add(key));
      // 返回任务 Promise：依赖偏好先落盘的请求（如批量下载携带目录）可 await，
      // 避免后续请求先于偏好写入到达服务端造成竞态。
      const task = preferencesQueue.then(async () => {
        const response = await fetch('/api/preferences', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values) });
        if (!response.ok) throw new Error('保存失败');
      }).catch(() => notify('播放器设置保存失败'));
      preferencesQueue = task;
      return task;
    }
    async function loadPreferences() {
      try {
        const response = await fetch('/api/preferences');
        if (!response.ok) throw new Error('读取失败');
        const prefs = await response.json();
        // 键名须与服务端偏好键一致：downloadDir → downloadDirPref（键名不同需显式映射）
        const refs = { danmakuEnabled, danmakuRows, danmakuOpacity, danmakuFontSize, danmakuSpeed, danmakuLikesPriority, volume, isMuted, playbackRate, fitMode, videoQuality, downloadDir: downloadDirPref };
        for (const [key, value] of Object.entries(prefs)) {
          if (refs[key] && !changedPreferences.has(key)) refs[key].value = value;
        }
        if (!danmakuEnabled.value) stopDanmakuAnimation();
        if (videoEl.value) {
          videoEl.value.volume = Number(volume.value);
          videoEl.value.muted = isMuted.value;
          videoEl.value.playbackRate = Number(playbackRate.value);
        }
      } catch (_) { /* Keep defaults when stored preferences cannot be read. */ }
    }
    const danmakuSpeed = ref('medium');
    function danmakuSpeedForWidth(width) {
      return Math.max(1, width / ({ fast: 12, medium: 16, slow: 20 }[danmakuSpeed.value] || 16));
    }
    watch(danmakuSpeed, () => {
      if (danmakuEngine && danmakuLayer.value?.offsetWidth) danmakuEngine.speed = danmakuSpeedForWidth(danmakuLayer.value.offsetWidth);
    });
    const danmakuRows = ref(3);
    const danmakuLikesPriority = ref(true);
    function toggleLikesPriority() {
      danmakuLikesPriority.value = !danmakuLikesPriority.value;
      savePreferences({ danmakuLikesPriority: danmakuLikesPriority.value });
      refreshDanmakuEngine();
    }
    const danmakuOpacity = ref(0.8);
    // 弹幕字号（通过 +/- 按钮调整，同时决定弹幕层每行的行高）
    const DANMAKU_FONT_SIZE_MIN = 12;
    const DANMAKU_FONT_SIZE_MAX = 55;
    const danmakuFontSize = ref(20);
    function changeDanmakuFontSize(delta) {
      const current = Number(danmakuFontSize.value) || 20;
      const next = Math.min(DANMAKU_FONT_SIZE_MAX, Math.max(DANMAKU_FONT_SIZE_MIN, current + delta));
      if (next === current) return;
      danmakuFontSize.value = next;
      savePreferences({ danmakuFontSize: next });
    }
    const danmakuLayerHeight = computed(() => {
      const rows = Math.max(1, Number(danmakuRows.value) || 3);
      const lineHeight = Math.round((Number(danmakuFontSize.value) || 20) * 1.6);
      return `${rows * lineHeight}px`;
    });
    const danmakuItems = ref([]);
    const danmakuStatus = ref('');
    let danmakuKey = '';
    let danmakuRequest = 0;
    async function loadDanmaku(force = false) {
      const vid = activeEpisodes.value.find(e => e.vid_index === activeEpisodeIndex.value)?.vid;
      const seriesId = activeSeries.value?.series_id;
      const key = `${seriesId}:${vid}`;
      if (!danmakuEnabled.value || !vid || !seriesId || (!force && key === danmakuKey)) return;
      danmakuKey = key;
      const request = ++danmakuRequest;
      danmakuItems.value = [];
      refreshDanmakuEngine();
      danmakuStatus.value = '弹幕加载中';
      try {
        const response = await fetch(`/api/danmaku/${encodeURIComponent(seriesId)}/${encodeURIComponent(vid)}${force ? '?fresh=1' : ''}`);
        if (!response.ok) throw new Error('请求失败');
        const data = await response.json();
        if (request !== danmakuRequest) return;
        danmakuItems.value = Array.isArray(data.items) ? data.items : [];
        refreshDanmakuEngine();
        danmakuStatus.value = data.notice || (data.success ? `弹幕 ${danmakuItems.value.length} 条` : '弹幕加载失败');
      } catch (_) {
        if (request === danmakuRequest) danmakuStatus.value = '弹幕加载失败';
      }
    }
    function toggleDanmaku() {
      danmakuEnabled.value = !danmakuEnabled.value;
      savePreferences({ danmakuEnabled: danmakuEnabled.value });
      if (danmakuEnabled.value) { loadDanmaku(true); nextTick(startDanmakuAnimation); }
      else {
        stopDanmakuAnimation();
        inheritedDanmaku = [];
        danmakuRequest++;
        danmakuKey = '';
        danmakuItems.value = [];
      }
    }
    // 全剧统一点赞数档位，500 赞及以上使用最高热度颜色。
    function danmakuColor(item) {
      const likes = Number.isSafeInteger(item.likes) && item.likes > 0 ? item.likes : 0;
      if (likes >= 500) return '#ff7777';
      if (likes >= 100) return '#ffad72';
      if (likes >= 20) return '#ffd87a';
      if (likes >= 1) return '#a8dcff';
      return '#ffffff';
    }
    watch([danmakuLayer, videoEl, danmakuRows, danmakuFontSize, danmakuSpeed, danmakuLikesPriority], refreshDanmakuEngine, { flush: 'post' });
    const showAboutModal = ref(false);
    const appVersion = ref('');
    // ================= 关于弹窗：手动检查应用更新 =================
    const updateState = ref('idle'); // idle / checking / latest / available / error
    const updateInfo = ref(null);
    const updateError = ref('');

    async function checkForUpdate() {
      if (updateState.value === 'checking') return;
      updateState.value = 'checking';
      updateError.value = '';
      try {
        const res = await fetch('/api/system/update-check');
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(typeof data?.error === 'string' ? data.error : '检查更新失败');
        updateInfo.value = data;
        updateState.value = data.hasUpdate ? 'available' : 'latest';
      } catch (error) {
        updateError.value = error.message || '检查更新失败，请稍后重试';
        updateState.value = 'error';
      }
    }
    const showShortcutsModal = ref(false);

    // ================= 应用设置：老板键（全局隐藏 / 显示应用） =================
    const showSettingsModal = ref(false);
    const settingsTab = ref('shortcuts');
    const desktopSupport = typeof window !== 'undefined' && !!window.hongguoDesktop;
    const bossKeySaved = ref('');
    const bossKeyPending = ref('');
    const bossKeyRecording = ref(false);
    const bossKeyCaptureInput = ref(null);
    const isMacPlatform = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent || '');

    function formatBossKeyDisplay(acc) {
      if (!acc) return '';
      return acc.replace(/CommandOrControl/g, isMacPlatform ? 'Cmd' : 'Ctrl');
    }

    async function openSettingsModal() {
      showAppMenu.value = false;
      showSettingsModal.value = true;
      bossKeyPending.value = '';
      bossKeyRecording.value = false;
      if (desktopSupport) {
        try {
          const res = await window.hongguoDesktop.getSettings();
          bossKeySaved.value = res?.bossKey || '';
        } catch (_) {
          bossKeySaved.value = '';
        }
      }
    }

    function switchSettingsTab(tab) {
      settingsTab.value = tab;
    }

    function closeSettingsModal() {
      showSettingsModal.value = false;
      bossKeyRecording.value = false;
    }

    function startBossKeyRecording() {
      if (!desktopSupport) return;
      bossKeyRecording.value = true;
      bossKeyPending.value = '';
      nextTick(() => bossKeyCaptureInput.value?.focus());
    }

    function cancelBossKeyRecording() {
      bossKeyRecording.value = false;
    }

    // 键盘事件到 Electron 快捷键字符串的映射
    const BOSS_KEY_CODE_MAP = {
      Space: 'Space', Enter: 'Return', NumpadEnter: 'Return', Backspace: 'Backspace', Delete: 'Delete',
      Insert: 'Insert', Tab: 'Tab',
      ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
      Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
      Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'",
      Comma: ',', Period: '.', Slash: '/', Backslash: '\\'
    };

    function acceleratorFromEvent(e) {
      const code = e.code || '';
      let mainKey = '';
      if (/^Key[A-Z]$/.test(code)) mainKey = code.slice(3);
      else if (/^Digit[0-9]$/.test(code)) mainKey = code.slice(5);
      else if (/^Numpad[0-9]$/.test(code)) mainKey = 'num' + code.slice(6);
      else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) mainKey = code;
      else mainKey = BOSS_KEY_CODE_MAP[code] || '';
      if (!mainKey) return '';
      const parts = [];
      if (e.ctrlKey) parts.push('CommandOrControl');
      if (e.metaKey) parts.push('Super');
      if (e.altKey) parts.push('Alt');
      if (e.shiftKey) parts.push('Shift');
      parts.push(mainKey);
      return parts.join('+');
    }

    function isModifierOnlyKey(e) {
      return ['Control', 'Shift', 'Alt', 'Meta', 'CapsLock', 'NumLock', 'ScrollLock', 'ContextMenu'].includes(e.key);
    }

    function onBossKeyCapture(e) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape' || e.code === 'Escape') { cancelBossKeyRecording(); return; }
      if (isModifierOnlyKey(e)) return;
      const acc = acceleratorFromEvent(e);
      if (!acc) return;
      const mainKey = acc.split('+').pop();
      const hasModifier = acc.includes('CommandOrControl') || acc.includes('Alt') || acc.includes('Super');
      const isFunctionKey = /^F([1-9]|1[0-9]|2[0-4])$/.test(mainKey);
      if (!hasModifier && !isFunctionKey) {
        notify('建议使用 Ctrl / Alt 组合键或 F 功能键，避免与日常输入冲突');
        return;
      }
      bossKeyPending.value = acc;
      bossKeyRecording.value = false;
    }

    async function applyBossKey(acc) {
      if (!desktopSupport) { notify('老板键需要桌面客户端支持'); return; }
      try {
        const res = await window.hongguoDesktop.setBossKey(acc || null);
        if (res?.success) {
          bossKeySaved.value = res.bossKey || '';
          bossKeyPending.value = '';
          notify(res.bossKey ? `老板键已设置为 ${formatBossKeyDisplay(res.bossKey)}，按下即可隐藏 / 显示播放器` : '老板键已清除');
        } else {
          notify(res?.error || '设置失败，该快捷键可能已被其他程序占用');
        }
      } catch (_) {
        notify('设置老板键失败');
      }
    }

    function saveBossKey() {
      if (bossKeyPending.value) applyBossKey(bossKeyPending.value);
    }

    function clearBossKey() {
      if (bossKeySaved.value || bossKeyPending.value) applyBossKey(null);
    }

    function toggleAppMenu() {
      showAppMenu.value = !showAppMenu.value;
    }

    function closeAppMenu() {
      showAppMenu.value = false;
    }

    async function fetchDeviceInfo() {
      try {
        const response = await fetch('/api/device');
        const data = await response.json();
        if (data?.device_id) {
          currentDeviceId.value = data.device_id;
        }
      } catch (_) {}
    }

    async function resetDevice() {
      showAppMenu.value = false;
      if (isResettingDevice.value) return;
      isResettingDevice.value = true;
      notify('正在向官方注册并生成新设备...');
      try {
        const response = await fetch('/api/device/reset', { method: 'POST' });
        const data = await response.json();
        if (data?.success && data?.device?.device_id) {
          currentDeviceId.value = data.device.device_id;
          notify(`已生成新设备 ID: ${data.device.device_id}`);
          if (viewMode.value === 'theater' && typeof loadDanmaku === 'function') {
            loadDanmaku(true);
          }
        } else {
          notify(data?.error || '生成新设备失败，请稍后重试');
        }
      } catch (err) {
        notify('生成新设备网络异常: ' + (err.message || '请重试'));
      } finally {
        isResettingDevice.value = false;
      }
    }

    // ================= 红果账号：扫码登录 / 云端记录 / 预约 / 发弹幕 =================
    const account = ref({ logged_in: false, user: null, expired: false, notice: '', storage_encrypted: false });
    const showAccountModal = ref(false);
    const accountTab = ref('login'); // 'login' | 'history' | 'likes' | 'favorites' | 'reserves'
    function emptyRecordSlot() {
      return { loading: false, loadingMore: false, saving: false, items: [], notice: '', loaded: false, hasMore: false, nextCursor: 0 };
    }
    const accountRecords = ref({
      history: emptyRecordSlot(),
      likes: emptyRecordSlot(),
      favorites: emptyRecordSlot(),
      reserves: emptyRecordSlot(),
    });
    const qr = ref({ token: '', qrcode: '', expire_at: 0, countdown: 0, status: 'idle', notice: '', loading: false });
    let qrPollTimer = null;
    let qrCountdownTimer = null;
    // 手机号 + 短信验证码登录（与扫码并存）
    const sms = ref({ mobile: '', code: '', busy: false, countdown: 0, notice: '', masked: '' });
    let smsCountdownTimer = null;
    const relatedWorks = ref([]);
    const relatedWorksLoading = ref(false);
    const relatedWorksNotice = ref('');
    const reservedIds = ref(new Set());
    const pendingReserveId = ref('');
    let pendingReserveTimer = null;
    const reservingId = ref('');

    // ================= 播放右侧互动栏：点赞 / 评论 / 收藏 =================
    const socialState = ref({ like_count: 0, comment_count: 0, collect_count: 0, liked: false });
    const socialBusy = ref(false);
    const favoriteIds = computed(() => new Set(account.value.logged_in
      ? accountRecords.value.favorites.items.map(item => String(item.series_id)) : []));
    const favoriteBusy = computed(() => accountRecords.value.favorites.loading || accountRecords.value.favorites.saving);
    const pendingUncollectId = ref('');
    let pendingUncollectTimer = null;
    const showComments = ref(false);
    const comments = ref({ loading: false, items: [], total: 0, has_more: false, cursor: '', notice: '', key: '' });
    let commentsRequest = 0;
    let socialKey = '';

    function formatCount(value) {
      const num = Number(value) || 0;
      if (num >= 100000000) return (num / 100000000).toFixed(1).replace(/\.0$/, '') + '亿';
      if (num >= 10000) return (num / 10000).toFixed(1).replace(/\.0$/, '') + '万';
      return String(num);
    }

    function currentVid() {
      return activeEpisodes.value.find(e => e.vid_index === activeEpisodeIndex.value)?.vid || '';
    }

    function isFavorite(drama) {
      return favoriteIds.value.has(String(drama?.series_id));
    }

    function isActiveSeriesLiked() {
      const seriesId = String(activeSeries.value?.series_id || '');
      return account.value.logged_in && !!seriesId && accountRecords.value.likes.items.some(
        item => String(item.series_id || item.seriesId || '') === seriesId);
    }

    async function loadSocialState(force = false) {
      const seriesId = activeSeries.value?.series_id;
      const vid = currentVid();
      const key = `${seriesId}:${vid}`;
      if (!seriesId || !vid || (!force && key === socialKey)) return;
      socialKey = key;
      const info = activeSeries.value?.social_info || {};
      const episode = activeEpisodes.value.find(e => String(e.vid) === String(vid));
      const hasEpisodeLikes = episode && Number.isFinite(Number(episode.like_count));
      socialState.value = {
        // 点赞数按“本集”取，和红果 App 一致；接口不可用时才回退整剧统计
        like_count: hasEpisodeLikes ? Number(episode.like_count) : (Number(info.like_count) || 0),
        // 收藏数：优先 App 社交接口的整剧收藏数（followed_cnt），官网 social_info 兜底
        collect_count: Number(activeSeries.value?.series_collect_count) || Number(info.favorite_count) || 0,
        comment_count: Number(episode?.comment_count) || socialState.value.comment_count || 0,
        liked: episode && typeof episode.liked === 'boolean' ? episode.liked : isActiveSeriesLiked(),
      };
      // 评论总数：拉首页评论顺带预热抽屉数据。
      const request = ++commentsRequest;
      comments.value = { loading: true, items: [], total: 0, has_more: false, cursor: '', notice: '', key };
      try {
        const data = await fetch(`/api/video-comments/${encodeURIComponent(seriesId)}/${encodeURIComponent(vid)}`).then(r => r.json());
        if (request !== commentsRequest) return;
        comments.value = {
          loading: false,
          items: Array.isArray(data.items) ? data.items : [],
          total: Number(data.total) || 0,
          has_more: Boolean(data.has_more),
          cursor: typeof data.cursor === 'string' ? data.cursor : '',
          notice: data.notice || (data.success ? '' : '评论加载失败'),
          key,
        };
        socialState.value.comment_count = comments.value.total;
      } catch (_) {
        if (request === commentsRequest) {
          comments.value = { loading: false, items: [], total: 0, has_more: false, cursor: '', notice: '评论加载失败', key };
        }
      }
    }

    function openComments() {
      showComments.value = true;
      const key = `${activeSeries.value?.series_id}:${currentVid()}`;
      if (comments.value.key !== key || (!comments.value.items.length && !comments.value.notice)) loadSocialState(true);
    }

    function closeComments() {
      showComments.value = false;
      keepPlayerFocus();
    }

    async function loadMoreComments() {
      const seriesId = activeSeries.value?.series_id;
      const vid = currentVid();
      if (!seriesId || !vid || comments.value.loading || !comments.value.has_more) return;
      const request = commentsRequest;
      comments.value.loading = true;
      try {
        const data = await fetch(`/api/video-comments/${encodeURIComponent(seriesId)}/${encodeURIComponent(vid)}?cursor=${encodeURIComponent(comments.value.cursor)}`).then(r => r.json());
        if (request !== commentsRequest) return;
        const seen = new Set(comments.value.items.map(item => item.comment_id));
        const fresh = (Array.isArray(data.items) ? data.items : []).filter(item => !seen.has(item.comment_id));
        comments.value.items = comments.value.items.concat(fresh);
        comments.value.has_more = Boolean(data.has_more);
        comments.value.cursor = typeof data.cursor === 'string' ? data.cursor : '';
        comments.value.total = Number(data.total) || comments.value.total;
        comments.value.notice = data.notice || '';
      } catch (_) {
        if (request === commentsRequest) comments.value.notice = '加载更多评论失败';
      } finally {
        if (request === commentsRequest) comments.value.loading = false;
      }
    }

    // ── 评论互动：点赞 / 查看回复 ──
    const commentLikeBusyId = ref('');

    function requireAccountForComment() {
      if (account.value.logged_in) return true;
      notify('请先扫码登录红果账号');
      showAccountModal.value = true;
      accountTab.value = 'login';
      return false;
    }

    async function toggleCommentLike(item) {
      if (!item || !requireAccountForComment()) return;
      const seriesId = activeSeries.value?.series_id;
      const vid = currentVid();
      if (!seriesId || !vid || commentLikeBusyId.value) return;
      commentLikeBusyId.value = item.comment_id;
      const prevLiked = !!item.liked;
      const prevCount = Number(item.digg_count) || 0;
      const next = !prevLiked;
      // 乐观更新，失败回滚
      item.liked = next;
      item.digg_count = Math.max(0, prevCount + (next ? 1 : -1));
      try {
        const res = await fetch(`/api/video-comments/${encodeURIComponent(seriesId)}/${encodeURIComponent(vid)}/${encodeURIComponent(item.comment_id)}/like`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ liked: next }),
        }).then(r => r.json());
        if (!res.success) throw new Error(res.notice || res.error || '操作失败');
      } catch (err) {
        item.liked = prevLiked;
        item.digg_count = prevCount;
        notify('评论点赞失败：' + (err.message || '请稍后重试'));
      } finally {
        commentLikeBusyId.value = '';
        keepPlayerFocus();
      }
    }

    // 展开 / 收起某条评论的回复列表（只读，无需登录），支持游标加载更多
    async function fetchRepliesPage(item, cursor) {
      const seriesId = activeSeries.value?.series_id;
      const vid = currentVid();
      if (!seriesId || !vid) return;
      item.replies_loading = true;
      item.replies_open = true;
      try {
        const q = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
        const res = await fetch(`/api/video-comments/${encodeURIComponent(seriesId)}/${encodeURIComponent(vid)}/${encodeURIComponent(item.comment_id)}/replies${q}`).then(r => r.json());
        if (!res.success) throw new Error(res.notice || res.error || '回复加载失败');
        const fresh = res.items || [];
        item.replies = Array.isArray(item.replies) ? item.replies.concat(fresh) : fresh;
        item.replies_notice = item.replies.length ? '' : (res.notice || '暂无回复');
        if (res.total) item.reply_count = res.total;
        item.replies_cursor = res.cursor || '';
        item.replies_has_more = Boolean(res.has_more);
      } catch (err) {
        if (!Array.isArray(item.replies) || !item.replies.length) item.replies_open = false;
        notify('回复加载失败：' + (err.message || '请稍后重试'));
      } finally {
        item.replies_loading = false;
        keepPlayerFocus();
      }
    }

    async function toggleCommentReplies(item) {
      if (!item) return;
      if (item.replies_open) { item.replies_open = false; return; }
      if (Array.isArray(item.replies) && item.replies.length) {
        item.replies_open = true;
        return;
      }
      item.replies = [];
      item.replies_cursor = '';
      item.replies_has_more = false;
      await fetchRepliesPage(item, '');
    }

    async function loadMoreCommentReplies(item) {
      if (!item || item.replies_loading || !item.replies_has_more) return;
      await fetchRepliesPage(item, item.replies_cursor || '');
    }

    async function toggleLike() {
      if (!account.value.logged_in) { notify('请先扫码登录红果账号'); showAccountModal.value = true; accountTab.value = 'login'; return; }
      const seriesId = activeSeries.value?.series_id;
      const vid = currentVid();
      if (!seriesId || !vid || socialBusy.value) return;
      socialBusy.value = true;
      const next = !socialState.value.liked;
      try {
        const res = await fetch('/api/account/like', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ series_id: String(seriesId), vid: String(vid), action: next ? 'like' : 'unlike' }),
        }).then(r => r.json());
        if (res.error) throw new Error(res.error);
        socialState.value.liked = next;
        socialState.value.like_count = Math.max(0, socialState.value.like_count + (next ? 1 : -1));
        const episode = activeEpisodes.value.find(e => String(e.vid) === String(vid));
        if (episode) {
          episode.liked = next;
          episode.like_count = socialState.value.like_count;
        }
        if (accountRecords.value.likes?.loaded) loadAccountRecords('likes', true);
      } catch (err) {
        notify('点赞失败：' + (err.message || '请稍后重试'));
      } finally {
        socialBusy.value = false;
        keepPlayerFocus();
      }
    }

    function clearPendingUncollect() {
      clearTimeout(pendingUncollectTimer);
      pendingUncollectId.value = '';
    }

    // 收藏页与预约一样需要二次确认，只允许对同一部剧执行取消操作。
    function askUncollect(item) {
      if (favoriteBusy.value || !isFavorite(item)) return;
      const confirmed = pendingUncollectId.value === item.series_id;
      clearPendingUncollect();
      if (confirmed) return setFavorite(item.series_id, false);
      pendingUncollectId.value = item.series_id;
      pendingUncollectTimer = setTimeout(clearPendingUncollect, 5000);
    }

    function toggleCollect(drama) {
      return setFavorite(drama?.series_id, !isFavorite(drama));
    }

    async function setFavorite(id, add) {
      if (!account.value.logged_in) { openAccountModal('login'); return; }
      const seriesId = String(id || '');
      const favorites = accountRecords.value.favorites;
      if (!seriesId || favoriteBusy.value) return;
      // 加载失败时先重读，不能把用户看到的「收藏」反转成取消操作。
      if (!favorites.loaded) {
        await loadAccountRecords('favorites');
        if (favorites !== accountRecords.value.favorites) return;
        if (!favorites.loaded) { notify(favorites.notice || '无法读取收藏记录'); return; }
      }
      if (favoriteIds.value.has(seriesId) === add) return;
      favorites.saving = true;
      try {
        const res = await apiFetch('/api/account/collect', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ series_id: seriesId, action: add ? 'collect' : 'uncollect' }),
        }).then(r => r.json());
        if (favorites !== accountRecords.value.favorites) return;
        if (res.need_login) {
          notify(res.error || res.notice || '请重新登录红果账号');
          await loadAccountStatus();
          return;
        }
        if (!res.success) throw new Error(res.error || res.notice || '请稍后重试');
        if (!res.confirmed || (add && res.favorite?.series_id !== seriesId)) {
          favorites.loaded = false;
          notify(res.notice || '操作已提交，等待书架确认');
          return;
        }
        if (add) favorites.items.unshift(res.favorite);
        else favorites.items = favorites.items.filter(item => String(item.series_id) !== seriesId);
        favorites.notice = favorites.items.length ? '' : '暂无收藏记录';
        if (String(activeSeries.value?.series_id) === seriesId) {
          socialState.value.collect_count = Math.max(0, socialState.value.collect_count + (add ? 1 : -1));
        }
      } catch (err) {
        if (favorites !== accountRecords.value.favorites) return;
        favorites.loaded = false;
        notify((add ? '收藏失败：' : '取消收藏失败：') + (err.message || '请稍后重试'));
      } finally {
        favorites.saving = false;
        if (favorites === accountRecords.value.favorites && String(activeSeries.value?.series_id) === seriesId) keepPlayerFocus();
      }
    }

    // 本地会话 Cookie 自愈：服务重启后旧 Cookie 作废会返 401，先 GET / 重建会话再重试一次。
    async function apiFetch(url, options) {
      let response = await fetch(url, options);
      if (response.status === 401) {
        try { await fetch('/', { cache: 'no-store' }); } catch (_) {}
        response = await fetch(url, options);
      }
      return response;
    }

    async function loadAccountStatus() {
      try {
        const data = await apiFetch('/api/account/status').then(r => r.json());
        if (data?.success) account.value = data;
      } catch (_) {}
    }

    function stopQrPolling() {
      if (qrPollTimer) { clearInterval(qrPollTimer); qrPollTimer = null; }
      if (qrCountdownTimer) { clearInterval(qrCountdownTimer); qrCountdownTimer = null; }
    }

    // ── 短信验证码登录 ──
    function startSmsCountdown(seconds) {
      clearInterval(smsCountdownTimer);
      sms.value = { ...sms.value, countdown: Math.max(0, Number(seconds) || 60) };
      smsCountdownTimer = setInterval(() => {
        if (sms.value.countdown <= 0) { clearInterval(smsCountdownTimer); return; }
        sms.value = { ...sms.value, countdown: sms.value.countdown - 1 };
      }, 1000);
    }

    async function sendSmsLoginCode() {
      if (sms.value.busy || sms.value.countdown > 0) return;
      const mobile = String(sms.value.mobile || '').trim();
      if (!mobile) { sms.value = { ...sms.value, notice: '请输入手机号' }; return; }
      sms.value = { ...sms.value, busy: true, notice: '' };
      try {
        const res = await fetch('/api/account/login/sms/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mobile }),
        }).then(r => r.json());
        if (res.error) {
          if (res.retry_after) startSmsCountdown(res.retry_after);
          sms.value = { ...sms.value, busy: false, notice: res.error };
          return;
        }
        sms.value = { ...sms.value, busy: false, masked: res.mobile || mobile, notice: `验证码已发送至 ${res.mobile || mobile}` };
        startSmsCountdown(res.retryAfter || 60);
      } catch (_) {
        sms.value = { ...sms.value, busy: false, notice: '验证码发送失败，请检查网络' };
      }
    }

    async function verifySmsLogin() {
      if (sms.value.busy) return;
      const code = String(sms.value.code || '').trim();
      if (!code) { sms.value = { ...sms.value, notice: '请输入短信验证码' }; return; }
      sms.value = { ...sms.value, busy: true, notice: '' };
      try {
        const res = await fetch('/api/account/login/sms/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code }),
        }).then(r => r.json());
        if (res.error) {
          if (res.retry_after) startSmsCountdown(res.retry_after);
          sms.value = { ...sms.value, busy: false, notice: res.error };
          return;
        }
        if (res.success) {
          account.value = {
            logged_in: Boolean(res.logged_in), user: res.user || null,
            expired: Boolean(res.expired), notice: res.notice || '',
            storage_encrypted: Boolean(res.storage_encrypted),
          };
          sms.value = { ...sms.value, busy: false, code: '', notice: '' };
          stopQrPolling();
          switchAccountTab('history');
        } else {
          sms.value = { ...sms.value, busy: false, notice: res.notice || '登录未成功，请重试' };
        }
      } catch (_) {
        sms.value = { ...sms.value, busy: false, notice: '登录请求失败，请检查网络' };
      }
    }

    function startQrCountdown() {
      if (qrCountdownTimer) clearInterval(qrCountdownTimer);
      qrCountdownTimer = setInterval(() => {
        if (!qr.value.expire_at) return;
        qr.value.countdown = Math.max(0, Math.ceil((qr.value.expire_at - Date.now()) / 1000));
      }, 1000);
    }

    async function startQrLogin() {
      stopQrPolling();
      qr.value = { token: '', qrcode: '', expire_at: 0, countdown: 0, status: 'loading', notice: '', loading: true };
      try {
        const data = await fetch('/api/account/login/qrcode', { method: 'POST' }).then(r => r.json());
        if (data?.success && data.qrcode) {
          qr.value = {
            token: data.token, qrcode: data.qrcode, expire_at: data.expire_at,
            countdown: Math.max(0, Math.ceil((data.expire_at - Date.now()) / 1000)),
            status: 'pending', notice: '', loading: false,
          };
          qrPollTimer = setInterval(pollQrLogin, 2000);
          startQrCountdown();
        } else {
          qr.value = { ...qr.value, status: 'error', notice: data?.notice || data?.error || '获取二维码失败', loading: false };
        }
      } catch (_) {
        qr.value = { ...qr.value, status: 'error', notice: '获取二维码网络异常，请重试', loading: false };
      }
    }

    // 官网二维码有效期仅约 60 秒：到期自动换一张新码，避免用户扫到过期码。
    async function refreshQrAuto() {
      stopQrPolling();
      await startQrLogin();
      if (qr.value.status === 'pending') qr.value.notice = '二维码已自动刷新，请尽快扫码';
    }

    async function pollQrLogin() {
      if (!qr.value.token || qr.value.status === 'confirmed') { stopQrPolling(); return; }
      // 本地到期且尚未扫码 → 自动刷新；已扫码时交给服务端判定，避免打断手机确认。
      if (qr.value.expire_at && Date.now() > qr.value.expire_at && qr.value.status !== 'scanned') {
        await refreshQrAuto();
        return;
      }
      try {
        const data = await fetch('/api/account/login/poll', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: qr.value.token }),
        }).then(r => r.json());
        if (data?.status === 'confirmed') {
          stopQrPolling();
          qr.value.status = 'confirmed';
          await loadAccountStatus();
          notify(`登录成功${data.user?.name ? '：' + data.user.name : ''}`);
          accountTab.value = 'history';
          loadAccountRecords('history');
        } else if (data?.status === 'expired') {
          await refreshQrAuto();
        } else if (data?.success === false) {
          stopQrPolling();
          qr.value.status = 'error';
          qr.value.notice = data.notice || '登录失败，请刷新二维码';
        } else {
          qr.value.status = data?.scanned ? 'scanned' : 'pending';
        }
      } catch (_) { /* 网络抖动时继续轮询 */ }
    }

    async function logoutAccount() {
      stopQrPolling();
      try { await fetch('/api/account/logout', { method: 'POST' }); } catch (_) {}
      account.value = { logged_in: false, user: null, expired: false, notice: '', storage_encrypted: account.value.storage_encrypted };
      qr.value = { token: '', qrcode: '', expire_at: 0, countdown: 0, status: 'idle', notice: '', loading: false };
      for (const key of Object.keys(accountRecords.value)) accountRecords.value[key] = emptyRecordSlot();
      reservedIds.value = new Set();
      accountTab.value = 'login';
      notify('已退出红果账号');
    }

    function openAccountModal(tab) {
      showAppMenu.value = false;
      showAccountModal.value = true;
      loadAccountStatus();
      switchAccountTab(tab || 'login');
      nextTick(() => document.querySelector('.account-modal')?.focus?.());
    }

    function closeAccountModal() {
      showAccountModal.value = false;
      stopQrPolling();
      keepPlayerFocus();
    }

    function onAccountModalKeydown(e) {
      if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); closeAccountModal(); }
    }

    function switchAccountTab(tab) {
      accountTab.value = tab;
      if (tab === 'login') {
        if (!account.value.logged_in && qr.value.status === 'idle') startQrLogin();
        return;
      }
      if (!account.value.logged_in) {
        accountTab.value = 'login';
        if (qr.value.status === 'idle') startQrLogin();
        return;
      }
      loadAccountRecords(tab);
    }

    // 红果记录分页：上游不认 offset，续拉用 before 时间戳游标；页长尽量大，减少往返。
    const RECORD_PAGE_SIZE = 200;
    // options.append：红果记录滚动分页续拉（游标续拉，条目去重后追加）。
    async function loadAccountRecords(kind, options = {}) {
      const slot = accountRecords.value[kind];
      if (!slot || slot.loading || slot.loadingMore || slot.saving) return;
      const append = options.append === true && kind === 'history';
      if (append && !slot.hasMore) return;
      if (append) slot.loadingMore = true; else slot.loading = true;
      slot.notice = '';
      try {
        const query = kind === 'history'
          ? `?limit=${RECORD_PAGE_SIZE}${append && slot.nextCursor ? `&before=${slot.nextCursor}` : ''}`
          : '';
        const data = await apiFetch(`/api/account/${kind}${query}`).then(r => r.json());
        if (slot !== accountRecords.value[kind]) return;
        if (data?.success) {
          const incoming = Array.isArray(data.items) ? data.items : [];
          if (append) {
            const seen = new Set(slot.items.map(item => `${item.series_id}:${item.vid || ''}`));
            const fresh = incoming.filter(item => !seen.has(`${item.series_id}:${item.vid || ''}`));
            slot.items = slot.items.concat(fresh);
            // 上游若忽略游标（重复返回同一页），没有新条目就停止翻页，避免死循环。
            slot.hasMore = data.has_more === true && fresh.length > 0;
          } else {
            slot.items = incoming;
            slot.hasMore = data.has_more === true;
          }
          const nextCursor = Number(data.next_cursor);
          slot.nextCursor = Number.isFinite(nextCursor) && nextCursor > 0 ? nextCursor : 0;
          slot.notice = data.notice || '';
          if (kind === 'reserves') {
            reservedIds.value = new Set(slot.items.map(i => i.series_id).filter(Boolean));
            // 当前 sub-tab 为空而另一类有数据时，自动切到有数据的一类
            const upcomingCount = slot.items.filter(i => i.upcoming).length;
            const onlineCount = slot.items.length - upcomingCount;
            if (reserveSubTab.value === 'upcoming' && !upcomingCount && onlineCount) reserveSubTab.value = 'online';
            else if (reserveSubTab.value === 'online' && !onlineCount && upcomingCount) reserveSubTab.value = 'upcoming';
          }
        } else {
          if (!append && kind !== 'favorites') slot.items = [];
          slot.hasMore = false;
          slot.notice = data?.notice || data?.error || '加载失败';
          if (data?.need_login) await loadAccountStatus();
        }
        slot.loaded = !['favorites', 'reserves'].includes(kind) || Boolean(data?.success);
      } catch (_) {
        if (kind === 'favorites' || kind === 'reserves') slot.loaded = false;
        slot.notice = '网络异常，加载失败';
      } finally {
        slot.loading = false;
        slot.loadingMore = false;
      }
    }

    // 滚动到底部附近时续拉下一页红果记录（仅主页面「红果记录」标签生效）。
    function loadMoreHistory() {
      if (cloudRecordKind.value !== 'history') return;
      loadAccountRecords('history', { append: true });
    }
    function handleWindowScroll() {
      if (viewMode.value !== 'catalog' || cloudRecordKind.value !== 'history') return;
      const slot = accountRecords.value.history;
      if (!slot || slot.loading || slot.loadingMore || !slot.hasMore) return;
      const doc = document.documentElement;
      const scrolled = (window.scrollY || doc.scrollTop || 0) + (window.innerHeight || doc.clientHeight || 0);
      if (scrolled >= (doc.scrollHeight || 0) - 320) loadMoreHistory();
    }

    // 预约记录用同一排的 sub-tab 切换"未上线/已上线"；其余标签直接展示全部。
    const reserveSubTab = ref('upcoming'); // 'upcoming' | 'online'
    const reserveSubTabs = computed(() => {
      const items = accountRecords.value.reserves?.items || [];
      return [
        { key: 'upcoming', label: '未上线', count: items.filter(i => i.upcoming).length },
        { key: 'online', label: '已上线', count: items.filter(i => !i.upcoming).length },
      ];
    });
    // 「红果记录」顶部的剧名筛选：纯本地过滤，不发请求。
    const recordKeyword = ref('');
    const visibleRecordItems = computed(() => {
      const kind = cloudRecordKind.value;
      let items = accountRecords.value[kind]?.items || [];
      if (kind === 'reserves') {
        return reserveSubTab.value === 'upcoming' ? items.filter(i => i.upcoming) : items.filter(i => !i.upcoming);
      }
      if (kind === 'history') {
        const keyword = recordKeyword.value.trim().toLowerCase();
        if (keyword) items = items.filter(item => String(item.title || '').toLowerCase().includes(keyword));
      }
      return items;
    });
    function switchReserveSubTab(key) { reserveSubTab.value = key; }

    // 主页面云端记录标签：映射到账号记录类别，复用记录列表渲染（accountTab 同步设为该类别）。
    const CLOUD_TAB_KIND = { 'cloud-history': 'history', 'cloud-likes': 'likes', 'cloud-favorites': 'favorites', 'cloud-reserves': 'reserves' };
    const cloudRecordKind = computed(() => CLOUD_TAB_KIND[currentTab.value] || '');
    const isCloudTab = computed(() => !!cloudRecordKind.value);
    const accountKey = computed(() => account.value.logged_in ? String(account.value.user?.user_id || '') : null);
    watch(accountKey, key => {
      // 替换记录对象，隔离旧账号仍在途的读写请求。
      accountRecords.value.favorites = emptyRecordSlot();
      if (key !== null && cloudRecordKind.value) loadAccountRecords(cloudRecordKind.value);
    });
    watch([accountKey, currentTab, viewMode], () => {
      clearPendingUncollect();
      const showingCards = !isCloudTab.value && !['recommend', 'downloads'].includes(currentTab.value);
      if (account.value.logged_in && (showingCards || viewMode.value === 'theater') && !accountRecords.value.favorites.loaded) {
        loadAccountRecords('favorites');
      }
    });

    // 预约/点赞/收藏记录本身不含观看进度（只有预约记录更只有剧集信息），
    // 回查账号云端播放记录里同一部剧的进度，用于续播。
    async function findCloudProgress(seriesId) {
      if (!account.value.logged_in) return null;
      const sid = String(seriesId);
      const pick = () => (accountRecords.value.history?.items || [])
        .find(i => String(i.series_id) === sid && Number(i.episode_index) > 0) || null;
      const cached = pick();
      if (cached || accountRecords.value.history?.loaded) return cached;
      await loadAccountRecords('history');
      return pick();
    }

    async function playFromCloudRecord(item) {
      if (!item?.series_id) return;
      closeAccountModal();
      // 记录里没有集数时（预约菜单等），按云端播放记录的上次进度续播
      const progress = item.episode_index ? item : (await findCloudProgress(item.series_id)) || item;
      const episodeIndex = Number(progress.episode_index) || 0;
      const resumeSec = Math.floor((progress.position_ms || 0) / 1000);
      await openTheater(
        { series_id: item.series_id, series_title: item.title || '', cover: item.cover || '' },
        { episodeIndex, resumeSec }
      );
    }

    // ── 相关作品与预约下一季（挂在"系列全季"弹窗） ──
    // 系列全季与相关作品共用同一份官方相关作品接口数据（按 seriesId 缓存），
    // 避免搜索匹配结果与官方列表不一致。
    async function fetchRelatedWorksData(seriesId, options = {}) {
      const id = String(seriesId || '');
      if (!id) return { success: false, items: [], notice: '剧集编号无效', self_online_at: 0 };
      if (options.force !== true && relatedWorksCache.has(id)) {
        return relatedWorksCache.get(id);
      }
      let result;
      try {
        const data = await fetch(`/api/series/${encodeURIComponent(id)}/related`).then(r => r.json());
        if (data?.success) {
          result = {
            success: true,
            items: Array.isArray(data.items) ? data.items : [],
            notice: data.notice || '',
            self_online_at: Number(data.self_online_at) || 0,
          };
        } else {
          result = { success: false, items: [], notice: data?.notice || '相关作品加载失败', self_online_at: 0 };
        }
      } catch (_) {
        result = { success: false, items: [], notice: '相关作品网络异常', self_online_at: 0 };
      }
      if (result.success) relatedWorksCache.set(id, result);
      return result;
    }

    async function loadRelatedWorks(options) {
      const seriesId = listSeasonsTarget.value?.id || activeSeries.value?.series_id;
      if (!seriesId || relatedWorksLoading.value) return;
      const force = options === true || options?.force === true;
      const request = ++relatedWorksRequest;
      relatedWorksLoading.value = true;
      relatedWorksNotice.value = '';
      try {
        const data = await fetchRelatedWorksData(seriesId, { force });
        if (request !== relatedWorksRequest) return;
        relatedWorks.value = data.items.slice();
        relatedWorksNotice.value = data.notice || '';
        if (listSeasonsTarget.value) {
          if (account.value.logged_in && data.items.some(work => work.upcoming) &&
              (force || !accountRecords.value.reserves.loaded)) loadAccountRecords('reserves');
        } else if (data.success && activeSeries.value?.series_id === seriesId) {
          syncSeasonsFromRelatedWorks(data.items, data.self_online_at);
        }
      } finally {
        if (request === relatedWorksRequest) relatedWorksLoading.value = false;
      }
    }

    async function loadReservedIds() {
      if (!account.value.logged_in) return;
      try {
        const data = await fetch('/api/account/reserves').then(r => r.json());
        if (data?.success) {
          reservedIds.value = new Set(data.items.map(i => i.series_id).filter(Boolean));
          accountRecords.value.reserves.items = data.items;
          accountRecords.value.reserves.notice = data.notice || '';
          accountRecords.value.reserves.loaded = true;
        }
      } catch (_) {}
    }

    // 两段式确认：第一次点击变为"确认预约？"，5 秒内再点一次才真正提交（写操作）。
    function askReserve(item) {
      if (!account.value.logged_in) { notify('请先扫码登录红果账号'); openAccountModal('login'); return; }
      if (reservedIds.value.has(item.series_id) || reservingId.value) return;
      if (pendingReserveId.value === item.series_id) { confirmReserve(item); return; }
      pendingReserveId.value = item.series_id;
      clearTimeout(pendingReserveTimer);
      pendingReserveTimer = setTimeout(() => { pendingReserveId.value = ''; }, 5000);
    }

    async function confirmReserve(item) {
      clearTimeout(pendingReserveTimer);
      pendingReserveId.value = '';
      reservingId.value = item.series_id;
      try {
        const data = await fetch('/api/account/reserve', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ series_id: item.series_id }),
        }).then(r => r.json());
        if (data?.success) {
          reservedIds.value = new Set([...reservedIds.value, item.series_id]);
          notify(data.notice || '预约已提交');
          loadAccountRecords('reserves');
        } else {
          notify(data?.notice || data?.error || '预约失败');
          if (data?.need_login) openAccountModal('login');
        }
      } catch (_) {
        notify('预约网络异常，请重试');
      } finally {
        reservingId.value = '';
      }
    }

    function formatRecordTime(ms) {
      if (!ms) return '';
      const d = new Date(ms);
      if (Number.isNaN(d.getTime())) return '';
      const now = new Date();
      const pad = n => String(n).padStart(2, '0');
      const date = `${d.getFullYear() === now.getFullYear() ? '' : d.getFullYear() + '/'}${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
      return `${date} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    function recordProgressText(item) {
      if (!item.duration_ms || !item.position_ms) return '';
      const pct = Math.min(100, Math.round(item.position_ms / item.duration_ms * 100));
      return `看到 ${pct}%`;
    }

    function formatOnlineDate(ms) {
      const num = Number(ms);
      if (!Number.isFinite(num) || num <= 0) return '';
      const d = new Date(num);
      if (Number.isNaN(d.getTime())) return '';
      const pad = n => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    }

    function openAboutModal() {
      showAppMenu.value = false;
      showAboutModal.value = true;
      fetch('/api/system/version').then(res => {
        if (!res.ok) throw new Error('version unavailable');
        return res.json();
      }).then(data => { appVersion.value = typeof data.version === 'string' ? data.version : ''; }).catch(() => { appVersion.value = ''; });
      fetchDeviceInfo();
    }

    function closeAboutModal() {
      showAboutModal.value = false;
    }

    function openShortcutsModal() {
      showAppMenu.value = false;
      showShortcutsModal.value = true;
    }

    function closeShortcutsModal() {
      showShortcutsModal.value = false;
    }

    async function openLogDir() {
      showAppMenu.value = false;
      try {
        const response = await fetch('/api/system/open-log-dir', { method: 'POST' });
        const res = await response.json();
        if (res?.success) {
          notify('已打开系统日志目录');
        } else {
          notify(res?.error || '未能打开日志目录');
        }
      } catch (e) {
        notify('打开日志目录失败');
      }
    }

    async function openLogFile() {
      showAppMenu.value = false;
      try {
        const response = await fetch('/api/system/open-log-file', { method: 'POST' });
        const res = await response.json();
        if (res?.success) {
          notify('已打开当前运行日志');
        } else {
          notify(res?.error || '未能打开运行日志');
        }
      } catch (e) {
        notify('打开运行日志失败');
      }
    }

    function openGithubRepo() {
      showAppMenu.value = false;
      window.open('https://github.com/guoguo996/hongguo-open-player', '_blank');
    }

    function setControlsHidden(hidden) {
      // 连播/切集期间禁止把控制条显示出来（pause/play 事件时序会让它闪一下）。
      if (!hidden && (controlsSuppressed() || continuityGuardActive())) {
        if (typeof document !== 'undefined' && document.body?.classList) {
          document.body.classList.toggle('hide-cursor', Boolean(isFullscreen.value));
        }
        return;
      }
      isControlsHidden.value = hidden;
      if (typeof document !== 'undefined' && document.body?.classList) {
        document.body.classList.toggle('hide-cursor', Boolean(hidden && isFullscreen.value));
      }
    }

    function handleWindowMouseMove() {
      releaseControlsSuppression();
      disarmContinuityGuard();
      if (isControlsHidden.value && (isFullscreen.value || viewMode.value === 'theater')) {
        resetControlsTimer();
      }
    }

    function clearControlsTimer() {
      clearTimeout(controlsHideTimer);
    }

    function resetControlsTimer() {
      if (isControlsHidden.value) {
        setControlsHidden(false);
      }
      clearTimeout(controlsHideTimer);
      if (idleControlsHideActive()) {
        controlsHideTimer = setTimeout(() => {
          if (idleControlsHideActive()) {
            setControlsHidden(true);
          }
        }, 2500);
      }
    }
    function previewSeek(event) {
      const rect = event.currentTarget.getBoundingClientRect();
      const fraction = rect.width ? Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) : 0;
      previewPercent.value = fraction * 100;
      previewTime.value = fraction * duration.value;
      showPreview.value = true;
    }
    function seekFromSlider(event) {
      if (!videoEl.value || !Number.isFinite(duration.value) || duration.value <= 0) return;
      const target = Math.max(0, Math.min(duration.value, Number(event.target.value)));
      videoEl.value.currentTime = target;
      currentTime.value = target;
      danmakuEngine?.seek?.();
    }
    function startScrubbing(event) {
      isScrubbing.value = true;
      setControlsHidden(false);
      clearTimeout(controlsHideTimer);
      event.target.setPointerCapture?.(event.pointerId);
    }
    function finishScrubbing(event) {
      isScrubbing.value = false;
      showPreview.value = false;
      saveProgressNow();
      event?.target?.blur?.();
      keepPlayerFocus();
      danmakuEngine?.seek?.();
      resetControlsTimer();
    }
    function notify(message) {
      toastText.value = message;
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { toastText.value = ''; }, 4000);
    }
    function showOSD(message) {
      osdMessage.value = message;
      clearTimeout(osdTimer);
      osdTimer = setTimeout(() => { osdMessage.value = ''; }, 1000);
    }
    function fullscreenChanged() {
      const active = Boolean(typeof document !== 'undefined' && document.fullscreenElement);
      isFullscreen.value = active;
      if (!active) {
        fullscreenExitAt = Date.now();
        setControlsHidden(false);
        clearTimeout(controlsHideTimer);
      } else {
        resetControlsTimer();
      }
    }
    function reportClientLog(level, message, extra) {
      try {
        fetch('/api/client-log', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ level, tag: 'ClientPlayer', message, extra })
        }).catch(() => {});
      } catch (_) {}
    }

    // 当前选集分组
    const currentGroup = ref({ start: 1, end: 60 });
    const streamRefreshTick = ref(0);
    let bytevc2Session = null;
    let bytevc2Fallback = null;
    let bytevc2FallbackActive = false;

    function probeHevcSupportSync() {
      try {
        const probe = document?.createElement?.('video');
        if (!probe || typeof probe.canPlayType !== 'function') return true;
        return Boolean(
          probe.canPlayType('video/mp4; codecs="hvc1.1.6.L120.90"') ||
          probe.canPlayType('video/mp4; codecs="hev1.1.6.L120.90"')
        );
      } catch (_) {
        return true;
      }
    }

    const hevcSupported = ref(probeHevcSupportSync());
    let runtimeHevcFallbackTriggered = false;

    if (hevcSupported.value && typeof navigator !== 'undefined' && typeof navigator.mediaCapabilities?.decodingInfo === 'function') {
      navigator.mediaCapabilities.decodingInfo({
        type: 'file',
        video: {
          contentType: 'video/mp4; codecs="hvc1.1.6.L120.90"',
          width: 1080,
          height: 1920,
          bitrate: 400000,
          framerate: 30
        }
      }).then(info => {
        if (info && info.supported === false) {
          hevcSupported.value = false;
        }
      }).catch(() => {});
    }

    // 当前播放直链 (通过本地边下边解代理)
    // 本地直连播放：播放已下载集数时置为该集 vid_index，currentStreamUrl 改指
    // 本地文件路由；切到非已下载集（手动或自动连播）时自动回退流式通道。
    const localPlaybackIndex = ref(null);
    // 按数组下标定位相邻分集：上游 vid_index 不保证连续（App 通道直接用上游值，
    // 离线兜底清单也可能不从 1 开始），用 vid_index ± 1 找相邻集会找不到，
    // 表现为播完不自动连播、上一集/下一集按钮不可点。
    function episodeAtOffset(offset, fromIndex = activeEpisodeIndex.value) {
      const list = activeEpisodes.value;
      const index = list.findIndex(e => e.vid_index === fromIndex);
      if (index < 0) return null;
      return list[index + offset] || null;
    }
    const hasPrevEpisode = computed(() => Boolean(episodeAtOffset(-1)));
    const hasNextEpisode = computed(() => Boolean(episodeAtOffset(1)));
    const currentStreamUrl = computed(() => {
      const ep = activeEpisodes.value.find(e => e.vid_index === activeEpisodeIndex.value);
      if (!ep || !ep.vid) return '';
      if (localPlaybackIndex.value === activeEpisodeIndex.value) {
        return `/api/downloads/file/${encodeURIComponent(activeSeries.value?.series_id || '')}/${activeEpisodeIndex.value}`;
      }
      // 计算后续分集便于服务端批量拉取与无感预加载
      const nextEp1 = episodeAtOffset(1);
      const nextEp2 = episodeAtOffset(2);
      const nextEp3 = episodeAtOffset(3);
      const nextList = [nextEp1?.vid, nextEp2?.vid, nextEp3?.vid].filter(Boolean);
      const params = [];
      if (window.Bytevc2Stream?.supported()) params.push('mse=1');
      if (!hevcSupported.value) params.push('hevc=0');
      if (videoQuality.value && videoQuality.value !== 'auto') params.push(`quality=${videoQuality.value}`);
      if (nextEp1?.vid) params.push(`next_vid=${encodeURIComponent(nextEp1.vid)}`);
      if (nextList.length > 1) params.push(`next_vids=${encodeURIComponent(nextList.join(','))}`);
      if (streamRefreshTick.value > 0) params.push(`refresh=${streamRefreshTick.value}`);
      return `/api/stream/${ep.vid}${params.length ? '?' + params.join('&') : ''}`;
    });

    const playedPercent = computed(() => {
      if (!duration.value || duration.value <= 0) return 0;
      return Math.min(100, (currentTime.value / duration.value) * 100);
    });

    // 分集分组：网格 5 列 × 最多 12 行，每组最多 60 集
    const episodeGroups = computed(() => {
      const total = activeEpisodes.value.length;
      if (total === 0) return [];
      const groups = [];
      const size = 60;
      for (let i = 1; i <= total; i += size) {
        groups.push({
          start: i,
          end: Math.min(i + size - 1, total)
        });
      }
      return groups;
    });

    // 当前分组下的集数列表
    const currentGroupEpisodes = computed(() => {
      const { start, end } = currentGroup.value;
      return activeEpisodes.value.filter(e => e.vid_index >= start && e.vid_index <= end);
    });

    // ================= 目录与数据获取 =================

    function changeCatalogFilters(sort, genre) {
      if (!sortableCatalog.value) return;
      catalogSort.value = sort;
      catalogGenre.value = genre;
      currentPage.value = 1;
      window.scrollTo?.(0, 0);
      return loadCatalog();
    }

    async function loadCatalog() {
      const request = ++catalogRequest;
      loadingCatalog.value = true;
      catalogError.value = null;
      try {
        const tab = currentTab.value;
        let url;
        if (submittedKeyword) {
          url = `/api/search?keyword=${encodeURIComponent(submittedKeyword)}&page=${currentPage.value}`;
        } else if (tab === 'history') {
          url = `/api/${tab}`;
        } else {
          url = `/api/catalog?category=${tab}&page=${currentPage.value}`;
          if (sortableCatalog.value) {
            if (catalogSort.value !== 'hot_score') url += `&sort=${encodeURIComponent(catalogSort.value)}`;
            if (catalogGenre.value) url += `&genre=${encodeURIComponent(catalogGenre.value)}`;
          }
        }
        const response = await fetch(url);
        if (!response.ok) throw new Error(`加载失败 (${response.status})`);
        const data = await response.json();
        if (request !== catalogRequest) return;
        if (Array.isArray(data)) {
          currentDramas.value = data.map(item => ({ ...item, watched_index: item.episode_index }));
          hasMore.value = false;
        } else {
          if (data.error || data.success === false) throw new Error(data.error || '加载失败');
          currentDramas.value = data.results || [];
          if (sortableCatalog.value && Array.isArray(data.genres)) catalogGenres.value = data.genres;
          hasMore.value = !!data.hasMore;
        }
      } catch (err) {
        if (request !== catalogRequest) return;
        console.error('加载短剧列表失败:', err);
        catalogError.value = err.message || '加载短剧列表失败，请重试';
        currentDramas.value = [];
        hasMore.value = false;
      } finally {
        if (request === catalogRequest) loadingCatalog.value = false;
      }
    }

    // 首页推荐：每次拉一部未看过的推荐剧；按钮与滚轮均触发换一个。
    async function loadRecommend(options = {}) {
      const request = ++recommendRequest;
      loadingRecommend.value = true;
      recommendError.value = '';
      try {
        const response = await fetch('/api/recommend/next');
        if (!response.ok) throw new Error(`加载失败 (${response.status})`);
        const data = await response.json();
        if (request !== recommendRequest) return;
        if (!data || data.success === false || !data.item) throw new Error(data?.error || '推荐加载失败');
        recommendItem.value = data.item;
        // 剧场内（滚轮/换一个）：换一部并直接播放；推荐页内：红果式嵌入预览播放器。
        // 启动后第一部剧不自动取流，展示封面待点击；用户点过一次后恢复红果式自动预览。
        if (viewMode.value === 'theater') await openTheater(data.item);
        else if (!recommendAutoStarted) beginRecommendIdle(data.item);
        else await startRecommendPreview(data.item, request);
      } catch (err) {
        if (request !== recommendRequest) return;
        console.error('加载推荐失败:', err);
        recommendError.value = err.message || '推荐加载失败，请重试';
      } finally {
        if (request === recommendRequest) loadingRecommend.value = false;
      }
    }

    // 启动首屏待播：停旧会话、清空预览，仅展示封面；点击封面后由 toggleRecommendPlay 启动预览
    function beginRecommendIdle(item) {
      stopRecommendBytevc2();
      recommendItem.value = item;
      recommendStreamUrl.value = '';
      recommendDetail.value = null;
      recommendPlaying.value = false;
      recommendBuffering.value = false;
      recommendEpIndex.value = 1;
      recommendIdle.value = true;
    }

    // 推荐页内嵌预览：取第一集直链播放；集播完自动连下一集；「观看完整视频」进剧场。
    async function startRecommendPreview(item, request) {
      recommendIdle.value = false;
      recommendAutoStarted = true;
      stopRecommendBytevc2(); // 换剧前停掉旧流式会话
      recommendStreamUrl.value = '';
      recommendDetail.value = null;
      recommendPlaying.value = false;
      recommendBuffering.value = true;
      try {
        const detail = await fetch(`/api/series/${encodeURIComponent(item.series_id)}`).then(r => r.json());
        if (request !== recommendRequest) return;
        if (!detail || !Array.isArray(detail.episodes) || !detail.episodes.length) {
          throw new Error(detail?.error || '获取该剧分集失败');
        }
        recommendDetail.value = detail;
        recommendEpIndex.value = detail.episodes[0].vid_index;
        recommendPreviewRetries = 0; // 新剧重置重试计数
        const params = [];
        // 与剧场一致走 ByteVC2 分片流式（mse=1）：边转码边播首帧秒开；
        // 直链必须等「全集解密+转码」完成（实测 20~30 秒）才返回首字节。
        if (window.Bytevc2Stream?.supported()) params.push('mse=1');
        if (!hevcSupported.value) params.push('hevc=0');
        recommendStreamUrl.value = `/api/stream/${detail.episodes[0].vid}${params.length ? '?' + params.join('&') : ''}`;
      } catch (err) {
        if (request !== recommendRequest) return;
        console.error('推荐预览加载失败:', err);
        recommendError.value = err.message || '推荐预览加载失败';
        recommendBuffering.value = false;
      }
    }

    function toggleRecommendPlay() {
      if (recommendIdle.value) {
        if (!recommendItem.value) return;
        startRecommendPreview(recommendItem.value, recommendRequest);
        return;
      }
      const video = recommendVideoEl.value;
      if (!video) return;
      if (video.paused) video.play().catch(() => {});
      else video.pause();
    }

    function onRecommendEnded() {
      const detail = recommendDetail.value;
      if (!detail) return;
      const next = detail.episodes.find(e => e.vid_index === recommendEpIndex.value + 1);
      if (!next) return;
      const params = [];
      if (window.Bytevc2Stream?.supported()) params.push('mse=1');
      if (!hevcSupported.value) params.push('hevc=0');
      recommendEpIndex.value = next.vid_index;
      recommendPreviewRetries = 0; // 新集重置重试计数
      recommendBuffering.value = true;
      stopRecommendBytevc2(); // 旧会话绑定的是将被替换的 video 元素，必须先停
      recommendStreamUrl.value = `/api/stream/${next.vid}${params.length ? '?' + params.join('&') : ''}`;
    }

    // 预览 ByteVC2 会话与剧场共用同一组变量（预览与剧场不会同时播放）：
    // 进剧场 / 换剧 / 换集时必须先停旧会话，否则剧场的错误处理会误走 fallback。
    function stopRecommendBytevc2() {
      bytevc2Session?.stop();
      bytevc2Session = null;
      bytevc2Fallback = null;
      bytevc2FallbackActive = false;
    }

    // 预览 video error：mse=1 时 error 是预期流程——探测 ByteVC2 元数据并启动
    // 分片流式会话（首帧秒开）；其他失败（503 槽位过载等）自动重试最多 2 次。
    let recommendPreviewRetries = 0;
    async function onRecommendPreviewError() {
      const video = recommendVideoEl.value;
      const streamUrl = recommendStreamUrl.value;
      if (!video || !streamUrl) return;
      recommendBuffering.value = true;
      try {
        const probe = await fetch(streamUrl, { headers: { Range: 'bytes=0-0' } });
        const errData = await probe.json().catch(() => null);
        if (recommendStreamUrl.value !== streamUrl) return;
        if (errData?.code === 'BYTEVC2_PROGRESSIVE' && window.Bytevc2Stream?.supported() && Number(errData.duration) > 0) {
          bytevc2Fallback = (error) => {
            if (video !== recommendVideoEl.value || recommendStreamUrl.value !== streamUrl) return;
            reportClientLog('WARN', `预览 ByteVC2 分片播放失败，回退至完整转换：${error?.message || error || '未知错误'}`);
            bytevc2Session?.stop();
            bytevc2Session = null;
            bytevc2Fallback = null;
            bytevc2FallbackActive = true;
            video.src = streamUrl.replace(/([?&])mse=1(?=&|$)/, '$1mse=buffered');
            video.load();
            video.play().catch(() => {});
          };
          bytevc2Session?.stop();
          bytevc2Session = window.Bytevc2Stream.start(
            video,
            streamUrl.replace(/([?&])mse=1(?=&|$)/, '$1mse=stream'),
            Number(errData.duration),
            bytevc2Fallback,
          );
          video.play().catch(() => {});
          return;
        }
      } catch (_) { /* 探测失败走下方重试 */ }
      recommendBuffering.value = false;
      if (video && recommendStreamUrl.value && recommendPreviewRetries < 2) {
        recommendPreviewRetries++;
        recommendBuffering.value = true;
        setTimeout(() => {
          if (!recommendStreamUrl.value || !recommendVideoEl.value) return;
          recommendVideoEl.value.load();
          recommendVideoEl.value.play().catch(() => {});
        }, 1200);
        return;
      }
      recommendError.value = '预览播放失败，可点「换一个」换一部';
    }

    // 「观看完整视频」：进入剧场，从当前预览集开始
    function watchRecommendFull() {
      const epIndex = recommendEpIndex.value || 1;
      stopRecommendBytevc2(); // 预览会话绑定的是预览 video 元素，进剧场前必须停
      openTheater(recommendItem.value, { episodeIndex: epIndex });
    }

    // 滚轮换一个：节流避免连续滚动触发过多请求；仅在推荐视图且非加载中时生效。
    function onRecommendWheel(event) {
      if (currentTab.value !== 'recommend' || viewMode.value !== 'catalog') return;
      if (loadingRecommend.value) return;
      const now = Date.now();
      if (now - lastRecommendWheelAt < 600) return;
      if (Math.abs(event.deltaY) < 10) return;
      lastRecommendWheelAt = now;
      loadRecommend();
    }

    function loadSearchHistory() {
      const revision = searchHistoryRevision;
      searchHistoryQueue = searchHistoryQueue.then(async () => {
        const response = await fetch('/api/search-history');
        if (!response.ok) throw new Error('搜索历史读取失败');
        const data = await response.json();
        if (revision === searchHistoryRevision && Array.isArray(data)) searchHistory.value = data;
      }).catch(() => {});
    }

    function updateSearchHistory(action, keyword = '') {
      if (action !== 'clear' && (!keyword || keyword.length > 200)) return;
      const revision = ++searchHistoryRevision;
      const rest = searchHistory.value.filter(item => item !== keyword);
      searchHistory.value = action === 'clear' ? [] : action === 'add' ? [keyword, ...rest].slice(0, 10) : rest;
      searchHistoryQueue = searchHistoryQueue.then(async () => {
        const response = await fetch('/api/search-history', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, keyword })
        });
        if (!response.ok) throw new Error('搜索历史保存失败');
        const data = await response.json();
        if (revision === searchHistoryRevision && Array.isArray(data)) searchHistory.value = data;
      }).catch(() => { notify('搜索历史保存失败'); });
    }

    function selectSearchHistory(keyword) {
      searchKeyword.value = keyword;
      handleSearch();
    }

    function onSearchFocusOut(event) {
      if (!event.currentTarget.contains(event.relatedTarget)) showSearchHistory.value = false;
    }

    async function handleSearch() {
      if (!searchKeyword.value.trim()) return;
      catalogGenre.value = '';
      catalogGenres.value = [];
      submittedKeyword = searchKeyword.value.trim();
      showSearchHistory.value = false;
      updateSearchHistory('add', submittedKeyword);
      currentTab.value = 'search';
      currentPage.value = 1;
      catalogError.value = null;
      leaveTheater();
      return loadCatalog();
    }

    function quickSearch(tag) {
      searchKeyword.value = tag;
      handleSearch();
    }

    function switchTab(tab) {
      catalogGenre.value = '';
      catalogGenres.value = [];
      currentTab.value = tab;
      catalogError.value = null;
      leaveTheater();
      searchKeyword.value = '';
      submittedKeyword = '';
      recordKeyword.value = '';
      if (CLOUD_TAB_KIND[tab]) {
        // 云端记录标签：不走目录加载，直接拉对应账号记录（未登录时主区域显示登录门槛）。
        const kind = CLOUD_TAB_KIND[tab];
        if (account.value.logged_in) loadAccountRecords(kind);
      } else if (tab === 'downloads') {
        // 下载列表标签：拉任务快照并开启轮询
        refreshDownloadJobs();
        ensureDownloadPolling();
      } else if (tab === 'recommend') {
        loadRecommend();
      } else {
        currentPage.value = 1;
        loadCatalog();
      }
    }

    function changePage(delta) {
      currentPage.value = Math.max(1, currentPage.value + delta);
      return loadCatalog();
    }

    function goHome() {
      switchTab('recommend');
    }

    let lastFocusedBeforeDramaModal = null;

    // 弹窗内当前季的评分/评价：目录列表项常缺 social_info，打开或切季时从详情接口补拉
    const detailSocialInfo = ref(null);
    let detailSocialRequest = 0;
    async function loadDetailSocial() {
      const seriesId = String(activeSeries.value?.series_id || '');
      if (!/^\d{6,30}$/.test(seriesId)) { detailSocialInfo.value = null; return; }
      const request = ++detailSocialRequest;
      detailSocialInfo.value = null;
      try {
        const data = await fetch(`/api/series/${encodeURIComponent(seriesId)}`).then(r => r.json());
        if (request !== detailSocialRequest || String(activeSeries.value?.series_id || '') !== seriesId) return;
        detailSocialInfo.value = data?.social_info || null;
      } catch (_) { /* 评分非关键数据，静默失败 */ }
    }
    watch(() => [showDramaDetailModal.value, activeSeries.value?.series_id], ([open]) => { if (open) { loadDetailSocial(); loadSeriesComments(); } });
    // 优先用补拉的详情数据，目录自带 social_info 时兜底
    const detailSocialRating = computed(() => Number(detailSocialInfo.value?.rating) || Number(activeSeries.value?.social_info?.rating) || null);
    const detailSocialCount = computed(() => String(detailSocialInfo.value?.rating_count || activeSeries.value?.social_info?.rating_count || ''));

    // 弹窗内剧评（整季整体评论，与分集评论不同接口：/api/series-comments）
    const seriesComments = ref({ loading: false, items: [], total: 0, has_more: false, cursor: '', notice: '', key: '' });
    // 剧评独立弹窗：从详情弹窗入口点开后展示，不与详情其他内容混排
    const showSeriesCommentsModal = ref(false);
    let seriesCommentsRequest = 0;
    async function loadSeriesComments(force = false) {
      const seriesId = String(activeSeries.value?.series_id || '');
      if (!/^\d{6,30}$/.test(seriesId)) return;
      if (!force && seriesComments.value.key === seriesId && seriesComments.value.items.length) return;
      const request = ++seriesCommentsRequest;
      seriesComments.value = { loading: true, items: [], total: 0, has_more: false, cursor: '', notice: '', key: seriesId };
      try {
        const data = await fetch(`/api/series-comments/${encodeURIComponent(seriesId)}`).then(r => r.json());
        if (request !== seriesCommentsRequest) return;
        seriesComments.value = {
          loading: false,
          items: Array.isArray(data.items) ? data.items : [],
          total: Number(data.total) || 0,
          has_more: Boolean(data.has_more),
          cursor: typeof data.cursor === 'string' ? data.cursor : '',
          notice: data.notice || (data.success ? '' : '剧评加载失败'),
          key: seriesId,
        };
      } catch (_) {
        if (request === seriesCommentsRequest) seriesComments.value = { ...seriesComments.value, loading: false, notice: '剧评加载失败' };
      }
    }
    async function loadMoreSeriesComments() {
      const seriesId = String(activeSeries.value?.series_id || '');
      if (!seriesId || seriesComments.value.loading || !seriesComments.value.has_more) return;
      const request = seriesCommentsRequest;
      seriesComments.value.loading = true;
      try {
        const data = await fetch(`/api/series-comments/${encodeURIComponent(seriesId)}?cursor=${encodeURIComponent(seriesComments.value.cursor)}`).then(r => r.json());
        if (request !== seriesCommentsRequest) return;
        const seen = new Set(seriesComments.value.items.map(item => item.comment_id));
        const fresh = (Array.isArray(data.items) ? data.items : []).filter(item => !seen.has(item.comment_id));
        seriesComments.value.items = seriesComments.value.items.concat(fresh);
        seriesComments.value.has_more = Boolean(data.has_more);
        seriesComments.value.cursor = typeof data.cursor === 'string' ? data.cursor : '';
        seriesComments.value.loading = false;
      } catch (_) {
        if (request === seriesCommentsRequest) seriesComments.value.loading = false;
      }
    }

    // 剧评独立弹窗开关：数据仍随详情打开时预取（入口按钮显示条数），点开后直接渲染
    function openSeriesCommentsModal() {
      showSeriesCommentsModal.value = true;
      loadSeriesComments();
      if (typeof nextTick === 'function') {
        nextTick(() => {
          document?.querySelector?.('.series-comments-modal')?.focus?.();
        });
      }
    }

    function closeSeriesCommentsModal() {
      showSeriesCommentsModal.value = false;
      keepPlayerFocus();
    }

    function onSeriesCommentsModalKeydown(e) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        closeSeriesCommentsModal();
      }
    }

    // 剧评回评：优先用剧评接口内嵌的 reply_list（零额外请求），缺失时走独立回评接口兜底
    async function toggleSeriesCommentReplies(item) {
      if (!item.reply_count) return;
      if (item.replies_open) { item.replies_open = false; return; }
      item.replies_open = true;
      if (item.replies_loaded || (Array.isArray(item.replies) && item.replies.length)) return;
      const seriesId = String(activeSeries.value?.series_id || '');
      item.replies_loading = true;
      item.replies_notice = '';
      try {
        const data = await fetch(`/api/series-comment-replies/${encodeURIComponent(seriesId)}/${encodeURIComponent(item.comment_id)}`).then(r => r.json());
        item.replies = Array.isArray(data.items) ? data.items : [];
        item.replies_has_more = Boolean(data.has_more);
        item.replies_cursor = typeof data.cursor === 'string' ? data.cursor : '';
        item.replies_notice = data.notice || (data.success ? '' : '回复加载失败');
      } catch (_) {
        item.replies_notice = '回复加载失败';
      }
      item.replies_loaded = true;
      item.replies_loading = false;
    }

    async function loadMoreSeriesCommentReplies(item) {
      if (!item.replies_has_more || item.replies_loading) return;
      const seriesId = String(activeSeries.value?.series_id || '');
      item.replies_loading = true;
      try {
        const data = await fetch(`/api/series-comment-replies/${encodeURIComponent(seriesId)}/${encodeURIComponent(item.comment_id)}?cursor=${encodeURIComponent(item.replies_cursor || '')}`).then(r => r.json());
        const seen = new Set((item.replies || []).map(r => r.comment_id));
        item.replies = (item.replies || []).concat((Array.isArray(data.items) ? data.items : []).filter(r => !seen.has(r.comment_id)));
        item.replies_has_more = Boolean(data.has_more);
        item.replies_cursor = typeof data.cursor === 'string' ? data.cursor : '';
        if (data.notice) item.replies_notice = data.notice;
      } catch (_) { /* 保留已加载内容，静默失败 */ }
      item.replies_loading = false;
    }

    function openDramaDetail() {
      if (!activeSeries.value) return;
      if (typeof document !== 'undefined') {
        lastFocusedBeforeDramaModal = document.activeElement;
      }
      showDramaDetailModal.value = true;
      if (typeof nextTick === 'function') {
        nextTick(() => {
          const closeBtn = document?.querySelector?.('.drama-modal .modal-close-btn');
          closeBtn?.focus?.();
        });
      }
    }

    function closeDramaDetail() {
      showDramaDetailModal.value = false;
      showSeriesCommentsModal.value = false;
      if (lastFocusedBeforeDramaModal && typeof lastFocusedBeforeDramaModal.focus === 'function') {
        try { lastFocusedBeforeDramaModal.focus(); } catch (_) {}
      }
      lastFocusedBeforeDramaModal = null;
    }

    function onDramaModalKeydown(e) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        closeDramaDetail();
        return;
      }
      if (e.key === 'Tab' && typeof document?.querySelector === 'function') {
        const modal = document.querySelector('.drama-modal');
        if (!modal) return;
        const focusables = Array.from(modal.querySelectorAll(
          'button:not([disabled]), [tabindex]:not([tabindex="-1"]), a[href], input:not([disabled])'
        )).filter(el => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || !modal.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last || !modal.contains(document.activeElement)) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    }

    async function copyToClipboard(text, successMsg) {
      if (!text) return false;
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text);
        } else if (typeof document !== 'undefined' && typeof document.createElement === 'function' && document.body) {
          const el = document.createElement('textarea');
          el.value = text;
          el.style.position = 'fixed';
          el.style.opacity = '0';
          document.body.appendChild(el);
          el.select();
          if (typeof document.execCommand === 'function') {
            document.execCommand('copy');
          }
          document.body.removeChild(el);
        }
        notify(successMsg || '已复制到剪贴板');
        return true;
      } catch (err) {
        console.warn('复制失败:', err);
        notify('复制失败，请手动选中文本复制');
        return false;
      }
    }

    async function copyDramaTitle() {
      const title = activeSeries.value?.series_title || '';
      if (!title) return;
      const ok = await copyToClipboard(title, `已复制剧名: 《${title}》`);
      if (ok) {
        titleCopied.value = true;
        clearTimeout(titleCopiedTimer);
        titleCopiedTimer = setTimeout(() => { titleCopied.value = false; }, 2000);
      }
    }

    const CHINESE_NUMS = {
      '零': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4,
      '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10
    };

    function parseChineseNumber(str) {
      if (!str) return null;
      str = String(str).trim();
      if (/^\d+$/.test(str)) return parseInt(str, 10);
      if (str.length === 1 && CHINESE_NUMS[str] !== undefined) return CHINESE_NUMS[str];
      if (str === '十') return 10;
      if (str.length === 2) {
        if (str[0] === '十' && CHINESE_NUMS[str[1]] !== undefined) return 10 + CHINESE_NUMS[str[1]];
        if (CHINESE_NUMS[str[0]] !== undefined && str[1] === '十') return CHINESE_NUMS[str[0]] * 10;
      }
      if (str.length === 3 && CHINESE_NUMS[str[0]] !== undefined && str[1] === '十' && CHINESE_NUMS[str[2]] !== undefined) {
        return CHINESE_NUMS[str[0]] * 10 + CHINESE_NUMS[str[2]];
      }
      return null;
    }

    const SEASON_PATTERNS = [
      /[（(【\s]*第\s*([0-9零一二两三四五六七八九十]+)\s*(?:季|部|期|辑)[）)】\s]*$/i,
      /[（(【\s]*([0-9零一二两三四五六七八九十]+)\s*(?:季|部|期|辑)[）)】\s]*$/i,
      /[（(【\s]*(?:Season|S)\s*([0-9]+)[）)】\s]*$/i,
      /[（(【]\s*([0-9]+)\s*[）)】]$/i
    ];

    function parseSeasonInfo(rawTitle) {
      if (!rawTitle || typeof rawTitle !== 'string') {
        return { baseTitle: '', seasonNum: 1, seasonLabel: '第1季', isExplicit: false };
      }
      const title = rawTitle.trim();
      for (const pattern of SEASON_PATTERNS) {
        const match = title.match(pattern);
        if (match) {
          const num = parseChineseNumber(match[1]);
          if (num && num > 0 && num <= 100) {
            const rawBase = title.slice(0, match.index).trim();
            const baseTitle = rawBase.replace(/[\s:：·_—\-]+$/, '').trim() || rawBase;
            if (baseTitle) {
              return { baseTitle, seasonNum: num, seasonLabel: `第${num}季`, isExplicit: true };
            }
          }
        }
      }
      const cleaned = title.replace(/[\s:：·_—\-]+$/, '').trim() || title;
      return { baseTitle: cleaned, seasonNum: 1, seasonLabel: '第1季', isExplicit: false };
    }

    function normalizeBaseTitle(title) {
      return (title || '')
        .trim()
        .toLowerCase()
        .replace(/[：:]/g, ':')
        .replace(/[，,]/g, ',')
        .replace(/[！!]/g, '!')
        .replace(/[？?]/g, '')
        .replace(/[“”"']/g, '')
        .replace(/\s+/g, '');
    }

    // 剧名末尾直接带数字（如「千橘砸途，结伴同行的时光4」）：官方接口不会返回当前剧的季标签，
    // 不识别会把第 4 季当成第 1 季，导致系列全季把当前剧排到最前面。
    function parseTrailingDigitSeason(rawTitle) {
      const title = String(rawTitle || '').trim();
      const match = title.match(/[（(【\s:：·_—\-]*([0-9]{1,3})[）)】\s]*$/);
      if (!match) return null;
      const num = parseChineseNumber(match[1]);
      if (!num || num < 1 || num > 100) return null;
      const rawBase = title.slice(0, match.index).trim();
      const baseTitle = rawBase.replace(/[\s:：·_—\-]+$/, '').trim();
      if (baseTitle.length < 2) return null;
      return { baseTitle, seasonNum: num, seasonLabel: `第${num}季`, isExplicit: true };
    }

    // 宽松版季解析：先按显式「第N季/部/期」解析，再识别末尾数字的季号。
    function parseSeasonInfoLoose(rawTitle) {
      const parsed = parseSeasonInfo(rawTitle);
      if (parsed.isExplicit) return parsed;
      return parseTrailingDigitSeason(rawTitle) || parsed;
    }

    function makeCurrentSeasonItem(series, onlineAt = 0) {
      const { seasonNum, seasonLabel, isExplicit } = parseSeasonInfoLoose(series.series_title);
      return {
        series_id: series.series_id,
        series_title: series.series_title,
        cover: series.cover,
        total: series.episodes?.length || series.total,
        social_info: series.social_info,
        tags: series.tags,
        seasonNum,
        seasonLabel,
        isExplicit,
        // 当前剧是正传季（季号来自剧名），参与季号插入排序
        hasApiSeason: true,
        online_at: Number(onlineAt) || 0
      };
    }

    function parseSeasonNumberFromLabel(label) {
      const match = String(label || '').match(/第\s*([0-9零一二两三四五六七八九十]+)\s*(?:季|部|期|辑)/);
      if (!match) return null;
      const num = parseChineseNumber(match[1]);
      return num && num > 0 && num <= 100 ? num : null;
    }

    // 相关作品接口条目 → 系列全季卡片结构，字段与弹窗列表一一对应（标题/封面/集数/季标签）。
    function relatedWorkToSeason(work) {
      const parsed = parseSeasonInfoLoose(work.title || '');
      let seasonNum = parsed.seasonNum;
      let isExplicit = parsed.isExplicit;
      const labelNum = parseSeasonNumberFromLabel(work.season_label);
      if (!isExplicit && labelNum) {
        seasonNum = labelNum;
        isExplicit = true;
      }
      return {
        series_id: work.series_id,
        series_title: work.title || '',
        cover: work.cover || '',
        total: Number(work.episode_count) || 0,
        social_info: work.social_info,
        tags: work.tags,
        seasonNum,
        seasonLabel: work.season_label || `第${seasonNum}季`,
        isExplicit,
        // 接口季标签带「第N季」才算正传季；「同IP」这类标签视为其它相关作品
        hasApiSeason: labelNum !== null,
        upcoming: Boolean(work.upcoming),
        disable_play: Boolean(work.disable_play),
        online_at: Number(work.online_at) || 0,
      };
    }

    function sortSeasons(result) {
      // 搜索兜底结果的排序：严格按季升序 1, 2, 3, ..., N
      result.sort((a, b) => {
        if (a.seasonNum !== b.seasonNum) return a.seasonNum - b.seasonNum;
        if (a.isExplicit && !b.isExplicit) return -1;
        if (!a.isExplicit && b.isExplicit) return 1;
        return (b.total || 0) - (a.total || 0);
      });
      return result;
    }

    // 系列全季完全沿用「相关作品」接口的返回顺序（弹窗显示的就是这份顺序），
    // 只把当前播放的剧按季号插入到它在季序列中的位置；之前用剧名主体分组再排序，
    // 遇到「重生2004…」与「风起2004…」这类前缀不同但同属一系列的剧会被拆散重排。
    function buildSeasonsFromRelated(currentItem, items, extraSeasons = []) {
      const ordered = [];
      const seen = new Set();
      for (const work of items) {
        const season = relatedWorkToSeason(work);
        const id = String(season.series_id || '');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        ordered.push(season);
      }

      // 当前剧标题没有明确季号时默认按第 1 季；若接口已返回同季号（接口不返回当前剧本身），
      // 按季号缺口推断真实季号，避免把非第 1 季的当前剧插到最前面。
      const apiSeasons = ordered.filter(entry => entry.hasApiSeason);
      if (currentItem && !currentItem.isExplicit && apiSeasons.length) {
        const used = new Set(apiSeasons.map(entry => entry.seasonNum));
        if (used.has(currentItem.seasonNum)) {
          const max = Math.max(...used);
          for (let n = 1; n <= max + 1; n++) {
            if (used.has(n)) continue;
            currentItem.seasonNum = n;
            currentItem.seasonLabel = `第${n}季`;
            currentItem.isExplicit = true;
            break;
          }
        }
      }

      // 插入规则：排在第一个「季号更大的正传季」或第一个「其它相关作品」之前。
      const insertBySeason = (item) => {
        if (!item || !item.series_id) return;
        const id = String(item.series_id);
        if (seen.has(id)) return;
        seen.add(id);
        const index = ordered.findIndex(entry => !entry.hasApiSeason || entry.seasonNum > item.seasonNum);
        if (index < 0) ordered.push(item);
        else ordered.splice(index, 0, item);
      };
      insertBySeason(currentItem);
      for (const season of extraSeasons) insertBySeason(season);
      return ordered;
    }

    // 相关作品刷新后同步更新「系列全季」，保证两处展示的数据始终一致。
    // 合并已有季列表：不同季作为入口时相关作品接口返回的条目集合可能略有差异，
    // 保留已发现的其它季，避免切到某一季后系列全季突然变少。
    function syncSeasonsFromRelatedWorks(items, selfOnlineAt = 0) {
      const series = activeSeries.value;
      if (!series?.series_title || !Array.isArray(items) || items.length === 0) return;
      const { baseTitle } = parseSeasonInfoLoose(series.series_title);
      // 仅合并属于当前剧的已有列表；过渡展示的上一部剧数据不能混进当前系列
      const previous = (relatedSeasons.value || []).some(s => s.series_id === series.series_id)
        ? relatedSeasons.value
        : [];
      const existing = seasonsCache.get(baseTitle) || previous;
      const result = buildSeasonsFromRelated(makeCurrentSeasonItem(series, selfOnlineAt), items, existing);
      seasonsCache.set(baseTitle, result);
      relatedSeasons.value = result;
    }

    async function fetchRelatedSeasons(series) {
      if (!series || !series.series_title) {
        relatedSeasons.value = [];
        isCheckingSeasons.value = false;
        return;
      }
      const requestId = ++currentSeasonsRequest;
      const { baseTitle } = parseSeasonInfoLoose(series.series_title);
      seriesBaseTitle.value = baseTitle;
      const currentItem = makeCurrentSeasonItem(series);

      const cached = seasonsCache.get(baseTitle);
      if (cached && Array.isArray(cached) && cached.length > 0) {
        relatedSeasons.value = cached;
        // 若上一次请求尚未结束，切到已缓存剧目时也要复位 loading 状态
        isCheckingSeasons.value = false;
        return;
      }

      // 新数据返回前清空旧剧列表，面板一直展示 loading，不展示旧数据也不空白
      relatedSeasons.value = [];
      isCheckingSeasons.value = true;
      try {
        // 官方相关作品接口优先：系列全季直接复用相关作品数据（与弹窗同一来源）
        const related = await fetchRelatedWorksData(series.series_id);
        if (requestId !== currentSeasonsRequest) return;
        if (related.success && related.items.length > 0) {
          currentItem.online_at = Number(related.self_online_at) || 0;
          const result = buildSeasonsFromRelated(currentItem, related.items);
          // 待上线作品需要在系列全季中直接预约：提前回读预约记录，按钮才能显示“已预约”
          if (related.items.some(work => work.upcoming)) loadReservedIds();
          seasonsCache.set(baseTitle, result);
          relatedSeasons.value = result;
          return;
        }

        // 相关作品接口无数据时沿用搜索兜底
        const res1 = await fetch(`/api/search?keyword=${encodeURIComponent(baseTitle)}&page=1`).then(r => r.json());
        if (requestId !== currentSeasonsRequest) return;
        let list = Array.isArray(res1?.results) ? [...res1.results] : [];

        if (res1?.hasMore && list.length >= 5) {
          try {
            const res2 = await fetch(`/api/search?keyword=${encodeURIComponent(baseTitle)}&page=2`).then(r => r.json());
            if (requestId === currentSeasonsRequest && Array.isArray(res2?.results)) {
              list = list.concat(res2.results);
            }
          } catch (_) {}
        }
        if (requestId !== currentSeasonsRequest) return;

        const normBase = normalizeBaseTitle(baseTitle);
        const seenIds = new Set();
        const result = [];

        seenIds.add(currentItem.series_id);
        result.push(currentItem);

        for (const item of list) {
          if (!item || !item.series_id || seenIds.has(item.series_id)) continue;
          const parsed = parseSeasonInfo(item.series_title);
          const itemNormBase = normalizeBaseTitle(parsed.baseTitle);

          if (itemNormBase === normBase || (normBase.length >= 4 && itemNormBase.includes(normBase))) {
            seenIds.add(item.series_id);
            result.push({
              series_id: item.series_id,
              series_title: item.series_title,
              cover: item.cover,
              // 搜索接口返回的字段是 episode_count（详情接口才是 total），未映射会导致
              // 系列全季列表里只有当前播放季有集数。
              total: item.total || item.episode_count || 0,
              social_info: item.social_info,
              tags: item.tags,
              seasonNum: parsed.seasonNum,
              seasonLabel: parsed.seasonLabel,
              isExplicit: parsed.isExplicit
            });
          }
        }

        sortSeasons(result);
        seasonsCache.set(baseTitle, result);
        relatedSeasons.value = result;
      } catch (err) {
        if (requestId !== currentSeasonsRequest) return;
        console.warn('获取系列各季失败:', err);
        relatedSeasons.value = [currentItem];
      } finally {
        if (requestId === currentSeasonsRequest) {
          isCheckingSeasons.value = false;
        }
      }
    }

    function selectSeason(season) {
      if (!season || !season.series_id) return;
      if (season.upcoming || season.disable_play) {
        openSeasonsModal();
        return;
      }
      if (viewMode.value === 'theater' && season.series_id === activeSeries.value?.series_id) {
        closeSeasonsModal();
        return;
      }
      closeSeasonsModal();
      closeDramaDetail();
      sidebarTab.value = 'episodes';
      return openTheater(season);
    }

    // ================= 批量下载面板 =================
    // 范围（后 200/400/到最后一集）默认从当前播放集起算，勾选「从第一集开始」
    // 则从第 1 集起算；清晰度跟随当前设置。
    // 目录：桌面端首次下载弹原生对话框选择（偏好持久化）；Web 模式走服务端默认目录。
    const downloadRange = ref('200');
    const downloadFromFirst = ref(false);
    const downloadCustomCount = ref(50); // 自定义下载集数（输入框）
    const downloadSmallFormat = ref(false); // 勾选=保留原始 HEVC（文件小）；默认转码 H264（全兼容）
    const downloadStarting = ref(false);
    const downloadActionPending = ref(null); // { id, type }：点击暂停/取消/继续后的即时反馈
    const downloadJobs = ref([]); // /api/downloads 轮询快照
    const downloadDirPref = ref('');
    const downloadDirInput = ref('');
    let downloadPollTimer = null;

    const downloadRangeOptions = [
      { key: '200', label: '后200集' },
      { key: '400', label: '后400集' },
      { key: 'all', label: '全部下载' },
    ];

    const downloadRangeEpisodes = computed(() => {
      const list = activeEpisodes.value;
      if (!list.length) return [];
      // 起点：默认当前播放集（vid_index 定位，找不到时取第一集），勾选后从第 1 集起
      const startIndex = downloadFromFirst.value ? 1 : activeEpisodeIndex.value;
      const pos = list.findIndex(ep => ep.vid_index === startIndex);
      const from = pos >= 0 ? pos : 0;
      // 数量：后200/400/自定义输入/到最后一集；自定义输入非法时按 0 处理（提交前校验提示）
      let limit;
      if (downloadRange.value === 'all') limit = list.length;
      else if (downloadRange.value === 'custom') limit = Math.max(0, Math.floor(Number(downloadCustomCount.value) || 0));
      else limit = Number(downloadRange.value);
      return list.slice(from, from + limit);
    });
    const downloadSelection = computed(() => downloadRangeEpisodes.value);

    const currentDownloadJob = computed(() =>
      downloadJobs.value.find(job => job.series_id === activeSeries.value?.series_id) || null);
    const downloadDoneCount = computed(() =>
      (currentDownloadJob.value?.episodes || []).filter(ep => ep.status === 'done').length);
    const downloadFailedCount = computed(() =>
      (currentDownloadJob.value?.episodes || []).filter(ep => ep.status === 'failed').length);
    const downloadProgressPercent = computed(() => {
      const job = currentDownloadJob.value;
      if (!job?.episodes?.length) return 0;
      const finished = job.episodes.filter(ep => ep.status !== 'pending').length;
      return Math.round((finished / job.episodes.length) * 100);
    });

    function switchSidebarTab(tab) {
      sidebarTab.value = tab;
      if (tab === 'downloads') refreshDownloadJobs();
    }

    async function refreshDownloadJobs() {
      try {
        const response = await fetch('/api/downloads');
        if (!response.ok) return;
        const data = await response.json();
        downloadJobs.value = Array.isArray(data?.jobs) ? data.jobs : [];
      } catch (_) { /* 轮询失败保持上次快照 */ }
    }

    async function startBatchDownload() {
      const eps = downloadSelection.value;
      if (!eps.length || !activeSeries.value) return;
      if (downloadRange.value === 'custom' && !(Number(downloadCustomCount.value) >= 1)) {
        notify('请输入有效的自定义下载集数（≥1）');
        return;
      }
      // 首次下载：桌面端弹出原生目录选择框（取消则不下载），选择后持久化为偏好
      let dir = downloadDirPref.value || '';
      if (desktopSupport && !dir) {
        try { dir = await window.hongguoDesktop.chooseDownloadDir(); } catch (_) { dir = null; }
        if (!dir) return;
        downloadDirPref.value = dir;
        downloadDirInput.value = dir;
        // 等偏好写盘完成再提交任务，避免服务端读到空偏好回退默认目录（竞态）
        await savePreferences({ downloadDir: dir });
      }
      downloadStarting.value = true;
      try {
        const response = await fetch('/api/downloads', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            series_id: activeSeries.value.series_id,
            series_title: activeSeries.value.series_title,
            quality: videoQuality.value || 'auto',
            small_format: downloadSmallFormat.value === true,
            // 目录随请求携带：首次选择的目录立即生效，不依赖偏好读取时序
            ...(dir ? { dir } : {}),
            episodes: eps.map(ep => ({ vid: ep.vid, vid_index: ep.vid_index, title: ep.title })),
          }),
        });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.error || `HTTP ${response.status}`);
        }
        notify(`已提交下载任务（${eps.length} 集），可在本面板查看进度`);
        await refreshDownloadJobs();
      } catch (err) {
        notify('下载提交失败: ' + err.message);
      } finally {
        downloadStarting.value = false;
      }
    }

    async function cancelBatchDownload(seriesId) {
      // 防御 Vue 事件对象被误当参数（模板漏写调用括号时）：只接受字符串/数字
      const arg = typeof seriesId === 'string' || typeof seriesId === 'number' ? String(seriesId) : '';
      const id = arg || currentDownloadJob.value?.series_id || activeSeries.value?.series_id;
      if (!id) return;
      downloadActionPending.value = { id, type: 'cancel' };
      try {
        const response = await fetch('/api/downloads/cancel', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ series_id: id }),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        await refreshDownloadJobs();
      } catch (_) { notify('取消下载失败，请重试'); }
      finally {
        if (downloadActionPending.value?.id === id && downloadActionPending.value?.type === 'cancel') downloadActionPending.value = null;
      }
    }

    // 暂停：当前集解密完成后停下（单集内部不可中断，短剧集耗时可接受）
    async function pauseBatchDownload(seriesId) {
      const arg = typeof seriesId === 'string' || typeof seriesId === 'number' ? String(seriesId) : '';
      const id = arg || currentDownloadJob.value?.series_id;
      if (!id) return;
      downloadActionPending.value = { id, type: 'pause' };
      try {
        const response = await fetch('/api/downloads/pause', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ series_id: id }),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        await refreshDownloadJobs();
      } catch (_) { notify('暂停失败，请重试'); }
      finally {
        if (downloadActionPending.value?.id === id && downloadActionPending.value?.type === 'pause') downloadActionPending.value = null;
      }
    }

    // 继续：唤醒暂停任务跑剩余集数（已落盘文件自动跳过）
    async function resumeBatchDownload(seriesId) {
      const arg = typeof seriesId === 'string' || typeof seriesId === 'number' ? String(seriesId) : '';
      const id = arg || currentDownloadJob.value?.series_id;
      if (!id) return;
      downloadActionPending.value = { id, type: 'resume' };
      try {
        const response = await fetch('/api/downloads/resume', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ series_id: id }),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        await refreshDownloadJobs();
      } catch (_) { notify('恢复下载失败，请重试'); }
      finally {
        if (downloadActionPending.value?.id === id && downloadActionPending.value?.type === 'resume') downloadActionPending.value = null;
      }
    }

    // 任务是否仍有待下载集（完成后隐藏暂停/取消按钮，保留播放列表）
    const downloadHasPending = computed(() =>
      (currentDownloadJob.value?.episodes || []).some(ep => ep.status === 'pending'));
    const downloadDoneEpisodes = computed(() =>
      (currentDownloadJob.value?.episodes || []).filter(ep => ep.status === 'done'));

    // 点击已下载集数：本地文件直连播放（跳过流式解密管线，秒开）
    function playDownloadedEpisode(ep) {
      if (!activeSeries.value) return;
      const group = episodeGroups.value.find(g => ep.vid_index >= g.start && ep.vid_index <= g.end);
      if (group) currentGroup.value = group;
      if (activeEpisodeIndex.value === ep.vid_index) {
        // 同集重复点击：URL 未变化，手动重载本地文件
        localPlaybackIndex.value = ep.vid_index;
        if (videoEl.value) {
          videoEl.value.load();
          videoEl.value.play().catch(() => {});
        }
        return;
      }
      switchEpisode(ep);
    }

    // ── 下载列表页（主导航「下载列表」标签）：按任务完整展示下载信息 ──
    const jobDoneCount = job => (job.episodes || []).filter(ep => ep.status === 'done').length;
    const jobFailedCount = job => (job.episodes || []).filter(ep => ep.status === 'failed').length;
    const jobPendingCount = job => (job.episodes || []).filter(ep => ep.status === 'pending').length;
    const jobProgressPercent = job => {
      const total = (job.episodes || []).length;
      if (!total) return 0;
      return Math.round((job.episodes.filter(ep => ep.status !== 'pending').length / total) * 100);
    };
    // 状态标签：下载中 > 已暂停 > 失败 > 已完成 > 已取消
    const jobStatusLabel = job => {
      if (job.running) return '下载中';
      if (job.paused) return '已暂停';
      if (job.canceled) return '已取消';
      if (jobFailedCount(job)) return `${jobFailedCount(job)} 集失败`;
      if (jobPendingCount(job)) return '等待中';
      if ((job.episodes || []).some(ep => ep.status === 'canceled')) return '已取消';
      return '已完成';
    };
    const jobStatusClass = job => {
      if (job.running) return 'running';
      if (job.paused) return 'paused';
      if (job.canceled) return 'done';
      if (jobFailedCount(job)) return 'failed';
      if (jobPendingCount(job)) return 'waiting';
      return 'done';
    };
    const jobHasPending = job => jobPendingCount(job) > 0;
    const jobDoneEpisodes = job => (job.episodes || []).filter(ep => ep.status === 'done');

    // 从下载列表点播本地文件：非当前剧先打开剧场，再对目标集本地直连
    let pendingLocalPlayback = null;
    async function playDownloadedFromList(job, ep) {
      if (activeSeries.value?.series_id === job.series_id && activeEpisodes.value.length) {
        playDownloadedEpisode(ep);
        return;
      }
      pendingLocalPlayback = { seriesId: String(job.series_id), vidIndex: ep.vid_index };
      try {
        await openTheater(
          { series_id: job.series_id, series_title: job.series_title },
          { episodeIndex: ep.vid_index },
        );
      } finally {
        pendingLocalPlayback = null;
      }
    }

    // 点击剧名：打开该剧剧场（不指定集数，按云端进度/第一集续播）
    async function openDownloadJobTheater(job) {
      await openTheater({ series_id: job.series_id, series_title: job.series_title });
    }

    // ── 删除功能：全部删除（两段确认）与选择删除 ──
    const deleteConfirmId = ref(''); // 全部删除两段确认中的任务 id（5 秒内再点一次才执行）
    let deleteConfirmTimer = null;
    const selectingJobId = ref(''); // 处于"选择删除"模式的任务 id
    const deleteSelected = ref(new Set()); // 选中的待删集号

    function startSelectDelete(job) {
      selectingJobId.value = job.series_id;
      deleteSelected.value = new Set();
      deleteConfirmId.value = '';
    }
    function cancelSelectDelete() {
      selectingJobId.value = '';
      deleteSelected.value = new Set();
    }
    function toggleDeleteSelect(ep) {
      const next = new Set(deleteSelected.value);
      if (next.has(ep.vid_index)) next.delete(ep.vid_index); else next.add(ep.vid_index);
      deleteSelected.value = next;
    }
    // 已下载集点击分发：选择删除模式 → 切换选中；否则本地直连播放
    function onDoneItemClick(job, ep) {
      if (selectingJobId.value === job.series_id) toggleDeleteSelect(ep);
      else playDownloadedFromList(job, ep);
    }
    function askDeleteAll(job) {
      if (deleteConfirmId.value === job.series_id) {
        clearTimeout(deleteConfirmTimer);
        deleteConfirmId.value = '';
        return doDeleteEpisodes(job, null);
      }
      deleteConfirmId.value = job.series_id;
      clearTimeout(deleteConfirmTimer);
      deleteConfirmTimer = setTimeout(() => { deleteConfirmId.value = ''; }, 5000);
    }
    async function doDeleteEpisodes(job, vidIndexes) {
      try {
        const response = await fetch('/api/downloads/delete', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ series_id: job.series_id, ...(vidIndexes ? { vid_indexes: vidIndexes } : {}) }),
        });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.error || `HTTP ${response.status}`);
        }
        const data = await response.json();
        notify(`已删除 ${data.removed} 个文件${data.missing ? `（${data.missing} 个本已不存在）` : ''}`);
        // 正在本地直连播放的集被删除时回退流式通道
        if (localPlaybackIndex.value !== null && activeSeries.value?.series_id === job.series_id
          && (!vidIndexes || vidIndexes.includes(activeEpisodeIndex.value))) {
          localPlaybackIndex.value = null;
        }
        cancelSelectDelete();
        await refreshDownloadJobs();
      } catch (err) { notify('删除失败: ' + err.message); }
    }
    function confirmDeleteSelected(job) {
      const indexes = [...deleteSelected.value];
      if (!indexes.length) { notify('请先点击集数选择要删除的文件'); return; }
      return doDeleteEpisodes(job, indexes);
    }

    // 下载任务存在或面板/下载列表页打开期间每 2.5 秒轮询一次进度
    function ensureDownloadPolling() {
      if (downloadPollTimer) return;
      downloadPollTimer = setInterval(() => {
        const active = downloadJobs.value.some(job => job.running)
          || sidebarTab.value === 'downloads'
          || currentTab.value === 'downloads';
        if ((viewMode.value === 'theater' || currentTab.value === 'downloads') && active) refreshDownloadJobs();
      }, 2500);
    }

    function chooseDownloadDir() {
      if (!desktopSupport) return;
      window.hongguoDesktop.chooseDownloadDir().then(dir => {
        if (!dir) return;
        downloadDirPref.value = dir;
        downloadDirInput.value = dir;
        savePreferences({ downloadDir: dir });
        notify('下载目录已更新');
      }).catch(() => notify('选择目录失败'));
    }

    function saveDownloadDirInput() {
      const value = downloadDirInput.value.trim();
      if (!value) { notify('请输入绝对路径，或留空使用默认目录'); return; }
      downloadDirPref.value = value;
      savePreferences({ downloadDir: value });
      notify('下载目录已更新');
    }

    function openSeasonsModal(item, trigger) {
      if (item && !item.series_id) return;
      const title = item?.series_title || item?.title || '未知剧名';
      listSeasonsTarget.value = item ? { id: item.series_id, title: parseSeasonInfoLoose(title).baseTitle || title } : null;
      seasonsTrigger = trigger || null;
      relatedWorks.value = [];
      relatedWorksLoading.value = false;
      showSeasonsModal.value = true;
      loadRelatedWorks();
      if (!item) loadReservedIds();
      nextTick(() => document.querySelector?.('.related-works-modal')?.focus());
    }

    function closeSeasonsModal() {
      showSeasonsModal.value = false;
      relatedWorksRequest++;
      relatedWorksLoading.value = false;
      listSeasonsTarget.value = null;
      clearTimeout(pendingReserveTimer);
      pendingReserveId.value = '';
      if (seasonsTrigger) seasonsTrigger.focus({ preventScroll: true });
      else keepPlayerFocus();
      seasonsTrigger = null;
    }

    function onSeasonsModalKeydown(e) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        closeSeasonsModal();
      }
    }

    function searchSeriesGlobally(keyword) {
      closeSeasonsModal();
      closeDramaDetail();
      searchKeyword.value = keyword || seriesBaseTitle.value;
      handleSearch();
    }

    function openSeasonsModalFromDetail() {
      closeDramaDetail();
      openSeasonsModal();
    }

    // ================= 沉浸式剧场与播放逻辑 =================

    function resetPlayback({ inheritDanmaku = false } = {}) {
      inheritedDanmaku = inheritDanmaku && danmakuEngine ? danmakuEngine.snapshotForNextEpisode() : [];
      bytevc2Session?.stop();
      bytevc2Session = null;
      bytevc2Fallback = null;
      bytevc2FallbackActive = false;
      runtimeHevcFallbackTriggered = false;
      lastNearEndPrefetch = 0;
      lastNearEndPrefetchKey = '';
      stopDanmakuAnimation();
      danmakuKey = '';
      progressReady = false;
      pendingResumeSec = 0;
      currentTime.value = 0;
      duration.value = 0;
      bufferedPercent.value = 0;
      isPlaying.value = false;
    }

    function leaveTheater() {
      theaterRequest++;
      saveProgressNow();
      reportCloudProgress(true);
      if (videoEl.value && typeof videoEl.value.pause === 'function') videoEl.value.pause();
      resetPlayback();
      setControlsHidden(false);
      clearTimeout(controlsHideTimer);
      showDramaDetailModal.value = false;
      if (showSeasonsModal.value) closeSeasonsModal();
      showSeriesCommentsModal.value = false;
      relatedWorks.value = [];
      relatedWorksNotice.value = '';
      sidebarTab.value = 'episodes';
      showComments.value = false;
      socialKey = '';
      commentsRequest++;
      socialState.value = { like_count: 0, comment_count: 0, collect_count: 0, liked: false };
      comments.value = { loading: false, items: [], total: 0, has_more: false, cursor: '', notice: '', key: '' };
      viewMode.value = 'catalog';
      if (navigator.mediaSession) { navigator.mediaSession.playbackState = 'none'; navigator.mediaSession.metadata = null; }
    }

    // options.episodeIndex / options.resumeSec：外部记录（如云端播放记录）指定的续播位置
    async function openTheater(drama, options = {}) {
      const request = ++theaterRequest;
      videoErrorMessage.value = '';
      isBuffering.value = true;
      // 切剧（含详情请求阶段）先清空旧系列列表并进入 loading，新数据出来前不展示旧数据
      relatedSeasons.value = [];
      isCheckingSeasons.value = true;
      reportClientLog('INFO', `打开短剧剧场: 《${drama.series_title || ''}》(seriesId=${drama.series_id})`);
      try {
        // 云端记录跳集时把目标集号告诉服务端，详情响应期间后台预热对应集的 SDK 模型
        const warmEp = Number(options.episodeIndex) || 0;
        let detail = null;
        try {
          detail = await fetch(`/api/series/${encodeURIComponent(drama.series_id)}${warmEp > 0 ? `?start_ep=${warmEp}` : ''}`).then(r => r.json());
        } catch (_) { /* 断网/接口异常时用本地下载缓存兜底（下方） */ }
        if (!detail || !detail.episodes || detail.episodes.length === 0) {
          // 离线兜底：下载任务记录里持久化了分集清单（vid/集号/标题），直接构建本地详情，
          // 已下载内容配合本地直连即可断网观看
          const job = downloadJobs.value.find(item => String(item.series_id) === String(drama.series_id));
          const rows = (job?.episodes || []).filter(ep => ep.vid && ep.status !== 'canceled');
          if (rows.length) {
            detail = {
              series_id: drama.series_id,
              series_title: drama.series_title || job.series_title,
              episodes: rows.map(ep => ({ vid: ep.vid, vid_index: ep.vid_index, title: ep.title })),
            };
            notify(`离线模式：使用已下载的 ${rows.length} 集清单播放`);
          }
        }
        if (!detail || !detail.episodes || detail.episodes.length === 0) {
          throw new Error(detail?.error || '获取该短剧分集失败，请重试');
        }
        if (request !== theaterRequest) return; // 期间用户已打开别的剧，丢弃本次结果

        saveProgressNow();
        if (videoEl.value) videoEl.value.pause();
        resetPlayback();
        catalogScrollTop = window.scrollY || 0;
        if (!detail.intro && drama?.description) {
          detail.intro = drama.description;
        }
        if ((!detail.tags || detail.tags.length === 0) && Array.isArray(drama?.tags)) {
          detail.tags = drama.tags;
        }
        // 目录/搜索项可能已带官网评分；详情通道缺失时保留它，供侧栏和详情弹窗展示。
        if (!Number(detail.social_info?.rating) && Number(drama?.social_info?.rating)) {
          detail.social_info = { ...detail.social_info, ...drama.social_info };
        }
        activeSeries.value = detail;
        localPlaybackIndex.value = null; // 换剧退出本地直连模式
        // 从下载列表点播本地文件：目标集已下载则打开即本地直连
        if (pendingLocalPlayback && pendingLocalPlayback.seriesId === String(detail.series_id)) {
          localPlaybackIndex.value = pendingLocalPlayback.vidIndex;
        }
        fetchRelatedSeasons(detail);
        const watched = detail.saved_progress?.watched_indexes || [detail.saved_progress?.episode_index];
        watchedMap.value.set(detail.series_id, new Set(watched.filter(index => Number.isInteger(index) && index > 0)));
        activeEpisodes.value = detail.episodes;

        // 计算初始选集分组
        const groups = episodeGroups.value;
        currentGroup.value = groups[0] || { start: 1, end: 60 };

        // 默认恢复上次观看进度或第一集；外部指定了目标集时以外部为准
        const optionIndex = Number(options.episodeIndex) || 0;
        let targetIndex = optionIndex || detail.episodes[0].vid_index;
        let resumeSec = optionIndex ? Number(options.resumeSec) || 0 : 0;
        if (!optionIndex && detail.saved_progress) {
          targetIndex = Number(detail.saved_progress.episode_index) || 1;
          resumeSec = Number(detail.saved_progress.position_sec) || 0;
        }

        if (!detail.episodes.some(ep => ep.vid_index === targetIndex)) {
          targetIndex = detail.episodes[0].vid_index;
          resumeSec = 0;
        }
        activeEpisodeIndex.value = targetIndex;
        loadDanmaku();
        loadSocialState(true);
        // 定位所属分组
        const matchedGroup = groups.find(g => targetIndex >= g.start && targetIndex <= g.end);
        if (matchedGroup) currentGroup.value = matchedGroup;

        pendingResumeSec = resumeSec;
        viewMode.value = 'theater';

        await nextTick();
        keepPlayerFocus();
        if (videoEl.value) {
          videoEl.value.play().catch(e => {
            console.log('自动播放需要用户交互唤醒:', e.message);
            isBuffering.value = false;
          });
        }
      } catch (err) {
        if (request !== theaterRequest) return;
        console.error('打开剧场失败:', err);
        notify('加载剧集失败: ' + err.message);
        isBuffering.value = false;
        isCheckingSeasons.value = false;
      }
    }

    function closeTheater() {
      leaveTheater();
      if (currentTab.value === 'history') loadCatalog();
      nextTick(() => window.scrollTo?.(0, catalogScrollTop));
    }

    // 切集生命周期：进入切换期后由 onPlay 收尾；15 秒兜底防止播放事件丢失导致状态卡死
    let switchingSafetyTimer = null;
    function beginEpisodeSwitch() {
      isSwitchingEpisode.value = true;
      clearTimeout(switchingSafetyTimer);
      switchingSafetyTimer = setTimeout(() => { isSwitchingEpisode.value = false; }, 15000);
    }
    function endEpisodeSwitch() {
      clearTimeout(switchingSafetyTimer);
      switchingSafetyTimer = null;
      isSwitchingEpisode.value = false;
      suppressControlsBriefly(1500);
    }

    function switchEpisode(ep, { auto = false } = {}) {
      if (activeEpisodeIndex.value === ep.vid_index) return;
      beginEpisodeSwitch();
      if (auto) armContinuityGuard();
      saveProgressNow();
      resetPlayback({ inheritDanmaku: auto });
      videoErrorMessage.value = '';
      streamRefreshTick.value = 0;
      isBuffering.value = true;
      activeEpisodeIndex.value = ep.vid_index;
      // 目标集已下载完成则直接本地直连（跳过解密管线，秒开）；
      // 未下载则退出本地直连，回退流式解密通道（自动连播同理）
      const doneEntry = currentDownloadJob.value?.episodes
        ?.find(item => item.vid_index === ep.vid_index && item.status === 'done');
      localPlaybackIndex.value = doneEntry ? ep.vid_index : null;
      loadDanmaku();
      loadSocialState(true);
      currentTime.value = 0;



      nextTick(() => {
        if (videoEl.value) {
          videoEl.value.currentTime = 0;
          videoEl.value.play().catch(e => {
            console.log('播放被策略拦截，等待用户交互:', e.message);
            isBuffering.value = false;
          });
        }
        keepPlayerFocus();
      });
    }

    function playPrevEpisode() {
      const prev = episodeAtOffset(-1);
      if (!prev) return;
      // 同步分组
      const group = episodeGroups.value.find(g => prev.vid_index >= g.start && prev.vid_index <= g.end);
      if (group) currentGroup.value = group;
      switchEpisode(prev);
    }

    function playNextEpisode(auto = false) {
      const next = episodeAtOffset(1);
      if (!next) return;
      // 同步分组
      const group = episodeGroups.value.find(g => next.vid_index >= g.start && next.vid_index <= g.end);
      if (group) currentGroup.value = group;
      switchEpisode(next, { auto: auto === true });
    }

    // 鼠标滚轮切集：上滚上一集 / 下滚下一集（仅在视频核心区生效，不干扰侧栏列表滚动）
    let lastWheelSwitchAt = 0;
    function handlePlayerWheel(e) {
      if (viewMode.value !== 'theater') return;
      const delta = e.deltaY;
      if (Math.abs(delta) < 10) return;
      const now = Date.now();
      // 推荐模式：滚轮不切集，而是换一部推荐并直接播放（仿 App 上下滑切换）。
      if (currentTab.value === 'recommend') {
        if (now - lastWheelSwitchAt < 600 || loadingRecommend.value) return;
        lastWheelSwitchAt = now;
        loadRecommend({ theater: true });
        return;
      }
      if (now - lastWheelSwitchAt < 400) return; // 触控板惯性滚动防连跳
      const before = activeEpisodeIndex.value;
      if (delta < 0) playPrevEpisode(); else playNextEpisode();
      if (activeEpisodeIndex.value !== before) {
        lastWheelSwitchAt = now;
        showOSD(`第 ${activeEpisodeIndex.value} 集`);
      }
    }

    function togglePlay() {
      if (!videoEl.value) return;
      if (videoEl.value.paused) {
        videoEl.value.play().catch(console.error);
      } else {
        videoEl.value.pause();
      }
      keepPlayerFocus();
    }

    function seekByClick(e) {
      if (!videoEl.value || !duration.value) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const clickX = e.clientX - rect.left;
      const targetPercent = Math.max(0, Math.min(1, clickX / rect.width));
      videoEl.value.currentTime = targetPercent * duration.value;
      keepPlayerFocus();
    }

    function changeSpeed(event) {
      if (videoEl.value) {
        videoEl.value.playbackRate = parseFloat(playbackRate.value);
      }
      event?.target?.blur?.();
      keepPlayerFocus();
    }

    function changeVolume(event) {
      isMuted.value = volume.value === 0;
      if (videoEl.value) {
        videoEl.value.volume = volume.value;
        videoEl.value.muted = isMuted.value;
      }
      event?.target?.blur?.();
      keepPlayerFocus();
    }

    function stepVolume(delta) {
      volume.value = Math.max(0, Math.min(100, volumePercent.value + delta)) / 100;
      changeVolume();
      return savePreferences({ volume: volume.value, isMuted: isMuted.value });
    }

    function toggleMute() {
      if (!videoEl.value) return;
      isMuted.value = !isMuted.value;
      savePreferences({ isMuted: isMuted.value });
      videoEl.value.muted = isMuted.value;
      keepPlayerFocus();
    }

    // 画面自适应模式: 'contain' (完整居中) | 'cover' (铺满视口)
    const fitMode = ref('contain');
    function toggleFitMode() {
      fitMode.value = fitMode.value === 'contain' ? 'cover' : 'contain';
      savePreferences({ fitMode: fitMode.value });
      keepPlayerFocus();
    }

    // 单击播放/暂停，双击切换全屏 (250ms 消抖防冲突)
    let videoClickTimer = null;
    function handleVideoClick() {
      if (videoClickTimer) {
        clearTimeout(videoClickTimer);
        videoClickTimer = null;
        toggleFullscreen();
      } else {
        videoClickTimer = setTimeout(() => {
          videoClickTimer = null;
          togglePlay();
        }, 250);
      }
    }

    function toggleFullscreen() {
      if (!videoEl.value) return;
      if (!document.fullscreenElement) {
        const target = videoEl.value.closest?.('.player-container') || videoEl.value;
        target.requestFullscreen().catch(err => {
          notify('全屏模式调用失败: ' + err.message);
        });
      } else {
        document.exitFullscreen().catch(console.error);
      }
      keepPlayerFocus();
    }

    // ================= 播放器事件回调 =================

    function onPlay(event) {
      if (event && event.target !== videoEl.value) return;
      isPlaying.value = true;
      loadDanmaku();
      startDanmakuAnimation();
      danmakuEngine?.play?.();
      markWatched(activeEpisodeIndex.value);
      if (navigator.mediaSession) navigator.mediaSession.playbackState = 'playing';
      isBuffering.value = false;
      endEpisodeSwitch();
      reportClientLog('INFO', `播放器起播: 《${activeSeries.value?.series_title || ''}》 第 ${activeEpisodeIndex.value} 集`);
      if (!controlsSuppressed()) resetControlsTimer();
    }

    function checkVideoDimensionsFallback(video) {
      if (!video || !hevcSupported.value || runtimeHevcFallbackTriggered) return false;
      if (bytevc2Session || bytevc2FallbackActive) return false;
      if (typeof video.videoWidth !== 'number' || typeof video.videoHeight !== 'number') return false;
      if ((video.videoWidth > 0 && video.videoHeight > 0) || !(Number(video.duration) > 0)) return false;
      runtimeHevcFallbackTriggered = true;
      if (Number(video.currentTime) > 0) pendingResumeSec = Number(video.currentTime);
      isBuffering.value = true;
      reportClientLog('WARN', '检测到视频画面尺寸为 0x0，当前环境可能不支持 HEVC 解码，自动切换至兼容片源或转码播放');
      hevcSupported.value = false;
      if (typeof nextTick === 'function') {
        nextTick(() => {
          videoEl.value?.play?.().catch(() => {});
        });
      }
      return true;
    }

    function onCanPlay(event) {
      if (event && event.target !== videoEl.value) return;
      if (checkVideoDimensionsFallback(videoEl.value)) return;
      isBuffering.value = false;
    }

    function onPause(event) {
      if (event && event.target !== videoEl.value) return;
      isPlaying.value = false;
      danmakuEngine?.pause?.();
      if (navigator.mediaSession) navigator.mediaSession.playbackState = 'paused';
      saveProgressNow();
      reportCloudProgress(true);
      if (controlsSuppressed()) return;
      // 一集自然播完时的 pause 不要弹控制条（集末或已接近末尾都算）。
      const video = videoEl.value;
      const nearEnd = Boolean(video && (video.ended || (Number(video.duration) > 0 && Number(video.duration) - Number(video.currentTime) < 1.2)));
      if (nearEnd) return;
      setControlsHidden(false);
      clearTimeout(controlsHideTimer);
    }

    function onLoadedMetadata(event) {
      if (event && event.target !== videoEl.value) return;
      if (videoEl.value) {
        progressReady = true;
        duration.value = videoEl.value.duration || 0;
        videoEl.value.volume = Number(volume.value);
        videoEl.value.muted = isMuted.value;
        if (navigator.mediaSession && typeof MediaMetadata !== 'undefined') {
          navigator.mediaSession.metadata = new MediaMetadata({ title: `${activeSeries.value?.series_title || ''} · 第 ${activeEpisodeIndex.value} 集`, artist: '红果播放器' });
        }
        reportClientLog('INFO', `视频元数据解析就绪: 《${activeSeries.value?.series_title || ''}》 第 ${activeEpisodeIndex.value} 集, 时长=${formatTime(duration.value)}, 画面=${videoEl.value.videoWidth || 0}x${videoEl.value.videoHeight || 0}`);
        videoEl.value.playbackRate = parseFloat(playbackRate.value);
        if (pendingResumeSec > 0 && pendingResumeSec < duration.value) {
          try {
            videoEl.value.currentTime = pendingResumeSec;
            danmakuEngine?.seek?.();
          } catch (e) {
            console.warn('恢复历史播放位置失败:', e);
          }
        }
        pendingResumeSec = 0;
      }
    }

    function onTimeUpdate(event) {
      if (isScrubbing.value) return;
      if (event && event.target !== videoEl.value) return;
      if (autoStreamRetryCount || cooldownRetryCount) { autoStreamRetryCount = 0; cooldownRetryCount = 0; } // 播放恢复正常，清零自动重试计数
      if (videoEl.value) {
        currentTime.value = videoEl.value.currentTime || 0;
        const rate = Number(videoEl.value.playbackRate) || 1;
        const remaining = (duration.value - currentTime.value) / rate;
        if (isPlaying.value && Number.isFinite(remaining) && remaining > 0 && remaining <= 45 && Date.now() - lastNearEndPrefetch >= 20000) {
          const next = episodeAtOffset(1);
          // 每集只预热一次：重复 POST 只会让服务端按 minValidityMs 反复重建播放计划
          const prefetchKey = next?.vid ? `${activeSeries.value?.series_id || ''}:${activeEpisodeIndex.value}` : '';
          if (next?.vid && prefetchKey !== lastNearEndPrefetchKey) {
            lastNearEndPrefetch = Date.now();
            lastNearEndPrefetchKey = prefetchKey;
            const followVids = [episodeAtOffset(2)?.vid, episodeAtOffset(3)?.vid, episodeAtOffset(4)?.vid].filter(Boolean);
            const queryParams = [];
            if (followVids.length) queryParams.push(`next_vids=${encodeURIComponent(followVids.join(','))}`);
            if (!hevcSupported.value) queryParams.push('hevc=0');
            // quality 必须与播放请求一致：预热 cacheKey 含 quality，档位不同切集时不命中
            if (videoQuality.value && videoQuality.value !== 'auto') queryParams.push(`quality=${videoQuality.value}`);
            const query = queryParams.length ? `?${queryParams.join('&')}` : '';
            fetch(`/api/prefetch/${encodeURIComponent(next.vid)}${query}`, { method: 'POST' }).catch(() => {});
          }
        }
        // 计算缓冲进度
        if (videoEl.value.buffered.length > 0 && duration.value > 0) {
          const bufferedEnd = videoEl.value.buffered.end(videoEl.value.buffered.length - 1);
          bufferedPercent.value = Math.min(100, (bufferedEnd / duration.value) * 100);
        }
      }
    }

    function onEnded(event) {
      if (event && event.target !== videoEl.value) return;
      console.log('[Player] 本集播放完成，正在无感自动切入下一集...');
      // 集末 pause 可能早于 ended 到达，所以保护必须在切集之前立起来。
      armContinuityGuard();
      playNextEpisode(true);
    }

    async function onVideoError(e) {
      isBuffering.value = false;
      if (e?.target && e.target !== videoEl.value) return;
      // 起播失败必须立刻结束切集期：否则中央 ▶ 与控制条会被屏蔽到 15 秒兜底定时器到期
      endEpisodeSwitch();
      if (bytevc2Session && bytevc2Fallback) {
        const mediaError = videoEl.value?.error;
        bytevc2Fallback(new Error(`播放器报错 code=${mediaError?.code ?? '未知'}, message=${mediaError?.message || ''}`));
        return;
      }
      const code = videoEl.value?.error?.code;
      const message = videoEl.value?.error?.message || '';
      // 本地直连失败（文件被移动/删除/损坏）：退出本地直连，回退流式解密通道重试，
      // 否则 retryCurrentEpisode 只会重试同一个本地 URL，两次后停在错误页。
      if (code === 4 && localPlaybackIndex.value !== null && localPlaybackIndex.value === activeEpisodeIndex.value) {
        localPlaybackIndex.value = null;
        videoErrorMessage.value = '';
        isBuffering.value = true;
        reportClientLog('WARN', '本地文件播放失败，回退流式解密通道重试');
        nextTick(() => { videoEl.value?.play?.().catch(() => {}); });
        return;
      }
      if (bytevc2FallbackActive) {
        reportClientLog('ERROR', `ByteVC2 完整转换播放失败: code=${code}, message=${message}`);
        videoErrorMessage.value = 'ByteVC2 视频转换或播放失败，请重试本集';
        return;
      }
      if (code !== 4) reportClientLog('ERROR', `播放器解码/渲染报错: code=${code}, message=${message}`);
      if (code === 3) {
        videoErrorMessage.value = '视频解码失败；请重试或更换分集，Windows 用户请确认已安装 HEVC 视频扩展';
      } else if (code === 4) {
        videoErrorMessage.value = '视频源加载或格式异常；请检查网络/代理设置，或重试切换分集';
        const streamUrl = currentStreamUrl.value;
        const currentEpIndex = activeEpisodeIndex.value;
        if (streamUrl) {
          try {
            const probeRes = await fetch(streamUrl, {
              method: 'GET',
              headers: { Range: 'bytes=0-0' }
            });
            if (!probeRes.ok && activeEpisodeIndex.value === currentEpIndex) {
              const errData = await probeRes.json().catch(() => null);
              if (activeEpisodeIndex.value !== currentEpIndex || currentStreamUrl.value !== streamUrl) return;
              if (errData?.code !== 'BYTEVC2_PROGRESSIVE') reportClientLog('ERROR', `播放器解码/渲染报错: code=${code}, message=${message}`);
              if (errData?.code === 'BYTEVC2_PROGRESSIVE' && window.Bytevc2Stream?.supported() && Number(errData.duration) > 0) {
                videoErrorMessage.value = '';
                isBuffering.value = true;
                const video = videoEl.value;
                const progressiveUrl = streamUrl.replace(/([?&])mse=1(?=&|$)/, '$1mse=stream');
                bytevc2Session?.stop();
                bytevc2Fallback = (error) => {
                  if (video !== videoEl.value || currentStreamUrl.value !== streamUrl) return;
                  reportClientLog('WARN', `ByteVC2 分片播放失败，回退至完整转换：${error?.message || error || '未知错误'}`);
                  const position = video.currentTime || 0;
                  pendingResumeSec = position;
                  bytevc2Session?.stop();
                  bytevc2Session = null;
                  bytevc2Fallback = null;
                  bytevc2FallbackActive = true;
                  video.src = streamUrl.replace(/([?&])mse=1(?=&|$)/, '$1mse=buffered');
                  video.load();
                  video.play().catch(() => {});
                };
                try {
                  bytevc2Session = window.Bytevc2Stream.start(video, progressiveUrl, Number(errData.duration), bytevc2Fallback);
                } catch (_) { bytevc2Fallback(); return; }
                video.play().catch(() => {});
              } else if (errData?.code === 'RATE_LIMIT_COOLDOWN') {
                videoErrorMessage.value = sdkRootHint(errData) || '上游取流通道受限；稍后自动重试，请勿频繁操作';
                tryCooldownRetry();
              } else if (errData?.code === 'EMPTY_RESPONSE' || /返回空响应/.test(errData?.error || '')) {
                videoErrorMessage.value = sdkRootHint(errData) || '上游接口返回空响应（设备鉴权受限）；正在自动生成新设备ID并重试…';
                autoResetDeviceAndRetry(errData?.code || 'EMPTY_RESPONSE');
              } else if (errData?.code === 'DEVICE_REGISTRATION_FAILED' || /匿名播放设备注册失败|ERR_NETWORK/i.test(errData?.error || '')) {
                videoErrorMessage.value = '播放设备注册受阻（ERR_NETWORK）；正在尝试生成新设备ID…';
                autoResetDeviceAndRetry(errData?.code || 'DEVICE_REGISTRATION_FAILED');
                reportClientLog('WARN', '播放器源探测提示: 设备注册受阻（ERR_NETWORK），已尝试自动更换设备ID');
              } else if (errData?.code === 'SECURITY_BLOCKED') {
                videoErrorMessage.value = '视频源地址未通过安全检查；请切换分集重试';
              } else if (errData?.code === 'UNSUPPORTED_BYTEVC2') {
                videoErrorMessage.value = '本集使用 ByteVC2 编码，当前播放器暂不支持';
              } else if (errData?.code === 'UNSUPPORTED_HEVC') {
                videoErrorMessage.value = errData.error || '当前设备不支持 HEVC (H.265) 硬件解码，且本集暂无兼容片源';
              } else if (errData?.code === 'BYTEVC2_TRANSCODER_UNAVAILABLE' || errData?.code === 'BYTEVC2_TRANSCODE_FAILED') {
                videoErrorMessage.value = errData.error || 'ByteVC2 视频转换失败，请重试';
              } else if (errData?.error) {
                videoErrorMessage.value = `${errData.error}；请检查网络或重试切换分集`;
                tryAutoStreamRetry(); // 转码失败等暂时性错误：自动重试
              } else if (activeEpisodeIndex.value === currentEpIndex && currentStreamUrl.value === streamUrl) {
                // 探测返回 503（流槽位过载）等非 JSON 错误体：暂时性失败，自动重试本集
                tryAutoStreamRetry();
              }
            } else if (probeRes.ok && activeEpisodeIndex.value === currentEpIndex) {
              reportClientLog('ERROR', `播放器解码/渲染报错: code=${code}, message=${message}`);
            }
          } catch (_) {
            if (activeEpisodeIndex.value === currentEpIndex && typeof navigator !== 'undefined' && navigator.onLine === false) {
              videoErrorMessage.value = '网络连接已断开，请检查网络设置后重试';
            }
          }
        }
      } else if (code === 2) {
        videoErrorMessage.value = '视频流读取中断（网络或取流异常）；请点击“重试本集”或切换分集';
      } else {
        videoErrorMessage.value = '视频加载失败，请检查网络后重试';
      }
    }

    function retryCurrentEpisode() {
      bytevc2Session?.stop();
      bytevc2Session = null;
      bytevc2Fallback = null;
      bytevc2FallbackActive = false;
      videoErrorMessage.value = '';
      streamRefreshTick.value++;
      if (videoEl.value) {
        videoEl.value.load();
        videoEl.value.play().catch(console.error);
      }
    }

    // 暂时性播放失败（503 流槽位过载 / 上游转码抖动等）自动重试本集，最多 2 次；
    // 播放恢复（时间更新走动）后计数清零。确定性失败（编码不支持等）不重试。
    let autoStreamRetryCount = 0;
    function tryAutoStreamRetry() {
      if (autoStreamRetryCount >= 2) return;
      autoStreamRetryCount++;
      isBuffering.value = true;
      showOSD(`播放失败，正在自动重试（${autoStreamRetryCount}/2）…`);
      setTimeout(() => {
        if (viewMode.value === 'theater') retryCurrentEpisode();
      }, 1500);
    }

    // 服务端取流全链失败（RATE_LIMIT_COOLDOWN）：上游每台匿名设备基本只给一次播放模型，
    // 服务端已在单次请求内换过最多 2 台全新设备仍然失败，这里只做少量长退避重试
    // （10 秒 × 3 次），避免反复触发上游注册新设备；不消耗常规重试计数，
    // 播放恢复（时间更新走动）后一并清零。
    // SDK 根因透传：服务端在双通道全败时把 SDK 失败原因拼进 error 消息，此处提取展示，
    // 避免只看到"风控冷却中"而掩盖"缺 Python/依赖"等真实环境问题。
    function sdkRootHint(errData) {
      const text = String(errData?.error || '');
      const idx = text.indexOf('SDK 通道亦不可用');
      return idx >= 0 ? text.slice(idx) : '';
    }
    const COOLDOWN_RETRY_MAX = 3;
    let cooldownRetryCount = 0;
    function tryCooldownRetry() {
      if (cooldownRetryCount >= COOLDOWN_RETRY_MAX) {
        isBuffering.value = false;
        videoErrorMessage.value = '上游取流通道连续失败；请点击“重试本集”或稍后再试';
        return;
      }
      cooldownRetryCount++;
      isBuffering.value = true;
      showOSD(`取流通道受限，10 秒后自动重试（${cooldownRetryCount}/${COOLDOWN_RETRY_MAX}）…`);
      setTimeout(() => {
        if (viewMode.value === 'theater') retryCurrentEpisode();
      }, 10000);
    }

    // 播放异常自动换设备：上游对当前设备鉴权受限（空响应/设备注册失败）时，
    // 自动生成新设备ID并重试本集。按「剧集:集数」防循环——同一集只自动重置一次，
    // 仍失败则提示用户手动处理（网络/代理问题自动重置也救不了）。
    // 上游播放额度按设备一次性发放，换设备是唯一有效手段，因此不再设冷却抑制窗口。
    let autoDeviceResetBusy = false;
    let autoDeviceResetKey = '';
    async function autoResetDeviceAndRetry(reason) {
      const key = `${activeSeries.value?.series_id || ''}:${activeEpisodeIndex.value}`;
      if (autoDeviceResetBusy || autoDeviceResetKey === key) return;
      autoDeviceResetBusy = true;
      autoDeviceResetKey = key;
      try {
        showOSD('检测到设备鉴权受限，正在生成新设备ID…');
        const response = await fetch('/api/device/reset', { method: 'POST' });
        const data = await response.json().catch(() => null);
        if (data?.success && data?.device?.device_id) {
          currentDeviceId.value = data.device.device_id;
          reportClientLog('WARN', `播放异常自动生成新设备ID (${reason}): ${data.device.device_id}`);
          showOSD(`已生成新设备ID，正在重试第 ${activeEpisodeIndex.value} 集…`);
          retryCurrentEpisode();
        } else {
          videoErrorMessage.value = data?.error || '自动生成新设备ID失败；请检查网络/代理设置，或点击右上角菜单中的“生成新的设备ID”后重试';
        }
      } catch (err) {
        console.error('自动生成新设备ID失败:', err);
        videoErrorMessage.value = '自动生成新设备ID失败；请检查网络/代理设置，或点击右上角菜单中的“生成新的设备ID”后重试';
      } finally {
        autoDeviceResetBusy = false;
      }
    }

    // ================= 辅助工具方法 =================

    function formatTime(seconds) {
      const s = Math.floor(seconds || 0);
      const m = Math.floor(s / 60);
      const rem = s % 60;
      return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
    }

    function markWatched(index) {
      if (!activeSeries.value) return;
      const sid = activeSeries.value.series_id;
      if (!watchedMap.value.has(sid)) {
        watchedMap.value.set(sid, new Set());
      }
      watchedMap.value.get(sid).add(index);
    }

    function isEpisodeWatched(index) {
      if (!activeSeries.value) return false;
      const set = watchedMap.value.get(activeSeries.value.series_id);
      return set ? set.has(index) : false;
    }

    // 播放进度同步上报红果账号（官方 App 播放记录可见）。节流 20s，离开剧场时强制。
    let lastCloudProgressAt = 0;
    async function reportCloudProgress(force = false) {
      if (!account.value.logged_in) return;
      if (!activeSeries.value || !progressReady || viewMode.value !== 'theater') return;
      const now = Date.now();
      if (!force && now - lastCloudProgressAt < 20000) return;
      lastCloudProgressAt = now;
      const curEp = activeEpisodes.value.find(e => e.vid_index === activeEpisodeIndex.value);
      try {
        await fetch('/api/account/progress', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            series_id: activeSeries.value.series_id,
            vid: curEp?.vid || '',
            episode_index: activeEpisodeIndex.value,
            position_sec: currentTime.value,
            duration_sec: duration.value,
            episode_count: activeSeries.value.total,
          }),
        });
      } catch (_) { /* 云端上报失败不影响本地进度 */ }
    }

    function saveProgressNow() {
      if (!activeSeries.value || !progressReady || viewMode.value !== 'theater') return;
      const curEp = activeEpisodes.value.find(e => e.vid_index === activeEpisodeIndex.value);
      fetch('/api/progress', {
        keepalive: true,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          series_id: activeSeries.value.series_id,
          series_title: activeSeries.value.series_title,
          cover: activeSeries.value.cover,
          episode_index: activeEpisodeIndex.value,
          vid: curEp?.vid || '',
          position_sec: currentTime.value,
          duration_sec: duration.value,
          watched_indexes: [...(watchedMap.value.get(activeSeries.value.series_id) || [])]
        })
      }).then(async response => {
        if (!response.ok) {
          const data = await response.json().catch(() => null);
          throw new Error(data?.error || `HTTP ${response.status}`);
        }
      }).catch(err => notify(`观看进度保存失败：${err?.message || '请稍后重试'}`));
      reportCloudProgress();
    }

    function onImageError(e) {
      e.target.src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="300" height="400" viewBox="0 0 300 400"><rect fill="%23222" width="100%" height="100%"/><text fill="%23777" font-size="20" font-family="sans-serif" x="50%" y="50%" text-anchor="middle">暂无封面</text></svg>';
    }

    // ================= 键盘快捷键监听与焦点管理 =================

    function keepPlayerFocus() {
      if (viewMode.value !== 'theater') return;
      const container = document.querySelector?.('.player-container');
      if (container && document.activeElement !== container) {
        container.focus?.({ preventScroll: true });
      }
    }

    function isTextEditingTarget(target) {
      if (!target) return false;
      if (target.isContentEditable) return true;
      const tag = target.tagName;
      if (tag === 'TEXTAREA') return true;
      if (tag === 'INPUT' && !['range', 'checkbox', 'radio', 'button'].includes(target.type)) return true;
      return false;
    }

    function handleKeyDown(e) {
      if (isTextEditingTarget(e.target)) return;
      if (e.target?.tagName === 'SELECT') return;

      if ((e.code === 'Escape' || e.key === 'Escape') && (showSpeedMenu.value || showQualityMenu.value)) { showSpeedMenu.value = false; showQualityMenu.value = false; e.preventDefault(); return; }
      if (e.code === 'Escape' || e.key === 'Escape') {
        if (showAppMenu.value) {
          e.preventDefault();
          closeAppMenu();
          return;
        }
        if (showShortcutsModal.value) {
          e.preventDefault();
          closeShortcutsModal();
          return;
        }
        if (showSettingsModal.value) {
          e.preventDefault();
          closeSettingsModal();
          return;
        }
        if (showAboutModal.value) {
          e.preventDefault();
          closeAboutModal();
          return;
        }
        if (showAccountModal.value) {
          e.preventDefault();
          closeAccountModal();
          return;
        }
        if (showDramaDetailModal.value) {
          e.preventDefault();
          closeDramaDetail();
          return;
        }
        if (showSeasonsModal.value) {
          e.preventDefault();
          closeSeasonsModal();
          return;
        }
      }

      if (viewMode.value === 'theater') {
        // 注意：这里不要 resetControlsTimer()。快进/快退、静音、切集等快捷操作
        // 只用屏幕中间的 OSD 小字反馈；把上下控制条顶出来会很打断观感。
        releaseControlsSuppression();
        disarmContinuityGuard();
        const isSpace = e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar' || e.key?.toLowerCase() === 'k';
        if (isSpace) {
          e.preventDefault();
          e.target?.blur?.();
          togglePlay();
          showOSD(videoEl.value?.paused ? '已暂停' : '继续播放');
        } else if (e.code === 'ArrowUp' || e.code === 'PageUp' || e.key === 'ArrowUp' || e.key === 'PageUp') {
          e.preventDefault();
          e.target?.blur?.();
          playPrevEpisode();
        } else if (e.code === 'ArrowDown' || e.code === 'PageDown' || e.key === 'ArrowDown' || e.key === 'PageDown') {
          e.preventDefault();
          e.target?.blur?.();
          playNextEpisode();
        } else if (e.code === 'ArrowLeft' || e.key === 'ArrowLeft') {
          e.preventDefault();
          if (videoEl.value) videoEl.value.currentTime = Math.max(0, videoEl.value.currentTime - 5);
          showOSD('快退 5 秒');
        } else if (e.code === 'ArrowRight' || e.key === 'ArrowRight') {
          e.preventDefault();
          if (videoEl.value) videoEl.value.currentTime = Math.min(duration.value, videoEl.value.currentTime + 5);
          showOSD('快进 5 秒');
        } else if (e.key?.toLowerCase() === 'm') {
          e.preventDefault();
          toggleMute();
          showOSD(isMuted.value ? '静音' : '开启声音');
        } else if (e.key?.toLowerCase() === 'j') {
          e.preventDefault();
          e.target?.blur?.();
          sidebarOpen.value = !sidebarOpen.value;
          showOSD(sidebarOpen.value ? '显示选集侧栏' : '隐藏选集侧栏');
        } else if (e.key?.toLowerCase() === 'f') {
          e.preventDefault();
          e.target?.blur?.();
          toggleFullscreen();
        } else if (e.code === 'Escape' || e.key === 'Escape') {
          if (document.fullscreenElement) { document.exitFullscreen().catch(console.error); return; }
          if (Date.now() - fullscreenExitAt < 300) return;
          closeTheater();
        }
      }
    }

    function handleGlobalPointerDown(e) {
      if (showDanmakuSettings.value && !e.target?.closest?.('.danmaku-control')) showDanmakuSettings.value = false;
      if (viewMode.value !== 'theater') return;
      if (isTextEditingTarget(e.target) || e.target?.closest?.('.search-box')) return;
      const btn = e.target?.closest?.('button');
      if (btn) {
        btn.blur?.();
      }
    }

    function handleGlobalFocusIn(e) {
      if (viewMode.value !== 'theater') return;
      if (isTextEditingTarget(e.target) || e.target?.closest?.('.search-box')) return;
      // 避免控制按钮、全屏按钮、选集方块或滑块截留焦点，保持焦点常驻在播放器主体上
      if (e.target?.tagName === 'BUTTON' || (e.target?.tagName === 'INPUT' && e.target.type === 'range') || e.target?.tagName === 'SELECT') {
        e.target.blur?.();
        keepPlayerFocus();
      }
    }

    function handleGlobalClick(e) {
      if (showSpeedMenu.value && !e.target?.closest?.('.speed-selector')) showSpeedMenu.value = false;
      if (showQualityMenu.value && !e.target?.closest?.('.quality-selector')) showQualityMenu.value = false;
      if (showAppMenu.value && !e.target?.closest?.('.header-menu-container')) {
        showAppMenu.value = false;
      }
      if (viewMode.value !== 'theater') return;
      if (isTextEditingTarget(e.target) || e.target?.closest?.('.search-box')) return;
      const btn = e.target?.closest?.('button');
      if (btn) {
        btn.blur?.();
      }
      keepPlayerFocus();
    }

    onMounted(() => {
      fetchDeviceInfo();
      loadPreferences();
      loadSearchHistory();
      if (currentTab.value === 'recommend') loadRecommend(); else loadCatalog();
      loadAccountStatus();
      ensureDownloadPolling();
      window.addEventListener('keydown', handleKeyDown);
      window.addEventListener('scroll', handleWindowScroll, { passive: true });
      window.addEventListener('click', handleGlobalClick);
      window.addEventListener('mousemove', handleWindowMouseMove);
      document.addEventListener?.('pointerdown', handleGlobalPointerDown, true);
      document.addEventListener?.('focusin', handleGlobalFocusIn);
      window.addEventListener('pagehide', saveProgressNow);
      document.addEventListener?.('fullscreenchange', fullscreenChanged);
      if (navigator.mediaSession) {
        const actions = { play: () => videoEl.value?.play(), pause: () => videoEl.value?.pause(), previoustrack: playPrevEpisode, nexttrack: playNextEpisode };
        for (const [name, handler] of Object.entries(actions)) {
          try { navigator.mediaSession.setActionHandler(name, handler); } catch (_) {}
        }
      }
      // 定时每 4 秒静默上报进度
      progressTimer = setInterval(() => {
        if (viewMode.value === 'theater' && isPlaying.value) {
          saveProgressNow();
        }
      }, 4000);
    });

    onUnmounted(() => {
      bytevc2Session?.stop();
      stopDanmakuAnimation();
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('scroll', handleWindowScroll);
      window.removeEventListener('click', handleGlobalClick);
      window.removeEventListener('mousemove', handleWindowMouseMove);
      document.removeEventListener?.('pointerdown', handleGlobalPointerDown, true);
      document.removeEventListener?.('focusin', handleGlobalFocusIn);
      window.removeEventListener('pagehide', saveProgressNow);
      document.removeEventListener?.('fullscreenchange', fullscreenChanged);
      clearTimeout(toastTimer); clearTimeout(osdTimer);
      setControlsHidden(false);
      clearTimeout(controlsHideTimer);
      if (navigator.mediaSession) for (const name of ['play', 'pause', 'previoustrack', 'nexttrack']) {
        try { navigator.mediaSession.setActionHandler(name, null); } catch (_) {}
      }
      if (progressTimer) clearInterval(progressTimer);
      stopQrPolling();
      clearTimeout(pendingReserveTimer);
      clearPendingUncollect();
    });

    return {
      savePreferences, danmakuEnabled, showDanmakuSettings, danmakuRows, danmakuOpacity, danmakuFontSize, danmakuFontSizeMin: DANMAKU_FONT_SIZE_MIN, danmakuFontSizeMax: DANMAKU_FONT_SIZE_MAX, changeDanmakuFontSize, danmakuLayerHeight, danmakuSpeed, danmakuLikesPriority, toggleLikesPriority, prioritizeDanmakuItems, estimateDanmakuWidth, calculateRequiredGap, danmakuStatus, danmakuLayer, danmakuColor, toggleDanmaku, loadDanmaku,
      toastText, osdMessage, sidebarOpen, isScrubbing, previewTime, previewPercent, showPreview,
      isFullscreen, isControlsHidden, isSwitchingEpisode, bufferingVisible, resetControlsTimer, clearControlsTimer, setControlsHidden, handleWindowMouseMove,
      previewSeek, seekFromSlider, startScrubbing, finishScrubbing,
      viewMode,
      currentTab,
      searchKeyword, searchHistory, showSearchHistory, updateSearchHistory, selectSearchHistory, onSearchFocusOut,
      hotTags,
      currentDramas,
      currentPage,
      sortableCatalog, catalogSort, catalogGenre, catalogGenres, genreSlugs, changeCatalogFilters,
      loadingCatalog,
      hasMore,
      recommendItem,
      loadingRecommend,
      recommendError,
      recommendIdle,
      recommendVideoEl,
      recommendDetail,
      recommendEpIndex,
      recommendStreamUrl,
      recommendPlaying,
      recommendBuffering,
      toggleRecommendPlay,
      onRecommendEnded,
      onRecommendPreviewError,
      watchRecommendFull,
      videoEl,
      activeSeries,
      activeEpisodes,
      activeEpisodeIndex,
      isPlaying,
      isBuffering,
      videoErrorMessage,
      currentTime,
      duration,
      bufferedPercent,
      playedPercent,
      playbackRate, showSpeedMenu, selectSpeed, videoQuality, qualityOptions, qualityLabel, showQualityMenu, selectQuality,
      volume, volumePercent,
      isMuted,
      hevcSupported,
      currentGroup,
      currentStreamUrl,
      episodeGroups,
      currentGroupEpisodes,
      loadCatalog,
      loadRecommend,
      onRecommendWheel,
      handleSearch,
      quickSearch,
      switchTab,
      changePage,
      goHome,
      openTheater,
      closeTheater,
      switchEpisode,
      playPrevEpisode,
      playNextEpisode,
      hasPrevEpisode,
      hasNextEpisode,
      handlePlayerWheel,
      togglePlay,
      seekByClick,
      changeSpeed,
      changeVolume, stepVolume,
      toggleMute,
      toggleFullscreen,
      fitMode,
      toggleFitMode,
      handleVideoClick,
      onPlay,
      onPause,
      onCanPlay,
      onLoadedMetadata,
      onTimeUpdate,
      onEnded,
      onVideoError,
      retryCurrentEpisode,
      formatTime,
      isEpisodeWatched,
      onImageError,
      keepPlayerFocus,
      catalogError,
      showDramaDetailModal,
      detailSocialRating,
      detailSocialCount,
      seriesComments,
      showSeriesCommentsModal,
      openSeriesCommentsModal,
      closeSeriesCommentsModal,
      onSeriesCommentsModalKeydown,
      toggleSeriesCommentReplies,
      loadMoreSeriesCommentReplies,
      loadMoreSeriesComments,
      openDramaDetail,
      closeDramaDetail,
      onDramaModalKeydown,
      relatedSeasons,
      isCheckingSeasons,
      seriesBaseTitle, seasonsModalTitle,
      showSeasonsModal,
      sidebarTab,
      switchSidebarTab,
      downloadRange, downloadRangeOptions, downloadFromFirst, downloadCustomCount, downloadSmallFormat,
      downloadSelection, downloadStarting, downloadJobs,
      currentDownloadJob, downloadDoneCount, downloadFailedCount, downloadActionPending,
      downloadProgressPercent, startBatchDownload, cancelBatchDownload,
      pauseBatchDownload, resumeBatchDownload,
      downloadHasPending, downloadDoneEpisodes, playDownloadedEpisode,
      jobDoneCount, jobFailedCount, jobProgressPercent, jobStatusLabel, jobStatusClass,
      jobHasPending, jobDoneEpisodes, playDownloadedFromList, openDownloadJobTheater,
      deleteConfirmId, selectingJobId, deleteSelected,
      startSelectDelete, cancelSelectDelete, askDeleteAll, confirmDeleteSelected, onDoneItemClick,
      downloadDirPref, downloadDirInput, chooseDownloadDir, saveDownloadDirInput,
      titleCopied,
      copyDramaTitle,
      openSeasonsModal,
      closeSeasonsModal,
      onSeasonsModalKeydown,
      selectSeason,
      searchSeriesGlobally,
      openSeasonsModalFromDetail,
      parseSeasonInfo,
      fetchRelatedSeasons,
      showAppMenu,
      showAboutModal, appVersion, updateState, updateInfo, updateError, checkForUpdate,
      showShortcutsModal,
      toggleAppMenu,
      closeAppMenu,
      openAboutModal,
      closeAboutModal,
      openShortcutsModal,
      closeShortcutsModal,
      showSettingsModal, settingsTab, desktopSupport,
      bossKeySaved, bossKeyPending, bossKeyRecording, bossKeyCaptureInput,
      formatBossKeyDisplay,
      openSettingsModal, closeSettingsModal, switchSettingsTab,
      startBossKeyRecording, cancelBossKeyRecording, onBossKeyCapture,
      saveBossKey, clearBossKey,
      openLogDir,
      openLogFile,
      openGithubRepo,
      resetDevice,
      currentDeviceId,
      isResettingDevice,
      account, showAccountModal, accountTab, accountRecords, qr,
      reserveSubTab, reserveSubTabs, visibleRecordItems, switchReserveSubTab, recordKeyword, loadMoreHistory,
      cloudRecordKind, isCloudTab,
      openAccountModal, closeAccountModal, onAccountModalKeydown, switchAccountTab,
      startQrLogin, logoutAccount,
      sms, sendSmsLoginCode, verifySmsLogin, loadAccountRecords, playFromCloudRecord,
      relatedWorks, relatedWorksLoading, relatedWorksNotice, loadRelatedWorks,
      reservedIds, pendingReserveId, reservingId, askReserve,
      socialState, socialBusy, showComments, comments,
      formatCount, openComments, closeComments, loadMoreComments,
      commentLikeBusyId, toggleCommentLike, toggleCommentReplies, loadMoreCommentReplies,
      toggleLike, toggleCollect, favoriteBusy, isFavorite, pendingUncollectId, askUncollect, clearPendingUncollect,
      formatRecordTime, formatOnlineDate, recordProgressText
    };
  }
});
if (typeof window !== 'undefined') {
  window.__app = app.mount('#app');
} else {
  app.mount('#app');
}
