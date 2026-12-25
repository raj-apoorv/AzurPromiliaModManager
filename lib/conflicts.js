'use strict';

/**
 * Mod 冲突检测。
 *
 * 三层信号，从确定到推测：
 *   1. id 相同           → 确定冲突
 *   2. 热键重叠          → 确定冲突
 *   3. 改同一个游戏类    → 高风险
 *
 * 关于第 3 层的精度选择：
 *   只抓「会改写」的操作（g.set / g.invoke / bridge.execute 里的赋值），
 *   g.get 单纯读取不算。宁可漏也不误报——满屏警告等于没有警告。
 */

const fs = require('fs');
const path = require('path');
const { t } = require('./i18n');

// ─────────────────────────────────────────────────────────────
// 噪音过滤
// ─────────────────────────────────────────────────────────────

/**
 * 这些不是「游戏对象」，是工具类/方法，参与冲突判断只会造成误报。
 * 例：System.Object.ReferenceEquals 是通过 find 取方法名，不是碰了一个类。
 */
const NOISE_PATTERNS = [
  /^System\.Object\.(ReferenceEquals|Equals|GetHashCode|ToString)$/,
  /^System\.Array\.CreateInstance$/,
  /^System\.String$/,
  /^System\.Type$/,
  /^UnityEngine\.Application$/,
  /^UnityEngine\.Time$/,
  /^UnityEngine\.Debug$/,
  /^UnityEngine\.Screen$/,
  /^UnityEngine\.Input$/,
  /^UnityEngine\.LayerMask$/,
  /^UnityEngine\.Mathf$/,
  /^UnityEngine\.Vector[234]$/,
  /^UnityEngine\.Quaternion$/,
  /^UnityEngine\.GameObject$/,
  /^UnityEngine\.Transform$/,
  /^UnityEngine\.Object$/,
  /^UnityEngine\.Component$/,
  /^UnityEngine\.EventSystems\.EventSystem$/,
  /^UnityEngine\.EventSystems\./,
  /^UnityEngine\.InputSystem\./,
  /^Lens\.Gameplay\.Managers\.LuaShitManager$/,
];

function isNoise(cls) {
  return NOISE_PATTERNS.some(re => re.test(cls));
}

// ─────────────────────────────────────────────────────────────
// Lua 源码分析
// ─────────────────────────────────────────────────────────────

/**
 * 从 lua 源码里提取碰过的游戏类。
 *
 * 匹配这些形态：
 *   g.find('命名空间', '类名')
 *   ctx.game.find("命名空间", "类名")
 *   CS.命名空间.类名
 *
 * 关于「是否改写」的判定：
 *   静态分析追不到 `record.object` 这种变量传来的对象，所以按 mod 层面判断——
 *   同一个文件里只要有 g.set / 写操作，且 find 过某个类，就认为可能改写它。
 *   这比逐语句匹配宽，但不会漏掉真冲突（写入目标常常是变量）。
 *
 * @returns {Map<string, {read:boolean, write:boolean}>}
 */
