'use strict';

const { t } = require('./i18n');

/**
 * Mod 配置面板：读 / 写 config.ui.json 描述的设置项。
 *
 * 数据流：
 *   mod 目录\config.ui.json     ← mod 作者声明的字段（类型、范围、默认值）
 *   AzurLua\config\<id>.ini     ← 运行时实际读写的位置（[options] 段）
 *
 * 只支持 AzurLua 类型：3DMigoto mod 的设置写在它自己的 ini 里，格式各不相同，
 * 这里不碰。
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { randomUUID } = require('crypto');
const { resolveInside, readSmallText } = require('./safe-path');

/** 解析 ini 的 [options] 段 */
function readOptions(file) {
  const out = Object.create(null);
  if (!fs.existsSync(file)) return out;
  try {
    const txt = readSmallText(file);
    let inOpt = false;
    for (const raw of txt.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith(';') || line.startsWith('#')) continue;
      const sec = /^\[(.+)\]$/.exec(line);
      if (sec) { inOpt = sec[1].trim().toLowerCase() === 'options'; continue; }
      if (!inOpt) continue;
      const kv = /^([^=]+)=(.*)$/.exec(line);
      if (kv) out[kv[1].trim()] = kv[2].trim();
    }
  } catch { /* ignore */ }
  return out;
}

/** 写回 [options] 段，保留文件里其他内容 */
async function writeOptions(file, values) {
  await fsp.mkdir(path.dirname(file), { recursive: true });

  let lines = [];
  if (fs.existsSync(file)) {
    lines = readSmallText(file).split(/\r?\n/);
  }

  // 找 [options] 段范围
  let start = -1, end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const sec = /^\[(.+)\]$/.exec(lines[i].trim());
    if (!sec) continue;
    if (start < 0 && sec[1].trim().toLowerCase() === 'options') { start = i; continue; }
    if (start >= 0) { end = i; break; }
  }

  const body = ['[options]'];
  for (const [k, v] of Object.entries(values)) if (safeKey(k) && safeValue(v)) body.push(k + '=' + v);

  if (start >= 0) {
    lines.splice(start, end - start, ...body, '');
  } else {
    if (lines.length && lines[lines.length - 1].trim()) lines.push('');
    lines.push(...body, '');
  }

  const temp = path.join(path.dirname(file), randomUUID() + '.tmp');
  try {
    await fsp.writeFile(temp, lines.join('\r\n'), { flag: 'wx' });
    await fsp.rename(temp, file);
  } finally {
    await fsp.rm(temp, { force: true });
  }
}

/**
 * 把 config.ui.json 的字段转成「可编辑项」列表。
 * 只保留能在界面里表达的：number / checkbox / text / select / hotkey
 */
function safeKey(value) {
  return typeof value === 'string' && /^[\p{L}\p{N}_. -]{1,100}$/u.test(value) &&
    !['__proto__', 'constructor', 'prototype'].includes(value);
}

function safeValue(value) {
  return typeof value === 'string' && value.length <= 4096 && !/[\x00-\x1f]/.test(value);
}

function configPath(mod, engine) {
  const id = mod.id;
  if (!require('./mods').isValidModId(id)) throw new Error(t('Mod 设置 ID 无效'));
  const file = resolveInside(engine, ['AzurLua', 'config', id + '.ini'], { missing: true });
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 512 * 1024)) {
    throw new Error(t('Mod 设置文件无效'));
  }
  return file;
}

