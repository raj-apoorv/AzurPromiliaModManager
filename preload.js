'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');
const i18n = require('./lib/i18n');

// 界面语言：同步拿一次，页面脚本执行前就定好，避免先闪一下中文
const langInfo = (() => {
  try { return ipcRenderer.sendSync('i18n:get'); } catch { return { lang: 'en', setting: 'en' }; }
})();
i18n.setLang(langInfo.lang);

contextBridge.exposeInMainWorld('i18n', {
  lang: i18n.getLang(),
  setting: langInfo.setting,
  languages: i18n.languages(),
  messages: i18n.messages(),
  t: (key, ...args) => i18n.t(key, ...args),
  // 保存语言设置；调用方随后 location.reload()
  setLanguage: (setting) => ipcRenderer.invoke('i18n:set', setting),
});

contextBridge.exposeInMainWorld('api', {
  // 状态
  loadState: () => ipcRenderer.invoke('state:load'),
  saveState: (s) => ipcRenderer.invoke('state:save', s),

  // 游戏目录
  discoverGames: () => ipcRenderer.invoke('game:discover'),
  pickGame: () => ipcRenderer.invoke('game:pick'),
  inspectGame: (d) => ipcRenderer.invoke('game:inspect', d),

  // 引擎 / 游戏目录
  inspectEngine: () => ipcRenderer.invoke('engine:inspect'),
  cleanGame: (a) => ipcRenderer.invoke('game:clean', a),
  onDeployLog: (cb) => {
    const h = (_e, msg) => cb(msg);
    ipcRenderer.on('deploy:log', h);
    return () => ipcRenderer.removeListener('deploy:log', h);
  },

  // Mod 仓库
  repoInfo: () => ipcRenderer.invoke('repo:info'),
  repoOpen: () => ipcRenderer.invoke('repo:open'),
  repoDeploy: () => ipcRenderer.invoke('repo:deploy'),

  // Mod 列表 / 详情
  scanMods: () => ipcRenderer.invoke('mods:scan'),
  modDetail: (a) => ipcRenderer.invoke('mods:detail', a),
      isElevated: () => ipcRenderer.invoke('app:isElevated'),
openDoc: (kind) => ipcRenderer.invoke('app:openDoc', kind),
toggleMod: (a) => ipcRenderer.invoke('mods:toggle', a),
  removeMod: (a) => ipcRenderer.invoke('mods:remove', a),
  openFolder: (p) => ipcRenderer.invoke('mods:openFolder', p),
  saveModConfig: (a) => ipcRenderer.invoke('mods:saveConfig', a),
  resetModConfig: (a) => ipcRenderer.invoke('mods:resetConfig', a),
  reloadMods: () => ipcRenderer.invoke('mods:reload'),
  getConflicts: () => ipcRenderer.invoke('mods:conflicts'),
  archiveSupported: () => ipcRenderer.invoke('archive:supported'),

  // 导入
  importFromPaths: (a) => ipcRenderer.invoke('mods:importPaths', a),
  reviewImport: (a) => ipcRenderer.invoke('mods:reviewImport', a),
  checkImport: (a) => ipcRenderer.invoke('mods:checkImport', a),
  pickAndImport: () => ipcRenderer.invoke('mods:pickImport'),
  // 拖拽时把 File 对象换成本地路径（Electron 32+ 的正确做法）
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch { return null; }
  },

  replacement: {
    list: () => ipcRenderer.invoke('replacement:list'),
    open: () => ipcRenderer.invoke('replacement:open'),
    pick: (kind) => ipcRenderer.invoke('replacement:pick', kind),
    save: (request) => ipcRenderer.invoke('replacement:save', request),
    install: (id) => ipcRenderer.invoke('replacement:install', id),
    uninstall: (id) => ipcRenderer.invoke('replacement:uninstall', id),
  },

  // 设置相关
  pickDll: (title) => ipcRenderer.invoke('dialog:pickDll', title),
  cacheInfo: () => ipcRenderer.invoke('cache:info'),
  clearCache: () => ipcRenderer.invoke('cache:clear'),
  setDebugLog: (on) => ipcRenderer.invoke('debug:set', on),
  exportConfig: () => ipcRenderer.invoke('config:export'),
  importConfig: () => ipcRenderer.invoke('config:import'),

  // 启动
  launchCheck: (a) => ipcRenderer.invoke('game:launchCheck', a),
  launchGame: (d) => ipcRenderer.invoke('game:launch', d),
  launchInjected: (a) => ipcRenderer.invoke('game:launchInjected', a),
  diagnose: (d) => ipcRenderer.invoke('game:diagnose', d),

  // 应用
  openDataDir: () => ipcRenderer.invoke('app:openDataDir'),
  version: () => ipcRenderer.invoke('app:version'),

  // 窗口控制
  win: {
    minimize: () => ipcRenderer.send('win:minimize'),
    toggleMax: () => ipcRenderer.send('win:toggleMax'),
    close: () => ipcRenderer.send('win:close'),
  },
});
