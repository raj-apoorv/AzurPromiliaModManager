'use strict';

/**
 * Mod 热重载。
 *
 * 两条路径：
 *   1. 3DMigoto：给游戏窗口发 F10（d3dx.ini 里 reload_config / reload_fixes 绑的键）
 *      游戏内会重新读 ini 和 Mods 目录，不用重启。
 *   2. AzurLua：没有对外热重载接口，只能提示用户重启游戏。
 *
 * 仅向已确认加载内置加载器的前台游戏窗口发送按键。
 */

const path = require('path');
const { t } = require('./i18n');
const fs = require('fs');
const w32 = require('./win32');

const { samePath } = require('./safe-path');
const { findGameProcess, matchesGameProcess } = require('./regions');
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

function checkLoader(pid, engineDir) {
  const modules = w32.listModules(pid);
  if (!modules) return t('无法确认 PID {0} 是否加载了 Mod 加载器。', pid);
  const loader = path.join(engineDir, 'd3d11.dll');
  if (!modules.some(file => path.isAbsolute(file) && samePath(file, loader))) {
    return t('游戏正在运行（PID {0}），但未加载内置 Mod 加载器，无法重载。', pid);
  }
  return null;
}

/**
 * Send the configured reload key to the selected game's verified loader.
 */
async function reloadMods({ game, engineDir }) {
  if (!game) return { ok: false, detail: t('本次打开管理器后尚未使用带 Mod 的方式启动所选游戏。') };

  const { exe } = game;
  const pid = game.pid && matchesGameProcess(game.pid, exe)
    ? game.pid : findGameProcess(exe, game.pid);
  if (pid === null) return { ok: false, detail: t('所选游戏没有正在运行的已验证进程。') };

  let problem = checkLoader(pid, engineDir);
  if (problem) return { ok: false, detail: problem };

  if (w32.foregroundPid() !== pid) {
    const window = w32.listWindows().find(window => window.pid === pid);
    if (!window || !w32.focusWindow(window.hwnd)) {
      return { ok: false, detail: t('请将游戏窗口切到前台后重试') };
    }
    await new Promise(resolve => setTimeout(resolve, 150));
    problem = checkLoader(pid, engineDir);
    if (problem) return { ok: false, detail: problem };
  }

  const key = getReloadKey(engineDir);
  if (!matchesGameProcess(pid, exe) || w32.foregroundPid() !== pid) {
    return { ok: false, detail: t('游戏窗口已失去焦点，未发送按键') };
  }
  if (!w32.sendKeyInput(key.vk)) return { ok: false, detail: t('发送重载按键失败') };

  return {
    ok: true,
    game: { pid, exe },
    key: key.name,
    detail: t('已向游戏进程 PID {0} 发送重载按键 {1}。', pid, key.name),
  };
}

module.exports = { reloadMods, getReloadKey, checkLoader };
