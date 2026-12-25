'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { t } = require('./i18n');
const { localFile, resolveInside } = require('./safe-path');
const { verifyGame, sha256 } = require('./launch-trust');

const pidMarker = 0x40000000;
const helperName = 'AzurPortableLaunch.exe';

function isJpLaunch(exe) {
  return path.basename(exe).toLowerCase() === 'azurpromiliajp.exe';
}

async function launchPortable(selection, { useAzurLua, onProgress }) {
  const exe = await verifyGame(selection);
  const { app } = require('electron');
  if (!app.isPackaged || !isJpLaunch(exe)) throw new Error(t('请使用发行版启动日服游戏。'));

  const root = path.dirname(process.execPath);
  const helper = localFile(resolveInside(root, [helperName]));
  const w32 = require('./win32');
  const manifestFile = path.join(__dirname, 'portable-launch-integrity.json');
  if (!fs.existsSync(manifestFile)) throw new Error(t('此版本缺少便携启动助手校验信息。'));
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));

  const lease = w32.openExecutableReadLease(helper);
  try {
    if (!/^[a-f0-9]{64}$/.test(manifest.sha256 || '') || await sha256(helper) !== manifest.sha256) {
      throw new Error(t('便携启动助手与此版本不匹配。'));
    }
    onProgress(t('正在等待 Windows 确认管理员启动…'));
    const variant = useAzurLua ? 'lua' : 'visual';
    const status = await new Promise((resolve, reject) => {
      const child = spawn(helper, ['--request', exe, selection.sha256, variant], {
        cwd: root, stdio: 'ignore', windowsHide: true,
      });
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (status === 4) return { ok: false, error: t('已取消启动') };
    if (!(status > pidMarker && status < 0x80000000)) {
      throw new Error(t('日服启动未完成，请查看启动助手的提示。'));
    }
    const pid = status - pidMarker;
    onProgress(t('管理员启动助手已恢复游戏进程 PID {0}。', pid));
    return { ok: true, alive: true, pid };
  } finally {
    w32.closeHandle(lease);
  }
}

module.exports = { isJpLaunch, launchPortable };
