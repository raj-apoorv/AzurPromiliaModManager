'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const i18n = require('./i18n');
const { t } = i18n;

// ─────────────────────────────────────────────────────────────
// 常量：加载器运行时目录
// ─────────────────────────────────────────────────────────────

/**
 * 加载器文件全部放在应用自己的 engine 目录里，不放进游戏目录。
 *
 * 注入后 3DMigoto 以自身所在目录为根去找 d3dx.ini / Mods\ / APMI\，
 * 所以这些必须留在 engine 目录里。
 */
const RUNTIME_FILES = ['d3d11.dll', 'd3dx.ini'];
const RUNTIME_DIRS = ['APMI', 'Mods', 'AzurLua', 'ShaderCache', 'ShaderFixes'];

/** 3DMigoto 运行时会生成、退出时保留的文件名 */
const RUNTIME_ARTIFACTS = ['d3d11_log.txt', 'd3dx_user.ini'];

/** 游戏目录里不该出现的代理 DLL（可能是别的工具留下的） */
const GAME_DIR_FORBIDDEN = [
  'd3d11.dll', 'd3dx.ini', 'd3dx_user.ini', 'd3d11_log.txt',
  'azur-xxmi.dll', '3dmloader.dll',
];

/** 游戏 exe 目录下的加载器子目录 */
const GAME_DIR_FORBIDDEN_DIRS = ['APMI', 'Mods'];

const MOD_INI = 'mod.ini';

/**
 * 游戏启动参数（兜底值）。
 *
 * 来自实测与工具箱源码（mod-launch.ps1 的 fl 常量）：
 *   -dx11                                强制 D3D11（3DMigoto 只支持 D3D11）
 *   -start=azurpromilia_launcher          告诉游戏「本次由启动器流程启动」
 *
 * 注意：这两个参数本身就能通过 SDK 的启动器校验（实测 init code: 0），
 *       不需要真的开 launcher.exe，也不需要改注册表或环境变量。
 *
 * 三个区服的参数目前一致，但各区服自带的 game-launcher-config.json 才是权威，
 * 所以真正取值走 regions.launchArgsFor(gameDir)，这里只当认不出区服时的兜底。
 */
const GAME_LAUNCH_ARGS = require('./regions').DEFAULT_LAUNCH_ARGS;

/**
 * 官方启动器的启动参数。
 * source=2 是启动器创建快捷方式时用的标记。
 */
const LAUNCHER_ARGS = 'source=2';

// ─────────────────────────────────────────────────────────────
// 路径发现
// ─────────────────────────────────────────────────────────────

function appDataDir() {
  const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(base, 'AzurModManager');
}

/**
 * 应用自带的资源目录，位于程序同级。
 * 打包成 exe 后是 <安装目录>\resources\bundle
 * 源码运行时是 <项目目录>\bundle
 */
function bundleDir() {
  const candidates = [
    path.join(__dirname, '..', 'bundle'),
    path.join(process.resourcesPath || '', 'bundle'),
    path.join(path.dirname(process.execPath || ''), 'bundle'),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return path.join(__dirname, '..', 'bundle');
}

function statePath() {
  return path.join(appDataDir(), 'state.json');
}

const { GAME_FOLDERS, GAME_EXE_NAMES, LAUNCHER_EXE_NAMES, LAUNCHER_PROCESS_NAMES, findGameExe } = require('./regions');

/**
 * 扫描磁盘上可能的游戏安装位置。
 * 命中条件：目录下存在任一候选主程序（AzurPromilia.exe 等）
 */
function discoverGameDirs() {
  const results = [];
  const roots = ['C:', 'D:', 'E:', 'F:'];

  for (const drive of roots) {
    if (!fs.existsSync(drive + '\\')) continue;

    // 常见安装位置优先：把每个区的目录名都试一遍
    const candidates = [];
    for (const f of GAME_FOLDERS) {
      candidates.push(
        path.join(drive + '\\', 'AzurPromilia', f.dir),
        path.join(drive + '\\', 'Games', 'AzurPromilia', f.dir),
        path.join(drive + '\\', 'Program Files', 'AzurPromilia', f.dir),
        path.join(drive + '\\', f.dir),
        path.join(drive + '\\', 'Games', f.dir),
      );
    }

    for (const c of candidates) {
      if (findGameExe(c)) {
        results.push(normalizeGameDir(c));
      }
    }

    // 深度 2 扫描（避免全盘遍历过慢）
    // 注意：sub.name 本身可能就是区服目录名（如 D:\Foo\AZUPRO_JP），
    // 也可能只是一层普通父目录（如 D:\Games\AzurPromilia\AZUPRO_JP），
    // 所以两种拼法都要试。
    try {
      for (const top of fs.readdirSync(drive + '\\', { withFileTypes: true })) {
        if (!top.isDirectory()) continue;
        if (['Windows', 'Program Files', 'Program Files (x86)', 'ProgramData', '$Recycle.Bin'].includes(top.name)) continue;
        const topPath = path.join(drive + '\\', top.name);
        let subs = [];
        try { subs = fs.readdirSync(topPath, { withFileTypes: true }); } catch { continue; }
        for (const sub of subs) {
          if (!sub.isDirectory()) continue;
          const subPath = path.join(topPath, sub.name);

          // 拼法 A：sub 本身就是区服目录（D:\Foo\AZUPRO_JP）
          if (findGameExe(subPath)) {
            results.push(normalizeGameDir(subPath));
          }

          // 拼法 B：sub 是父目录，区服目录在下一层（D:\Foo\Bar\AZUPRO_JP）
          for (const f of GAME_FOLDERS) {
            const gameSub = path.join(subPath, f.dir);
            if (findGameExe(gameSub)) {
              results.push(normalizeGameDir(gameSub));
            }
          }
        }
      }
    } catch { /* 无权限，跳过 */ }
  }

  return [...new Set(results)];
}

function normalizeGameDir(dir) {
  const p = path.resolve(dir);
  return p.startsWith('\\\\?\\') ? p : p;
}


// ─────────────────────────────────────────────────────────────
// 游戏目录检查
//
// 本管理器不往游戏目录写任何东西。
// 这里只检查游戏目录有没有别的工具留下的代理 DLL。
// ─────────────────────────────────────────────────────────────

const GAME_HEALTH = {
  CLEAN: 'clean',       // 正常
  MISSING: 'missing',   // 目录里根本没找到游戏主程序
  BLOCKED: 'blocked',   // 有外来代理 DLL
  FOREIGN: 'foreign',   // 有第三方注入器
};

/**
 * 检查游戏 exe 目录。
 *
 * @returns {Promise<{gameDir, state, found:[], foreign:[], details:string[]}>}
 */
async function inspectGameDir(gameDir) {
  const result = {
    gameDir,
    state: GAME_HEALTH.CLEAN,
    found: [],
    foreign: [],
    details: [],
  };

  const exe = findGameExe(gameDir);
  if (!exe || !fs.existsSync(exe)) {
    // 注意：这不是「目录脏」，是「根本不是游戏目录」。
    // 早先这里错用了 BLOCKED，结果界面上会显示「发现 」（空列表拼出来），
    // 用户完全不知道错在哪。单列一个 MISSING，让上层能给出准确的话。
    result.details.push(t('这个目录里没有游戏主程序（找过：{0}）', GAME_EXE_NAMES.join(' / ')));
    result.state = GAME_HEALTH.MISSING;
    return result;
  }

  // 会被 ACE 判定为「非法劫持模块」的文件
  for (const name of GAME_DIR_FORBIDDEN) {
    const p = path.join(gameDir, name);
    if (fs.existsSync(p)) {
      result.found.push({ type: 'file', name, path: p, size: fs.statSync(p).size });
    }
  }

  // 加载器目录
  for (const name of GAME_DIR_FORBIDDEN_DIRS) {
    const p = path.join(gameDir, name);
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
      const count = countFiles(p);
      result.found.push({ type: 'dir', name, path: p, count });
    }
  }

  // 第三方注入器
  const foreignCandidates = [
    { file: 'dxgi.dll', name: t('dxgi.dll（其他 D3D 代理）') },
    { file: 'WINMM.dll', name: t('WINMM.dll（OptiScaler / 其他代理）') },
    { file: 'ReShade64.dll', name: 'ReShade64.dll' },
    { file: 'dinput8.dll', name: t('dinput8.dll（其他注入器）') },
  ];
  for (const fc of foreignCandidates) {
    if (fs.existsSync(path.join(gameDir, fc.file))) result.foreign.push(fc.name);
  }

  if (result.found.length) {
    result.state = GAME_HEALTH.BLOCKED;
    for (const f of result.found) {
      result.details.push(
        f.type === 'file' ? t('{0}（{1} B）', f.name, f.size) : t('{0}\\（{1} 个文件）', f.name, f.count)
      );
    }
    result.details.push(t('这些外来模块需要移走后再启动。'));
  } else {
    result.details.push(t('游戏目录正常'));
  }

  if (result.foreign.length) {
    if (result.state === GAME_HEALTH.CLEAN) result.state = GAME_HEALTH.FOREIGN;
    result.details.push(t('检测到第三方代理：{0}', result.foreign.join(t('、'))));
  }

  return result;
}

