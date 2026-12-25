'use strict';

/**
 * Win32 注入底层（纯 JS / koffi，无 C#、无 PowerShell）。
 *
 * 只做三件事：
 *   - 枚举/等待游戏进程
 *   - 以管理员身份启动 launcher.exe（ShellExecute runas）
 *   - 远程线程 LoadLibraryW 注入 DLL
 */

const koffi = require('koffi');
const { t } = require('./i18n');
const path = require('path');
const { samePath } = require('./safe-path');

// ─────────────────────────────────────────────────────────────
// Win32 常量
// ─────────────────────────────────────────────────────────────

// OpenProcess 访问权限
const PROCESS_VM_OPERATION = 0x0008;
const PROCESS_VM_READ = 0x0010;
const PROCESS_VM_WRITE = 0x0020;
const PROCESS_CREATE_THREAD = 0x0002;
const PROCESS_QUERY_INFORMATION = 0x0400;
const SYNCHRONIZE = 0x00100000;

const OPEN_FLAGS =
  PROCESS_VM_OPERATION | PROCESS_VM_READ | PROCESS_VM_WRITE |
  PROCESS_CREATE_THREAD | PROCESS_QUERY_INFORMATION | SYNCHRONIZE;

const MEM_COMMIT = 0x1000;
const MEM_RESERVE = 0x2000;
const MEM_RELEASE = 0x8000;
const PAGE_READWRITE = 0x04;

const CREATE_SUSPENDED = 0x00000004;
const CREATE_NEW_CONSOLE = 0x00000010;
const CREATE_UNICODE_ENVIRONMENT = 0x00000400;

const INFINITE = 0xFFFFFFFF;
const WAIT_OBJECT_0 = 0x00000000;
const WAIT_TIMEOUT = 0x00000102;

const SW_HIDE = 0;
const SW_SHOWNORMAL = 1;

const TH32CS_SNAPPROCESS = 0x00000002;
const MAX_PATH = 260;

// 已知错误码
const ERROR_ELEVATION_REQUIRED = 740;
const ERROR_ACCESS_DENIED = 5;

// ─────────────────────────────────────────────────────────────
// 动态库 / 函数签名
// ─────────────────────────────────────────────────────────────

const k32 = koffi.load('kernel32.dll');
const shell32 = koffi.load('shell32.dll');
const advapi32 = koffi.load('advapi32.dll');
const user32 = koffi.load('user32.dll');
const dwmapi = koffi.load('dwmapi.dll');

const PROCESSENTRY32W = koffi.struct('AMM_PROCESSENTRY32W', {
  dwSize: 'uint32',
  cntUsage: 'uint32',
  th32ProcessID: 'uint32',
  th32DefaultHeapID: 'uintptr_t',
  th32ModuleID: 'uint32',
  cntThreads: 'uint32',
  th32ParentProcessID: 'uint32',
  pcPriClassBase: 'long',
  dwFlags: 'uint32',
  szExeFile: koffi.array('char16_t', MAX_PATH),
});

const STARTUPINFOW = koffi.struct('AMM_STARTUPINFOW', {
  cb: 'uint32',
  lpReserved: 'void *',
  lpDesktop: 'void *',
  lpTitle: 'void *',
  dwX: 'uint32',
  dwY: 'uint32',
  dwXSize: 'uint32',
  dwYSize: 'uint32',
  dwXCountChars: 'uint32',
  dwYCountChars: 'uint32',
  dwFillAttribute: 'uint32',
  dwFlags: 'uint32',
  wShowWindow: 'uint16',
  cbReserved2: 'uint16',
  lpReserved2: 'void *',
  hStdInput: 'void *',
  hStdOutput: 'void *',
  hStdError: 'void *',
});

const PROCESS_INFORMATION = koffi.struct('AMM_PROCESS_INFORMATION', {
  hProcess: 'void *',
  hThread: 'void *',
  dwProcessId: 'uint32',
  dwThreadId: 'uint32',
});

