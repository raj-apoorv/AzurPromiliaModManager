# Azur Mod Manager

《蓝色星原：旅谣》(Azur Promilia) 的 Mod 管理器。

把 Mod 拖进来就能用，不用管它是什么格式、套了几层文件夹（7z自己解压去）。

纯 Electron（JavaScript / HTML / CSS）。

---

## 功能

- **三个区服都能用** —— 国服 / 台服 / 日服，自动认目录、自动配对启动参数
- **拖拽导入** —— 文件夹、`.zip`、`.rar`、`.7z` 直接拖进窗口
- **自动识别** —— 自动找 Mod 根目录（最多 12 层），自动判断类型
- **一键启动** —— 启动游戏并注入加载器，自动请求管理员权限
- **开关切换** —— 游戏运行中也能启用/禁用，自动热重载
- **设置面板** —— 读取 Mod 自带的 `config.ui.json` 生成界面
- **冲突检测** —— 分三档：确定冲突 / 可能干扰 / 只是提示
- **双主题** —— 暖色（默认）和赛博

---

## 支持的区服

| 区服 | 游戏目录名 | 主程序 | 官方启动器 |
| --- | --- | --- | --- |
| 国服（B 服同） | `AzurPromilia_Game` | `AzurPromilia.exe` | `launcher.exe` |
| 台服 | `AzurPromilia_TC_game` | `AzurPromilia.exe` / `AzurPromiliaTC.exe` / `AzurPromilia_TC.exe` / `AzurPromiliaGlobal.exe` | `launcher.exe` / `AzurPromilia_TC_Gamelauncher.exe` / `AzurPromiliaLauncher.exe` |
| 日服（Yostar） | `AZUPRO_JP` | `AzurPromiliaJP.exe` / `AzurPromilia.exe` | `AZUPRO_JP_Gamelauncher.exe` / `launcher.exe` |

三个区服**不用手动选**，程序看游戏目录名就知道是哪个服。

台服的主程序名标了四种可能写法，是因为同一款游戏在不同地区发行时改名过；
程序会把这几个名字都试一遍，谁存在用谁。都不存在的话，点「选择游戏 exe」
手动选一次就行（见下一节）。

启动参数统一是 `-dx11 -start=azurpromilia_launcher`，来自各区服自带的
`game-launcher-config.json`。少了 `-start=…` 游戏会弹「请使用启动器启动」并退回登录页。

---

## 下载

到 **[Releases](../../releases/latest)** 页面下载最新的 `AzurModManager-0.1.3.zip`，解压即用，**绿色版，不用安装**。

解压后得到：

```
AzurModManager-0.1.3\
├── AzurModManager.exe      ← 双击这个
├── resources\              程序本体和引擎
├── 3DMigoto-LICENSE\       第三方组件许可证
├── THIRD-PARTY-NOTICES.md  第三方许可声明
├── LICENSE.txt             本项目许可证（GPL-3.0）
└── *.dll                   运行库
```

