'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, nativeTheme, Menu } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');
const fs = require('fs');
const core = require('./lib/core');
const i18n = require('./lib/i18n');
const { t } = i18n;
const { registerReplacementIpc, whileGameStarting, isChangingGameFiles } = require('./lib/replacement-ipc');

let win = null;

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
      sandbox: false,
    },
  });

  win.loadFile(path.join(__dirname, 'ui', 'index.html'));

  // 启动时若窗口仍超出工作区，自动适配
  win.once('ready-to-show', async () => {
    // 恢复上次窗口位置
    try {
      const st = await core.loadState();
      const S = st.settings || {};
      if (S.rememberWindow && S.windowBounds) {
        const b = S.windowBounds;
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
        const st = await core.loadState();
        const S = st.settings || {};
        if (S.rememberWindow === false) return;
        st.settings = { ...S, windowBounds: win.getBounds() };
        await core.saveState(st);
      } catch { /* ignore */ }
    }, 600);
  };
  win.on('resize', persistBounds);
  win.on('move', persistBounds);

  win.on('close', event => {
    if (isChangingGameFiles()) event.preventDefault();
  });
  win.on('closed', () => { win = null; });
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
            if (!s2.gameDir) return;
            await whileGameStarting(() => core.launchGameInjected(s2.gameDir, {}));
          } catch { /* ignore */ }
        });
      } catch { /* ignore */ }
    }
  }).catch(() => {});
}

