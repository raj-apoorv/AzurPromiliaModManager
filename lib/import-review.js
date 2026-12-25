'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const yauzl = require('./vendor/yauzl');

const maxEntries = 2500;
const sampleLimit = 48 * 1024;
const totalSampleLimit = 256 * 1024;
const executable = /\.(?:exe|dll|com|msi|sys|scr|bat|cmd|ps1|vbs|js|jse|hta|lnk|url|py|ahk|jar)$/i;
const sampleType = /\.(?:ini|json|lua|hlsl|hlsli|fx)$/i;

function inspectText(text, result) {
  if (/^\s*\[\s*Loader\s*\]/im.test(text) ||
      /^\s*(?:include(?:_recursive)?|filename|entry)\s*=\s*["']?(?:[a-z]:|[\\/]|\.\.(?:[\\/]|\s|$))/im.test(text)) {
    result.externalReferences = true;
  }
  if (/\b(?:os\s*\.\s*execute|io\s*\.\s*(?:open|popen)|loadfile|dofile|package\s*\.\s*loadlib|ffi\s*\.\s*load)\b/.test(text)) {
    result.codeReferences = true;
  }
  if (/<\s*script\b|\bon(?:load|error|click)\s*=/i.test(text)) result.htmlReferences = true;
}

function record(name, size, result) {
  result.files++;
  if (executable.test(name)) result.executables++;
  if (/\.lua$/i.test(name)) result.lua++;
  if (/\.ini$/i.test(name)) result.ini++;
  if (!sampleType.test(name)) return false;
  if (!Number.isSafeInteger(size) || size < 0 || size > sampleLimit ||
      result.sampleBytes + size > totalSampleLimit) {
    result.partial = true;
    return false;
  }
  result.sampleBytes += size;
  return true;
}

async function sameLocalPath(file) {
  const actual = await fs.realpath(file);
  return path.relative(file, actual) === '';
}

async function reviewFolder(folder, result, depth = 0) {
  if (depth > 16) {
    result.partial = true;
    return;
  }
  for await (const entry of await fs.opendir(folder)) {
    if (++result.entries > maxEntries) {
      result.partial = true;
      return;
    }
    const file = path.join(folder, entry.name);
    if (entry.isSymbolicLink() || !await sameLocalPath(file)) {
      result.links = true;
      continue;
    }
    if (entry.isDirectory()) {
      await reviewFolder(file, result, depth + 1);
    } else if (entry.isFile() && sampleType.test(file)) {
      const size = (await fs.stat(file)).size;
      if (record(entry.name, size, result)) {
        const handle = await fs.open(file, 'r');
        try {
          const buffer = Buffer.alloc(size);
          const { bytesRead } = await handle.read(buffer, 0, size, 0);
          inspectText(buffer.toString('utf8', 0, bytesRead), result);
        } finally {
          await handle.close();
        }
      }
    } else if (entry.isFile()) {
      record(entry.name, 0, result);
    } else result.partial = true;
    if (result.entries >= maxEntries) {
      result.partial = true;
      return;
    }
  }
}

function reviewZip(file, result) {
  return new Promise((resolve, reject) => {
    yauzl.open(file, { lazyEntries: true, strictFileNames: true }, (error, zip) => {
      if (error) return reject(error);
      zip.on('error', error => {
        if (/^(?:invalid characters in fileName|absolute path|invalid relative path):/.test(error.message)) {
          result.links = true;
        }
        reject(error);
      });
      zip.on('end', resolve);
      zip.on('entry', entry => {
        if (++result.entries > maxEntries) {
          result.partial = true;
          zip.close();
          resolve();
          return;
        }
        const mode = (entry.externalFileAttributes >>> 16) & 0xf000;
        if (mode === 0xa000 || entry.fileName.includes(':')) result.links = true;
        if (mode === 0xa000 || entry.fileName.endsWith('/') ||
            !record(entry.fileName, entry.uncompressedSize, result)) return zip.readEntry();
        if (entry.isEncrypted() || entry.compressedSize > sampleLimit) {
          result.partial = true;
          return zip.readEntry();
        }
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError) {
            result.partial = true;
            return zip.readEntry();
          }
          let size = 0;
          const chunks = [];
          stream.on('data', chunk => {
            size += chunk.length;
            if (size > sampleLimit) stream.destroy(new Error('Sample too large'));
            else chunks.push(chunk);
          });
          stream.once('error', () => {
            result.partial = true;
            zip.readEntry();
          });
          stream.once('end', () => {
            inspectText(Buffer.concat(chunks).toString('utf8'), result);
            zip.readEntry();
          });
        });
      });
      zip.readEntry();
    });
  });
}

async function reviewImport(file) {
  const result = {
    entries: 0, files: 0, lua: 0, ini: 0, executables: 0, sampleBytes: 0,
    links: false, partial: false, skipped: false,
    externalReferences: false, codeReferences: false, htmlReferences: false,
  };
  try {
    if (typeof file !== 'string' || !path.isAbsolute(file) ||
        (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(file) || file.slice(2).includes(':')))) {
      return { ...result, skipped: true };
    }
    if (!await sameLocalPath(file)) return { ...result, skipped: true, links: true };
    const stat = await fs.lstat(file);
    if (stat.isDirectory()) await reviewFolder(file, result);
    else if (stat.isFile() && path.extname(file).toLowerCase() === '.zip') {
      await reviewZip(file, result);
    } else result.skipped = true;
  } catch {
    result.skipped = true;
  }
  return result;
}

module.exports = { reviewImport, isExecutableFilename: name => executable.test(name) };
