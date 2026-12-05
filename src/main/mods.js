'use strict';

const fsp = require('fs/promises');
const { constants } = require('fs');
const path = require('path');
const { readModInfo } = require('./zip');
const { safeName } = require('./packs');

const cache = new Map();
const isBuiltin = id => ['litka', 'fabric-api', 'fabric'].includes(id);

function modsDir(root) {
  return path.join(root, 'mods');
}

function trashDir(root) {
  return path.join(root, 'launcher', 'removed');
}

function describe(info, fallbackName) {
  const authors = (info.authors || []).map(a => (typeof a === 'string' ? a : a?.name)).filter(Boolean);
  return {
    id: info.id || fallbackName,
    name: info.name || info.id || fallbackName,
    version: info.version || '-',
    description: typeof info.description === 'string' ? info.description.trim() : '',
    authors,
    minecraft: info.depends?.minecraft,
  };
}

function versionParts(version) {
  const parts = version.split('.').map(Number);
  while (parts.length < 3) parts.push(0);
  return parts;
}

function matchesClause(parts, clause) {
  if (clause === '*') return true;
  const m = /^(>=|<=|>|<|=|\^|~)?(\d+(?:\.\d+){0,2})(\.[xX*])?$/.exec(clause);
  if (!m) return null;
  const [, op = '=', version, wildcard] = m;
  const target = versionParts(version);
  if (target.some(n => n > 2147483647)) return null;
  const [major, minor, patch] = parts.map((n, i) => n - target[i]);
  const cmp = major || minor || patch;
  if (wildcard) {
    if (op !== '=' || version.split('.').length === 3) return null;
    return major === 0 && (!version.includes('.') || minor === 0);
  }
  switch (op) {
    case '>=': return cmp >= 0;
    case '<=': return cmp <= 0;
    case '>': return cmp > 0;
    case '<': return cmp < 0;
    case '^': return major === 0 && cmp >= 0;
    case '~': return major === 0 && minor === 0 && cmp >= 0;
    default: return cmp === 0;
  }
}

function minecraftIncompatible(declaration, mc) {
  // Only act on stable releases and predicates we can evaluate completely.
  if (typeof mc !== 'string' || !/^\d+\.\d+(?:\.\d+)?$/.test(mc)) return false;
  const parts = versionParts(mc);
  if (parts.some(n => n > 2147483647)) return false;
  const items = Array.isArray(declaration) ? declaration : [declaration];
  return items.length > 0 && items.every(item => {
    if (typeof item !== 'string') return false;
    const matches = item.trim().split(/ +/).map(clause => matchesClause(parts, clause));
    return !matches.includes(null) && matches.includes(false);
  });
}

async function inspect(file, mc) {
  const stat = await fsp.stat(file);
  const key = `${file}|${stat.size}|${stat.mtimeMs}`;
  const name = path.basename(file);
  const enabled = /\.jar$/i.test(name);
  const base = name.replace(/\.disabled$/i, '');
  if (!cache.has(key)) {
    let entry;
    try {
      const mod = await readModInfo(file);
      entry = mod ? { ...describe(mod.info, base), icon: mod.icon, fabric: true } : { ...describe({}, base), fabric: false };
    } catch {
      entry = { ...describe({}, base), fabric: false, broken: true };
    }
    cache.set(key, entry);
  }
  const entry = cache.get(key);
  return {
    ...entry, file: base, enabled, size: stat.size,
    warn: !entry.fabric ? (entry.broken ? 'повреждён' : 'не Fabric')
      : minecraftIncompatible(entry.minecraft, mc) ? `не для ${mc}` : null,
  };
}

async function list(root, mc) {
  const dir = modsDir(root);
  await fsp.mkdir(dir, { recursive: true });
  const names = (await fsp.readdir(dir)).filter(n => /\.jar(\.disabled)?$/i.test(n));
  const mods = (await Promise.all(names.map(async n => {
    try { return await inspect(path.join(dir, n), mc); } catch { return null; }
  }))).filter(Boolean);
  return mods.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
}

