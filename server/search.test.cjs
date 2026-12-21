const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const sourceFile = path.join(__dirname, 'search.cjs');
const req = createRequire(sourceFile);

function load({ appSearch, openhongguo }) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(sourceFile, 'utf8'), {
    module,
    exports: module.exports,
    require(name) {
      if (name === '../src/native/hongguo-app-search') return { searchApp: appSearch };
      if (name === '../src/native/openhongguo-source') {
        return typeof openhongguo === 'function' ? { search: openhongguo } : openhongguo;
      }
      return req(name);
    },
    Date,
  }, { filename: sourceFile });
  return module.exports;
}

test('server search uses App results first and reuses their page cursor', async () => {
  const calls = [];
  const search = load({
    appSearch: async (_keyword, options) => {
      calls.push(options);
      return { success: true, results: [{ series_id: '1', series_title: '测试' }], page: options.page, hasMore: true,
        cursor: { search_id: 'cursor', next_offset: 20 } };
    },
    openhongguo: async () => assert.fail('fallback must not run'),
  });
  await search.search('测试', { page: 1, deadline: Date.now() + 1000 });
  await search.search('测试', { page: 2, deadline: Date.now() + 1000 });
  assert.deepEqual(calls[1].cursor, { search_id: 'cursor', next_offset: 20 });
});

test('server search falls back to signed openhongguo results instead of the blocked website API', async () => {
  const calls = [];
  const signal = new AbortController().signal;
  const search = load({
    appSearch: async () => { throw new Error('App search unavailable'); },
    openhongguo: async (keyword, options) => {
      calls.push({ keyword, options });
      return { success: true, results: [{ series_id: '2', series_title: '测试' }], page: options.page, hasMore: true,
        cursor: { value: 'next-cursor' } };
    },
  });
  const first = await search.search('测试', { page: 1, deadline: 12345, signal });
  const second = await search.search('测试', { page: 2, deadline: 23456 });
  assert.equal(first.results[0].series_id, '2');
  assert.deepEqual(calls[1].options.cursor, { value: 'next-cursor' });
  assert.equal(calls[1].options.deadline, 23456);
  assert.equal(calls[0].options.signal, signal);
  assert.equal(second.page, 2);
});

test('server search also falls back when App search succeeds with an empty page', async () => {
  let fallback = 0;
  const search = load({
    appSearch: async () => ({ success: true, results: [], page: 1, hasMore: false, cursor: null }),
    openhongguo: async () => {
      fallback++;
      return { success: true, results: [{ series_id: '3', series_title: '测试' }], page: 1, hasMore: false, cursor: { value: null } };
    },
  });
  const result = await search.search('测试', { page: 1, deadline: Date.now() + 1000 });
  assert.equal(fallback, 1);
  assert.equal(result.results[0].series_id, '3');
});

test('server search never passes an App cursor into openhongguo pagination', async () => {
  let fallbackCalls = 0;
  const search = load({
    appSearch: async (_keyword, options) => {
      if (options.page === 1) return { success: true, results: [{ series_id: '4', series_title: '测试' }], page: 1, hasMore: true,
        cursor: { search_id: 'app-cursor', next_offset: 20 } };
      throw new Error('App page two unavailable');
    },
    openhongguo: async () => {
      fallbackCalls++;
      return { success: true, results: [{ series_id: '5', series_title: '测试' }], page: 2, hasMore: false, cursor: { value: null } };
    },
  });
  await search.search('测试', { page: 1, deadline: Date.now() + 1000 });
  await assert.rejects(search.search('测试', { page: 2, deadline: Date.now() + 1000 }),
    error => error.status === 409 && /通道/.test(error.message));
  assert.equal(fallbackCalls, 0);
});

test('relevance filter and season metadata exclude unrelated results', async () => {
  const search = load({
    appSearch: async () => ({
      success: true, page: 1, hasMore: true, cursor: { search_id: 'c', next_offset: 20 },
      results: [
        { series_id: '10', series_title: '摊牌了，我的憨憨青梅是顶流大明星', episode_count: 62 },
        { series_id: '11', series_title: '别逃！校花对你蓄谋已久', episode_count: 143 },
      ],
    }),
    openhongguo: async () => ({ success: true, results: [], page: 1, hasMore: false, cursor: { value: null } }),
  });
  const result = await search.search('摊牌了，我的憨憨青梅是顶流大明星', { page: 1, deadline: Date.now() + 1000 });
  assert.equal(JSON.stringify(result.results.map(item => item.series_id)), JSON.stringify(['10']));
  assert.equal(result.results[0].season, 1);
});

test('multi-season albums are expanded, ordered by season and stop empty pagination', async () => {
  const search = load({
    appSearch: async () => ({
      success: true, page: 1, hasMore: true, cursor: { search_id: 'c', next_offset: 20 },
      results: [{ series_id: '10', series_title: '摊牌了，我的憨憨青梅是顶流大明星', episode_count: 62 }],
    }),
    openhongguo: {
      search: async () => assert.fail('fallback must not run'),
      seasons: async () => ({
        album_id: 'album-1', title: '摊牌了，我的憨憨青梅是顶流大明星',
        seasons: [
          { series_id: '10', title: '摊牌了，我的憨憨青梅是顶流大明星', index: 1, episode_count: 62 },
          { series_id: '12', title: '摊牌了，我的憨憨青梅是顶流大明星2', index: 2, episode_count: 177 },
          { series_id: '13', title: '摊牌了，我的憨憨青梅是顶流大明星第三季', index: 3, episode_count: 122 },
          { series_id: '14', title: '摊牌了，我的憨憨青梅是顶流大明星5', index: 5, episode_count: 0 },
        ],
      }),
    },
  });
  const result = await search.search('摊牌了，我的憨憨青梅是顶流大明星', { page: 1, deadline: Date.now() + 1000 });
  assert.equal(JSON.stringify(result.results.map(item => [item.series_id, item.season])), JSON.stringify([['10', 1], ['12', 2], ['13', 3]]));
  assert.equal(result.results.every(item => item.multi_season), true);
  assert.equal(result.hasMore, false);
});
