'use strict';

/**
 * Mod 元数据文件识别。
 *
 * 不靠固定文件名：不同作者会起不同的名字。
 * 策略分三层，从可靠到宽松：
 *
 *   1. mod.ini 里的显式引用（ui= / config= / interface=）
 *      —— 最可靠，作者自己说了算
 *   2. 约定名（config.ui.json 等）—— AzurLua 作者的规范
 *   3. 内容特征嗅探 —— 扫目录里所有 .json，看结构像不像配置表
 *
 * 同理 mod.ini 也放宽：大小写不敏感，退一步允许「目录里只有一个 .ini」。
 */

const fs = require('fs');
const path = require('path');
const { resolveInside, readSmallText } = require('./safe-path');

// ─────────────────────────────────────────────────────────────
// mod.ini 定位
// ─────────────────────────────────────────────────────────────

/** 约定名（小写比较） */
const INI_NAMES = ['mod.ini', 'meta.ini', 'info.ini', 'modinfo.ini'];

/**
 * 找一个目录里的 mod 描述文件。
 *
 * 顺序：
 *   1. 约定名（大小写不敏感）
 *   2. 目录里唯一的 .ini
 *   3. 目录里有多个 .ini 时，挑含 [mod] 段的那个
 *
 * @returns {string|null} 绝对路径
 */
function findModIni(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }

  const inis = entries
    .filter(e => e.isFile() && e.name.toLowerCase().endsWith('.ini'))
    .map(e => e.name);

  if (!inis.length) return null;

  // 1) 约定名
  for (const want of INI_NAMES) {
    const hit = inis.find(n => n.toLowerCase() === want);
    if (hit) return path.join(dir, hit);
  }

  // 2) 只有一个 ini，直接用
  if (inis.length === 1) return path.join(dir, inis[0]);

  // 3) 多个 ini：挑含 [mod] 段的
  for (const n of inis) {
    const p = path.join(dir, n);
    try {
      const txt = readSmallText(p);
      if (/^\s*\[mod\]/im.test(txt)) return p;
    } catch { /* ignore */ }
  }

  // 4) 还是找不到：如果有 main.lua，说明是 AzurLua mod，取按字母序第一个
  if (entries.some(e => e.isFile() && e.name.toLowerCase() === 'main.lua')) {
    return path.join(dir, inis.sort()[0]);
  }

  return null;
}

// ─────────────────────────────────────────────────────────────
// 配置 JSON 识别
// ─────────────────────────────────────────────────────────────

/** 配置文件里的字段，必须有 key */
function looksLikeField(f) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return false;
  if (typeof f.key !== 'string' || !f.key.trim()) return false;

  // 有 type 就更好；没有 type 但有 label 也算
  const hasType = typeof f.type === 'string';
  const hasLabel = typeof f.label === 'string';
  return hasType || hasLabel;
}

/**
 * 判断一个 JSON 对象是不是「Mod 配置表」。
 * 判据：有 fields 数组，且其中过半的元素是合法字段。
 */
function isConfigSchema(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;

  const fields = obj.fields;
  if (!Array.isArray(fields) || fields.length === 0) return false;

  const ok = fields.filter(looksLikeField).length;
  return ok / fields.length >= 0.5;
}

/** 从 mod.ini 文本里找 UI 配置的引用 */
function findUiReference(iniText) {
  if (!iniText) return null;
  const KEYS = ['ui', 'config', 'interface', 'ui_config', 'uiconfig', 'panel'];
  const lines = String(iniText).split(/\r?\n/);

  let section = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) { section = sec[1].trim().toLowerCase(); continue; }
    // 只看 [mod] 段和文件开头
    if (section && section !== 'mod') continue;

    const kv = /^([^=]+)=(.*)$/.exec(line);
    if (!kv) continue;
    const k = kv[1].trim().toLowerCase();
    if (KEYS.includes(k) && kv[2].trim()) return kv[2].trim();
  }
  return null;
}

/**
 * 找这个 mod 的配置表文件。
 *
 * @param {string} dir       mod 根目录
 * @param {string} iniText   mod.ini 内容（可为空）
 * @returns {{ path:string, source:string, schema:object|null }}
 *          source: 'reference' | 'convention' | 'sniffed' | 'none'
 */
