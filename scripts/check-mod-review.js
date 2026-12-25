'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { reviewMod, deployRepo, importFromPath, verifyRuntimeMods } = require('../lib/mods');
const { reviewSummary } = require('../lib/mod-review');

async function main() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'azur-review-'));
  try {
    const mod = path.join(temp, 'fixture');
    const repo = path.join(temp, 'repo');
    const engine = path.join(temp, 'engine');
    await fs.mkdir(mod);
    await fs.mkdir(engine);
    const ini = path.join(mod, 'mod.ini');
    const lua = path.join(mod, 'main.lua');
    const asset = path.join(mod, 'texture.dds');
    await fs.writeFile(ini, '[mod]\nname = Fixture\n[ResourceTexture]\nfilename = texture.dds\n');
    await fs.writeFile(asset, 'DDS example');
    const clean = await reviewMod(mod);
    assert.equal(clean.problem, null);
    assert.deepEqual([clean.files, clean.ini, clean.lua], [2, 1, 0]);

    await fs.writeFile(lua, '-- Example string for a static check\nreturn "io.open"\n');
    const script = await reviewMod(mod);
    assert.equal(script.lua, 1);
    assert.equal(script.luaAccess, 1);
    assert.match(reviewSummary(script), /file access or command execution/);
    await fs.rm(lua);

    const pe = Buffer.alloc(68);
    pe.write('MZ');
    pe.writeUInt32LE(64, 60);
    pe.set([0x50, 0x45, 0, 0], 64);
    await fs.writeFile(asset, pe);
    const disguised = await importFromPath(mod, { repoDir: repo });
    assert.equal(disguised.imported.length, 0);
    assert.match(disguised.errors[0].error, /Windows binary/);
    await fs.writeFile(asset, 'DDS example');

    for (const iniText of [
      '[ResourceTexture]\nfilename = ..\\outside.dds',
      '[ResourceTexture]\nfilename = C:\\outside.dds',
      '[Include]\ninclude_recursive = \\\\host\\share',
      '[Loader]\ntarget = Other.exe',
    ]) {
      await fs.writeFile(ini, iniText);
      assert.match((await reviewMod(mod)).problem, /external path|configure the loader/);
    }
    await fs.writeFile(ini, '[mod]\nname = Fixture\n[ResourceTexture]\nfilename = texture.dds\n');
    const imported = await importFromPath(mod, { repoDir: repo });
    assert.equal(imported.imported.length, 1);
    assert.equal((await deployRepo({ repoDir: repo, engineDir: engine })).deployed.length, 0);
    await fs.mkdir(path.join(engine, 'Mods'), { recursive: true });
    await fs.writeFile(path.join(engine, 'Mods', 'unmanaged.ini'), '[Include]\ninclude = ..\\outside.ini');
    await assert.rejects(verifyRuntimeMods(engine, false), /external path/);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
  console.log('Static mod review and deploy checks passed.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
