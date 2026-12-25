'use strict';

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
const { t } = require('./i18n');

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
  const out = {};
  try {
    const txt = fs.readFileSync(file, 'utf8');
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
    try { iniText = fs.readFileSync(ini, 'utf8'); } catch { /* ignore */ }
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
async function importFromPath(src, opts = {}) {
  const log = opts.log || (() => {});
  const repoDir = opts.repoDir || defaultRepoDir();
  const result = { imported: [], skipped: [], errors: [] };

  const stat = await fsp.stat(src);
  const baseName = path.basename(src);

  // 1) 压缩包 → 解到临时目录
  let workRoot = src;
  let tmpDir = null;

  if (stat.isFile()) {
    if (archive.isArchive(src)) {
      tmpDir = path.join(os.tmpdir(), `amm-unzip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
      log(t('解压 {0}…', baseName));
      try {
        const tool = await archive.extractArchive(src, tmpDir);
        log(t('  用 {0} 解压完成', tool));
      } catch (e) {
        result.errors.push({ src: baseName, error: e.message });
        cleanup(tmpDir);
        return result;
      }
      workRoot = tmpDir;
    } else {
      const ext = path.extname(src).toLowerCase() || t('（无扩展名）');
      result.errors.push({
        src: baseName,
        error: t('不支持 {0}。能直接拖：{1} 或文件夹', ext, archive.supportedExts().join(' / ')),
      });
      return result;
    }
  }

  // 2) 在层级里找 mod 根
  log(t('识别 {0}…', baseName));
  const roots = findModRoots(workRoot);

  if (!roots.length) {
    result.errors.push({ src: baseName, error: t('没找到 mod（需要一个含 mod.ini 的文件夹）') });
    cleanup(tmpDir);
    return result;
  }

  // 3) 逐个导入
  for (const root of roots) {
    const name = path.basename(root);
    try {
      const kind = detectKind(root);

      // 用户对重名的选择：rename（改名放进去）/ skip（跳过）/ replace（覆盖）
      const onDup = opts.onDup || 'rename';
      const dup = detectDuplicate(root, repoDir);

      // 精确同名才算「同一个位置」
      let finalName = name;
      let dest = path.join(repoDir, finalName);

      if (fs.existsSync(dest)) {
        if (onDup === 'skip') {
          result.skipped.push({
            name,
            reason: dup.sameContent ? t('内容完全相同，已跳过') : t('同名 Mod 已存在，已跳过'),
          });
          log(t('- 跳过 {0}（已存在）', name));
          continue;
        }

        if (onDup === 'replace') {
          try { await fsp.rm(dest, { recursive: true, force: true }); } catch { /* ignore */ }
          log(t('替换已存在的 {0}', name));
        } else {
          // rename：加 (2) (3) …
          let n = 2;
          while (fs.existsSync(dest)) {
            finalName = `${name} (${n++})`;
            dest = path.join(repoDir, finalName);
          }
        }
      }

      await fsp.mkdir(repoDir, { recursive: true });
      await copyDir(root, dest);

      result.imported.push({ name: finalName, kind, path: dest, replaced: onDup === 'replace' });
      log(t('✓ 导入 {0}（{1}）', finalName, kind === 'azlua' ? 'AzurLua' : '3DMigoto'));
    } catch (e) {
      result.errors.push({ src: name, error: e.message });
      log(t('✗ {0}：{1}', name, e.message));
    }
  }

  cleanup(tmpDir);
  return result;
}

function cleanup(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

async function copyDir(src, dst) {
  await fsp.mkdir(dst, { recursive: true });
  const entries = await fsp.readdir(src, { withFileTypes: true });
  for (const e of entries) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) await copyDir(s, d);
    else if (e.isFile()) {
      try { await fsp.copyFile(s, d); } catch { /* 跳过读不了的文件 */ }
    }
  }
}

// ─────────────────────────────────────────────────────────────
// 查重
// ─────────────────────────────────────────────────────────────

/**
 * 算一个 mod 目录的指纹：目录内所有文件的相对路径 + 大小。
 * 不看修改时间，避免解压后时间戳变化导致误判。
 */
function fingerprint(dir, maxFiles = 5000) {
  const parts = [];
  let count = 0;

  function walk(d, prefix) {
    if (count >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (count >= maxFiles) return;
      if (e.name === '.git' || e.name === 'desktop.ini') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        walk(p, prefix + e.name + '/');
      } else if (e.isFile()) {
        let size = 0;
        try { size = fs.statSync(p).size; } catch { /* ignore */ }
        parts.push(prefix + e.name + ':' + size);
        count++;
      }
    }
  }

  walk(dir, '');
  const crypto = require('crypto');
  return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
}

/** 读描述文件里的 id（没有就用目录名） */
function readModId(dir) {
  const ini = require('./metafiles').findModIni(dir);
  if (ini && fs.existsSync(ini)) {
    const meta = readIniSection(ini);
    if (meta.id) return meta.id.trim();
  }
  return path.basename(dir);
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
function detectDuplicate(newDir, repoDir) {
  const out = { sameName: null, sameId: null, sameContent: null };
  if (!fs.existsSync(repoDir)) return out;

  const newName = path.basename(newDir);
  const newId = readModId(newDir);
  let newFp = null;

  for (const e of fs.readdirSync(repoDir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const dir = path.join(repoDir, e.name);
    const info = {
      name: e.name,
      path: dir,
      id: readModId(dir),
    };

    if (!out.sameName && e.name === newName) out.sameName = info;
    if (!out.sameId && info.id === newId) out.sameId = { ...info, id: newId };

    // 内容比对只在还没判定「完全重复」时做（开销大）
    if (!out.sameContent) {
      if (newFp === null) newFp = fingerprint(newDir);
      const fp = fingerprint(dir);
      if (fp === newFp) out.sameContent = { ...info, fp };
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
  const stat = await fsp.stat(src);
  const baseName = path.basename(src);

  let workRoot = src;
  let tmpDir = null;

  if (stat.isFile()) {
    if (!archive.isArchive(src)) {
      const ext = path.extname(src).toLowerCase() || t('（无扩展名）');
      return [{
        src, name: baseName, kind: null, dup: null,
        error: t('不支持 {0}。能直接拖：{1} 或文件夹', ext, archive.supportedExts().join(' / ')),
      }];
    }
    tmpDir = path.join(os.tmpdir(), `amm-chk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    try {
      await archive.extractArchive(src, tmpDir);
    } catch (e) {
      cleanup(tmpDir);
      return [{ src, name: baseName, kind: null, dup: null, error: e.message }];
    }
    workRoot = tmpDir;
  }

  const roots = findModRoots(workRoot);
  const out = [];

  if (!roots.length) {
    cleanup(tmpDir);
    return [{ src, name: baseName, kind: null, dup: null, error: t('没找到 mod（需要含 mod.ini 的文件夹）') }];
  }

  for (const root of roots) {
    const dup = detectDuplicate(root, repoDir);
    const hasDup = !!(dup.sameContent || dup.sameId || dup.sameName);
    out.push({
      src: root,
      name: path.basename(root),
      kind: detectKind(root),
      id: readModId(root),
      dup: hasDup ? dup : null,
      tmpDir,
    });
  }

  // tmpDir 挂到每一项上，导入完再清
  return out;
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
async function deployRepo(opts = {}) {
  const log = opts.log || (() => {});
  const repoDir = opts.repoDir || defaultRepoDir();
  const engineDir = opts.engineDir || require('./core').engineDir();

  const out = { deployed: [], errors: [] };
  if (!fs.existsSync(repoDir)) return out;

  const luaDst = path.join(engineDir, 'AzurLua', 'mods');
  const tgDst = path.join(engineDir, 'Mods');
  const enabledIni = path.join(engineDir, 'AzurLua', 'enabled.ini');
  const enabled = new Set();

  // 读现有启用状态
  // known 记录所有出现过的 id（不管开关），enabled 只记值为 1 的
  const known = new Set();
  if (fs.existsSync(enabledIni)) {
    const sec = readIniSection(enabledIni, 'mods');
    for (const [k, v] of Object.entries(sec)) {
      known.add(k);
      if (v === '1') enabled.add(k);
    }
  }

  for (const e of await fsp.readdir(repoDir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    // DISABLED_ 前缀表示停用的版本，不部署
    if (e.name.startsWith('DISABLED')) continue;
    const src = path.join(repoDir, e.name);
    if (!isModRoot(src)) continue;

    try {
      const kind = detectKind(src);
      const dst = kind === 'azlua'
        ? path.join(luaDst, e.name)
        : path.join(tgDst, e.name);

      await syncDir(src, dst);
      out.deployed.push({ name: e.name, kind, path: dst });

      // AzurLua 的 mod 要写进 enabled.ini 才会被加载
      // 只在「第一次见到」时默认启用，已有记录保持原状态，
      // 否则每次部署都会把用户手动关掉的 mod 重新打开
      let isOn = true;
      if (kind === 'azlua') {
        const id = readModId(src);
        if (!known.has(id)) {
          enabled.add(id);
          known.add(id);
        }
        isOn = enabled.has(id);
      } else {
        // 3DMigoto 看自己 mod.ini 的 enabled（顶格或 [mod] 段都认）
        const mi = path.join(src, 'mod.ini');
        if (fs.existsSync(mi)) {
          try {
            const t = fs.readFileSync(mi, 'utf8');
            const m = /^enabled\s*=\s*(.+)$/im.exec(t);
            if (m) isOn = !['false', '0', 'no', 'off'].includes(m[1].trim().toLowerCase());
          } catch { /* ignore */ }
        }
      }
      if (isOn) out.onCount = (out.onCount || 0) + 1;
      const tag = isOn ? t('启用') : t('未启用');
      log(t('✓ 同步 {0} → {1}（{2}）', e.name, kind === 'azlua' ? 'AzurLua' : '3DMigoto', tag));
    } catch (err) {
      out.errors.push({ name: e.name, error: err.message });
      log(t('✗ {0}：{1}', e.name, err.message));
    }
  }

  // 清理引擎里的 DISABLED_ 残留
  //
  // 两个问题都要处理：
  //   1. DISABLED_xxx 目录本身不该出现在运行时目录（它的 mod.ini 里 id 没变，
  //      会和正常版本撞 ID，导致 AzurLua 整个注册表加载失败）
  //   2. 仓库里是 DISABLED_xxx 时，引擎里对应的正常目录 xxx 也要删
  try {
    const repoDirs = await fsp.readdir(repoDir, { withFileTypes: true });

    for (const targetDir of [luaDst, tgDst]) {
      if (!fs.existsSync(targetDir)) continue;

      // 1) 删掉运行时目录里所有 DISABLED_ 开头的副本
      for (const name of await fsp.readdir(targetDir)) {
        if (!name.startsWith('DISABLED')) continue;
        await fsp.rm(path.join(targetDir, name), { recursive: true, force: true });
        log(t('  清理引擎残留：{0}', name));
      }

      // 2) 仓库里被禁用的版本，引擎里的正常目录也要删
      for (const d of repoDirs) {
        if (!d.isDirectory() || !d.name.startsWith('DISABLED')) continue;
        const realName = d.name.replace(/^DISABLED_?/, '');
        if (!realName) continue;
        const p = path.join(targetDir, realName);
        if (fs.existsSync(p)) {
          await fsp.rm(p, { recursive: true, force: true });
          log(t('  清理引擎副本：{0}（源已被禁用）', realName));
        }
      }
    }
  } catch { /* ignore */ }

  // 写 enabled.ini：把 known 里所有 id 都写出来，1/0 严格按现有记录
  // 不做任何自动关闭：用户开什么就是什么
  if (known.size) {
    const lines = ['[mods]'];
    for (const id of known) lines.push(`${id}=${enabled.has(id) ? '1' : '0'}`);
    await fsp.mkdir(path.dirname(enabledIni), { recursive: true });
    await fsp.writeFile(enabledIni, lines.join('\r\n') + '\r\n', 'utf8');
  }

  return out;
}

/**
 * 单向同步：把 src 的内容覆盖到 dst，删除 dst 里 src 没有的（保留运行产物）。
 */
async function syncDir(src, dst) {
  await fsp.mkdir(dst, { recursive: true });
  const keep = new Set(['.git']);

  for (const e of await fsp.readdir(src, { withFileTypes: true })) {
    if (keep.has(e.name)) continue;
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) await syncDir(s, d);
    else if (e.isFile()) {
      const need = !fs.existsSync(d) || fs.statSync(d).size !== fs.statSync(s).size ||
                   fs.statSync(d).mtimeMs < fs.statSync(s).mtimeMs;
      if (need) await fsp.copyFile(s, d);
    }
  }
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
  defaultRepoDir,
  detectKind,
  isModRoot,
  findModRoots,
  readIniSection,
};
