'use strict';

/**
 * 压缩包解压。
 *
 * Windows 没有统一的三方解压 API，只能借外部工具：
 *   .zip → 系统自带 tar.exe（Win10 1803+ 都有），失败再退 7-Zip
 *   .rar → WinRAR 的 UnRAR.exe，或 7-Zip
 *   .7z  → 只有 7-Zip
 *
 * 工具不存在时给明确提示，而不是假装支持。
 */

const fs = require('fs');
const path = require('path');
const i18n = require('./i18n');
const { execFile } = require('child_process');

// 常见安装位置
const SEVEN_ZIP_PATHS = [
  'C:\\Program Files\\7-Zip\\7z.exe',
  'C:\\Program Files (x86)\\7-Zip\\7z.exe',
];

const UNRAR_PATHS = [
  'C:\\Program Files\\WinRAR\\UnRAR.exe',
  'C:\\Program Files (x86)\\WinRAR\\UnRAR.exe',
];

function firstExisting(list) {
  for (const p of list) {
    try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  return null;
}

let _cache = null;

/** 探测可用工具（结果缓存，进程内只查一次） */
function tools() {
  if (_cache) return _cache;
  _cache = {
    sevenZip: firstExisting(SEVEN_ZIP_PATHS),
    unrar: firstExisting(UNRAR_PATHS),
  };
  return _cache;
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, {
      windowsHide: true,
      timeout: opts.timeout || 300000,
      maxBuffer: 4 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || err.message || '').toString().trim().slice(0, 300);
        reject(new Error(msg || i18n.t('解压进程失败')));
      } else {
        resolve(stdout);
      }
    });
  });
}

async function extractZip(file, destDir) {
  fs.mkdirSync(destDir, { recursive: true });

  // 优先系统自带的 tar.exe
  try {
    await run('tar.exe', ['-xf', file, '-C', destDir]);
    return 'tar';
  } catch (e1) {
    const t = tools();
    if (t.sevenZip) {
      await run(t.sevenZip, ['x', '-y', '-o' + destDir, file]);
      return '7z';
    }
    throw new Error(i18n.t('zip 解压失败：{0}', e1.message));
  }
}

async function extractRar(file, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const t = tools();

  if (t.unrar) {
    // x = 保留目录结构，-o+ = 覆盖，-idq = 静默
    await run(t.unrar, ['x', '-o+', '-idq', file, destDir + path.sep]);
    return 'unrar';
  }
  if (t.sevenZip) {
    await run(t.sevenZip, ['x', '-y', '-o' + destDir, file]);
    return '7z';
  }
  throw new Error(i18n.t('解压 rar 需要安装 WinRAR 或 7-Zip，当前都没找到'));
}

async function extract7z(file, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const t = tools();

  if (t.sevenZip) {
    await run(t.sevenZip, ['x', '-y', '-o' + destDir, file]);
    return '7z';
  }
  throw new Error(i18n.t('解压 7z 需要安装 7-Zip，当前没找到'));
}

const ARCHIVE_EXTS = ['.zip', '.rar', '.7z'];

function isArchive(file) {
  return ARCHIVE_EXTS.includes(path.extname(file).toLowerCase());
}

/**
 * 解压任意支持的压缩包。
 * @returns {Promise<string>} 用了哪个工具
 */
async function extractArchive(file, destDir) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.zip') return await extractZip(file, destDir);
  if (ext === '.rar') return await extractRar(file, destDir);
  if (ext === '.7z') return await extract7z(file, destDir);
  throw new Error(i18n.t('不支持的压缩格式：{0}', ext));
}

/** 当前环境实际能解压哪些格式 */
function supportedExts() {
  const t = tools();
  const out = ['.zip'];                       // tar.exe 是系统自带
  if (t.unrar || t.sevenZip) out.push('.rar');
  if (t.sevenZip) out.push('.7z');
  return out;
}

module.exports = {
  extractArchive,
  supportedExts,
  isArchive,
  tools,
  ARCHIVE_EXTS,
};
