const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const { resolveLang, setLang, t } = require(path.resolve('lib/i18n'));
assert.equal(resolveLang('auto', 'zh-TW'), 'zh-CN');
assert.equal(resolveLang('auto', 'en-IN'), 'en');
assert.equal(resolveLang('auto', 'ja-JP'), 'en');
assert.equal(resolveLang('en', 'zh-CN'), 'en');
assert.equal(resolveLang('zh-CN', 'en-US'), 'zh-CN');
setLang('en');
assert.equal(t('已取消启动'), 'Launch canceled.');
setLang('zh-CN');
assert.equal(t('已取消启动'), '已取消启动');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azur-ui-language-'));
fs.cpSync('ui', dir, { recursive: true });
const html = path.join(dir, 'index.html');
const original = fs.readFileSync(html, 'utf8');
const modified = original.replace('<script src="app.js"></script>', '<script src="mock.js"></script><script src="app.js"></script>');
assert.notEqual(original, modified);
fs.writeFileSync(html, modified);
const dict = fs.readFileSync('lib/locales/en.json', 'utf8');
const impl = fs.readFileSync('scripts/uismoke/preload-mock.js', 'utf8')
  .replace("const fx = require('./fixtures.json');", "const fx = {mods: [], conflicts: {}};")
  .replace(/^  loadState: .*$/m, "  loadState: async () => ({ settings: { theme: 'warm' } }),")
  .replace(/^  getLanguage: .*$/m, `  getLanguage: async () => {
    const setting = sessionStorage.getItem('set-lang') || 'en';
    const lang = setting === 'zh-CN' ? 'zh-CN' : 'en';
    return { lang, setting, messages: lang === 'en' ? ${dict} : {} };
  },`)
  .replace('setLanguage: noop,', "setLanguage: async setting => sessionStorage.setItem('set-lang', setting),");
fs.writeFileSync(path.join(dir, 'mock.js'), `window.addEventListener('unhandledrejection', e => { document.documentElement.dataset.unhandled = e.reason?.stack || String(e.reason); });\n` + impl);

async function until(callback) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const result = await callback();
    if (result) return result;
    await delay(120);
  }
  throw new Error('Timed out waiting for the browser');
}

async function run() {
  const profile = path.join(dir, 'profile');
  const browser = spawn(process.env.AZUR_CHROME || 'google-chrome', [
    '--headless', '--no-sandbox', '--no-first-run', '--disable-gpu', '--disable-background-networking',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: 'ignore' });
  browser.on('error', error => { console.error(error.message); });
  let socket;
  try {
    const endpoint = await until(() => {
      try {
        const port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0];
        return 'http://127.0.0.1:' + port;
      } catch { return null; }
    });
    const pages = await fetch(endpoint + '/json/list').then(x => x.json());
    socket = new WebSocket(pages.find(x => x.type === 'page').webSocketDebuggerUrl);
    await once(socket, 'open');
    const pending = new Map();
    let id = 1;
    socket.onmessage = event => {
      const message = JSON.parse(event.data);
      const callback = pending.get(message.id);
      if (callback) {
        pending.delete(message.id);
        callback(message);
      }
    };
    function send(method, params) {
      return new Promise((resolve, reject) => {
        const request = id++;
        pending.set(request, message => message.error
          ? reject(new Error(message.error.message))
          : resolve(message.result));
        socket.send(JSON.stringify({ id: request, method, params }));
      });
    }
    async function evaluate(expression) {
      const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true });
      if (exceptionDetails) throw new Error(result.description || exceptionDetails.text);
      return result?.value;
    }
    await send('Page.navigate', { url: pathToFileURL(html).href });
    async function screen(lang) {
      return until(async () => {
        try {
          return await evaluate(`(() => {
            const select = document.getElementById('setLanguage');
            if (!select?.options.length || document.documentElement.lang !== ${JSON.stringify(lang)} ||
                !document.getElementById('verText')?.textContent.startsWith('Electron ')) return null;
            return { value: select.value, label: select.labels[0].textContent, error: document.documentElement.dataset.unhandled, other: select.options.length };
          })()`);
        } catch (error) {
          if (!error.message.includes('context')) throw error;
          return null;
        }
      });
    }
    async function choose(value) {
      await evaluate(`(() => {
        const select = document.getElementById('setLanguage');
        select.value = ${JSON.stringify(value)};
        select.dispatchEvent(new Event('change'));
      })()`);
    }
    assert.deepEqual(await screen('en'), { value: 'en', label: 'Language', other: 3 });
    const residual = await evaluate(`Array.from(document.querySelectorAll('body *')).flatMap(el =>
      Array.from(el.childNodes).filter(n => !el.closest('script, style, option') && n.nodeType === 3 && /[㐀-鿿]/.test(n.nodeValue)).map(n => n.nodeValue.trim())
    ).filter(Boolean)`);
    assert.deepEqual(residual, []);
    await choose('zh-CN');
    assert.deepEqual(await screen('zh-CN'), { value: 'zh-CN', label: '界面语言 / Language', other: 3 });
    await choose('en');
    assert.deepEqual(await screen('en'), { value: 'en', label: 'Language', other: 3 });
    console.log('English default, Chinese toggle, and English toggle passed');
  } finally {
    socket?.close();
    browser.kill();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