// 句柄类函数统一用 void* 承载
const _OpenProcess = k32.func('void * __stdcall OpenProcess(uint32 access, bool inherit, uint32 pid)');
const _CloseHandle = k32.func('bool __stdcall CloseHandle(void *h)');
const _VirtualAllocEx = k32.func(
  'void * __stdcall VirtualAllocEx(void *hProcess, void *addr, uintptr_t size, uint32 type, uint32 protect)'
);
const _VirtualFreeEx = k32.func(
  'bool __stdcall VirtualFreeEx(void *hProcess, void *addr, uintptr_t size, uint32 type)'
);
const _WriteProcessMemory = k32.func(
  'bool __stdcall WriteProcessMemory(void *hProcess, void *addr, void *buf, uintptr_t size, _Out_ uintptr_t *written)'
);
const _CreateRemoteThread = k32.func(
  'void * __stdcall CreateRemoteThread(void *hProcess, void *attr, uintptr_t stack, void *start, void *param, uint32 flags, _Out_ uint32 *tid)'
);
const _WaitForSingleObject = k32.func('uint32 __stdcall WaitForSingleObject(void *h, uint32 ms)');
const _GetExitCodeProcess = k32.func('bool __stdcall GetExitCodeProcess(void *h, _Out_ uint32 *code)');
const _GetExitCodeThread = k32.func('bool __stdcall GetExitCodeThread(void *h, _Out_ uint32 *code)');
const _GetModuleHandleW = k32.func('void * __stdcall GetModuleHandleW(str16 name)');
const _GetProcAddress = k32.func('void * __stdcall GetProcAddress(void *hModule, const char *name)');
const _GetLastError = k32.func('uint32 __stdcall GetLastError()');
const _IsWow64Process = k32.func('bool __stdcall IsWow64Process(void *hProcess, _Out_ int *wow64)');
const _GetCurrentProcess = k32.func('void * __stdcall GetCurrentProcess()');
const _GetCurrentProcessId = k32.func('uint32 __stdcall GetCurrentProcessId()');

const _CreateToolhelp32Snapshot = k32.func('void * __stdcall CreateToolhelp32Snapshot(uint32 flags, uint32 pid)');
const _Process32FirstW = k32.func('bool __stdcall Process32FirstW(void *snap, _Inout_ AMM_PROCESSENTRY32W *pe)');
const _Process32NextW = k32.func('bool __stdcall Process32NextW(void *snap, _Inout_ AMM_PROCESSENTRY32W *pe)');

const _QueryFullProcessImageNameW = k32.func(
  'bool __stdcall QueryFullProcessImageNameW(void *process, uint32 flags, void *name, _Inout_ uint32 *length)'
);

const _CreateProcessW = k32.func(
  'bool __stdcall CreateProcessW(str16 app, str16 cmd, void *pa, void *ta, bool inherit, uint32 flags, void *env, str16 cwd, _Inout_ AMM_STARTUPINFOW *si, _Out_ AMM_PROCESS_INFORMATION *pi)'
);
const _ResumeThread = k32.func('uint32 __stdcall ResumeThread(void *hThread)');
const _TerminateProcess = k32.func('bool __stdcall TerminateProcess(void *h, uint32 code)');

const _SHGetFolderPathW = shell32.func(
  'int32 __stdcall SHGetFolderPathW(void *hwnd, int folder, void *token, uint32 flags, void *path)'
);
const _CreateFileW = k32.func(
  'void * __stdcall CreateFileW(str16 name, uint32 access, uint32 sharing, void *security, uint32 disposition, uint32 flags, void *template)'
);
const _ShellExecuteW = shell32.func(
  'void * __stdcall ShellExecuteW(void *hwnd, str16 op, str16 file, str16 params, str16 dir, int show)'
);
const _IsUserAnAdmin = shell32.func('bool __stdcall IsUserAnAdmin()');

const _OpenProcessToken = advapi32.func(
  'bool __stdcall OpenProcessToken(void *hProcess, uint32 access, _Out_ void **token)'
);
const _GetTokenInformation = advapi32.func(
  'bool __stdcall GetTokenInformation(void *token, int cls, void *info, uint32 len, _Out_ uint32 *retLen)'
);

const _GetWindowThreadProcessId = user32.func(
  'uint32 __stdcall GetWindowThreadProcessId(void *hwnd, _Out_ uint32 *pid)'
);

