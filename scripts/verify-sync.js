'use strict';

// 全面核对 github 目录的五类产物：
//   1. 同步产物（github 根目录的版本说明）
//   2. 源代码（source/）
//   3. 打包后的程序（release/AzurModManager-0.1.3/）
//   4. 打包后的压缩包（release/AzurModManager-0.1.3.zip）
//   5. 0.1.3 更新文件（0.1.3.md）
//
// 每项都跟 D 盘源做交叉验证。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const D = 'D:\\AzurModManager';
const G = 'C:\\Users\\hzh12\\Desktop\\github';

let pass = 0, fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass++; console.log(`  [OK]   ${label}${extra ? '  ' + extra : ''}`); }
  else { fail++; console.log(`  [FAIL] ${label}${extra ? '  ' + extra : ''}`); }
};

const hash = (p) => {
  try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
  catch { return null; }
};
const same = (a, b) => {
  const ha = hash(a), hb = hash(b);
  return ha && hb && ha === hb;
};

// ── 1. 同步产物：版本说明 md ──
console.log('\n【1】同步产物（github 根目录版本说明）');
for (const n of ['0.1.2.md', '0.1.3.md']) {
  const gp = path.join(G, n);
  const dp = path.join(D, n);
  ok(fs.existsSync(gp), `github\\${n} 存在`);
  if (fs.existsSync(gp) && fs.existsSync(dp)) {
    ok(same(gp, dp), `  ${n} 与 D 盘一致`, `${fs.statSync(gp).size} B`);
  }
}
ok(!fs.existsSync(path.join(G, '0.1.4.md')), '没有误留的 0.1.4.md');

// ── 2. 源代码 ──
console.log('\n【2】源代码（source/）');
const S = path.join(G, 'source');
const required = [
  'main.js', 'preload.js', 'package.json', 'package-lock.json',
  'README.md', 'LICENSE', 'THIRD-PARTY-NOTICES.md', '.gitignore', '0.1.3.md',
];
for (const n of required) {
  ok(fs.existsSync(path.join(S, n)), `source\\${n}`);
}
// 关键源码与 D 盘一致
for (const n of ['main.js', 'preload.js', 'package.json', 'README.md', 'THIRD-PARTY-NOTICES.md', '0.1.3.md']) {
  const a = path.join(D, n), b = path.join(S, n);
  if (fs.existsSync(a) && fs.existsSync(b)) ok(same(a, b), `  ${n} 与 D 盘一致`);
}
// lib 全部一致
const libD = path.join(D, 'lib');
const libS = path.join(S, 'lib');
const libFiles = fs.readdirSync(libD).filter(f => f.endsWith('.js'));
let libMismatch = [];
for (const f of libFiles) {
  const a = path.join(libD, f), b = path.join(libS, f);
  if (!fs.existsSync(b) || !same(a, b)) libMismatch.push(f);
}
ok(libMismatch.length === 0, `lib/ ${libFiles.length} 个文件全部一致`, libMismatch.length ? '不一致: ' + libMismatch.join(',') : '');
// bundle engine
const engS = path.join(S, 'bundle', 'engine');
const engRequired = ['d3d11.dll', '3dmloader.dll', 'd3dx.ini'];
for (const f of engRequired) ok(fs.existsSync(path.join(engS, f)), `source\\bundle\\engine\\${f}`);
ok(!fs.existsSync(path.join(engS, 'd3dcompiler_47.dll')), 'source 里没有 d3dcompiler_47.dll（已排除）');
ok(!fs.existsSync(path.join(engS, 'Mods')), 'source 里没有 Mods（用户数据）');
ok(!fs.existsSync(path.join(S, 'node_modules')), 'source 里没有 node_modules');