function countFiles(dir) {
  let n = 0;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) n += countFiles(path.join(dir, e.name));
      else n++;
    }
  } catch { /* ignore */ }
  return n;
}

/**
 * 清理游戏目录里会被 ACE 拦的文件。
 * 只删 GAME_DIR_FORBIDDEN / GAME_DIR_FORBIDDEN_DIRS 里列的，不碰游戏本体。
 *
 * @param {object} opts
 *   - dryRun  只报告不删
 *   - log     进度回调
 */
async function cleanGameDir(gameDir, opts = {}) {
  const log = opts.log || (() => {});
  const removed = [];
  const failed = [];

  const targets = [];

  for (const name of GAME_DIR_FORBIDDEN) {
    const p = path.join(gameDir, name);
    if (fs.existsSync(p)) targets.push({ type: 'file', name, path: p });
  }
  for (const name of GAME_DIR_FORBIDDEN_DIRS) {
    const p = path.join(gameDir, name);
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
      targets.push({ type: 'dir', name, path: p });
    }
  }

  for (const t of targets) {
    if (opts.dryRun) {
      log(i18n.t('将移除 {0}', t.name + (t.type === 'dir' ? '\\' : '')));
      removed.push(t.name);
      continue;
    }
    try {
      await fsp.rm(t.path, { recursive: true, force: true });
      log(i18n.t('✓ 移除 {0}', t.name + (t.type === 'dir' ? '\\' : '')));
      removed.push(t.name);
    } catch (e) {
      log(i18n.t('✗ 移除 {0} 失败：{1}', t.name, e.message));
      failed.push({ name: t.name, error: e.message });
    }
  }

  return { removed, failed, state: await inspectGameDir(gameDir) };
}

// ─────────────────────────────────────────────────────────────
// engine 目录（加载器本体，永远不进游戏目录）
// ─────────────────────────────────────────────────────────────

/** 加载器运行目录：bundle/engine */
function engineDir() {
  return path.join(bundleDir(), 'engine');
}

/**
 * engine 目录健康检查：dll / ini / 各子目录是否齐备。
 */
async function inspectEngine() {
  const dir = engineDir();
  const out = { dir, ok: false, missing: [], present: [], details: [] };

  if (!fs.existsSync(dir)) {
    out.missing.push(t('engine 目录'));
    out.details.push(t('engine 目录不存在：{0}', dir));
    return out;
  }

  for (const f of RUNTIME_FILES) {
    const p = path.join(dir, f);
    if (fs.existsSync(p)) {
      out.present.push(f);
      out.details.push(t('{0}（{1} B）', f, fs.statSync(p).size));
    } else {
      out.missing.push(f);
    }
  }

  for (const d of RUNTIME_DIRS) {
    const p = path.join(dir, d);
    if (fs.existsSync(p)) out.present.push(d + '\\');
  }

  out.ok = RUNTIME_FILES.every(f => fs.existsSync(path.join(dir, f)));
  if (!out.ok) out.details.push(t('缺少：{0}', out.missing.join(t('、'))));
  return out;
}

/** engine 里的主加载器 DLL */
function engineLoaderDll() {
  return path.join(engineDir(), 'd3d11.dll');
}

/**
 * 实际要用的加载器 DLL：设置里指定了就优先用。
 */
async function resolveLoaderDll() {
  try {
    const st = await loadState();
    const custom = st.settings && st.settings.loaderDll;
    if (custom && fs.existsSync(custom)) return custom;
  } catch { /* ignore */ }
  return engineLoaderDll();
}

/**
 * 开关 3DMigoto 的调试日志（改 d3dx.ini 的 [Logging] 段）。
 * @param {boolean} on
 */
async function setDebugLog(on) {
  const ini = path.join(engineDir(), 'd3dx.ini');
  if (!fs.existsSync(ini)) throw new Error(t('找不到 d3dx.ini'));

  let text = await fsp.readFile(ini, 'utf8');
  const val = on ? '1' : '0';

  // 确保有 [Logging] 段
  if (!/^\[Logging\]/m.test(text)) {
    text += `\r\n[Logging]\r\ndebug = ${val}\r\nunbuffered = ${val}\r\n`;
    await fsp.writeFile(ini, text, 'utf8');
    return { changed: true };
  }

  // 在 [Logging] 段内替换 debug / unbuffered
  const lines = text.split(/\r?\n/);
  let inLogging = false;
  let sawDebug = false, sawUnbuf = false;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    const sec = /^\[(.+)\]$/.exec(t);
    if (sec) { inLogging = sec[1].trim().toLowerCase() === 'logging'; continue; }
    if (!inLogging) continue;
    if (/^debug\s*=/i.test(t)) { lines[i] = `debug = ${val}`; sawDebug = true; }
    else if (/^unbuffered\s*=/i.test(t)) { lines[i] = `unbuffered = ${val}`; sawUnbuf = true; }
  }
  // 段里没有这两项就补上
  const idx = lines.findIndex(l => /^\[Logging\]/i.test(l.trim()));
  if (idx >= 0) {
    if (!sawDebug) lines.splice(idx + 1, 0, `debug = ${val}`);
    if (!sawUnbuf) lines.splice(idx + 1, 0, `unbuffered = ${val}`);
  }

  await fsp.writeFile(ini, lines.join('\r\n'), 'utf8');
  return { changed: true };
}

/**
 * 清理 ShaderCache（3DMigoto 的着色器缓存，会越积越多）。
 * @returns {Promise<{removed:number, freedBytes:number}>}
 */
async function clearShaderCache() {
  const dir = path.join(engineDir(), 'ShaderCache');
  if (!fs.existsSync(dir)) return { removed: 0, freedBytes: 0 };

  let removed = 0, freed = 0;
  for (const name of await fsp.readdir(dir)) {
    const p = path.join(dir, name);
    try {
      const st = await fsp.stat(p);
      if (!st.isFile()) continue;
      await fsp.rm(p, { force: true });
      removed++; freed += st.size;
    } catch { /* ignore */ }
  }
  return { removed, freedBytes: freed };
}

