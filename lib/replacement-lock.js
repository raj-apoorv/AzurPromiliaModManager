'use strict';

const { t } = require('./i18n');

let busy = false;
let win32;

function acquireWindowsLock() {
  if (process.platform !== 'win32') return () => {};
  if (!win32) {
    const kernel = require('koffi').load('kernel32.dll');
    win32 = {
      create: kernel.func('void * __stdcall CreateMutexW(void *attributes, bool initialOwner, str16 name)'),
      wait: kernel.func('uint32 __stdcall WaitForSingleObject(void *handle, uint32 timeout)'),
      release: kernel.func('bool __stdcall ReleaseMutex(void *handle)'),
      close: kernel.func('bool __stdcall CloseHandle(void *handle)'),
    };
  }
  const handle = win32.create(null, false, 'Local\\AzurModManager.ReplacementMods');
  if (handle) {
    const status = win32.wait(handle, 0);
    // WAIT_ABANDONED also grants ownership. The disk journal handles recovery.
    if (status === 0 || status === 0x80) {
      return () => {
        win32.release(handle);
        win32.close(handle);
      };
    }
    win32.close(handle);
  }
  throw new Error(t('另一个 Mod 管理器正在处理替换文件。'));
}

async function withReplacementLock(action) {
  if (busy) throw new Error(t('另一个 Mod 管理器正在处理替换文件。'));
  const release = acquireWindowsLock();
  busy = true;
  try {
    return await action();
  } finally {
    busy = false;
    release();
  }
}

module.exports = { withReplacementLock };
