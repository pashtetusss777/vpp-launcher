'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const importer = require('./launcher-import');
const zip = require('./fixtures/zip');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vpp-import-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

async function put(root, rel, data) {
  const file = path.join(root, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, data);
}

function jar(id, version, minecraft = '>=26.3') {
  return zip([{ name: 'fabric.mod.json', data: JSON.stringify({ id, name: id, version, depends: { minecraft } }) }]);
}

test('finds Prism instances, Legacy profiles and their shared directory without self-import', async t => {
  const home = await fixture(t);
  const data = path.join(home, 'AppData');
  const prism = path.join(data, 'PrismLauncher/instances/Sakura/.minecraft');
  const destination = path.join(data, 'PrismLauncher/instances/Vanilla Plus/minecraft');
  await put(prism, 'mods/prism.jar', jar('prism-mod', '1'));
  await put(destination, 'options.txt', 'current instance');
  await put(data, '.tlauncher/legacy.properties', 'launcher preferences');
  await put(data, '.minecraft/options.txt', 'key_foo:key.keyboard.x');
  await put(data, '.minecraft/home/Fabric-26.3/mods/legacy.jar', jar('legacy-mod', '1'));
  const sources = await importer.discover(destination, { platform: 'win32', home, env: { APPDATA: data } });
  assert.deepEqual(sources.map(({ launcher, name }) => [launcher, name]), [
    ['prism', 'Sakura'], ['legacy', '.minecraft'], ['legacy', 'Fabric-26.3'],
  ]);
  assert.equal(await importer.manualSource(path.dirname(destination), destination), null);
  const portable = await importer.manualSource(path.dirname(prism), destination);
  assert.equal(portable.dir, await fs.realpath(prism));
  assert.equal(portable.launcher, 'folder');
});

test('copies only selected files, preserving disabled states, originals and existing data', async t => {
  const sandbox = await fixture(t);
  const from = path.join(sandbox, 'source');
  const to = path.join(sandbox, 'target');
  const sourceJar = jar('selected', '1');
  await put(from, 'mods/selected.jar.disabled', sourceJar);
  await put(from, 'mods/old.jar', jar('old', '1', '~26.2'));
  await put(from, 'mods/ignored.jar', jar('ignored', '1'));
  await put(from, 'mods/different-name.jar', jar('installed', '2'));
  await put(from, 'mods/incompatible-loader.jar', zip([{ name: 'META-INF/mods.toml', data: '' }]));
  await put(from, 'resourcepacks/Sakura/pack.mcmeta', '{"pack":{}}');
  await put(from, 'shaderpacks/Shaders.zip', zip([{ name: 'shaders/shaders.properties', data: '' }]));
  await put(from, 'config/sodium/settings.json', '{"original":true}');
  await put(from, 'options.txt', 'source options');
  await put(from, 'launcher_accounts.json', 'do not import');
  await put(to, 'mods/installed.jar', jar('installed', '1'));
  await put(to, 'options.txt', 'current options');

  const source = await importer.manualSource(from, to);
  const items = await importer.inspectSource(source, '26.3');
  assert.equal(items.find(item => item.rel === 'mods/selected.jar.disabled').inactive, true);
  assert.equal(items.find(item => item.rel === 'mods/old.jar').inactive, true);
  assert.ok(items.find(item => item.rel === 'mods/incompatible-loader.jar').blocked);
  assert.ok(!items.some(item => item.rel.includes('accounts')));
  const selected = items.filter(item => !item.blocked && item.rel !== 'mods/ignored.jar');
  const results = await importer.copySelected(to, source, selected, '26.3');
  assert.equal(results.filter(result => result.imported).length, 5, JSON.stringify(results));
  assert.equal(results.filter(result => result.skipped).length, 2);
  assert.deepEqual(await fs.readFile(path.join(to, 'mods/selected.jar.disabled')), sourceJar);
  assert.deepEqual(await fs.readFile(path.join(from, 'mods/selected.jar.disabled')), sourceJar);
  assert.ok((await fs.readdir(path.join(to, 'mods'))).includes('old.jar.disabled'));
  assert.ok(!(await fs.readdir(path.join(to, 'mods'))).includes('ignored.jar'));
  assert.equal(await fs.readFile(path.join(to, 'options.txt'), 'utf8'), 'current options');
  assert.equal(await fs.readFile(path.join(to, 'config/sodium/settings.json'), 'utf8'), '{"original":true}');
  await fs.access(path.join(to, 'shaderpacks/Shaders.zip'));
  await fs.access(path.join(to, 'resourcepacks/Sakura/pack.mcmeta'));
  assert.ok((await importer.copySelected(to, source, selected, '26.3')).every(result => result.skipped));
});

test('skips linked sources and does not write into a linked destination folder', async t => {
  const sandbox = await fixture(t);
  const from = path.join(sandbox, 'source');
  const to = path.join(sandbox, 'target');
  const external = path.join(sandbox, 'other');
  await put(from, 'config/visible.json', '{}');
  await put(external, 'private.json', '{}');
  await fs.mkdir(to);
  await fs.symlink(external, path.join(from, 'config/linked'), 'junction');
  await fs.symlink(external, path.join(to, 'config'), 'junction');
  const source = await importer.manualSource(from, to);
  const items = await importer.inspectSource(source, '');
  assert.deepEqual(items.map(item => item.rel), ['config/visible.json']);
  const [result] = await importer.copySelected(to, source, items, '');
  assert.match(result.error, /Целевая папка недоступна/);
  assert.deepEqual(await fs.readdir(external), ['private.json']);
});
