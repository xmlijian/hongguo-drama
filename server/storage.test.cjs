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
