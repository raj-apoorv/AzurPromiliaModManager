'use strict';

const { t } = require('./i18n');

const fs = require('fs');
const path = require('path');

function isSafeName(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 &&
    !/[<>:"/\\|?*\u0000-\u001f]/u.test(value) && !/[. ]$/u.test(value) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:[ ]*\.|$)/iu.test(value);
}

function samePath(a, b) {
  return path.relative(a, b) === '';
}

function resolveInside(root, parts, { missing = false } = {}) {
  if (!Array.isArray(parts) || !parts.length || !parts.every(isSafeName)) {
    throw new Error(t('文件名或路径不安全'));
  }
  const absolute = path.resolve(root);
  if (!samePath(absolute, fs.realpathSync(absolute))) {
    throw new Error(t('根目录不能通过链接访问'));
  }
  let current = absolute;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) {
      if (missing) continue;
      throw new Error(t('文件不存在'));
    }
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1) ||
        !samePath(current, fs.realpathSync(current))) {
      throw new Error(t('不支持符号链接或目录联接'));
    }
  }
  return current;
}

function localFile(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) ||
      (process.platform === 'win32' && !/^[A-Za-z]:\\/.test(file))) {
    throw new Error(t('请选择本地磁盘上的文件'));
  }
  const absolute = path.resolve(file);
  const stat = fs.lstatSync(absolute);
  if (!stat.isFile() || stat.nlink !== 1 || !samePath(absolute, fs.realpathSync(absolute))) {
    throw new Error(t('请选择本地普通文件'));
  }
  return absolute;
}

function readSmallText(file, maxBytes = 512 * 1024) {
  const safe = localFile(file);
  const descriptor = fs.openSync(safe, 'r');
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size > maxBytes) throw new Error(t('文本文件过大或类型无效'));
    const data = Buffer.allocUnsafe(stat.size + 1);
    const length = fs.readSync(descriptor, data, 0, data.length, 0);
    if (length > maxBytes || length > stat.size) throw new Error(t('文本文件大小已更改'));
    return data.toString('utf8', 0, length);
  } finally {
    fs.closeSync(descriptor);
  }
}

module.exports = { isSafeName, samePath, resolveInside, localFile, readSmallText };