function extractTouchedClasses(source) {
  const out = new Map();

  const add = (full, isWrite) => {
    const cur = out.get(full) || { read: false, write: false };
    if (isWrite) cur.write = true; else cur.read = true;
    out.set(full, cur);
  };

  // 1) g.find('Name.Space', 'TypeName')  → 合并成 Name.Space.TypeName
  const findRe = /\.find\s*\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = findRe.exec(source)) !== null) {
    add(`${m[1]}.${m[2]}`, false);
  }

  // 2) CS.Name.Space.Type —— 至少要三段，避免匹配到局部变量
  const csRe = /\bCS\.([A-Za-z_][\w.]*\.[A-Za-z_]\w*)/g;
  while ((m = csRe.exec(source)) !== null) {
    add(m[1], false);
  }

  // 3) 整个文件里是否有写操作
  const hasWrite = /\b\w+\s*\.\s*set\s*\(|\bg\.invoke\s*\(|\bbridge\.execute\s*\(|\bset\s*\(/.test(source);
  if (hasWrite) {
    for (const [cls, cur] of out) {
      cur.write = true;
      out.set(cls, cur);
    }
  }

  return out;
}

/** 读一个 mod 目录下所有 .lua，汇总碰过的类 */
function scanModLua(dir) {
  const result = new Map();
  const files = [];

  function walk(d, depth) {
    if (depth > 3) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && e.name.toLowerCase().endsWith('.lua')) files.push(p);
    }
  }
  walk(dir, 0);

  for (const f of files) {
    let src;
    try {
      if (fs.statSync(f).size > 1024 * 1024) continue;  // 超过 1MB 不扫
      src = fs.readFileSync(f, 'utf8');
    } catch { continue; }

    const touched = extractTouchedClasses(src);
    for (const [cls, info] of touched) {
      if (isNoise(cls)) continue;
      const cur = result.get(cls) || { read: false, write: false, files: new Set() };
      if (info.read) cur.read = true;
      if (info.write) cur.write = true;
      cur.files.add(path.basename(f));
      result.set(cls, cur);
    }
  }

  // Set 不能 JSON 序列化
  const out = {};
  for (const [cls, info] of result) {
    out[cls] = { read: info.read, write: info.write, files: [...info.files] };
  }
  return out;
}

// ─────────────────────────────────────────────────────────────
// 冲突判定
// ─────────────────────────────────────────────────────────────

const SEV = { ERROR: 'error', WARN: 'warn', INFO: 'info' };

/**
 * 检查一组 mod（只看已启用的）之间的冲突。
 *
 * @param {Array} mods  scanMods() 的结果，含 enabled / hotkeys / touches
 * @returns {{items:Array, byMod:Object}}
 */
/**
 * 扫描 3DMigoto mod 里所有 TextureOverride 的 hash。
 * 同一个 hash（含 match_first_index / match_index_count）被两个 Mod 覆盖，
 * 说明它们争抢同一个游戏对象，游戏里只会显示其中一个。
 *
 * 跳过 mod.ini —— 那是控制文件，不含替换规则。
 * @returns {Map<string, {hash:string, file:string}>}  sig -> 首个出现位置
 */
/**
 * 扫描 3DMigoto mod 里所有带 hash 的替换段。
 *
 * 段类型：
 *   - [TextureOverrideXxx]  按 hash + match_index_count 精确匹配某个模型部位
 *   - [ShaderOverrideXxx]   接管整个着色器
 *   - [ShaderRegex...]      正则匹配着色器（不是 hash，这里跳过）
 *
 * ── 为什么不能只用 hash 当键 ──
 *
 * 多个角色的 Mod 常常共用同一个「蒙皮着色器」(cs_5_0 / vs_5_0)，
 * 它们的 [ShaderOverride] hash 完全一样。但那不代表冲突 —
 * 真正决定「替换谁」的是 match_first_index + match_index_count。
 *
 * 所以：
 *   - TextureOverride 有 index_count → 键 = hash@indexCount（精确部位）
 *   - TextureOverride 无 index_count → 键 = hash（整个对象）
 *   - ShaderOverride  有 index_count → 键 = hash@indexCount
 *   - ShaderOverride  无 index_count → 键 = hash（整个着色器，最严重）
 *
 * ── 防御性处理 ──
 *
 * - 文件读不出来 / 太大 / 编码错 → 跳过这个文件，不中断整个扫描
 * - hash 非法（非十六进制、空、超长）→ 丢弃这一条，记进 warnings
 * - 段名大小写混乱、前后空格、带引号 → 统一归一化
 * - 重复 hash（allow_duplicate_hash）→ 同一 mod 内不算冲突
 *
 * @param {string} dir   Mod 根目录
 * @param {number} maxDepth
 * @returns {{ hashes: Map<string, object>, warnings: string[] }}
 *   hashes: sig -> { hash, indexCount, firstIndex, kind, file, line }
 *   warnings: 扫描过程中的异常（供 UI 提示，不影响主流程）
 */
function scanModHashesDetailed(dir, maxDepth = 4) {
  const hashes = new Map();
  const warnings = [];

  // hash 合法性：3DMigoto 用 8 位或 16 位十六进制（FXC 风格），也可能更长
  const HASH_RE = /^\s*hash\s*=\s*([0-9a-fA-F]{4,64})\s*(?:;.*)?$/m;
  const IC_RE = /^\s*match_index_count\s*=\s*(\d+)\s*(?:;.*)?$/m;
  const FI_RE = /^\s*match_first_index\s*=\s*(\d+)\s*(?:;.*)?$/m;
  const VC_RE = /^\s*match_vertex_count\s*=\s*(\d+)\s*(?:.*)?$/m;
  const SEC_RE = /^(textureoverride|shaderoverride)/i;

  let visited = 0;

  function scan(d, depth) {
    if (depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); }
    catch (e) {
      if (depth === 0) warnings.push(t('读不到目录：{0}（{1}）', path.basename(d), e.code || e.message));
      return;
    }

    for (const e of entries) {
      const p = path.join(d, e.name);

      // 跳过明显不是 mod 内容的目录
      if (e.isDirectory()) {
        const low = e.name.toLowerCase();
        if (low === 'node_modules' || low === '.git' || low === '__pycache__') continue;
        scan(p, depth + 1);
        continue;
      }

      if (!e.isFile()) continue;
      if (!e.name.toLowerCase().endsWith('.ini')) continue;

      visited++;
      if (visited > 2000) {   // 防呆：异常巨大的 mod 目录
        warnings.push(t('ini 文件超过 2000 个，已停止扫描（可能选错目录）'));
        return;
      }

      let text;
      try {
        const st = fs.statSync(p);
        if (st.size > 16 * 1024 * 1024) {
          warnings.push(t('{0} 超过 16 MB，跳过', e.name));
          continue;
        }
        text = fs.readFileSync(p, 'utf8');
      } catch (err) {
        warnings.push(t('{0} 读取失败（{1}）', e.name, err.code || err.message));
        continue;
      }

      // 去掉 BOM，否则第一段名会带上 \uFEFF
      if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
      // 统一换行，避免 \r 干扰正则末尾匹配
      text = text.replace(/\r\n?/g, '\n');

      // 按 [Section] 切开逐段看
      const chunks = text.split(/^[ \t]*\[/m);
      for (let ci = 1; ci < chunks.length; ci++) {
        const sec = chunks[ci];

        // 段名归一化：去掉前导空白和结尾的 ]，取第一个词
        const nameMatch = /^([^\]\n]+)\]/.exec(sec);
        if (!nameMatch) continue;
        const secName = nameMatch[1].trim();
        if (!SEC_RE.test(secName)) continue;

        // 只看段头后面那一小块，避免把后面段的内容误读进来
        const body = sec.slice(nameMatch[0].length);

        const hm = HASH_RE.exec(body);
        if (!hm) continue;

        const rawHash = hm[1].toLowerCase();
        if (!/^[0-9a-f]+$/.test(rawHash)) {
          warnings.push(t('{0} 里 [{1}] 的 hash 不是十六进制，已忽略', e.name, secName));
          continue;
        }

        const ic = IC_RE.exec(body);
        const fi = FI_RE.exec(body);
        const vc = VC_RE.exec(body);
        const kind = /^textureoverride/i.test(secName) ? 'texture' : 'shader';

        // 精确度键：
        //   有 index_count → hash@first_index:index_count（同一块几何）
        //   只有 vertex_count（顶点着色器）→ hash@v:count
        //   都没有 → hash（整个对象）
        let qualifier = '';
        if (ic) qualifier = `i${fi ? fi[1] : '0'}:${ic[1]}`;
        else if (vc) qualifier = `v${vc[1]}`;

        const sig = qualifier ? `${rawHash}@${qualifier}` : rawHash;

        if (!hashes.has(sig)) {
          hashes.set(sig, {
            hash: rawHash,
            qualifier,
            kind,
            indexCount: ic ? ic[1] : '',
            firstIndex: fi ? fi[1] : '',
            vertexCount: vc ? vc[1] : '',
            file: e.name,
            section: secName,
          });
        }
      }
    }
  }

  try { scan(dir, 0); }
  catch (e) { warnings.push(t('扫描中断：{0}', e.message)); }

  return { hashes, warnings };
}

