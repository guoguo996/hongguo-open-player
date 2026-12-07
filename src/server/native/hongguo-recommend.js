// 首页「推荐」feed：App 首页单列推荐，首屏 bookmall/tab/v1/（tab_type=16），
// 服务端开启单列无限流（bottom_unlimited + client_template=7）后改走 cell/change/v1/ 续刷。
// 协议证据：N3urda/hongguoTV RecommendationFeed.kt（参数、cellFlow 提取、响应归一化与去重收敛）。
const { signedMetadataRequest, requestJson, parseSearchInteger } = require('./app-source');
const { catalogCover } = require('./hongguo-app-catalog');
const { cleanTitle } = require('./hongguo-app-search');

const TAB_API = '/reading/bookapi/bookmall/tab/v1/';
const CELL_API = '/reading/bookapi/bookmall/cell/change/v1/';
const SITE = 'https://hongguoduanju.com';
const TIMEOUT_MS = 12000;
const FEED_RESPONSE_LIMIT = 16 * 1024 * 1024;
const MAX_BATCH_TRIES = 3;   // 单轮内重复批最多尝试次数（has_more=false 仍可能下发新卡）
const MAX_ROUNDS = 3;        // 会话重置轮数上限，避免无限刷
const MAX_SEEN = 2000;
const FILTER_IDS_LIMIT = 200; // filter_ids 只带最近看过的 ID，避免查询串过长
const MIX_EVERY = 4; // 每 4 部推荐混入 1 部热门/分类内容
const CATALOG_CACHE_MS = 5 * 60 * 1000;
const PERSONALIZED_RETRY_MS = 5 * 60 * 1000;
const CATALOG_CATEGORIES = ['hot-drama', 'real-drama', 'comic-drama'];

const appError = (message, code = 'APP_SCHEMA') => Object.assign(new Error(message), { code });
const state = {
  session: '', offset: 0, cellFlow: null,
  seen: new Set(), watched: new Set(), queue: [],
  emitted: 0, catalogIndex: 0, catalogCache: new Map(), loadedStore: null,
  profileKey: 'anonymous', desiredPersonalized: false, feedMode: 'anonymous', personalizedRetryAt: 0,
};
let pending = Promise.resolve();

function resetRecommend() {
  state.session = '';
  state.offset = 0;
  state.cellFlow = null;
  state.seen.clear();
  state.watched.clear();
  state.queue.length = 0;
  state.emitted = 0;
  state.catalogIndex = 0;
  state.catalogCache.clear();
  state.loadedStore = null;
  state.profileKey = 'anonymous';
  state.desiredPersonalized = false;
  state.feedMode = 'anonymous';
  state.personalizedRetryAt = 0;
}

function restartSession() {
  state.session = '';
  state.offset = 0;
  state.cellFlow = null;
}

function prepareRecommendationState(options) {
  const profileKey = options.profileKey || 'anonymous';
  const desiredPersonalized = typeof options.fetchFeed === 'function';
  const changed = state.profileKey !== profileKey || state.desiredPersonalized !== desiredPersonalized;
  if (changed) {
    restartSession();
    state.queue.length = 0;
    state.emitted = 0;
    state.profileKey = profileKey;
    state.desiredPersonalized = desiredPersonalized;
    state.feedMode = desiredPersonalized ? 'personalized' : 'anonymous';
    state.personalizedRetryAt = 0;
    return;
  }
  if (desiredPersonalized && state.feedMode === 'anonymous' && Date.now() >= state.personalizedRetryAt) {
    restartSession();
    state.queue.length = 0;
    state.emitted = 0;
    state.feedMode = 'personalized';
  }
}

function shuffle(items, random = Math.random) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

function isEligible(item) {
  const id = String(item?.series_id || '');
  return /^\d{1,30}$/.test(id) && !state.seen.has(id) && !state.watched.has(id);
}

function loadRecommendContext(store) {
  if (!store) {
    state.watched.clear();
    return;
  }
  try {
    if (state.loadedStore !== store) {
      state.seen = new Set(store.getRecommendSeen?.() || []);
      state.loadedStore = store;
    }
    state.watched = new Set((store.getHistory?.() || []).map(item => String(item.series_id)).filter(id => /^\d{1,30}$/.test(id)));
  } catch (_) { /* 存储读取失败时仍允许推荐，只是本次不做历史排除 */ }
}

async function rememberSeen(id, store = state.loadedStore) {
  state.seen.add(id);
  if (state.seen.size > MAX_SEEN) state.seen.delete(state.seen.values().next().value);
  if (store?.rememberRecommend) {
    try { await store.rememberRecommend(id); } catch (_) { /* 推荐不等同于关键写操作，落盘失败时保留内存去重 */ }
  }
}

