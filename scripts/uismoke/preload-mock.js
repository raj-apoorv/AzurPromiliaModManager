// 截图验证用：假的 window.api。只求 app.js 能走完初始化，把冲突页渲染出来。
'use strict';

const fx = require('./fixtures.json');

const noop = async () => ({});

// 每个方法都能被调用，返回宽松兜底，避免 init() 中途抛错
const impl = {
  getLanguage: async () => ({ lang: 'zh-CN', setting: 'auto', messages: {} }),
  setLanguage: noop,
  loadState: async () => ({ gameDir: 'D:\\AzurPromilia\\AzurPromilia_Game', settings: { theme: 'warm' } }),
  saveState: noop,
  discoverGames: async () => [],
  pickGame: async () => null,
  inspectGame: async () => ({ state: 'clean', found: [], foreign: [], details: [] }),
  inspectEngine: async () => ({ ok: true, dir: 'D:\\AzurModManager\\bundle\\engine', details: [], files: [] }),
  cleanGame: async () => ({ removed: [], failed: [] }),
  onDeployLog: () => () => {},
  repoInfo: async () => ({ dir: 'D:\\AzurModManager\\mods', count: fx.mods.length }),
  repoOpen: noop,
  repoDeploy: noop,
  scanMods: async () => fx.mods,
  modDetail: async () => ({ rawFiles: {}, tree: [] }),
  isElevated: async () => false,
  openDoc: noop,
  toggleMod: async () => ({ ok: true }),
  removeMod: async () => ({ ok: true }),
  openFolder: noop,
  saveModConfig: async () => ({ ok: true }),
  resetModConfig: async () => ({ ok: true }),
  reloadMods: async () => ({ ok: true }),
  getConflicts: async () => fx.conflicts,
  archiveSupported: async () => ({ exts: ['.zip', '.rar', '.7z'], zip: true, rar: true, sevenZip: true }),
  importFromPaths: async () => ({ imported: [] }),
  checkImport: async () => ({ ok: true }),
  pickAndImport: async () => ({ imported: [] }),
  pathForFile: () => null,
  pickDll: async () => null,
  cacheInfo: async () => ({ dir: '', size: 0, count: 0 }),
  clearCache: async () => ({ ok: true }),
  setDebugLog: async () => true,
  exportConfig: async () => null,
  importConfig: async () => null,
  launchCheck: async () => ({ steps: [], blockers: [] }),
  launchGame: async () => ({ ok: true }),
  launchInjected: async () => ({ ok: true, steps: [] }),
  diagnose: async () => ({ items: [] }),
  openDataDir: noop,
  version: async () => ({ electron: '33.4.11', node: '20.18.0', chrome: '130' }),
  win: { minimize() {}, toggleMax() {}, close() {} },
};

// 未列出的方法一律给个不炸的兜底
const api = new Proxy(impl, {
  get(target, key) {
    if (key in target) return target[key];
    if (typeof key !== 'string') return undefined;
    return async () => ({});
  },
});

window.api = api;
