'use strict';

const fs = require('fs');
const path = require('path');
const { t } = require('./i18n');

const textLimit = 1024 * 1024;
const luaAccess = /\b(?:os\s*\.\s*execute|io\s*\.\s*(?:open|popen)|package\s*\.\s*loadlib|ffi\s*\.\s*(?:cdef|load)|loadfile|dofile)\b/;

function inspectIni(text, name) {
  if (text.includes('\0')) throw new Error(t('无法检查 Mod 的 INI 编码：{0}', name));

  for (const line of text.split(/\r\n|\r|\n/)) {
    const entry = line.replace(/;.*$/, '').trim();
    if (/^\[\s*Loader\s*\]$/i.test(entry)) {
      throw new Error(t('Mod 尝试设置加载器：{0}', name));
    }

    const match = /^(?:include(?:_recursive)?|filename|entry)\s*=\s*(.+)$/i.exec(entry) ||
      /^#\s*include\s*[<"]([^>"]+)[>"]$/i.exec(entry);
    if (!match) continue;
    const value = match[1].trim().replace(/^(['"])(.*)\1$/, '$2');
    if (path.win32.isAbsolute(value) || value.includes(':') ||
        /%[^%]+%/.test(value) || value.split(/[\\/]+/).some(part => part.trim() === '..')) {
      throw new Error(t('Mod 配置引用了外部路径：{0}', name));
    }
  }
}

async function inspectFile(file, parts, size) {
  const reportName = parts.join('/');
  const ext = path.extname(file).toLowerCase();
  const handle = await fs.promises.open(file, 'r');
  try {
    const header = Buffer.alloc(64);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead === header.length && header[0] === 0x4d && header[1] === 0x5a) {
      const offset = header.readUInt32LE(60);
      if (offset >= 64 && offset <= size - 4) {
        const signature = Buffer.alloc(4);
        await handle.read(signature, 0, signature.length, offset);
        if (signature.equals(Buffer.from([0x50, 0x45, 0, 0]))) {
          throw new Error(t('Mod 包含 Windows 二进制程序：{0}', reportName));
        }
      }
    }

    if (ext !== '.ini' && ext !== '.lua' && !['.hlsl', '.hlsli', '.fx'].includes(ext)) return { type: 'data' };
    // Keep text checks bounded even when an archive contains a huge script or INI.
    if (ext !== '.lua' && size > textLimit) throw new Error(t('Mod 的 INI 超过检查上限：{0}', reportName));
    const text = Buffer.alloc(Math.min(size, textLimit));
    const read = await handle.read(text, 0, text.length, 0);
    const source = text.subarray(0, read.bytesRead);
    const decoded = source[0] === 0xff && source[1] === 0xfe
      ? source.subarray(2).toString('utf16le')
      : source.toString('utf8').replace(/^\uFEFF/, '');
    if (ext === '.lua') return { type: 'lua', access: luaAccess.test(decoded) };
    inspectIni(decoded, reportName);
    return { type: ext === '.ini' ? 'ini' : 'data' };
  } finally {
    await handle.close();
  }
}

function reviewSummary(review) {
  if (review.problem) return review.problem;
  const summary = t('检查了 {0} 个文件，发现 {1} 个 INI 和 {2} 个 Lua 脚本。', review.files, review.ini, review.lua);
  return review.luaAccess
    ? summary + ' ' + t('Lua 脚本引用了文件访问或命令执行相关 API。')
    : summary;
}

module.exports = { inspectFile, reviewSummary };
