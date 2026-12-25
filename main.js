'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { identifyGame, verifyGame } = require('./lib/launch-trust');
const { localFile, resolveInside, samePath, readSmallText } = require('./lib/safe-path');
const core = require('./lib/core');
const i18n = require('./lib/i18n');
const { t } = i18n;

let win = null;
let lastModLaunch = null;
let loaderNotice = null;
const uiFile = path.join(__dirname, 'ui', 'index.html');
const uiUrl = pathToFileURL(uiFile).href;

function stopLoaderNotice() {
  loaderNotice?.abort();
  loaderNotice = null;
}

function rememberModLaunch(exe, result) {
  lastModLaunch = { exe, pid: result.alive ? result.pid : result.otherGamePid };
  stopLoaderNotice();
  loaderNotice = new AbortController();
  const { signal } = loaderNotice;
  const { watchLoader } = require('./lib/loader-notice');
  watchLoader({
    exe,
    engineDir: core.engineDir(),
    lang: i18n.getLang(),
    signal,
    onLoaded: pid => win?.webContents.send('deploy:log', t('已在游戏进程 PID {0} 中确认 Mod 加载器。', pid)),
  }).catch(error => {
    if (!signal.aborted) console.warn('Loader notice failed:', error.message);
  });
}

function ownFrame(event) {
  const contents = win?.webContents;
  return !!contents && event.sender === contents && event.senderFrame?.parent === null &&
    event.senderFrame.url === uiUrl;
}

function handle(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!ownFrame(event)) throw new Error(t('请求来源无效'));
    return fn(event, ...args);
  });
}

function listen(channel, fn) {
  ipcMain.on(channel, (event, ...args) => {
    if (ownFrame(event)) fn(event, ...args);
  });
}

async function selectedGame() {
  const { game } = await core.loadState();
  if (!game) throw new Error(t('请先选择游戏主程序'));
  return game;
}

let mutations = Promise.resolve();
function mutate(callback) {
  const next = mutations.then(callback);
  mutations = next.catch(() => {});
  return next;
}


// ─────────────────────────────────────────────────────────────
// 窗口
// ─────────────────────────────────────────────────────────────

function createWindow() {
  const { screen } = require('electron');
  const disp = screen.getPrimaryDisplay();
  const sf = disp.scaleFactor || 1;

  // 关键：workAreaSize 是物理像素，BrowserWindow 的 width/height 是逻辑像素。
  // 必须除以 scaleFactor，否则 125% 缩放下窗口会超出屏幕。
  const maxLogicalW = Math.floor(disp.workAreaSize.width / sf);
  const maxLogicalH = Math.floor(disp.workAreaSize.height / sf);

  const width = Math.max(760, Math.min(1280, maxLogicalW - 24));
  const height = Math.max(520, Math.min(820, maxLogicalH - 24));

  win = new BrowserWindow({
    width,
    height,
    minWidth: Math.min(820, maxLogicalW - 24),
    minHeight: Math.min(560, maxLogicalH - 24),
    center: true,
    show: false,
    backgroundColor: '#fdfbf7',
    frame: false,
    titleBarStyle: 'hidden',
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'ui', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (url !== uiUrl) event.preventDefault();
  });
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  win.loadFile(uiFile);

  // 启动时若窗口仍超出工作区，自动适配
  win.once('ready-to-show', async () => {
    // 恢复上次窗口位置
    try {
      const st = await core.loadState();
      const S = st.settings || {};
      if (S.rememberWindow && st.windowBounds) {
        const b = st.windowBounds;
        const ok = b.width <= maxLogicalW && b.height <= maxLogicalH &&
                   b.x >= -50 && b.y >= -50;
        if (ok) {
          win.setBounds({ x: b.x, y: b.y, width: b.width, height: b.height });
          win.show();
          return;
        }
      }
    } catch { /* ignore */ }

    const [w, h] = win.getSize();
    if (w > maxLogicalW || h > maxLogicalH) {
      win.setSize(Math.min(w, maxLogicalW - 24), Math.min(h, maxLogicalH - 24));
    }
    win.center();
    win.show();
  });

  // 保存窗口位置
  let saveTimer = null;
  const persistBounds = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      if (!win || win.isDestroyed() || win.isMinimized()) return;
      try {
        const bounds = win.getBounds();
        await core.updateState(st => {
          if (st.settings.rememberWindow) st.windowBounds = bounds;
        });
      } catch { /* ignore */ }
    }, 600);
  };
  win.on('resize', persistBounds);
  win.on('move', persistBounds);

  win.on('closed', () => {
    win = null;
    stopLoaderNotice();
  });
}

