'use strict';

const path = require('path');
const { setTimeout: delay } = require('node:timers/promises');
const w32 = require('./win32');
const { matchesGameProcess } = require('./regions');
const { checkLoader } = require('./reload');

const noticeWidth = 236;
const noticeHeight = 48;
const margin = 14;

function topRightBounds(screen, physicalBounds) {
  const rect = screen.screenToDipRect(null, physicalBounds);
  const { bounds: display } = screen.getDisplayMatching(rect);
  const right = Math.min(rect.x + rect.width, display.x + display.width);
  const left = Math.max(rect.x, display.x);
  const top = Math.max(rect.y, display.y);
  const bottom = Math.min(rect.y + rect.height, display.y + display.height);
  const width = Math.min(noticeWidth, right - left - 2 * margin);
  if (width < 160 || bottom - top < noticeHeight + 2 * margin) return null;
  return { x: right - width - margin, y: top + margin, width, height: noticeHeight };
}

async function showNotice({ BrowserWindow, screen }, pid, lang, signal) {
  const notice = new BrowserWindow({
    width: noticeWidth,
    height: noticeHeight,
    show: false,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    focusable: false,
    resizable: false,
    skipTaskbar: true,
    hasShadow: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  try {
    notice.setIgnoreMouseEvents(true);
    notice.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    notice.webContents.on('will-navigate', event => event.preventDefault());
    await notice.loadFile(path.join(__dirname, '..', 'ui', 'loader-notice.html'), {
      hash: lang === 'zh-CN' ? 'zh-CN' : 'en',
    });

    const end = Date.now() + 4200;
    let previous;
    while (!signal.aborted && Date.now() < end && !notice.isDestroyed()) {
      const foreground = w32.foregroundWindow();
      if (foreground?.pid !== pid) break;
      const bounds = topRightBounds(screen, foreground.bounds);
      if (!bounds) break;
      if (!previous || bounds.x !== previous.x || bounds.y !== previous.y || bounds.width !== previous.width) {
        notice.setBounds(bounds);
        previous = bounds;
      }
      if (!notice.isVisible()) notice.showInactive();
      await delay(160, undefined, { signal });
    }
  } finally {
    if (!notice.isDestroyed()) notice.destroy();
  }
}

async function watchLoader({ exe, engineDir, lang, signal, onLoaded }, display = require('electron')) {
  const deadline = Date.now() + 25000;
  while (!signal.aborted && Date.now() < deadline) {
    const game = w32.foregroundWindow();
    if (game && topRightBounds(display.screen, game.bounds) &&
        matchesGameProcess(game.pid, exe) && !checkLoader(game.pid, engineDir)) {
      onLoaded(game.pid);
      await showNotice(display, game.pid, lang, signal);
      return;
    }
    await delay(500, undefined, { signal });
  }
}

module.exports = { watchLoader };