/** tab_type=16 的 tab 节点；续刷响应先归一化成同构再解析。 */
function feedTab(payload) {
  if (!payload || typeof payload !== 'object' || Number(payload.code) !== 0) {
    throw appError(`推荐暂不可用（错误码 ${Number(payload?.code ?? -1)}）`, 'APP_BUSINESS');
  }
  const tabs = payload?.data?.tab_item;
  const tab = Array.isArray(tabs) ? tabs.find(item => String(item?.tab_type) === '16') : null;
  if (!tab) throw appError('推荐数据格式已变化');
  return tab;
}

/** 只接受服务端明确启用且标识完整的单列续刷上下文。 */
function discoverCellFlow(tab) {
  if (tab.bottom_unlimited !== true || Number(tab.client_template) !== 7) return null;
  const firstCell = Array.isArray(tab.cell_data) ? tab.cell_data[0] : null;
  const cellId = String(firstCell?.cell_id_str || firstCell?.cell_id || '');
  const planId = String(tab.bookstore_id || '');
  const versionTag = String(tab.version_tag || '');
  if (!/^[1-9]\d{0,29}$/.test(cellId) || !/^[1-9]\d{0,29}$/.test(planId)
    || !versionTag || versionTag.length > 4096 || /[\r\n\0]/.test(versionTag)) return null;
  return { cellId, planId, versionTag };
}

/** 展平 cell_data→cell_data→video_data，归一化成目录卡片结构。 */
function parseFeed(payload) {
  let source = payload;
  // 续刷响应：data.cell_view 包一层，归一化成 tab 结构复用同一解析。
  if (payload?.data?.cell_view && !Array.isArray(payload?.data?.tab_item)) {
    const view = payload.data.cell_view;
    const cell = Array.isArray(view.cell_data) ? view : { cell_data: [view] };
    source = { code: 0, data: { tab_item: [{ tab_type: 16, session_id: payload.data.session_id, cell_data: [cell] }] } };
  }
  const tab = feedTab(source);
  const session = String(tab.session_id || '');
  if (session.length > 4096 || /[\r\n\0]/.test(session)) throw appError('推荐分页标记无效');
  const rows = (Array.isArray(tab.cell_data) ? tab.cell_data : []).flatMap(cell =>
    (Array.isArray(cell?.cell_data) ? cell.cell_data : []).flatMap(card =>
      (Array.isArray(card?.video_data) ? card.video_data : []).map(video => video?.video_detail || video)));
  const items = [];
  const seenHere = new Set();
  for (const row of rows) {
    const id = String(row?.series_id || row?.book_id || '');
    const title = cleanTitle(row?.series_title || row?.book_name || row?.title);
    if (!/^\d{1,24}$/.test(id) || !title || seenHere.has(id) || !isEligible({ series_id: id })) continue;
    seenHere.add(id);
    items.push({
      series_id: id, series_title: title,
      cover: catalogCover(String(row?.series_cover || row?.cover || '')),
      episode_count: parseSearchInteger(row?.episode_cnt) || 0,
      description: cleanTitle(row?.series_intro || row?.video_desc),
      tags: Array.isArray(row?.sub_title_list) ? row.sub_title_list.map(item => cleanTitle(item?.content)).filter(Boolean).slice(0, 4) : [],
      source: 'hongguo', url: `${SITE}/detail?series_id=${id}`
    });
  }
  return { items, session, rawCount: rows.length, cellFlow: discoverCellFlow(tab) };
}

async function fetchAnonymousBatch(apiPath, values) {
  const signed = signedMetadataRequest(apiPath, values);
  // feed 响应里 series_id/book_id/vid 是 19 位数字字面量，必须防精度丢失（丢精度会变成 ...000，查分集必 404）
  return requestJson(signed.url, {
    method: 'GET', headers: signed.headers, maxContentLength: FEED_RESPONSE_LIMIT,
    jsonGuardKeys: ['series_id', 'book_id', 'vid', 'item_id'],
  }, Date.now() + TIMEOUT_MS);
}

