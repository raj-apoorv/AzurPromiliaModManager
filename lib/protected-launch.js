'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { t } = require('./i18n');
const { localFile, resolveInside } = require('./safe-path');
const { verifyGame, sha256 } = require('./launch-trust');

const helperName = 'AzurModLaunch.exe';
const pidMarker = 0x40000000;

async function launchProtected(selection, { useAzurLua, onProgress = () => {} } = {}) {
  const w32 = require('./win32');
  if (w32.isElevated()) throw new Error(t('请以普通用户权限运行 Mod 管理器'));
  const exe = await verifyGame(selection);
  if (path.basename(exe).toLowerCase() !== 'azurpromiliajp.exe') {
    throw new Error(t('管理员启动助手仅支持 AzurPromiliaJP.exe。'));
  }

  const programFiles = w32.programFilesDir();
  const companion = path.join(programFiles, 'AzurModCompanion');
  if (!fs.existsSync(path.join(companion, helperName))) {
    throw new Error(t('请先将启动助手和配套文件放入 Program Files 中的 AzurModCompanion 文件夹。'));
  }
  const helper = localFile(resolveInside(programFiles, ['AzurModCompanion', helperName]));
  const manifestPath = path.join(__dirname, 'protected-companion.json');
  if (!fs.existsSync(manifestPath)) throw new Error(t('此版本缺少管理员启动助手校验信息。'));
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  const lease = w32.openExecutableReadLease(helper);
  try {
    if (!/^[a-f0-9]{64}$/.test(manifest.sha256 || '') || await sha256(helper) !== manifest.sha256) {
      throw new Error(t('管理员启动助手与此版本不匹配。'));
    }
    onProgress(t('正在等待 Windows 确认管理员启动…'));
    const variant = useAzurLua === true ? 'lua' : 'visual';
    const status = await new Promise((resolve, reject) => {
      const child = spawn(helper, ['--request', exe, selection.sha256, variant], {
        cwd: companion,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (status === 4) return { ok: false, error: t('已取消启动') };
    if (status === 5) throw new Error(t('请将管理员启动助手放在受保护的 Program Files 文件夹中。'));
    if (!(status > pidMarker && status < 0x80000000)) {
      throw new Error(t('管理员启动未完成，请查看启动助手的提示。'));
    }
    const pid = status - pidMarker;
    onProgress(t('管理员启动助手已恢复游戏进程 PID {0}。', pid));
    return { ok: true, alive: true, pid, engineDir: path.join(companion, 'bundle', 'engine') };
  } finally {
    w32.closeHandle(lease);
  }
}

module.exports = { launchProtected };
