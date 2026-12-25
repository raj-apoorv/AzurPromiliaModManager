'use strict';

/**
 * 直接启动 + 挂起注入（纯 JS / koffi）。
 *
 * 严格复刻工具箱 mod-launch.ps1 的 inject 分支（该分支作者注释称
 * "Same steps as the standalone package that was verified in game"）：
 *
 *   1. CreateProcessW(GameExe, "-dx11 -start=azurpromilia_launcher", CREATE_SUSPENDED)
 *   2. VirtualAllocEx → WriteProcessMemory 写入 DLL 全路径
 *   3. CreateRemoteThread(LoadLibraryW)
 *   4. 逐个注入 extraDlls（如 AzurLuaBootstrap.dll）
 *   5. ResumeThread
 *
 * 前置条件（工具箱会拦的几条，漏了就必然进不去游戏）：
 *   - 官方启动器必须完全退出（包括托盘）。它开着的时候会再拉一份不带 Mod 的游戏，
 *     而且直接启动那份会在 SDK 初始化阶段弹「请使用启动器启动游戏」。
 *   - 游戏不能已在运行。
 *   - 必须是管理员权限（工具箱用 Start-Process -Verb RunAs 自提权）。
 *   - 游戏要用 DX11（所以带 -dx11）。
 *
 * 注意：本模块不做任何 launcher 校验绕过——工具箱也不做。
 *       它只是直接启动，靠"启动器已退出 + 带 -dx11 -start=..."就能过。
 */

const fs = require('fs');
const { setTimeout: delay } = require('node:timers/promises');
const path = require('path');
const w32 = require('./win32');
const { t } = require('./i18n');
const { checkLoader } = require('./reload');

const {
  DEFAULT_LAUNCH_ARGS: GAME_LAUNCH_ARGS, GAME_PROCESS_NAMES, findGameExe, launchArgsFor,
  launchProcesses, processLabels, findGameProcess,
} = require('./regions');

/**
 * 启动前的体检。返回 { blockers: [...], warnings: [...] }。
 * 对应工具箱 gl() 里的那几条 bad/warn。
 */
async function preflight(gameDir, opts = {}) {
  const blockers = [];
  const warnings = [];

  const exe = opts.exe || findGameExe(gameDir);
  if (!exe || !fs.existsSync(exe)) {
    blockers.push({
      level: 'bad',
      title: t('找不到游戏主程序'),
      detail: exe || t('这个目录里没有游戏 exe，点顶部「选择游戏 exe」重选一次'),
    });
  }

  const dll = opts.dll;
  if (!dll || !fs.existsSync(dll)) {
    blockers.push({ level: 'bad', title: t('找不到 Mod 加载器'), detail: dll || t('未指定') });
  }

  // 已在运行
  const { running, launchers } = launchProcesses();
  if (running.length) {
    blockers.push({
      level: 'bad',
      title: t('游戏已在运行'),
      detail: t('{0}。请完全退出游戏，再从 Mod 管理器启动。', processLabels(running)),
    });
  }

  // 官方启动器开着（最关键的一条）
  if (launchers.length) {
    blockers.push({
      level: 'bad',
      title: t('官方启动器还开着'),
      detail: t('{0}。请从系统托盘完全退出官方启动器。', processLabels(launchers)),
      pids: launchers.map(p => p.pid),
    });
  }

  if (w32.isElevated()) {
    blockers.push({ level: 'bad', title: t('应用以管理员运行'), detail: t('请以普通用户身份重新打开管理器') });
  }

  // DX11 检查（上次日志）
  try {
    const playerLog = opts.unityLogDir && path.join(opts.unityLogDir, 'Player.log');
    if (playerLog && fs.existsSync(playerLog)) {
      const txt = fs.readFileSync(playerLog, { encoding: 'utf8' }).slice(0, 262144);
      const m = /Graphics API:\s*Direct3D\s*1?([12])/i.exec(txt) || /Version:\s*Direct3D\s*1([12])/i.exec(txt);
      if (m && m[1] === '2') {
        warnings.push({
          level: 'warn',
          title: t('上次游戏是用 DX12 运行的'),
          detail: t('Mod 只支持 DX11。启动会带 -dx11；若游戏仍走 DX12，Mod 不会显示。'),
        });
      }
    }
  } catch { /* ignore */ }

  return { blockers, warnings, exe, dll };
}

