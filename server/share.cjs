const hongguo = require('../src/native/hongguo');
const openhongguo = require('../src/native/openhongguo-source');
const { parseSeason } = require('./search.cjs');

async function resolveShare(text, { series, deadline = Date.now() + 20000 } = {}) {
  const target = await hongguo.resolveShareTarget(text);
  const remaining = Math.max(500, Math.min(8000, deadline - Date.now()));
  const albumPromise = openhongguo.seasons(target.seriesId, { deadline: Date.now() + remaining }).catch(() => null);
  const detail = await series(target.seriesId);
  const album = await albumPromise;
  const episodeIndex = target.vid
    ? (detail.episodes.find(item => item.vid === target.vid)?.vid_index || 0)
    : Number(target.vidIndex) || 0;
  const season = parseSeason(detail.series_title) || parseSeason(target.title || '') || 1;
  const seasonEntry = {
    series_id: detail.series_id,
    series_title: detail.series_title,
    cover: detail.cover || '',
    total: detail.total,
    season,
    multi_season: false,
  };
  const seasons = [];
  try {
    const playable = (Array.isArray(album?.seasons) ? album.seasons : [])
      .filter(item => item.episode_count > 0 && /^\d{1,30}$/.test(String(item.series_id || '')));
    if (playable.length > 1) {
      for (const item of playable) {
        seasons.push({
          series_id: String(item.series_id),
          series_title: item.title,
          cover: item.cover || '',
          total: Number(item.episode_count) || 0,
          season: Number(item.index) || parseSeason(item.title) || 1,
          multi_season: true,
        });
      }
    }
  } catch { /* 季合集接口不可用时仍返回当前季 */ }
  if (!seasons.some(item => item.series_id === seasonEntry.series_id)) {
    seasons.push(seasonEntry);
  } else {
    const existing = seasons.find(item => item.series_id === seasonEntry.series_id);
    existing.total = existing.total || seasonEntry.total;
    existing.cover = existing.cover || seasonEntry.cover;
  }
  seasons.sort((a, b) => a.season - b.season || a.series_id.localeCompare(b.series_id));
  if (seasons.length > 1) for (const item of seasons) item.multi_season = true;
  return {
    series_id: detail.series_id,
    series_title: detail.series_title,
    cover: detail.cover || '',
    total: detail.total,
    season,
    episode_index: episodeIndex,
    seasons,
  };
}

module.exports = { resolveShare };
