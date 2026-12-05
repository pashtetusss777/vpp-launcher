'use strict';

const fsp = require('fs/promises');
const { constants } = require('fs');
const path = require('path');
const {
  exists, readJson, writeJson, sha1File, modrinth,
} = require('./util');
const { openZip, readEntry, readModInfo } = require('./zip');
const { downloadFile } = require('./download');
const mods = require('./mods');
const curseforge = require('./curseforge');

const STATE_FILE = 'launcher/pack.json';
const validVersionId = id => typeof id === 'string' && /^[\w-]{1,64}$/.test(id);
const isGameSetting = rel => /^(?:options\.txt$|config\/)/i.test(rel);

function projectId(config) {
  const id = String(config?.pack?.modrinthProject || '').trim();
  if (!id || !/^[\w.-]{2,64}$/.test(id)) return '';
  return id;
}

function statePath(root) {
  return path.join(root, STATE_FILE);
}

async function loadState(root) {
  return (await readJson(statePath(root), null)) || null;
}

async function saveState(root, state) {
  await writeJson(statePath(root), state);
}

// These belong to the launcher and the game install. A pack may write the rest, including command_history.txt.
const PACK_DENY = new Set(['launcher', 'versions', 'libraries', 'runtime', 'assets']);

function safeRel(rel) {
  const n = String(rel || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = n.split('/').filter(part => part && part !== '.');
  const top = (parts[0] || '').toLowerCase();
  if (!parts.length || n.startsWith('/') || n.includes('..') || n.includes('\0') || n.includes(':') || PACK_DENY.has(top)
    || parts.some(part => /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(part))) {
    throw new Error(`Небезопасный путь в сборке: ${rel}`);
  }
  return parts.join('/');
}

function packDownload(url) {
  if (!/^https:\/\//i.test(url)) return '';
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return ''; }
  const ok = host === 'cdn.modrinth.com'
    || host === 'github.com'
    || host === 'objects.githubusercontent.com'
    || host === 'raw.githubusercontent.com'
    || host === 'gitlab.com'
    || host.endsWith('.gitlab.com');
  return ok ? url : '';
}

function clientWanted(file) {
  const side = file.env?.client;
  return side !== 'unsupported';
}

async function latestVersion(project, signal) {
  const versions = await modrinth(`/project/${encodeURIComponent(project)}/version`, { signal });
  if (!Array.isArray(versions) || !versions.length) throw new Error('У модпака нет версий на Modrinth');
  // Prefer a version that actually ships an .mrpack
  const withPack = versions.find(v => (v.files || []).some(f => /\.mrpack$/i.test(f.filename || f.file_name || '')));
  return withPack || versions[0];
}

function pickMrpackFile(version) {
  const files = version.files || [];
  const primary = files.find(f => f.primary && /\.mrpack$/i.test(f.filename || ''));
  const any = files.find(f => /\.mrpack$/i.test(f.filename || ''));
  const file = primary || any || files.find(f => f.primary) || files[0];
  if (!file?.url) throw new Error('В версии модпака нет файла .mrpack');
  if (!/^https:\/\//i.test(file.url)) throw new Error('Ссылка на файл сборки не подходит');
  return {
    url: file.url,
    filename: file.filename || 'pack.mrpack',
    size: file.size || 0,
    sha1: file.hashes?.sha1 || '',
    sha512: file.hashes?.sha512 || '',
  };
}

function fileStamp(stat, sha1) {
  return `${sha1}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
}

async function fileMatches(abs, sha1, size, verification) {
  try {
    const st = await fsp.stat(abs);
    if (!st.isFile()) return false;
    if (size != null && size > 0 && st.size !== size) return false;
    if (!sha1) return true;
    const key = verification && path.relative(verification.root, abs);
    const stamp = fileStamp(st, sha1);
    if (verification?.known?.[key] !== stamp) {
      if (await sha1File(abs) !== sha1.toLowerCase()) return false;
      if (fileStamp(await fsp.stat(abs), sha1) !== stamp) return false;
    }
    if (verification) verification.files[key] = stamp;
    return true;
  } catch {
    return false;
  }
}

// A switched-off mod is the same jar named *.jar.disabled. It is already here.
async function haveFile(abs, sha1, size, verification) {
  if (await fileMatches(abs, sha1, size, verification)) return true;
  if (/\.jar$/i.test(abs)) return fileMatches(abs + '.disabled', sha1, size, verification);
  return false;
}

async function readIndexFromMrpack(mrpackPath) {
  const zip = await openZip(mrpackPath);
  const raw = await readEntry(zip, 'modrinth.index.json', 8 * 1048576);
  if (!raw) throw new Error('В .mrpack нет modrinth.index.json');
  const index = JSON.parse(raw.toString('utf8'));
  if (index.game && index.game !== 'minecraft') throw new Error('Этот mrpack не для Minecraft');
  if (!Array.isArray(index.files)) throw new Error('Повреждённый индекс сборки');
  return index;
}

// GNU tar (the `tar` on Arch and most Linux) cannot read a zip, and an .mrpack is a zip.
// Read the two override folders ourselves. client-overrides is applied second, so it wins.
// Files land in the game folder only after every entry has been read.
async function applyOverrides(mrpackPath, root, { preserveSettings = false } = {}) {
  const zip = await openZip(mrpackPath);
  const staging = path.join(root, 'launcher', 'mrpack-staging');
  await fsp.rm(staging, { recursive: true, force: true });
  await fsp.mkdir(staging, { recursive: true });
  const applied = [];
  const maxFile = 256 * 1048576;
  const maxTotal = 1024 * 1048576;
  let files = 0;
  let total = 0;
  try {
    for (const prefix of ['overrides/', 'client-overrides/']) {
      for (const name of zip.entries.keys()) {
        const norm = name.replace(/\\/g, '/');
        if (!norm.startsWith(prefix) || norm.endsWith('/')) continue;
        const rel = safeRel(norm.slice(prefix.length));
        const entry = zip.entries.get(name);
        files += 1;
        total += entry?.uncompressed || 0;
        if (!entry || entry.uncompressed > maxFile || files > 4000 || total > maxTotal) {
          throw new Error(`Не удалось прочитать файл сборки: ${rel}`);
        }
        const data = await readEntry(zip, name, maxFile);
        if (!data) throw new Error(`Не удалось прочитать файл сборки: ${rel}`);
        const dest = path.join(staging, ...rel.split('/'));
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        await fsp.writeFile(dest, data);
        applied.push(rel);
      }
    }
    for (const rel of applied) {
      const dest = path.join(root, ...rel.split('/'));
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      const exclusive = preserveSettings && isGameSetting(rel);
      try {
        await fsp.copyFile(path.join(staging, ...rel.split('/')), dest, exclusive ? constants.COPYFILE_EXCL : 0);
      } catch (e) {
        if (!exclusive || e.code !== 'EEXIST') throw e;
      }
    }
    return applied;
  } finally {
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

function depsFromIndex(index) {
  const d = index.dependencies || {};
  const out = {};
  if (d.minecraft) out.minecraft = String(d.minecraft);
  if (d['fabric-loader']) out.fabricLoader = String(d['fabric-loader']);
  return out;
}

// Prefer managed mods over user copies with the same Fabric ID.
async function sweepIncompatible(root, mc, keepPaths) {
  // Keep case-only variants of managed paths on case-insensitive filesystems too.
  const safe = new Set(Array.from(keepPaths, rel => rel.toLowerCase()));
  const dir = mods.modsDir(root);
  let names = [];
  try { names = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const managedIds = new Set();
  const unmanaged = [];
  for (const entry of names) {
    const { name } = entry;
    if (!entry.isFile() || !/\.jar$/i.test(name)) continue;
    const source = path.join(dir, name);
    const mod = await readModInfo(source, { withIcon: false }).catch(() => null);
    if (!mod?.info) continue;
    if (safe.has(`mods/${name.toLowerCase()}`)) {
      if (typeof mod.info.id === 'string') managedIds.add(mod.info.id);
    } else {
      unmanaged.push({ name, source, info: mod.info });
    }
  }
  const swept = [];
  for (const { name, source, info } of unmanaged) {
    if (!managedIds.has(info.id) && !mods.minecraftIncompatible(info.depends?.minecraft, mc)) continue;
    for (let n = 0; ; n++) {
      const base = n ? `${name.slice(0, -4)} (${n})${name.slice(-4)}` : name;
      const dest = path.join(dir, `${base}.disabled`);
      try {
        await mods.moveMod(source, dest);
      } catch (e) {
        if (e.code === 'EEXIST') continue;
        throw e;
      }
      swept.push(name);
      break;
    }
  }
  return swept;
}

async function status(root, config) {
  const project = projectId(config);
  if (!project) return { enabled: false };
  const local = await loadState(root);
  let remote = null;
  try {
    const version = await latestVersion(project);
    remote = {
      versionId: version.id,
      versionNumber: version.version_number || version.name || version.id,
      name: version.name || version.version_number || '',
    };
  } catch (e) {
    return {
      enabled: true,
      project,
      local: local ? {
        versionId: local.versionId,
        versionNumber: local.versionNumber,
      } : null,
      error: e.message,
      upToDate: false,
    };
  }
  const upToDate = !!(local && local.versionId && local.versionId === remote.versionId);
  return {
    enabled: true,
    project,
    local: local ? { versionId: local.versionId, versionNumber: local.versionNumber } : null,
    remote,
    upToDate,
  };
}

async function installIndex(root, mrpackPath, {
  signal, report, previous, verification, label = 'Ставим моды', applyPackOverrides = true, sweepMods = true,
  preserveSettings = false,
} = {}) {
  const stage = (text, extra = {}) => report?.(text, extra);
  stage('Читаем состав сборки…');
  const index = await readIndexFromMrpack(mrpackPath);
  const indexFiles = index.files.filter(clientWanted).map(f => {
    const rel = safeRel(f.path);
    const downloads = (f.downloads || []).map(packDownload).filter(Boolean);
    if ((f.downloads || []).some(u => /^https:\/\//i.test(u)) && !downloads.length) {
      throw new Error(`Ссылка на файл сборки не подходит: ${rel}`);
    }
    return {
      path: rel,
      sha1: f.hashes?.sha1 || '',
      sha512: f.hashes?.sha512 || '',
      size: f.fileSize || f.file_size || 0,
      downloads,
    };
  });
  const wanted = indexFiles.filter(f => f.sha1 && f.downloads.length);

  const prevPaths = new Map();
  for (const file of previous?.files || []) {
    try { prevPaths.set(safeRel(file.path), file.sha1); } catch { /* skip unsafe paths */ }
  }
  // Recover index paths omitted by older pack.json files from the cached mrpack.
  if (validVersionId(previous?.versionId) && !previous?.verified) {
    try {
      const oldPack = path.join(root, 'launcher', 'mrpack', `${previous.versionId}.mrpack`);
      const oldIndex = await readIndexFromMrpack(oldPack);
      for (const f of oldIndex.files.filter(clientWanted)) {
        try { prevPaths.set(safeRel(f.path), f.hashes?.sha1); } catch { /* skip unsafe paths */ }
      }
    } catch { /* no cached mrpack for that version */ }
  }
  const missing = [];
  for (const file of wanted) {
    signal?.throwIfAborted();
    const abs = path.join(root, ...file.path.split('/'));
    if (!await haveFile(abs, file.sha1, file.size, verification)) missing.push(file);
  }

  if (missing.length) {
    const total = missing.reduce((s, f) => s + (f.size || 0), 0) || missing.length;
    let done = 0;
    let files = 0;
    stage(`${label} · 0 из ${missing.length}`, { done: 0, total, files: 0, count: missing.length });
    for (const file of missing) {
      if (signal?.aborted) throw Object.assign(new Error('Отменено'), { name: 'AbortError' });
      const abs = path.join(root, ...file.path.split('/'));
      await downloadFile(file.downloads[0], abs, {
        sha1: file.sha1,
        size: file.size || undefined,
        signal,
        attempts: 3,
        onBytes: n => {
          done += n;
          stage(`${label} · ${files + 1} из ${missing.length}`, {
            done: total ? done : files,
            total: total || missing.length,
            files,
            count: missing.length,
          });
        },
      });
      files++;
      stage(`${label} · ${files} из ${missing.length}`, {
        done: total ? Math.min(done, total) : files,
        total: total || missing.length,
        files,
        count: missing.length,
      });
    }
  }

  signal?.throwIfAborted();
  stage('Применяем конфиги сборки…');
  const overrides = applyPackOverrides
    ? await applyOverrides(mrpackPath, root, { preserveSettings })
    : (previous?.overrides || []);
  const nextPaths = new Set([...indexFiles.map(f => f.path), ...overrides]);
  const keep = new Set(Array.from(nextPaths, rel => rel.toLowerCase()));
  for (const old of previous?.overrides || []) {
    let rel;
    try { rel = safeRel(old); } catch { continue; }
    // Keep game and mod settings even when a new pack stops shipping them.
    if (/^(mods|resourcepacks|shaderpacks)\//i.test(rel) && !prevPaths.has(rel)) prevPaths.set(rel, '');
  }
  for (const [rel, sha1] of prevPaths) {
    if (keep.has(rel.toLowerCase()) || isGameSetting(rel)) continue;
    const file = path.join(root, ...rel.split('/'));
    const obsolete = [file];
    if (/\.jar$/i.test(rel) && !keep.has(`${rel.toLowerCase()}.disabled`)) obsolete.push(file + '.disabled');
    // A user may have replaced a pack file with a different mod under the same name.
    for (const target of obsolete) {
      if (/^[\da-f]{40}$/i.test(sha1 || '') && !await fileMatches(target, sha1)) continue;
      await fsp.rm(target, { force: true }).catch(() => {});
    }
  }

  const deps = depsFromIndex(index);
  let swept = [];
  if (sweepMods && /^\d+\.\d+(?:\.\d+)?$/.test(deps.minecraft || '')) {
    swept = await sweepIncompatible(root, deps.minecraft, nextPaths);
    if (swept.length) {
      stage(`Отключены несовместимые моды и дубликаты: ${swept.length}`);
    }
  }

  return { index, indexFiles, wanted, missing, overrides, swept, deps };
}

async function installJarZip(root, archive, mc) {
  const zip = await openZip(archive);
  const staging = path.join(root, 'launcher', 'import-staging');
  await fsp.rm(staging, { recursive: true, force: true });
  await fsp.mkdir(staging, { recursive: true });
  try {
    const jars = [];
    const maxFile = 256 * 1048576;
    const maxTotal = 1024 * 1048576;
    let files = 0;
    let total = 0;
    for (const name of zip.entries.keys()) {
      const norm = name.replace(/\\/g, '/');
      if (norm.endsWith('/') || !/\.jar$/i.test(norm)) continue;
      const parts = norm.split('/');
      if (parts.some(part => !part || part === '.' || part === '..' || part === '__MACOSX' || part.startsWith('.'))) continue;
      const entry = zip.entries.get(name);
      files += 1;
      total += entry?.uncompressed || 0;
      if (!entry || entry.uncompressed > maxFile || files > 4000 || total > maxTotal) {
        throw new Error(`Не удалось прочитать файл сборки: ${norm}`);
      }
      const data = await readEntry(zip, name, maxFile);
      if (!data) throw new Error(`Не удалось прочитать файл сборки: ${norm}`);
      const dest = path.join(staging, ...parts);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.writeFile(dest, data);
      jars.push(dest);
    }
    if (!jars.length) throw new Error('В архиве нет модов. Нужен .mrpack или zip с файлами .jar');
    return await mods.add(root, mc, jars);
  } finally {
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

async function installCurse(root, archive, manifest, report) {
  const stage = (text, extra = {}) => report?.(text, extra);
    const files = (manifest.files || []).filter(f => {
      if (!f || f.required === false) return false;
      return Number.isInteger(f.projectID) && f.projectID > 0 && Number.isInteger(f.fileID) && f.fileID > 0;
    });
  if (!files.length) throw new Error('В сборке CurseForge нет модов');
  let downloaded = 0;
  for (let i = 0; i < files.length; i++) {
    const entry = files[i];
    stage(`Ставим моды · ${i + 1} из ${files.length}`, { done: i, total: files.length });
    const info = await curseforge.request(`/mods/${entry.projectID}/files/${entry.fileID}`);
    const file = info?.data;
    const filename = path.basename(String(file?.fileName || ''));
    if (!file || !/\.jar$/i.test(filename)) continue;
    const url = curseforge.fileUrl(file);
    if (!url) continue;
    const dest = path.join(mods.modsDir(root), filename);
    const sha1 = (file.hashes || []).find(h => h.algo === 1)?.value || '';
    if (await haveFile(dest, sha1, file.fileLength || null)) continue;
    await downloadFile(url, dest, { sha1, size: file.fileLength || undefined, attempts: 3 });
    downloaded++;
  }
  stage('Применяем конфиги сборки…');
  await applyOverrides(archive, root);
  return {
    kind: 'curse',
    name: manifest.name || path.basename(archive),
    downloaded,
    total: files.length,
  };
}

async function installDropped(root, file, mc, report) {
  const base = path.basename(String(file || ''));
  if (!/\.(mrpack|zip)$/i.test(base)) throw new Error('Нужен файл .mrpack или .zip');
  let zip;
  try {
    zip = await openZip(file);
  } catch {
    throw new Error('Это не архив .mrpack или .zip');
  }
  if (zip.entries.has('modrinth.index.json')) {
    const applied = await installIndex(root, file, { report, sweepMods: false });
    return {
      kind: 'mrpack',
      name: applied.index.name || base,
      version: applied.index.versionId || '',
      downloaded: applied.missing.length,
      total: applied.wanted.length,
      minecraft: applied.deps.minecraft || '',
    };
  }
  if (zip.entries.has('manifest.json')) {
    const raw = await readEntry(zip, 'manifest.json', 2 * 1048576);
    let manifest = null;
    try { manifest = JSON.parse(raw.toString('utf8')); } catch { manifest = null; }
    if (manifest?.manifestType === 'minecraftModpack' && Array.isArray(manifest.files)) {
      return installCurse(root, file, manifest, report);
    }
  }
  const results = await installJarZip(root, file, mc);
  return { kind: 'jars', results };
}

async function sync(root, config, { signal, report } = {}) {
  const project = projectId(config);
  if (!project) return { skipped: true, config };

  const stage = (text, extra = {}) => report?.({ stage: 'pack', text, ...extra });
  stage('Проверяем сборку на Modrinth…');

  const local = await loadState(root);
  const pending = path.join(root, 'launcher', 'pack.pending');
  let version;
  try {
    version = await latestVersion(project, signal);
  } catch (e) {
    signal?.throwIfAborted();
    if (local?.project !== project || !validVersionId(local.versionId) || !Array.isArray(local.files) || await exists(pending)) throw e;
    stage('Modrinth недоступен. Используем установленную сборку.');
    return {
      offline: true,
      versionId: local.versionId,
      versionNumber: local.versionNumber || local.versionId,
      config: effectiveConfig(config, local),
      state: local,
    };
  }
  const packFile = pickMrpackFile(version);
  const versionId = version.id;
  if (!validVersionId(versionId)) throw new Error('Modrinth вернул некорректный ID сборки');
  const versionNumber = version.version_number || version.name || versionId;

  const cacheDir = path.join(root, 'launcher', 'mrpack');
  await fsp.mkdir(cacheDir, { recursive: true });
  const mrpackPath = path.join(cacheDir, `${versionId}.mrpack`);

  const verification = { root, known: local?.verified, files: Object.create(null) };
  const needPack = !(await fileMatches(mrpackPath, packFile.sha1, packFile.size, verification));
  if (needPack) {
    stage(`Скачиваем сборку ${versionNumber}…`, { done: 0, total: packFile.size || 1 });
    let done = 0;
    await downloadFile(packFile.url, mrpackPath, {
      sha1: packFile.sha1,
      size: packFile.size || undefined,
      signal,
      attempts: 3,
      onBytes: n => {
        done += n;
        stage(`Скачиваем сборку ${versionNumber}…`, {
          done,
          total: packFile.size || done,
        });
      },
    });
  }

  signal?.throwIfAborted();
  // A failed update can leave mixed files. Don't launch that instance offline.
  await fsp.writeFile(pending, versionId);
  const applied = await installIndex(root, mrpackPath, {
    signal,
    previous: local,
    verification,
    applyPackOverrides: local?.versionId !== versionId,
    preserveSettings: !local,
    sweepMods: local?.lastSweep !== versionId,
    label: 'Обновляем моды',
    report: (text, extra) => stage(text, extra),
  });
  const { indexFiles, missing, overrides, swept, deps } = applied;
  const state = {
    project,
    versionId,
    versionNumber,
    name: version.name || versionNumber,
    // Record all index paths so future updates can clean up obsolete files.
    files: indexFiles.map(({ path, sha1 }) => ({ path, sha1 })),
    overrides,
    verified: verification.files,
    lastSweep: versionId,
    dependencies: deps,
    updatedAt: Date.now(),
  };
  await saveState(root, state);
  await fsp.rm(pending, { force: true });

  // Clean old cached mrpacks
  try {
    for (const name of await fsp.readdir(cacheDir)) {
      if (name === `${versionId}.mrpack`) continue;
      if (/\.mrpack$/i.test(name)) await fsp.rm(path.join(cacheDir, name), { force: true });
    }
  } catch { /* ok */ }

  stage('Сборка актуальна', { done: 1, total: 1 });

  return {
    skipped: false,
    updated: !local || local.versionId !== versionId || missing.length > 0,
    versionId,
    versionNumber,
    downloaded: missing.length,
    config: effectiveConfig(config, state),
    state,
    swept,
  };
}

function effectiveConfig(config, state) {
  if (!state?.dependencies) return config;
  return {
    ...config,
    ...(state.dependencies.minecraft ? { minecraft: state.dependencies.minecraft } : {}),
    ...(state.dependencies.fabricLoader ? { fabricLoader: state.dependencies.fabricLoader } : {}),
  };
}

module.exports = {
  projectId,
  status,
  sync,
  loadState,
  effectiveConfig,
  installDropped,
  installIndex,
  applyOverrides,
  safeRel,
};
