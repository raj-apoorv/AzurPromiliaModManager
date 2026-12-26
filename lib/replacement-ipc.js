'use strict';

const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { ipcMain, dialog, shell } = require('electron');
const { findGameExe, GAME_EXE_NAMES, LAUNCHER_EXE_NAMES } = require('./regions');
const { realDirectory } = require('./replacement-paths');
const { inspectPackage, maxEntries } = require('./replacement-package');
const { ReplacementMods } = require('./replacement-mods');
const { withReplacementLock } = require('./replacement-lock');
const { defaultRepoDir } = require('./mods');
const { isExecutableFilename } = require('./import-review');
const { t } = require('./i18n');

let changingGameFiles = false;
let pendingLaunches = 0;
let draft;

async function whileGameStarting(action) {
  if (changingGameFiles) throw new Error(t('正在替换游戏文件，请等待操作完成。'));
  pendingLaunches++;
  try {
    return await action();
  } finally {
    pendingLaunches--;
  }
}

function ensureGameInactive() {
  if (process.platform !== 'win32') return;
  const { listProcesses } = require('./win32');
  const processes = listProcesses();
  if (!processes.length) throw new Error(t('无法检查游戏是否仍在运行。'));
  const names = new Set([...GAME_EXE_NAMES, ...LAUNCHER_EXE_NAMES, 'AzurPromiliaEnglish.exe'].map(name => name.toLowerCase()));
  const running = processes.find(proc => names.has(proc.name.toLowerCase()));
  if (running) throw new Error(t('请先关闭游戏和启动器。仍在运行：{0}', running.name));
}

async function changeGameFiles(action) {
  if (pendingLaunches || changingGameFiles) throw new Error(t('游戏启动或替换操作正在进行。'));
  changingGameFiles = true;
  try {
    return await withReplacementLock(action);
  } finally {
    changingGameFiles = false;
  }
}

function isChangingGameFiles() { return changingGameFiles; }

function registerReplacementIpc({ isOwnUiEvent, getWindow, loadState, reviewNotes }) {
  function repo() {
    return new ReplacementMods(path.join(path.dirname(defaultRepoDir()), 'replacement_mods'), ensureGameInactive);
  }

  function handle(name, handler) {
    ipcMain.handle('replacement:' + name, async (event, request) => {
      if (!isOwnUiEvent(event)) return { error: t('无法从当前窗口执行替换操作。') };
      try { return await handler(request); } catch (error) { return { error: error.message }; }
    });
  }

  handle('list', async () => {
    const { gameDir } = await loadState();
    const mods = (await repo().list()).map(mod => ({
      id: mod.id, name: mod.name, targets: (mod.active?.files || mod.files).map(row => row.target),
      resourceBuild: mod.resourceBuild,
      phase: mod.active?.phase, installedIn: mod.active?.gameRoot,
    }));
    return { mods, gameDir };
  });

  handle('open', async () => {
    const error = await shell.openPath(await repo().repository());
    return error ? { error } : {};
  });

  handle('pick', async kind => {
    if (!['folder', 'zip', 'files'].includes(kind)) return null;
    const options = { title: t('选择替换 Mod 的内容') };
    if (kind === 'folder') options.properties = ['openDirectory'];
    if (kind === 'zip') {
      options.properties = ['openFile'];
      options.filters = [{ name: 'ZIP', extensions: ['zip'] }];
    }
    if (kind === 'files') options.properties = ['openFile', 'multiSelections'];

    const result = await dialog.showOpenDialog(getWindow(), options);
    if (result.canceled || !result.filePaths.length) return null;
    if (result.filePaths.length > maxEntries) throw new Error(t('程序包中的条目过多。'));
    if (kind === 'zip' && path.extname(result.filePaths[0]).toLowerCase() !== '.zip') {
      throw new Error(t('请解压此程序包，再导入其文件夹。'));
    }

    const selection = { kind, paths: result.filePaths };
    const { gameDir } = await loadState();
    let root;
    if (findGameExe(gameDir)) {
      try { root = await realDirectory(gameDir); } catch { /* The user can enter a mapping manually. */ }
    }
    const preview = await inspectPackage(selection, root);
    const warnings = reviewNotes(preview.preview);
    if (preview.manifest) {
      if (preview.entries.some(row => isExecutableFilename(row.target))) {
        warnings.push(t('清单指定替换可执行文件或启动脚本。'));
      }
      if (warnings.length) {
        const review = await dialog.showMessageBox(getWindow(), {
          type: 'warning',
          title: t('安装前 Mod 检查'),
          message: t('文件检查只能提示潜在风险。'),
          detail: warnings.join('\n'),
          buttons: [t('取消'), t('继续导入')],
          defaultId: 0,
          cancelId: 0,
        });
        if (review.response !== 1) return null;
      }
      await withReplacementLock(() => repo().add(selection, {
        name: preview.name, rows: preview.entries, resourceBuild: preview.resourceBuild,
      }));
      draft = undefined;
      return { imported: true, count: preview.entries.length };
    }
    const id = randomUUID();
    draft = { id, selection, entries: preview.entries };
    return { id, name: preview.name, entries: preview.entries, warnings };
  });

  handle('save', async request => {
    if (!draft || request?.id !== draft.id || !Array.isArray(request.rows) || request.rows.length > maxEntries) {
      throw new Error(t('请重新选择替换 Mod 文件。'));
    }
    const current = draft;
    const entries = new Map(current.entries.map(row => [row.source, row]));
    const rows = request.rows.map(row => {
      const entry = entries.get(row?.source);
      if (!entry) throw new Error(t('请重新选择替换 Mod 文件。'));
      return { source: entry.source, target: row.target, originalSha256: row.originalSha256 };
    });
    const id = await withReplacementLock(() => repo().add(current.selection, { name: request.name, rows }));
    if (draft === current) draft = undefined;
    return { id };
  });

  handle('install', async id => changeGameFiles(async () => {
    const { gameDir } = await loadState();
    if (!findGameExe(gameDir)) throw new Error(t('请先选择游戏 exe'));
    return repo().install(id, gameDir);
  }));

  handle('uninstall', async id => changeGameFiles(async () => {
    await repo().uninstall(id);
    return {};
  }));
}

module.exports = { registerReplacementIpc, whileGameStarting, isChangingGameFiles };
