'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { crc32, deflateRawSync } = require('node:zlib');
const { reviewImport } = require('../lib/import-review');
const { getLang, resolveLang, setLang, translateLaunchText } = require('../lib/i18n');

function zipRecord(name, content, offset) {
  const fileName = Buffer.from(name);
  const data = Buffer.from(content);
  const compressed = deflateRawSync(data);
  const checksum = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(checksum, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(fileName.length, 26);

  const directory = Buffer.alloc(46);
  directory.writeUInt32LE(0x02014b50);
  directory.writeUInt16LE(20, 6);
  directory.writeUInt16LE(8, 10);
  directory.writeUInt32LE(checksum, 16);
  directory.writeUInt32LE(compressed.length, 20);
  directory.writeUInt32LE(data.length, 24);
  directory.writeUInt16LE(fileName.length, 28);
  directory.writeUInt32LE(offset, 42);

  return { local: Buffer.concat([local, fileName, compressed]), directory: Buffer.concat([directory, fileName]) };
}

function zipFiles(files) {
  const records = [];
  let offset = 0;
  for (const [name, content] of files) {
    const record = zipRecord(name, content, offset);
    records.push(record);
    offset += record.local.length;
  }
  const directory = Buffer.concat(records.map(record => record.directory));
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(records.length, 8);
  end.writeUInt16LE(records.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...records.map(record => record.local), directory, end]);
}

const zipEntry = (name, content) => zipFiles([[name, content]]);

async function check() {
  assert.equal(getLang(), 'en');
  assert.equal(resolveLang(undefined, 'zh-CN'), 'en');
  assert.equal(resolveLang('auto', 'zh-CN'), 'zh-CN');
  assert.equal(translateLaunchText('✓ 已创建游戏进程（PID 123，已挂起）'),
    '✓ Game process created (PID 123, suspended)');
  setLang('zh-CN');
  assert.equal(translateLaunchText('已提权，开始启动'), '已提权，开始启动');

  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'azur-review-'));
  try {
    const mod = path.join(dir, 'mod');
    await fs.mkdir(mod);
    await fs.writeFile(path.join(mod, 'texture.ini'), '[TextureOverrideExample]\nhash = abcdef12\n');
    const clean = await reviewImport(mod);
    assert.equal(clean.ini, 1);
    assert.equal(clean.skipped || clean.partial || clean.externalReferences || clean.codeReferences, false);
    await fs.writeFile(path.join(mod, 'entry.lua'), '-- Example reference: io.popen\n');
    await fs.writeFile(path.join(mod, 'addon.dll'), '');
    const flagged = await reviewImport(mod);
    assert.equal(flagged.lua, 1);
    assert.equal(flagged.executables, 1);
    assert.equal(flagged.codeReferences, true);

    const zip = path.join(dir, 'mod.zip');
    const fixture = zipEntry('assets/test.ini', '[Loader]\ninclude = ../elsewhere.ini\n');
    await fs.writeFile(zip, fixture);
    const archive = await reviewImport(zip);
    assert.equal(archive.files, 1);
    assert.equal(archive.ini, 1);
    assert.equal(archive.skipped || archive.partial, false);
    assert.equal(archive.externalReferences, true);
    assert.deepEqual(await fs.readFile(zip), fixture);
    assert.deepEqual((await fs.readdir(dir)).sort(), ['mod', 'mod.zip']);

    await fs.writeFile(zip, zipEntry('../outside.ini', 'example'));
    const traversal = await reviewImport(zip);
    assert.equal(traversal.links && traversal.skipped, true);

    await fs.writeFile(zip, 'broken archive');
    assert.equal((await reviewImport(zip)).skipped, true);
    const rar = path.join(dir, 'mod.rar');
    await fs.writeFile(rar, 'unpreviewed archive');
    assert.equal((await reviewImport(rar)).skipped, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  check().then(() => console.log('Mod preview and English defaults verified')).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { zipEntry, zipFiles };
