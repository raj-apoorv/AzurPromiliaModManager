'use strict';

const { createReadStream, createWriteStream, constants } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { t } = require('./i18n');
const { usePackage, expectedHash, equivalentHashes, resourceBuildLabel, maxEntries } = require('./replacement-package');
const { relativeFile, realDirectory, existingFile, inside, pathKey } = require('./replacement-paths');

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha256 = /^[0-9a-f]{64}$/;

async function hashFile(file) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

async function copyWithHash(read, file, checkSize = () => {}) {
  const digest = createHash('sha256');
  const hashStream = new Transform({
    transform(chunk, _encoding, callback) {
      try {
        checkSize(chunk.length);
      } catch (error) {
        return callback(error);
      }
      digest.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(await read(), hashStream, createWriteStream(file, { flags: 'wx' }));
  await syncFile(file);
  return digest.digest('hex');
}

async function syncFile(file) {
  const handle = await fs.open(file, 'r+');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function writeJson(directory, name, value) {
  const temporary = path.join(directory, '.' + randomUUID() + '.tmp');
  try {
    await fs.writeFile(temporary, JSON.stringify(value, null, 2), { flag: 'wx' });
    await syncFile(temporary);
    await fs.rename(temporary, path.join(directory, name));
  } finally {
    await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function readJson(root, name, optional = false) {
  let file;
  try {
    ({ file } = await existingFile(root, name));
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  }
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

function checkMapping(rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > maxEntries) {
    throw new Error(t('请至少指定一个要替换的游戏文件。'));
  }
  const targets = new Set();
  return rows.map(row => {
    const source = relativeFile(row?.source);
    const target = relativeFile(row?.target);
    const key = pathKey(target);
    if (targets.has(key)) throw new Error(t('多个替换文件指向同一路径：{0}', target));
    targets.add(key);
    return {
      source, target, originalSha256: expectedHash(row.originalSha256),
      replacementSha256: expectedHash(row.replacementSha256, true),
      equivalentOriginalSha256: equivalentHashes(row.equivalentOriginalSha256),
    };
  });
}

function gameChanged(target) {
  return new Error(t('游戏文件已变化，未覆盖此文件：{0}', target));
}

async function gameFile(root, target) {
  try {
    return await existingFile(root, target);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(t('游戏目录中找不到原文件：{0}', target));
    throw error;
  }
}

function missingTargetsError(root, mod, missing) {
  const listed = missing.slice(0, 12);
  const lines = [
    t('找不到 {1} 个原始游戏文件，未安装 {0}。', mod.name, missing.length),
    t('所选游戏目录：{0}', root),
  ];
  if (mod.resourceBuild) lines.push(t('此 Mod 所需的资源版本：{0}', mod.resourceBuild));
  lines.push('', ...listed.map(target => '• ' + target));
  if (missing.length > listed.length) lines.push(t('另有 {0} 个文件缺失。', missing.length - listed.length));
  lines.push('');
  if (missing.every(target => pathKey(target).startsWith('azurpromiliajp_data/'))) {
    lines.push(t('此 Mod 需要日服 PC 客户端。请选择 AzurPromiliaJP.exe 所在的游戏目录。'));
  }
  lines.push(t('请确认游戏目录和资源版本是否与 Mod 一致，以及启动器是否已完成下载。'));
  return new Error(lines.join('\n'));
}

function originalHashes(row) {
  return [...new Set([row.originalSha256, ...row.equivalentOriginalSha256].filter(Boolean))];
}

function resourceIdentity(row) {
  const name = pathKey(path.posix.basename(row.target));
  const originals = originalHashes(row);
  // Only group explicitly listed .r paths whose manifests describe the same bytes.
  if (!name.endsWith('.r') || !row.replacementSha256 || !originals.length) return null;
  return JSON.stringify([name, row.replacementSha256, originals.sort()]);
}

async function replaceFile(root, target, source, before, after, checkInactive) {
  const { file, stat } = await gameFile(root, target);
  const temporary = path.join(path.dirname(file), '.azur-replacement-' + randomUUID() + '.tmp');
  try {
    await fs.copyFile(source, temporary, constants.COPYFILE_EXCL);
    await syncFile(temporary);
    if (await hashFile(temporary) !== after) throw new Error(t('替换文件校验失败：{0}', target));
    await fs.chmod(temporary, stat.mode & 0o777);
    const current = await gameFile(root, target);
    if (await hashFile(current.file) !== before) throw gameChanged(target);
    await checkInactive();
    await fs.rename(temporary, current.file);
  } finally {
    await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

class ReplacementMods {
  constructor(directory, checkInactive) {
    this.directory = directory;
    this.checkInactive = checkInactive;
  }

  async repository() {
    // Validate the portable parent before creating the sibling of mods/.
    const parent = await fs.realpath(path.dirname(this.directory));
    const directory = path.join(parent, path.basename(this.directory));
    try { await fs.mkdir(directory); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    return realDirectory(directory);
  }

  async list() {
    const root = await this.repository();
    const result = [];
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory() && uuid.test(entry.name)) result.push(await this.readMod(root, entry.name));
    }
    return result.sort((a, b) => a.name.localeCompare(b.name));
  }

  async readMod(repository, id) {
    if (typeof id !== 'string' || !uuid.test(id)) throw new Error(t('找不到此替换 Mod。'));
    const dir = await realDirectory(path.join(repository, id));
    if (!inside(repository, dir)) throw new Error(t('路径无效或不安全：{0}', id));
    const config = await readJson(dir, 'mod.json');
    const files = checkMapping(config.files).map((row, i) => ({ ...row, hash: config.files[i].hash }));
    if (config.schemaVersion !== 1 || typeof config.name !== 'string' || files.some(row => !sha256.test(row.hash))) {
      throw new Error(t('无法读取替换 Mod 的记录。'));
    }
    const active = await readJson(dir, 'active.json', true);
    if (active && (!['installing', 'installed', 'restoring'].includes(active.phase) ||
        !uuid.test(active.id) || typeof active.gameRoot !== 'string' || !path.isAbsolute(active.gameRoot) ||
        !Array.isArray(active.files) || !active.files.length ||
        active.files.some(row => !sha256.test(row.originalHash) || !sha256.test(row.replacementHash)))) {
      throw new Error(t('无法读取替换 Mod 的记录。'));
    }
    if (active) {
      // Active records carry an independent copy of the installed paths and hashes.
      // They remain usable if a payload file was removed after installation.
      for (const row of active.files) row.target = relativeFile(row.target);
      if (new Set(active.files.map(row => pathKey(row.target))).size !== active.files.length) {
        throw new Error(t('无法读取替换 Mod 的记录。'));
      }
    }
    return { id, name: config.name, dir, files, active, resourceBuild: resourceBuildLabel(config.resourceBuild) };
  }

  async add(selection, { name, rows, resourceBuild }) {
    const requested = checkMapping(rows);
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) {
      throw new Error(t('请输入替换 Mod 的名称。'));
    }
    const repository = await this.repository();
    const id = randomUUID();
    const temporary = path.join(repository, '.' + id + '.import');
    await fs.mkdir(temporary);
    try {
      const payload = path.join(temporary, 'payload');
      await fs.mkdir(payload);
      const volume = await fs.statfs(payload);
      // Leave space for manifests and journals even if a ZIP claims a small size.
      let available = volume.bavail * volume.bsize - 16 * 1024 * 1024;
      const checkSize = bytes => {
        available -= bytes;
        if (available < 0) throw new Error(t('替换仓库的磁盘空间不足。'));
      };
      const files = await usePackage(selection, async entries => {
        const result = [];
        for (const [index, row] of requested.entries()) {
          const entry = entries.get(pathKey(row.source));
          if (!entry) throw new Error(t('找不到替换文件：{0}', row.source));
          const hash = await copyWithHash(entry.read, path.join(payload, String(index)), checkSize);
          if (row.replacementSha256 && hash !== row.replacementSha256) {
            throw new Error(t('替换文件校验失败：{0}', row.target));
          }
          result.push({ ...row, source: entry.name, hash });
        }
        return result;
      });
      await writeJson(temporary, 'mod.json', {
        schemaVersion: 1, name: name.trim(), files, resourceBuild: resourceBuildLabel(resourceBuild),
      });
      await fs.rename(temporary, path.join(repository, id));
      return id;
    } finally {
      await fs.rm(temporary, { recursive: true, force: true });
    }
  }

  async verifyGameRoot(repository, gameRoot) {
    const root = await realDirectory(gameRoot);
    if (inside(root, repository) || inside(repository, root)) {
      throw new Error(t('请将 Mod 管理器和替换仓库放在游戏目录之外。'));
    }
    return root;
  }

  async install(id, gameRoot) {
    const repository = await this.repository();
    const root = await this.verifyGameRoot(repository, gameRoot);
    const mods = await this.list();
    const mod = mods.find(entry => entry.id === id);
    if (!mod) throw new Error(t('找不到此替换 Mod。'));
    if (mod.active) throw new Error(t('请先卸载此替换 Mod。'));
    const owned = new Map();
    for (const entry of mods) {
      if (entry.active && path.relative(root, entry.active.gameRoot) === '') {
        for (const row of entry.active.files) owned.set(pathKey(row.target), entry.name);
      }
    }
    await this.checkInactive();
    const targets = [];
    const missing = [];
    const presentResources = new Set();
    for (const [index, row] of mod.files.entries()) {
      const owner = owned.get(pathKey(row.target));
      if (owner) throw new Error(t('另一个已安装的 Mod 修改了 {0}：{1}', row.target, owner));
      const resource = resourceIdentity(row);
      try {
        const { file } = await existingFile(root, row.target);
        targets.push({ index, row, file });
        if (resource) presentResources.add(resource);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        missing.push({ target: row.target, resource });
      }
    }
    const missingRequired = missing.filter(row => !presentResources.has(row.resource));
    if (missingRequired.length) throw missingTargetsError(root, mod, missingRequired.map(row => row.target));

    const planned = [];
    for (const { index, row, file } of targets) {
      const payload = await existingFile(mod.dir, 'payload/' + index);
      if ((row.replacementSha256 && row.replacementSha256 !== row.hash) || await hashFile(payload.file) !== row.hash) {
        throw new Error(t('替换文件校验失败：{0}', row.target));
      }
      const originalHash = await hashFile(file);
      const expectedOriginals = originalHashes(row);
      if (expectedOriginals.length && !expectedOriginals.includes(originalHash)) {
        if (originalHash === row.hash) throw new Error(t('检测到外部安装的替换文件。请先恢复原文件：{0}', row.target));
        throw new Error(t('原文件的 SHA-256 不匹配：{0}', row.target));
      }
      planned.push({ file, payload: payload.file, target: row.target, originalHash, replacementHash: row.hash });
    }

    const active = {
      id: randomUUID(), gameRoot: root, phase: 'installing', name: mod.name,
      startedAt: new Date().toISOString(),
      files: planned.map(({ target, originalHash, replacementHash }) => ({ target, originalHash, replacementHash })),
    };
    const backup = await this.backupDirectory(mod.dir, active.id, true);
    for (const row of planned) {
      const original = path.join(backup, 'originals', row.target);
      await fs.mkdir(path.dirname(original), { recursive: true });
      if (await copyWithHash(() => createReadStream(row.file), original) !== row.originalHash) {
        throw gameChanged(row.target);
      }
    }
    await writeJson(backup, 'record.json', active);
    await this.checkInactive();
    await writeJson(mod.dir, 'active.json', active);
    const changed = [];
    try {
      for (const row of planned) {
        if (row.originalHash === row.replacementHash) continue;
        await replaceFile(root, row.target, row.payload, row.originalHash, row.replacementHash, this.checkInactive);
        changed.push(row.target);
      }
      await writeJson(mod.dir, 'active.json', { ...active, phase: 'installed' });
    } catch (error) {
      try {
        // If nothing was written, clear the transaction even if preflight later
        // detected that an updater changed an untouched file.
        if (changed.length) await this.restoreFiles(root, backup, active.files.filter(row => changed.includes(row.target)));
        await this.finishRestore(mod.dir, backup, active);
      } catch {
        throw new Error(t('安装中断。请使用“恢复原文件”重试。{0}', error.message));
      }
      throw error;
    }
    return { skippedLocations: missing.length };
  }

  async backupDirectory(dir, id, create = false) {
    const name = path.join(dir, 'backups');
    if (create) {
      try { await fs.mkdir(name); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const base = await realDirectory(name);
    if (!inside(dir, base)) throw new Error(t('路径无效或不安全：{0}', name));
    const backup = path.join(base, id);
    if (create) await fs.mkdir(backup);
    const root = await realDirectory(backup);
    if (!inside(base, root)) throw new Error(t('路径无效或不安全：{0}', backup));
    return root;
  }

  async restorePlan(root, backup, rows) {
    const plan = [];
    for (const row of rows) {
      const { file } = await gameFile(root, row.target);
      const current = await hashFile(file);
      if (current !== row.originalHash && current !== row.replacementHash) throw gameChanged(row.target);
      const original = await existingFile(backup, 'originals/' + row.target);
      if (await hashFile(original.file) !== row.originalHash) {
        throw new Error(t('原文件备份校验失败：{0}', row.target));
      }
      if (current !== row.originalHash) plan.push({ ...row, original: original.file });
    }
    return plan;
  }

  async applyRestore(root, plan) {
    for (const row of plan) {
      await replaceFile(root, row.target, row.original, row.replacementHash, row.originalHash, this.checkInactive);
    }
  }

  async restoreFiles(root, backup, rows) {
    await this.applyRestore(root, await this.restorePlan(root, backup, rows));
  }

  async finishRestore(dir, backup, active) {
    await writeJson(backup, 'record.json', { ...active, phase: 'restored', restoredAt: new Date().toISOString() });
    await fs.unlink(path.join(dir, 'active.json'));
  }

  async uninstall(id) {
    const repository = await this.repository();
    const mod = await this.readMod(repository, id);
    const active = mod.active;
    if (!active) throw new Error(t('此替换 Mod 尚未安装。'));
    const root = await this.verifyGameRoot(repository, active.gameRoot);
    if (path.relative(root, active.gameRoot) !== '') throw new Error(t('游戏目录已改变，无法恢复原文件。'));
    await this.checkInactive();
    const backup = await this.backupDirectory(mod.dir, active.id);
    const plan = await this.restorePlan(root, backup, active.files);
    await writeJson(mod.dir, 'active.json', { ...active, phase: 'restoring' });
    await this.applyRestore(root, plan);
    await this.finishRestore(mod.dir, backup, active);
  }
}

module.exports = { ReplacementMods };
