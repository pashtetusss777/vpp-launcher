'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate } = require('timers/promises');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Downloader, downloadFile } = require('./download');

test('pool waits for other workers after failure and never starts another task', async () => {
  const downloader = new Downloader();
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const started = [];
  let settled = false;
  const job = downloader.pool([0, 1, 2], 2, async item => {
    started.push(item);
    if (item === 0) await blocked;
    else throw new Error('download failed');
  });
  const failure = assert.rejects(job, /download failed/).then(() => { settled = true; });
  await setImmediate();
  assert.equal(downloader.signal.aborted, true);
  assert.equal(settled, false);
  release();
  await failure;
  assert.deepEqual(started, [0, 1]);
});

test('a cancelled pool does not start a worker', async () => {
  const abort = new AbortController();
  abort.abort(new Error('cancelled'));
  const downloader = new Downloader({ signal: abort.signal });
  await assert.rejects(downloader.pool([1], 1, async () => assert.fail('started')), /cancelled/);
});

test('only a verified download replaces the existing file; failed attempts leave no partial file', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vpp-download-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'existing.jar');
  await fs.writeFile(file, 'previous');
  let response = 'bad';
  t.mock.method(globalThis, 'fetch', async () => new Response(response));
  const url = 'https://example.test/mod.jar';
  const sha256 = crypto.createHash('sha256').update('new').digest('hex');
  await assert.rejects(downloadFile(url, file, { sha256, size: 2 }), /Размер файла/);
  await assert.rejects(downloadFile(url, file, { sha256, size: 3 }), /Контрольная сумма/);
  assert.equal(await fs.readFile(file, 'utf8'), 'previous');
  assert.deepEqual(await fs.readdir(root), ['existing.jar']);
  const progress = [];
  await downloadFile(url, file, {
    sha256, size: 3, attempts: 2, onBytes: n => {
      progress.push(n);
      if (n < 0) response = 'new';
    },
  });
  assert.deepEqual(progress, [3, -3, 3]);
  assert.equal(await fs.readFile(file, 'utf8'), 'new');
  assert.deepEqual(await fs.readdir(root), ['existing.jar']);
});