app.whenReady().then(async () => {
  await initLanguage();
  nativeTheme.themeSource = 'light';
  Menu.setApplicationMenu(null);   // 移除原生菜单栏
  createWindow();
  registerHotkeys();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('will-quit', () => {
  const { globalShortcut } = require('electron');
  globalShortcut.unregisterAll();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ─────────────────────────────────────────────────────────────
// IPC：状态与发现
// ─────────────────────────────────────────────────────────────

// ── 界面语言 ─────────────────────────────────

let langSetting = 'en';
const uiUrl = pathToFileURL(path.join(__dirname, 'ui', 'index.html')).href;

function isOwnUiEvent(event) {
  return win && event.sender === win.webContents && event.senderFrame?.parent === null &&
    event.senderFrame.url === uiUrl;
}

async function initLanguage() {
  try {
    const st = await core.loadState();
    const savedLanguage = st.settings?.language;
    if (['en', 'zh-CN', 'auto'].includes(savedLanguage)) langSetting = savedLanguage;
  } catch { /* 用默认 */ }
  i18n.setLang(i18n.resolveLang(langSetting, app.getLocale()));
}

// 预加载脚本同步取当前语言
ipcMain.on('i18n:get', (e) => {
  e.returnValue = isOwnUiEvent(e)
    ? { lang: i18n.getLang(), setting: langSetting }
    : { lang: 'en', setting: 'en' };
});

ipcMain.handle('i18n:set', async (event, setting) => {
  if (!isOwnUiEvent(event) || !['en', 'zh-CN', 'auto'].includes(setting)) return i18n.getLang();
  langSetting = setting;
  const st = await core.loadState();
  st.settings = { ...(st.settings || {}), language: langSetting };
  await core.saveState(st);
  i18n.setLang(i18n.resolveLang(langSetting, app.getLocale()));
  return i18n.getLang();
});

ipcMain.handle('state:load', async () => await core.loadState());

ipcMain.handle('state:save', async (_e, state) => {
  await core.saveState(state);
  return true;
});

ipcMain.handle('game:discover', async () => {
  return core.discoverGameDirs();
});

// 选择游戏主程序（不是目录）——目录由 exe 反推，
// 避免「一个目录里有崩溃处理器、反作弊服务等多个 exe，该注入哪个」的歧义
ipcMain.handle('game:pick', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: t('选择游戏 exe（AzurPromilia.exe / AzurPromiliaJP.exe / AzurPromiliaTC.exe）'),
    properties: ['openFile'],
    filters: [{ name: t('游戏主程序 exe'), extensions: ['exe'] }],
  });
  if (r.canceled || !r.filePaths.length) return null;

  const exePath = r.filePaths[0];
  const dir = path.dirname(exePath);
  const exeName = path.basename(exePath);
  const { GAME_EXE_NAMES, detectRegion, findGameExe } = require('./lib/regions');

  const known = GAME_EXE_NAMES.some(n => n.toLowerCase() === exeName.toLowerCase());
  if (!known) {
    // 防呆第一层：选错了 exe（比如选到崩溃处理器 / 启动器），
    // 但同一个目录里有真正的主程序 —— 直接按那个来，别让用户卡住。
    const alt = findGameExe(dir);
    if (alt) {
      await dialog.showMessageBox(win, {
        type: 'info',
        title: t('已自动换成真正的主程序'),
        message: t('你选的是 {0}，它不是游戏主程序。', exeName),
        detail: t('这个目录里的主程序是 {0}，已经按它设置好了，可以直接用。', path.basename(alt)),
        buttons: [t('好')],
      });
      return dir;
    }

    // 防呆第二层：目录里也没有已知主程序 —— 说清楚，别让人干瞪眼
    const region = detectRegion(dir);
    const where = region ? t('「{0}」目录', t(region.label)) : t('所选目录');
    throw new Error(
      t('{0}里没有认识的游戏主程序。\n' +
        '你选的是：{1}\n' +
        '认识的有：{2}\n' +
        '请进到游戏目录里，选那个图标是游戏图标、体积最大的 exe。',
        where, exeName, GAME_EXE_NAMES.join(' / '))
    );
  }

  return dir;
});

ipcMain.handle('game:inspect', async (_e, gameDir) => {
  return await core.inspectGameDir(gameDir);
});

// ─────────────────────────────────────────────────────────────
// IPC：引擎与游戏目录
// ─────────────────────────────────────────────────────────────

// 检查加载器引擎（bundle/engine）
ipcMain.handle('engine:inspect', async () => await core.inspectEngine());

// 清理游戏目录里的外来 DLL
ipcMain.handle('game:clean', async (e, { gameDir, dryRun }) => {
  const send = (msg) => e.sender.send('deploy:log', msg);
  return await core.cleanGameDir(gameDir, { log: send, dryRun });
});

// ─────────────────────────────────────────────────────────────
// IPC：Mod 仓库与导入
// ─────────────────────────────────────────────────────────────

const mods = require('./lib/mods');

ipcMain.handle('repo:info', async () => ({
  dir: mods.defaultRepoDir(),
  exists: fs.existsSync(mods.defaultRepoDir()),
}));

ipcMain.handle('repo:open', async () => {
  const d = mods.defaultRepoDir();
  fs.mkdirSync(d, { recursive: true });
  shell.openPath(d);
  return true;
});

ipcMain.handle('repo:deploy', async (e) => {
  const send = (msg) => e.sender.send('deploy:log', msg);
  const r = await mods.deployRepo({ log: send });
  // 部署完刷新列表
  return r;
});

// 导入：接受任意个本地路径（文件/文件夹/zip）
ipcMain.handle('mods:importPaths', async (e, { paths, onDup }) => {
  const send = (msg) => e.sender.send('deploy:log', msg);
  const all = { imported: [], skipped: [], errors: [] };

  for (const p of paths || []) {
    try {
      const r = await mods.importFromPath(p, { log: send, onDup: onDup || 'rename' });
      all.imported.push(...r.imported);
      all.skipped.push(...r.skipped);
      all.errors.push(...r.errors);
    } catch (err) {
      all.errors.push({ src: p, error: err.message });
      send(t('✗ {0}：{1}', p, err.message));
    }
  }

  // 导入后自动部署
  if (all.imported.length) {
    send(t('部署到引擎…'));
    await mods.deployRepo({ log: send });
  }

  return all;
});

function importReviewNotes(review) {
  const notes = [];
  if (review.executables) notes.push(t('发现 {0} 个可执行文件或启动脚本。', review.executables));
  if (review.lua) notes.push(t('发现 {0} 个 Lua 脚本。', review.lua));
  if (review.externalReferences) notes.push(t('发现配置引用了外部路径或加载器设置。'));
  if (review.codeReferences) notes.push(t('脚本引用了文件访问或命令执行相关 API。'));
  if (review.htmlReferences) notes.push(t('配置或脚本含有 HTML 脚本标记。'));
  if (review.links) notes.push(t('发现链接、重定向或不安全路径。'));
  if (review.partial) notes.push(t('已达到检查上限，仅检查了部分内容。'));
  if (review.skipped) notes.push(t('无法预览此包的全部内容。'));
  return notes;
}

registerReplacementIpc({
  isOwnUiEvent, getWindow: () => win, loadState: core.loadState, reviewNotes: importReviewNotes,
});

ipcMain.handle('mods:reviewImport', async (event, request) => {
  const paths = request?.paths;
  if (!isOwnUiEvent(event) || !Array.isArray(paths) ||
      !paths.length || paths.some(file => typeof file !== 'string')) return false;

  const { reviewImport } = require('./lib/import-review');
  const lines = [];
  let flagged = false;
  for (const file of paths.slice(0, 16)) {
    const review = await reviewImport(file);
    const name = path.basename(file).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 160);
    const notes = importReviewNotes(review);
    if (notes.length) flagged = true;
    lines.push(name + '\n' + t('检查了 {0} 个文件，其中 {1} 个是 INI 配置。', review.files, review.ini)
      + (notes.length ? '\n' + notes.join(' ') : ''));
  }
  if (paths.length > 16) {
    flagged = true;
    lines.push(t('本次预览仅检查了前 {0} 个选项。', 16));
  }
  const result = await dialog.showMessageBox(win, {
    type: flagged ? 'warning' : 'info',
    title: t('安装前 Mod 检查'),
    message: t('文件检查只能提示潜在风险。'),
    detail: lines.join('\n\n'),
    buttons: [t('取消'), t('继续导入')],
    defaultId: flagged ? 0 : 1,
    cancelId: 0,
  });
  return result.response === 1;
});

