'use strict';

/**
 * Mod 热重载。
 *
 * 两条路径：
 *   1. 3DMigoto：给游戏窗口发 F10（d3dx.ini 里 reload_config / reload_fixes 绑的键）
 *      游戏内会重新读 ini 和 Mods 目录，不用重启。
 *   2. AzurLua：没有对外热重载接口，只能提示用户重启游戏。
 *
 * 发按键用 PostMessage 投递到游戏窗口，不抢焦点、不模拟全局键盘。
 */

const path = require('path');
const { t } = require('./i18n');
const fs = require('fs');
const w32 = require('./win32');

const GAME_NAMES = require('./regions').GAME_PROCESS_NAMES;
const VK_F10 = 0x79;

/** 当前在跑的游戏进程 */
function findGame() {
  for (const name of GAME_NAMES) {
    const list = w32.findProcesses(name);
    if (list.length) return list[0];
  }
  return null;
}

/**
 * 从 d3dx.ini 里读出 reload 绑定的是哪个键。
 * 默认 F10（我们的配置里 reload_fixes / reload_config 都是 VK_F10）。
 */
function getReloadKey(engineDir) {
  const ini = path.join(engineDir, 'd3dx.ini');
  if (!fs.existsSync(ini)) return { name: 'F10', vk: VK_F10 };

  try {
    const txt = fs.readFileSync(ini, 'utf8');
    // 找 [Hunting] 或其他段里的 reload_config / reload_fixes
    for (const line of txt.split(/\r?\n/)) {
      const t = line.trim();
      if (!/^(reload_config|reload_fixes)\s*=/i.test(t)) continue;
      const val = t.split('=')[1] || '';
      // 形如 no_modifiers VK_F10
      const m = /VK_F(\d{1,2})/i.exec(val);
      if (m) {
        const n = parseInt(m[1], 10);
        return { name: 'F' + n, vk: 0x70 + (n - 1) };
      }
      if (/VK_/i.test(val)) {
        return { name: val.trim(), vk: VK_F10 };
      }
    }
  } catch { /* ignore */ }
  return { name: 'F10', vk: VK_F10 };
}

/**
 * 触发重载。
 *
 * @param {object} opts
 *   - engineDir  引擎目录（读 d3dx.ini 用）
 *   - onProgress 进度回调
 * @returns {{ok:boolean, game:object|null, key:string, detail:string}}
 */
async function reloadMods(opts = {}) {
  const onProgress = opts.onProgress || (() => {});
  const game = findGame();

  if (!game) {
    return {
      ok: false,
      game: null,
      key: '',
      detail: t('游戏没有在运行。启动游戏后才能热重载 Mod。'),
    };
  }

  const key = getReloadKey(opts.engineDir);
  onProgress(t('向游戏窗口发送 {0}…', key.name));

  // 先让游戏窗口拿到焦点。SendInput 是往系统输入队列塞事件，
  // 只有前台窗口才会收到——所以必须先激活。
  let focused = false;
  try {
    const wins = w32.listWindows().filter(w => w.pid === game.pid);
    if (wins.length) {
      const target = wins.find(w => /AzurPromilia|蓝色星原/i.test(w.title)) || wins[0];
      focused = w32.focusWindow(target.hwnd);
    }
  } catch { /* ignore */ }

  if (focused) {
    // 等窗口真正激活
    await new Promise(r => setTimeout(r, 250));
  }

  // SendInput 而不是 PostMessage：Unity 读 Raw Input，不认窗口消息。
  //
  // 用 Ctrl+Alt+F10（wipe_user_config）而不是 F10：
  // F10 的 reload_config 只重建规则表，已经应用到 GPU 的替换不会撤销，
  // 所以禁用 Mod 后模型照样在。wipe_user_config 会连用户状态一起清掉，
  // 强制所有 Mod 重新加载，禁用的才会真正消失。
  const sent = w32.sendCombo(key.vk, { ctrl: true, alt: true });

  if (!sent) {
    return {
      ok: false,
      game,
      key: 'Ctrl+Alt+' + key.name,
      detail: t('发送按键失败。可能是权限问题——试试用管理员身份运行管理器。'),
    };
  }

  onProgress(t('✓ 已发送 Ctrl+Alt+{0}（彻底重载）', key.name));

  return {
    ok: true,
    game,
    key: 'Ctrl+Alt+' + key.name,
    focused,
    detail: focused
      ? t('已发送 Ctrl+Alt+{0}，所有 Mod 已重新加载。', key.name)
      : t('已发送 Ctrl+Alt+{0}，但没能把游戏窗口切到前台。如果 Mod 没更新，手动点一下游戏窗口再试。', key.name),
  };
}

module.exports = { reloadMods, findGame, getReloadKey };
