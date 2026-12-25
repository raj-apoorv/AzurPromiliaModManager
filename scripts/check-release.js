'use strict';

// 对一个**已经解压/安装好的**分发包做静态体检。
// 用来验收 exe 版本：不启动游戏，只确认文件齐全、版本对、结构对。
//
// 用法：
//   node scripts/check-release.js "C:\path\to\AzurModManager"
//   node scripts/check-release.js dist\win-unpacked

const fs = require('fs');
const path = require('path');
const { verifyEngine } = require('../lib/launch-trust');
const { createHash } = require('crypto');

const root = path.resolve(process.argv[2] || path.join(__dirname, '..', 'dist', 'win-unpacked'));

let pass = 0;
let fail = 0;
const ok = (cond, label, extra) => {
  if (cond) { pass++; console.log(`  [OK]   ${label}${extra ? '  ' + extra : ''}`); }
  else { fail++; console.log(`  [FAIL] ${label}${extra ? '  ' + extra : ''}`); }
};

console.log(`检查目录: ${root}\n`);

console.log('--- 1. 主程序 ---');
const mainExe = path.join(root, 'AzurModManager.exe');
ok(fs.existsSync(mainExe), 'AzurModManager.exe 存在');
if (fs.existsSync(mainExe)) {
  const st = fs.statSync(mainExe);
  ok(st.size > 100 * 1024 * 1024, '主程序体积正常', `${(st.size / 1024 / 1024).toFixed(1)} MB`);
}

console.log('\n--- 2. 加载器引擎 ---');
const eng = path.join(root, 'resources', 'bundle', 'engine');
ok(fs.existsSync(eng), 'engine 目录存在');

const d3d11 = path.join(eng, 'd3d11.dll');
ok(fs.existsSync(d3d11), 'd3d11.dll 存在');


ok(fs.existsSync(path.join(eng, '3dmloader.dll')), '3dmloader.dll 存在');
ok(fs.existsSync(path.join(eng, 'd3dx.ini')), 'd3dx.ini 存在');
ok(!fs.existsSync(path.join(eng, 'd3dcompiler_47.dll')), 'd3dcompiler_47.dll 已移除（由系统提供）');

console.log('\n--- 3. 不应存在的文件 ---');
const mustNot = ['Mods', 'ShaderCache', 'ShaderFromGame'];
for (const d of mustNot) {
  ok(!fs.existsSync(path.join(eng, d)), `engine/${d} 不应打包`);
}
const baks = fs.existsSync(eng) ? fs.readdirSync(eng).filter(f => f.endsWith('.bak')) : [];
ok(baks.length === 0, 'engine 里没有 .bak 备份', baks.length ? `残留: ${baks.join(', ')}` : '');

console.log('\n--- 4. 打包结构 ---');
const asar = path.join(root, 'resources', 'app.asar');
ok(fs.existsSync(asar), 'app.asar 存在');
ok(!fs.existsSync(path.join(root, 'resources', 'app.asar.unpacked', 'lib', 'launch-worker.js')),
  '未打包旧的管理员启动脚本');

console.log('\n--- 5. 许可与文档 ---');
ok(fs.existsSync(path.join(root, 'THIRD-PARTY-NOTICES.md')), 'THIRD-PARTY-NOTICES.md 在根目录');
ok(fs.existsSync(path.join(root, 'LICENSE.txt')), 'LICENSE.txt 在根目录');
ok(fs.existsSync(path.join(root, '3DMigoto-LICENSE')), '3DMigoto-LICENSE 目录存在');

const tpn = path.join(root, 'THIRD-PARTY-NOTICES.md');
if (fs.existsSync(tpn)) {
  const t = fs.readFileSync(tpn, 'utf8');
  ok(t.includes('d3dcompiler_47'), '声明里提到 d3dcompiler_47');
  ok(t.includes('不随包分发') || t.includes('系统提供'), '说明该组件由系统提供');
}

console.log('\n--- 6. 版本号 ---');
const asarPath = path.join(root, 'resources', 'app.asar');
if (fs.existsSync(asarPath)) {
  // 从 asar 的 package.json 里读版本
  const buf = fs.readFileSync(asarPath);
  try {
    const headerSize = buf.readUInt32LE(12);
    const header = JSON.parse(buf.toString('utf8', 16, 16 + headerSize));
    const base = Math.ceil((16 + headerSize) / 4) * 4;
    const english = header.files?.lib?.files?.locales?.files?.['en.json'];
    const localeBase = base + Number(english?.offset);
    const catalog = english?.size > 0 && Number.isFinite(localeBase)
      ? JSON.parse(buf.toString('utf8', localeBase, localeBase + english.size)) : {};
    ok(catalog['界面语言 / Language'] === 'Language', '已打包英文界面');
    const integrity = header.files?.lib?.files?.['portable-launch-integrity.json'];
    const manifestBase = base + Number(integrity?.offset);
    const manifest = integrity?.size > 0 && Number.isFinite(manifestBase)
      ? JSON.parse(buf.toString('utf8', manifestBase, manifestBase + integrity.size)) : {};
    const helper = path.join(root, 'AzurPortableLaunch.exe');
    const helperHash = fs.existsSync(helper)
      ? createHash('sha256').update(fs.readFileSync(helper)).digest('hex') : null;
    ok(!!helperHash && helperHash === manifest.sha256, '已打包校验过的便携日服启动助手');
    const notice = header.files?.ui?.files?.['loader-notice.html'];
    ok(Number.isInteger(notice?.size) && notice.size > 0, '已打包游戏加载通知');
    let pk = null;
    for (const [k, v] of Object.entries(header.files || {})) {
      if (k === 'package.json' && !v.files) pk = v;
    }
    if (pk) {
      const data = buf.subarray(base + Number(pk.offset), base + Number(pk.offset) + pk.size);
      const pkg = JSON.parse(data.toString('utf8'));
      ok(/^0\.1\.\d+$/.test(pkg.version), '版本号格式正确', `v${pkg.version}`);
    } else {
      ok(false, 'asar 里找不到 package.json');
    }
  } catch (e) {
    ok(false, '读 asar 头失败', e.message);
  }
}

// Use the same integrity check as the modded launch, including the Lua runtime.
verifyEngine(eng, true).then(
  () => ok(true, '内置引擎及 AzurLua 文件校验通过'),
  error => ok(false, '内置引擎文件校验失败', error.message),
).finally(() => {
  console.log(`\n${'='.repeat(50)}`);
  console.log(`  通过 ${pass} / 失败 ${fail}`);
  console.log(`${'='.repeat(50)}`);
  process.exitCode = fail ? 1 : 0;
});