/** ShaderCache 现状 */
async function shaderCacheInfo() {
  const dir = path.join(engineDir(), 'ShaderCache');
  if (!fs.existsSync(dir)) return { count: 0, bytes: 0 };
  let count = 0, bytes = 0;
  try {
    for (const name of await fsp.readdir(dir)) {
      const p = path.join(dir, name);
      try {
        const st = await fsp.stat(p);
        if (st.isFile()) { count++; bytes += st.size; }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return { count, bytes };
}

/** engine 里的 AzurLua 引导 DLL */
function engineAzurLuaBootstrap() {
  return path.join(engineDir(), 'AzurLua', 'AzurLuaBootstrap.dll');
}

/** engine 里的 Mods 目录（3DMigoto mod） */
function engineModsDir() {
  return path.join(engineDir(), 'Mods');
}

/** engine 里的 AzurLua mod 目录 */
function engineAzurLuaModsDir() {
  return path.join(engineDir(), 'AzurLua', 'mods');
}

// ─────────────────────────────────────────────────────────────
// Mod 管理
// ─────────────────────────────────────────────────────────────

/** 解析 mod.ini */
function parseIni(text) {
  const result = {};
  let section = 'default';
  result[section] = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const sm = line.match(/^\[(.+)\]$/);
    if (sm) {
      section = sm[1].trim();
      result[section] = result[section] || {};
      continue;
    }
    const kv = line.match(/^([^=]+)=(.*)$/);
    if (kv) {
      result[section][kv[1].trim()] = kv[2].trim();
    }
  }
  return result;
}

/**
 * 扫描所有 mod。
 *
 * 数据源是**用户仓库** <项目>\mods\，那才是唯一真源；
 * engine 下的目录只是部署产物，不参与列表（否则会重复）。
 *
 * 兼容旧调用：参数 gameDir 已不再使用。
 */
async function scanMods(gameDir) {
  const repo = (() => { try { return require('./mods').defaultRepoDir(); } catch { return null; } })();
  const mods = [];
  if (!repo || !fs.existsSync(repo)) return mods;

  let entries;
  try { entries = await fsp.readdir(repo, { withFileTypes: true }); } catch { return mods; }

  for (const e of entries) {
    if (!e.isDirectory()) continue;
    // DISABLED_ 前缀表示停用的版本，不参与扫描
    if (e.name.startsWith('DISABLED')) continue;
    const dir = path.join(repo, e.name);
    const info = await readModMeta(dir);
    if (!info) continue;

    const isLua = info.api === 'azlua1';
    mods.push({
      ...info,
      path: dir,
      type: isLua ? 'azurlua' : '3dmigoto',
      inRepo: true,
    });
  }

  // 读取 enabled.ini 覆盖启用状态（AzurLua 的开关写在那里）
  const enabledIni = path.join(engineDir(), 'AzurLua', 'enabled.ini');
  const enabledMap = {};
  if (fs.existsSync(enabledIni)) {
    const ini = parseIni(await fsp.readFile(enabledIni, 'utf8'));
    Object.assign(enabledMap, ini.mods || {});
  }

  const hasLuaRuntime = fs.existsSync(engineAzurLuaBootstrap());

  for (const m of mods) {
    if (m.api === 'azlua1') {
      if (m.id in enabledMap) m.enabled = enabledMap[m.id] === '1';
    }
    m.requiresLua = m.api === 'azlua1';
    m.compatible = m.requiresLua ? hasLuaRuntime : true;
    if (!m.compatible) {
      m.incompatibleReason = t('缺少 AzurLua 运行时。到「诊断」页看哪项标红');
    }
  }

  // 扫描 lua，记录每个 mod 碰了哪些游戏类（冲突检测用）
  const conflicts = require('./conflicts');
  for (const m of mods) {
    if (m.type === 'azurlua') {
      try {
        m.touches = conflicts.scanModLua(m.path);
      } catch {
        m.touches = {};
      }
    } else {
      m.touches = {};
    }
  }

  // 挂上冲突标记
  conflicts.attachConflictFlags(mods);

  return mods.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

/** 只取冲突列表（给「冲突」页用） */
async function getConflicts() {
  const mods = await scanMods();
  const { detectConflicts } = require('./conflicts');
  const r = detectConflicts(mods);
  return {
    items: r.items,
    total: mods.length,
    enabled: mods.filter(m => m.enabled !== false).length,
  };
}

/**
 * Mod 详情：原始 mod.ini / config.ui.json 内容 + 文件树 + 部署位置。
 */
async function getModDetail(mod) {
  if (!mod || !mod.path || !fs.existsSync(mod.path)) {
    throw new Error(t('Mod 目录不存在'));
  }
  const dir = mod.path;
  const metaFiles = require('./metafiles');

  // 可配置项（有配置表才有）
  let config = null;
  try {
    config = await require('./modconfig').getModConfig(mod, engineDir());
  } catch { /* ignore */ }

  // 原始文件：不锁文件名，用统一识别
  const rawFiles = {};
  const usedPaths = new Set();

  const addRaw = async (p) => {
    if (!p || !fs.existsSync(p)) return false;
    const key = path.resolve(p);
    if (usedPaths.has(key)) return false;
    usedPaths.add(key);
    try {
      const st = fs.statSync(p);
      rawFiles[path.basename(p)] = st.size > 262144
        ? t('（{0} 字节，过大未显示）', st.size)
        : await fsp.readFile(p, 'utf8');
      return true;
    } catch { return false; }
  };

  // mod 描述文件
  await addRaw(metaFiles.findModIni(dir));

  // 配置表
  const iniPath = metaFiles.findModIni(dir);
  const iniText = iniPath && fs.existsSync(iniPath)
    ? await fsp.readFile(iniPath, 'utf8').catch(() => '')
    : '';
  const cfgInfo = metaFiles.findConfigSchema(dir, iniText);
  await addRaw(cfgInfo.path);

  // 文档
  const docFiles = metaFiles.findDocs(dir);

  // 文件树（最多 400 项）
  const tree = [];
  async function walk(d, prefix, depth) {
    if (depth > 4 || tree.length > 400) return;
    let entries;
    try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.isDirectory() === b.isDirectory()
      ? a.name.localeCompare(b.name)
      : a.isDirectory() ? -1 : 1));
    for (const e of entries) {
      if (tree.length > 400) return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        tree.push({ name: e.name + '/', dir: true, depth });
        await walk(p, prefix + e.name + '/', depth + 1);
      } else {
        let size = 0;
        try { size = fs.statSync(p).size; } catch { /* ignore */ }
        tree.push({ name: e.name, dir: false, size, depth });
      }
    }
  }
  await walk(dir, '', 0);

  // 部署位置
  const deployedTo = mod.type === 'azurlua'
    ? path.join(engineDir(), 'AzurLua', 'mods', path.basename(dir))
    : path.join(engineDir(), 'Mods', path.basename(dir));

  return {
    mod,
    rawFiles,
    docFiles,
    config,
    tree,
    deployedTo,
    deployed: fs.existsSync(deployedTo),
    engineDir: engineDir(),
  };
}

async function walkModDirs(dir, out, type, depth = 0) {
  if (depth > 3) return;
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }

  // 当前目录是否是 mod 根（不锁文件名）
  const isRoot = require('./metafiles').findModIni(dir) !== null;
  if (isRoot && depth > 0) {
    const info = await readModMeta(dir);
    if (info) { out.push({ ...info, type, path: dir }); return; }
  }

  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name.startsWith('DISABLED')) continue;
    await walkModDirs(path.join(dir, e.name), out, type, depth + 1);
  }
}

