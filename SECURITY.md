# Building and reviewing the hardening branch

This branch changes the source from the original v0.1.3 snapshots. It does not retroactively change the ZIP offered by upstream. The Windows build workflow uses Electron 45.8.2 from the official Electron release. The publish-oriented portable build requires code signing. The workflow uploads Windows build artifacts.

## Changes that affect use

- Open the manager as a normal Windows user. Selecting the official JP executable and launching with mods uses a portable native helper with Windows UAC. The helper receives a fixed request containing the selected game path, fingerprint, and Lua choice. It independently checks the game and fixed, bundled loader paths. It reports status and the initial game PID via its exit code.
- The portable build is for a trusted Windows account and folder. A separate program that can replace files in the portable app or game directory is outside the import checks. The modded JP game runs with administrator rights after UAC, so only enable mods you trust with those permissions. Use the protected companion build if you need a protected-file boundary for the elevated launcher.
- Select the official game EXE again after installing this branch or updating the game. The manager stores the SHA-256 of the exact selected executable. This detects changes after selection and does not by itself verify its publisher.
- The manager uses the bundled DLLs and checks their SHA-256 before injection. Old custom DLL paths, auto-clean, launcher mode, and custom launch arguments are ignored. Imported global settings are restricted to theme and window preferences.
- ZIP and folder imports start disabled. RAR and 7z are not accepted by the manager. Inspect those archives separately before using the folder import. A ZIP is limited to 10,000 entries, a 2 GiB total extraction, and at most 1 GiB per file. Links, executable files in mods, and paths that collide on Windows are rejected.
- Enabling a mod requires a confirmation. The file checks report Lua scripts and possible sensitive API references, block executable files and external INI or shader paths, and repeat before JP launch. A file check cannot certify a mod as safe. Lua scripts are code running in the game process and should only be enabled from trusted sources. Restart the game after changing active mods. Manual reload sends a normal reload key only when the verified game is in the foreground.
- Cleanup displays the exact files eligible for the Recycle Bin. It does not recursively remove existing game Mods or APMI folders. Replaced mods are retained in mods/.backups.

## Before distributing a build

Use a clean Windows x64 environment, run the Windows build check, and verify the direct launch and the Lua opt-in against an official game copy. Validate code signing and compare packaged files to this commit. The current library hashes identify reviewed repository DLL bytes. Their publisher and exact upstream build provenance still require independent verification. In particular, a matching hash does not make an untrusted native DLL safe to inject.

Some inherited npm lock entries still omit registry integrity metadata. Regenerate the lockfile from the official npm registry in a trusted environment and review that diff before distributing binaries. Where supported, verify npm registry signatures as well. Save the release ZIP digest and signing identity alongside the exact source revision.

The ZIP parser is vendored from [yauzl 3.4.0](https://github.com/thejoshwolfe/yauzl/tree/f5798e15204ffbb9a428b00217e4659684a41b0f) and [pend 1.2.0](https://github.com/andrewrk/node-pend/tree/1.2.0). The MIT license files include pend, yauzl, and the buffer-crc32 fallback notice. The only integration edit is the local pend import in fd-slicer.js.