// 查找窗口 / 发送消息（用于给游戏发按键）
const _FindWindowW = user32.func('void * __stdcall FindWindowW(str16 cls, str16 title)');
const _EnumWindowsProc = koffi.proto('bool __stdcall AMMEnumWindowsProc(void *hwnd, intptr_t lParam)');
const _EnumWindows = user32.func('bool __stdcall EnumWindows(AMMEnumWindowsProc *cb, intptr_t lParam)');
const _IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(void *hwnd)');
const _GetWindowTextW = user32.func('int __stdcall GetWindowTextW(void *hwnd, void *buf, int max)');
const _PostMessageW = user32.func('bool __stdcall PostMessageW(void *hwnd, uint32 msg, uintptr_t w, intptr_t l)');
const _GetForegroundWindow = user32.func('void * __stdcall GetForegroundWindow()');
const _SetForegroundWindow = user32.func('bool __stdcall SetForegroundWindow(void *hwnd)');
const _BringWindowToTop = user32.func('bool __stdcall BringWindowToTop(void *hwnd)');
const _IsIconic = user32.func('bool __stdcall IsIconic(void *hwnd)');
const _ShowWindow = user32.func('bool __stdcall ShowWindow(void *hwnd, int cmd)');
const _AttachThreadInput = user32.func('int __stdcall AttachThreadInput(uint32 idAttach, uint32 idAttachTo, bool fAttach)');
const _GetCurrentThreadId = k32.func('uint32 __stdcall GetCurrentThreadId()');
const WINDOW_RECT = koffi.struct('AMM_WINDOW_RECT', {
  left: 'int32', top: 'int32', right: 'int32', bottom: 'int32',
});
const _GetExtendedFrameBounds = dwmapi.func(
  'int32 __stdcall DwmGetWindowAttribute(void *hwnd, uint32 attribute, _Out_ AMM_WINDOW_RECT *bounds, uint32 size)'
);
const DWMWA_EXTENDED_FRAME_BOUNDS = 9;

// 模块枚举（psapi 在 Win7+ 由 kernel32 转发，这里直接用 kernel32 的 K32* 名字）
const _EnumProcessModulesEx = k32.func(
  'bool __stdcall K32EnumProcessModulesEx(void *hProcess, void *lphModule, uint32 cb, _Out_ uint32 *lpcbNeeded, uint32 dwFilterFlag)'
);
const _GetModuleFileNameExW = k32.func(
  'uint32 __stdcall K32GetModuleFileNameExW(void *hProcess, void *hModule, void *lpFilename, uint32 nSize)'
);

// ─────────────────────────────────────────────────────────────
// 基础工具
// ─────────────────────────────────────────────────────────────

function lastError() {
  return _GetLastError();
}

/** 当前进程是否管理员。 */
function isElevated() {
  try {
    if (_IsUserAnAdmin()) return true;
  } catch { /* 回退到 token 检查 */ }
  try {
    let token = [null];
    const TOKEN_QUERY = 0x0008;
    if (!_OpenProcessToken(_GetCurrentProcess(), TOKEN_QUERY, token)) return false;
    try {
      const buf = Buffer.alloc(4);
      const ret = [0];
      // TokenElevation = 20
      if (!_GetTokenInformation(token[0], 20, buf, 4, ret)) return false;
      return buf.readUInt32LE(0) !== 0;
    } finally {
      _CloseHandle(token[0]);
    }
  } catch {
    return false;
  }
}

/** 目标进程是否 32 位（跑在 WOW64 里）。 */
function isTargetWow64(hProcess) {
  try {
    const out = [0];
    if (!_IsWow64Process(hProcess, out)) return null;
    return out[0] !== 0;
  } catch {
    return null;
  }
}

/** 枚举所有进程，返回 [{ pid, name }]。 */
function listProcesses() {
  const result = [];
  const snap = _CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (!snap || snap === koffi.NULL) return result;
  try {
    const pe = {};
    pe.dwSize = koffi.sizeof(PROCESSENTRY32W);
    let ok = _Process32FirstW(snap, pe);
    while (ok) {
      result.push({
        pid: pe.th32ProcessID,
        ppid: pe.th32ParentProcessID,
        name: String(pe.szExeFile || '').replace(/\0+$/, ''),
      });
      ok = _Process32NextW(snap, pe);
    }
  } finally {
    _CloseHandle(snap);
  }
  return result;
}

/** 按 exe 名（不含 .exe）找进程。 */
function findProcesses(name) {
  const lower = String(name).toLowerCase().replace(/\.exe$/, '');
  return listProcesses().filter(p => p.name.toLowerCase().replace(/\.exe$/, '') === lower);
}

