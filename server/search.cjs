const { searchApp } = require('../src/native/hongguo-app-search');
const openhongguo = require('../src/native/openhongguo-source');
const cursors = new Map();
const albumCache = new Map();

function normalizeText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}
function queryParts(keyword) {
  const raw = String(keyword ?? '').normalize('NFKC').toLowerCase();
  return [...new Set(raw.split(/[\s\p{P}\p{S}]+/u).map(normalizeText).filter(Boolean))];
}
function matchScore(keyword, title) {
  const qn = normalizeText(keyword), tn = normalizeText(title);
  if (!qn || !tn) return 0;
  if (tn === qn) return 1000;
  if (tn.startsWith(qn)) return 900 + Math.round(50 * qn.length / tn.length);
  if (tn.includes(qn)) return 800 + Math.round(40 * qn.length / tn.length);
  const parts = queryParts(keyword).map(normalizeText).filter(Boolean);
  if (parts.length > 1 && parts.every(part => tn.includes(part))) return 700 + Math.round(30 * qn.length / tn.length);
  return 0;
}
const CN_DIGITS = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function chineseNumber(value) {
  const text = String(value || '');
  if (/^\d+$/.test(text)) return Number(text);
  if (text === '十') return 10;
  let total = 0, current = 0;
  for (const ch of text) {
    if (CN_DIGITS[ch] != null) current = CN_DIGITS[ch];
    else if (ch === '十') { total += (current || 1) * 10; current = 0; }
    else if (ch === '百') { total += (current || 1) * 100; current = 0; }
    else if (ch === '零' || ch === '〇') current = 0;
    else return 0;
  }
  return total + current;
}
function parseSeason(title) {
  const raw = String(title || '').normalize('NFKC');
  let match = raw.match(/第\s*([一二三四五六七八九十百零〇两\d]+)\s*[季部]/u);
  if (match) {
    const number = chineseNumber(match[1]);
    if (number >= 1 && number <= 99) return number;
  }
  match = raw.match(/(\d{1,2})\s*$/u);
  if (match) {
    const number = Number(match[1]);
    if (number >= 2 && number <= 20) return number;
  }
  return 1;
}
function baseTitleKey(title) {
  let text = String(title || '').normalize('NFKC');
  text = text.replace(/第\s*[一二三四五六七八九十百零〇两\d]+\s*[季部]\s*$/u, '');
  text = text.replace(/[\s\-_·]*\d{1,2}\s*$/u, '');
  return normalizeText(text);
}
function filterRelevant(keyword, results) {
  const out = [];
  for (const item of Array.isArray(results) ? results : []) {
    const title = String(item?.series_title || '').trim();
    const score = matchScore(keyword, title);
    if (!score) continue;
    const season = parseSeason(title);
    out.push({
      ...item,
      season,
      multi_season: item.multi_season === true || season > 1,
      _score: score,
      _baseKey: baseTitleKey(title),
    });
  }
  return out;
}
function orderResults(keyword, results) {
  const groups = new Map();
  results.forEach((item, index) => {
    const key = item._baseKey || baseTitleKey(item.series_title);
    if (!groups.has(key)) groups.set(key, { key, items: [], order: index, score: 0, best: 0 });
    const group = groups.get(key);
    group.items.push(item);
    const score = matchScore(keyword, key) || item._score;
    group.score = Math.max(group.score, score, item._fromAlbum ? 800 : 0);
    group.best = Math.max(group.best, item._score);
  });
  const ordered = [...groups.values()].sort((a, b) => b.score - a.score || b.best - a.best || a.order - b.order);
  const flattened = [];
  for (const group of ordered) {
    group.items.sort((a, b) => (a.season || 1) - (b.season || 1) || b._score - a._score
      || String(a.series_title).localeCompare(String(b.series_title), 'zh-Hans-CN'));
    for (const item of group.items) flattened.push(item);
  }
  return flattened;
}
async function lookupAlbum(seriesId, options) {
  const id = String(seriesId);
  const cached = albumCache.get(id);
  if (cached && cached.expires > Date.now()) return cached.album;
  let album = null;
  try {
    const remaining = Number(options?.deadline) > 0 ? Number(options.deadline) - Date.now() : 6000;
    if (remaining <= 200) return null;
    const result = await openhongguo.seasons(id, {
      deadline: Date.now() + Math.min(6000, remaining),
      signal: options?.signal,
    });
    const playable = Array.isArray(result?.seasons) ? result.seasons.filter(season => season.episode_count > 0) : [];
    album = playable.length > 1 ? { ...result, playable } : null;
  } catch (error) {
    if (options?.signal?.aborted) throw error;
    album = null;
  }
  const expires = Date.now() + (album ? 10 * 60 * 1000 : 2 * 60 * 1000);
  albumCache.set(id, { album, expires });
  if (album) {
    for (const season of album.playable) {
      if (String(season.series_id) !== id) albumCache.set(String(season.series_id), { album, expires });
    }
  }
  while (albumCache.size > 300) albumCache.delete(albumCache.keys().next().value);
  return album;
}
async function expandAlbums(keyword, results, options) {
  const deadline = Number(options?.deadline) > 0 ? Number(options.deadline) : Date.now() + 20000;
  const candidates = results.filter(item => item._score >= 700)
    .sort((a, b) => b._score - a._score).slice(0, 3);
  if (!candidates.length) return { expanded: false, albumBaseKeys: new Set() };
  const byId = new Map(results.map(item => [String(item.series_id), item]));
  const covered = new Set();
  const albumBaseKeys = new Set();
  let expanded = false;
  for (const candidate of candidates) {
    if (Date.now() + 300 >= deadline) break;
    const seriesId = String(candidate.series_id);
    if (covered.has(seriesId)) continue;
    let album = null;
    try { album = await lookupAlbum(seriesId, { signal: options?.signal, deadline }); } catch { break; }
    if (!album) continue;
    const baseKey = baseTitleKey(album.title || album.playable[0]?.title || '');
    let added = 0;
    for (const season of album.playable) {
      covered.add(String(season.series_id));
      const title = String(season.title || '').trim();
      const score = matchScore(keyword, title);
      if (!score) continue;
      const index = Number(season.index) || parseSeason(title) || 1;
      const existing = byId.get(String(season.series_id));
      if (existing) {
        existing.season = index;
        existing.multi_season = true;
        existing._fromAlbum = true;
        existing._score = Math.max(existing._score, score);
        existing._baseKey = baseKey || existing._baseKey;
        if (!existing.cover && season.cover) existing.cover = season.cover;
        added++;
      } else {
        const item = {
          series_id: String(season.series_id),
          series_title: title,
          cover: season.cover || '',
          episode_count: Number(season.episode_count) || 0,
          season: index,
          multi_season: true,
          source: 'album',
          _score: score,
          _baseKey: baseKey || baseTitleKey(title),
          _fromAlbum: true,
        };
        byId.set(item.series_id, item);
        results.push(item);
        added++;
      }
    }
    if (added) { expanded = true; albumBaseKeys.add(baseKey); }
  }
  return { expanded, albumBaseKeys };
}
async function rawSearch(keyword, options) {
  const page = options.page;
  const key = `${keyword}:${page}`, cached = cursors.get(key);
  const remember = (result, channel) => {
    if (result.hasMore) cursors.set(`${keyword}:${page + 1}`, {
      channel, cursor: result.cursor, expires: Date.now() + 300000,
    });
    while (cursors.size > 100) cursors.delete(cursors.keys().next().value);
    return result;
  };
  const usable = cached && cached.expires > Date.now();
  if (page > 1 && !usable) {
    throw Object.assign(new Error('搜索分页会话已失效，请从第一页重新搜索'), { status: 409 });
  }
  if (!usable || cached.channel === 'app') {
    try {
      const result = await searchApp(keyword, { ...options, cursor: usable ? cached.cursor : null });
      if (result.results?.length || page > 1) return remember(result, 'app');
    } catch {
      // Page one may switch to the signed SDK; a later page must keep its established channel.
    }
    if (page > 1) {
      throw Object.assign(new Error('搜索分页通道已失效，请从第一页重新搜索'), { status: 409 });
    }
  } else if (cached.channel !== 'openhongguo') {
    throw Object.assign(new Error('搜索分页通道无效，请从第一页重新搜索'), { status: 409 });
  }
  const result = await openhongguo.search(keyword, {
    page,
    cursor: usable && cached.channel === 'openhongguo' ? cached.cursor : null,
    deadline: options.deadline,
    signal: options.signal,
  });
  return remember(result, 'openhongguo');
}
async function search(keyword, options) {
  const raw = await rawSearch(keyword, options);
  const results = filterRelevant(keyword, raw.results);
  const expanded = await expandAlbums(keyword, results, options);
  const ordered = orderResults(keyword, results);
  let hasMore = raw.hasMore === true || raw.has_more === true;
  if (hasMore && expanded.expanded && ordered.length) {
    const exactAlbum = [...expanded.albumBaseKeys].some(base => matchScore(keyword, base) >= 900);
    if (exactAlbum && ordered.every(item => item._fromAlbum)) hasMore = false;
  }
  const publicResults = ordered.map(({ _score, _baseKey, _fromAlbum, ...item }) => item);
  return { ...raw, results: publicResults, hasMore, nextPage: hasMore ? Number(options.page) + 1 : null };
}
module.exports = { search, matchScore, parseSeason, baseTitleKey, filterRelevant, orderResults };
