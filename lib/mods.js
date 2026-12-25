'use strict';

const { t } = require('./i18n');

/**
 * Mod 仓库 / 导入 / 部署
 *
 * 架构：
 *   项目根目录\mods\         ← 用户仓库，只管往里丢
 *   bundle\engine\Mods\      ← 3DMigoto 运行时目录（加载器写死，不能改）
 *   bundle\engine\AzurLua\mods\ ← AzurLua 运行时目录（运行时写死，不能改）
 *
 * 用户拖一个文件/文件夹/压缩包进来，本模块负责：
 *   1. 解开压缩包（如果有）
 *   2. 在嵌套目录里找到真正的 mod 根（含 mod.ini / config.ui.json）
 *   3. 判定类型（azlua1 → AzurLua，否则 3DMigoto）
 *   4. 复制进仓库，并部署到对应运行时目录
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { createHash, randomUUID } = require('crypto');
const { isSafeName, samePath, resolveInside, readSmallText } = require('./safe-path');
const { sha256 } = require('./launch-trust');
const { inspectFile } = require('./mod-review');

const DISABLED_PREFIX = 'DISABLED_';
const MAX_FILES = 10000;
const MAX_BYTES = 2 * 1024 ** 3;
const EXECUTABLE_EXT = /\.(?:exe|dll|com|cmd|bat|ps1|scr|pif|lnk|url|msi|msp|js|jse|vbs|vbe|wsf|wsh|hta|reg|cpl|sys|chm|node|ocx|mjs|cjs|py|pyw|au3|ahk|sh|jar|appx|msix|gadget|sct)$/i;

function isValidModId(id) {
  return isSafeName(id) && id.length <= 128 && /^[\p{L}\p{N}_][\p{L}\p{N}_. -]*$/u.test(id);
}

function modName(name) {
  const plain = name.startsWith(DISABLED_PREFIX) ? name.slice(DISABLED_PREFIX.length) : name;
  if (!isSafeName(plain) || plain.startsWith('.') || /^DISABLED/i.test(plain)) {
    throw new Error(t('Mod 目录名不安全'));
  }
  return plain;
}


// ─────────────────────────────────────────────────────────────
// 识别
// ─────────────────────────────────────────────────────────────

/** 一个目录是不是 mod 根 */
function isModRoot(dir) {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const names = entries.map(e => e.name);
    const lower = names.map(n => n.toLowerCase());

    // 有可识别的描述文件（不锁文件名）
    const metafiles = require('./metafiles');
    if (metafiles.findModIni(dir)) return true;

    // 有配置表（按内容认，不看名字）
    const cfg = metafiles.findConfigSchema(dir, '');
    if (cfg.schema) return true;

    // AzurLua 的常见形态：main.lua + 任意 ini
    if (lower.includes('main.lua') && lower.some(n => n.endsWith('.ini'))) return true;

    // 3DMigoto 常见：有 .ini 且同目录有 Meshes/ 或 Textures/ 或 Shaders/
    const hasIni = lower.some(n => n.endsWith('.ini') && n !== 'desktop.ini');
    const hasContent = ['meshes', 'textures', 'shaders'].some(d => lower.includes(d));
    if (hasIni && hasContent) return true;

    return false;
  } catch {
    return false;
  }
}

/** 读 mod.ini 的 [mod] 段（容错） */
function readIniSection(file, section = 'mod') {
  const out = Object.create(null);
  try {
    const txt = readSmallText(file);
    let cur = '';
    for (const raw of txt.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith(';') || line.startsWith('#')) continue;
      const sm = /^\[(.+)\]$/.exec(line);
      if (sm) { cur = sm[1].trim().toLowerCase(); continue; }
      if (cur !== section.toLowerCase()) continue;
      const kv = /^([^=]+)=(.*)$/.exec(line);
      if (kv) out[kv[1].trim().toLowerCase()] = kv[2].trim();
    }
  } catch { /* ignore */ }
  return out;
}

/**
 * 判定 mod 类型。
 *   azlua  : 描述文件里 api=azlua1，或有配置表 + main.lua
 *   3dmigoto: 其余
 */