/**
 * 等待目标进程出现。
 * @param {string[]} names  exe 名（不含 .exe 亦可）
 * @param {object}   opts   { skip: number[], timeoutMs, pollMs }
 * @returns {{pid:number, name:string}|null}
 */
async function waitForProcess(names, opts = {}) {
  const skip = new Set(opts.skip || []);
  const timeoutMs = opts.timeoutMs == null ? 600000 : opts.timeoutMs;
  const pollMs = opts.pollMs || 15;
  const wanted = names.map(n => String(n).toLowerCase().replace(/\.exe$/, ''));
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    for (const p of listProcesses()) {
      const base = p.name.toLowerCase().replace(/\.exe$/, '');
      if (wanted.includes(base) && !skip.has(p.pid)) {
        return { pid: p.pid, name: p.name };
      }
    }
    if (Date.now() >= deadline) return null;
    await new Promise(r => setTimeout(r, pollMs));
  }
}

/** 进程是否还活着。 */
function isAlive(pid) {
  try {
    const h = _OpenProcess(PROCESS_QUERY_INFORMATION | SYNCHRONIZE, false, pid);
    if (!h || h === koffi.NULL) return false;
    _CloseHandle(h);
    return true;
  } catch {
    return false;
  }
}

// Borrow the handle from CreateProcessW. The launch owns and closes it.
function processState(handle) {
  const status = _WaitForSingleObject(handle, 0);
  if (status === WAIT_TIMEOUT) return { alive: true, exitCode: null };
  if (status !== WAIT_OBJECT_0) throw new Error(t('无法检查游戏进程状态（Win32 {0}）', lastError()));
  const code = [0];
  return { alive: false, exitCode: _GetExitCodeProcess(handle, code) ? code[0] : null };
}

// Read module paths without requesting write or thread-creation access.
// Return null when Windows cannot provide a complete set of paths.
function listModules(pid) {
  const LIST_MODULES_ALL = 0x03;
  const handle = _OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, false, pid);
  if (!handle || handle === koffi.NULL) return null;
  try {
    const handleSize = koffi.sizeof('void *');
    const modules = Buffer.alloc(2048 * handleSize);
    const needed = [0];
    if (!_EnumProcessModulesEx(handle, modules, modules.length, needed, LIST_MODULES_ALL)) return null;
    if (!needed[0] || needed[0] > modules.length || needed[0] % handleSize !== 0) return null;

    const maxChars = 32768;
    const name = Buffer.alloc(maxChars * 2);
    const paths = [];
    for (let offset = 0; offset < needed[0]; offset += handleSize) {
      const module = koffi.decode(modules, offset, 'void *');
      const length = _GetModuleFileNameExW(handle, module, name, maxChars);
      if (length === 0 || length >= maxChars) return null;
      paths.push(name.toString('utf16le', 0, length * 2));
    }
    return paths;
  } finally {
    _CloseHandle(handle);
  }
}

// ─────────────────────────────────────────────────────────────
// 注入
// ─────────────────────────────────────────────────────────────

/**
 * 远程线程 LoadLibraryW。
 * @returns {{ base: bigint, baseHex: string, wait: number }}
 */
function injectDll(pid, dllPath) {
  const h = _OpenProcess(OPEN_FLAGS, false, pid);
  if (!h || h === koffi.NULL) {
    const e = lastError();
    throw Object.assign(
      new Error(t('OpenProcess 失败（PID {0}，Win32 {1}{2}）', pid, e, e === ERROR_ACCESS_DENIED ? t(' 拒绝访问，需要管理员权限或 ACE 处于运行态') : '')),
      { code: e }
    );
  }

  try {
    return injectDllWithHandle(h, dllPath);
  } finally {
    _CloseHandle(h);
  }
}

