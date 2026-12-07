const { test } = require('node:test');
const assert = require('node:assert/strict');

// 用受控的 requestJson/signedMetadataRequest 替换 app-source，隔离网络与签名，
// 其余导出（parseSearchInteger 等）沿用真实实现。需在加载 recommend 及其依赖前注入缓存。
const appSourcePath = require.resolve('../../src/server/native/app-source');
const realAppSource = require(appSourcePath);
let mockHandler = async () => { throw new Error('未设置 mock'); };
const captured = [];
const stub = {
  ...realAppSource,
  signedMetadataRequest: (apiPath, values) => {
    captured.push({ path: apiPath, values });
    return { url: `https://stub.test${apiPath}`, headers: {} };
  },
  requestJson: async (url, options) => mockHandler(url, options)
};
require.cache[appSourcePath] = { id: appSourcePath, filename: appSourcePath, loaded: true, exports: stub };
for (const name of ['hongguo-recommend', 'hongguo-app-catalog', 'hongguo-app-search']) {
  delete require.cache[require.resolve(`../../src/server/native/${name}`)];
}
const recommend = require('../../src/server/native/hongguo-recommend');

const video = (id, title) => ({ series_id: id, series_title: title, cover: 'https://p3-novel.byteimg.com/x.jpg', episode_cnt: 10, series_intro: '简介' });
const tabPayload = (videos, extra = {}) => ({
  code: 0,
  data: { tab_item: [{ tab_type: 16, session_id: 'sess', cell_data: [{ cell_id_str: '747009', cell_data: [{ video_data: videos }] }], ...extra }] }
});
const cellPayload = videos => ({ code: 0, data: { session_id: 'sess2', cell_view: { cell_data: [{ video_data: videos }] } } });

test('推荐首屏走 tab/v1，队列内续发不再请求；开启单列无限流后改走 cell/change/v1 续刷', async () => {
  recommend.resetRecommend();
  captured.length = 0;
  let call = 0;
  mockHandler = async () => {
    call += 1;
    if (call === 1) return tabPayload([video('111', '剧一'), video('222', '剧二')],
      { bottom_unlimited: true, client_template: 7, bookstore_id: '123', version_tag: 'vt' });
    return cellPayload([video('333', '剧三')]);
  };
  const r1 = await recommend.nextRecommend();
  assert.equal(r1.success, true);
  assert.equal(r1.item.series_id, '111');
  assert.equal(captured[0].path, '/reading/bookapi/bookmall/tab/v1/');
  assert.equal(captured[0].values.tab_type, '16');
  assert.equal(captured[0].values.client_req_type, '1');
  // 第二部来自同一批队列，不产生新请求
  const r2 = await recommend.nextRecommend();
  assert.equal(r2.item.series_id, '222');
  assert.equal(captured.length, 1);
  // 队列耗尽后续刷，走 cell/change/v1 且携带 cellFlow 与 filter_ids
  const r3 = await recommend.nextRecommend();
  assert.equal(r3.item.series_id, '333');
  assert.equal(captured[1].path, '/reading/bookapi/bookmall/cell/change/v1/');
  assert.equal(captured[1].values.cell_id, '747009');
  assert.equal(captured[1].values.plan_id, '123');
  assert.equal(captured[1].values.version_tag, 'vt');
  assert.equal(captured[1].values.client_template, '7');
  assert.match(captured[1].values.filter_ids, /111,222/);
});

test('整批重复时重置会话重试，最终收敛为失败而不死循环', async () => {
  recommend.resetRecommend();
  captured.length = 0;
  mockHandler = async () => tabPayload([video('111', '剧一')]);
  const r1 = await recommend.nextRecommend();
  assert.equal(r1.item.series_id, '111');
  const before = captured.length;
  const r2 = await recommend.nextRecommend();
  assert.equal(r2.success, false);
  assert.ok(r2.error);
  // 有界重试：不会无限请求
  assert.ok(captured.length - before <= 9);
});

test('带会话时收到业务拒绝（如 110）会丢弃旧会话从头重拉一次', async () => {
  recommend.resetRecommend();
  captured.length = 0;
  let call = 0;
  mockHandler = async () => {
    call += 1;
    if (call === 1) return tabPayload([video('111', '剧一')]);
    if (call === 2) return { code: 110 };
    return tabPayload([video('222', '剧二')]);
  };
  const r1 = await recommend.nextRecommend();
  assert.equal(r1.item.series_id, '111');
  const r2 = await recommend.nextRecommend();
  assert.equal(r2.success, true);
  assert.equal(r2.item.series_id, '222');
  // 重拉时已丢弃旧 session_id
  assert.equal(captured[2].values.session_id, undefined);
});

test('persistent seen ids and watch history exclude repeats across resets', async () => {
  recommend.resetRecommend();
  captured.length = 0;
  const seen = new Set(['111']);
  const watched = new Set(['222']);
  const store = {
    getRecommendSeen: () => [...seen],
    getHistory: () => [...watched].map(series_id => ({ series_id })),
    rememberRecommend: async series_id => { seen.add(series_id); },
  };
  mockHandler = async () => tabPayload([video('111', '已推荐'), video('222', '已看过'),
    video('333', '新剧三'), video('444', '新剧四')]);

  const first = await recommend.nextRecommend({ store, random: () => 0 });
  assert.equal(first.success, true);
  assert.ok(!['111', '222'].includes(first.item.series_id));
  assert.ok(seen.has(first.item.series_id));

  recommend.resetRecommend();
  const second = await recommend.nextRecommend({ store, random: () => 0 });
  assert.equal(second.success, true);
  assert.notEqual(second.item.series_id, first.item.series_id);
  assert.ok(!['111', '222', first.item.series_id].includes(second.item.series_id));
});

