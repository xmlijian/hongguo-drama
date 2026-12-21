const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const axios = require('axios');
const { isPublicMediaUrl } = require('../src/native/web-media-guard');
const execFileAsync = promisify(execFile);

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const FFMPEG = process.env.FFMPEG_PATH || '/usr/local/bin/ffmpeg';
function clean(value, max = 5000) {
  return String(value ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').trim().slice(0, max);
}
function xml(value) {
  return clean(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
function atomicWrite(file, data, mode = 0o644) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, data, { mode });
    fs.renameSync(temporary, file);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
}
function writeIfChanged(file, content) {
  try { if (fs.readFileSync(file, 'utf8') === content) return false; } catch {}
  atomicWrite(file, content);
  return true;
}
function seriesMeta(task, detail) {
  const seriesTitle = clean(detail?.series_title || task.seriesTitle || '未命名短剧', 200) || '未命名短剧';
  const description = clean(detail?.description || task.episodeTitle || '', 5000);
  const cover = clean(detail?.cover || '', 2000);
  return { seriesId: String(task.seriesId), seriesTitle, description, cover };
}
function upgradedCoverUrl(url) {
  return String(url || '').replace(/~tplv-shrink:\d+:0\.image\b/i, '~tplv-shrink:1080:0.image');
}
function tvshowNfo(meta) {
  const lines = [XML_HEADER, '<tvshow>',
    `  <title>${xml(meta.seriesTitle)}</title>`,
    `  <originaltitle>${xml(meta.seriesTitle)}</originaltitle>`];
  if (meta.description) lines.push(`  <plot>${xml(meta.description)}</plot>`);
  lines.push('  <genre>短剧</genre>', '  <studio>红果短剧</studio>',
    `  <uniqueid type="hongguo" default="true">${xml(meta.seriesId)}</uniqueid>`,
    '  <thumb aspect="poster">poster.jpg</thumb>',
    '  <fanart>fanart.jpg</fanart>', '</tvshow>');
  return lines.join('\n') + '\n';
}
function seasonNfo(meta) {
  const lines = [XML_HEADER, '<season>', '  <seasonnumber>1</seasonnumber>',
    `  <title>${xml(meta.seriesTitle)} 第1季</title>`];
  if (meta.description) lines.push(`  <plot>${xml(meta.description)}</plot>`);
  lines.push('</season>');
  return lines.join('\n') + '\n';
}
function episodeNfo(task, meta, thumbName = '') {
  const index = Number(task.episodeIndex) || 1;
  const raw = clean(task.episodeTitle, 5000);
  const shortTitle = raw && raw.length <= 40 && raw !== meta.description;
  const title = shortTitle ? raw : `第${index}集`;
  const plot = raw && raw !== title ? raw : meta.description;
  const lines = [XML_HEADER, '<episodedetails>', `  <title>${xml(title)}</title>`,
    `  <showtitle>${xml(meta.seriesTitle)}</showtitle>`, '  <season>1</season>',
    `  <episode>${index}</episode>`];
  if (plot) lines.push(`  <plot>${xml(plot)}</plot>`);
  if (thumbName) lines.push(`  <thumb>${xml(thumbName)}</thumb>`);
  if (task.vid) lines.push(`  <uniqueid type="hongguo" default="true">${xml(task.vid)}</uniqueid>`);
  lines.push('</episodedetails>');
  return lines.join('\n') + '\n';
}
async function downloadPoster(url, destination) {
  const candidates = [...new Set([upgradedCoverUrl(url), url].filter(Boolean))];
  for (const candidate of candidates) {
    if (!isPublicMediaUrl(candidate)) continue;
    try {
      const response = await axios.get(candidate, {
        responseType: 'arraybuffer', timeout: 15000, maxContentLength: 15 * 1024 * 1024,
        maxRedirects: 3, headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'image/jpeg,image/png,*/*' },
        validateStatus: status => status === 200,
      });
      const data = Buffer.from(response.data || []);
      if (data.length < 1024 || data.length > 15 * 1024 * 1024) continue;
      if (!(data[0] === 0xff && data[1] === 0xd8)) continue;
      atomicWrite(destination, data);
      return candidate;
    } catch {}
  }
  return '';
}
async function generateFanart(posterFile, destination) {
  if (!fs.existsSync(posterFile)) return false;
  const temporary = `${destination}.${crypto.randomUUID()}.tmp.jpg`;
  try {
    await execFileAsync(FFMPEG, ['-v', 'error', '-threads', '1', '-y', '-i', posterFile,
      '-filter_complex', '[0:v]scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,boxblur=20:2[bg];[0:v]scale=-2:680[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2[out]',
      '-map', '[out]', '-frames:v', '1', '-q:v', '3', temporary], { timeout: 30000, maxBuffer: 1024 * 1024 });
    if (!fs.existsSync(temporary) || fs.statSync(temporary).size < 1024) return false;
    fs.renameSync(temporary, destination);
    return true;
  } catch {
    try { fs.unlinkSync(temporary); } catch {}
    return false;
  }
}
async function generateEpisodeThumb(videoFile, destination) {
  if (!fs.existsSync(videoFile) || fs.existsSync(destination)) return fs.existsSync(destination);
  for (const seek of ['1', '0']) {
    const temporary = `${destination}.${crypto.randomUUID()}.tmp.jpg`;
    try {
      await execFileAsync(FFMPEG, ['-v', 'error', '-threads', '1', '-nostdin', '-y', '-ss', seek, '-i', videoFile,
        '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '5', '-update', '1', temporary], { timeout: 30000, maxBuffer: 1024 * 1024 });
      if (fs.existsSync(temporary) && fs.statSync(temporary).size >= 512) {
        fs.renameSync(temporary, destination);
        return true;
      }
    } catch {}
    try { fs.unlinkSync(temporary); } catch {}
  }
  return false;
}
async function ensureSeriesMetadata(store, task, detail) {
  const meta = seriesMeta(task, detail);
  const dir = store.directory(task);
  const seasonDir = store.seasonDirectory(task);
  writeIfChanged(path.join(dir, 'tvshow.nfo'), tvshowNfo(meta));
  writeIfChanged(path.join(seasonDir, 'season.nfo'), seasonNfo(meta));
  const posterFile = path.join(dir, 'poster.jpg');
  const folderFile = path.join(dir, 'folder.jpg');
  const fanartFile = path.join(dir, 'fanart.jpg');
  const backdropFile = path.join(dir, 'backdrop.jpg');
  const seasonPoster = path.join(seasonDir, 'poster.jpg');
  const seasonFanart = path.join(seasonDir, 'fanart.jpg');
  const coverFile = path.join(dir, '.cover-url');
  let savedCover = '';
  try { savedCover = fs.readFileSync(coverFile, 'utf8').trim(); } catch {}
  const wantedCover = upgradedCoverUrl(meta.cover) || meta.cover;
  let posterChanged = false;
  if (meta.cover && (!fs.existsSync(posterFile) || savedCover !== wantedCover)) {
    const saved = await downloadPoster(meta.cover, posterFile);
    if (saved) {
      posterChanged = true;
      fs.writeFileSync(coverFile, saved, { mode: 0o644 });
    }
  }
  if (fs.existsSync(posterFile)) {
    try { if (posterChanged || !fs.existsSync(folderFile)) fs.copyFileSync(posterFile, folderFile); } catch {}
    try { if (posterChanged || !fs.existsSync(seasonPoster)) fs.copyFileSync(posterFile, seasonPoster); } catch {}
    if (posterChanged || !fs.existsSync(fanartFile)) {
      try { await generateFanart(posterFile, fanartFile); } catch {}
    }
  }
  if (fs.existsSync(fanartFile)) {
    try { if (!fs.existsSync(backdropFile)) fs.copyFileSync(fanartFile, backdropFile); } catch {}
    try { if (!fs.existsSync(seasonFanart)) fs.copyFileSync(fanartFile, seasonFanart); } catch {}
  }
  return meta;
}
async function writeEpisodeMetadata(store, task, detail) {
  if (task.type !== 'download') return;
  const meta = await ensureSeriesMetadata(store, task, detail);
  const videoFile = store.artifactPath(task);
  const thumbFile = store.episodeThumbPath(task);
  try { await generateEpisodeThumb(videoFile, thumbFile); } catch {}
  const thumbName = fs.existsSync(thumbFile) ? path.basename(thumbFile) : '';
  writeIfChanged(store.episodeNfoPath(task), episodeNfo(task, meta, thumbName));
}
async function backfillMissingMetadata(store, fetchSeries) {
  const groups = new Map();
  for (const task of store.tasks) {
    if (task.type !== 'download') continue;
    if (!groups.has(task.seriesId)) groups.set(task.seriesId, []);
    groups.get(task.seriesId).push(task);
  }
  for (const [seriesId, tasks] of groups) {
    const completed = tasks.filter(task => task.status === 'completed');
    if (!completed.length) continue;
    let needs = false;
    for (const task of completed) {
      try {
        if (!fs.existsSync(store.episodeNfoPath(task)) || !fs.existsSync(store.episodeThumbPath(task))) { needs = true; break; }
      } catch {}
    }
    if (!needs) {
      try {
        const dir = store.directory(completed[0]);
        if (!fs.existsSync(path.join(dir, 'tvshow.nfo')) || !fs.existsSync(path.join(dir, 'poster.jpg')) || !fs.existsSync(path.join(dir, 'fanart.jpg'))) needs = true;
      } catch {}
    }
    if (!needs) continue;
    let detail = null;
    try { detail = await fetchSeries(seriesId); } catch {}
    for (const task of completed) {
      try { await writeEpisodeMetadata(store, task, detail); } catch {}
    }
  }
}
module.exports = { writeEpisodeMetadata, backfillMissingMetadata, tvshowNfo, seasonNfo, episodeNfo };
