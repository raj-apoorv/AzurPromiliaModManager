'use strict';

const fs = require('fs');
const path = require('path');
const { t } = require('./i18n');
const { samePath } = require('./safe-path');

/**
 * 各区服的游戏目录名、主程序名与启动参数。
 *
 * - 国服 / B 服共用 AzurPromilia_Game（靠渠道号区分，磁盘目录相同）
 * - 台服：AzurPromilia_TC_game
 * - 日服：由 Yostar 发行，目录 AZUPRO_JP，启动器 AZUPRO_JP_Gamelauncher.exe
 *
 * 启动参数（三个区服一致，来自各区服自带的 game-launcher-config.json）：
 *   -dx11                             强制 D3D11（3DMigoto 只支持 D3D11）
 *   -start=azurpromilia_launcher      告诉游戏「本次由启动器流程启动」
 *
 * 不加 -start=… 时游戏会弹「请使用启动器启动」并拒绝进入。
 * 这两个参数本身就能通过 SDK 的启动器校验，不需要真的开启动器。
 *
 * 加新服：往这里加一行，扫描 / 校验 / 注入都会跟着走。
 */
const GAME_FOLDERS = [
  {
    dir: 'AzurPromilia_Game',
    exes: ['AzurPromilia.exe'],
    launchers: ['launcher.exe'],
    args: '-dx11 -start=azurpromilia_launcher',
    label: '国服',
  },
  {
    dir: 'AzurPromilia_TC_game',
    // 台服由 Jimi Global 发行，exe 名未实测；常见的几种写法都试一遍
    exes: ['AzurPromilia.exe', 'AzurPromiliaTC.exe', 'AzurPromilia_TC.exe', 'AzurPromiliaGlobal.exe'],
    launchers: ['launcher.exe', 'AzurPromilia_TC_Gamelauncher.exe', 'AzurPromiliaLauncher.exe'],
    args: '-dx11 -start=azurpromilia_launcher',
    label: '台服',
  },
  {
    dir: 'AZUPRO_JP',
    exes: ['AzurPromiliaJP.exe', 'AzurPromilia.exe'],
    launchers: ['AZUPRO_JP_Gamelauncher.exe', 'launcher.exe'],
    args: '-dx11 -start=azurpromilia_launcher',
    label: '日服',
  },
];

/** 默认启动参数（所有区服相同，保留给不认识区服时的兜底） */
const DEFAULT_LAUNCH_ARGS = '-dx11 -start=azurpromilia_launcher';

/** 所有候选主程序名（去重） */
const GAME_EXE_NAMES = [...new Set(GAME_FOLDERS.flatMap(f => f.exes))];

/** 所有候选目录名 */
const GAME_DIR_NAMES = GAME_FOLDERS.map(f => f.dir);

/** 所有候选启动器名（去重） */
const LAUNCHER_EXE_NAMES = [...new Set(GAME_FOLDERS.flatMap(f => f.launchers || []))];

/**
 * 启动器进程名（不带 .exe），同样由 exe 名派生。
 *
 * 国服叫 launcher.exe，日服叫 AZUPRO_JP_Gamelauncher.exe，台服又是另一种。
 * 只查 "launcher" 一个名字的话，日服/台服的启动器开着也检不出来 ——
 * 用户照着提示以为关了，实际没关，游戏被启动器抢走，Mod 全不生效。
 */
const LAUNCHER_PROCESS_NAMES = [...new Set(LAUNCHER_EXE_NAMES.map(n => n.replace(/\.exe$/i, '')))];

/**
 * 进程名（不带 .exe），由候选 exe 名派生。
 *
 * 不能手写死：台服的 exe 名有好几种可能写法（AzurPromiliaTC.exe 等），
 * 手写列表一漏，进程检测就瞎了 —— 表现为「游戏明明在跑，程序说没跑」，
 * 于是热重载不发、启动前检查也拦不住，全都不报错地错下去。
 * 这里从 GAME_EXE_NAMES 自动派生，加新 exe 名时不用再改第二处。
 */
const GAME_PROCESS_NAMES = [...new Set(GAME_EXE_NAMES.map(n => n.replace(/\.exe$/i, '')))];

function launchProcesses() {
  const games = new Set(GAME_EXE_NAMES.map(name => name.toLowerCase()));
  const launchers = new Set(LAUNCHER_EXE_NAMES.map(name => name.toLowerCase()));
  const running = [];
  const openLaunchers = [];
  for (const process of require('./win32').listProcesses()) {
    const name = process.name.toLowerCase();
    if (games.has(name)) running.push(process);
    if (launchers.has(name)) openLaunchers.push(process);
  }
  return { running, launchers: openLaunchers };
}

function processLabels(processes) {
  return processes.map(({ name, pid }) => t('{0}（PID {1}）', name, pid)).join(', ');
}

function matchesGameProcess(pid, exe) {
  const image = require('./win32').processImage(pid);
  return !!image && path.isAbsolute(image) && samePath(image, exe);
}

function findGameProcess(exe, skipPid, parentPid = null) {
  for (const { pid, ppid } of require('./win32').findProcesses(path.basename(exe))) {
    if (pid !== skipPid && (parentPid === null || ppid === parentPid) && matchesGameProcess(pid, exe)) return pid;
  }
  return null;
}

/** 在目录 dir 下找一个存在的主程序，返回完整路径或 null */
function findGameExe(dir) {
  if (!dir) return null;
  const names = new Set([...(detectRegion(dir)?.exes || []), ...GAME_EXE_NAMES]);
  for (const name of names) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** 按游戏目录判断区服，失败返回 null */
function detectRegion(dir) {
  const base = path.basename(String(dir || '')).toLowerCase();
  return GAME_FOLDERS.find(f => f.dir.toLowerCase() === base) || null;
}

/** 取该游戏目录应使用的启动参数；认不出区服时用默认值 */
function launchArgsFor(dir) {
  const r = detectRegion(dir);
  return (r && r.args) || DEFAULT_LAUNCH_ARGS;
}

module.exports = {
  GAME_FOLDERS,
  GAME_EXE_NAMES,
  GAME_DIR_NAMES,
  GAME_PROCESS_NAMES,
  LAUNCHER_EXE_NAMES,
  LAUNCHER_PROCESS_NAMES,
  DEFAULT_LAUNCH_ARGS,
  findGameExe,
  launchProcesses,
  matchesGameProcess,
  findGameProcess,
  processLabels,
  detectRegion,
  launchArgsFor,
};
