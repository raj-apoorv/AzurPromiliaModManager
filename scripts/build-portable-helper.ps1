$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$output = Join-Path $root '.portable-helper'
$helper = Join-Path $output 'AzurPortableLaunch.exe'
$source = Join-Path $root 'native\azur-portable.cpp'
$object = Join-Path $output 'azur-portable.obj'

$vswhere = Join-Path ([Environment]::GetEnvironmentVariable('ProgramFiles(x86)')) 'Microsoft Visual Studio\Installer\vswhere.exe'
$install = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (!$install) { throw 'Visual Studio C++ build tools are required to build the portable helper.' }
Import-Module (Join-Path $install 'Common7\Tools\Microsoft.VisualStudio.DevShell.dll')
Enter-VsDevShell -VsInstallPath $install -SkipAutomaticLocation -DevCmdArguments '-arch=x64 -host_arch=x64'

[void](New-Item -Path $output -ItemType Directory -Force)
$args = @(
  '/nologo', '/std:c++17', '/utf-8', '/W4', '/EHsc', '/O2', '/MT', '/GS', '/guard:cf',
  '/DUNICODE', '/D_UNICODE', "/Fo$object", "/Fe$helper", $source,
  '/link', '/DYNAMICBASE', '/NXCOMPAT', '/HIGHENTROPYVA', '/guard:cf',
  'bcrypt.lib', 'shell32.lib', 'ole32.lib', 'advapi32.lib', 'user32.lib'
)
& cl.exe @args
if ($LASTEXITCODE -ne 0 -or !(Test-Path $helper)) { throw 'The portable helper did not build.' }
Remove-Item -LiteralPath $object

$hash = (Get-FileHash -LiteralPath $helper -Algorithm SHA256).Hash.ToLowerInvariant()
$manifest = @{sha256 = $hash} | ConvertTo-Json -Compress
[System.IO.File]::WriteAllText((Join-Path $root 'lib\portable-launch-integrity.json'), $manifest,
  [System.Text.UTF8Encoding]::new($false))

# These commands exercise the production parser and fail before UAC or game start.
$bad = Start-Process -FilePath $helper -ArgumentList '--invalid' -Wait -PassThru -NoNewWindow
if ($bad.ExitCode -ne 2) { throw "Malformed request was not rejected (exit $($bad.ExitCode))." }
foreach ($mode in '--request', '--elevated') {
  $fixture = Join-Path $output 'AzurPromiliaJP.exe'
  $arguments = @($mode, ('"' + $fixture + '"'), ('0' * 64), 'visual')
  $result = Start-Process -FilePath $helper -ArgumentList $arguments -Wait -PassThru -NoNewWindow
  if ($result.ExitCode -ne 5) { throw "Standalone helper was not rejected (exit $($result.ExitCode))." }
}
Write-Host "Built and checked the portable JP launch helper: $hash"