function detectKind(dir) {
  const metafiles = require('./metafiles');

  const ini = metafiles.findModIni(dir);
  let iniText = '';
  if (ini) {
    try { iniText = readSmallText(ini); } catch { /* ignore */ }
    const meta = readIniSection(ini);
    if ((meta.api || '').toLowerCase() === 'azlua1') return 'azlua';
  }

  const hasMainLua = fs.existsSync(path.join(dir, 'main.lua'));
  if (hasMainLua) {
    const cfg = metafiles.findConfigSchema(dir, iniText);
    if (cfg.schema) return 'azlua';
    // 有 main.lua 又有 api 字段的，也按 AzurLua 处理
    if (iniText && /^\s*api\s*=\s*azlua/im.test(iniText)) return 'azlua';
  }

  return '3dmigoto';
}

/**
 * 在任意深度里找所有 mod 根目录。
 * @returns {string[]} 相对传入目录的路径列表
 */
function findModRoots(root, maxDepth = 12) {
  const found = [];
  const seen = new Set();
  let visited = 0;
  const MAX_DIRS = 5000;   // 防止拖进巨型目录树时卡死

  function walk(dir, depth) {
    if (depth > maxDepth) return;
    if (visited >= MAX_DIRS) return;
    visited++;
    let real;
    try { real = fs.realpathSync(dir); } catch { return; }
    if (seen.has(real)) return;
    seen.add(real);

    if (isModRoot(dir)) {
      found.push(dir);
      // mod 内部通常还有子目录（Meshes 等），不再向下找
      return;
    }

    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }

    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const n = e.name;
      if (n.startsWith('.') || n === 'node_modules' || n === '__MACOSX') continue;
      walk(path.join(dir, n), depth + 1);
    }
  }

  walk(root, 0);
  return found;
}

// ─────────────────────────────────────────────────────────────
// 解压
// ─────────────────────────────────────────────────────────────

// 解压交给 archive.js：按格式选工具（zip→tar.exe，rar→UnRAR，7z→7-Zip）
const archive = require('./archive');

// ─────────────────────────────────────────────────────────────
// 导入
// ─────────────────────────────────────────────────────────────

/**
 * 从任意来源导入 mod。
 *
 * @param {string}   src       文件 / 文件夹 / zip
 * @param {object}   opts
 *   - repoDir   仓库目录（默认 <项目>\mods）
 *   - log(msg)  进度回调
 * @returns {Promise<{imported:Array, skipped:Array, errors:Array}>}
 */
async function withSource(src, callback) {
  const real = fs.realpathSync(src);
  if (!samePath(path.resolve(src), real)) throw new Error(t('不支持链接路径'));
  const stat = await fsp.lstat(real);
  if (stat.isDirectory()) return callback(real);
  if (!stat.isFile() || !archive.isArchive(real)) throw new Error(t('请选择 Mod 文件夹或 ZIP 压缩包'));
  const staging = await fsp.mkdtemp(path.join(os.tmpdir(), 'amm-import-'));
  try {
    // Use the archive name for mods whose files are directly at the root of the ZIP.
    const extracted = path.join(staging, modName(path.basename(real, path.extname(real))));
    await fsp.mkdir(extracted);
    await archive.extractArchive(real, extracted);
    return await callback(extracted);
  } finally {
    await fsp.rm(staging, { recursive: true, force: true });
  }
}

