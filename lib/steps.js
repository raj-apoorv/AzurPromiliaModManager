'use strict';

/**
 * 启动分步诊断。
 *
 * 把启动过程拆成明确的阶段，每步给出：状态、说明、失败时怎么解决。
 * 目的是让用户（和排查问题的我）一眼看出卡在哪。
 */

const fs = require('fs');
const path = require('path');

const w32 = require('./win32');
const { t } = require('./i18n');

const STEP = {
  OK: 'ok',
  WARN: 'warn',
  FAIL: 'fail',
  SKIP: 'skip',
};

function step(id, name, status, detail, fix) {
  return { id, name, status, detail: detail || '', fix: fix || '' };
}

/**
 * 收集启动前的分步状态。
 *
 * @param {string} gameDir
 * @param {object} opts
 *   - dll          主加载器路径
 *   - useAzurLua   是否要注入 AzurLua
 *   - settings     用户设置
 * @returns {Promise<{steps:Array, canStart:boolean, firstFail:object|null}>}
 */
async function collectSteps(gameDir, opts = {}) {
  const steps = [];
  const S = opts.settings || {};

  // ── 1. 游戏 exe ─────────────────────────
  const exe = require('./regions').findGameExe(gameDir);
  if (fs.existsSync(exe)) {
    steps.push(step('gameExe', t('游戏主程序'), STEP.OK, path.basename(exe)));
  } else {
    steps.push(step('gameExe', t('游戏主程序'), STEP.FAIL,
      t('这个目录里找不到游戏 exe'),
      t('在顶部点「选择游戏 exe」，直接选中游戏主程序 .exe 文件')));
  }

  // ── 2. 加载器引擎 ───────────────────────
  const dll = opts.dll;
  if (dll && fs.existsSync(dll)) {
    const size = fs.statSync(dll).size;
    steps.push(step('loader', t('Mod 加载器'), STEP.OK,
      t('{0}（{1} MB）', path.basename(dll), (size / 1048576).toFixed(1))));
  } else {
    steps.push(step('loader', t('Mod 加载器'), STEP.FAIL,
      t('找不到 {0}', dll || 'd3d11.dll'),
      t('engine 目录不完整，重装或把 d3d11.dll 放回 bundle\\engine\\')));
  }

  // ── 3. AzurLua（按需）────────────────────
  if (opts.useAzurLua) {
    const boot = require('./core').findAzurLuaBootstrap(gameDir);
    if (boot) {
      steps.push(step('azurlua', t('AzurLua 运行时'), STEP.OK, t('将一并注入')));
    } else {
      steps.push(step('azurlua', t('AzurLua 运行时'), STEP.FAIL,
        t('缺少 AzurLuaBootstrap.dll'),
        t('在设置里关闭「默认加载 AzurLua」，或把该文件放回 engine\\AzurLua\\')));
    }
  } else {
    const hasLuaMod = false;
    steps.push(step('azurlua', t('AzurLua 运行时'), STEP.SKIP, t('本次不加载')));
  }

  // ── 4. 游戏是否已在运行 ──────────────────
  const running = require('./regions').GAME_PROCESS_NAMES.flatMap(n => w32.findProcesses(n));
  if (running.length === 0) {
    steps.push(step('running', t('游戏未运行'), STEP.OK, ''));
  } else {
    steps.push(step('running', t('游戏未运行'), STEP.FAIL,
      t('游戏正在运行（PID {0}）', running.map(p => p.pid).join(', ')),
      t('Mod 只能在启动时注入，请先完全退出游戏')));
  }

  // ── 5. 官方启动器 ───────────────────────
  //    各区服启动器名字不同，用 regions 里的派生列表，别写死 'launcher'
  const launchers = require('./regions').LAUNCHER_PROCESS_NAMES
    .flatMap(n => w32.findProcesses(n));
  if (launchers.length === 0) {
    steps.push(step('launcher', t('官方启动器已退出'), STEP.OK, ''));
  } else {
    steps.push(step('launcher', t('官方启动器已退出'), STEP.FAIL,
      t('还在运行（PID {0}）', launchers.map(p => p.pid).join(', ')),
      t('请在系统托盘里右键退出官方启动器，否则它会抢走游戏进程')));
  }

  // ── 6. 游戏目录有无外来 DLL ──────────────
  try {
    const health = await require('./core').inspectGameDir(gameDir);
    if (health.state === 'clean') {
      steps.push(step('gameDir', t('游戏目录'), STEP.OK, t('没有外来 DLL')));
    } else if (health.state === 'missing') {
      // 选错目录了：这里说清楚，别让用户以为是被什么 DLL 挡了
      steps.push(step('gameDir', t('游戏目录'), STEP.FAIL,
        health.details[0] || t('这个目录里没有游戏主程序'),
        t('点顶部「选择游戏 exe」，选到真正的游戏主程序上')));
    } else if (health.state === 'blocked') {
      const names = health.found.map(f => f.name).join(t('、'));
      steps.push(step('gameDir', t('游戏目录'), S.autoCleanGameDir ? STEP.WARN : STEP.FAIL,
        t('发现 {0}', names),
        S.autoCleanGameDir ? t('已开启自动清理，启动时会移走') : t('点下方「清理」按钮移走这些文件')));
    } else {
      steps.push(step('gameDir', t('游戏目录'), STEP.WARN,
        t('有第三方代理：{0}', health.foreign.join(t('、'))),
        t('如果不是你有意装的，建议清掉')));
    }
  } catch {
    steps.push(step('gameDir', t('游戏目录'), STEP.WARN, t('无法检查')));
  }

  // ── 7. 管理员权限 ───────────────────────
  if (w32.isElevated()) {
    steps.push(step('admin', t('管理员权限'), STEP.OK, t('已提权')));
  } else {
    steps.push(step('admin', t('管理员权限'), STEP.WARN,
      t('当前不是管理员，注入时会请求提权'),
      t('请在 UAC 弹窗里选「是」；如果不想每次都弹，可用管理员身份运行 start.bat')));
  }

  // ── 8. 上次是不是 DX12 ──────────────────
  try {
    const logDir = path.join(
      process.env.USERPROFILE || '', 'AppData', 'LocalLow', 'manjuu', 'AzurPromilia'
    );
    const plog = path.join(logDir, 'Player.log');
    if (fs.existsSync(plog)) {
      const txt = fs.readFileSync(plog, 'utf8').slice(0, 262144);
      const m = /Graphics API:\s*Direct3D\s*1?([12])/i.exec(txt);
      if (m && m[1] === '2') {
        steps.push(step('dx', t('图形接口'), STEP.WARN,
          t('上次用的是 DX12'),
          t('Mod 只支持 DX11。启动会带 -dx11，但也要确认游戏设置里没选 DX12')));
      } else if (m && m[1] === '1') {
        steps.push(step('dx', t('图形接口'), STEP.OK, t('上次用的是 DX11')));
      }
    }
  } catch { /* ignore */ }

  const fails = steps.filter(s => s.status === STEP.FAIL);
  return {
    steps,
    canStart: fails.length === 0,
    firstFail: fails[0] || null,
  };
}

/**
 * 把步骤列表转成给人看的多行文本。
 */
function formatSteps(result) {
  const ICON = { ok: '✓', warn: '!', fail: '✗', skip: '-' };
  const lines = [];
  for (const s of result.steps) {
    const mark = ICON[s.status] || '·';
    const tail = s.detail ? '  ' + s.detail : '';
    lines.push(`${mark} ${s.name}${tail}`);
  }
  if (result.firstFail) {
    lines.push('');
    lines.push(t('卡在：{0}', result.firstFail.name));
    if (result.firstFail.fix) lines.push(t('做法：{0}', result.firstFail.fix));
  }
  return lines.join('\n');
}

module.exports = { STEP, collectSteps, formatSteps };