// ─────────────────────────────────────────────────────────────
// 全局快捷键
// ─────────────────────────────────────────────────────────────

function registerHotkeys() {
  const { globalShortcut } = require('electron');

  core.loadState().then((st) => {
    const S = st.settings || {};
    const show = S.hotkeyShow || '';
    const launch = S.hotkeyLaunch || '';

    if (show) {
      try {
        globalShortcut.register(show, () => {
          if (!win) return createWindow();
          if (win.isVisible() && win.isFocused()) win.hide();
          else {
            win.show();
            win.focus();
            if (win.isMinimized()) win.restore();
          }
        });
      } catch { /* 快捷键无效时忽略 */ }
    }

    if (launch) {
      try {
        globalShortcut.register(launch, async () => {
          try {
            const s2 = await core.loadState();
            if (!s2.game) return;
            await mutate(async () => {
              const r = await core.launchGameInjected(s2.game);
              if (r.pid) rememberModLaunch(s2.game.exe, r);
            });
          } catch { /* ignore */ }
        });
      } catch { /* ignore */ }
    }
  }).catch(() => {});
}

const ownsInstance = app.requestSingleInstanceLock();
if (!ownsInstance) app.quit();

app.whenReady().then(async () => {
  if (!ownsInstance) return;
  const { settings } = await core.loadState();
  i18n.setLang(i18n.resolveLang(settings.language, app.getLocale()));
  try {
    if (process.platform === 'win32' && require('./lib/win32').isElevated()) {
      throw new Error(t('请以普通用户权限打开管理器。'));
    }
  } catch (error) {
    dialog.showErrorBox('Azur Mod Manager', error.message);
    app.quit();
    return;
  }
  nativeTheme.themeSource = 'light';
  Menu.setApplicationMenu(null);   // 移除原生菜单栏
  createWindow();
  registerHotkeys();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('will-quit', () => {
  stopLoaderNotice();
  const { globalShortcut } = require('electron');
  globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ─────────────────────────────────────────────────────────────
// IPC：状态与发现
// ─────────────────────────────────────────────────────────────

handle('language:load', async () => {
  const { settings } = await core.loadState();
  return { lang: i18n.getLang(), setting: settings.language, messages: i18n.messages() };
});

handle('language:set', async (_event, setting) => {
  if (!i18n.choices.includes(setting)) throw new Error(t('不支持此界面语言'));
  await core.updateState(state => { state.settings.language = setting; });
  i18n.setLang(i18n.resolveLang(setting, app.getLocale()));
});

handle('state:load', async () => {
  const { gameDir, lastLaunch, settings } = await core.loadState();
  return { gameDir, lastLaunch, settings };
});

handle('state:save', async (_event, settings) => {
  const clean = core.filterSettings(settings);
  delete clean.language;
  const updated = await core.updateState(st => Object.assign(st.settings, clean));
  return updated.settings;
});

handle('game:pick', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: t('选择官方游戏主程序（非 Mod 中的文件）'),
    properties: ['openFile'],
    filters: [{ name: t('游戏主程序'), extensions: ['exe'] }],
  });
  if (r.canceled || !r.filePaths.length) return null;
  const game = await identifyGame(r.filePaths[0]);
  stopLoaderNotice();
  await core.updateState(st => { st.game = game; });
  return path.dirname(game.exe);
});

handle('game:inspect', async () => {
  const { exe } = await selectedGame();
  return core.inspectGameDir(path.dirname(exe), exe);
});

// ─────────────────────────────────────────────────────────────
// IPC：引擎与游戏目录
// ─────────────────────────────────────────────────────────────

// 检查加载器引擎（bundle/engine）
handle('engine:inspect', async () => await core.inspectEngine());

// 清理游戏目录里的外来 DLL
handle('game:clean', async () => mutate(async () => {
  const selection = await selectedGame();
  const gameDir = path.dirname(await verifyGame(selection));
  const files = await core.gameCleanupTargets(gameDir);
  if (!files.length) return { removed: [] };
  const choice = await dialog.showMessageBox(win, {
    type: 'warning',
    title: t('清理游戏目录'),
    message: t('将下列文件移入回收站？'),
    detail: files.join('\n'),
    buttons: [t('取消'), t('移入回收站')],
    defaultId: 0,
    cancelId: 0,
  });
  if (choice.response !== 1) return { removed: [] };
  await verifyGame(selection);
  const current = new Set(await core.gameCleanupTargets(gameDir));
  const removed = [];
  for (const file of files) {
    if (!current.has(file)) continue;
    await shell.trashItem(file);
    removed.push(path.basename(file));
  }
  return { removed };
}));

// ─────────────────────────────────────────────────────────────
// IPC：Mod 仓库与导入
// ─────────────────────────────────────────────────────────────

const mods = require('./lib/mods');

handle('repo:info', async () => ({
  dir: mods.defaultRepoDir(),
  exists: fs.existsSync(mods.defaultRepoDir()),
}));

handle('repo:open', async () => {
  const d = mods.defaultRepoDir();
  fs.mkdirSync(d, { recursive: true });
  if (!samePath(d, fs.realpathSync(d))) throw new Error(t('仓库目录无效'));
  shell.openPath(d);
  return true;
});

handle('repo:deploy', async (e) => mutate(async () => {
  const send = (msg) => e.sender.send('deploy:log', msg);
  const r = await mods.deployRepo({ log: send });
  // 部署完刷新列表
  return r;
}));

// 导入：接受任意个本地路径（文件/文件夹/zip）
const importSelections = new Map();

function authorizeImport(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) ||
      (process.platform === 'win32' && !/^[A-Za-z]:\\/.test(file))) {
    throw new Error(t('请选择本地 Mod 文件'));
  }
  const absolute = path.resolve(file);
  if (!samePath(absolute, fs.realpathSync(absolute))) throw new Error(t('不支持链接路径'));
  const now = Date.now();
  for (const [item, expires] of importSelections) {
    if (expires < now) importSelections.delete(item);
  }
  if (importSelections.size >= 100) throw new Error(t('一次选择的文件太多'));
  importSelections.set(absolute, now + 15 * 60 * 1000);
  return absolute;
}