async function importFromPath(src, opts = {}) {
  const log = opts.log || (() => {});
  const repoDir = opts.repoDir || defaultRepoDir();
  const result = { imported: [], skipped: [], errors: [] };
  try {
    await withSource(src, async root => {
      const roots = findModRoots(root);
      if (!roots.length) throw new Error(t('没找到 Mod 描述或资源文件'));
      await fsp.mkdir(repoDir, { recursive: true });

      for (const item of roots) {
        const name = modName(path.basename(item));
        try {
          const kind = detectKind(item);
          const id = readModId(item);
          if (kind === 'azlua' && !isValidModId(id)) throw new Error(t('AzurLua Mod 的 ID 不安全'));
          const mode = opts.onDup || 'rename';
          const candidates = () => fsp.readdir(repoDir, { withFileTypes: true });
          const existing = await candidates();
          const matches = existing.filter(e => e.isDirectory() &&
            (e.name.toLowerCase() === name.toLowerCase() ||
             e.name.toLowerCase() === (DISABLED_PREFIX + name).toLowerCase()));
          if (matches.length > 1) throw new Error(t('同时存在启用与停用目录，请先整理仓库'));
          if (matches.length && mode === 'skip') {
            result.skipped.push({ name, reason: t('同名 Mod 已存在') });
            continue;
          }

          let finalName = name;
          if (matches.length && mode !== 'replace') {
            const used = new Set(existing.map(e => e.name.replace(/^DISABLED_/i, '').toLowerCase()));
            for (let n = 2; used.has(finalName.toLowerCase()); n++) finalName = name + ' (' + n + ')';
          }
          const dest = resolveInside(repoDir, [DISABLED_PREFIX + finalName], { missing: true });
          const stage = await fsp.mkdtemp(path.join(repoDir, '.import-'));
          try {
            const payload = path.join(stage, 'payload');
            await copyModTree(item, payload);
            const previous = matches.length && mode === 'replace' ? resolveInside(repoDir, [matches[0].name]) : null;
            const backup = path.join(stage, 'previous');
            if (previous) await fsp.rename(previous, backup);
            try {
              await fsp.rename(payload, dest);
            } catch (error) {
              if (previous) await fsp.rename(backup, previous);
              throw error;
            }
            if (previous) {
              // Preserve the replaced source tree locally for recovery.
              const backups = resolveInside(repoDir, ['.backups'], { missing: true });
              await fsp.mkdir(backups, { recursive: true });
              await fsp.rename(backup, path.join(backups, randomUUID()));
            }
          } finally {
            // If recovery failed, preserve any remaining backup in the staging directory.
            if (!fs.existsSync(path.join(stage, 'previous'))) {
              await fsp.rm(stage, { recursive: true, force: true });
            }
          }
          result.imported.push({ name: finalName, kind, path: dest, replaced: matches.length > 0 && mode === 'replace' });
          log(t('✓ 已导入并停用 {0}', finalName));
        } catch (error) {
          result.errors.push({ src: name, error: error.message });
        }
      }
    });
  } catch (error) {
    result.errors.push({ src: path.basename(src), error: error.message });
  }
  return result;
}

async function visitFiles(root, visitor) {
  let n = 0;
  let bytes = 0;
  async function walk(parts) {
    if (parts.length > 24) throw new Error(t('Mod 目录太深'));
    const dir = parts.length ? resolveInside(root, parts) : root;
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      if (++n > MAX_FILES) throw new Error(t('Mod 文件数量超过限制'));
      const relative = [...parts, entry.name];
      const file = resolveInside(root, relative);
      if (entry.isDirectory()) {
        await visitor(file, relative, true);
        await walk(relative);
        continue;
      }
      const stat = await fsp.lstat(file);
      if (!entry.isFile() || !stat.isFile() || stat.nlink !== 1 || EXECUTABLE_EXT.test(entry.name)) {
        throw new Error(t('Mod 包含链接或可执行文件：{0}', entry.name));
      }
      bytes += stat.size;
      if (bytes > MAX_BYTES) throw new Error(t('Mod 大小超过限制'));
      const review = await inspectFile(file, relative, stat.size);
      await visitor(file, relative, false, review);
    }
  }
  await walk([]);
}

async function reviewMod(dir) {
  const result = { files: 0, ini: 0, lua: 0, luaAccess: 0, problem: null };
  try {
    await visitFiles(dir, async (_file, _parts, isDir, review) => {
      if (isDir) return;
      result.files++;
      if (review.type === 'ini') result.ini++;
      if (review.type === 'lua') {
        result.lua++;
        if (review.access) result.luaAccess++;
      }
    });
  } catch (error) {
    result.problem = error.message;
  }
  return result;
}

async function verifyRuntimeMods(engine, useLua) {
  const targets = [['Mods']];
  if (useLua) targets.push(['AzurLua', 'mods']);
  for (const parts of targets) {
    const dir = resolveInside(engine, parts, { missing: true });
    if (!(await fsp.stat(dir).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    }))?.isDirectory()) continue;
    const result = await reviewMod(dir);
    if (result.problem) throw new Error(result.problem);
  }
}

async function copyModTree(src, dst) {
  await fsp.mkdir(dst);
  await visitFiles(src, async (file, relative, isDir) => {
    const target = path.join(dst, ...relative);
    if (isDir) await fsp.mkdir(target);
    else await fsp.copyFile(file, target, fs.constants.COPYFILE_EXCL);
  });
}

async function fingerprint(dir) {
  const hash = createHash('sha256');
  await visitFiles(dir, async (file, parts, isDir) => {
    hash.update(JSON.stringify([parts, isDir ? null : await sha256(file)]) + '\n');
  });
  return hash.digest('hex');
}

/** 读描述文件里的 id（没有就用目录名） */
function readModId(dir) {
  const ini = require('./metafiles').findModIni(dir);
  if (ini && fs.existsSync(ini)) {
    const meta = readIniSection(ini);
    if (meta.id) return meta.id.trim();
  }
  const name = path.basename(dir);
  return name.startsWith(DISABLED_PREFIX) ? name.slice(DISABLED_PREFIX.length) : name;
}

