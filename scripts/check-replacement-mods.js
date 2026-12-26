'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { inspectPackage } = require('../lib/replacement-package');
const { ReplacementMods } = require('../lib/replacement-mods');
const { withReplacementLock } = require('../lib/replacement-lock');
const { zipEntry, zipFiles } = require('./check-import-review');

const digest = value => createHash('sha256').update(value).digest('hex');
const content = file => fs.readFile(file, 'utf8');

async function checkResourceAlternates(book, temporary, game) {
  const archive = path.join(temporary, 'alternates.zip');
  const selection = { kind: 'zip', paths: [archive] };
  const alternate = 'AzurPromiliaJP_Data/StreamingAssets/.res/default_package/resource.r';
  const cache = 'AzurPromiliaJP_Data/.res/default_package/BundleFiles/resource.r';
  const original = 'original resource';
  const replacement = 'replacement resource';
  const files = [alternate, cache].map(target => ({
    path: target, sha256: digest(replacement), originalSha256: digest(original),
  }));
  async function importPackage(name, mappings) {
    await fs.writeFile(archive, zipFiles([
      ['mod.json', JSON.stringify({ name, files: mappings })],
      ...files.map(row => ['files/' + row.path, replacement]),
    ]));
    const mapped = await inspectPackage(selection);
    return book.add(selection, { name: mapped.name, rows: mapped.entries });
  }

  const id = await importPackage('Equivalent resource locations', files);
  const gameCache = path.join(game, cache);
  const gameAlternate = path.join(game, alternate);
  await assert.rejects(book.install(id, game), /Missing original game files \(2\)/);
  await fs.mkdir(path.dirname(gameCache), { recursive: true });
  await fs.writeFile(gameCache, 'unexpected local resource');
  await assert.rejects(book.install(id, game), /original SHA-256 does not match/i);
  assert.equal(await content(gameCache), 'unexpected local resource');
  await fs.writeFile(gameCache, original);

  const differentStock = await importPackage('Same name with different original', [
    { ...files[0], originalSha256: digest('a different original') }, files[1],
  ]);
  await assert.rejects(book.install(differentStock, game), /Missing original game files \(1\)/);
  assert.equal(await content(gameCache), original);

  assert.deepEqual(await book.install(id, game), { skippedLocations: 1 });
  assert.equal(await content(gameCache), replacement);
  await assert.rejects(fs.stat(gameAlternate), { code: 'ENOENT' });
  const active = (await book.list()).find(mod => mod.id === id);
  assert.deepEqual(active.active.files.map(row => row.target), [cache]);
  assert.equal(await content(path.join(active.dir, 'backups', active.active.id, 'originals', cache)), original);
  await book.uninstall(id);
  assert.equal(await content(gameCache), original);
  await assert.rejects(fs.stat(gameAlternate), { code: 'ENOENT' });

  await fs.mkdir(path.dirname(gameAlternate), { recursive: true });
  await fs.writeFile(gameAlternate, original);
  assert.deepEqual(await book.install(id, game), { skippedLocations: 0 });
  assert.equal(await content(gameCache), replacement);
  assert.equal(await content(gameAlternate), replacement);
  await book.uninstall(id);
  assert.equal(await content(gameCache), original);
  assert.equal(await content(gameAlternate), original);
}

