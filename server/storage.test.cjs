const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Storage } = require('./storage.cjs');

for (const method of ['writeFileSync', 'fsyncSync', 'renameSync']) {
  test(`Storage.save cleans up temporary file when ${method} fails`, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-storage-save-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const dataRoot = path.join(root, 'data');
    const downloadRoot = path.join(root, 'downloads');
    fs.mkdirSync(dataRoot);
    fs.mkdirSync(downloadRoot);
    const store = new Storage(dataRoot, downloadRoot);

    const original = fs[method];
    fs[method] = () => { throw Object.assign(new Error(`simulated ${method}`), { code: 'ENOSPC' }); };
    try {
      assert.throws(() => store.save(), new RegExp(`simulated ${method}`));
    } finally {
      fs[method] = original;
    }

    const leftover = fs.readdirSync(dataRoot).filter(name => name.endsWith('.tmp'));
    assert.deepEqual(leftover, [], 'failed atomic save must not leave orphan .tmp files');
  });
}

test('Storage removes stale failed duplicates after the same episode completes', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-storage-dedupe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const downloadRoot = path.join(root, 'downloads');
  fs.mkdirSync(dataRoot);
  fs.mkdirSync(downloadRoot);
  const store = new Storage(dataRoot, downloadRoot);
  const base = { type: 'download', seriesId: '1234567890123456789', seriesTitle: '测试剧集', vid: '9876543210987654321', episodeIndex: 1, episodeTitle: '第一集', quality: 'auto' };
  const failed = { ...base, id: '11111111-1111-4111-8111-111111111111', status: 'failed', progress: 0, error: '旧失败任务', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const completed = { ...base, id: '22222222-2222-4222-8222-222222222222', status: 'queued', progress: 0, error: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  store.add([failed, completed]);
  fs.writeFileSync(store.artifactPath(completed), 'video');
  store.complete(completed);
  assert.deepEqual(store.tasks.map(task => task.id), [completed.id]);
  assert.equal(store.tasks[0].status, 'completed');
});

test('Storage prunes expired finished records on startup while keeping active tasks', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hg-storage-retention-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'data');
  const downloadRoot = path.join(root, 'downloads');
  fs.mkdirSync(dataRoot);
  fs.mkdirSync(downloadRoot);
  const store = new Storage(dataRoot, downloadRoot);
  const base = { type: 'download', seriesId: '1234567890123456789', seriesTitle: '保留测试', quality: 'auto' };
  const old = { ...base, id: '33333333-3333-4333-8333-333333333333', vid: '1111111111111111111', episodeIndex: 1, episodeTitle: '旧记录', status: 'queued', progress: 0, error: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const active = { ...base, id: '44444444-4444-4444-8444-444444444444', vid: '2222222222222222222', episodeIndex: 2, episodeTitle: '等待中', status: 'queued', progress: 0, error: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  store.add([old, active]);
  fs.writeFileSync(store.artifactPath(old), 'video');
  store.complete(old);
  old.updatedAt = '2000-01-01T00:00:00.000Z';
  store.save();
  const reloaded = new Storage(dataRoot, downloadRoot, { retentionDays: 30 });
  assert.deepEqual(reloaded.tasks.map(task => task.id), [active.id]);
});