// The caller owns this access-checked process handle.
function injectDllWithHandle(h, dllPath) {
  const wow = isTargetWow64(h);
  if (wow === true) {
    throw new Error(t('目标是 32 位进程，无法注入 64 位加载器'));
  }

  // 路径宽字符 + NUL
  const pathBuf = Buffer.from(dllPath + '\0', 'utf16le');
  const size = pathBuf.length;

  const mem = _VirtualAllocEx(h, null, size, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
  if (!mem || mem === koffi.NULL) {
    throw new Error(t('VirtualAllocEx 失败（Win32 {0}）', lastError()));
  }

  let canFree = true;

  try {
    const written = [0];
    if (!_WriteProcessMemory(h, mem, pathBuf, size, written)) {
      throw new Error(t('WriteProcessMemory 失败（Win32 {0}）', lastError()));
    }
    if (Number(written[0]) !== size) {
      throw new Error(t('WriteProcessMemory 只写入 {0}/{1} 字节', Number(written[0]), size));
    }

    let k32Base = _GetModuleHandleW('kernel32.dll');
    if (!k32Base || k32Base === koffi.NULL) k32Base = _GetModuleHandleW('kernel32');
    if (!k32Base || k32Base === koffi.NULL) {
      throw new Error(t('定位 kernel32 基址失败'));
    }

    const loadLib = _GetProcAddress(k32Base, 'LoadLibraryW');
    if (!loadLib || loadLib === koffi.NULL) {
      throw new Error(t('定位 LoadLibraryW 失败'));
    }

    const tid = [0];
    const th = _CreateRemoteThread(h, null, 0, loadLib, mem, 0, tid);
    if (!th || th === koffi.NULL) {
      const e = lastError();
      throw Object.assign(
        new Error(t('CreateRemoteThread 失败（Win32 {0}{1}）', e, e === ERROR_ACCESS_DENIED ? t(' ACE 拒绝远程线程') : '')),
        { code: e }
      );
    }

    canFree = false;
    try {
      const wait = _WaitForSingleObject(th, 30000);
      if (wait === WAIT_TIMEOUT) throw new Error(t('LoadLibraryW 等待超时（30 秒）'));
      if (wait !== WAIT_OBJECT_0) throw new Error(t('无法确认加载器线程已退出（Win32 {0}）', lastError()));
      canFree = true;
      const code = [0];
      if (!_GetExitCodeThread(th, code)) throw new Error(t('无法读取加载器线程退出代码（Win32 {0}）', lastError()));
      const base = Number(code[0]);
      if (base === 0) throw new Error(t('LoadLibraryW 返回 NULL，目标 DLL 加载失败'));

      // The thread returns the low 32 bits. The caller can confirm the loaded module by path.
      return {
        base: BigInt(base),
        baseHex: '0x' + base.toString(16).toUpperCase(),
        wait,
      };
    } finally {
      _CloseHandle(th);
    }
  } finally {
    // A timed-out thread can still be reading this allocation.
    if (canFree) _VirtualFreeEx(h, mem, 0, MEM_RELEASE);
  }
}

// ─────────────────────────────────────────────────────────────
// 启动
// ─────────────────────────────────────────────────────────────

/**
 * 用 ShellExecuteW 启动程序。
 * op='runas' 时走 UAC 提权（launcher.exe 需要）。
 * @returns {number|null} pid（ShellExecute 拿不到 pid 时返回 null）
 */
function shellStart(file, params, cwd, opts = {}) {
  const op = opts.runas ? 'runas' : 'open';
  const show = opts.hidden ? SW_HIDE : SW_SHOWNORMAL;

  const before = new Set(listProcesses().map(p => p.pid));
  const r = _ShellExecuteW(null, op, file, params || null, cwd || null, show);
  // ShellExecute 返回 <= 32 表示失败
  const rc = Number(BigInt(r || 0));
  if (rc <= 32) {
    if (rc === 5 || rc === ERROR_ELEVATION_REQUIRED) {
      throw Object.assign(new Error(t('ShellExecute 失败（返回 {0}，UAC 被拒绝或无权提权）', rc)), { code: rc });
    }
    throw Object.assign(new Error(t('ShellExecute 失败（返回 {0}）', rc)), { code: rc });
  }

  // 尽力找出新进程 pid
  let found = null;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    for (const p of listProcesses()) {
      if (before.has(p.pid)) continue;
      const base = p.name.toLowerCase();
      if (base === String(file).split(/[\\/]/).pop().toLowerCase()) { found = p.pid; break; }
    }
    if (found) break;
  }
  return found;
}

/**
 * CreateProcessW 直接启动。
 *
 * opts.suspended = true 时以 CREATE_SUSPENDED 创建，主线程挂起、一帧不执行，
 * 注入完再 ResumeThread。这是工具箱验证过的注入路径。
 */
