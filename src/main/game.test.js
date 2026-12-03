'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const childProcess = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const client = require('./client');
const zip = require('./fixtures/zip');

async function tempRoot(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vpp-game-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('Linux starts Java with plain settings and enables PRIME only for a detected NVIDIA GPU', async t => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...descriptor, value: 'linux' });
  t.after(() => Object.defineProperty(process, 'platform', descriptor));
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
  const { start } = require('./game');
  const root = await tempRoot(t);
  const args = {
    root, settings: { discreteGpu: true },
    prepared: {
      version: { id: '26.3', assetIndex: { id: 'assets' } },
      profile: { mainClass: 'Minecraft' }, vanilla: [], fabric: [], javaPath: process.execPath,
    },
    account: { name: 'Player', uuid: 'offline' },
  };
  await start({ ...args, gpu: 'NVIDIA RTX' });
  const env = spawn.mock.calls[0].arguments[2].env;
  assert.equal(env.__NV_PRIME_RENDER_OFFLOAD, '1');
  assert.equal(env.__GLX_VENDOR_LIBRARY_NAME, 'nvidia');
  await start(args);
  assert.equal(spawn.mock.calls[1].arguments[2].env.__NV_PRIME_RENDER_OFFLOAD, process.env.__NV_PRIME_RENDER_OFFLOAD);
});

test('bundled Fabric API matches Minecraft and is omitted if the pack supplies it', async t => {
  const root = await tempRoot(t);
  const config = { minecraft: '26.3', fabricApi: { '26.2': '0.161.0+26.2', '26.3': '0.167.0+26.3' } };
  assert.equal(await client.builtinFabricApi(root, config), '0.167.0+26.3');
  assert.equal(await client.builtinFabricApi(root, { ...config, fabricApi: '0.161.0+26.2' }), null);
  const mod = path.join(root, 'mods', 'api-from-pack.jar');
  await fs.writeFile(mod, zip([{ name: 'fabric.mod.json', data: JSON.stringify({ id: 'fabric-api', version: '0.167.0' }) }]));
  assert.equal(await client.builtinFabricApi(root, config), null);
  await fs.rename(mod, mod + '.disabled');
  assert.equal(await client.builtinFabricApi(root, config), '0.167.0+26.3');
});

test('Java arguments are checked after parsing quotes and when building the command', () => {
  const { buildCommand, checkedJvmArgs } = require('./game');
  assert.deepEqual(checkedJvmArgs('-XX:+UseZGC -Dexample="two words" -Xms1G'),
    ['-XX:+UseZGC', '-Dexample=two words', '-Xms1G']);
  assert.deepEqual(checkedJvmArgs('--add-opens java.base/java.lang=ALL-UNNAMED'),
    ['--add-opens', 'java.base/java.lang=ALL-UNNAMED']);
  for (const text of ['"@settings.txt"', '-XX:OnError=example', '-XX:OnOutOfMemoryError=example', '-javaagent:example']) {
    assert.throws(() => checkedJvmArgs(text), /Недопустимый аргумент/);
    assert.throws(() => buildCommand({
      root: 'game',
      prepared: { version: { id: '26.3', assetIndex: {} }, profile: {}, vanilla: [], fabric: [] },
      settings: { jvmArgs: text }, account: { uuid: 'offline' },
    }), /Недопустимый аргумент/);
  }
});
