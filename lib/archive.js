'use strict';

const { t } = require('./i18n');

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const yauzl = require('./vendor/yauzl');
const { crc32 } = require('zlib');
const { isSafeName, localFile, resolveInside } = require('./safe-path');

const MAX_FILES = 10000;
const MAX_BYTES = 2 * 1024 ** 3;
const MAX_ENTRY = 1024 ** 3;
const MAX_RATIO = 1000;

function supportedExts() { return ['.zip']; }
function isArchive(file) { return path.extname(file).toLowerCase() === '.zip'; }

async function extractArchive(file, destDir) {
  if (!isArchive(file)) throw new Error(t('只支持 ZIP 压缩包'));
  const archive = localFile(file);
  if (fs.statSync(archive).size > MAX_BYTES) throw new Error(t('ZIP 压缩包过大'));
  const zip = await yauzl.openPromise(archive, {
    lazyEntries: true, autoClose: false, validateEntrySizes: true, strictFileNames: true,
  });
  const signal = AbortSignal.timeout(120000);
  try {
    if (zip.entryCount > MAX_FILES) throw new Error(t('ZIP 文件数量超过限制'));
    let bytes = 0;
    const nodes = new Map();
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted();
      const name = entry.fileName;
      const directory = name.endsWith('/');
      const parts = (directory ? name.slice(0, -1) : name).split('/');
      if (parts.length > 24 || !parts.every(isSafeName)) throw new Error(t('ZIP 包含不安全的文件路径'));

      const attrs = entry.externalFileAttributes;
      const mode = (attrs >>> 16) & 0o170000;
      if ((attrs & 0x400) || (mode && mode !== (directory ? 0o040000 : 0o100000))) {
        throw new Error(t('ZIP 包含链接或不支持的文件类型'));
      }
      if ((entry.generalPurposeBitFlag & 1) || ![0, 8].includes(entry.compressionMethod)) {
        throw new Error(t('ZIP 包含加密或不支持的压缩格式'));
      }
      if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize > MAX_ENTRY ||
          entry.uncompressedSize > Math.max(1024 * 1024, entry.compressedSize * MAX_RATIO)) {
        throw new Error(t('ZIP 条目超过解压限制'));
      }
      if (directory && entry.uncompressedSize !== 0) throw new Error(t('ZIP 目录条目无效'));
      bytes += entry.uncompressedSize;
      if (bytes > MAX_BYTES) throw new Error(t('ZIP 解压大小超过限制'));

      for (let i = 1; i <= parts.length; i++) {
        const item = parts.slice(0, i).join('/');
        const key = item.normalize('NFC').toLowerCase();
        const final = i === parts.length;
        const isDir = !final || directory;
        const previous = nodes.get(key);
        if (previous && (previous.item !== item || !previous.isDir || !isDir || (final && previous.explicit))) {
          throw new Error(t('ZIP 包含重复或冲突的文件路径'));
        }
        if (!previous || final) nodes.set(key, { item, isDir, explicit: final });
        if (nodes.size > MAX_FILES) throw new Error(t('ZIP 解压条目数量超过限制'));
      }

      const dest = resolveInside(destDir, parts, { missing: true });
      if (directory) {
        await fsp.mkdir(dest, { recursive: true });
        continue;
      }
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      let length = 0;
      let crc = 0;
      const verify = new Transform({
        transform(chunk, _encoding, done) {
          length += chunk.length;
          if (length > entry.uncompressedSize) return done(new Error(t('ZIP 条目的解压大小不符')));
          crc = crc32(chunk, crc);
          done(null, chunk);
        },
        flush(done) {
          done(length === entry.uncompressedSize && (crc >>> 0) === entry.crc32
            ? null : new Error(t('ZIP 条目校验失败')));
        },
      });
      const source = await zip.openReadStreamPromise(entry);
      await pipeline(source, verify, fs.createWriteStream(dest, { flags: 'wx' }), {
        signal,
      });
    }
  } finally {
    zip.close();
  }
  return 'ZIP';
}

module.exports = { supportedExts, isArchive, extractArchive };