// 导入前检查重复
ipcMain.handle('mods:checkImport', async (_e, { paths }) => {
  const out = [];
  for (const p of paths || []) {
    try {
      const r = await mods.checkImport(p, {});
      out.push(...r);
    } catch (err) {
      out.push({ src: p, name: p, error: err.message });
    }
  }
  return out;
});

// 按钮导入：选文件夹或 zip
ipcMain.handle('mods:pickImport', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: t('选择 Mod（文件夹或 zip 压缩包）'),
    properties: ['openFile', 'openDirectory', 'multiSelections'],
    filters: [{ name: t('Mod 压缩包'), extensions: ['zip'] }],
  });
  if (r.canceled || !r.filePaths.length) return null;
  return r.filePaths;
});

// ─────────────────────────────────────────────────────────────
// IPC：Mod 列表 / 详情
// ─────────────────────────────────────────────────────────────

ipcMain.handle('mods:scan', async () => {
  return await core.scanMods();
});

// mod 详情：返回原始元数据 + 文件树
ipcMain.handle('mods:detail', async (_e, { mod }) => {
  return await core.getModDetail(mod);
});

ipcMain.handle('mods:toggle', async (_e, { mod, enabled }) => {
  await core.setModEnabled(null, mod, enabled);

  // 游戏运行中：3DMigoto / AzurLua 在启动时就把配置读进内存了，
  // 光改文件游戏里不会变，必须发一次重载键（F10）让它们重扫。
  let reloaded = false;
  try {
    const { findGame, reloadMods } = require('./lib/reload');
    if (findGame()) {
      await reloadMods({ engineDir: core.engineDir(), onProgress: () => {} });
      reloaded = true;
    }
  } catch { /* 重载失败不影响开关本身 */ }

  return { ok: true, reloaded };
});

ipcMain.handle('mods:remove', async (_e, { mod }) => {
  const r = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: [t('取消'), t('删除')],
    defaultId: 0,
    cancelId: 0,
    title: t('确认删除'),
    message: t('确定删除 Mod「{0}」？', mod.name),
    detail: mod.path + t('\n\n会同时从仓库和引擎目录删除。'),
  });
  if (r.response !== 1) return false;
  await core.removeMod(null, mod);
  return true;
});

ipcMain.handle('mods:openFolder', async (_e, p) => {
  shell.openPath(p);
  return true;
});

// Mod 配置：读 / 写 / 重置
ipcMain.handle('mods:saveConfig', async (_e, { modId, values }) => {
  const mc = require('./lib/modconfig');
  return await mc.saveModConfig(modId, values, core.engineDir());
});

ipcMain.handle('mods:resetConfig', async (_e, { modId }) => {
  const mc = require('./lib/modconfig');
  return await mc.resetModConfig(modId, core.engineDir());
});

// 冲突检测
ipcMain.handle('mods:conflicts', async () => await core.getConflicts());

// 当前环境能解压哪些压缩格式
ipcMain.handle('archive:supported', async () => {
  const a = require('./lib/archive');
  return { exts: a.supportedExts(), tools: a.tools() };
});

// 热重载 Mod
// 打开许可证 / 第三方声明
// 打包后文件在 exe 同级（extraFiles 放过去的），开发时在项目根
// 是否以管理员身份运行（拖拽在提权时会被 UIPI 拦截）
ipcMain.handle('app:isElevated', () => {
  try {
    const w32 = require('./lib/win32');
    return w32.isElevated() === true;
  } catch {
    return false;
  }
});