/**
 * 拿一个新 mod 和仓库里现有的做对比。
 *
 * @param {string} newDir    待导入的 mod 根目录
 * @param {string} repoDir   仓库目录
 * @returns {{sameName:object|null, sameId:object|null, sameContent:object|null}}
 *   sameName   目录名一样
 *   sameId     mod.ini 里的 id 一样（功能重复）
 *   sameContent 文件内容完全一致（完全重复）
 */
async function detectDuplicate(newDir, repoDir) {
  const out = { sameName: null, sameId: null, sameContent: null };
  if (!fs.existsSync(repoDir)) return out;

  const newName = path.basename(newDir);
  const newId = readModId(newDir);
  let newFp = null;

  for (const e of fs.readdirSync(repoDir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    let dir;
    try { dir = resolveInside(repoDir, [e.name]); } catch { continue; }
    const info = {
      name: e.name,
      path: dir,
      id: readModId(dir),
    };

    if (!out.sameName && e.name.replace(/^DISABLED_/i, '').toLowerCase() === newName.toLowerCase()) out.sameName = info;
    if (!out.sameId && info.id === newId) out.sameId = { ...info, id: newId };

    // 内容比对只在还没判定「完全重复」时做（开销大）
    if (!out.sameContent) {
      if (newFp === null) newFp = await fingerprint(newDir);
      try {
        const fp = await fingerprint(dir);
        if (fp === newFp) out.sameContent = { ...info, fp };
      } catch { /* Ignore legacy entries that cannot be safely read. */ }
    }
  }

  return out;
}

/**
 * 扫描待导入的路径，只做检查不落盘。
 * 供 UI 在导入前弹确认框用。
 *
 * @returns {Promise<Array<{src, name, kind, dup}>>}
 *   dup 为 null 表示不重复
 */
async function checkImport(src, opts = {}) {
  const repoDir = opts.repoDir || defaultRepoDir();
  try {
    return await withSource(src, async workRoot => {
      const results = [];
      for (const root of findModRoots(workRoot)) {
        const dup = await detectDuplicate(root, repoDir);
        results.push({
          src,
          name: path.basename(root),
          kind: detectKind(root),
          id: readModId(root),
          dup: dup.sameContent || dup.sameId || dup.sameName ? dup : null,
        });
      }
      if (!results.length) throw new Error(t('没找到 Mod 描述或资源文件'));
      return results;
    });
  } catch (error) {
    return [{ src, name: path.basename(src), error: error.message }];
  }
}

// ─────────────────────────────────────────────────────────────
// 部署：仓库 → 运行时目录
// ─────────────────────────────────────────────────────────────

/**
 * 把仓库里的所有 mod 部署到运行时目录。
 *   azlua    → bundle\engine\AzurLua\mods\<name>\
 *   3dmigoto → bundle\engine\Mods\<name>\
 *
 * @param {object} opts
 *   - repoDir     仓库目录
 *   - engineDir   引擎目录
 *   - log
 * @returns {Promise<{deployed:Array, errors:Array}>}
 */
function readLuaEnabled(engine) {
  const file = resolveInside(engine, ['AzurLua', 'enabled.ini'], { missing: true });
  return readIniSection(file, 'mods');
}

async function setLuaEnabled(engine, id, enabled) {
  if (!isValidModId(id)) throw new Error(t('AzurLua Mod 的 ID 不安全'));
  const file = resolveInside(engine, ['AzurLua', 'enabled.ini'], { missing: true });
  const states = readLuaEnabled(engine);
  states[id.toLowerCase()] = enabled ? '1' : '0';
  const entries = Object.entries(states).filter(([key, value]) => isValidModId(key) && /^[01]$/.test(value));
  const tmp = path.join(path.dirname(file), randomUUID() + '.tmp');
  try {
    await fsp.writeFile(tmp, ['[mods]', ...entries.map(([key, value]) => key + '=' + value), ''].join('\r\n'), { flag: 'wx' });
    await fsp.rename(tmp, file);
  } finally {
    await fsp.rm(tmp, { force: true });
  }
}

async function deployRepo(opts = {}) {
  const log = opts.log || (() => {});
  const repo = opts.repoDir || defaultRepoDir();
  const engine = opts.engineDir || require('./core').engineDir();
  const out = { deployed: [], errors: [] };
  if (!fs.existsSync(repo)) return out;

  const targets = {
    azlua: ['AzurLua', 'mods'],
    '3dmigoto': ['Mods'],
  };
  const entries = await fsp.readdir(repo, { withFileTypes: true });
  const luaEnabled = readLuaEnabled(engine);
  const active = new Set(entries.filter(e => e.isDirectory() && !e.name.startsWith('.') &&
      !e.name.startsWith(DISABLED_PREFIX)).map(e => e.name.toLowerCase()));
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    try {
      const name = modName(entry.name);
      const src = resolveInside(repo, [entry.name]);
      if (entry.name.startsWith(DISABLED_PREFIX)) {
        if (active.has(name.toLowerCase())) continue;
        for (const root of Object.values(targets)) {
          const dest = resolveInside(engine, [...root, name], { missing: true });
          if (fs.existsSync(dest) && fs.lstatSync(dest).isDirectory()) {
            await fsp.rm(dest, { force: true, recursive: true });
          }
        }
        continue;
      }
      if (!isModRoot(src)) continue;
      const kind = detectKind(src);
      if (kind === 'azlua') {
        const id = readModId(src);
        if (!isValidModId(id)) throw new Error(t('AzurLua Mod 的 ID 不安全'));
        if (luaEnabled[id.toLowerCase()] !== '1') continue;
      }
      const dest = resolveInside(engine, [...targets[kind], name], { missing: true });
      await syncDir(src, dest);
      out.deployed.push({ name, kind, path: dest });
      out.onCount = (out.onCount || 0) + 1;
      log(t('✓ 已同步 {0}', name));
    } catch (error) {
      out.errors.push({ name: entry.name, error: error.message });
      log('✗ ' + entry.name + '：' + error.message);
    }
  }
  return out;
}

