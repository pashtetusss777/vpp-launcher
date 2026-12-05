'use strict';

const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { constants } = require('fs');
const { readModInfo } = require('./zip');
const mods = require('./mods');
const packs = require('./packs');
const { safeRel } = require('./mrpack');

const FOLDERS = ['mods', 'resourcepacks', 'shaderpacks', 'config'];
const INSTANCE_LAUNCHERS = [
  ['prism', ['PrismLauncher', 'prismlauncher']],
  ['multi', ['MultiMC', 'multimc']],
  ['poly', ['PolyMC', 'polymc']],
];

const key = file => process.platform === 'win32' || process.platform === 'darwin' ? file.toLowerCase() : file;

async function stat(file) {
  try { return await fs.lstat(file); } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  }
}

async function entries(dir) {
  if (!(await stat(dir))?.isDirectory()) return [];
  return fs.readdir(dir, { withFileTypes: true });
}

async function gameDir(dir) {
  for (const candidate of [dir, path.join(dir, 'minecraft'), path.join(dir, '.minecraft')]) {
    if (!(await stat(candidate))?.isDirectory()) continue;
    if ((await stat(path.join(candidate, 'options.txt')))?.isFile()) return candidate;
    for (const folder of FOLDERS) {
      if ((await entries(path.join(candidate, folder))).length) return candidate;
    }
  }
  return null;
}

async function candidateSource(dir, target, launcher, name) {
  const game = await gameDir(dir);
  if (!game) return null;
  const real = await fs.realpath(game);
  if (key(real) === key(target)) return null;
  return { dir: real, launcher, name };
}

