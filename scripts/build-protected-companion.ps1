$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$output = Join-Path $root 'dist-companion'
$companion = Join-Path $output 'AzurModCompanion'
$engine = Join-Path $companion 'bundle\engine'
$compilerSource = Join-Path $root 'native\azur-elevated.cpp'
$helper = Join-Path $companion 'AzurModLaunch.exe'

$vswhere = Join-Path ([Environment]::GetEnvironmentVariable('ProgramFiles(x86)')) 'Microsoft Visual Studio\Installer\vswhere.exe'
$install = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (!$install) { throw 'Visual Studio C++ build tools were not found.' }
Import-Module (Join-Path $install 'Common7\Tools\Microsoft.VisualStudio.DevShell.dll')
Enter-VsDevShell -VsInstallPath $install -SkipAutomaticLocation -DevCmdArguments '-arch=x64 -host_arch=x64'

[void](New-Item -Path $engine -ItemType Directory -Force)
if (Test-Path $helper) { Remove-Item -LiteralPath $helper }
$object = Join-Path $output 'azur-elevated.obj'
$compilerArgs = @(
  '/nologo', '/std:c++17', '/utf-8', '/W4', '/EHsc', '/O2', '/MT', '/GS', '/DUNICODE', '/D_UNICODE',
  "/Fo$object", "/Fe$helper", $compilerSource,
  '/link', '/DYNAMICBASE', '/NXCOMPAT', '/HIGHENTROPYVA', '/guard:cf',
  'bcrypt.lib', 'shell32.lib', 'ole32.lib', 'advapi32.lib', 'user32.lib', 'uuid.lib'
)
& cl.exe @compilerArgs
if ($LASTEXITCODE -ne 0 -or !(Test-Path $helper)) { throw 'The native companion did not build.' }
Remove-Item -LiteralPath $object

# Stage only reviewed runtime files. Mods are provisioned explicitly in the protected copy.
$assets = @(
  'd3d11.dll', '3dmloader.dll', 'd3dx.ini', 'APMI\main.ini',
  'AzurLua\AzurLuaBootstrap.dll', 'AzurLua\AzurLuaHost.dll',
  'AzurLua\runtime\bootstrap.lua', 'AzurLua\LICENSE',
  '3DMigoto\COPYING.txt', '3DMigoto\LICENSE.GPL.txt'
)
foreach ($asset in $assets) {
  $dest = Join-Path $engine $asset
  [void](New-Item -Path (Split-Path -Parent $dest) -ItemType Directory -Force)
  Copy-Item -LiteralPath (Join-Path $root "bundle\engine\$asset") -Destination $dest -Force
}
$ini = Join-Path $engine 'd3dx.ini'
$config = Get-Content -LiteralPath $ini -Raw
if ($config -notmatch '(?m)^target\s*=\s*AzurPromilia\.exe\r?$') {
  throw 'The default 3DMigoto target was not found.'
}
$config = $config -replace '(?m)^target\s*=\s*AzurPromilia\.exe(?=\r?$)', 'target = AzurPromiliaJP.exe'
[System.IO.File]::WriteAllText($ini, $config, [System.Text.UTF8Encoding]::new($false))
Copy-Item -LiteralPath (Join-Path $root 'LICENSE') -Destination (Join-Path $companion 'LICENSE.txt')
Copy-Item -LiteralPath (Join-Path $root 'THIRD-PARTY-NOTICES.md') -Destination $companion
Copy-Item -LiteralPath (Join-Path $root 'PROTECTED-JP-LAUNCH.md') -Destination $companion

$hash = (Get-FileHash -LiteralPath $helper -Algorithm SHA256).Hash.ToLowerInvariant()
@{sha256 = $hash} | ConvertTo-Json -Compress | Set-Content -Path (Join-Path $root 'lib\protected-companion.json') -Encoding utf8NoBOM

# A writable/unprotected copy may never request UAC or create a game process.
$fixture = Join-Path $engine 'AzurPromiliaJP.exe'
$bad = Start-Process -FilePath $helper -ArgumentList '--invalid' -Wait -PassThru -NoNewWindow
if ($bad.ExitCode -ne 2) { throw "Malformed request was not rejected (exit $($bad.ExitCode))." }
foreach ($mode in '--request', '--elevated') {
  $arguments = @($mode, ('"' + $fixture + '"'), ('0' * 64), 'visual')
  $result = Start-Process -FilePath $helper -ArgumentList $arguments -Wait -PassThru -NoNewWindow
  if ($result.ExitCode -ne 5) { throw "Writable companion was not rejected (exit $($result.ExitCode))." }
}
$zip = Join-Path $output 'AzurModCompanion-Windows-x64.zip'
Compress-Archive -LiteralPath $companion -DestinationPath $zip -Force
Write-Host "Built companion with SHA-256 $hash"