第一次导入 Mod 后，程序会在 exe 同级自动创建 `mods\` 作为 Mod 仓库。
整个文件夹可以放到任意位置，`mods\` 会跟着走。

---

## 快速开始

### 1. 打开程序

双击 `AzurModManager.exe`。

### 2. 确认游戏路径

窗口顶部应该显示你的游戏目录，类似：

```
D:\AzurPromilia\AzurPromilia_Game      ← 国服
D:\AzurPromilia\AzurPromilia_TC_game   ← 台服
D:\AZUPRO_JP                           ← 日服
```

**没显示、显示错了、或者显示「还没选择游戏 exe」**，点右上角的
**「选择游戏 exe」** 按钮。

注意：这里选的是**一个 .exe 文件**，不是文件夹。

- 国服：选游戏目录里的 `AzurPromilia.exe`
- 台服：选 `AzurPromilia.exe`（也可能叫 `AzurPromiliaTC.exe` 之类）
- 日服：选 `AzurPromiliaJP.exe`

认不出该选哪个的话：进到游戏目录里，选那个**图标是游戏图标、体积最大**
的 exe，一般就对了。

选错了也不要紧，程序会拦一下：

- 你选的是崩溃处理器、反作弊之类的 exe → 程序发现同一目录里有真正的主程序，
  会自动换成正确那个，弹个提示告诉你换了。
- 你选的目录里根本没有主程序 → 会告诉你「这个目录里没有认识的游戏主程序」，
  并列出它在找哪些文件名。这时候回去重新选。

### 3. 装 Mod

把 Mod 文件夹或者压缩包**直接拖进窗口**。

窗口会变暗显示「松手即可导入」，松手后等两秒，Mod 出现在「Mod 库」里就算成功。

**不用提前解压，也不用整理文件夹结构。**

### 4. 启动游戏

点「启动游戏」。

**会弹 UAC 窗口，必须点「是」**，点「否」游戏能开但 Mod 不生效。

### 5. 进游戏

Mod 生效。

---

## 装 Mod 的细节

### 能拖什么

| 形式                         | 支持          |
| -------------------------- | ----------- |
| 文件夹（里面有 `mod.ini` 或任意 ini） | ✅           |
| 套了好几层文件夹                   | ✅（最多找 12 层） |
| `.zip` / `.rar` / `.7z`    | ✅           |
| 一次拖好几个                     | ✅           |
| 混着不相关的文件                   | ✅（会自动跳过）    |

### 压缩包怎么解

程序自动找系统里的工具：

- `.zip` → 系统自带 `tar.exe`（Windows 10 1803+ 都有）
- `.rar` → WinRAR 的 `UnRAR.exe` 或 7-Zip
- `.7z` → 7-Zip

没装的话，`.rar` / `.7z` 会提示你去装 7-Zip。

### 装完之后

Mod 出现在列表里，默认是**启用**状态。

但**还没进游戏目录**——真正部署发生在点「启动游戏」的时候。

### 删 Mod

卡片右下角「⋯」→ 删除。仓库和引擎里的副本会一起清掉。

---

## 启动游戏的三个选项

| 选项           | 干什么              | 什么时候用      |
| ------------ | ---------------- | ---------- |
| **只启动游戏**    | 直接拉起游戏并注入        | 官方启动器已经开着了 |
| **启动器 + 注入** | 先开官方启动器，等它拉游戏再注入 | 需要启动器做更新检查 |
| **纯原版**      | 不注入              | 排查问题       |

启动前会自动检查：游戏路径、官方启动器是否在跑、游戏目录有没有外来 DLL。

---

## 启用 / 禁用

点卡片上的开关就行。

**游戏运行中也能切**：

- 游戏没开 → 只改文件
- 游戏在跑 → 改完自动发 `Ctrl+Alt+F10` 让 3DMigoto 重载

不同 Mod 类型的热重载能力不同：

| 类型                | 热重载      |
| ----------------- | -------- |
| 3DMigoto（模型 / 贴图） | ✅ 有效     |
| AzurLua（脚本）       | ❌ 必须重启游戏 |

**注意**：3DMigoto 的重载会清除 Mod 的保存设置（某些 Mod 的开关状态会回到默认）。

---

## 冲突检测

每次打开、每次切换开关、每次导入删除后自动检查。只检查**已启用**的 Mod。

结果分三档，一眼就能分出轻重：

| 档位 | 颜色 | 意思 | 要不要管 |
| --- | --- | --- | --- |
| **冲突** | 红 | 确定装不下两个，必有一个不生效 | 必须处理 |
| **警告** | 黄 | 很可能互相干扰，也可能没事 | 出问题再管 |
| **提示** | 灰 | 正常现象，纯粹的说明 | 不用管 |

侧边栏「冲突」旁边的红点**只数红色和黄色的**。灰色提示不占红点——
不然一堆没问题的东西天天在角落亮个数字，等于没有红点。

列表**按严重程度从高到低排**：红色在最前，黄色其次，灰色垫底。
所以第一张卡永远是最该处理的那条，不用往下翻着找。

### 会报的几种情况

| 类型 | 档位 | 说明 |
| --- | --- | --- |
| 标识重复 | 红 | 两个 AzurLua Mod 用了同一个 id，只会加载其中一个 |
| 快捷键重复 | 红 | 两个 Mod 抢同一个按键 |
| 同时修改同一对象 | 黄 | 两个 AzurLua Mod 写同一个游戏对象 |
| 改了同一块几何 | 黄 | 两个 3DMigoto Mod 替换同一块模型 |
| 大面积重叠 | 黄 | 两个 3DMigoto Mod 有大量 hash 重复，基本可以确定是同一个模型的不同版本 |
| 共用着色器 | 灰 | 多个 Mod 引用了同一批公共蒙皮/光照着色器，正常现象 |
| 扫描异常 | 灰 | 某个 Mod 的文件读不全（被占用 / 格式怪），不影响别的 Mod |

### 为什么三个模型 Mod 只报一条灰的

**因为那本来就不是冲突。**

多个角色的外观 Mod 之间，几乎必然共用几个「蒙皮着色器」的 hash——
这是游戏给所有角色共用的渲染管线，不是模型本身。以前这种会被逐对列出来，
4 个 Mod 刷 6 条、10 个 Mod 刷 45 条，整页灰色卡片，真正的警告反而被埋了。

现在这种**被 3 个以上 Mod 同时引用**的 hash 会合并成一条提示，
一眼带过就行。

### 判断「到底谁在抢」的依据

3DMigoto 的 Mod 替换模型靠 hash。但光有 hash 不够——决定替换哪一块的，
是 `index_count`（几何块的数量）：

- `hash + index_count` 都对上 → **确定是同一块几何** → 红色
- 只有裸 hash 对得上、没标 `index_count` → 只能算「可能」→ 看重叠规模：
  重叠几处 → 灰色（公共着色器）；重叠几十处 → 黄色（大概率同一个模型）

---

## 常见问题

### 游戏启动后闪一下就没了

先用「纯原版」模式试试，确认游戏本身能跑。

能跑 → 是注入的问题，看 `bundle\engine\AzurLua\logs\` 最新日志。

### 弹窗说「检测到非法劫持模块」

游戏反作弊检测到 `d3d11.dll` 了。这是正常的——它就是 3DMigoto 的注入器。

### Mod 装了但没变化

按顺序试：

1. 点「热重载」
2. 切场景或重进角色
3. 重启游戏
4. 还是不行 → 可能 Mod 和游戏版本不匹配

**版本不匹配怎么判断**：Mod 靠 hash 认模型，游戏更新后 hash 变了就静默失效。把 `d3dx.ini` 的 `hunting = 0` 改成 `1`，进游戏按小键盘 `0` 抓当前 hash 对比。

### 日服 / 台服启动了，但 Mod 一个都没生效

先确认游戏路径对上了、且点「启动游戏」时 UAC 弹窗点了「是」。

都做了还不生效，去「诊断」页看 **`d3dx.ini target`** 这一行：

- 显示你的主程序名（比如 `AzurPromiliaJP.exe`）→ 正常
- 显示红色，说「现在是 X，应该是 Y」→ 正常启动时会自动改。如果你刚手动改过
  `d3dx.ini`，点一次「启动游戏」就同步好了。

3DMigoto 拿 `target` 和游戏 exe 名逐字比对，对不上就直接不加载，而且**不报错**。
这是日服 / 台服最容易踩的坑。

### 提示「这个目录里没有认识的游戏主程序」

说明选的目录不对，或者游戏更新后主程序改名了。

回到游戏目录里，选那个**图标是游戏图标、体积最大**的 exe。
程序会记住这个目录，下次直接用。

### 提示「找不到官方启动器」

只有「启动器 + 注入」模式才需要官方启动器。用「只启动游戏」模式可以完全绕过它。

### 拖进去没反应

确认拖的是文件夹或压缩包，不是单个文件。

### 「打开仓库」没反应

v0.1.0 已修复。仓库现在在 `exe 同级目录\mods\`。

---

## Replacement Mods

Use **Replacement Mods** for packages that supply entire files to copy over existing game files. Select the game executable, then open the tab and choose **Import Folder**, **Import ZIP**, or **Add Files**. Extract RAR and 7z packages first and select their extracted folder.

Packages with a supported `mod.json` or `replacement-mod.json` go straight into the library. Open **Target files** on the mod's card to see the paths. For packages without a manifest, enter the paths using the mod's instructions. Importing copies only the mapped files into `replacement_mods` next to the app.

AP mods use a `mod.json` manifest at the package root or inside a wrapper folder. Each entry in `files` uses `path` as both the game-relative destination and the path under the package's `files/` folder. The manager verifies the payload against `sha256` and accepts an original matching `originalSha256` or an author-listed `equivalentOriginalSha256`. It backs up the exact original it finds. Installer scripts and internal bundle metadata are unused.

If installation reports missing originals, use the game folder and missing paths shown in the message to check the selected client. The mod card shows the required resource build when the imported manifest provides one. A mod for a different build may need a compatible version.

An AP manifest may list the same `.r` resource in several game locations. When the file name, replacement SHA-256, and accepted original SHA-256 values are identical, the manager can use the listed copies that are present. Each present copy must pass its hash checks. It backs up and restores the locations it actually replaces.

Close the game, official launcher, and any updater before choosing **Install** or **Uninstall**. Install backs up each original outside the game and verifies any supplied original hash. Uninstall restores the recorded originals and stops if a target has unexpected contents. Mods with overlapping targets must be installed separately. Keep the original backups and records under `replacement_mods` when moving or updating the portable app. If an operation is interrupted, the tab offers **Restore originals**.

A package can include a UTF-8 `replacement-mod.json` manifest at its root or inside a wrapper folder. Source paths are relative to the manifest and target paths are relative to the game directory.

```json
{
  "schemaVersion": 1,
  "name": "Example replacement mod",
  "files": [
    { "source": "files/example.pak", "target": "Content/Paks/example.pak" }
  ]
}
```

An optional `originalSha256` on each entry checks the clean game file against the mod author's expected hash. This tab handles replacement of existing files. Installing dependencies, applying binary patches, editing the registry, or running an installer requires the package's original instructions.

## 界面语言 / Language

设置 → 外观 → 「界面语言 / Language」可选 跟随系统 / 简体中文 / English，切换后界面会重新加载。
默认显示英文，可切换为简体中文或跟随系统。

English is the default. The language setting under **Settings → Appearance → Language** also offers Simplified Chinese and Follow system. The window reloads after switching.

Selecting or dropping a mod opens a review before import. The review checks folders and ZIP files for scripts, executable files, and unusual configuration references. The review also tells you when the checker reaches its limits or cannot preview an archive. Choose **Continue import** to use the original importer with the selected files.

**给开发者：**

- 源码里的中文原文就是翻译的 key：`t('需要管理员权限')`；带变量时用 `t('已导入 {0} 个 Mod', n)`。
  中文界面直接用原文，英文在 `lib/locales/en.json`，查不到时退回中文。实现见 `lib/i18n.js`。
- `ui/index.html` 里的静态文字不用改，启动时由 `ui/app.js` 的 `translateStatic()` 按 `en.json` 替换。
- 新增或修改了界面文字后跑一次 `node scripts/check-i18n.js`，会列出缺英文翻译的 key、没包 `t()` 的中文和不再使用的条目。
- 主进程（`main.js`、`lib/`）里不要在模块顶层调用 `t()`：语言是启动后才设定的，而且可以随时切换。
- 加新语言：放一个 `lib/locales/<代码>.json`，再在 `lib/i18n.js` 的 `LANGS` 里加一行。

## 从源码运行

需要 Node.js 18+。

```bash
npm install
npm start
```

## 构建

```bash
# 文件夹版（推荐）
npx electron-builder --win --dir