const SYNC_KEEP_RE = /\.(?:bin|log|tmp)$/i;

async function syncDir(src, dst) {
  const entries = [];
  await visitFiles(src, (file, parts, isDir) => { entries.push({ file, parts, isDir }); });
  const sourcePaths = new Set(entries.map(entry => entry.parts.join('/')));
  await fsp.mkdir(dst, { recursive: true });
  for (const { file, parts: relative, isDir } of entries) {
    let target = resolveInside(dst, relative, { missing: true });
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (isDir) {
      if (stat && !stat.isDirectory()) await fsp.rm(target);
      await fsp.mkdir(target, { recursive: true });
      continue;
    }
    if (stat?.isDirectory()) await fsp.rm(target, { recursive: true });
    else if (stat?.isFile() && await sha256(target) === await sha256(file)) continue;

    const staging = path.join(path.dirname(target), randomUUID() + '.tmp');
    try {
      await fsp.copyFile(file, staging, fs.constants.COPYFILE_EXCL);
      target = resolveInside(dst, relative, { missing: true });
      await fsp.rename(staging, target);
    } finally {
      await fsp.rm(staging, { force: true });
    }
  }

  async function removeStale(parts) {
    const dir = parts.length ? resolveInside(dst, parts) : dst;
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const relative = [...parts, entry.name];
      const target = resolveInside(dst, relative);
      if (sourcePaths.has(relative.join('/'))) {
        if (entry.isDirectory()) await removeStale(relative);
      } else if (!entry.isFile() || !SYNC_KEEP_RE.test(entry.name)) {
        await fsp.rm(target, { recursive: true, force: true });
      }
    }
  }
  await removeStale([]);
}

// ─────────────────────────────────────────────────────────────
// 路径
// ─────────────────────────────────────────────────────────────

/** 用户 Mod 仓库：项目根目录\mods */
function defaultRepoDir() {
  // 打包后 __dirname 是 resources/app.asar/lib，
  // 往上一级是 asar 内部，不可写也打不开。
  // 打包版把仓库放在 exe 同级的 mods/，用户能直接看到和拖拽。
  try {
    const { app } = require('electron');
    if (app && app.isPackaged) {
      return path.join(path.dirname(app.getPath('exe')), 'mods');
    }
  } catch { /* 非 Electron 环境（selftest 等）走下面的分支 */ }
  // 开发时：项目根/mods
  return path.join(__dirname, '..', 'mods');
}

module.exports = {
  importFromPath,
  checkImport,
  detectDuplicate,
  fingerprint,
  deployRepo,
  reviewMod,
  verifyRuntimeMods,
  defaultRepoDir,
  detectKind,
  isModRoot,
  findModRoots,
  readIniSection,
  readLuaEnabled,
  setLuaEnabled,
  isValidModId,
  readModId,
};
