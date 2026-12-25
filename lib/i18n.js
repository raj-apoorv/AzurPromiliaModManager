'use strict';

const english = Object.freeze(require('./locales/en.json'));
const choices = Object.freeze(['auto', 'en', 'zh-CN']);
let current = 'en';

function resolveLang(setting, systemLocale) {
  if (setting === 'en' || setting === 'zh-CN') return setting;
  return /^zh(?:[-_]|$)/i.test(systemLocale || '') ? 'zh-CN' : 'en';
}

function messages() {
  return current === 'en' ? english : {};
}

function t(key, ...args) {
  const table = messages();
  const text = Object.hasOwn(table, key) ? table[key] : key;
  return args.length ? text.replace(/\{(\d+)\}/g, (placeholder, index) =>
    Number(index) < args.length ? String(args[index]) : placeholder) : text;
}

module.exports = {
  choices,
  resolveLang,
  setLang: (lang) => { current = resolveLang(lang); },
  getLang: () => current,
  messages,
  t,
};