test('every fourth recommendation mixes in hot or category content', async () => {
  recommend.resetRecommend();
  captured.length = 0;
  const seen = new Set();
  const store = {
    getRecommendSeen: () => [...seen],
    getHistory: () => [],
    rememberRecommend: async series_id => { seen.add(series_id); },
  };
  const catalogCalls = [];
  const catalog = {
    browseList: async options => {
      catalogCalls.push(options.category);
      return { results: [{ series_id: '900', series_title: '热门混排剧' }] };
    },
  };
  mockHandler = async () => tabPayload(['111', '222', '333', '444', '555'].map(id => video(id, `剧${id}`)));

  const ids = [];
  for (let i = 0; i < 5; i += 1) {
    const result = await recommend.nextRecommend({ store, catalog, random: () => 0 });
    assert.equal(result.success, true);
    ids.push(result.item.series_id);
  }
  assert.equal(ids[4], '900');
  assert.deepEqual(catalogCalls, ['hot-drama']);
  assert.ok(seen.has('900'));
  assert.deepEqual(recommend.shuffle([1, 2, 3], () => 0), [2, 3, 1]);
});

test('登录态优先使用官方个性化 feed 并保留官方顺序', async () => {
  recommend.resetRecommend();
  captured.length = 0;
  const seen = new Set();
  const store = {
    getRecommendSeen: () => [...seen],
    getHistory: () => [],
    rememberRecommend: async series_id => { seen.add(series_id); },
  };
  const calls = [];
  const fetchFeed = async (apiPath, values) => {
    calls.push({ apiPath, values });
    return tabPayload([video('111', '官方推荐一'), video('222', '官方推荐二')]);
  };
  mockHandler = async () => tabPayload([video('999', '匿名推荐')]);

  const first = await recommend.nextRecommend({ store, profileKey: 'account:1', fetchFeed, random: () => 0 });
  const second = await recommend.nextRecommend({ store, profileKey: 'account:1', fetchFeed, random: () => 0 });
  assert.equal(first.item.series_id, '111');
  assert.equal(second.item.series_id, '222');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].apiPath, '/reading/bookapi/bookmall/tab/v1/');
  assert.equal(captured.length, 0);
});

test('官方个性化推荐失败时回退匿名流，并在冷却期内不重复请求个性化接口', async () => {
  recommend.resetRecommend();
  captured.length = 0;
  const seen = new Set();
  const store = {
    getRecommendSeen: () => [...seen],
    getHistory: () => [],
    rememberRecommend: async series_id => { seen.add(series_id); },
  };
  let personalizedCalls = 0;
  const fetchFeed = async () => {
    personalizedCalls += 1;
    throw new Error('官方个性化推荐暂不可用');
  };
  mockHandler = async () => tabPayload([video('301', '匿名推荐')]);

  const first = await recommend.nextRecommend({ store, profileKey: 'account:1', fetchFeed, random: () => 0 });
  assert.equal(first.success, true);
  assert.equal(first.item.series_id, '301');
  assert.equal(personalizedCalls, 1);
  assert.equal(captured.length, 1);

  mockHandler = async () => tabPayload([video('401', '匿名推荐二')]);
  const second = await recommend.nextRecommend({ store, profileKey: 'account:1', fetchFeed, random: () => 0 });
  assert.equal(second.item.series_id, '401');
  assert.equal(personalizedCalls, 1);
  assert.equal(captured.length, 2);
});

test('切换账号时重置个性化会话，避免沿用上一个账号的 cellFlow', async () => {
  recommend.resetRecommend();
  captured.length = 0;
  const seen = new Set();
  const store = {
    getRecommendSeen: () => [...seen],
    getHistory: () => [],
    rememberRecommend: async series_id => { seen.add(series_id); },
  };
  const firstAccountCalls = [];
  const secondAccountCalls = [];
  const firstFetch = async (apiPath, values) => {
    firstAccountCalls.push({ apiPath, values });
    return tabPayload([video('111', '账号一推荐')], {
      bottom_unlimited: true, client_template: 7, bookstore_id: '123', version_tag: 'vt',
    });
  };
  const secondFetch = async (apiPath, values) => {
    secondAccountCalls.push({ apiPath, values });
    return tabPayload([video('222', '账号二推荐')]);
  };

  const first = await recommend.nextRecommend({ store, profileKey: 'account:1', fetchFeed: firstFetch });
  const second = await recommend.nextRecommend({ store, profileKey: 'account:2', fetchFeed: secondFetch });
  assert.equal(first.item.series_id, '111');
  assert.equal(second.item.series_id, '222');
  assert.equal(firstAccountCalls.length, 1);
  assert.equal(secondAccountCalls.length, 1);
  assert.equal(secondAccountCalls[0].apiPath, '/reading/bookapi/bookmall/tab/v1/');
  assert.equal(secondAccountCalls[0].values.offset, '0');
  assert.equal(secondAccountCalls[0].values.session_id, undefined);
  assert.equal(secondAccountCalls[0].values.cell_id, undefined);
});

test('parseFeed 归一化续刷 cell_view 并按 seen 去重', async () => {
  recommend.resetRecommend();
  const parsed = recommend.parseFeed(cellPayload([video('111', '剧一'), video('111', '剧一重复'), video('222', '剧二')]));
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.session, 'sess2');
  assert.equal(parsed.rawCount, 3);
});