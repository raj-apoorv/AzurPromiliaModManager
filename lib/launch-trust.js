'use strict';

const { t } = require('./i18n');

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { localFile, resolveInside } = require('./safe-path');
const { GAME_EXE_NAMES } = require('./regions');

const engineHashes = {
  'd3d11.dll': '7d8b4bcba846a1883758a085c5e1190dcc1f6235bdb9d557b03adfcd703f9764',
  '3dmloader.dll': '21a2023095a76c9f4cc8dd4648287ebd86febf72aafc1081b6e9799f9388c674',
  'AzurLua/AzurLuaBootstrap.dll': 'd77c0f20009d9dfdfe2c087ef5a0a3581276ca5ef22cd79bf7a8ceff20e10aac',
  'AzurLua/AzurLuaHost.dll': '711b55888ca6fe70a96b29b60d959efe54b9ca73452044d5feb46b0480a9de68',
  'AzurLua/runtime/bootstrap.lua': '4520e28a710daca12e89996acd17a62912f8c3c0a610860a618c9f8b11fbf633',
};

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function identifyGame(file) {
  const exe = localFile(file);
  if (!GAME_EXE_NAMES.some(name => name.toLowerCase() === path.basename(exe).toLowerCase())) {
    throw new Error(t('请选择受支持的游戏主程序'));
  }
  return { exe, sha256: await sha256(exe) };
}

async function verifyGame(selection) {
  if (!selection || !selection.exe || !selection.sha256) {
    throw new Error(t('请先通过文件选择器明确选择游戏主程序'));
  }
  const current = await identifyGame(selection.exe);
  if (current.sha256 !== selection.sha256) {
    throw new Error(t('游戏主程序已更改，请在验证游戏更新后重新选择'));
  }
  return current.exe;
}

async function verifyEngine(root, useLua) {
  for (const [name, expected] of Object.entries(engineHashes)) {
    if (!useLua && name.startsWith('AzurLua/')) continue;
    const file = localFile(resolveInside(root, name.split('/')));
    if (await sha256(file) !== expected) throw new Error(t('内置引擎文件校验失败：{0}', name));
  }
}

module.exports = { identifyGame, verifyGame, verifyEngine, sha256 };