# 便携版（单文件）
npm run dist
```

国内网络建议先设镜像：

```powershell
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
```

---

## 加载器版本（3DMigoto / XXMI）

当前内置：**XXMI-Libs-Package v1.4.5**（2026-12-06）。

`bundle\engine\` 里跟加载器有关的就三个文件：

| 文件 | 作用 | 缺了会怎样 |
| --- | --- | --- |
| `d3d11.dll` | 3DMigoto 本体，注入进游戏后接管 D3D11 | Mod 全部不生效 |
| `3dmloader.dll` | 它的配套模块，由它自己按需加载 | 注入报错 1114 |
| `d3dcompiler_47.dll` | HLSL 编译运行库 | 注入报错 1114 |

### 怎么确认版本

右键 `bundle\engine\d3d11.dll` → 属性 → 详细信息 → 文件版本。显示 `1.4.5.0` 就是对的。

### 这个版本改了什么

- CPU 占用小幅下降
- 修了一个 pool 复制的 bug：`PoolA[0:18] = ref PoolB[0:18]` 以前会被当成整个 pool 的复制
- 代码库升级到 C++20

### 1.4.5 和 1.4.4 的一个区别

新版**去掉了 12 个 D3D12 相关的导出函数**（`D3D12CreateDevice`、`D3D12GetInterface` 等），
只剩 7 个 D3D11 / DXGI 导出。

这是**正常的**，因为这套加载器只服务 DX11。对本游戏没有影响——
它走 `-dx11`，只会用到 `D3D11CreateDeviceAndSwapChain`。

但如果哪天游戏强制走 DX12，这份 `d3d11.dll` 就顶不上了：DX12 下游戏根本不会去加载
`d3d11.dll`，加载器也就不会被调用。

### 怎么回滚

`bundle\engine\` 里留着三个旧版本备份：

| 文件 | 版本 |
| --- | --- |
| `d3d11-v144.dll.bak` | 1.4.4（上一版，日服实测可用） |
| `d3d11-v133.dll.bak` | 1.3.3（日服会崩，仅存档） |
| `3dmloader-v144.dll.bak` | 配套的 1.4.4 loader |

回滚步骤：

1. 把 `d3d11.dll` 改名为 `d3d11-v145.dll.bak`（留个底）
2. 把 `d3d11-v144.dll.bak` 改名为 `d3d11.dll`
3. 把 `3dmloader.dll` 删掉，`3dmloader-v144.dll.bak` 改名为 `3dmloader.dll`
4. `d3dcompiler_47.dll` 两个版本一样，不用动

> 注意：这些 `.bak` 文件不会被打进发布包（`.gitignore` 里排除了），
> 想长期留着回滚就别删。

### 系统依赖

`3dmloader.dll` 需要 **VC++ 2015-2022 运行库**（`MSVCP140.dll`、`VCRUNTIME140.dll`）。
Win10/11 装了游戏基本都自带，本机实测版本 14.50.35719.0。

换机器如果注入报 **1114**，先查这个：

```powershell
Test-Path C:\Windows\System32\MSVCP140.dll
Test-Path C:\Windows\System32\VCOMP140.DLL
```

两个都是 `True` 才算齐。

### 换加载器之后怎么自查

`scripts\` 下有四个不用开游戏就能跑的工具：

```powershell
# 1) 加载器的架构、导出函数（改动前后对比用）
node scripts\pecheck.js bundle\engine\d3d11.dll