ipcMain.handle('app:openDoc', async (_e, kind) => {
  const names = {
    license: ['LICENSE.txt', 'LICENSE'],
    notices: ['THIRD-PARTY-NOTICES.md'],
  };
  const list = names[kind] || [];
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

ipcMain.handle('mods:reload', async (e) => {
  const send = (msg) => e.sender.send('deploy:log', msg);
  const { reloadMods } = require('./lib/reload');
  return await reloadMods({ engineDir: core.engineDir(), onProgress: send });
});

// ─────────────────────────────────────────────────────────────
// IPC：设置相关的辅助
// ─────────────────────────────────────────────────────────────

// 选择一个 DLL 文件
ipcMain.handle('dialog:pickDll', async (_e, title) => {
  const r = await dialog.showOpenDialog(win, {
    title: title || t('选择 DLL'),
    properties: ['openFile'],
    filters: [{ name: 'DLL', extensions: ['dll'] }],
  });
  if (r.canceled || !r.filePaths.length) return null;
  return r.filePaths[0];
});

// 着色器缓存
ipcMain.handle('cache:info', async () => await core.shaderCacheInfo());
ipcMain.handle('cache:clear', async () => await core.clearShaderCache());

// 调试日志开关
ipcMain.handle('debug:set', async (_e, on) => {
  const st = await core.loadState();
  st.settings = { ...(st.settings || {}), debugLog: !!on };
  await core.saveState(st);
  await core.setDebugLog(!!on);
  return true;
});

// 导出 / 导入配置
ipcMain.handle('config:export', async () => {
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
    settings: st.settings || {},
  };
  fs.writeFileSync(r.filePath, JSON.stringify(data, null, 2), 'utf8');
  return r.filePath;
});

ipcMain.handle('config:import', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: t('导入配置'),
    properties: ['openFile'],
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (r.canceled || !r.filePaths.length) return null;

  let data;
  try {
    data = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'));
  } catch (e) {
    throw new Error(t('配置文件不是有效 JSON'));
  }
  if (!data || data._type !== 'azur-mod-manager-config') {
    throw new Error(t('不是本程序导出的配置文件'));
  }

  const st = await core.loadState();
  st.settings = { ...(st.settings || {}), ...(data.settings || {}) };
  await core.saveState(st);
  return true;
});

// ─────────────────────────────────────────────────────────────
// IPC：启动与诊断
// ─────────────────────────────────────────────────────────────

// 启动前分步检查
ipcMain.handle('game:launchCheck', async (_e, { gameDir, useAzurLua }) => {
  const stepsLib = require('./lib/steps');
  const st = await core.loadState();
  return await stepsLib.collectSteps(gameDir, {
    dll: core.engineLoaderDll(),
    useAzurLua,
    settings: st.settings || {},
  });
});

ipcMain.handle('game:launch', async (_e, gameDir) => {
  const pid = await whileGameStarting(() => core.launchGame(gameDir));
  const state = await core.loadState();
  state.gameDir = gameDir;
  state.lastLaunch = new Date().toISOString();
  await core.saveState(state);
  return { pid };
});

// 直接启动并注入（工具箱同款：CreateProcess 挂起 → 注入 → 恢复）
ipcMain.handle('game:launchInjected', async (e, { gameDir, useAzurLua, verifyMs }) => {
  const launchText = i18n.translateLaunchText;
  const send = (msg) => e.sender.send('deploy:log', msg);
  send(t('── 启动并注入 ──'));
  try {
    const r = await whileGameStarting(() => core.launchGameInjected(gameDir, {
      useAzurLua,
      verifyMs,
      onProgress: (msg) => send(launchText(msg)),
    }));
    for (const s of r.steps) {
      if (s.error) send(`  ✗ ${s.step} ${s.file || ''}: ${launchText(s.error)}`);
      else send(`  ✓ ${s.step} ${s.file || ''} ${s.ms ? s.ms + 'ms' : ''} ${s.base || ''}`);
    }
    if (r.logFile) send(t('✓ {0} 已刷新 ({1} B)', r.logFile.path.split(/[\\/]/).pop(), r.logFile.size));
    send(r.alive ? t('✓ 游戏仍在运行') : t('✗ 游戏已退出'));
    if (r.detail) send(launchText(r.detail));

    const state = await core.loadState();
    state.gameDir = gameDir;
    state.lastLaunch = new Date().toISOString();
    await core.saveState(state);

    return { ok: true, ...r, detail: launchText(r.detail) };
  } catch (err) {
    const error = launchText(err.message);
    send('✗ ' + error);
    const blockers = err.blockers?.map(b => ({ ...b, title: launchText(b.title), detail: launchText(b.detail) }));
    return { ok: false, error, blockers: blockers || null };
  }
});

ipcMain.handle('game:diagnose', async (_e, gameDir) => {
  return await core.diagnose(gameDir);
});

ipcMain.handle('app:openDataDir', async () => {
  shell.openPath(core.appDataDir());
  return true;
});

ipcMain.handle('app:version', () => {
  return { electron: process.versions.electron, node: process.versions.node };
});

// ─────────────────────────────────────────────────────────────
// 窗口控制（无边框窗口）
// ─────────────────────────────────────────────────────────────

ipcMain.on('win:minimize', () => win && win.minimize());

ipcMain.on('win:toggleMax', () => {
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});

ipcMain.on('win:close', () => win && win.close());