async function fetchBatch(random = Math.random, options = {}) {
  const flow = state.cellFlow;
  const values = {
    tab_type: '16', bottom_tab_type: '7', landing_bottom_tab_type: '7',
    offset: String(state.offset), client_req_type: state.offset === 0 ? '1' : '2'
  };
  if (state.session) values.session_id = state.session;
  if (flow) {
    values.cell_id = flow.cellId;
    values.plan_id = flow.planId;
    values.version_tag = flow.versionTag;
    values.client_template = '7';
    values.change_type = '0';
    values.client_req_type = '2';
    values.filter_ids = [...state.seen, ...state.watched].slice(-FILTER_IDS_LIMIT).join(',');
  }
  const apiPath = flow ? CELL_API : TAB_API;
  const personalized = state.feedMode === 'personalized' && typeof options.fetchFeed === 'function';
  let parsed;
  try {
    const payload = personalized
      ? await options.fetchFeed(apiPath, values)
      : await fetchAnonymousBatch(apiPath, values);
    parsed = parseFeed(payload);
  } catch (error) {
    if (!personalized) throw error;
    state.feedMode = 'anonymous';
    state.personalizedRetryAt = Date.now() + PERSONALIZED_RETRY_MS;
    restartSession();
    state.queue.length = 0;
    state.emitted = 0;
    return fetchBatch(random, options);
  }
  state.session = parsed.session || state.session;
  state.offset += parsed.rawCount;
  // 续刷上下文只在首屏 tab 响应里发现一次；后续沿用。
  if (!flow && parsed.cellFlow) state.cellFlow = parsed.cellFlow;
  // 匿名流打乱首批避免冷启动顺序固定；登录态保留官方个性化排序。
  return state.loadedStore && !personalized ? shuffle(parsed.items, random) : parsed.items;
}

function takeEligibleFromQueue() {
  while (state.queue.length) {
    const item = state.queue.shift();
    if (isEligible(item)) return item;
  }
  return null;
}

async function fetchCatalogItem({ catalog, random = Math.random } = {}) {
  if (!catalog?.browseList) return null;
  for (let i = 0; i < CATALOG_CATEGORIES.length; i += 1) {
    const category = CATALOG_CATEGORIES[state.catalogIndex++ % CATALOG_CATEGORIES.length];
    let entry = state.catalogCache.get(category);
    if (!entry || entry.expires <= Date.now()) {
      try {
        const data = await catalog.browseList({ category, page: 1 });
        entry = {
          items: shuffle(Array.isArray(data?.results) ? data.results : [], random),
          expires: Date.now() + CATALOG_CACHE_MS,
        };
        state.catalogCache.set(category, entry);
      } catch (_) {
        state.catalogCache.delete(category);
        continue;
      }
    }
    while (entry.items.length) {
      const item = entry.items.shift();
      if (isEligible(item)) return item;
    }
  }
  return null;
}

async function finishRecommendation(item, store = state.loadedStore) {
  await rememberSeen(item.series_id, store);
  state.emitted += 1;
  return { success: true, item };
}

function recommendError(error) {
  const message = /TIMEOUT|ETIMEDOUT|ECONNABORTED/.test(error.code || '') ? '推荐加载超时，请重试'
    : error.code?.startsWith('APP_') ? error.message : '推荐网络请求失败，请稍后重试';
  return { success: false, error: message };
}

async function doGetNext(options = {}) {
  const random = options.random || Math.random;
  const store = options.store || state.loadedStore;
  try {
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      for (let attempt = 0; attempt < MAX_BATCH_TRIES; attempt += 1) {
        // 每 4 部插入一部热门/分类内容，打破匿名推荐流同类型扎堆。
        if (state.emitted > 0 && state.emitted % MIX_EVERY === 0) {
          const mixed = await fetchCatalogItem({ catalog: options.catalog, random });
          if (mixed) return finishRecommendation(mixed, store);
        }
        const queued = takeEligibleFromQueue();
        if (queued) return finishRecommendation(queued, store);
        let items;
        try {
          items = await fetchBatch(random, options);
        } catch (error) {
          // 110 一类旧会话校验拒绝：丢掉 session/offset 从头拉一次（与参考实现一致）。
          if (state.session && (error.code === 'APP_BUSINESS' || error.code === 'APP_SCHEMA')) {
            restartSession();
            continue;
          }
          throw error;
        }
        for (const item of items) {
          if (isEligible(item)) state.queue.push(item);
        }
        const item = takeEligibleFromQueue();
        if (item) return finishRecommendation(item, store);
      }
      // 整轮都是重复卡：重置服务端会话再试（本地 seen 继续去重）。
      restartSession();
    }
    const mixed = await fetchCatalogItem({ catalog: options.catalog, random });
    if (mixed) return finishRecommendation(mixed, store);
    return { success: false, error: '推荐暂时刷不出新内容，请稍后再试' };
  } catch (error) {
    const mixed = await fetchCatalogItem({ catalog: options.catalog, random });
    if (mixed) return finishRecommendation(mixed, store);
    return recommendError(error);
  }
}

/** 每次返回一部未看过、未推荐过的剧；并发请求串行化，避免游标竞态。 */
function nextRecommend(options = {}) {
  const task = pending.then(async () => {
    prepareRecommendationState(options);
    loadRecommendContext(options.store);
    return doGetNext(options);
  });
  pending = task.catch(() => {});
  return task;
}

module.exports = { nextRecommend, resetRecommend, parseFeed, shuffle };