async function loadGameChild(pid, parentPid, opts, extraDlls, onProgress) {
  await opts.validateContinuation();
  const handle = w32.openVerifiedGameChild(pid, parentPid, opts.exe);
  if (!handle) throw new Error(t('无法确认 PID {0} 是本次启动的游戏子进程。', pid));

  try {
    if (!w32.processState(handle).alive) throw new Error(t('游戏子进程 PID {0} 已退出。', pid));
    const injection = { pid, main: null, extras: [] };
    const engineDir = path.dirname(opts.dll);
    if (checkLoader(pid, engineDir)) {
      injection.main = { base: w32.injectDllWithHandle(handle, opts.dll).baseHex };
    }
    for (const dll of extraDlls) {
      const file = path.basename(dll);
      try {
        injection.extras.push({ file, base: w32.injectDllWithHandle(handle, dll).baseHex });
      } catch (error) {
        injection.extras.push({ file, error: error.message });
        onProgress(t('! 附加模块 {0} 注入失败：{1}', file, error.message));
      }
    }

    if (!w32.processState(handle).alive) throw new Error(t('游戏子进程 PID {0} 已退出。', pid));
    const loaderProblem = checkLoader(pid, engineDir);
    if (loaderProblem) throw new Error(loaderProblem);
    return injection;
  } finally {
    w32.closeHandle(handle);
  }
}

/**
 * 直接启动并注入。
 *
 * @param {string} gameDir  游戏目录（含 AzurPromilia.exe）
 * @param {object} opts
 *   - dll        主 DLL 全路径（d3d11.dll）
 *   - extraDlls  附加 DLL（AzurLuaBootstrap.dll 等）
 *   - args       默认 '-dx11 -start=azurpromilia_launcher'
 *   - onProgress 进度回调 (msg) => void
 *   - verifyMs   启动后观察存活时长，默认 5000
 *   - skipPreflight 跳过体检（不建议）
 * @returns {Promise<object>}
 */