function authorizedPaths(paths, consume) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 50 ||
      !paths.every(p => importSelections.get(p) > Date.now())) {
    throw new Error(t('请重新选择要导入的 Mod'));
  }
  const unique = [...new Set(paths)];
  if (consume) for (const p of unique) importSelections.delete(p);
  return unique;
}

handle('mods:authorizeDrop', async (_event, file) => authorizeImport(file));

handle('mods:importPaths', async (event, { paths, onDup }) => mutate(async () => {
  if (!['skip', 'rename', 'replace'].includes(onDup)) throw new Error(t('导入选项无效'));
  const send = msg => event.sender.send('deploy:log', msg);
  const all = { imported: [], skipped: [], errors: [] };
  for (const selected of authorizedPaths(paths, true)) {
    const result = await mods.importFromPath(selected, { log: send, onDup });
    all.imported.push(...result.imported);
    all.skipped.push(...result.skipped);
    all.errors.push(...result.errors);
  }
  if (all.imported.length) {
    const result = await mods.deployRepo({ log: send });
    all.errors.push(...result.errors.map(error => ({ src: error.name, error: error.error })));
  }
  return all;
}));

handle('mods:checkImport', async (_event, { paths }) => mutate(async () => {
  const results = [];
  for (const selected of authorizedPaths(paths, false)) {
    results.push(...await mods.checkImport(selected));
  }
  return results;
}));

handle('mods:pickImport', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: t('选择 Mod（文件夹或 ZIP 压缩包）'),
    properties: ['openFile', 'openDirectory', 'multiSelections'],
    filters: [{ name: t('Mod 压缩包'), extensions: ['zip'] }],
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths.slice(0, 50).map(authorizeImport);
});

// ─────────────────────────────────────────────────────────────
// IPC：Mod 列表 / 详情
// ─────────────────────────────────────────────────────────────

handle('mods:scan', async () => {
  return await core.scanMods();
});