function createProcess(exe, args, cwd, opts = {}) {
  const si = {};
  si.cb = koffi.sizeof(STARTUPINFOW);
  const pi = {};

  const cmdline = args && args.length ? `"${exe}" ${args}` : `"${exe}"`;
  let flags = CREATE_UNICODE_ENVIRONMENT;
  if (opts.suspended) flags |= CREATE_SUSPENDED;
  if (opts.newConsole) flags |= CREATE_NEW_CONSOLE;

  const ok = _CreateProcessW(
    exe,
    cmdline,
    null,
    null,
    false,
    flags,
    null,
    cwd || null,
    si,
    pi
  );

  if (!ok) {
    const e = lastError();
    throw Object.assign(
      new Error(t('CreateProcessW 失败（Win32 {0}{1}）', e, e === ERROR_ELEVATION_REQUIRED ? t(' 需要管理员权限') : '')),
      { code: e }
    );
  }

  return {
    pid: pi.dwProcessId,
    tid: pi.dwThreadId,
    hProcess: pi.hProcess,
    hThread: pi.hThread,
    suspended: !!opts.suspended,
  };
}

// ─────────────────────────────────────────────────────────────
// 窗口 / 按键
// ─────────────────────────────────────────────────────────────

const WM_KEYDOWN = 0x0100;
const WM_KEYUP = 0x0101;
const WM_CHAR = 0x0102;

/** 枚举可见窗口，返回 { hwnd, pid, title }[] */
function listWindows() {
  const out = [];
  try {
    const cb = koffi.register((hwnd, lParam) => {
      try {
        if (!_IsWindowVisible(hwnd)) return true;
        const buf = Buffer.alloc(512);
        const n = _GetWindowTextW(hwnd, buf, 256);
        if (n <= 0) return true;
        const title = buf.toString('utf16le', 0, n * 2);
        const pid = [0];
        _GetWindowThreadProcessId(hwnd, pid);
        out.push({ hwnd, pid: pid[0], title });
      } catch { /* ignore */ }
      return true;
    }, koffi.pointer(_EnumWindowsProc));
    try {
      _EnumWindows(cb, 0);
    } finally {
      koffi.unregister(cb);
    }
  } catch { /* ignore */ }
  return out;
}

/**
 * 给指定进程的主窗口发一个按键（keydown + keyup）。
 * 用于触发 3DMigoto 的热键（如 F10 重载配置）。
 *
 * @returns {boolean} 找到窗口并成功投递
 */
function sendKeyToProcess(pid, vkCode, opts = {}) {
  const wins = listWindows().filter(w => w.pid === pid);
  if (!wins.length) return false;

  // 优先标题里带游戏名的
  const target = wins.find(w => /AzurPromilia|蓝色星原/i.test(w.title)) || wins[0];
  const hwnd = target.hwnd;

  const scan = 1;                       // 保留位，惯例填 1
  const lParamDown = 1 | (scan << 16);  // repeat=1, scancode=0
  const lParamUp = 0xC0000001;          // 上一状态=1, 转换状态=1

  let ok = false;
  try {
    ok = _PostMessageW(hwnd, WM_KEYDOWN, BigInt(vkCode), BigInt(lParamDown));
    if (opts.char) {
      _PostMessageW(hwnd, WM_CHAR, BigInt(vkCode), BigInt(lParamDown));
    }
    _PostMessageW(hwnd, WM_KEYUP, BigInt(vkCode), BigInt(lParamUp));
  } catch {
    return false;
  }
  return ok;
}

// ─────────────────────────────────────────────────────────────
// 真实键盘模拟（SendInput）
//
// PostMessage 对 Unity 游戏无效——Unity 读的是 Raw Input / DirectInput，
// 只处理真实输入队列里的按键，不认窗口消息。要触发游戏内的热键
// 必须走 SendInput，往系统的输入队列里塞事件。
// ─────────────────────────────────────────────────────────────

const _SendInput = user32.func(
  'uint32 __stdcall SendInput(uint32 n, void *inputs, int size)'
);
const _MapVirtualKeyW = user32.func(
  'uint32 __stdcall MapVirtualKeyW(uint32 code, uint32 mapType)'
);
const _GetAsyncKeyState = user32.func(
  'int16 __stdcall GetAsyncKeyState(int vKey)'
);

const INPUT_KEYBOARD = 1;
const KEYEVENTF_KEYUP = 0x0002;
const KEYEVENTF_SCANCODE = 0x0008;
const KEYEVENTF_EXTENDEDKEY = 0x0001;

