'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

async function checkWindowsProcess() {
  const w32 = require('../lib/win32');
  const modules = w32.listModules(process.pid);
  assert.ok(modules?.some(file => path.relative(process.execPath, file) === ''),
    'The native module list contains the executable image of this Windows process');
  assert.equal(w32.listModules(0), null);
  assert.ok(await fs.stat(w32.programFilesDir()));
  const leaseFixture = await fs.mkdtemp(path.join(os.tmpdir(), 'azur-read-lease-'));
  try {
    const fixture = path.join(leaseFixture, 'fixture.exe');
    await fs.writeFile(fixture, 'test');
    const executableLease = w32.openExecutableReadLease(fixture);
    try {
      await assert.rejects(fs.writeFile(fixture, 'different'));
    } finally {
      w32.closeHandle(executableLease);
    }
    await fs.writeFile(fixture, 'different');
  } finally {
    await fs.rm(leaseFixture, { recursive: true, force: true });
  }
  const { pid, hThread, hProcess } = w32.createProcess(
    process.execPath, '-e "process.exit(259)"', process.cwd(), { suspended: true },
  );
  try {
    let image;
    try {
      image = w32.processImage(pid);
      assert.equal(w32.openVerifiedGameChild(pid, process.pid + 1, process.execPath), null);
      const verified = w32.openVerifiedGameChild(pid, process.pid, process.execPath);
      assert.ok(verified, 'A Windows child can be verified on the opened process handle');
      w32.closeHandle(verified);
    } finally {
      w32.resumeThread(hThread);
    }
    assert.ok(image, 'The process image is readable for the Windows child');
    assert.equal(path.relative(process.execPath, image), '');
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
  let exitCode = 0xC0000005;
  let observedProcesses = [];
  let observedModules = [];
  let foreground = 4444;
  const sentKeys = [];
  const injectedPids = [];
  const acceptedChildren = [];
  let validated = false;
  const closed = [];
  require.cache[win32Path] = { exports: {
    listProcesses: () => { snapshots++; return processes; },
    findProcesses: name => observedProcesses.filter(process => process.name === name),
    processImage: pid => observedProcesses.find(process => process.pid === pid)?.image || null,
    listModules: pid => {
      assert.equal(pid, 4444);
      return observedModules;
    },
    foregroundPid: () => foreground,
    foregroundWindow: () => ({
      pid: foreground,
      bounds: { x: 100, y: 200, width: 900, height: 600 },
    }),
    listWindows: () => [],
    sendKeyInput: vk => { sentKeys.push(vk); return true; },
    isElevated: () => false,
    createProcess: selected => {
      assert.equal(selected, exe);
      launchCount++;
      return { pid: 1234, hProcess: 'process', hThread: 'thread' };
    },
    injectDll: (pid, loader) => {
      injectedPids.push(pid);
      assert.equal(loader, dll);
      return { baseHex: '0x1234' };
    },
    openVerifiedGameChild: (pid, parentPid, image) => {
      assert.deepEqual({ pid, parentPid, image }, { pid: 4444, parentPid: 1234, image: exe });
      assert.equal(validated, true);
      acceptedChildren.push(pid);
      return 'child';
    },
    injectDllWithHandle: (handle, loader) => {
      assert.equal(handle, 'child');
      assert.equal(loader, dll);
      injectedPids.push(4444);
      observedModules.push(dll);
      return { baseHex: '0x5678' };
    },
    resumeThread: () => 1,
    processState: handle => {
      if (handle === 'child') return { alive: true, exitCode: null };
      assert.equal(handle, 'process');
      return { alive: false, exitCode };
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
    assert.equal(result.otherGamePid, null);
    assert.deepEqual(closed, ['thread', 'process']);

    exitCode = 0;
    observedProcesses = [
      { pid: 1234, name: 'AzurPromiliaJP.exe', image: exe },
      { pid: 2222, name: 'AzurPromiliaJP.exe', image: path.join(temp, 'AzurPromiliaJP.exe') },
      { pid: 3333, name: 'AzurPromiliaJP.exe', image: null },
      { pid: 4444, name: 'AzurPromiliaJP.exe', image: exe },
    ];
    const replaced = await launchWithInject(gameDir, { exe, dll, verifyMs: 0 });
    assert.equal(replaced.ok, false);
    assert.equal(replaced.otherGamePid, 4444);
    assert.match(replaced.detail, /PID 1234.*0x00000000.*PID 4444.*unverified/);
    assert.deepEqual(injectedPids, [1234, 1234]);

    observedProcesses.pop();
    const noVerifiedReplacement = await launchWithInject(gameDir, { exe, dll, verifyMs: 0 });
    assert.equal(noVerifiedReplacement.otherGamePid, null);
    assert.match(noVerifiedReplacement.detail, /PID 1234.*0x00000000/);

    observedProcesses.push({ pid: 4444, ppid: 9090, name: 'AzurPromiliaJP.exe', image: exe });
    const validateContinuation = async () => { validated = true; };
    const sameExeWrongParent = await launchWithInject(gameDir, { exe, dll, verifyMs: 0, validateContinuation });
    assert.equal(sameExeWrongParent.ok, false);
    assert.match(sameExeWrongParent.detail, /outside this launch’s verified game processes/);
    assert.equal(validated, false);
    assert.deepEqual(acceptedChildren, []);

    observedProcesses.find(process => process.pid === 4444).ppid = 1234;
    const denied = await launchWithInject(gameDir, {
      exe, dll, verifyMs: 0,
      validateContinuation: async () => { throw new Error('Engine integrity check failed'); },
    });
    assert.equal(denied.ok, false);
    assert.match(denied.detail, /Engine integrity check failed/);
    assert.deepEqual(acceptedChildren, []);

    const continued = await launchWithInject(gameDir, { exe, dll, verifyMs: 0, validateContinuation });
    assert.equal(continued.ok, true);
    assert.equal(continued.pid, 4444);
    assert.equal(continued.originalPid, 1234);
    assert.deepEqual(acceptedChildren, [4444]);
    assert.equal(injectedPids.filter(pid => pid === 4444).length, 1);
    assert.deepEqual(closed.slice(-3), ['thread', 'child', 'process']);
    observedProcesses.pop();

    const { reloadMods } = require('../lib/reload');
    const reload = { game: { pid: 1234, exe }, engineDir: temp };
    assert.match((await reloadMods({ ...reload, game: null })).detail, /Launch the selected game with mods/);
    // The original exited, and the same-name copy in a different directory cannot be used.
    observedProcesses.shift();
    assert.match((await reloadMods(reload)).detail, /Could not find a running process/);
    observedProcesses.push({ pid: 4444, name: 'AzurPromiliaJP.exe', image: exe });
    observedModules = null;
    assert.match((await reloadMods(reload)).detail, /Could not check.*PID 4444/);
    observedModules = [path.join(temp, 'system32', 'd3d11.dll')];
    assert.match((await reloadMods(reload)).detail, /PID 4444.*without the bundled mod loader/);
    assert.deepEqual(sentKeys, []);

    observedModules.push(dll);
    const reloaded = await reloadMods(reload);
    assert.equal(reloaded.ok, true);
    assert.equal(reloaded.game.pid, 4444);
    assert.match(reloaded.detail, /F10.*PID 4444/);
    assert.deepEqual(sentKeys, [0x79]);

    foreground = 5555;
    assert.equal((await reloadMods(reload)).ok, false);
    assert.deepEqual(sentKeys, [0x79]);

    const { watchLoader } = require('../lib/loader-notice');
    const noticeEvents = [];
    class NoticeWindow {
      constructor(options) {
        assert.equal(options.focusable, false);
        assert.equal(options.skipTaskbar, true);
        assert.equal(options.webPreferences.sandbox, true);
        this.webContents = { setWindowOpenHandler() {}, on() {} };
      }
      setIgnoreMouseEvents(value) { assert.equal(value, true); }
      async loadFile(file, options) {
        assert.equal(path.basename(file), 'loader-notice.html');
        assert.equal(options.hash, 'en');
      }
      isVisible() { return false; }
      isDestroyed() { return false; }
      setBounds(bounds) {
        assert.deepEqual(bounds, { x: 750, y: 214, width: 236, height: 48 });
      }
      showInactive() {
        noticeEvents.push('shown');
        foreground = 5555;
      }
      destroy() { noticeEvents.push('closed'); }
    }
    const display = {
      BrowserWindow: NoticeWindow,
      screen: {
        screenToDipRect: (_window, rect) => rect,
        getDisplayMatching: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }),
      },
    };
    const notice = {
      exe, engineDir: temp, lang: 'en',
      onLoaded: pid => noticeEvents.push(pid),
    };
    foreground = 4444;
    observedModules = [];
    const unverified = new AbortController();
    setTimeout(() => unverified.abort(), 10);
    await assert.rejects(watchLoader({ ...notice, signal: unverified.signal }, display), /aborted/);
    assert.deepEqual(noticeEvents, []);

    observedModules = [dll];
    await watchLoader({ ...notice, signal: new AbortController().signal }, display);
    assert.deepEqual(noticeEvents, [4444, 'shown', 'closed']);
  } finally {
    if (originalWin32) require.cache[win32Path] = originalWin32;
    else delete require.cache[win32Path];
    await fs.rm(temp, { recursive: true, force: true });
  }
}

async function main() {
  if (process.platform === 'win32') await checkWindowsProcess();
  await checkLaunch();
  console.log('JP launch, verified child continuation, mod reload, and the loader notice passed.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