async function discover(target, { platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  target = await fs.realpath(target).catch(() => path.resolve(target));
  const data = platform === 'win32' ? [env.APPDATA, env.LOCALAPPDATA]
    : platform === 'darwin' ? [path.join(home, 'Library', 'Application Support')]
      : [env.XDG_DATA_HOME || path.join(home, '.local', 'share'), path.join(home, '.local', 'share'), home];
  const roots = [...new Set(data.filter(Boolean))];
  const found = new Map();
  async function add(dir, launcher, name) {
    const source = await candidateSource(dir, target, launcher, name).catch(() => null);
    if (source && !found.has(key(source.dir))) found.set(key(source.dir), source);
  }

  for (const [launcher, folders] of INSTANCE_LAUNCHERS) {
    const dirs = roots.flatMap(root => folders.map(folder => path.join(root, folder)));
    if (platform === 'linux' && launcher === 'prism') {
      dirs.push(path.join(home, '.var/app/org.prismlauncher.PrismLauncher/data/PrismLauncher'));
    }
    if (platform === 'linux' && launcher === 'poly') {
      dirs.push(path.join(home, '.var/app/org.polymc.PolyMC/data/PolyMC'));
    }
    for (const dir of dirs) {
      const instances = path.join(dir, 'instances');
      for (const entry of await entries(instances).catch(() => [])) {
        if (entry.isDirectory()) await add(path.join(instances, entry.name), launcher, entry.name);
      }
    }
  }

  const minecraft = new Set([path.join(home, '.minecraft')]);
  for (const root of roots) {
    minecraft.add(path.join(root, platform === 'darwin' ? 'minecraft' : '.minecraft'));
    minecraft.add(path.join(root, '.tlauncher', 'legacy', 'Minecraft'));
    minecraft.add(path.join(root, '.tlauncher', 'legacy'));
    minecraft.add(path.join(root, '.legacylauncher'));
  }
  for (const dir of minecraft) {
    const marker = await stat(path.join(path.dirname(dir), '.tlauncher', 'legacy.properties')).catch(() => null);
    const legacy = marker?.isFile() || /[\\/](?:\.tlauncher|\.legacylauncher)(?:[\\/]|$)/i.test(dir);
    await add(dir, legacy ? 'legacy' : 'minecraft', path.basename(dir));
    const profiles = path.join(dir, 'home');
    for (const entry of await entries(profiles).catch(() => [])) {
      if (entry.isDirectory()) await add(path.join(profiles, entry.name), 'legacy', entry.name);
    }
  }
  return [...found.values()];
}

async function manualSource(dir, target) {
  const real = await fs.realpath(dir);
  const dest = await fs.realpath(target).catch(() => path.resolve(target));
  return candidateSource(real, dest, 'folder', path.basename(real));
}

function importRel(rel) {
  if (/[\\\u0000-\u001f:"<>|?*]/.test(rel)) return null;
  try { return safeRel(rel); } catch { return null; }
}

async function checkedPath(root, rel) {
  const file = path.join(root, rel);
  const real = await fs.realpath(file);
  if (key(real) !== key(file)) throw new Error('Символьная ссылка');
  return real;
}

async function modDetails(file, mc) {
  const result = await readModInfo(file, { withIcon: false }).catch(() => null);
  const info = result?.info;
  if (typeof info?.id !== 'string' || !info.id) return { blocked: 'Не удалось прочитать мод Fabric' };
  if (mods.isBuiltin(info.id)) return { blocked: 'Уже входит в лаунчер или сборку' };
  return {
    id: info.id,
    title: typeof info.name === 'string' ? info.name : info.id,
    version: typeof info.version === 'string' ? info.version : '',
    inactive: /\.disabled$/i.test(file) || mods.minecraftIncompatible(info.depends?.minecraft, mc),
  };
}

async function inspectSource(source, mc) {
  await checkedPath(source.dir, '.');
  const items = [];
  async function walk(rel, kind) {
    for (const entry of await entries(path.join(source.dir, rel))) {
      if (entry.name.startsWith('.')) continue;
      const child = importRel(`${rel}/${entry.name}`);
      if (!child) continue;
      if (kind === 'config' && entry.isDirectory()) {
        await walk(child, kind);
      } else if (kind === 'config' && entry.isFile() && /\.(?:json5?|toml|ya?ml|properties|cfg|conf|ini|txt)$/i.test(entry.name)) {
        items.push({ rel: child, kind, title: child.slice('config/'.length) });
      } else if (kind === 'mods' && entry.isFile() && /\.jar(?:\.disabled)?$/i.test(entry.name)) {
        items.push({ rel: child, kind, title: entry.name, ...await modDetails(path.join(source.dir, child), mc) });
      } else if (kind === 'resourcepacks' || kind === 'shaderpacks') {
        if (entry.isFile() && /\.zip$/i.test(entry.name)) items.push({ rel: child, kind, title: entry.name });
        if (entry.isDirectory()) {
          const marker = kind === 'resourcepacks' ? 'pack.mcmeta' : 'shaders';
          const info = await stat(path.join(source.dir, child, marker));
          if (kind === 'resourcepacks' ? info?.isFile() : info?.isDirectory()) {
            items.push({ rel: child, kind, title: entry.name, folder: true });
          }
        }
      }
    }
  }
  for (const kind of FOLDERS) await walk(kind, kind);
  if ((await stat(path.join(source.dir, 'options.txt')))?.isFile()) {
    items.push({ rel: 'options.txt', kind: 'config', title: 'options.txt' });
  }
  return items.sort((a, b) => a.title.localeCompare(b.title, 'ru'));
}

async function ensureParent(root, rel) {
  let dir = root;
  for (const name of rel.split('/').slice(0, -1)) {
    dir = path.join(dir, name);
    await fs.mkdir(dir).catch(e => { if (e.code !== 'EEXIST') throw e; });
    if (!(await stat(dir))?.isDirectory()) throw new Error('Целевая папка недоступна');
  }
  return dir;
}

// Stage the copy, then take the name in one step so an existing folder is never half-merged.
async function copyFolder(from, to) {
  const staging = await fs.mkdtemp(path.join(path.dirname(to), '.import-'));
  try {
    const staged = path.join(staging, path.basename(to));
    await fs.cp(from, staged, { recursive: true, force: false, errorOnExist: true, filter: async file => {
      const entry = await stat(file);
      return !!(entry?.isDirectory() || entry?.isFile());
    } });
    try {
      await fs.rename(staged, to);
    } catch (e) {
      if (await stat(to)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      throw e;
    }
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

async function copySelected(root, source, items, mc) {
  await fs.mkdir(root, { recursive: true });
  root = await fs.realpath(root);
  if (key(root) === key(source.dir)) throw new Error('Выберите папку другого лаунчера');
  const installed = new Set((await mods.list(root, mc)).filter(mod => mod.fabric).map(mod => mod.id));
  const results = [];
  for (const item of items) {
    let staging;
    const result = { rel: item.rel, title: item.title };
    try {
      const from = await checkedPath(source.dir, item.rel);
      const original = await stat(from);
      if (item.folder ? !original?.isDirectory() : !original?.isFile()) throw new Error('Файл изменился после поиска');
      const parent = await ensureParent(root, item.rel);
      let filename = path.basename(item.rel);
      if (item.kind === 'resourcepacks' || item.kind === 'shaderpacks') filename = packs.safeName(filename);
      if (item.folder) {
        await copyFolder(from, path.join(parent, filename));
      } else {
        staging = await fs.mkdtemp(path.join(parent, '.import-'));
        const file = path.join(staging, filename);
        await fs.copyFile(from, file, constants.COPYFILE_EXCL);
        if (item.kind === 'mods') {
          const details = await modDetails(file, mc);
          if (details.blocked) throw new Error(details.blocked);
          const base = filename.replace(/\.disabled$/i, '');
          if (installed.has(details.id) || await stat(path.join(parent, base)) || await stat(path.join(parent, `${base}.disabled`))) {
            result.skipped = 'Мод уже установлен';
          } else {
            await mods.moveMod(file, path.join(parent, details.inactive ? `${base}.disabled` : base));
            installed.add(details.id);
          }
        } else {
          await mods.moveMod(file, path.join(parent, filename));
        }
      }
      if (!result.skipped) result.imported = true;
    } catch (e) {
      if (e.code === 'EEXIST') result.skipped = 'Уже есть в Vanilla++';
      else result.error = e.message;
    } finally {
      if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
    results.push(result);
  }
  return results;
}

module.exports = { discover, manualSource, inspectSource, copySelected };
