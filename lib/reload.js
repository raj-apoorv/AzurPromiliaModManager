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

const { samePath } = require('./safe-path');
const VK_F10 = 0x79;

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
        if (n >= 1 && n <= 24) return { name: 'F' + n, vk: 0x70 + (n - 1) };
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
  const game = opts.game;
  const onProgress = opts.onProgress || (() => {});
  const matches = () => {
    const image = game && w32.processImage(game.pid);
    return !!image && samePath(image, game.exe);
  };
  if (!matches()) return { ok: false, detail: t('没有由管理器启动的已验证游戏进程') };

  const windows = w32.listWindows().filter(window => window.pid === game.pid);
  if (w32.foregroundPid() !== game.pid) {
    if (!windows.length || !w32.focusWindow(windows[0].hwnd)) {
      return { ok: false, detail: t('请将游戏窗口切到前台后重试') };
    }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  const key = getReloadKey(opts.engineDir);
  if (!matches() || w32.foregroundPid() !== game.pid) {
    return { ok: false, detail: t('游戏窗口已失去焦点，未发送按键') };
  }
  if (!w32.sendKeyInput(key.vk)) return { ok: false, detail: t('发送重载按键失败') };
  onProgress(t('已向游戏发送 {0}；仍未更新时请重启游戏。', key.name));
  return { ok: true, game, key: key.name };
}

module.exports = { reloadMods, getReloadKey };