// mod 详情：返回原始元数据 + 文件树
handle('mods:detail', async (_event, folder) => {
  const mod = await core.findRepoMod(folder);
  const detail = await core.getModDetail(mod);
  const review = await mods.reviewMod(mod.path);
  return { ...detail, review: require('./lib/mod-review').reviewSummary(review) };
});

handle('mods:toggle', async (_event, { folder, enabled }) => mutate(async () => {
  if (typeof enabled !== 'boolean') throw new Error(t('开关值无效'));
  const mod = await core.findRepoMod(folder);
  if (enabled) {
    const review = await mods.reviewMod(mod.path);
    if (review.problem) throw new Error(review.problem);
    const result = await dialog.showMessageBox(win, {
      type: 'warning',
      title: t('启用 Mod'),
      message: t('只启用你信任的 Mod'),
      detail: mod.name + '\n' + require('./lib/mod-review').reviewSummary(review) + (mod.type === 'azurlua'
        ? t('\n此 Mod 的 Lua 脚本可以在游戏进程内运行并调用游戏 API。')
        : t('\n此 Mod 的配置会由游戏进程中的 3DMigoto 读取。')),
      buttons: [t('取消'), t('启用')],
      defaultId: 0,
      cancelId: 0,
    });
    if (result.response !== 1) return { ok: false };
  }
  await core.setModEnabled(folder, enabled);
  return { ok: true };
}));

handle('mods:remove', async (_event, folder) => mutate(async () => {
  const mod = await core.findRepoMod(folder);
  const result = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: [t('取消'), t('移入回收站')],
    defaultId: 0,
    cancelId: 0,
    title: t('移除 Mod'),
    message: t('将 Mod 移入回收站？'),
    detail: mod.path,
  });
  if (result.response !== 1) return false;
  const current = await core.findRepoMod(folder);
  for (const copy of core.modDeploymentPaths(current)) await shell.trashItem(copy);
  await shell.trashItem(current.path);
  return true;
}));

handle('mods:openFolder', async (_event, folder) => {
  const mod = await core.findRepoMod(folder);
  return shell.openPath(mod.path);
});

handle('mods:openDoc', async (_event, { folder, name }) => {
  const mod = await core.findRepoMod(folder);
  if (!/\.(txt|md)$/i.test(name)) throw new Error(t('文档类型不支持'));
  const file = localFile(resolveInside(mod.path, [name]));
  return shell.openPath(file);
});

handle('engine:open', async () => {
  const dir = core.engineDir();
  if (samePath(dir, fs.realpathSync(dir))) return shell.openPath(dir);
  throw new Error(t('引擎目录无效'));
});

handle('mods:saveConfig', async (_event, { folder, values }) => mutate(async () => {
  const mod = await core.findRepoMod(folder);
  return require('./lib/modconfig').saveModConfig(mod, values, core.engineDir());
}));

handle('mods:resetConfig', async (_event, folder) => mutate(async () => {
  const mod = await core.findRepoMod(folder);
  return require('./lib/modconfig').resetModConfig(mod, core.engineDir());
}));

// 冲突检测
handle('mods:conflicts', async () => await core.getConflicts());

// 当前环境能解压哪些压缩格式
handle('archive:supported', async () => {
  const a = require('./lib/archive');
  return { exts: a.supportedExts() };
});

handle('app:openDoc', async (_e, kind) => {
  const names = {
    license: ['LICENSE.txt', 'LICENSE'],
    notices: ['THIRD-PARTY-NOTICES.md'],
  };
  const list = typeof kind === 'string' && Object.hasOwn(names, kind) ? names[kind] : [];
  const bases = [
    path.dirname(process.execPath || ''),
    path.join(process.resourcesPath || '', '..'),
    __dirname,
  ];
  for (const base of bases) {
    for (const n of list) {
      const f = path.join(base, n);
      if (fs.existsSync(f)) {
        await shell.openPath(f);
        return { ok: true, path: f };
      }
    }
  }
  return { ok: false, detail: t('找不到文件，可能安装不完整') };
});

handle('mods:reload', async () => mutate(async () => {
  const exe = await verifyGame(await selectedGame());
  const { reloadMods } = require('./lib/reload');
  const game = lastModLaunch && samePath(exe, lastModLaunch.exe) ? lastModLaunch : null;
  return reloadMods({ game, engineDir: core.engineDir() });
}));