# 2) 它依赖哪些外部 DLL（缺依赖会表现为注入报 1114）
node scripts\peimports.js bundle\engine\d3d11.dll bundle\engine\3dmloader.dll

# 3) 实测能不能被进程加载
#    正常结果是「返回 NULL，GetLastError = 1114」——
#    因为当前进程不是游戏，3DMigoto 主动拒绝，这正是它该有的表现。
#    如果报 126，说明依赖缺失；报 193，说明位数不对。
node scripts\loadtest.js

# 4) 引擎 / 区服 / target 同步 / 诊断页的回归
node scripts\verify-core.js
```

---

## 已知限制

- 只支持 Windows + DX11
- AzurLua 脚本的热重载只对 `main.lua` 生效
- 热键只能读不能改
- **台服的主程序名是推测的**：`AzurPromilia.exe` / `AzurPromiliaTC.exe` /
  `AzurPromilia_TC.exe` / `AzurPromiliaGlobal.exe` 四种都认，但没在真机上逐个验过。
  如果四个都不中，点「选择游戏 exe」手动选一次即可，其余流程照走。
- 日服的 Mod 效果（模型有没有真的换上去）没有实测，只验证了注入本身成功。
- 加载器 v1.4.5 已验证：注入成功、游戏正常运行、AzurLua 宿主加载完成
  （2026-12-07 23:54 日服实测，`HOST_LOADED`）。
  Mod 的视觉效果还需要你进游戏自己看一眼。
- Mod 效果依赖游戏版本，游戏更新后可能失效
- 游戏反作弊可能拦截注入

---

## 更新记录

### 0.1.3

修复 0.1.2 点「启动游戏」后一直转圈、最后报「提权执行超时」的问题。0.x 均为测试版本。

这一版连着修了三个层次的故障，前一个不通就暴露不出后一个。

**第一层：提权子进程读不到脚本**

打包时 `lib/` 被压进了 `app.asar`。子进程以 `ELECTRON_RUN_AS_NODE=1`
运行时读不了 asar 归档里的文件，`launch-worker.js` 一启动就 `ENOENT` 退出，
结果文件永远不生成。

修法：`asarUnpack` 从只解 `launch-worker.js` 改成解整个 `lib/**/*`
（worker 还要 `require('./win32')`，只解一个文件会接着报 `MODULE_NOT_FOUND`）。

**第二层：提权后环境变量丢失（这一层才是「点了没反应」的真凶）**

`Start-Process -Verb RunAs` 走 ShellExecute，**不继承调用方的环境变量**。
所以下面这种写法是无效的：

```powershell
$env:ELECTRON_RUN_AS_NODE='1'     # 只影响 PowerShell 自己
Start-Process -FilePath 'AzurModManager.exe' -Verb RunAs
```

提权后的进程拿不到这个变量，`AzurModManager.exe` 就把自己当 GUI 程序启动 ——
开窗口、建渲染进程、正常退出，**完全不执行传进去的 .js**。

修法：用 `cmd.exe` 当提权目标，让变量在提权**之后**、启动 exe **之前**设置：

```powershell
Start-Process -FilePath cmd.exe `
  -ArgumentList '/c', 'set ELECTRON_RUN_AS_NODE=1&& "exe" "worker.js" "req.json"' `
  -Verb RunAs