function findConfigSchema(dir, iniText) {
  const files = (() => {
    try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  })();
  const jsonFiles = files
    .filter(e => e.isFile() && e.name.toLowerCase().endsWith('.json'))
    .map(e => e.name);

  const readJson = (p) => {
    try {
      return JSON.parse(readSmallText(p));
    } catch { return null; }
  };

  // 1) mod.ini 里的显式引用
  const ref = findUiReference(iniText);
  if (ref) {
    try {
      const candidate = resolveInside(dir, ref.split(/[\\/]/));
      if (/\.json$/i.test(candidate)) {
        const schema = readJson(candidate);
        if (isConfigSchema(schema)) return { path: candidate, source: 'reference', schema };
      }
    } catch { /* Ignore references outside the mod. */ }
  }

  // 2) 约定名
  const CONVENTION = ['config.ui.json', 'ui.json', 'config.json', 'settings.json'];
  for (const want of CONVENTION) {
    const hit = jsonFiles.find(n => n.toLowerCase() === want);
    if (!hit) continue;
    const p = path.join(dir, hit);
    const schema = readJson(p);
    if (isConfigSchema(schema)) return { path: p, source: 'convention', schema };
  }

  // 3) 内容嗅探：扫所有 json
  for (const n of jsonFiles) {
    const p = path.join(dir, n);
    // 太大的不扫（配置表通常很小）
    try {
      if (fs.statSync(p).size > 512 * 1024) continue;
    } catch { continue; }
    const schema = readJson(p);
    if (isConfigSchema(schema)) {
      return { path: p, source: 'sniffed', schema };
    }
  }

  return { path: null, source: 'none', schema: null };
}

// ─────────────────────────────────────────────────────────────
// 文档文件识别
// ─────────────────────────────────────────────────────────────

/** 找说明文档：约定名优先，其次任意 .md / .txt */
function findDocs(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }

  const files = entries.filter(e => e.isFile()).map(e => e.name);
  const out = [];
  const used = new Set();

  // 归一化：去掉空格、连字符、下划线，转小写
  // 这样 "READ ME.txt" / "read-me.md" / "README.md" 都能匹配上
  const norm = (n) => n.toLowerCase().replace(/[\s_\-]+/g, '');

  const CONVENTION = [
    'readme.md', 'readme.txt', '说明.txt', '说明.md',
    '作者.txt', 'author.txt', '作者信息.txt',
    'releasenotes.md', '更新日志.txt',
  ];

  for (const want of CONVENTION) {
    const hit = files.find(n => norm(n) === norm(want));
    if (hit && !used.has(hit)) {
      out.push({ name: hit, path: path.join(dir, hit) });
      used.add(hit);
    }
  }

  // 其他 .md / .txt（排除上面已收的、以及配置和许可证）
  for (const n of files) {
    if (used.has(n)) continue;
    const low = n.toLowerCase();
    if (!low.endsWith('.md') && !low.endsWith('.txt')) continue;
    if (/^(license|licence|changelog|copying)/i.test(n)) continue;
    out.push({ name: n, path: path.join(dir, n) });
    used.add(n);
  }

  return out;
}

// ─────────────────────────────────────────────────────────────
// 预览图识别
// ─────────────────────────────────────────────────────────────

function findPreview(dir) {
  let files;
  try {
    files = fs.readdirSync(dir, { withFileTypes: true })
      .filter(e => e.isFile() && /\.(png|jpg|jpeg|webp)$/i.test(e.name))
      .map(e => e.name);
  } catch { return null; }
  if (!files.length) return null;

  // 优先名字里带「预览 / preview / 封面 / cover」的
  const pick = files.find(n => /预览|preview|封面|cover|缩略/i.test(n))
    || files.find(n => !/icon|logo|banner/i.test(n))
    || files[0];

  return path.join(dir, pick);
}

module.exports = {
  findModIni,
  findConfigSchema,
  findDocs,
  findPreview,
  findUiReference,
  isConfigSchema,
  INI_NAMES,
};
