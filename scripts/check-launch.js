'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

async function checkWindowsProcess() {
  const w32 = require('../lib/win32');
  const { hThread, hProcess } = w32.createProcess(process.execPath, '-e "process.exit(259)"', process.cwd());
  try {
    let status = w32.processState(hProcess);
    for (let attempts = 0; status.alive && attempts < 100; attempts++) {
      await delay(50);
      status = w32.processState(hProcess);
    }
    assert.deepEqual(status, { alive: false, exitCode: 259 });
  } finally {
    w32.closeHandle(hThread);
    w32.closeHandle(hProcess);
  }
}

async function checkLaunch() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'azur-launch-check-'));
  const gameDir = path.join(temp, 'AZUPRO_JP');
  const exe = path.join(gameDir, 'AzurPromiliaJP.exe');
  const otherExe = path.join(gameDir, 'AzurPromilia.exe');
  const dll = path.join(temp, 'd3d11.dll');
  const win32Path = require.resolve('../lib/win32');
  const originalWin32 = require.cache[win32Path];
  let processes = [{ pid: 4321, name: 'AzurPromiliaJP.exe' }];
  let snapshots = 0;
  let launchCount = 0;
  const closed = [];
  require.cache[win32Path] = { exports: {
    listProcesses: () => { snapshots++; return processes; },
    isElevated: () => false,
    createProcess: selected => {
      assert.equal(selected, exe);
      launchCount++;
      return { pid: 1234, hProcess: 'process', hThread: 'thread' };
    },
    injectDll: (_pid, loader) => {
      assert.equal(loader, dll);
      return { baseHex: '0x1234' };
    },
    resumeThread: () => 1,
    processState: handle => {
      assert.equal(handle, 'process');
      return { alive: false, exitCode: 0xC0000005 };
    },
    closeHandle: handle => closed.push(handle),
  } };
  try {
    const { findGameExe } = require('../lib/regions');
    const { collectSteps, formatSteps } = require('../lib/steps');
    const { preflight, launchWithInject } = require('../lib/inject');
    await fs.mkdir(gameDir);
    await Promise.all([exe, otherExe, dll].map(file => fs.writeFile(file, 'fixture')));
    assert.equal(findGameExe(gameDir), exe);

    const check = await collectSteps(gameDir, { exe, dll });
    assert.equal(snapshots, 1);
    assert.equal(check.canStart, false);
    assert.equal(check.firstFail.name, 'Game is already running');
    assert.equal(check.firstFail.detail, 'AzurPromiliaJP.exe (PID 4321)');
    assert.match(formatSteps(check), /Launch blocked: Game is already running/);
    assert.match((await preflight(gameDir, { exe, dll })).blockers[0].detail, /AzurPromiliaJP\.exe \(PID 4321\)/);
    await assert.rejects(launchWithInject(gameDir, { exe, dll }), /already running/);
    assert.equal(launchCount, 0);

    processes = [{ pid: 5520, name: 'AZUPRO_JP_Gamelauncher.EXE' }];
    const launcher = await collectSteps(gameDir, { exe, dll });
    assert.equal(launcher.firstFail.detail, 'AZUPRO_JP_Gamelauncher.EXE (PID 5520)');

    processes = [];
    const explicit = await collectSteps(gameDir, { exe: otherExe, dll });
    assert.equal(explicit.steps[0].detail, 'AzurPromilia.exe');
    assert.equal(explicit.canStart, true);
    const result = await launchWithInject(gameDir, { exe, dll });
    assert.equal(result.ok, false);
    assert.match(result.detail, /AzurPromiliaJP\.exe \(PID 1234\).*0xC0000005/);
    assert.deepEqual(closed, ['thread', 'process']);
  } finally {
    if (originalWin32) require.cache[win32Path] = originalWin32;
    else delete require.cache[win32Path];
    await fs.rm(temp, { recursive: true, force: true });
  }
}

async function main() {
  if (process.platform === 'win32') await checkWindowsProcess();
  await checkLaunch();
  console.log('JP launch preflight and process-exit reporting passed.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