/**
 * 用 SendInput 模拟一次按键（按下 + 抬起）。
 * 这会进入系统输入队列，Unity 能收到。
 *
 * @param {number} vkCode  虚拟键码，如 0x79 (F10)
 * @returns {boolean}
 */
function sendKeyInput(vkCode) {
  // INPUT 结构体（64 位）：
  //   DWORD type (4) + padding (4) + MOUSEINPUT/KEYBDINPUT union (32) = 40 字节
  // KEYBDINPUT: WORD wVk (2) + WORD wScan (2) + DWORD dwFlags (4) + DWORD time (4)
  //             + ULONG_PTR dwExtraInfo (8) = 24 → 对齐到 32
  const SIZE = 40;
  const scan = _MapVirtualKeyW(vkCode, 0);   // MAPVK_VK_TO_VSC

  const make = (flags) => {
    const b = Buffer.alloc(SIZE);
    b.writeUInt32LE(INPUT_KEYBOARD, 0);          // type
    b.writeUInt16LE(vkCode, 8);                  // wVk
    b.writeUInt16LE(scan, 10);                   // wScan
    b.writeUInt32LE(flags, 12);                  // dwFlags
    b.writeUInt32LE(0, 16);                      // time
    b.writeUInt32LE(0, 20);                      // dwExtraInfo(低)
    b.writeUInt32LE(0, 24);                      // dwExtraInfo(高)
    return b;
  };

  try {
    // 按下
    const down = make(KEYEVENTF_SCANCODE);
    const r1 = _SendInput(1, down, SIZE);
    // 抬起
    const up = make(KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP);
    const r2 = _SendInput(1, up, SIZE);
    return r1 === 1 && r2 === 1;
  } catch {
    return false;
  }
}

/**
 * 组合键（Ctrl/Alt/Shift + 主键）。
 * @param {number} vkCode
 * @param {{ctrl?:boolean, alt?:boolean, shift?:boolean}} mods
 */