// ─────────────────────────────────────────────────────────────
// IPC：设置相关的辅助
// ─────────────────────────────────────────────────────────────

// 着色器缓存
handle('cache:info', async () => await core.shaderCacheInfo());
handle('cache:clear', async () => mutate(() => core.clearShaderCache()));

// 调试日志开关
handle('debug:set', async (_e, on) => {
  await core.updateState(st => { st.settings.debugLog = on === true; });
  await core.setDebugLog(!!on);
  return true;
});

// 导出 / 导入配置
handle('config:export', async () => {
  const r = await dialog.showSaveDialog(win, {
    title: t('导出配置'),
    defaultPath: 'azur-mod-manager-config.json',
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (r.canceled || !r.filePath) return null;

  const st = await core.loadState();
  const data = {
    _type: 'azur-mod-manager-config',
    _version: 1,
    settings: core.filterSettings(st.settings, { portable: true }),
  };
  fs.writeFileSync(r.filePath, JSON.stringify(data, null, 2), 'utf8');
  return r.filePath;
});

handle('config:import', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: t('导入配置'),
    properties: ['openFile'],
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (r.canceled || !r.filePaths.length) return null;

  let data;
  try {
    data = JSON.parse(readSmallText(r.filePaths[0], 64 * 1024));
  } catch (e) {
    throw new Error(t('配置文件不是有效 JSON'));
  }
  if (!data || data._type !== 'azur-mod-manager-config' || data._version !== 1) {
    throw new Error(t('不是本程序导出的配置文件'));
  }

  const settings = core.filterSettings(data.settings, { portable: true });
  await core.updateState(st => Object.assign(st.settings, settings));
  return true;
});

// ─────────────────────────────────────────────────────────────
// IPC：启动与诊断
// ─────────────────────────────────────────────────────────────

// 启动前分步检查
handle('game:launchCheck', async (_event, { useAzurLua }) => {
  const steps = require('./lib/steps');
  const exe = await verifyGame(await selectedGame());
  return steps.collectSteps(path.dirname(exe), {
    exe,
    dll: core.engineLoaderDll(),
    useAzurLua: useAzurLua === true,
  });
});

handle('game:launch', async () => mutate(async () => {
  stopLoaderNotice();
  const pid = await core.launchGame(await selectedGame());
  await core.updateState(state => { state.lastLaunch = new Date().toISOString(); });
  return { pid };
}));

handle('game:launchInjected', async (event, { useAzurLua }) => mutate(async () => {
  const send = msg => event.sender.send('deploy:log', msg);
  if (useAzurLua === true) {
    const result = await dialog.showMessageBox(win, {
      type: 'warning',
      title: 'AzurLua',
      message: t('允许已启用的 Lua Mod 在游戏权限下运行？'),
      detail: t('日服管理员启动时，Lua Mod 也会在管理员权限的游戏进程中运行。'),
      buttons: [t('取消'), t('启动')],
      defaultId: 0,
      cancelId: 0,
    });
    if (result.response !== 1) return { ok: false, error: t('已取消启动') };
  }
  try {
    const selection = await selectedGame();
    const r = await core.launchGameInjected(selection, { useAzurLua: useAzurLua === true, onProgress: send });
    if (r.pid) rememberModLaunch(selection.exe, r);
    await core.updateState(state => { state.lastLaunch = new Date().toISOString(); });
    return r;
  } catch (error) {
    send('✗ ' + error.message);
    return { ok: false, error: error.message, blockers: error.blockers || null };
  }
}));

handle('game:diagnose', async () => {
  const { exe } = await selectedGame();
  return core.diagnose(path.dirname(exe), exe);
});

handle('app:openDataDir', async () => {
  shell.openPath(core.appDataDir());
  return true;
});

handle('app:version', () => {
  return { electron: process.versions.electron, node: process.versions.node };
});

// ─────────────────────────────────────────────────────────────
// 窗口控制（无边框窗口）
// ─────────────────────────────────────────────────────────────

listen('win:minimize', () => win && win.minimize());

listen('win:toggleMax', () => {
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});

listen('win:close', () => win && win.close());
