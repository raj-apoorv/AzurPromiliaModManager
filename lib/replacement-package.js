'use strict';

const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const yauzl = require('./vendor/yauzl');
const { t } = require('./i18n');
const { relativeFile, realDirectory, existingFile, pathKey } = require('./replacement-paths');
const { reviewImport, isExecutableFilename } = require('./import-review');

const customManifestName = 'replacement-mod.json';
const apManifestName = 'mod.json';
const maxEntries = 10000;

function addEntry(entries, name, read) {
  name = relativeFile(name);
  const key = pathKey(name);
  if (entries.has(key)) throw new Error(t('程序包中存在重复路径：{0}', name));
  entries.set(key, { name, read });
}

async function folderEntries(root) {
  const entries = new Map();
  const pending = [''];
  let visited = 0;
  while (pending.length) {
    const parent = pending.pop();
    const folder = await fs.opendir(path.join(root, parent));
    for await (const entry of folder) {
      if (++visited > maxEntries) throw new Error(t('程序包中的条目过多。'));
      const name = relativeFile(parent ? parent + '/' + entry.name : entry.name);
      if (entry.isSymbolicLink()) throw new Error(t('无法使用链接或非普通文件：{0}', name));
      if (entry.isDirectory()) {
        const directory = await realDirectory(path.join(root, name));
        if (pathKey(path.relative(root, directory).split(path.sep).join('/')) !== pathKey(name)) {
          throw new Error(t('路径无效或不安全：{0}', name));
        }
        pending.push(name);
      } else if (entry.isFile()) {
        addEntry(entries, name, async () => createReadStream((await existingFile(root, name)).file));
      }
    }
  }
  return entries;
}

async function zipEntries(zip) {
  if (zip.entryCount > maxEntries) throw new Error(t('程序包中的条目过多。'));
  return new Promise((resolve, reject) => {
    const entries = new Map();
    zip.on('error', reject);
    zip.on('end', () => resolve(entries));
    zip.on('entry', entry => {
      try {
        const directory = entry.fileName.endsWith('/');
        relativeFile(directory ? entry.fileName.slice(0, -1) : entry.fileName);
        const kind = (entry.externalFileAttributes >>> 16) & 0xf000;
        if (kind === 0xa000 || (!directory && kind && kind !== 0x8000)) {
          throw new Error(t('无法使用链接或非普通文件：{0}', entry.fileName));
        }
        if (!directory) addEntry(entries, entry.fileName, () => zip.openReadStreamPromise(entry));
        zip.readEntry();
      } catch (error) {
        reject(error);
      }
    });
    zip.readEntry();
  });
}

async function usePackage(selection, action) {
  const { kind, paths } = selection;
  if (kind === 'folder') {
    const root = await realDirectory(paths[0]);
    return action(await folderEntries(root));
  }
  if (kind === 'zip') {
    const root = await fs.realpath(path.dirname(paths[0]));
    const { file } = await existingFile(root, path.basename(paths[0]));
    const zip = await yauzl.openPromise(file, { autoClose: false, strictFileNames: true });
    try {
      return await action(await zipEntries(zip));
    } finally {
      zip.close();
    }
  }
  const entries = new Map();
  for (const file of paths) {
    const root = await fs.realpath(path.dirname(file));
    const name = path.basename(file);
    addEntry(entries, name, async () => createReadStream((await existingFile(root, name)).file));
  }
  return action(entries);
}

function expectedHash(value, replacement = false) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/i.test(value)) {
    throw new Error(replacement
      ? t('替换文件的 SHA-256 必须是 64 位十六进制字符。')
      : t('原文件的 SHA-256 必须是 64 位十六进制字符。'));
  }
  return value.toLowerCase();
}

function equivalentHashes(value) {
  if (value == null) return [];
  const hashes = Array.isArray(value) ? value : [value];
  return [...new Set(hashes.map(hash => expectedHash(hash)).filter(Boolean))];
}

function resourceBuildLabel(value) {
  const label = typeof value === 'string' || Number.isSafeInteger(value) ? String(value).trim() : '';
  return /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(label) ? label : null;
}