function sendCombo(vkCode, mods = {}) {
  const MOD_VK = { ctrl: 0x11, alt: 0x12, shift: 0x10 };
  const SIZE = 40;

  const make = (code, flags) => {
    const b = Buffer.alloc(SIZE);
    const scan = _MapVirtualKeyW(code, 0);
    b.writeUInt32LE(INPUT_KEYBOARD, 0);
    b.writeUInt16LE(code, 8);
    b.writeUInt16LE(scan, 10);
    b.writeUInt32LE(flags, 12);
    return b;
  };

  const presses = [];
  for (const [name, down] of Object.entries(mods)) {
    if (down && MOD_VK[name]) presses.push(MOD_VK[name]);
  }

  try {
    // 依次按下修饰键
    for (const code of presses) _SendInput(1, make(code, KEYEVENTF_SCANCODE), SIZE);
    // 主键
    _SendInput(1, make(vkCode, KEYEVENTF_SCANCODE), SIZE);
    _SendInput(1, make(vkCode, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP), SIZE);
    // 逆序抬起修饰键
    for (const code of presses.slice().reverse()) {
      _SendInput(1, make(code, KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP), SIZE);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 把窗口切到前台。
 * 直接 SetForegroundWindow 经常被系统拒绝（前台锁），
 * 这里用 AttachThreadInput 绕过。
 */
function focusWindow(hwnd) {
  if (!hwnd) return false;
  try {
    if (_IsIconic(hwnd)) _ShowWindow(hwnd, 9);   // SW_RESTORE

    const fg = _GetForegroundWindow();
    const fgThread = _GetWindowThreadProcessId(fg, Buffer.alloc(4));
    const myThread = _GetCurrentThreadId();

    let attached = false;
    if (fgThread && fgThread !== myThread) {
      attached = _AttachThreadInput(myThread, fgThread, true) !== 0;
    }
    try {
      _SetForegroundWindow(hwnd);
      _BringWindowToTop(hwnd);
    } finally {
      if (attached) _AttachThreadInput(myThread, fgThread, false);
    }
    return _GetForegroundWindow() === hwnd;
  } catch {
    return false;
  }
}

function processImageFromHandle(handle) {
  const length = [32768];
  const name = Buffer.alloc(length[0] * 2);
  if (!_QueryFullProcessImageNameW(handle, 0, name, length) || length[0] >= name.length / 2) return null;
  return name.toString('utf16le', 0, length[0] * 2);
}

function processImage(pid) {
  const handle = _OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
  if (!handle || handle === koffi.NULL) return null;
  try {
    return processImageFromHandle(handle);
  } finally {
    _CloseHandle(handle);
  }
}

function openVerifiedGameChild(pid, parentPid, exe) {
  const handle = _OpenProcess(OPEN_FLAGS, false, pid);
  if (!handle || handle === koffi.NULL) {
    throw new Error(t('无法以当前权限打开游戏子进程 PID {0}（Win32 {1}）。', pid, lastError()));
  }
  let verified = false;
  try {
    const entry = listProcesses().find(process => process.pid === pid);
    const image = processImageFromHandle(handle);
    verified = entry?.ppid === parentPid && !!image && path.isAbsolute(image) && samePath(image, exe);
    return verified ? handle : null;
  } finally {
    if (!verified) _CloseHandle(handle);
  }
}

function foregroundPid() {
  const hwnd = _GetForegroundWindow();
  if (!hwnd) return null;
  const pid = [0];
  return _GetWindowThreadProcessId(hwnd, pid) ? pid[0] : null;
}

// DWM reports physical bounds, which Electron converts to device-independent pixels.
function foregroundWindow() {
  const hwnd = _GetForegroundWindow();
  if (!hwnd || _IsIconic(hwnd)) return null;
  const pid = [0];
  if (!_GetWindowThreadProcessId(hwnd, pid)) return null;
  const rect = {};
  if (_GetExtendedFrameBounds(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, rect, koffi.sizeof(WINDOW_RECT)) !== 0) return null;
  const width = rect.right - rect.left;
  const height = rect.bottom - rect.top;
  if (width <= 0 || height <= 0) return null;
  return { pid: pid[0], bounds: { x: rect.left, y: rect.top, width, height } };
}

function programFilesDir() {
  const buffer = Buffer.alloc(MAX_PATH * 2);
  if (_SHGetFolderPathW(null, 0x26, null, 0, buffer) !== 0) {
    throw new Error(t('无法定位 Windows Program Files。'));
  }
  const directory = buffer.toString('utf16le').split('\0')[0];
  if (!directory) throw new Error(t('无法定位 Windows Program Files。'));
  return directory;
}

// Keep the authenticated companion file open across the UAC request.
function openExecutableReadLease(file) {
  const GENERIC_READ = 0x80000000;
  const FILE_SHARE_READ = 1;
  const OPEN_EXISTING = 3;
  const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
  const handle = _CreateFileW(file, GENERIC_READ, FILE_SHARE_READ, null,
    OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, null);
  if (!handle || handle === 0xFFFFFFFFFFFFFFFFn || handle === -1n) {
    throw new Error(t('无法锁定管理员启动助手（Win32 {0}）。', lastError()));
  }
  return handle;
}

module.exports = {
  koffi,
  // 常量
  OPEN_FLAGS,
  MEM_COMMIT,
  MEM_RESERVE,
  MEM_RELEASE,
  PAGE_READWRITE,
  CREATE_SUSPENDED,
  WAIT_TIMEOUT,
  ERROR_ELEVATION_REQUIRED,
  ERROR_ACCESS_DENIED,
  // 工具
  isElevated,
  isTargetWow64,
  listProcesses,
  findProcesses,
  listModules,
  waitForProcess,
  isAlive,
  processState,
  lastError,
  // 注入 / 启动
  injectDll, injectDllWithHandle, openVerifiedGameChild,
  shellStart,
  createProcess,
  // 窗口 / 按键
  listWindows,
  focusWindow,
  processImage, foregroundPid, foregroundWindow, programFilesDir, openExecutableReadLease,
  sendKeyToProcess,
  sendKeyInput,
  sendCombo,
  // 句柄
  openProcess: (pid) => _OpenProcess(OPEN_FLAGS, false, pid),
  closeHandle: (h) => _CloseHandle(h),
  resumeThread: (h) => _ResumeThread(h),
  terminateProcess: (h, code) => _TerminateProcess(h, code),
  processIdOfWindow: (hwnd) => {
    const pid = [0];
    _GetWindowThreadProcessId(hwnd, pid);
    return pid[0];
  },
};
