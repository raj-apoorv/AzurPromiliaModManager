'use strict';

/**
 * 界面语言 / UI language.
 *
 * 源码里的中文原文就是翻译的 key（gettext 风格）：
 *   t('需要管理员权限')                       → 'Administrator privileges required'
 *   t('已导入 {0} 个 Mod', n)                 → 'Imported {0} mod(s)'，{0} 按位置替换
 * 中文界面直接返回原文，不需要语言包；其他语言查 lib/locales/<lang>.json，查不到时退回中文。
 *
 * 注意：主进程里不要在模块顶层调用 t()——那时还没 setLang，且切换语言后不会刷新。
 * 在真正要显示的时候再调用。渲染进程每次切换语言都会重新加载页面，不受此限制。
 *
 * Chinese source text is the key; English lives in lib/locales/en.json. Missing keys fall back to
 * Chinese. Add a language: drop lib/locales/<code>.json and add it to LANGS.
 */

const LANGS = {
  'zh-CN': { name: '简体中文', messages: null },
  en: { name: 'English', file: 'en.json' },
};

let current = 'en';
const cache = {};

function messagesFor(lang) {
  const def = LANGS[lang];
  if (!Object.hasOwn(LANGS, lang) || !def.file) return null;
  if (!(lang in cache)) {
    try { cache[lang] = require('./locales/' + def.file); } catch { cache[lang] = null; }
  }
  return cache[lang];
}

/** 设置项（'auto' | 语言代码）+ 系统语言 → 实际使用的语言 */
function resolveLang(setting, systemLocale) {
  if (Object.hasOwn(LANGS, setting)) return setting;
  return setting === 'auto' && /^zh/i.test(String(systemLocale || '')) ? 'zh-CN' : 'en';
}

function setLang(lang) { current = Object.hasOwn(LANGS, lang) ? lang : 'en'; }
function getLang() { return current; }

function format(s, args) {
  if (!args.length) return s;
  return s.replace(/\{(\d+)\}/g, (m, i) => (i < args.length ? String(args[i]) : m));
}

/** 翻译。key 是中文原文；后面的参数依次替换 {0} {1} … */
function t(key, ...args) {
  const msgs = messagesFor(current);
  const s = (msgs && Object.hasOwn(msgs, key)) ? msgs[key] : key;
  return format(s, args);
}

// The original launch code and elevated worker still emit their original messages.
// Translate their text when it is displayed, after launch decisions have been made.
let launchPatterns;
function translateLaunchText(text) {
  if (typeof text !== 'string' || current === 'zh-CN' || !/\p{Script=Han}/u.test(text)) return text;
  const direct = t(text);
  if (direct !== text || text.length > 4096) return direct;
  if (!launchPatterns) {
    launchPatterns = Object.keys(messagesFor('en') || {})
      .filter(key => /^[^{]{3,}\{\d+\}/.test(key))
      .map(key => {
        const parts = key.split(/\{(\d+)\}/);
        const source = parts.map((part, index) =>
          index % 2 ? '([\\s\\S]*?)' : part.replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, '\\$&')
        ).join('');
        return { key, pattern: new RegExp('^' + source + '$'), positions: parts.filter((_, i) => i % 2) };
      });
  }
  for (const { key, pattern, positions } of launchPatterns) {
    const match = pattern.exec(text);
    if (!match) continue;
    const args = [];
    positions.forEach((position, index) => { args[Number(position)] = match[index + 1]; });
    return t(key, ...args);
  }
  return text;
}

/** 当前语言的整张表（渲染进程翻译静态 HTML 用）；中文返回空对象 */
function messages() { return messagesFor(current) || {}; }

/** 可选语言列表，给设置页下拉框用 */
function languages() { return Object.entries(LANGS).map(([code, d]) => ({ code, name: d.name })); }

module.exports = { t, setLang, getLang, resolveLang, messages, languages, translateLaunchText };