async function add(root, mc, files) {
  const dir = modsDir(root);
  await fsp.mkdir(dir, { recursive: true });
  const existing = await list(root, mc);
  const results = [];
  for (const source of files) {
    const name = path.basename(source);
    if (!/\.jar$/i.test(name)) {
      results.push({ file: name, error: 'не мод: нужен файл .jar' });
      continue;
    }
    let mod;
    try {
      mod = await readModInfo(source);
    } catch {
      mod = null;
    }
    if (!mod) {
      results.push({ file: name, error: 'это не мод Fabric' });
      continue;
    }
    const info = describe(mod.info, name);
    if (isBuiltin(info.id)) {
      results.push({ file: name, error: `«${info.name}» уже встроен в лоадер`, builtin: true });
      continue;
    }
    const same = existing.find(m => m.id === info.id);
    const target = path.join(dir, name);
    if (path.resolve(source) === path.resolve(target)) {
      results.push({ file: name, name: info.name, replaced: false });
      continue;
    }
    const staging = await fsp.mkdtemp(path.join(dir, '.incoming-'));
    const staged = path.join(staging, name);
    try {
      await fsp.copyFile(source, staged);
      // Rename replaces the destination only once the new file is complete.
      await fsp.rename(staged, target);
      if (same && same.file + (same.enabled ? '' : '.disabled') !== name) {
        await fsp.rm(path.join(dir, same.file + (same.enabled ? '' : '.disabled')), { force: true });
      }
      const index = existing.findIndex(m => m.id === info.id);
      const next = { ...info, file: name, enabled: true };
      if (index < 0) existing.push(next);
      else existing[index] = next;
    } finally {
      await fsp.rm(staging, { recursive: true, force: true });
    }
    results.push({ file: name, name: info.name, replaced: !!same });
  }
  return results;
}

async function setEnabled(root, file, on) {
  if (typeof file !== 'string' || /[\\/:\0]/.test(file) || !/\.jar$/i.test(file)) {
    throw new Error('Некорректное имя файла');
  }
  const name = file;
  const dir = modsDir(root);
  const from = path.join(dir, on ? name + '.disabled' : name);
  const to = path.join(dir, on ? name : name + '.disabled');
  await moveMod(from, to);
}

async function moveMod(from, to) {
  try {
    await fsp.link(from, to);
  } catch (e) {
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK'].includes(e.code)) throw e;
    await fsp.copyFile(from, to, constants.COPYFILE_EXCL);
  }
  try {
    await fsp.unlink(from);
  } catch (e) {
    if (e.code === 'ENOENT') return;
    await fsp.unlink(to).catch(() => {});
    throw e;
  }
}

// Stage removed mods for Undo; emptyTrash handles disposal.
async function remove(root, file) {
  const base = safeName(file);
  const dir = modsDir(root);
  const trash = trashDir(root);
  await fsp.mkdir(trash, { recursive: true });
  for (const name of [base, base + '.disabled']) {
    try {
      await fsp.rename(path.join(dir, name), path.join(trash, name));
      return name;
    } catch { /* try the other name */ }
  }
  throw new Error('файл не найден');
}

async function restore(root, token) {
  const name = safeName(token);
  await fsp.rename(path.join(trashDir(root), name), path.join(modsDir(root), name));
}

async function emptyTrash(root, moveToRecycleBin) {
  const trash = trashDir(root);
  let names = [];
  try {
    names = await fsp.readdir(trash, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of names) {
    if (!entry.isFile() || !/\.jar(?:\.disabled)?$/i.test(entry.name)) continue;
    try { await moveToRecycleBin(path.join(trash, entry.name)); } catch { /* keep the mod for recovery */ }
  }
}

module.exports = { list, add, setEnabled, moveMod, remove, restore, emptyTrash, modsDir, inspect, isBuiltin, minecraftIncompatible };
