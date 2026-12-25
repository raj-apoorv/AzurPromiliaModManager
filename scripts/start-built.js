'use strict';

const path = require('path');
const { spawn } = require('child_process');

if (process.platform !== 'win32') throw new Error('AzurModManager requires Windows.');
const exe = path.join(__dirname, '..', 'dist', 'win-unpacked', 'AzurModManager.exe');
const child = spawn(exe, [], { cwd: path.dirname(exe), stdio: 'inherit' });
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code ?? 1; });