async function launchWithInject(gameDir, opts = {}) {
  const onProgress = opts.onProgress || (() => {});
  const extraDlls = (opts.extraDlls || []).filter(d => d && fs.existsSync(d));
  // 按区服取启动参数；三个区服目前相同，但保留分服扩展能力
  const args = opts.args == null ? launchArgsFor(gameDir) : opts.args;
  const verifyMs = opts.verifyMs == null ? 5000 : opts.verifyMs;

  const steps = [];
  const startedAt = Date.now();
  const mark = (step, extra) => steps.push({ step, t: Date.now() - startedAt, ...(extra || {}) });

  // 1) 体检
  if (!opts.skipPreflight) {
    const pf = await preflight(gameDir, opts);
    for (const w of pf.warnings) onProgress(t('! {0}：{1}', w.title, w.detail));
    if (pf.blockers.length) {
      const first = pf.blockers[0];
      const err = new Error(
        pf.blockers.map(b => t('· {0}：{1}', b.title, b.detail)).join('\n')
      );
      err.code = 'preflight';
      err.blockers = pf.blockers;
      err.blockerTitle = first.title;
      throw err;
    }
  }

  const exe = opts.exe;
  const dll = opts.dll;
  if (!exe) throw new Error(t('没有经过确认的游戏主程序'));

  // 2) 挂起创建
  onProgress(t('正在启动 {0}', path.basename(exe)));
  const p = w32.createProcess(exe, args, gameDir, { suspended: true });
  mark('create', { pid: p.pid, args });
  onProgress(t('✓ 已创建游戏进程（PID {0}，已挂起）', p.pid));

  let injectError = null;
  const injection = { pid: p.pid, main: null, extras: [] };

  try {
    // 3) 主 DLL
    const t1 = Date.now();
    try {
      const r = w32.injectDll(p.pid, dll);
      injection.main = { base: r.baseHex, ms: Date.now() - t1 };
      mark('inject-main', { ms: Date.now() - t1, base: r.baseHex });
      onProgress(t('✓ 主加载器已注入（基址 {0}，{1} ms）', r.baseHex, injection.main.ms));
    } catch (e) {
      injection.main = { error: e.message, code: e.code };
      mark('inject-main', { error: e.message });
      onProgress(t('✗ 主加载器注入失败：{0}', e.message));
      injectError = e;
    }

    // 4) 附加 DLL（即便主注入失败也尝试，工具箱是这么做的）
    for (const d of extraDlls) {
      const name = path.basename(d);
      try {
        const rb = w32.injectDll(p.pid, d);
        injection.extras.push({ file: name, base: rb.baseHex });
        mark('inject-extra', { file: name, base: rb.baseHex });
        onProgress(t('✓ 附加模块 {0} 已注入', name));
      } catch (e) {
        injection.extras.push({ file: name, error: e.message });
        mark('inject-extra', { file: name, error: e.message });
        onProgress(t('! 附加模块 {0} 注入失败：{1}', name, e.message));
      }
    }
  } finally {
    // 5) 恢复主线程（无论成败，否则游戏永远挂着）
    try {
      w32.resumeThread(p.hThread);
      mark('resumed');
      onProgress(t('✓ 已恢复主线程，游戏继续启动'));
    } catch { /* ignore */ }
    w32.closeHandle(p.hThread);
  }

  let processState;
  let otherGamePid = null;
  let childInjection = null;
  let continuationError = null;
  try {
    if (injectError) throw injectError;
    onProgress(t('观察 {0} ms，确认游戏没有立刻退出…', verifyMs));
    const deadline = Date.now() + verifyMs;
    processState = w32.processState(p.hProcess);
    while (processState.alive && Date.now() < deadline) {
      await delay(Math.min(200, Math.max(0, deadline - Date.now())));
      processState = w32.processState(p.hProcess);
    }

    if (!processState.alive) {
      otherGamePid = findGameProcess(exe, p.pid);
      if (processState.exitCode === 0 && opts.validateContinuation) {
        let childPid = findGameProcess(exe, p.pid, p.pid);
        while (childPid === null && Date.now() < deadline) {
          await delay(Math.min(200, Math.max(0, deadline - Date.now())));
          childPid = findGameProcess(exe, p.pid, p.pid);
        }
        if (childPid !== null) {
          otherGamePid = childPid;
          onProgress(t('游戏已在子进程 PID {0} 中继续运行，正在校验加载器。', childPid));
          try {
            childInjection = await loadGameChild(childPid, p.pid, opts, extraDlls, onProgress);
            onProgress(t('已在游戏进程 PID {0} 中确认 Mod 加载器。', childPid));
          } catch (error) {
            continuationError = error.message;
          }
        } else {
          otherGamePid = findGameProcess(exe, p.pid);
          if (otherGamePid !== null) {
            continuationError = t('PID {0} 不属于本次启动的游戏子进程。', otherGamePid);
          }
        }
      } else {
        while (otherGamePid === null && processState.exitCode === 0 && Date.now() < deadline) {
          await delay(Math.min(200, Math.max(0, deadline - Date.now())));
          otherGamePid = findGameProcess(exe, p.pid);
        }
      }
    }
  } finally {
    w32.closeHandle(p.hProcess);
  }

  let logFile = null;
  const logPath = path.join(path.dirname(dll), 'd3d11_log.txt');
  try {
    const log = fs.statSync(logPath, { throwIfNoEntry: false });
    if (log?.isFile() && log.mtimeMs >= startedAt) {
      logFile = { path: logPath, size: log.size, mtime: log.mtime.toISOString() };
      onProgress(t('本次启动已写入 d3d11_log.txt（{0} 字节）', log.size));
    }
  } catch { /* An unavailable optional log does not change the launch result. */ }

  const active = processState.alive || childInjection !== null;
  const result = {
    ok: active,
    pid: childInjection?.pid ?? p.pid,
    originalPid: p.pid,
    alive: active,
    otherGamePid,
    args,
    injection: childInjection || injection,
    logFile,
    steps,
    durationMs: Date.now() - startedAt,
  };

  if (!active) {
    const code = processState.exitCode;
    result.detail = code === null
      ? t('{0}（PID {1}）在启动时退出，无法读取 Windows 退出代码。', path.basename(exe), p.pid)
      : t('{0}（PID {1}）在启动时退出，Windows 退出代码为 {2}。', path.basename(exe),
          p.pid, '0x' + code.toString(16).toUpperCase().padStart(8, '0'));
    if (otherGamePid !== null) {
      result.detail += ' ' + t('同一游戏程序仍在运行（PID {0}），此进程的 Mod 加载状态尚未确认。', otherGamePid);
    }
    if (continuationError) result.detail += ' ' + continuationError;
  }

  return result;
}

/**
 * 向已经运行的游戏补注入。
 */
function injectIntoRunning(pid, dll, extraDlls = []) {
  if (!fs.existsSync(dll)) throw new Error(t('主 DLL 不存在: {0}', dll));
  const r = w32.injectDll(pid, dll);
  const extras = [];
  for (const d of extraDlls.filter(x => x && fs.existsSync(x))) {
    try {
      extras.push({ file: path.basename(d), base: w32.injectDll(pid, d).baseHex });
    } catch (e) {
      extras.push({ file: path.basename(d), error: e.message });
    }
  }
  return { pid, main: r.baseHex, extras };
}

module.exports = {
  launchWithInject,
  injectIntoRunning,
  preflight,
  GAME_LAUNCH_ARGS,
  GAME_PROCESS_NAMES,
};
