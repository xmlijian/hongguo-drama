const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DOWNLOAD_QUALITY_OPTIONS } = require('../src/native/download-quality');

const ID = /^[a-f0-9-]{36}$/;
const SERIES = /^\d{1,30}$/;
const SERIES_MARKER = '.hongguo-series.json';
const statuses = new Set(['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted']);
function fingerprintOf(stat) { return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`; }
function fail(message, status = 400, code) { const error = Object.assign(new Error(message), { status }); if (code) error.code = code; return error; }
function safeError(error) {
  if (error?.code === 'ENOSPC') return '存储空间不足';
  if (['EACCES', 'EPERM', 'EROFS'].includes(error?.code)) return '存储目录不可写，请检查挂载权限';
  if (['ENOENT', 'ENOTDIR', 'ESTALE'].includes(error?.code)) return '存储路径不可用，请检查挂载';
  return String(error?.message || '操作失败').replace(/https?:\/\/[^\s"'）]+/gi, '[来源地址]').replace(/(?:Bearer\s+|decryption_key\s+)\S+/gi, '[已隐藏]').slice(0, 300);
}
function mountChanged(message) { return fail(message, 409, 'MOUNT_CHANGED'); }
function invalidArtifact() { return fail('已完成视频不可用，请重新下载', 409, 'ARTIFACT_INVALID'); }
function assertFields(value, allowed) {
  if (!value || Array.isArray(value) || typeof value !== 'object' || Object.keys(value).some(key => !allowed.includes(key))) throw fail('请求字段无效');
}
function numericId(value) { if (typeof value !== 'string' || !SERIES.test(value)) throw fail('只支持红果剧集标识'); return value; }
function safeTitle(value) { return String(value || '未命名短剧').normalize('NFKC').replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, '_').replace(/^\.+|[. ]+$/g, '').slice(0, 60) || '未命名短剧'; }

class Storage {
  constructor(dataRoot, downloadRoot, options = {}) {
    this.dataRoot = path.resolve(dataRoot); this.root = path.resolve(downloadRoot);
    this.retentionDays = Number.isFinite(Number(options.retentionDays)) ? Number(options.retentionDays) : 30;
    for (const dir of [this.dataRoot, this.root]) {
      fs.mkdirSync(dir, { recursive: true });
      if (fs.lstatSync(dir).isSymbolicLink()) throw fail('挂载目录不可是符号链接');
    }
    this.dataRoot = fs.realpathSync(this.dataRoot); this.root = fs.realpathSync(this.root);
    this.rootStat = fs.statSync(this.root); this.dataStat = fs.statSync(this.dataRoot);
    this.stateFile = path.join(this.dataRoot, 'tasks.json');
    this.tasks = [];
    if (fs.existsSync(this.stateFile)) {
      if (!fs.lstatSync(this.stateFile).isFile() || fs.lstatSync(this.stateFile).isSymbolicLink() || fs.statSync(this.stateFile).size > 32 * 1024 * 1024) throw fail('任务记录文件无效');
      let state; try { state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); } catch { throw fail('任务记录损坏，已停止启动以保护记录'); }
      if (state.version !== 1 || !Array.isArray(state.tasks) || state.tasks.length > 10000) throw fail('任务记录损坏，已停止启动以保护记录');
      const seen = new Set();
      for (const task of state.tasks) {
        if (!ID.test(task.id) || seen.has(task.id) || !SERIES.test(task.seriesId) || !['download', 'merge'].includes(task.type) || !statuses.has(task.status)) throw fail('任务记录损坏');
        if (task.type === 'download' && (!SERIES.test(task.vid) || !Number.isInteger(task.episodeIndex) || task.episodeIndex < 1 || !DOWNLOAD_QUALITY_OPTIONS.includes(task.quality))) throw fail('下载记录损坏');
        if (task.type === 'merge' && (!Array.isArray(task.taskIds) || task.taskIds.some(id => !ID.test(id)))) throw fail('合并记录损坏');
        seen.add(task.id);
        if (task.status === 'running') { task.status = 'interrupted'; task.error = '服务已重启，请手动重试'; }
        this.tasks.push(task);
      }
    }
    this.migrateLayout();
    this.cleanupTemporary();
    this.reconcileCompleted();
    this.pruneDuplicateFailures();
    this.pruneExpired();
    this.save();
  }
  pruneExpired() {
    if (!Number.isFinite(this.retentionDays) || this.retentionDays <= 0) return 0;
    const cutoff = Date.now() - this.retentionDays * 86400000;
    const finished = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
    const before = this.tasks.length;
    this.tasks = this.tasks.filter(task => {
      if (!finished.has(task.status)) return true;
      const time = Date.parse(task.updatedAt || task.createdAt || '');
      return !Number.isFinite(time) || time >= cutoff;
    });
    return before - this.tasks.length;
  }
  removeTasks(statuses) {
    const targets = new Set(statuses.filter(status => !['queued', 'running'].includes(status)));
    const before = this.tasks;
    const removed = before.filter(task => targets.has(task.status));
    if (!removed.length) return 0;
    this.tasks = before.filter(task => !targets.has(task.status));
    try { this.save(); } catch (error) { this.tasks = before; throw error; }
    return removed.length;
  }
  pruneDuplicateFailures() {
    const completed = new Set();
    for (const task of this.tasks) {
      if (task.type === 'download' && task.status === 'completed') completed.add(`${task.seriesId}:${task.vid}:${task.quality}`);
    }
    let removed = false;
    for (let index = this.tasks.length - 1; index >= 0; index--) {
      const task = this.tasks[index];
      if (task.type === 'download' && ['failed', 'cancelled', 'interrupted'].includes(task.status)
          && completed.has(`${task.seriesId}:${task.vid}:${task.quality}`)) {
        this.tasks.splice(index, 1);
        removed = true;
      }
    }
    return removed;
  }
  seriesMarkerFile(dir) { return path.join(dir, SERIES_MARKER); }
  readSeriesMarker(dir) {
    try {
      const value = JSON.parse(fs.readFileSync(this.seriesMarkerFile(dir), 'utf8'));
      return typeof value?.seriesId === 'string' ? value.seriesId : null;
    } catch { return null; }
  }
  writeSeriesMarker(dir, seriesId) {
    if (this.readSeriesMarker(dir) === seriesId) return;
    const file = this.seriesMarkerFile(dir);
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify({ seriesId }), { mode: 0o644 });
      fs.renameSync(temporary, file);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch {}
    }
  }
  resolveSeriesDirectory(seriesId, seriesTitle) {
    const base = safeTitle(seriesTitle);
    for (const name of [base, `${base} (${seriesId})`]) {
      const dir = path.join(this.root, name);
      let stat;
      try { stat = fs.lstatSync(dir); } catch { return dir; }
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      const owner = this.readSeriesMarker(dir);
      if (owner === seriesId || owner === null) return dir;
    }
    return path.join(this.root, `${base} (${seriesId})`);
  }
  episodeBaseName(task) {
    const episode = String(task.episodeIndex).padStart(2, '0');
    const quality = task.quality && task.quality !== 'auto' ? ` - ${safeTitle(task.quality)}` : '';
    return `${safeTitle(task.seriesTitle)} - S01E${episode}${quality}`;
  }
  migrateLayout() {
    this.checkRoot();
    const groups = new Map();
    for (const task of this.tasks) {
      if (!groups.has(task.seriesId)) groups.set(task.seriesId, { seriesId: task.seriesId, seriesTitle: task.seriesTitle, tasks: [] });
      groups.get(task.seriesId).tasks.push(task);
    }
    for (const group of groups.values()) {
      const oldDir = path.join(this.root, `${safeTitle(group.seriesTitle)}_${group.seriesId}`);
      const targetDir = this.resolveSeriesDirectory(group.seriesId, group.seriesTitle);
      if (oldDir !== targetDir && fs.existsSync(oldDir)) {
        let stat;
        try { stat = fs.lstatSync(oldDir); } catch {}
        if (stat?.isDirectory() && !stat.isSymbolicLink()) {
          if (!fs.existsSync(targetDir)) fs.renameSync(oldDir, targetDir);
          else {
            for (const entry of fs.readdirSync(oldDir)) {
              const from = path.join(oldDir, entry), to = path.join(targetDir, entry);
              if (!fs.existsSync(to)) fs.renameSync(from, to);
            }
            try { if (!fs.readdirSync(oldDir).length) fs.rmdirSync(oldDir); } catch {}
          }
        }
      }
      if (!fs.existsSync(targetDir)) continue;
      this.writeSeriesMarker(targetDir, group.seriesId);
      const seasonDir = path.join(targetDir, 'Season 01');
      for (const task of group.tasks) {
        let destination;
        if (task.type === 'download') {
          const legacy = path.join(targetDir, `第${String(task.episodeIndex).padStart(3, '0')}集_${task.id}.mp4`);
          destination = path.join(seasonDir, `${this.episodeBaseName(task)}.mp4`);
          if (fs.existsSync(legacy)) {
            if (!fs.existsSync(seasonDir)) fs.mkdirSync(seasonDir, { mode: 0o750 });
            if (!fs.existsSync(destination)) fs.renameSync(legacy, destination);
          }
        } else if (task.type === 'merge') {
          destination = path.join(targetDir, `合并_${task.id}.mp4`);
        } else continue;
        if (task.status === 'completed' && fs.existsSync(destination)) {
          const stat = fs.lstatSync(destination);
          if (stat.isFile() && !stat.isSymbolicLink()) {
            const fingerprint = fingerprintOf(stat);
            if (task.artifact !== fingerprint) task.artifact = fingerprint;
          }
        }
      }
    }
  }
  checkRoot() {
    try {
      const stat = fs.lstatSync(this.root);
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== this.rootStat.dev || stat.ino !== this.rootStat.ino || fs.realpathSync(this.root) !== this.root) throw mountChanged('下载挂载已变化，请恢复原挂载后重启服务');
    } catch (error) {
      if (error.code === 'MOUNT_CHANGED') throw error;
      throw mountChanged('下载挂载已变化，请恢复原挂载后重启服务');
    }
  }
  cleanupTemporary() {
    this.checkRoot();
    let entries;
    try { entries = fs.readdirSync(this.root, { withFileTypes: true }); }
    catch { throw mountChanged('下载挂载已变化，请恢复原挂载后重启服务'); }
    const cleanDirectory = directory => {
      let children;
      try { children = fs.readdirSync(directory, { withFileTypes: true }); }
      catch { return; }
      for (const child of children) {
        if (!child.isDirectory() || !/^\.download-[A-Za-z0-9]{6}$/.test(child.name)) continue;
        const temporary = path.join(directory, child.name);
        try {
          const stat = fs.lstatSync(temporary);
          if (stat.isDirectory() && !stat.isSymbolicLink()) fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 2 });
        } catch {}
      }
    };
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const directory = path.join(this.root, entry.name);
      cleanDirectory(directory);
      if (/_\d{1,30}$/.test(entry.name)) continue;
      try {
        const season = path.join(directory, 'Season 01');
        if (fs.lstatSync(season).isDirectory()) cleanDirectory(season);
      } catch {}
    }
  }
  directory(task) {
    this.checkRoot();
    const id = numericId(task.seriesId);
    const dir = this.resolveSeriesDirectory(id, task.seriesTitle);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o750 });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== dir) throw fail('剧集目录不可为符号链接', 409);
    if (this.readSeriesMarker(dir) === null) this.writeSeriesMarker(dir, id);
    return dir;
  }
  seasonDirectory(task) {
    const dir = path.join(this.directory(task), 'Season 01');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o750 });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== dir) throw fail('分季目录不可为符号链接', 409);
    return dir;
  }
  artifactPath(task) {
    if (!ID.test(task.id)) throw fail('任务标识无效');
    if (task.type === 'merge') return path.join(this.directory(task), `合并_${task.id}.mp4`);
    return path.join(this.seasonDirectory(task), `${this.episodeBaseName(task)}.mp4`);
  }
  episodeNfoPath(task) {
    if (!ID.test(task.id) || task.type !== 'download') return '';
    return path.join(this.seasonDirectory(task), `${this.episodeBaseName(task)}.nfo`);
  }
  episodeThumbPath(task) {
    if (!ID.test(task.id) || task.type !== 'download') return '';
    return path.join(this.seasonDirectory(task), `${this.episodeBaseName(task)}-thumb.jpg`);
  }
  output(task) {
    const file = this.artifactPath(task);
    if (fs.existsSync(file) && (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink())) throw fail('目标文件不是普通文件', 409, 'ARTIFACT_INVALID');
    return file;
  }
  artifact(task) {
    this.checkRoot();
    const file = this.output(task);
    let stat;
    try { stat = fs.lstatSync(file); } catch (error) {
      if (error.code === 'ENOENT') throw invalidArtifact();
      throw error;
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1) throw invalidArtifact();
    const fingerprint = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    if (task.artifact && task.artifact !== fingerprint) throw invalidArtifact();
    return { file, stat, fingerprint };
  }
  complete(task) {
    const { fingerprint } = this.artifact(task);
    this.update(task, { status: 'completed', progress: 100, artifact: fingerprint });
    if (this.pruneDuplicateFailures()) this.save();
  }
  quarantineArtifact(task) {
    const file = this.artifactPath(task);
    if (!fs.existsSync(file)) return null;
    const target = path.join(path.dirname(file), `.invalid-${task.id}-${Date.now()}-${crypto.randomUUID()}.mp4`);
    fs.renameSync(file, target);
    return target;
  }
  reconcileCompleted() {
    const before = [], failed = [], files = new Map();
    for (const task of this.tasks) {
      if (task.status !== 'completed') continue;
      try {
        const { file, fingerprint } = this.artifact(task);
        files.set(task.id, file);
        if (!task.artifact) { before.push([task, { ...task }]); task.artifact = fingerprint; }
      } catch (error) {
        if (error.code === 'MOUNT_CHANGED') throw error;
        if (error.code !== 'ARTIFACT_INVALID') throw error;
        before.push([task, { ...task }]); failed.push(task);
        try { this.quarantineArtifact(task); } catch {}
        Object.assign(task, { status: 'interrupted', progress: 0, error: '已完成视频不可用，请重新下载' });
        delete task.artifact;
      }
    }
    if (!before.length) return { failed, files };
    try { this.save(); } catch (error) {
      for (const [task, old] of before) { for (const key of Object.keys(task)) delete task[key]; Object.assign(task, old); }
      throw error;
    }
    return { failed, files };
  }
  interruptQueued(message) {
    const queued = this.tasks.filter(task => task.type === 'download' && task.status === 'queued');
    if (!queued.length) return 0;
    const before = queued.map(task => [task, { ...task }]);
    for (const task of queued) Object.assign(task, { status: 'interrupted', progress: 0, error: message, updatedAt: new Date().toISOString() });
    try { this.save(); } catch (error) {
      for (const [task, old] of before) { for (const key of Object.keys(task)) delete task[key]; Object.assign(task, old); }
      throw error;
    }
    return queued.length;
  }
  publicTask(task, verifiedFile = '') {
    const { id, type, seriesId, seriesTitle, episodeTitle, episodeIndex, status, progress, error, createdAt, updatedAt, quality } = task;
    return { id, type, seriesId, seriesTitle, episodeTitle, episodeIndex, status, progress, error, createdAt, updatedAt, quality,
      ...(status === 'completed' ? { file: path.relative(this.root, verifiedFile || this.artifact(task).file) } : {}) };
  }
  save() {
    let stat;
    try {
      stat = fs.lstatSync(this.dataRoot);
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== this.dataStat.dev || stat.ino !== this.dataStat.ino || fs.realpathSync(this.dataRoot) !== this.dataRoot) throw mountChanged('任务目录挂载已变化，请恢复原挂载后重启服务');
    } catch (error) {
      if (error.code === 'MOUNT_CHANGED') throw error;
      throw mountChanged('任务目录挂载已变化，请恢复原挂载后重启服务');
    }
    const temporary = `${this.stateFile}.${crypto.randomUUID()}.tmp`;
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      try { fs.writeFileSync(fd, JSON.stringify({ version: 1, tasks: this.tasks })); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temporary, this.stateFile);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch {}
      throw error;
    }
    const dir = fs.openSync(this.dataRoot, 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  }
  add(tasks) { if (this.tasks.length + tasks.length > 10000) throw fail('任务已达上限，请备份后维护任务库', 409); this.tasks.push(...tasks); try { this.save(); } catch (error) { this.tasks.splice(-tasks.length); throw error; } }
  update(task, changes) { const old = { ...task }; Object.assign(task, changes, { updatedAt: new Date().toISOString() }); try { this.save(); } catch (error) { Object.assign(task, old); throw error; } }
  get(id) { const task = this.tasks.find(item => item.id === id); if (!task) throw fail('任务不存在', 404); return task; }
}
module.exports = { Storage, fail, safeError, assertFields, numericId, safeTitle };