async function readModMeta(dir) {
  const metaFiles = require('./metafiles');
  const dirName = path.basename(dir);

  // mod 描述文件：不锁死文件名，靠 metafiles 的多层策略找
  const iniPath = metaFiles.findModIni(dir);
  let meta = {};
  let rawIni = '';

  if (iniPath && fs.existsSync(iniPath)) {
    rawIni = await fsp.readFile(iniPath, 'utf8');
    const ini = parseIni(rawIni);
    meta = ini.mod || {};
    // 有些格式（APMI / Rocket）把 enabled 写在顶格，不在 [mod] 段里
    if (meta.enabled === undefined) {
      const top = /^enabled\s*=\s*(.+)$/im.exec(rawIni);
      if (top) meta.enabled = top[1].trim();
    }
  }

  // Rocket 格式没有 [mod] 段：namespace 只是内部标识，名用目录名更直观
  // （目录名通常就是 mod 的中文名，如「涂山小玉」）

  // 作者：先看描述文件，再在文档里找（不锁文件名）
  let author = meta.author || '';
  if (!author) {
    const docs = metaFiles.findDocs(dir);
    for (const doc of docs) {
      try {
        const txt = await fsp.readFile(doc.path, 'utf8');
        let name = '';

        // 形式一：本 Mod 由 XXX 制作
        // 形式二：Author: **XXX**  /  author: XXX
        // 形式三：首个加粗词（兜底）
        let m = /本?\s*Mod\s*由[:：]?\s*([^\s(（\n*_]{1,40})/i.exec(txt) ||
                /^\s*author\s*[:：]\s*\**([^*\n·|]{1,40})/im.exec(txt) ||
                /\*\*([^*\n]{2,40})\*\*/.exec(txt);
        if (m) name = m[1].trim();

        name = name
          .replace(/[`*_\[\]()（）<>]/g, '')
          .replace(/\s*[·|,，].*$/, '')
          .trim();

        if (name && name.length <= 40) { author = name; break; }
      } catch { /* ignore */ }
    }
  }

  // 热键：只记录「用了哪些键」，不描述功能
  //   3DMigoto : [Key...] 段里的 key = 行
  //   AzurLua  : config.ui.json 里 type=hotkey 的 default.key
  const keysLib = require('./keys');
  const hotkeys = keysLib.collectD3DKeys(rawIni);

  // 有多少个可切换项（[Key...] 段数，与按键数量可能不同）
  const keySectionCount = (rawIni.match(/^\[Key[^\]]+\]/gm) || []).length;

  // 描述 / 标题：先看 mod.ini，再看配置文件（不锁死文件名）
  let description = meta.description || '';
  let title = '';
  const cfgInfo = metaFiles.findConfigSchema(dir, rawIni);
  if (cfgInfo.schema) {
    const j = cfgInfo.schema;
    if (!description && j.description) description = j.description;
    if (j.title) title = j.title;
    for (const k of keysLib.collectUiHotkeys(j)) {
      if (!hotkeys.includes(k)) hotkeys.push(k);
    }
  }

  // 有些 AzurLua mod 不写 config.ui.json，直接把键码硬编码在 lua 里
  // （比如 ui.menu 的 F9）。扫一遍代码补上。
  if ((meta.api || '').toLowerCase() === 'azlua1') {
    try {
      for (const k of keysLib.readLuaKeys(dir)) {
        if (!hotkeys.includes(k)) hotkeys.push(k);
      }
    } catch { /* ignore */ }
  }

  // 版本：mod.ini → 预览图文件名里的日期 → 空
  let version = meta.version || '';
  if (!version) {
    const vm = /(\d+\.\d+\.\d+)/.exec(dirName);
    if (vm) version = vm[1];
  }

  // 仍然没有描述：用内容自动概括一句
  const stats = await countContent(dir);
  if (!description) {
    const bits = [];
    if (keySectionCount) bits.push(t('{0} 个部件可分别切换', keySectionCount));
    if (stats.textures) bits.push(t('{0} 张贴图', stats.textures));
    if (stats.buffers) bits.push(t('{0} 个模型缓冲', stats.buffers));
    if (bits.length) description = bits.join(t('，'));
  }

  // 预览图
  const preview = metaFiles.findPreview(dir);

  return {
    id: meta.id || dirName,
    name: meta.name || title || dirName,
    version,
    description,
    author,
    api: meta.api || '3dmigoto',
    entry: meta.entry || '',
    depends: (meta.depends || '').split(/[,\s]+/).filter(Boolean),
    // 3DMigoto 的 enabled 用 atoi 解析：非数字一律当 0。
    // 所以 false / 0 / no / off 都算禁用，其余（1 / true / 空）算启用。
    enabled: !['false', '0', 'no', 'off'].includes(String(meta.enabled || '').trim().toLowerCase()),
    hotkeys,
    keySectionCount,
    preview,
    metaFiles: {
      ini: iniPath ? path.basename(iniPath) : null,
      config: cfgInfo.path ? path.basename(cfgInfo.path) : null,
      configSource: cfgInfo.source,
    },
    ...stats,
  };
}

async function countContent(dir) {
  let textures = 0, buffers = 0, shaders = 0, bytes = 0;
  async function walk(d) {
    let entries;
    try { entries = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { await walk(p); continue; }
      if (!e.isFile()) continue;
      try { bytes += (await fsp.stat(p)).size; } catch { /* ignore */ }
      const ext = path.extname(e.name).toLowerCase();
      if (ext === '.dds' || ext === '.png') textures++;
      else if (ext === '.buf' || ext === '.ib') buffers++;
      else if (ext === '.hlsl' || ext === '.hlsli') shaders++;
    }
  }
  await walk(dir);
  return { textures, buffers, shaders, sizeBytes: bytes };
}

/**
 * 启用 / 禁用 mod。
 *
 * 两边都要改：
 *   - 仓库里 mod.ini 的 enabled（真源，重新部署不会丢）
 *   - 运行时目录（engine）同步一份，加载器才能立刻看到
 * AzurLua 类型额外写 engine\AzurLua\enabled.ini。
 */
async function setModEnabled(gameDir, mod, enabled) {
  if (mod.type === 'azurlua' || mod.api === 'azlua1') {
    const iniPath = path.join(engineDir(), 'AzurLua', 'enabled.ini');
    await fsp.mkdir(path.dirname(iniPath), { recursive: true });
    let ini = { mods: {} };
    if (fs.existsSync(iniPath)) ini = parseIni(await fsp.readFile(iniPath, 'utf8'));
    ini.mods = ini.mods || {};
    ini.mods[mod.id] = enabled ? '1' : '0';

    const lines = ['[mods]'];
    for (const [k, v] of Object.entries(ini.mods)) lines.push(`${k}=${v}`);
    await fsp.writeFile(iniPath, lines.join('\r\n') + '\r\n', 'utf8');
    return true;
  }

  // 3DMigoto：改 mod.ini 的 enabled
  // 有些 mod 包里没有 mod.ini（作者直接把 ini 丢进文件夹），
  // 这时候没有文件可改，开关点了也不生效——自动建一个。
  const iniPath = path.join(mod.path, MOD_INI);
  let text = fs.existsSync(iniPath) ? await fsp.readFile(iniPath, 'utf8') : '';
  if (/^enabled\s*=/m.test(text)) {
    text = text.replace(/^enabled\s*=.*$/m, `enabled=${enabled ? 1 : 0}`);
  } else if (/^\[mod\]\s*$/im.test(text)) {
    text = text.replace(/^\[mod\]\s*$/im, `[mod]\r\nenabled=${enabled ? 1 : 0}`);
  } else if (text.trim() === '') {
    text = `[mod]\r\nenabled=${enabled ? 1 : 0}\r\n`;
  } else {
    text = `[mod]\r\nenabled=${enabled ? 1 : 0}\r\n\r\n` + text;
  }
  await fsp.writeFile(iniPath, text, 'utf8');

  // 同步到已部署的那一份
  const dst = path.join(engineDir(), 'Mods', path.basename(mod.path), MOD_INI);
  if (fs.existsSync(dst) || fs.existsSync(path.dirname(dst))) {
    try { await fsp.writeFile(dst, text, 'utf8'); } catch { /* ignore */ }
  }
  return true;
}



/** 删除 mod：仓库 + 引擎副本一起删 */
async function removeMod(gameDir, mod) {
  if (!mod || !mod.path) throw new Error(t('缺少 mod 路径'));
  if (!fs.existsSync(mod.path)) throw new Error(t('路径不存在'));

  const repo = path.resolve((() => { try { return require('./mods').defaultRepoDir(); } catch { return ''; } })());
  const eng = path.resolve(engineDir());
  const target = path.resolve(mod.path);

  const inRepo = repo && target.toLowerCase().startsWith(repo.toLowerCase());
  const inEng = target.toLowerCase().startsWith(eng.toLowerCase());
  if (!inRepo && !inEng) {
    throw new Error(t('拒绝删除仓库 / 引擎目录外的路径'));
  }

  // 先删引擎副本
  const base = path.basename(target);
  const engCopies = [
    path.join(eng, 'Mods', base),
    path.join(eng, 'AzurLua', 'mods', base),
  ];
  for (const p of engCopies) {
    if (fs.existsSync(p) && path.resolve(p) !== target) {
      try { await fsp.rm(p, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  await fsp.rm(target, { recursive: true, force: true });
}

// ─────────────────────────────────────────────────────────────
// 启动
// ─────────────────────────────────────────────────────────────

const { spawn } = require('child_process');

/** 这个路径的文件名是不是官方启动器（各区服名字不同，统一走 regions） */
function isLauncherPath(p) {
  const base = String(p || '').split(/[\\/]/).pop().toLowerCase();
  return !!base && LAUNCHER_EXE_NAMES.some(n => n.toLowerCase() === base);
}

/**
 * 解析 .lnk 的目标路径（纯 JS，读 ShellLinkHeader + LinkInfo）。
 * 只做最小实现：优先 LocalBasePath（ANSI），退到 CommonPathSuffix。
 */
function readLnkTarget(lnkPath) {
  let buf;
  try { buf = fs.readFileSync(lnkPath); } catch { return null; }
  if (buf.length < 0x4C) return null;
  // HeaderSize 必须是 0x4C，CLSID 00021401-0000-0000-C000-000000000046
  if (buf.readUInt32LE(0) !== 0x4C) return null;
  if (buf.readUInt32LE(4) !== 0x00021401) return null;

  const flags = buf.readUInt32LE(0x14);
  const hasLinkInfo = (flags & 0x02) !== 0;   // HasLinkInfo
  const hasNameUnicode = (flags & 0x04) !== 0; // HasName (unicode when IsUnicode)
  if (!hasLinkInfo) return null;

  // IDList 与 LinkInfo 的偏移：头 0x4C + [IDList] + [LinkInfo]
  let off = 0x4C;
  const hasIdList = (flags & 0x01) !== 0;
  if (hasIdList) {
    if (off + 2 > buf.length) return null;
    const idListSize = buf.readUInt16LE(off);
    off += 2 + idListSize;
  }
  if (off + 0x1C > buf.length) return null;

  const liHeaderSize = buf.readUInt32LE(off);
  if (liHeaderSize < 0x1C) return null;
  const liFlags = buf.readUInt32LE(off + 0x08);
  const liVolOff = buf.readUInt32LE(off + 0x0C);
  const liBaseOff = buf.readUInt32LE(off + 0x10);

  const volIdFlag = (liFlags & 0x01) !== 0; // VolumeIDAndLocalBasePath

  if (volIdFlag && liVolOff > 0) {
    // VolumeID: size(4) driveType(4) serial(4) labelOffset(4) + label
    const vidStart = off + liVolOff;
    if (vidStart + 16 <= buf.length) {
      const labelOffset = buf.readUInt32LE(vidStart + 12);
      const base = vidStart + labelOffset;           // 指向 LocalBasePath
      if (base > off + liBaseOff) return null;
      const end = buf.indexOf(0, base);
      if (end > base) {
        const p = buf.toString('latin1', base, end);
        if (isLauncherPath(p)) return p;
      }
    }
  }

  // 退路：扫全文件找形如 X:\...\xxx.exe 的字符串，再按启动器名过滤
  const ascii = buf.toString('latin1');
  const all = ascii.match(/[A-Za-z]:\\[^\x00"<>|]{2,240}?\.exe/gi) || [];
  const hits = all.filter(isLauncherPath);
  if (hits.length) return hits[hits.length - 1];
  return null;
}

/**
 * 定位官方启动器。
 * 游戏目录的上一级有个形如 1.0.1.1\launcher.exe 的版本目录。
 */
function findOfficialLauncher(gameDir) {
  const candidates = [];
  const isLauncherName = (n) => LAUNCHER_EXE_NAMES.some(x => x.toLowerCase() === String(n).toLowerCase());

  // 1) 游戏目录的上一级下的版本目录
  const gameRoot = path.dirname(gameDir);       // D:\AzurPromilia
  try {
    for (const d of fs.readdirSync(gameRoot, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      for (const lname of LAUNCHER_EXE_NAMES) {
        const p = path.join(gameRoot, d.name, lname);
        if (fs.existsSync(p)) candidates.push(p);
      }
    }
  } catch { /* ignore */ }

  // 2) 上一级直接放启动器
  for (const lname of LAUNCHER_EXE_NAMES) {
    const direct = path.join(gameRoot, lname);
    if (fs.existsSync(direct)) candidates.push(direct);
  }

  // 2b) 日服：YostarGames\<tag>_Gamelauncher\<name>.exe
  //     结构：AZUPRO_JP\YostarGames\AZUPRO_JP_Gamelauncher\AZUPRO_JP_Gamelauncher.exe
  for (const base of [gameDir, gameRoot]) {
    const yg = path.join(base, 'YostarGames');
    if (!fs.existsSync(yg)) continue;
    try {
      for (const d of fs.readdirSync(yg, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        try {
          for (const f of fs.readdirSync(path.join(yg, d.name))) {
            if (isLauncherName(f)) candidates.push(path.join(yg, d.name, f));
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  // 3) 快捷方式指向的（直接读 .lnk 二进制，不依赖 COM）
  for (const name of fs.existsSync(gameRoot) ? fs.readdirSync(gameRoot) : []) {
    if (!name.toLowerCase().endsWith('.lnk')) continue;
    try {
      const target = readLnkTarget(path.join(gameRoot, name));
      if (target && LAUNCHER_EXE_NAMES.some(x => target.toLowerCase().endsWith(x.toLowerCase())) && fs.existsSync(target)) candidates.push(target);
    } catch { /* ignore */ }
  }

  // 版本号最高的优先
  candidates.sort((a, b) => {
    const va = path.basename(path.dirname(a));
    const vb = path.basename(path.dirname(b));
    return vb.localeCompare(va, undefined, { numeric: true });
  });

  return candidates[0] || null;
}

/**
 * 通过官方启动器启动游戏（launcher 模式）。
 *
 * 这是工具箱实测可用的路径：
 *   1. 只打开 launcher.exe，不注入
 *   2. 用户在启动器里点「开始游戏」
 *   3. 游戏进程出现后（可选）再注入
 *
 * 为什么这条路径更可靠：
 *   - 官方启动器负责设置 channel / 账号环境变量，游戏不会弹「请使用官方启动器」
 *   - 启动器会做前置校验（更新检查、ACE 初始化），绕过它反而容易出问题
 *   - 游戏由启动器拉起时，ACE 的初始化状态更正常
 *
 * @param {object} opts
 *   - waitForGame   是否等游戏进程出现，默认 true
 *   - timeoutSec    等待超时，默认 180 秒
 *   - onProgress    进度回调 (msg) => void
 */
async function launchViaOfficialLauncher(gameDir, opts = {}) {
  const launcher = findOfficialLauncher(gameDir);
  if (!launcher) throw new Error(t('找不到官方启动器 launcher.exe'));

  const onProgress = opts.onProgress || (() => {});
  const waitForGame = opts.waitForGame !== false;
  const timeoutSec = opts.timeoutSec || 180;

  onProgress(t('启动官方启动器: {0}', launcher));

  // 用 detached 打开，让启动器独立运行
  const child = spawn(launcher, [], {
    cwd: path.dirname(launcher),
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();

  if (!waitForGame) {
    return { launcher, pid: null, gamePid: null, waited: false };
  }

  // 等游戏进程出现
  onProgress(t('等待游戏进程出现（请在启动器里点「开始游戏」）…'));
  const w32 = require('./win32');
  const deadline = Date.now() + timeoutSec * 1000;
  let gamePid = null;

  while (Date.now() < deadline) {
    const hit = await w32.waitForProcess(require('./regions').GAME_PROCESS_NAMES, {
      timeoutMs: Math.min(1000, Math.max(200, deadline - Date.now())),
      pollMs: 100,
    });
    if (hit) { gamePid = hit.pid; break; }

    // 启动器是否还活着
    const remaining = Math.round((deadline - Date.now()) / 1000);
    if (remaining % 30 === 0) onProgress(t('仍在等待… 剩余 {0} 秒', remaining));
  }

  if (!gamePid) {
    throw new Error(t('等待 {0} 秒后游戏进程仍未出现', timeoutSec));
  }

  onProgress(t('✓ 游戏已启动 PID={0}', gamePid));
  return { launcher, pid: null, gamePid, waited: true };
}

function launchGame(gameDir, opts = {}) {
  const exe = findGameExe(gameDir);
  if (!exe || !fs.existsSync(exe)) throw new Error(t('找不到游戏可执行文件（这个目录里没有认识的主程序）'));

  const channelInfo = buildChannelInfo(gameDir);
  const env = { ...process.env };
  env.manjuu_channel_info = JSON.stringify(channelInfo);
  if (opts.userInfo) {
    env.manjuu_user_info = JSON.stringify(opts.userInfo);
  }

  // 启动参数按区服取。
  // 少了 -start=azurpromilia_launcher，游戏会弹「请使用启动器启动」并退回登录页 ——
  // 以前这里传的是空数组，表现为「只启动」时游戏不进去。
  const argStr = opts.args || require('./regions').launchArgsFor(gameDir);
  const args = argStr ? argStr.split(/\s+/).filter(Boolean) : [];

  const child = spawn(exe, args, {
    cwd: gameDir,
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
    env,
  });
  child.unref();
  return child.pid;
}

/**
 * 启动游戏并注入 Mod 加载器。
 *
 * 用于需要 AzurLua 之类必须进进程的功能 Mod 的场景。
 * 时序（CREATE_SUSPENDED → 注入 → Resume）由 lib/inject.js 实现。
 *
 * @param {object} opts
 *   - mainDll    主 DLL 路径，默认 <bundle>/engine/d3d11.dll
 *   - extraDlls  附加 DLL，如 AzurLuaBootstrap.dll
 *   - useAzurLua 是否自动带上 AzurLua 引导
 */
/**
 * 启动游戏并注入 Mod 加载器（直接启动 + 挂起注入）。
 *
 * 与工具箱 mod-launch.ps1 的 inject 分支一致：
 *   CreateProcessW(CREATE_SUSPENDED) → 注入 → ResumeThread
 *
 * 注意：不做「请使用启动器启动游戏」的校验绕过——工具箱也不做。
 *       靠的是「官方启动器已完全退出 + 带 -dx11 -start=azurpromilia_launcher」。
 *
 * @param {object} opts
 *   - mainDll    主 DLL 路径，默认 <gameDir>/d3d11.dll 或 <bundle>/engine/d3d11.dll
 *   - extraDlls  附加 DLL，如 AzurLuaBootstrap.dll
 *   - useAzurLua 是否自动带上 AzurLua 引导
 *   - onProgress 进度回调
 *   - verifyMs   启动后观察存活时长，默认 5000
 */
/**
 * 把 d3dx.ini 的 [Loader] target 改成当前区服的主程序名。
 *
 * 为什么必须改：3DMigoto 在 DllMain 里拿 target 和宿主的 exe 名逐字比对，
 * 不一致就直接返回 FALSE —— 注入「看起来成功」，Mod 一个都不生效，还不报错。
 * 国服叫 AzurPromilia.exe，日服叫 AzurPromiliaJP.exe，台服又有几种写法，
 * 一份 ini 不可能全都对上，所以每次启动前同步一次。
 *
 * 只动 [Loader] 段内的 target，别段的 target 一律不碰（d3dx.ini 别的段落里
 * 理论上也可能出现 target 字样，全局 replace 会误伤）。
 *
 * @returns {Promise<string|null>} 同步后的目标名；没 ini / 没 exe 时返回 null
 */
async function syncLoaderTarget(gameDir) {
  const iniPath = path.join(engineDir(), 'd3dx.ini');
  if (!fs.existsSync(iniPath)) return null;

  const exe = findGameExe(gameDir);
  if (!exe) return null;
  const exeName = path.basename(exe);

  let text;
  try { text = await fsp.readFile(iniPath, 'utf8'); } catch { return null; }
  // 有 BOM 的话第一行会带 \uFEFF，[Loader] 检测会失手；这文件不需要 BOM，直接剥掉
  text = text.replace(/^\uFEFF/, '');

  // 统一换行，免得 CRLF/LF 混着导致后面的正则和行拆分出岔子
  const eol = /\r\n/.test(text) ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);

  // 找 [Loader] 段的起止
  const start = lines.findIndex(l => /^[ \t]*\[Loader\][ \t]*$/i.test(l));

  if (start === -1) {
    // 没有 [Loader] 段：整个补在最前面
    const head = ['[Loader]', `target = ${exeName}`, ''];
    await fsp.writeFile(iniPath, head.join(eol) + eol + text, 'utf8');
    return exeName;
  }

  // 段尾 = 下一个 [xxx] 行之前
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^[ \t]*\[[^\]]+\][ \t]*$/.test(lines[i])) { end = i; break; }
  }

  // 段内找 target
  let targetIdx = -1;
  for (let i = start + 1; i < end; i++) {
    if (/^[ \t]*target[ \t]*=/i.test(lines[i])) { targetIdx = i; break; }
  }

  if (targetIdx !== -1) {
    const cur = lines[targetIdx].split('=').slice(1).join('=').trim();
    if (cur === exeName) return exeName;                 // 已经对上了，不写盘
    lines[targetIdx] = `target = ${exeName}`;
  } else {
    lines.splice(start + 1, 0, `target = ${exeName}`);   // 段内没有就插一行
  }

  await fsp.writeFile(iniPath, lines.join(eol), 'utf8');
  return exeName;
}

async function launchGameInjected(gameDir, opts = {}) {
  const onProgress = opts.onProgress || (() => {});

  const exe = findGameExe(gameDir);
  if (!exe || !fs.existsSync(exe)) throw new Error('找不到游戏可执行文件（这个目录里没有认识的主程序）');

  // 让 d3dx.ini 的 target 匹配当前区服的主程序名，否则 3DMigoto 拒绝加载
  const targetName = await syncLoaderTarget(gameDir);
  if (targetName) onProgress(`加载器目标：${targetName}`);

  // 读用户设置，允许 opts 覆盖
  const st = await loadState();
  const S = { ...(DEFAULT_STATE.settings || {}), ...(st.settings || {}) };

  // 主 DLL：只用内置引擎里的那份（游戏目录不能有加载器文件）
  // 主 DLL：设置里指定优先，否则用 engine 里那份
  const mainDll = opts.mainDll || await resolveLoaderDll();
  if (!fs.existsSync(mainDll)) {
    throw new Error('找不到加载器：' + mainDll + '（engine 目录不完整）');
  }

  // 附加 DLL：AzurLua 引导
  const extraDlls = [...(opts.extraDlls || [])];
  const useLua = opts.useAzurLua !== undefined ? opts.useAzurLua : S.defaultUseAzurLua;
  if (useLua) {
    const custom = S.azurLuaDll;
    const boot = (custom && fs.existsSync(custom)) ? custom : findAzurLuaBootstrap(gameDir);
    if (boot) extraDlls.push(boot);
    else throw new Error('找不到 AzurLuaBootstrap.dll（engine\\AzurLua\\ 里没有）');
  }

  // 调试日志开关
  if (S.debugLog) {
    try { await setDebugLog(true); } catch { /* ignore */ }
  }

  // 启动前自动部署仓库
  if (S.deployBeforeLaunch !== false) {
    try {
      const modsMod = require('./mods');
      const d = await modsMod.deployRepo({ log: onProgress });
      if (d.deployed.length) {
        const on = d.onCount || 0;
        const off = d.deployed.length - on;
        onProgress(`已同步 ${d.deployed.length} 个 Mod 文件到引擎：启用 ${on} 个，未启用 ${off} 个`);
      }
    } catch (e) {
      onProgress('! 部署仓库失败：' + e.message);
    }
  }

  const w32 = require('./win32');

  // 体检在父进程做：UI 能立刻看到具体是哪一条不满足
  if (!opts.skipPreflight) {
    const { preflight } = require('./inject');

    // 设置里开了自动清理，就先把游戏目录里的外来 DLL 移走
    if (S.autoCleanGameDir) {
      const h = await inspectGameDir(gameDir);
      if (h.found.length) {
        onProgress('自动清理游戏目录…');
        await cleanGameDir(gameDir, { log: onProgress });
      }
    }

    const pf = await preflight(gameDir, { dll: mainDll, unityLogDir: opts.unityLogDir });

    // 权限不算阻断——下面会自动提权
    const hard = pf.blockers.filter(b => b.title !== '需要管理员权限');
    if (hard.length) {
      const err = new Error(hard.map(b => `· ${b.title}：${b.detail}`).join('\n'));
      err.code = 'preflight';
      err.blockers = pf.blockers;
      throw err;
    }
    for (const w of pf.warnings) onProgress(`! ${w.title}：${w.detail}`);
  }

  const payload = {
    gameDir,
    dll: mainDll,
    extraDlls,
    // 按区服取启动参数（国服 / 台服 / 日服各自的 game-launcher-config.json 里定义）
    args: opts.args || S.launchArgs || require('./regions').launchArgsFor(gameDir),
    verifyMs: opts.verifyMs == null ? (S.verifyMs || 8000) : opts.verifyMs,
    mode: opts.mode || S.launchMode || 'direct',
  };

  // 官方启动器模式：交给启动器起游戏，我们只负责注入
  if (payload.mode === 'launcher') {
    const launcher = findOfficialLauncher(gameDir);
    if (!launcher) throw new Error('找不到官方启动器（' + LAUNCHER_EXE_NAMES.join(' / ') + '）');
    const { launchViaLauncherAndInject } = require('./launcher-mode');
    onProgress('经由官方启动器启动…');
    const r = await launchViaLauncherAndInject({
      launcher, gameDir, dll: mainDll, extraDlls,
      onProgress,
      waitSec: 300,
      handOverMs: 30000,
    });
    return { ...r, mainDll, extraDlls, elevated: w32.isElevated(), mode: 'launcher' };
  }

  // 已提权：当前进程直接干
  if (w32.isElevated()) {
    const { launchWithInject } = require('./inject');
    const r = await launchWithInject(gameDir, {
      ...payload,
      onProgress,
      skipPreflight: true,
    });
    return { ...r, mainDll, extraDlls, elevated: false };
  }

  // 未提权：交给提权子进程
  onProgress('需要管理员权限，正在请求提权…');
  const { runElevated } = require('./elevate');
  const worker = resolveLaunchWorker();

  // 超时预算：注入本身约 8 秒 + worker 启动开销，给 45 秒足够。
  // 之前给 120 秒，出问题时用户要干等两分钟，体验很差。
  const r = await runElevated(worker, payload, {
    timeoutMs: (payload.verifyMs || 8000) + 45000,
    onProgress,
  });

  if (!r.ok) {
    const err = new Error(r.detail || '注入失败');
    err.code = r.code;
    throw err;
  }

  return {
    ok: true,
    pid: r.pid,
    alive: r.alive,
    injection: r.injection,
    logFile: r.logFile,
    steps: r.steps || [],
    detail: r.detail,
    mainDll,
    extraDlls,
    elevated: true,
  };
}

/**
 * 定位 launch-worker.js 的**真实磁盘路径**。
 *
 * 打包后 `__dirname` 会变成 `…\resources\app.asar\lib`，
 * 拼出来的路径在 asar 归档内部。用它去跑
 * `electron.exe <path>`（ELECTRON_RUN_AS_NODE=1）会直接 ENOENT ——
 * 子进程瞬间退出、结果文件不生成，父进程只能干等到超时。
 *
 * 所以配置里把 lib 放进了 asarUnpack，它在磁盘上的真实位置是：
 *   …\resources\app.asar.unpacked\lib\launch-worker.js
 *
 * 依次尝试这几个位置，取第一个真实存在的。
 */
function resolveLaunchWorker() {
  const raw = path.join(__dirname, 'launch-worker.js');
  const candidates = [
    // 1) 打包后：asar 解包目录里的真实文件
    path.join(process.resourcesPath || '', 'app.asar.unpacked', 'lib', 'launch-worker.js'),
    // 2) 路径里带 asar 时换成 asar.unpacked
    raw.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`),
    // 3) 源码运行：__dirname 就是真实的 lib 目录
    raw,
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return candidates[0] || raw;
}


/**
 * 找 AzurLua 引导 DLL。
 *
 * 只认 engine 里的那份——游戏目录下不能有加载器文件（ACE 会抓）。
 * gameDir 参数保留是为了兼容旧调用，不参与查找。
 */
function findAzurLuaBootstrap(gameDir) {
  const p = engineAzurLuaBootstrap();
  return fs.existsSync(p) ? p : null;
}

/**
 * 构造与官方启动器一致的 channel info。
 * 数据源：游戏目录外的 AppData\delyinfo.json
 */
function buildChannelInfo(gameDir) {
  const defaults = {
    channelCode: 'C000',
    subChannelCode: 'SC000',
    tapLoginSwitch: true,
    initTraceId: '',
    currentTraceId: '',
    previousTraceId: '',
  };

  // 找 delyinfo.json：游戏根目录的上一级 / AppData
  const candidates = [];
  const gameRoot = path.dirname(gameDir);          // D:\AzurPromilia
  candidates.push(path.join(gameRoot, 'AppData', 'delyinfo.json'));
  candidates.push(path.join(gameRoot, 'delyinfo.json'));

  let dely = null;
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      try { dely = JSON.parse(fs.readFileSync(c, 'utf8')); break; } catch { /* ignore */ }
    }
  }

  if (dely) {
    return {
      channelCode: defaults.channelCode,
      subChannelCode: dely.sub_channel_code || defaults.subChannelCode,
      tapLoginSwitch: dely.tap_login_switch !== undefined ? dely.tap_login_switch : defaults.tapLoginSwitch,
      initTraceId: dely.init_trace_id || '',
      currentTraceId: dely.current_trace_id || '',
      previousTraceId: dely.previous_trace_id || '',
    };
  }

  return defaults;
}

// ─────────────────────────────────────────────────────────────
// 状态持久化
// ─────────────────────────────────────────────────────────────

const DEFAULT_STATE = {
  schemaVersion: 1,
  gameDir: null,
  sourceDir: null,
  lastLaunch: null,

  // 用户可调设置
  settings: {
    // 启动参数（高级）
    launchArgs: '-dx11 -start=azurpromilia_launcher',
    // 注入后观察存活时长（毫秒），太短会误判退出
    verifyMs: 8000,
    // 是否用 AzurLua 启动为默认选项
    defaultUseAzurLua: true,
    // 启动前是否自动部署仓库
    deployBeforeLaunch: true,
    // 启动前自动清理游戏目录里的外来 DLL
    autoCleanGameDir: false,

    // 启动方式：'direct' 直接启动注入 | 'launcher' 经由官方启动器
    launchMode: 'direct',

    // 自定义加载器路径（留空用 engine 里的默认那份）
    loaderDll: '',
    azurLuaDll: '',

    // 调试
    debugLog: false,          // 打开 d3dx.ini 的 debug 日志

    // 外观
    language: 'en',           // 'auto' 跟随系统 | 'zh-CN' | 'en'
    theme: 'warm',            // warm | cool
    rememberWindow: true,
    windowBounds: null,

    // 快捷键（Electron Accelerator 格式，空字符串表示禁用）
    hotkeyShow: 'CommandOrControl+Shift+M',
    hotkeyLaunch: 'CommandOrControl+Shift+G',
  },
};

async function loadState() {
  const p = statePath();
  if (!fs.existsSync(p)) return { ...DEFAULT_STATE };
  try {
    return { ...DEFAULT_STATE, ...JSON.parse(await fsp.readFile(p, 'utf8')) };
  } catch {
    return { ...DEFAULT_STATE };
  }
}

async function saveState(state) {
  await fsp.mkdir(appDataDir(), { recursive: true });
  await fsp.writeFile(statePath(), JSON.stringify(state, null, 2), 'utf8');
}

// ─────────────────────────────────────────────────────────────
// 诊断
// ─────────────────────────────────────────────────────────────

/**
 * 部署后诊断：验证关键文件是否齐全。
 */
async function diagnose(gameDir) {
  const checks = [];

  // 1) 游戏本体
  const exe = findGameExe(gameDir);
  checks.push({
    name: t('游戏主程序'),
    ok: !!exe && fs.existsSync(exe),
    detail: (exe && fs.existsSync(exe)) ? exe : t('没找到主程序（找过：{0}）', GAME_EXE_NAMES.join(' / ')),
  });

  // 2) 游戏目录是否干净
  const health = await inspectGameDir(gameDir);
  let healthDetail;
  if (health.state === GAME_HEALTH.CLEAN) healthDetail = t('没有外来 DLL');
  else if (health.state === GAME_HEALTH.MISSING) healthDetail = health.details[0] || t('这个目录不是游戏目录');
  else if (health.state === GAME_HEALTH.FOREIGN) healthDetail = t('有第三方代理：{0}', health.foreign.join(t('、')));
  else healthDetail = t('发现 {0}，建议移走', health.found.map(f => f.name).join(t('、')) || t('未知文件'));
  checks.push({
    name: t('游戏目录'),
    ok: health.state === GAME_HEALTH.CLEAN,
    detail: healthDetail,
  });

  // 3) engine 目录
  const eng = await inspectEngine();
  checks.push({
    name: t('加载器引擎'),
    ok: eng.ok,
    detail: eng.ok ? eng.dir : eng.details.join(t('；')),
  });

  // 4) d3dx.ini target
  //    必须和当前区服的主程序名逐字相同，否则 DllMain 直接返回 FALSE，注入看起来成功但 Mod 不生效。
  //    所以这里不认死名字，只认「有没有 target」——不一致会自动同步，不算故障。
  const ini = path.join(engineDir(), 'd3dx.ini');
  if (fs.existsSync(ini)) {
    const text = await fsp.readFile(ini, 'utf8');
    const m = text.match(/^[ \t]*target[ \t]*=[ \t]*(.+?)[ \t]*$/im);
    const iniTarget = m ? m[1].trim() : '';
    const wantTarget = (exe && fs.existsSync(exe)) ? path.basename(exe) : '';
    const matches = !!wantTarget && iniTarget.toLowerCase() === wantTarget.toLowerCase();
    checks.push({
      name: 'd3dx.ini target',
      ok: !!iniTarget,
      detail: !iniTarget
        ? t('没写 target，启动时会自动补上')
        : (matches
            ? iniTarget
            : t('现在是 {0}，应该是 {1}，启动时会自动改过来', iniTarget, wantTarget || t('（还没选游戏）'))),
    });
  }

  // 5) Mods / AzurLua / APMI
  for (const d of RUNTIME_DIRS) {
    const p = path.join(engineDir(), d);
    const exists = fs.existsSync(p);
    const count = exists ? (await fsp.readdir(p, { withFileTypes: true })).length : 0;
    checks.push({
      name: `${d}\\`,
      ok: true,
      detail: exists ? t('{0} 项', count) : t('不存在（可选）'),
    });
  }

  // 6) AzurLua 运行时
  const luaBoot = engineAzurLuaBootstrap();
  const luaHost = path.join(engineDir(), 'AzurLua', 'AzurLuaHost.dll');
  checks.push({
    name: t('AzurLua 运行时'),
    ok: fs.existsSync(luaBoot) && fs.existsSync(luaHost),
    detail: fs.existsSync(luaBoot)
      ? (fs.existsSync(luaHost) ? t('引导 + 宿主齐备') : t('缺 AzurLuaHost.dll'))
      : t('未内置，功能 Mod 无法使用'),
  });

  // 7) 管理员权限
  const w32 = require('./win32');
  checks.push({
    name: t('管理员权限'),
    ok: w32.isElevated(),
    detail: w32.isElevated() ? t('已提权') : t('未提权，无法注入游戏进程'),
  });

  // 8) 官方启动器是否开着（各区服启动器名字不同，走派生列表）
  const launchers = LAUNCHER_PROCESS_NAMES.flatMap(n => w32.findProcesses(n));
  checks.push({
    name: t('官方启动器已退出'),
    ok: launchers.length === 0,
    detail: launchers.length === 0
      ? t('未运行')
      : t('还在运行（PID {0}），会导致启动失败', launchers.map(l => l.pid).join(', ')),
  });

  // 9) 游戏是否已在运行
  const running = require('./regions').GAME_PROCESS_NAMES.flatMap(n => w32.findProcesses(n));
  checks.push({
    name: t('游戏未在运行'),
    ok: running.length === 0,
    detail: running.length === 0 ? t('未运行') : t('正在运行（PID {0}）', running.map(r => r.pid).join(', ')),
  });

  // 10) ACE 驱动状态
  checks.push(await checkAceDriver());

  // 11) 运行日志
  const logFile = path.join(engineDir(), 'd3d11_log.txt');
  if (fs.existsSync(logFile)) {
    const st = fs.statSync(logFile);
    checks.push({
      name: 'd3d11_log.txt',
      ok: true,
      detail: `${st.size} B, ${st.mtime.toLocaleString('zh-CN')}`,
    });
  }

  return checks;
}

/** ACE 内核驱动状态：Stopped 时注入成功率最高 */
async function checkAceDriver() {
  // 用异步 execFile，别用 execFileSync——后者会冻住 Electron 主进程
  const { execFile } = require('child_process');
  return new Promise((resolve) => {
    const done = (v) => resolve(v);

    let child;
    try {
      child = execFile('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        "Get-Service -Name 'ACE-CORE*','ACE-ADVT' -ErrorAction SilentlyContinue | ForEach-Object { $_.Name + ':' + $_.Status }",
      ], { encoding: 'utf8', windowsHide: true, timeout: 8000 }, (err, stdout) => {
        if (err && !stdout) {
          done({ name: t('ACE 反作弊驱动'), ok: true, detail: t('无法查询') });
          return;
        }
        const out = (stdout || '').trim();
        if (!out) {
          done({ name: t('ACE 反作弊驱动'), ok: true, detail: t('未加载（正常）') });
          return;
        }
        const running = out.split(/\r?\n/).filter(l => /Running/i.test(l));
        done({
          name: t('ACE 反作弊驱动'),
          ok: running.length === 0,
          detail: running.length === 0 ? t('全部 Stopped（可注入）') : t('运行中：{0}', running.join(t('、'))),
        });
      });
    } catch {
      done({ name: t('ACE 反作弊驱动'), ok: true, detail: t('无法查询') });
    }
  });
}

module.exports = {
  // 常量
  RUNTIME_FILES, RUNTIME_DIRS, GAME_DIR_FORBIDDEN, GAME_DIR_FORBIDDEN_DIRS,
  GAME_HEALTH, GAME_LAUNCH_ARGS, MOD_INI,

  // 路径
  appDataDir, statePath, bundleDir,
  engineDir, engineLoaderDll, engineAzurLuaBootstrap,
  resolveLoaderDll, setDebugLog, clearShaderCache, shaderCacheInfo,
  engineModsDir, engineAzurLuaModsDir,
  findAzurLuaBootstrap,
  discoverGameDirs, findOfficialLauncher,

  // 游戏目录
  inspectGameDir, cleanGameDir,

  // engine
  inspectEngine,

  // mod
  scanMods, getModDetail, setModEnabled, removeMod, getConflicts,
  readModMeta, parseIni,

  // 启动
  launchGame, launchGameInjected, launchViaOfficialLauncher, syncLoaderTarget,
  resolveLaunchWorker,

  // 其他
  buildChannelInfo, loadState, saveState, diagnose, readLnkTarget,
};
