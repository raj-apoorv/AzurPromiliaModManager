'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { t } = require('./i18n');

const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;

function relativeFile(value) {
  if (typeof value !== 'string' || value.length > 1024) {
    throw new Error(t('请填写有效的游戏相对路径。'));
  }
  const parts = value.split(/[\\/]/);
  if (parts.some(part => !part || part.length > 255 || /[<>:"|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(part) ||
      /[. ]$/.test(part) || reserved.test(part))) {
    throw new Error(t('路径无效或不安全：{0}', value));
  }
  return parts.join('/');
}

// Use the same collision rules for packages prepared on any OS.
const pathKey = value => value.normalize('NFC').toLowerCase();

function inside(root, other) {
  const rel = path.relative(root, other);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

async function realDirectory(directory) {
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(t('无法使用链接或非普通目录：{0}', directory));
  }
  return fs.realpath(directory);
}

async function existingFile(root, relative) {
  const valid = relativeFile(relative);
  const parts = valid.split('/');
  let file = root;
  let stat;
  for (let i = 0; i < parts.length; i++) {
    file = path.join(file, parts[i]);
    stat = await fs.lstat(file);
    const correctType = i === parts.length - 1 ? stat.isFile() && stat.nlink === 1 : stat.isDirectory();
    if (stat.isSymbolicLink() || !correctType) {
      throw new Error(t('无法使用链接或非普通文件：{0}', valid));
    }
  }
  const actual = await fs.realpath(file);
  if (!inside(root, actual) || pathKey(path.relative(root, actual).split(path.sep).join('/')) !== pathKey(valid)) {
    throw new Error(t('路径无效或不安全：{0}', valid));
  }
  return { file: actual, stat };
}

module.exports = { relativeFile, realDirectory, existingFile, inside, pathKey };
