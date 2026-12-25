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
const path = require('path');
const w32 = require('./win32');
const { t } = require('./i18n');

const { DEFAULT_LAUNCH_ARGS, launchArgsFor } = require('./regions');
const GAME_LAUNCH_ARGS = DEFAULT_LAUNCH_ARGS;

const GAME_PROCESS_NAMES = require('./regions').GAME_PROCESS_NAMES;
const LAUNCHER_PROCESS_NAMES = require('./regions').LAUNCHER_PROCESS_NAMES;

/**
 * 启动前的体检。返回 { blockers: [...], warnings: [...] }。
 * 对应工具箱 gl() 里的那几条 bad/warn。
 */
async function preflight(gameDir, opts = {}) {
  const blockers = [];
  const warnings = [];

  const exe = require('./regions').findGameExe(gameDir);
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
  const running = GAME_PROCESS_NAMES.flatMap(n => w32.findProcesses(n));
  if (running.length) {
    blockers.push({
      level: 'bad',
      title: t('游戏已经在运行'),
      detail: t('Mod 只能在游戏启动时注入。请先完全退出游戏（PID {0}）。', running.map(p => p.pid).join(', ')),
    });
  }

  // 官方启动器开着（最关键的一条）
  const launchers = LAUNCHER_PROCESS_NAMES.flatMap(n => w32.findProcesses(n));
  if (launchers.length) {
    blockers.push({
      level: 'bad',
      title: t('官方启动器还开着'),
      detail: t('Mod 启动是直接启动游戏。启动器开着时它会再拉一份不带 Mod 的游戏，' +
              '而且直接启动那份会弹「请使用启动器启动游戏」。请先在托盘里完全退出官方启动器。'),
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
  onProgress(t('启动游戏：{0} {1}', exe, args));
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

  if (injectError) {
    // 注入失败但游戏挂起未恢复过 → 已恢复，让它自己跑完报错
    w32.closeHandle(p.hProcess);
    throw injectError;
  }

  // 6) 观察存活
  onProgress(t('观察 {0} ms，确认游戏没有立刻退出…', verifyMs));
  const deadline = Date.now() + verifyMs;
  let aliveAtEnd = true;
  while (Date.now() < deadline) {
    if (!w32.isAlive(p.pid)) { aliveAtEnd = false; break; }
    await new Promise(r => setTimeout(r, 200));
  }
  if (aliveAtEnd) aliveAtEnd = w32.isAlive(p.pid);

  w32.closeHandle(p.hProcess);

  // 7) 检查 loader 是否真的映射进去了（看 d3d11_log.txt 有没有刷新）
  let logFile = null;
  const candidates = [
    path.join(gameDir, 'd3d11_log.txt'),
    path.join(process.cwd(), 'd3d11_log.txt'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      const st = fs.statSync(c);
      if (Date.now() - st.mtimeMs < 60000) {
        logFile = { path: c, size: st.size, mtime: st.mtime.toISOString() };
        break;
      }
    }
  }

  const result = {
    ok: aliveAtEnd,
    pid: p.pid,
    alive: aliveAtEnd,
    args,
    injection,
    logFile,
    steps,
    durationMs: Date.now() - startedAt,
  };

  if (!aliveAtEnd) {
    result.detail =
      t('游戏在启动后 {0} ms 内退出。常见原因：' +
        '① 官方启动器还在托盘里没退出；② ACE 驱动处于 Running；③ 上次异常关闭后短时间内重启被拦。', verifyMs);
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