/**
 * 兼容旧接口：只要 hash 映射。
 * @returns {Map<string, object>}
 */
function scanModHashes(dir, maxDepth = 4) {
  return scanModHashesDetailed(dir, maxDepth).hashes;
}

function detectConflicts(mods) {
  const items = [];
  // modId -> [item]，存对象引用而不是下标。
  // 以前存下标，后来给 items 加了「按严重程度排序」，一下标就全错位了 ——
  // Mod 卡片上挂到的是别人的冲突。存引用以后，怎么排都不影响。
  const byMod = {};

  const push = (item) => {
    items.push(item);
    for (const id of item.mods) {
      (byMod[id] = byMod[id] || []).push(item);
    }
  };

  const active = (mods || []).filter(m => m && m.enabled !== false);

  // 1) id 相同
  const byId = new Map();
  for (const m of active) {
    const key = (m.id || m.name || '').toLowerCase();
    if (!key) continue;
    if (!byId.has(key)) byId.set(key, []);
    byId.get(key).push(m);
  }
  for (const [key, group] of byId) {
    if (group.length < 2) continue;
    push({
      severity: SEV.ERROR,
      kind: 'same-id',
      title: t('功能标识重复：{0}', key),
      detail: t('{0} 个 Mod 用了同一个标识，AzurLua 只会加载其中一个，另一个会被忽略。', group.length),
      advice: t('删掉多余的，或者改掉其中一个 mod.ini 里的 id。'),
      mods: group.map(m => m.id),
      data: { id: key, names: group.map(m => m.name) },
    });
  }

  // 2) 热键重叠
  const keyOwners = new Map();   // 键 -> [mod]
  for (const m of active) {
    for (const k of (m.hotkeys || [])) {
      const key = String(k).toUpperCase();
      if (!keyOwners.has(key)) keyOwners.set(key, []);
      keyOwners.get(key).push(m);
    }
  }
  for (const [key, group] of keyOwners) {
    // 去重（同一个 mod 多次声明同一个键不算冲突）
    const uniq = [...new Map(group.map(m => [m.id, m])).values()];
    if (uniq.length < 2) continue;
    push({
      severity: SEV.ERROR,
      kind: 'same-hotkey',
      title: t('快捷键重复：{0}', key),
      detail: t('{0} 都用了 {1}，游戏里按下会同时触发。', uniq.map(m => m.name).join(t(' 和 ')), key),
      advice: t('在游戏里把其中一个的快捷键改掉，或者停用其中一个 Mod。'),
      mods: uniq.map(m => m.id),
      data: { key, names: uniq.map(m => m.name) },
    });
  }

  // 3) 改写同一个游戏类
  //
  // 只认游戏自己的业务对象（Lens.* / Azur.*）。
  // Unity 和 System 的类不算——两个 mod 都创建 Image、都写文件，
  // 这是正常共用 API，不是冲突。
  const isGameObject = (cls) => /^(Lens|Azur)\./.test(cls);

  const classOwners = new Map();  // 类名 -> [{mod, files}]
  for (const m of active) {
    const touches = m.touches || {};
    for (const [cls, info] of Object.entries(touches)) {
      if (!info || !info.write) continue;   // 只读的不算
      if (!isGameObject(cls)) continue;     // 非游戏对象的不算
      if (!classOwners.has(cls)) classOwners.set(cls, []);
      classOwners.get(cls).push({ mod: m, files: info.files || [] });
    }
  }
  for (const [cls, group] of classOwners) {
    const uniq = [...new Map(group.map(g => [g.mod.id, g])).values()];
    if (uniq.length < 2) continue;
    push({
      severity: SEV.WARN,
      kind: 'same-class',
      title: t('同时修改同一个游戏对象'),
      detail: t('两个 Mod 都会改写这个对象，同时启用时可能互相覆盖。') +
              t('表现为其中某个 Mod 时好时坏，或者两个都不生效。'),
      advice: t('如果发现某个 Mod 不生效，先试着停用另一个。不确定就先都留着，坏了再关。'),
      mods: uniq.map(g => g.mod.id),
      data: { cls, names: uniq.map(g => g.mod.name), files: uniq.map(g => ({ name: g.mod.name, files: g.files })) },
    });
  }

  // 4) 3DMigoto：同一个 hash 被多个 Mod 覆盖
  //
  // 判断精度的关键：同 hash 不一定冲突。
  // 多个角色的外观 Mod 常常共用同一个「蒙皮着色器」，[ShaderOverride] 的 hash
  // 必然相同。真正决定替换谁的，是 match_index_count（几何块）。
  // 所以用 hash@index_count 作键，只有同一块几何被两个 Mod 抢才算冲突。
  //
  // 再分两级：
  //   - 带 index_count 的精确匹配 → 真冲突（WARN）
  //   - 只有裸 hash（整个对象/着色器） → 也是冲突，但这类通常意味着 Mod 作者
  //     根本没法区分部位，报 INFO 级别提示，避免吓到用户
  const hashOwners = new Map();       // sig -> [{mod, info}]
  const scanWarnings = [];            // 扫描异常，集中报警
  for (const m of active) {
    const type = String(m.type || m.api || '').toLowerCase();
    if (type !== '3dmigoto') continue;
    if (!m.path) continue;

    let res;
    try { res = scanModHashesDetailed(m.path); }
    catch (e) {
      scanWarnings.push(t('{0}：扫描失败（{1}）', m.name, e.message));
      continue;
    }
    for (const w of res.warnings) scanWarnings.push(t('{0}：{1}', m.name, w));

    for (const [sig, info] of res.hashes) {
      if (!hashOwners.has(sig)) hashOwners.set(sig, []);
      hashOwners.get(sig).push({ mod: m, info });
    }
  }

  // 按「Mod 对」聚合，并把精确匹配 / 裸 hash 分开统计
  const pairMap = new Map();   // "idA|idB" -> { mods:[a,b], exact:[], loose:[] }
  for (const [sig, group] of hashOwners) {
    // 同一 Mod 自己写了两次相同 hash（allow_duplicate_hash）不算冲突
    const uniq = [...new Map(group.map(g => [g.mod.id, g])).values()];
    if (uniq.length < 2) continue;

    const hasQualifier = uniq.some(g => g.info.qualifier);

    for (let i = 0; i < uniq.length; i++) {
      for (let j = i + 1; j < uniq.length; j++) {
        const a = uniq[i].mod, b = uniq[j].mod;
        const key = [a.id, b.id].sort().join('|');
        if (!pairMap.has(key)) pairMap.set(key, { mods: [a, b], exact: [], loose: [] });
        const bucket = hasQualifier ? pairMap.get(key).exact : pairMap.get(key).loose;
        bucket.push(sig);
      }
    }
  }

  // ── 公共着色器聚合 ──────────────────────────────
  //
  // 一批裸 hash 被 3 个以上 Mod 同时引用时，它几乎必然是游戏里所有角色共用的
  // 蒙皮/光照着色器，不是「哪两个 Mod 在抢同一个模型」。
  // 逐对列出来的话：4 个 Mod 刷 6 条，10 个 Mod 刷 45 条 —— 页面直接被灰卡淹没，
  // 真正的警告反而看不见。所以合成一条，并从两两配对里剔掉这些 hash。
  //
  // 带 index_count 的精确匹配不参与聚合：那才是真的在抢同一块几何。
  const publicSigs = new Set();
  for (const [sig, group] of hashOwners) {
    const ids = [...new Set(group.map(g => g.mod.id))];
    if (ids.length < 3) continue;
    if (group.some(g => g.info.qualifier)) continue;
    publicSigs.add(sig);
  }

  // 裸 hash 重叠到多少才不当成「共用着色器」
  //
  // 实测：不同角色的外观 Mod 之间只会共用 3 个左右的公共着色器 hash；
  // 同一个角色的两个版本之间会重叠几十上百个。20 这个阈值夹在中间，
  // 既不会把公共着色器误判成冲突，也不会把「其实在抢同一个模型」说成「可以同时用」。
  const LOOSE_HEAVY = 20;

  for (const [, pair] of pairMap) {
    const exact = pair.exact;
    const loose = pair.loose.filter(s => !publicSigs.has(s));
    const names = pair.mods.map(m => m.name).join(t(' 和 '));

    // 一对 Mod 只出一条，别把一个问题的几个侧面拆成好几张卡
    if (exact.length) {
      const n = exact.length;
      const sample = exact.slice(0, 3).join(t('、')) + (n > 3 ? t(' 等') : '');
      const extra = loose.length
        ? t('，另有 {0} 处整体 hash 也重复', loose.length)
        : '';
      push({
        severity: SEV.WARN,
        kind: 'same-hash',
        title: t('{0} 改了同一块几何', names),
        detail: t('共 {0} 处几何块重叠（{1}）{2}。游戏同一时刻只会应用其中一个，', n, sample, extra) +
                t('表现为其中一个不生效，或者来回闪。'),
        advice: t('同一角色的不同版本只留一个。如果分不清，先把其中一个关掉再看。'),
        mods: pair.mods.map(m => m.id),
        data: {
          hashCount: n + loose.length,
          hashes: [...exact, ...loose],
          names: pair.mods.map(m => m.name),
          level: 'exact',
        },
      });
      continue;
    }

    if (loose.length >= LOOSE_HEAVY) {
      const n = loose.length;
      const sample = loose.slice(0, 3).join(t('、')) + (n > 3 ? t(' 等') : '');
      push({
        severity: SEV.WARN,
        kind: 'same-hash',
        title: t('{0} 大面积重叠', names),
        detail: t('共 {0} 处 hash 重复（{1} 等）。这些 Mod 没有标 geometry 的 index_count，', n, sample) +
                t('但从重叠规模看，基本可以确定它们改的是同一个模型。') +
                t('游戏同一时刻只会应用其中一个。'),
        advice: t('同一角色的不同版本只留一个，不然会有一个不生效或者来回闪。'),
        mods: pair.mods.map(m => m.id),
        data: { hashCount: n, hashes: loose, names: pair.mods.map(m => m.name), level: 'heavy' },
      });
      continue;
    }

    if (loose.length) {
      const n = loose.length;
      const sample = loose.slice(0, 3).join(t('、')) + (n > 3 ? t(' 等') : '');
      push({
        severity: SEV.INFO,
        kind: 'same-shader',
        title: t('{0} 共用了同一个着色器', names),
        detail: t('共 {0} 处（{1}）。这类 hash 没有区分几何块，', n, sample) +
                t('多数情况是不同角色共用蒙皮/光照着色器，可以同时使用。'),
        advice: t('如果两个 Mod 都生效，可以忽略。只有一个生效且没报错时，再看这里。'),
        mods: pair.mods.map(m => m.id),
        data: { hashCount: n, hashes: loose, names: pair.mods.map(m => m.name), level: 'loose' },
      });
    }
  }

  // 公共着色器合成一条
  if (publicSigs.size) {
    const involved = new Map();      // id -> name，顺序按首次出现
    for (const sig of publicSigs) {
      for (const g of hashOwners.get(sig)) involved.set(g.mod.id, g.mod.name);
    }
    const names = [...involved.values()];
    const n = publicSigs.size;
    const sample = [...publicSigs].slice(0, 3).join(t('、')) + (n > 3 ? t(' 等') : '');
    push({
      severity: SEV.INFO,
      kind: 'same-shader',
      title: t('{0} 个 Mod 共用了同一批着色器', names.length),
      detail: t('共 {0} 处（{1}）。这些是游戏里所有角色都用的蒙皮 / 光照着色器，', n, sample) +
              t('不是模型本身，多个 Mod 同时引用是正常现象。'),
      advice: t('可以完全不管。只有某个 Mod 单独启用也不生效时，才需要怀疑它和游戏版本对不上。'),
      mods: [...involved.keys()],
      data: { hashCount: n, hashes: [...publicSigs], names, level: 'public' },
    });
  }

  // 扫描异常单独提示，不干扰冲突判定
  if (scanWarnings.length) {
    push({
      severity: (SEV.INFO),
      kind: 'scan-warning',
      title: t('部分 Mod 文件没能完整读取'),
      detail: scanWarnings.slice(0, 5).join(t('；')) + (scanWarnings.length > 5 ? t(' 等') : ''),
      advice: t('通常是文件被占用或格式异常。不影响其他 Mod，可以先忽略。'),
      mods: [],
      data: { warnings: scanWarnings },
    });
  }

  // 按严重程度排序：冲突（error）→ 警告（warn）→ 提示（info）
  // 同一级内部保持「谁先算出来谁在前」，不额外打乱。
  const SEV_ORDER = { [SEV.ERROR]: 0, [SEV.WARN]: 1, [SEV.INFO]: 2 };
  const rank = (it) => (SEV_ORDER[it.severity] !== undefined ? SEV_ORDER[it.severity] : 9);
  items.sort((a, b) => rank(a) - rank(b));

  return { items, byMod };
}

/** 给每个 mod 挂上冲突标记，供 UI 显示 */
function attachConflictFlags(mods) {
  const { items, byMod } = detectConflicts(mods);

  for (const m of mods || []) {
    const list = byMod[m.id];
    if (!list || !list.length) {
      m.conflicts = [];
      m.conflictLevel = null;
      continue;
    }
    m.conflicts = list.map(i => ({ severity: i.severity, kind: i.kind, title: i.title }));
    // 最高严重度
    if (list.some(i => i.severity === SEV.ERROR)) m.conflictLevel = 'error';
    else if (list.some(i => i.severity === SEV.WARN)) m.conflictLevel = 'warn';
    else m.conflictLevel = 'info';
  }

  return { items, byMod };
}

module.exports = {
  detectConflicts,
  attachConflictFlags,
  extractTouchedClasses,
  scanModLua,
  scanModHashes,
  scanModHashesDetailed,
  SEV,
};