async function checkAPManifest(book, temporary, game, gameA, gameB) {
  const archive = path.join(temporary, 'apmod.zip');
  const selection = { kind: 'zip', paths: [archive] };
  const manifest = {
    id: 'sample-apmod',
    name: 'Sample AP mod',
    resourceBuild: 'fixture-build',
    files: [
      {
        path: 'data/a.pak',
        sha256: digest('AP replacement A').toUpperCase(),
        originalSha256: digest('original A').toUpperCase(),
        equivalentOriginalSha256: [digest('repacked A').toUpperCase()],
      },
      {
        path: 'data/b.pak',
        sha256: digest('AP replacement B').toUpperCase(),
        originalSha256: digest('original B').toUpperCase(),
      },
    ],
    bundles: [{ file: 'irrelevant-internal-bundle.pak' }],
  };
  async function writePackage(dataA = 'AP replacement A', data = manifest) {
    await fs.writeFile(archive, zipFiles([
      ['sample/mod.json', JSON.stringify(data)],
      ['sample/ModInstaller.txt', 'throw "This installer must stay unused"'],
      ['sample/files/mod.json', '{}'],
      ['sample/files/data/a.pak', dataA],
      ['sample/files/data/b.pak', 'AP replacement B'],
    ]));
  }

  await writePackage();
  const mapped = await inspectPackage(selection);
  assert.equal(mapped.manifest, true);
  assert.equal(mapped.name, manifest.name);
  assert.equal(mapped.resourceBuild, manifest.resourceBuild);
  assert.deepEqual(mapped.entries.map(row => [row.source, row.target]), [
    ['sample/files/data/a.pak', 'data/a.pak'], ['sample/files/data/b.pak', 'data/b.pak'],
  ]);
  assert.equal(mapped.entries[0].replacementSha256, digest('AP replacement A'));
  const id = await book.add(selection, {
    name: mapped.name, rows: mapped.entries, resourceBuild: mapped.resourceBuild,
  });
  const entry = (await book.list()).find(row => row.id === id);
  assert.equal(entry.resourceBuild, manifest.resourceBuild);
  assert.deepEqual(await fs.readdir(path.join(entry.dir, 'payload')), ['0', '1']);
  assert.equal(await content(gameA), 'original A');
  await fs.unlink(gameA);
  await fs.unlink(gameB);
  const realGameRoot = await fs.realpath(game);
  await assert.rejects(book.install(id, game), error => {
    assert.match(error.message, /Missing original game files \(2\)/);
    assert.ok(error.message.includes(realGameRoot));
    assert.ok(error.message.includes(manifest.resourceBuild));
    assert.match(error.message, /data\/a\.pak/);
    assert.match(error.message, /data\/b\.pak/);
    return true;
  });
  assert.equal((await book.list()).find(row => row.id === id).active, null);
  await assert.rejects(fs.stat(path.join(entry.dir, 'backups')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(gameA), { code: 'ENOENT' });
  await assert.rejects(fs.stat(gameB), { code: 'ENOENT' });
  await fs.writeFile(gameB, 'original B');
  await fs.writeFile(gameA, 'AP replacement A');
  await assert.rejects(book.install(id, game), /outside this library/);
  await fs.writeFile(gameA, 'repacked A');
  await book.install(id, game);
  assert.equal(await content(gameA), 'AP replacement A');
  assert.equal(await content(gameB), 'AP replacement B');
  await book.uninstall(id);
  assert.equal(await content(gameA), 'repacked A');
  assert.equal(await content(gameB), 'original B');

  await writePackage('damaged payload');
  const count = (await book.list()).length;
  await assert.rejects(book.add(selection, { name: mapped.name, rows: mapped.entries }), /failed verification/);
  assert.equal((await book.list()).length, count);
  assert.equal(await content(gameA), 'repacked A');
  assert.equal(await content(gameB), 'original B');

  await writePackage(undefined, { ...manifest, files: [{ ...manifest.files[0], path: '../outside.pak' }] });
  await assert.rejects(inspectPackage(selection), /unsafe path/);
}

async function check() {
  const temporary = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'azur-replacement-'));
  try {
    const game = path.join(temporary, 'game');
    const source = path.join(temporary, 'mod');
    const manager = path.join(temporary, 'manager');
    await fs.mkdir(path.join(game, 'data'), { recursive: true });
    await fs.mkdir(path.join(source, 'data'), { recursive: true });
    await fs.mkdir(manager);

    const gameA = path.join(game, 'data', 'a.pak');
    const gameB = path.join(game, 'data', 'b.pak');
    const modA = path.join(source, 'data', 'a.pak');
    const modB = path.join(source, 'data', 'b.pak');
    await fs.writeFile(gameA, 'original A');
    await fs.writeFile(gameB, 'original B');
    await fs.writeFile(modA, 'replacement A');
    await fs.writeFile(modB, 'replacement B');
    await fs.writeFile(path.join(source, 'readme.txt'), 'Fixture instructions');

    const directory = path.join(manager, 'replacement_mods');
    let checks = 0;
    let failAt = -1;
    const book = new ReplacementMods(directory, () => {
      if (++checks === failAt) throw new Error('Simulated interrupted write');
    });
    const selection = { kind: 'folder', paths: [source] };
    const folder = await inspectPackage(selection, game);
    assert.deepEqual(folder.entries.map(row => row.target), ['data/a.pak', 'data/b.pak', '']);

    const archive = path.join(temporary, 'mod.zip');
    await fs.writeFile(archive, zipEntry('data/b.pak', 'archive B'));
    const zip = { kind: 'zip', paths: [archive] };
    assert.equal((await inspectPackage(zip, game)).entries[0].target, 'data/b.pak');
    const fromZip = await book.add(zip, { name: 'ZIP example', rows: [{ source: 'data/b.pak', target: 'data/b.pak' }] });

    const mapped = [
      { source: 'data/a.pak', target: 'data/a.pak', originalSha256: digest('original A') },
      { source: 'data/b.pak', target: 'data/b.pak' },
    ];
    await fs.writeFile(path.join(source, 'replacement-mod.json'), JSON.stringify({
      schemaVersion: 1, name: 'Example from manifest', files: mapped,
    }));
    const manifest = await inspectPackage(selection);
    assert.equal(manifest.name, 'Example from manifest');
    assert.equal(manifest.entries[0].originalSha256, mapped[0].originalSha256);

    await assert.rejects(book.add(selection, {
      name: 'Path check', rows: [{ source: 'data/a.pak', target: '../escape.pak' }],
    }), /unsafe path/);
    await assert.rejects(book.add(selection, {
      name: 'File stream check', rows: [{ source: 'data/a.pak', target: 'data/a.pak:stream' }],
    }), /unsafe path/);
    await assert.rejects(book.add(selection, {
      name: 'Alias check', rows: [...mapped, { source: 'data/a.pak', target: 'DATA/A.PAK' }],
    }), /same target/);

    const mod = await book.add(selection, { name: manifest.name, rows: manifest.entries });
    assert.equal(await content(gameA), 'original A');
    assert.equal(await content(gameB), 'original B');
    await fs.writeFile(gameA, 'different version');
    await assert.rejects(book.install(mod, game), /original SHA-256 does not match/);
    assert.equal(await content(gameB), 'original B');
    await fs.writeFile(gameA, 'original A');

    checks = 0;
    failAt = 4; // Second target, after the first target has already been replaced.
    await assert.rejects(book.install(mod, game), /Simulated interrupted write/);
    assert.equal(await content(gameA), 'original A');
    assert.equal(await content(gameB), 'original B');
    assert.equal((await book.list()).find(row => row.id === mod).active, null);
    failAt = -1;

    await book.install(mod, game);
    assert.equal(await content(gameA), 'replacement A');
    assert.equal(await content(gameB), 'replacement B');
    await assert.rejects(book.install(fromZip, game), /already installed and replaces/);

    const instanceAfterRestart = new ReplacementMods(directory, () => {});
    const active = (await instanceAfterRestart.list()).find(row => row.id === mod).active;
    assert.equal(active.gameRoot, await fs.realpath(game));
    assert.equal(active.phase, 'installed');
    const backup = path.join(directory, mod, 'backups', active.id);
    assert.equal(await content(path.join(backup, 'originals', 'data', 'a.pak')), 'original A');
    await fs.writeFile(gameB, 'updated B');
    await assert.rejects(instanceAfterRestart.uninstall(mod), /changed this file/);
    assert.equal(await content(gameB), 'updated B');
    assert.equal(await content(gameA), 'replacement A');
    await fs.writeFile(gameB, 'replacement B');

    // Simulate exiting after restoring one target with the active journal still present.
    await fs.writeFile(gameA, 'original A');
    await fs.writeFile(path.join(directory, mod, 'active.json'), JSON.stringify({ ...active, phase: 'restoring' }));
    await instanceAfterRestart.uninstall(mod);
    assert.equal(await content(gameA), 'original A');
    assert.equal(await content(gameB), 'original B');
    assert.equal(await content(path.join(backup, 'originals', 'data', 'a.pak')), 'original A');
    assert.equal(JSON.parse(await content(path.join(backup, 'record.json'))).phase, 'restored');

    const loneFile = path.join(source, 'data', 'a.pak');
    const loose = { kind: 'files', paths: [loneFile] };
    assert.equal((await inspectPackage(loose, game)).entries[0].target, '');
    const external = path.join(temporary, 'external');
    await fs.mkdir(external);
    await fs.writeFile(path.join(external, 'a.pak'), 'outside game');
    await fs.symlink(external, path.join(game, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const redirected = await book.add(loose, { name: 'Linked target', rows: [{ source: 'a.pak', target: 'link/a.pak' }] });
    await assert.rejects(book.install(redirected, game), /file link|unsafe path/);
    assert.equal(await content(path.join(external, 'a.pak')), 'outside game');

    await book.install(fromZip, game);
    assert.equal(await content(gameB), 'archive B');
    await book.uninstall(fromZip);
    assert.equal(await content(gameB), 'original B');

    await checkAPManifest(book, temporary, game, gameA, gameB);
    await checkResourceAlternates(book, temporary, game);

    await withReplacementLock(async () => {
      await assert.rejects(withReplacementLock(() => {}), /another mod manager/i);
      if (process.platform === 'win32') {
        const run = promisify(execFile);
        const code = "require('./lib/replacement-lock').withReplacementLock(() => {}).then(() => process.exitCode = 2, () => console.log('Locked'))";
        const { stdout } = await run(process.execPath, ['-e', code], { cwd: path.join(__dirname, '..') });
        assert.match(stdout, /Locked/);
      }
    });
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

check().then(() => console.log('Replacement import, install, restore, and conflict checks passed')).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