// ── 3. 打包后的程序 ──
console.log('\n【3】打包后的程序（release/AzurModManager-0.1.3/）');
const R = path.join(G, 'release', 'AzurModManager-0.1.3');
ok(fs.existsSync(R), '目录存在');
const exe = path.join(R, 'AzurModManager.exe');
ok(fs.existsSync(exe), 'AzurModManager.exe 存在');
if (fs.existsSync(exe)) {
  const mb = fs.statSync(exe).size / 1024 / 1024;
  ok(mb > 100, '主程序体积正常', mb.toFixed(1) + ' MB');
  ok(same(exe, path.join(D, 'dist', 'win-unpacked', 'AzurModManager.exe')), '  与 D 盘构建一致');
}
const reng = path.join(R, 'resources', 'bundle', 'engine');
const d3d11 = path.join(reng, 'd3d11.dll');
ok(fs.existsSync(d3d11), 'engine\\d3d11.dll');
if (fs.existsSync(d3d11)) {
  const v = fs.statSync(d3d11);
  ok(true, '  大小', (v.size / 1024 / 1024).toFixed(2) + ' MB');
}
ok(!fs.existsSync(path.join(reng, 'd3dcompiler_47.dll')), 'engine 里没有 d3dcompiler_47.dll');
ok(!fs.existsSync(path.join(reng, 'ShaderCache')), 'engine 里没有 ShaderCache');
ok(!fs.existsSync(path.join(reng, 'Mods')), 'engine 里没有 Mods');
ok(fs.existsSync(path.join(R, 'resources', 'app.asar')), 'app.asar 存在');
ok(!fs.existsSync(path.join(R, 'resources', 'app.asar.unpacked', 'lib', 'launch-worker.js')),
  '未打包旧的管理员启动脚本');
const baks = fs.existsSync(R)
  ? fs.readdirSync(R, { recursive: true }).filter(f => String(f).endsWith('.bak'))
  : [];
ok(baks.length === 0, '没有 .bak 残留', baks.length ? baks.slice(0, 3).join(', ') : '');
ok(fs.existsSync(path.join(R, 'THIRD-PARTY-NOTICES.md')), 'THIRD-PARTY-NOTICES.md 在根');
if (fs.existsSync(path.join(R, 'THIRD-PARTY-NOTICES.md'))) {
  ok(same(path.join(R, 'THIRD-PARTY-NOTICES.md'), path.join(D, 'THIRD-PARTY-NOTICES.md')), '  NOTICES 与 D 盘一致（最新版）');
}

// ── 4. 压缩包 ──
console.log('\n【4】打包后的压缩包');

// 期望值从 0.1.3.md 里读，不写死，避免每次改版都要改脚本
const mdForExpectation = path.join(D, '0.1.3.md');
let expectSize = null;
let expectSha = null;
if (fs.existsSync(mdForExpectation)) {
  const mdText = fs.readFileSync(mdForExpectation, 'utf8');
  const mSize = mdText.match(/（([\d,]+)\s*字节）/);
  if (mSize) expectSize = Number(mSize[1].replace(/,/g, ''));
  const mSha = mdText.match(/`([0-9A-Fa-f]{64})`/);
  if (mSha) expectSha = mSha[1].toUpperCase();
}

const zip = path.join(G, 'release', 'AzurModManager-0.1.3.zip');
ok(fs.existsSync(zip), 'AzurModManager-0.1.3.zip 存在');
if (fs.existsSync(zip)) {
  const z = fs.statSync(zip);
  ok(z.size > 100 * 1024 * 1024, '  体积', (z.size / 1024 / 1024).toFixed(2) + ' MB');
  if (expectSize) ok(z.size === expectSize, '  字节数与 0.1.3.md 一致', `${z.size} B`);
  else ok(false, '  0.1.3.md 里没找到字节数');
  const h = hash(zip);
  if (expectSha) ok(h && h.toUpperCase() === expectSha, '  SHA256 与 0.1.3.md 一致', h.slice(0, 16) + '...');
  else ok(false, '  0.1.3.md 里没找到 SHA256');
}

// ── 5. 0.1.3 更新文件 ──
console.log('\n【5】0.1.3 更新文件');
const mdD = path.join(D, '0.1.3.md');
ok(fs.existsSync(mdD), 'D 盘 0.1.3.md 存在');
if (fs.existsSync(mdD)) {
  const t = fs.readFileSync(mdD, 'utf8');
  ok(t.includes('# 0.1.3'), '  标题正确');
  ok(t.includes('SHA256'), '  含文件校验段');
  // 校验值必须和实际 zip 对得上
  const zip2 = path.join(G, 'release', 'AzurModManager-0.1.3.zip');
  if (expectSha && fs.existsSync(zip2)) {
    const hz = hash(zip2);
    ok(hz && hz.toUpperCase() === expectSha, '  校验值与实际 zip 一致', expectSha.slice(0, 16) + '...');
  } else {
    ok(false, '  无法核对校验值');
  }
}
ok(same(mdD, path.join(G, '0.1.3.md')), 'github 根 0.1.3.md 与 D 盘一致');
ok(same(mdD, path.join(S, '0.1.3.md')), 'source\\0.1.3.md 与 D 盘一致');

console.log('\n' + '='.repeat(56));
console.log(`  通过 ${pass} / 失败 ${fail}`);
console.log('='.repeat(56));
process.exitCode = fail ? 1 : 0;