function normalizeFields(schema) {
  const fields = [];
  for (const f of ((schema && schema.fields) || []).slice(0, 200)) {
    if (!f || !safeKey(f.key)) continue;
    const type = f.type || 'text';

    if (type === 'number') {
      fields.push({
        key: f.key, type, label: f.label || f.key, group: f.group || '',
        min: Number.isFinite(f.min) ? f.min : undefined,
        max: Number.isFinite(f.max) ? f.max : undefined,
        step: Number.isFinite(f.step) && f.step > 0 ? f.step : undefined,
        default: Number.isFinite(f.default) ? f.default : undefined,
      });
    } else if (type === 'checkbox') {
      fields.push({
        key: f.key, type, label: f.label || f.key, group: f.group || '',
        default: f.default === true,
      });
    } else if (type === 'select' || (Array.isArray(f.options) && f.options.length)) {
      fields.push({
        key: f.key, type: 'select', label: f.label || f.key, group: f.group || '',
        options: f.options || [], default: f.default,
      });
    } else if (type === 'hotkey') {
      // 热键只展示，不接受在管理器里改（要输入按键捕获，太容易出错）
      fields.push({
        key: f.key, type: 'hotkey', label: f.label || f.key, group: f.group || '',
        default: f.default, readonly: true,
      });
    } else {
      fields.push({
        key: f.key, type: 'text', label: f.label || f.key, group: f.group || '',
        default: f.default,
      });
    }
  }
  return fields;
}

/**
 * 读某个 mod 的可配置项 + 当前值。
 *
 * @returns {object|null} 没有 config.ui.json 时返回 null
 */
async function getModConfig(mod, engineDir) {
  if (!mod || !mod.path) return null;

  // 配置表不锁文件名：先看 mod.ini 引用，再按内容识别
  const metafiles = require('./metafiles');
  const modIniPath = metafiles.findModIni(mod.path);
  let iniText = '';
  if (modIniPath) {
    try { iniText = readSmallText(modIniPath); } catch { /* Ignore invalid metadata. */ }
  }

  const found = metafiles.findConfigSchema(mod.path, iniText);
  if (!found.schema) return null;

  const schema = found.schema;
  const fields = normalizeFields(schema);
  if (!fields.length) return null;

  const iniPath = configPath(mod, engineDir);
  const saved = readOptions(iniPath);

  // 合并默认值与已保存值
  for (const f of fields) {
    if (f.type === 'hotkey') {
      f.value = f.default;
      continue;
    }
    const raw = saved[f.key];
    if (raw === undefined) {
      f.value = f.default;
    } else if (f.type === 'checkbox') {
      f.value = raw === 'true' || raw === '1';
    } else if (f.type === 'number') {
      const n = Number(raw);
      f.value = Number.isFinite(n) ? n : f.default;
    } else {
      f.value = raw;
    }
  }

  return {
    id: mod.id,
    folder: mod.folder,
    title: schema.title || mod.name,
    description: schema.description || '',
    fields,
    iniPath,
    exists: fs.existsSync(iniPath),
  };
}

/**
 * 保存一组配置值。
 *
 * @param {string} modId
 * @param {object} values  { key: value }
 */
async function saveModConfig(mod, values, engineDir) {
  const details = await getModConfig(mod, engineDir);
  if (!details || !values || typeof values !== 'object' || Array.isArray(values)) {
    throw new Error(t('Mod 设置无效'));
  }
  const cur = readOptions(details.iniPath);
  for (const f of details.fields) {
    if (f.type === 'hotkey' || !Object.hasOwn(values, f.key)) continue;
    const value = values[f.key];
    if (f.type === 'number' && (!Number.isFinite(value) ||
        (f.min !== undefined && value < f.min) || (f.max !== undefined && value > f.max))) {
      throw new Error(t('数值无效：{0}', f.key));
    }
    if (f.type === 'checkbox' && typeof value !== 'boolean') throw new Error(t('开关值无效'));
    if (!['number', 'checkbox'].includes(f.type) && typeof value !== 'string') throw new Error(t('设置值无效'));
    const text = String(value);
    if (!safeValue(text)) throw new Error(t('设置值无效'));
    cur[f.key] = text;
  }
  await writeOptions(details.iniPath, cur);
  return { values: cur };
}

async function resetModConfig(mod, engineDir) {
  if (!await getModConfig(mod, engineDir)) throw new Error(t('找不到该 Mod 的设置'));
  await fsp.rm(configPath(mod, engineDir), { force: true });
  return true;
}

module.exports = { getModConfig, saveModConfig, resetModConfig, readOptions, writeOptions, normalizeFields };