async function readManifest(entry) {
  const input = await entry.read();
  const chunks = [];
  let bytes = 0;
  for await (const chunk of input) {
    bytes += chunk.length;
    if (bytes > 256 * 1024) throw new Error(t('替换清单过大。'));
    chunks.push(chunk);
  }
  try {
    const manifest = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
    if (!Array.isArray(manifest?.files) || !manifest.files.length || manifest.files.length > maxEntries) throw new Error();
    return manifest;
  } catch {
    throw new Error(t('无法读取替换清单：{0}', entry.name));
  }
}

function selectManifest(entries) {
  const manifests = [...entries.values()];
  const custom = manifests.filter(entry => pathKey(path.posix.basename(entry.name)) === customManifestName);
  if (custom.length > 1) throw new Error(t('程序包中存在多个替换清单。'));
  if (custom.length) return custom[0];
  // A payload can itself contain a mod.json. Prefer the enclosing package manifest.
  const candidates = manifests.filter(entry => pathKey(path.posix.basename(entry.name)) === apManifestName);
  if (!candidates.length) return null;
  const depth = entry => entry.name.split('/').length;
  const shallowest = Math.min(...candidates.map(depth));
  const matches = candidates.filter(entry => depth(entry) === shallowest);
  if (matches.length > 1) throw new Error(t('程序包中存在多个替换清单。'));
  return matches[0];
}

async function manifestMappings(entry, entries, fallbackName) {
  const manifest = await readManifest(entry);
  const isAP = pathKey(path.posix.basename(entry.name)) === apManifestName;
  if (!isAP && manifest.schemaVersion !== 1) throw new Error(t('无法读取替换清单：{0}', entry.name));
  if (isAP && manifest.ownedDirectories != null &&
      (!Array.isArray(manifest.ownedDirectories) || manifest.ownedDirectories.length)) {
    throw new Error(t('此清单需要管理新目录。此功能仅用于替换现有游戏文件。'));
  }
  const parent = path.posix.dirname(entry.name);
  const mapped = manifest.files.map(row => {
    const target = relativeFile(isAP ? row?.path : row?.target);
    const source = isAP ? 'files/' + target : relativeFile(row?.source);
    const payload = entries.get(pathKey(parent === '.' ? source : parent + '/' + source));
    if (!payload || payload === entry) throw new Error(t('找不到替换文件：{0}', source));
    const originalSha256 = expectedHash(row.originalSha256);
    const replacementSha256 = isAP ? expectedHash(row.sha256, true) : null;
    const equivalentOriginalSha256 = isAP ? equivalentHashes(row.equivalentOriginalSha256) : [];
    if (isAP && !replacementSha256) throw new Error(t('替换清单缺少文件的 SHA-256：{0}', target));
    if (isAP && !originalSha256 && !equivalentOriginalSha256.length) {
      throw new Error(t('替换清单缺少原文件的 SHA-256：{0}', target));
    }
    return { source: payload.name, target, originalSha256, replacementSha256, equivalentOriginalSha256 };
  });
  const name = typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : fallbackName;
  return { name: name.slice(0, 120), entries: mapped, resourceBuild: resourceBuildLabel(manifest.resourceBuild) };
}

async function inspectPackage(selection, gameRoot) {
  const preview = selection.kind === 'files' ? {
    executables: selection.paths.filter(isExecutableFilename).length,
    lua: selection.paths.filter(file => /\.lua$/i.test(file)).length,
  } : await reviewImport(selection.paths[0]);
  return usePackage(selection, async entries => {
    let name = path.basename(selection.paths[0]);
    if (selection.kind === 'zip') name = name.replace(/\.zip$/i, '');
    const manifest = selection.kind === 'files' ? null : selectManifest(entries);
    if (manifest) {
      return { ...await manifestMappings(manifest, entries, name), preview, manifest: true };
    }

    const rows = [];
    for (const entry of entries.values()) {
      let target = '';
      if (gameRoot) {
        try {
          // Suggest only a matching path. Never search for target files by basename.
          await existingFile(gameRoot, entry.name);
          target = entry.name;
        } catch { /* Enter the target explicitly if the folder layout differs. */ }
      }
      rows.push({ source: entry.name, target, originalSha256: null });
    }
    if (!rows.length) throw new Error(t('没有找到替换文件。'));
    return { name, entries: rows.sort((a, b) => a.source.localeCompare(b.source)), manifest: false, preview };
  });
}

module.exports = { inspectPackage, usePackage, expectedHash, equivalentHashes, resourceBuildLabel, maxEntries };
