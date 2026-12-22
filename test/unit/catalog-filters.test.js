const { test } = require('node:test');
const assert = require('node:assert/strict');
const source = require('../../src/server/native/app-source');

test('分类请求按排序和题材隔离缓存、分页游标，并拒绝不支持的排序', async t => {
  const calls = [];
  t.mock.method(source, 'signedMetadataRequest', (_api, _values, body) => ({ url: 'fixture', body }));
  t.mock.method(source, 'requestJson', (_url, { data: body }) => {
    const sort = body.select_items.sort[0];
    const genre = body.select_items.category_dim_theme[0] || '';
    calls.push([sort, genre, body.offset, body.session_id]);
    return { code: 0, data: {
      has_more: true, next_offset: body.offset + 30, session_id: sort + genre,
      video_data: [{ series_id: '123456', title: '测试剧', content_type: 1004 }],
      selector_rows: body.need_selector_panel ? [{ type: 'category_dim_theme', items: [
        { selector_item_id: 'cate_5958', show_name: '古装' },
      ] }] : [],
    } };
  });
  const service = require('../../src/server/services/dramaService');
  const browse = (sort, genre, page = 1) => service.catalog({ category: 'comic-drama', sort, genre, page });
  await browse();
  await browse('online_time');
  await browse('online_time', 'cate_5958');
  await browse('hot_collect', 'cate_5958');
  await browse('online_time', 'cate_5958');
  const next = await browse('online_time', 'cate_5958', 2);
  assert.deepEqual(next.genres, [{ label: '古装', slug: 'cate_5958' }]);
  await browse('hot_collect', 'cate_5958', 2);
  await assert.rejects(browse('unknown'), { status: 400 });
  await assert.rejects(service.catalog({ category: 'hot-drama', sort: 'hot_collect' }), { status: 400 });
  assert.deepEqual(calls, [
    ['hot_score', '', 0, ''],
    ['online_time', '', 0, ''],
    ['online_time', 'cate_5958', 0, ''],
    ['hot_collect', 'cate_5958', 0, ''],
    ['online_time', 'cate_5958', 30, 'online_timecate_5958'],
    ['hot_collect', 'cate_5958', 30, 'hot_collectcate_5958'],
  ]);
});
