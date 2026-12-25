'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');
contextBridge.exposeInMainWorld('api', {
  getLanguage: () => ipcRenderer.invoke('language:load'),
  setLanguage: (setting) => ipcRenderer.invoke('language:set', setting),

  // 状态
  loadState: () => ipcRenderer.invoke('state:load'),
  saveState: (s) => ipcRenderer.invoke('state:save', s),

  // 游戏目录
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
  openDoc: (kind) => ipcRenderer.invoke('app:openDoc', kind),
  toggleMod: (a) => ipcRenderer.invoke('mods:toggle', a),
  removeMod: (a) => ipcRenderer.invoke('mods:remove', a),
  openFolder: (folder) => ipcRenderer.invoke('mods:openFolder', folder),
  openModDoc: (args) => ipcRenderer.invoke('mods:openDoc', args),
  openEngine: () => ipcRenderer.invoke('engine:open'),
  saveModConfig: (a) => ipcRenderer.invoke('mods:saveConfig', a),
  resetModConfig: (a) => ipcRenderer.invoke('mods:resetConfig', a),
  reloadMods: () => ipcRenderer.invoke('mods:reload'),
  getConflicts: () => ipcRenderer.invoke('mods:conflicts'),
  archiveSupported: () => ipcRenderer.invoke('archive:supported'),

  // 导入
  importFromPaths: (a) => ipcRenderer.invoke('mods:importPaths', a),
  checkImport: (a) => ipcRenderer.invoke('mods:checkImport', a),
  pickAndImport: () => ipcRenderer.invoke('mods:pickImport'),
  // 拖拽时把 File 对象换成本地路径（Electron 32+ 的正确做法）
  pathForFile: async (file) => {
    try {
      const path = webUtils.getPathForFile(file);
      return path ? await ipcRenderer.invoke('mods:authorizeDrop', path) : null;
    } catch { return null; }
  },

  // 设置相关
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
