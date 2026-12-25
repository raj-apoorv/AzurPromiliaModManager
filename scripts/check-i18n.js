'use strict';

/**
 * 检查英文语言包是否完整 / Check that lib/locales/en.json covers every UI string.
 *
 *   node scripts/check-i18n.js            报告缺失、多余的条目和没包 t() 的中文
 *   node scripts/check-i18n.js --strict   有缺失时以退出码 1 结束（适合 CI）
 *
 * 规则：
 *   - main.js / preload.js / lib/*.js / ui/app.js 里 t('…')（含 '…' + '…' 拼接）的 key 必须在 en.json 里
 *   - ui/index.html 里的中文文本、title / placeholder / aria-label 也必须有对应 key
 *     （运行时由 ui/app.js 的 translateStatic() 替换）
 *   - 注释以外、又不在 t() 里的中文会列出来：正则、文件名、区服内部标识这类可以忽略
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const EN = path.join(ROOT, 'lib', 'locales', 'en.json');
const HAN = /[㐀-鿿]/;

const strict = process.argv.includes('--strict');
const en = JSON.parse(fs.readFileSync(EN, 'utf8'));
const enKeys = Object.keys(en);

function unescapeJs(s) {
  return s.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\r?\n|.)/g, (m, c) => {
    if (c[0] === 'u') return String.fromCodePoint(parseInt(c.replace(/[u{}]/g, ''), 16));
    if (c[0] === 'x' && c.length === 3) return String.fromCharCode(parseInt(c.slice(1), 16));
    if (c === '\n' || c === '\r\n') return '';
    return { n: '\n', r: '\r', t: '\t', '0': '\0' }[c] ?? c;
  });
}

/** 按行去掉注释（够用的近似：块注释、整行 //、行尾 //、JSDoc 续行），行号不变 */
function stripCommentsByLine(src) {
  let inBlock = false;
  return src.split('\n').map((line) => {
    let out = '', rest = line;
    while (rest) {
      if (inBlock) {
        const k = rest.indexOf('*/');
        if (k < 0) { rest = ''; break; }
        rest = rest.slice(k + 2); inBlock = false;
      } else {
        const k = rest.search(/(^|[\s;,(){}])\/\*/);
        if (k < 0) { out += rest; break; }
        const at = rest.indexOf('/*', k);
        out += rest.slice(0, at); rest = rest.slice(at + 2); inBlock = true;
      }
    }
    if (/^\s*\*/.test(out)) return '';
    return out.replace(/(^|[\s;,){}])\/\/.*$/, '$1');
  }).join('\n');
}

const jsFiles = ['main.js', 'preload.js', 'ui/app.js', 'ui/replacement.js',
  ...fs.readdirSync(path.join(ROOT, 'lib')).filter(f => f.endsWith('.js')).map(f => 'lib/' + f)];

const LIT = String.raw`(?:'(?:\\[\s\S]|[^\\'\n])*'|"(?:\\[\s\S]|[^\\"\n])*"|\x60(?:\\[\s\S]|[^\\\x60])*\x60)`;
const CALL = new RegExp(String.raw`\bt\(\s*(${LIT}(?:\s*\+\s*${LIT})*)\s*[,)]`, 'g');

const used = new Set();
const missing = [];
const outside = [];

for (const f of jsFiles) {
  const src = stripCommentsByLine(fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n'));
  let masked = src;
  for (const m of src.matchAll(CALL)) {
    const parts = m[1].match(new RegExp(LIT, 'g'));
    if (parts.some(p => p[0] === '`' && p.includes('${'))) continue;
    const key = parts.map(p => unescapeJs(p.slice(1, -1))).join('');
    used.add(key);
    if (!(key in en)) missing.push({ file: f, key });
    // 把已识别的 key 抹成空格（保留换行），剩下仍含中文的行才算「没包 t()」
    const a = m.index + m[0].indexOf(m[1]), b = a + m[1].length;
    masked = masked.slice(0, a) + masked.slice(a, b).replace(/[^\n]/g, ' ') + masked.slice(b);
  }
  masked.split('\n').forEach((line, i) => {
    if (HAN.test(line)) outside.push({ file: f, line: i + 1, text: line.trim().slice(0, 90) });
  });
}

// 动态 key：区服名以变量传给 t(region.label)
try { for (const g of require('../lib/regions').GAME_FOLDERS) used.add(g.label); } catch { /* ignore */ }

// index.html 静态文本
const html = fs.readFileSync(path.join(ROOT, 'ui', 'index.html'), 'utf8').replace(/\r\n/g, '\n')
  .replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '');
const decode = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const htmlTexts = new Set();
for (const m of html.matchAll(/>([^<]+)</g)) { const s = decode(m[1]).trim(); if (HAN.test(s)) htmlTexts.add(s); }
for (const m of html.matchAll(/\s(?:title|placeholder|aria-label)="([^"]*)"/g)) { const s = decode(m[1]).trim(); if (HAN.test(s)) htmlTexts.add(s); }
for (const s of htmlTexts) {
  if (s in en) { used.add(s); continue; }
  // 含内联标签的整段：key 是元素的 innerHTML，这段文本只是其中一部分
  const hosts = enKeys.filter(k => /<\w/.test(k) && k.includes(s));
  if (hosts.length) { hosts.forEach(k => used.add(k)); continue; }
  missing.push({ file: 'ui/index.html', key: s });
}

const unused = enKeys.filter(k => !used.has(k));

console.log(`en.json: ${enKeys.length} entries, ${used.size} referenced`);
if (missing.length) {
  console.log(`\n缺少翻译 / missing (${missing.length}):`);
  for (const x of missing) console.log(`  ${x.file}: ${JSON.stringify(x.key)}`);
}
if (unused.length) {
  console.log(`\n未使用（可能已删除，或是动态 key）/ unused (${unused.length}):`);
  for (const k of unused) console.log(`  ${JSON.stringify(k).slice(0, 100)}`);
}
if (outside.length) {
  console.log(`\n不在 t() 里的中文（正则、文件名、内部标识可忽略）/ Chinese outside t() (${outside.length}):`);
  for (const x of outside) console.log(`  ${x.file}:${x.line}  ${x.text}`);
}
if (!missing.length) console.log('\nOK: every key has an English translation.');
process.exit(strict && missing.length ? 1 : 0);