```

**第三层：超时判定方式本身有错**

判据只能认**结果文件本身**，不能认进程状态：

- `$p.WaitForExit(毫秒)` 对提权进程失效（实测设 3 秒，实际等了 16 秒）
- `$p.HasExited` 不是完成信号 —— 宿主退出 ≠ 结果写好
- `$p.ExitCode` 跟 worker 内部结果无关

改成「等结果文件出现，25 秒超时」。

**其他修复**

- 拉起子进程前先检查 worker 是否存在，不存在立刻报错，不让用户空等
- 错误分类细化：

| 情况 | 提示 |
|---|---|
| 用户点「否」（退出码 1223） | 已取消管理员权限确认 |
| 25 秒无响应（退出码 77） | 没有拿到管理员权限，附排查建议 |
| 提权成功但 worker 卡住（退出码 78） | 注入进程没有在 25 秒内完成 |
| 退出码 1 且 stderr 为空 | 提权进程被中断，通常是安全软件拦截 |
| worker 文件缺失 | 内部脚本不在预期位置，属于程序问题 |

- 打包目标从 `portable`（自解压器）改回 `dir`，产物是解压即用的目录


### 0.1.2

本版是 0.1.1 的问题修复版。0.x 均为测试版本。

**台服适配（未实机测试）**

- 新增台服识别（`AzurPromilia_TC_game`），启动参数与国服一致
- 台服主程序名支持四种写法，逐个试
- 进程检测不再写死名字，改为从区服表自动派生
  （以前台服 / 日服的 exe 名不在列表里，游戏在跑也会被判「没在跑」，
  热重载不发、启动拦不住，而且一声不响）
- 官方启动器检测同样改成派生列表
  （以前只查 `launcher` 这个名字，日服的 `AZUPRO_JP_Gamelauncher` 开着也查不出来）
- 日服 / 台服的启动器不再硬塞国服私有的 `source=2` 参数
- **台服这一整块没有实机验证过**，主程序名是按发行惯例推测的四种写法

**加载器升级到 XXMI v1.4.5**

- `d3d11.dll` 1.4.4 → 1.4.5，`3dmloader.dll` 同步换成配套版本
- `d3dcompiler_47.dll` 两个版本完全相同，没动
- 旧版留了 `.bak`，回滚步骤写在「加载器版本」那一节
- 注意 1.4.5 去掉了 D3D12 相关导出（12 个），只剩 D3D11/DXGI 的 7 个；
  本游戏走 DX11，不受影响
- 日服实测：23:54 启动，23:55 `HOST_LOADED`，游戏进程正常

**加载器目标自动同步**

- 启动前把 `d3dx.ini` 的 `[Loader] target` 改成当前区服的主程序名。
  3DMigoto 在 `DllMain` 里逐字比对 exe 名，对不上就直接返回 FALSE ——
  注入「成功」但 Mod 一个都不生效，还不报错，很难查。
- 只改 `[Loader]` 段内的 `target`，别的段落一律不动。

**冲突检测分三档**

- 红（冲突）/ 黄（警告）/ 灰（提示）
- 列表按严重程度从高到低排：红 → 黄 → 灰
- 侧栏红点只数红 + 黄，灰色提示不占位置
- 被 3 个以上 Mod 共用的公共着色器 hash 合并成一条提示
  （以前是两两组合，4 个 Mod 刷 6 条，纯噪音）
- 裸 hash 大面积重叠（≥20 处）从「可以同时用」升级为黄色的「同一个模型」
- 一个 Mod 对只出一条，不再把一个问题的几个侧面拆成几张卡
- 顺带修掉一个隐患：Mod 卡片上的冲突标记原来按下标查，一旦列表重排
  就会挂到别的 Mod 头上，改成按对象引用查

**「选择游戏 exe」的防呆**

- 选了同目录里错误的 exe（崩溃处理器 / 启动器之类）→ 自动换成真正的主程序并提示
- 选错了目录 → 明确说明「这里没有认识的游戏主程序」，并列出在找哪些文件名
- 诊断页的「游戏目录」检查不再把「目录不对」误报成「有外来 DLL」
- 「游戏主程序」「d3dx.ini target」两项诊断改成按实际区服判断，不再误报

**开发用**

- `scripts/uismoke/`：界面截图冒烟测试，见该目录下的 README
- `scripts/verify-core.js`：区服 / target 同步 / 诊断页的回归测试
- `scripts/pecheck.js` / `peimports.js` / `loadtest.js`：换加载器之后的自查三件套

**清理**

- 删掉根目录一批一次性调试脚本（`test-worker*.js`、`bisect-ini.js`、
  `ini-cases.js`、`cases.json`、`test-conflict.js`、`analyze-conflict.js`）
- 删掉 `bundle/engine/AzurLua/state/game-api.txt`（1.7 MB，排查时 dump 的 API 清单）
- `AzurLua/logs/` 只留最近 4 个，其余 44 个旧日志清掉

### 0.1.1

多区服适配（部分未测试）。

**新增**

- 自动识别国服 / 台服 / 日服的游戏目录与主程序

| 区服 | 目录名 | 主程序 |
|---|---|---|
| 国服 / B 服 | `AzurPromilia_Game` | `AzurPromilia.exe` |
| 台服 | `AzurPromilia_TC_game` | `AzurPromilia.exe` |
| 日服（Yostar 发行） | `AZUPRO_JP` | `AzurPromilia.exe` / `AzurPromiliaJP.exe` |

- 拖拽导入支持 `.7z`

**说明**

- 台服 / 日服在 0.1.1 时未实测，相关修复在 0.1.2 完成
- 发行包不再包含运行时缓存（`ShaderCache`、`ShaderFromGame`、`AzurLua\config`、`d3d11_log.txt`）

### 0.1.0

第一个能用的版本。

---

## 免责声明

**本项目仅供学习和研究使用。**

- 使用本工具修改游戏可能违反游戏用户协议
- **因使用本工具导致的账号封禁、数据丢失等一切后果，由使用者自行承担**
- 作者不对任何直接或间接损失负责
- 本项目以 [GPL-3.0](LICENSE) 发布，允许商业使用；作者不提供任何商业授权担保或技术支持

### 隐私

本工具**不联网、不上传任何数据、不含遥测或统计**。所有 Mod 文件与配置仅保存在本地磁盘。

**如果你不接受以上条款，请不要使用本工具。**

---

## 鸣谢

**DeepSeek**

第三方组件：

- [3DMigoto](https://github.com/bo3b/3Dmigoto) —— DirectX 11 wrapper
  （分发包内为 [XXMI](https://github.com/SpectrumQT/XXMI-Launcher) 1.4.5 分支构建）
- AzurLua —— 游戏 Mod 的 Lua 运行时（MIT，作者 horizon8964）

本项目自行编写：

- `bundle/engine/APMI/main.ini` —— 蒙皮着色器挂钩规则

> **关于 APMI 目录名**
>
> 本项目**不包含** XXMI 官方发布的 APMI 模块，与 `SpectrumQT/XXMI-Launcher`
> 及其 APMI 组件无任何代码、授权或从属关系。
>
> `bundle/engine/APMI/main.ini` 只有 13 行，是本项目自行编写的 3DMigoto
> 规则文件，作用是让只写了 `[TextureOverride]` 的 Mod（xymm / 通用 XXMI 格式）
> 能在每次蒙皮计算时正确挂勾着色器。仅借用了 `APMI` 这个词作为目录名。
>
> 如果你需要官方 APMI 的完整功能（模型导入、贴图合并、按角色索引等），
> 请使用 [XXMI Launcher](https://github.com/SpectrumQT/XXMI-Launcher)。

---

## 许可

**本项目整体采用 [GPL-3.0](LICENSE)。**

原因是分发包里包含 3DMigoto 的 `d3d11.dll`，它本身是 GPL-3.0 授权。既然要分发它，整个分发物就必须遵守 GPL-3.0。

### 分发包内的第三方组件

| 组件               | 文件                                      | 许可      | 许可证位置                                    |
| ---------------- | --------------------------------------- | ------- | ---------------------------------------- |
| **3DMigoto**（XXMI 1.4.5 构建） | `bundle/engine/d3d11.dll` | GPL-3.0 | `bundle/engine/3DMigoto/LICENSE.GPL.txt` |
| **3dmloader.dll** | `bundle/engine/3dmloader.dll`          | GPL-3.0 | 同上                                       |
| **3DMigoto**（配置） | `bundle/engine/d3dx.ini`                | GPL-3.0 | 同上                                       |
| **AzurLua**      | `bundle/engine/AzurLua/AzurLuaHost.dll` | MIT     | `bundle/engine/AzurLua/LICENSE`          |
| **APMI**（自写）   | `bundle/engine/APMI/main.ini`           | GPL-3.0（本项目） | 随本项目 `LICENSE`     |

`d3dcompiler_47.dll` 不随包分发，由系统提供（Win10 1809+ 自带）。

### 你的权利

- 可以自由使用、修改、再分发本项目
- 再分发时必须**保留所有许可证文件**，包括 `bundle/engine/3DMigoto/` 下的两份
- 修改后的版本也必须以 GPL-3.0 发布

### 注意事项

3DMigoto 的 `COPYING.txt` 里有说明：随它一起分发的 shader 修复文件（`ShaderFixes\`）**不**受 GPL 覆盖，版权归各自作者所有。

详见 [bundle/engine/3DMigoto/COPYING.txt](bundle/engine/3DMigoto/COPYING.txt)。
