# JP administrator launch from the portable manager

The portable manager runs with normal Windows permissions. The separate AzurModLaunch companion handles the JP administrator launch. It uses the original suspended start, bundled loader, and resume sequence. Windows asks for administrator approval on each launch.

## Prepare the protected companion

1. Download the portable manager and the matching AzurModCompanion archive from the same release. Compare both files to SHA256SUMS.txt before extracting.
2. Copy the complete AzurModCompanion folder into the system Program Files directory. Approve Windows' administrator prompt for that copy. Use a copy so Windows can apply permissions from the destination. The resulting path is usually `C:\Program Files\AzurModCompanion\AzurModLaunch.exe`.
3. The JP game must also be in an administrator-protected location on a fixed local Windows drive with persistent file permissions. Program Files is one example. An existing installation can be used if its directories and files meet the same protection checks. The companion rejects directories, links, and files it cannot verify as protected.
4. Add only trusted mods to the protected runtime as an administrator. Visual mods go in `AzurModCompanion\bundle\engine\Mods`. AzurLua uses `AzurModCompanion\bundle\engine\AzurLua\mods` and its protected `enabled.ini`. The portable mod library and the protected runtime have separate mod files. A mod enabled in the portable library is not automatically added to the protected runtime.

The protected helper checks file ownership as well as write permissions. If Windows assigns your ordinary user account ownership when copying, open the folder's advanced Security settings as an administrator and set ownership for the folder, subfolders, and files to the built-in Administrators group. Preserve restrictive Program Files permissions. The helper reports the first path it cannot verify.

## Launch

Close Azur Promilia and exit the official launcher. In the portable manager, select the official `AzurPromiliaJP.exe`, open the launch menu, and choose **JP administrator launch**. Set **Load AzurLua by default** to enable or disable AzurLua for this launch. Windows prompts for elevation and the companion shows a confirmation with the game and runtime locations.

The administrator launch elevates the game and the mods installed in the protected runtime. Use this mode only with mods you trust to run as an administrator.

## Trust boundary

The portable build pins the companion executable and holds a read lease on it while requesting launch. The elevated companion uses a fixed location and accepts the selected JP executable, its SHA-256, and a choice of visual-only or Lua mode. It independently checks the executable, its protected game directory, and the bundled engine files. It returns a status and PID through its process exit code. There is no writable request file, response filename, arbitrary DLL input, or administrator Electron renderer.
