'use strict';

// ═══════════════════════════════════════════════
// Azur Mod Manager — 渲染层
// ═══════════════════════════════════════════════

const $ = (id) => document.getElementById(id);

// ── 界面语言 ─────────────────────────────────
// 源码里的中文原文就是翻译 key，英文在 lib/locales/en.json（见 lib/i18n.js）

const t = window.i18n.t;

/**
 * 翻译 index.html 里写死的静态文字。中文界面直接跳过。
 * 按文本节点查表；带行内标签（<code>/<b>）的整段按 innerHTML 查表；
 * title / placeholder / aria-label 属性同样查表。查不到的保持原样。
 */
function translateStatic() {
  document.documentElement.lang = window.i18n.lang;
  if (window.i18n.lang === 'zh-CN') return;
  const M = window.i18n.messages;
  const tr = (s) => {
    const k = s.trim();
    return k && Object.prototype.hasOwnProperty.call(M, k) ? s.replace(k, () => M[k]) : null;
  };
  const attrs = (el) => {
    for (const a of ['title', 'placeholder', 'aria-label']) {
      const v = el.getAttribute(a);
      const r = v ? tr(v) : null;
      if (r != null) el.setAttribute(a, r);
    }
  };
  const walk = (el) => {
    for (const n of [...el.childNodes]) {
      if (n.nodeType === Node.TEXT_NODE) {
        const r = tr(n.nodeValue);
        if (r != null) n.nodeValue = r;
      } else if (n.nodeType === Node.ELEMENT_NODE && n.tagName !== 'SCRIPT' && n.tagName !== 'STYLE') {
        attrs(n);
        const r = n.children.length ? tr(n.innerHTML) : null;
        if (r != null) n.innerHTML = r;
        else walk(n);
      }
    }
  };
  walk(document.body);
  const dt = tr(document.title);
  if (dt != null) document.title = dt;
}
translateStatic();

const state = {
  gameDir: null,
  sourceDir: null,
  deployState: null,
  mods: [],
  filter: '',
};

// ── 工具 ─────────────────────────────────────

function fmtBytes(n) {
  if (!n) return '0 B';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}

function toast(msg, kind = '') {
  const host = $('toastHost');
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  host.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .25s, transform .25s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 260);
  }, 2600);
}

function setStatus(text, kind = '') {
  $('statusChip').className = 'status-chip ' + kind;
  $('statusText').textContent = text;
}

function appendLog(line) {
  const el = $('deployLog');
  if (el.textContent === t('等待操作…')) el.textContent = '';
  const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  el.textContent += `[${ts}] ${line}\n`;
  el.scrollTop = el.scrollHeight;
}

const ICON = {
  open: '<svg viewBox="0 0 24 24" fill="none"><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" stroke="currentColor" stroke-width="1.6"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none"><path d="M4 7h16M9 7V5a1 1 0 011-1h4a1 1 0 011 1v2m-8 0v11a2 2 0 002 2h6a2 2 0 002-2V7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  box: '<svg viewBox="0 0 24 24" fill="none"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z" stroke="currentColor" stroke-width="1.4"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5" stroke="currentColor" stroke-width="1.1" opacity=".5"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none"><path d="M5 12.5l4.5 4.5L19 7.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  cross: '<svg viewBox="0 0 24 24" fill="none"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
};

// ── 视图切换 ──────────────────────────────────

document.querySelectorAll('.nav-item').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
    btn.classList.add('active');
    $('view-' + btn.dataset.view).classList.add('active');
    // 进冲突页时刷新一次
    if (btn.dataset.view === 'conflicts') loadConflicts();
  });
});

// ── 解压能力提示 ─────────────────────────────

async function refreshFormatHints() {
  try {
    const r = await api.archiveSupported();
    const exts = (r.exts || ['.zip']).join(' / ');

    const tip = $('tipImport');
    if (tip) {
      tip.textContent = t('把 Mod 文件夹或压缩包（{0}）拖进窗口即可导入，会自动识别类型并放到正确位置。点卡片可查看详情。', exts);
    }
    const empty = $('emptyHint');
    if (empty) {
      empty.textContent = t('把 Mod 文件夹或压缩包（{0}）拖到窗口里，或者点右上角「导入 Mod」', exts);
    }
    const fmt = $('formatHint');
    if (fmt) {
      fmt.textContent = t('支持文件夹 / {0}，自动识别 mod 类型', exts);
    }
  } catch { /* ignore */ }
}

// ── 初始化 ───────────────────────────────────

async function init() {
  const saved = await api.loadState();
  if (saved.gameDir) {
    state.gameDir = saved.gameDir;
    state.sourceDir = saved.sourceDir || null;
  }

  // 按实际可用的解压工具更新提示文案
  await refreshFormatHints();

  // 无论有没有游戏目录，Mod 列表和设置都要能用
  await loadSettings();
  await loadMods();

  if (state.gameDir) {
    await refreshAll();
  } else {
    // 没选游戏：给出明确指引，别让人干瞪眼
    $('gamePath').textContent = t('还没选择游戏 exe —— 点右边「选择游戏 exe」');
    $('gamePath').style.color = 'var(--warn, #b8802a)';
    appendLog(t('还没选择游戏 exe。'));
    appendLog(t('点顶部的「选择游戏 exe」，选中游戏主程序 .exe 文件（不是文件夹）。'));
    appendLog(t('国服：D:\\AzurPromilia\\AzurPromilia_Game\\AzurPromilia.exe'));
    appendLog(t('台服：...\\AzurPromilia_TC_game\\AzurPromilia.exe（也可能叫 AzurPromiliaTC.exe）'));
    appendLog(t('日服：D:\\AZUPRO_JP\\AzurPromiliaJP.exe'));
    appendLog(t('认不出叫哪个的话：选中游戏目录里那个最大的 exe，图标就是游戏图标。'));
  }

  const v = await api.version();
  $('verText').textContent = `Electron ${v.electron} · Node ${v.node}`;
}

async function refreshAll() {
  if (!state.gameDir) return;

  $('gamePath').textContent = state.gameDir;

  // 只要有游戏目录，启动按钮就该可用
  $('btnLaunch').disabled = false;
  $('btnLaunchMenu').disabled = false;

  await refreshEngine();
  await inspect();
  await loadMods();
}

// ── 选择游戏 exe ───────────────────────────────

$('btnPickGame').addEventListener('click', async () => {
  try {
    const dir = await api.pickGame();
    if (!dir) return;
    state.gameDir = dir;
    const s = await api.loadState();
    s.gameDir = dir;
    await api.saveState(s);
    await refreshAll();
    if ($('view-replacement').classList.contains('active')) window.dispatchEvent(new Event('replacement:refresh'));
    toast(t('已选择游戏 exe'), 'ok');
  } catch (e) {
    toast(e.message, 'err');
  }
});

// ── 引擎与游戏目录 ───────────────────────────

api.onDeployLog((msg) => appendLog(msg));

async function refreshEngine() {
  try {
    const eng = await api.inspectEngine();
    $('sourcePath').textContent = eng.ok ? eng.dir : (eng.dir + t('（不完整）'));
    $('sourcePath').title = eng.dir;
  } catch (e) {
    $('sourcePath').textContent = t('检测失败');
  }
}

$('btnInspectEngine').addEventListener('click', async () => {
  await refreshEngine();
  toast(t('已重新检测引擎'), 'ok');
});

$('btnOpenEngine').addEventListener('click', async () => {
  try {
    const eng = await api.inspectEngine();
    await api.openFolder(eng.dir);
  } catch (e) {
    toast(e.message, 'err');
  }
});

async function inspect() {
  if (!state.gameDir) return;
  try {
    const r = await api.inspectGame(state.gameDir);
    state.inspect = r;
    const badge = $('gameBadge');
    const clean = r.state === 'clean';
    const missing = r.state === 'missing';

    if (clean) badge.textContent = t('正常');
    else if (missing) badge.textContent = t('目录不对');
    else if (r.state === 'blocked') badge.textContent = t('有外来 DLL');
    else badge.textContent = t('有代理');
    badge.className = 'badge ' + (clean ? 'badge-ok' : 'badge-err');

    // 目录里根本没有游戏主程序时，「清理外来 DLL」这个按钮没有意义，禁掉
    $('btnCleanGame').disabled = clean || missing;

    // 侧边栏状态：干净=就绪，否则提示要清理
    if (clean) setStatus(t('就绪'), 'ok');
    else if (missing) setStatus(t('游戏目录不对'), 'err');
    else setStatus(r.state === 'blocked' ? t('需清理') : t('有代理'), 'err');

    appendLog(t('游戏目录：') + (r.details.length ? r.details.join(' / ') : t('正常')));
  } catch (e) {
    setStatus(t('检测失败'), 'err');
    toast(e.message, 'err');
  }
}

$('btnInspect').addEventListener('click', inspect);

$('btnCleanGame').addEventListener('click', async () => {
  if (!state.gameDir) return;
  const ok = confirm(t('将把游戏目录下的外来 DLL 移走。\n不会动游戏本体。继续？'));
  if (!ok) return;
  appendLog(t('── 清理游戏目录 ──'));
  try {
    await api.cleanGame({ gameDir: state.gameDir });
    await inspect();
    toast(t('已清理'), 'ok');
  } catch (e) {
    appendLog('✗ ' + e.message);
    toast(e.message, 'err');
  }
});

$('btnSync').addEventListener('click', async () => {
  $('btnSync').disabled = true;
  appendLog(t('── 部署仓库到引擎 ──'));
  try {
    const r = await api.repoDeploy();
    appendLog(t('部署完成：{0} 个，失败 {1} 个', r.deployed.length, r.errors.length));
    await loadMods();
    toast(t('已部署 {0} 个 Mod', r.deployed.length), 'ok');
  } catch (e) {
    appendLog('✗ ' + e.message);
    toast(e.message, 'err');
  } finally {
    $('btnSync').disabled = false;
  }
});

$('btnClearLog').addEventListener('click', () => {
  $('deployLog').textContent = t('等待操作…');
});

// ── Mod 列表 ─────────────────────────────────

async function loadMods() {
  try {
    state.mods = await api.scanMods();
    renderMods();
    await refreshConflictBadge();
  } catch (e) {
    console.error(e);
  }
}

/**
 * 更新侧边栏冲突项。
 * 0 冲突时整个「冲突」入口都不显示——没冲突就没必要占位置。
 */
function setConflictBadge(items) {
  const nav = $('navConflicts');
  const badge = $('conflictBadge');

  if (!nav) return;

  // 红点只统计「真问题」：error 和 warn。
  // info（共用着色器、扫描异常之类）不算冲突，不占红点。
  const real = (items || []).filter(i => i.severity !== 'info');
  const n = real.length;

  // 导航项常驻显示；只有红点跟着冲突数走
  nav.hidden = false;

  if (n > 0) {
    if (badge) {
      badge.textContent = n;
      badge.hidden = false;
      badge.className = 'nav-badge ' + (real.some(i => i.severity === 'error') ? 'err' : 'warn');
    }
  } else {
    if (badge) {
      badge.textContent = '';
      badge.hidden = true;
    }
    // 不自动切走：用户可能就是想打开冲突页看看「什么都没有」。
  }
}

/** 只更新侧边栏红点，不渲染整页 */
async function refreshConflictBadge() {
  try {
    const r = await api.getConflicts();
    setConflictBadge(r.items || []);
  } catch { /* ignore */ }
}

function renderMods() {
  const grid = $('modGrid');
  const q = state.filter.trim().toLowerCase();

  const filtered = q
    ? state.mods.filter(m =>
        (m.name || '').toLowerCase().includes(q) ||
        (m.description || '').toLowerCase().includes(q) ||
        (m.id || '').toLowerCase().includes(q) ||
        (m.author || '').toLowerCase().includes(q))
    : state.mods;

  $('modCount').textContent = q
    ? t('找到 {0} / {1} 个', filtered.length, state.mods.length)
    : t('共 {0} 个 Mod', state.mods.length);

  if (!filtered.length) {
    grid.innerHTML = `<div class="empty-state" id="modEmpty">
      <div class="empty-icon">${ICON.box}</div>
      <p>${state.mods.length ? t('没有匹配的 Mod') : t('把 Mod 拖进来')}</p>
      <span class="muted">${state.mods.length ? t('换个关键词试试') : t('文件夹、压缩包都可以，自动识别并放到正确位置')}</span>
    </div>`;
    return;
  }

  grid.innerHTML = filtered.map((m, i) => {
    const idx = state.mods.indexOf(m);
    const thumb = m.preview
      ? `style="background-image:url('file:///${m.preview.replace(/\\/g, '/').replace(/'/g, "\\'")}')"`
      : '';
    const metaParts = [];
    if (m.textures) metaParts.push(`<span>${t('贴图 {0}', m.textures)}</span>`);
    if (m.shaders) metaParts.push(`<span>${t('着色器 {0}', m.shaders)}</span>`);
    if (m.buffers) metaParts.push(`<span>${t('缓冲 {0}', m.buffers)}</span>`);
    if (m.sizeBytes) metaParts.push(`<span>${fmtBytes(m.sizeBytes)}</span>`);

    const unsupported = m.compatible === false;
    const isLua = m.type === 'azurlua' || m.api === 'azlua1';
    const typeLabel = isLua ? 'AzurLua' : '3DMigoto';
    const typeTip = isLua
      ? t('功能类 Mod：需要加载器注入游戏逻辑层。启动时请选「启动并注入 + AzurLua」，否则不会生效。')
      : t('外观类 Mod：只替换模型与贴图，任何启动方式都能生效。');

    // 热键徽章：最多显示 4 个，多了折叠
    const hk = m.hotkeys || [];
    const hkShown = hk.slice(0, 4);
    const hkMore = hk.length - hkShown.length;
    const hotkeyHtml = hk.length ? `
      <div class="mod-hotkeys" title="${t('这个 Mod 注册的按键，具体作用见 Mod 说明')}">
        <span class="hk-label">${t('按键')}</span>
        ${hkShown.map(k => `<span class="hk">${escapeHtml(k)}</span>`).join('')}
        ${hkMore > 0 ? `<span class="hk more">+${hkMore}</span>` : ''}
      </div>` : '';

    const authorHtml = m.author
      ? `<span class="mod-author" title="${t('作者')}">${escapeHtml(m.author)}</span>`
      : '';

    // 冲突标记
    let conflictHtml = '';
    if (m.conflictLevel) {
      const isErr = m.conflictLevel === 'error';
      const tip = (m.conflicts || []).map(c => c.title).join(t('；'));
      conflictHtml = `<span class="mod-conflict ${isErr ? 'err' : 'warn'}"
        title="${escapeHtml(tip)}">${isErr ? t('冲突') : t('警告')}</span>`;
    }

    return `<div class="mod-card ${m.enabled && !unsupported ? '' : 'disabled'}" data-idx="${idx}">
      <div class="mod-thumb" ${thumb}>
        <span class="mod-type ${isLua ? 'lua' : ''}" title="${escapeHtml(typeTip)}">${typeLabel}</span>
        ${unsupported ? `<span class="mod-unsupported">${t('不兼容')}</span>` : ''}
        ${conflictHtml}
        ${m.preview ? '' : `<div class="ph">${ICON.box}</div>`}
      </div>
      <div class="mod-body">
        <div class="mod-title">
          <div class="mod-name" title="${escapeHtml(m.name)}">${escapeHtml(m.name)}</div>
          ${m.version ? `<div class="mod-ver">v${escapeHtml(m.version)}</div>` : ''}
        </div>
        <div class="mod-sub">${authorHtml}</div>
        <div class="mod-desc">${escapeHtml(unsupported ? (m.incompatibleReason || t('当前部署方式无法加载')) : (m.description || t('无描述')))}</div>
        ${hotkeyHtml}
        <div class="mod-meta">${metaParts.join('')}</div>
        <div class="mod-foot">
          <label class="switch" title="${m.enabled ? t('点击停用') : t('点击启用')}">
            <input type="checkbox" ${m.enabled ? 'checked' : ''} ${unsupported ? 'disabled' : ''} data-toggle="${idx}">
            <span class="track"></span>
          </label>
          <div class="mod-actions">
            <button class="icon-btn" data-open="${idx}" title="${t('打开文件夹')}">${ICON.open}</button>
            <button class="icon-btn danger" data-del="${idx}" title="${t('删除')}">${ICON.trash}</button>
          </div>
        </div>
      </div>
    </div>`;
  }).join('');

  // 绑定事件
  grid.querySelectorAll('[data-toggle]').forEach(cb => {
    cb.addEventListener('change', async (e) => {
      const mod = state.mods[+cb.dataset.toggle];
      const enabled = e.target.checked;
      try {
        const r = await api.toggleMod({ gameDir: state.gameDir, mod, enabled });
        mod.enabled = enabled;
        // 重新扫码：冲突是后端算的，光重画 DOM 不会更新
        await loadMods();
        if (r && r.reloaded) {
          toast((enabled ? t('{0} 已启用，游戏内已重载', mod.name) : t('{0} 已禁用，游戏内已重载', mod.name)), 'ok');
        } else {
          toast((enabled ? t('{0} 已启用', mod.name) : t('{0} 已禁用', mod.name)), 'ok');
        }
        // 如果正停在冲突页，同步刷新
        if ($('view-conflicts').classList.contains('active')) await loadConflicts();
      } catch (err) {
        toast(err.message, 'err');
        e.target.checked = !enabled;
      }
    });
  });

  grid.querySelectorAll('[data-open]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const mod = state.mods[+btn.dataset.open];
      api.openFolder(mod.path);
    });
  });

  grid.querySelectorAll('[data-del]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const mod = state.mods[+btn.dataset.del];
      try {
        const ok = await api.removeMod({ mod });
        if (ok) {
          await loadMods();
          toast(t('已删除'), 'ok');
        }
      } catch (err) {
        toast(err.message, 'err');
      }
    });
  });

  // 点卡片正文 → 打开详情
  grid.querySelectorAll('.mod-card').forEach(card => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.switch') || e.target.closest('.mod-actions')) return;
      const mod = state.mods[+card.dataset.idx];
      if (mod) openDetail(mod);
    });
  });
}

// ── Mod 详情抽屉 ─────────────────────────────

async function openDetail(mod) {
  $('dTitle').textContent = mod.name;
  $('dSub').textContent = (mod.type === 'azurlua' ? 'AzurLua' : '3DMigoto') +
    (mod.version ? ' · v' + mod.version : '');
  $('dBody').innerHTML = `<p class="muted">${t('读取中…')}</p>`;
  $('drawerMask').classList.add('on');
  $('modDrawer').classList.add('on');

  try {
    const d = await api.modDetail({ mod });
    renderDetail(d);
  } catch (e) {
    $('dBody').innerHTML = `<p class="muted">${escapeHtml(e.message)}</p>`;
  }
}

function closeDetail() {
  $('drawerMask').classList.remove('on');
  $('modDrawer').classList.remove('on');
}

function renderDetail(d) {
  const m = d.mod;
  const rows = [];
  const add = (k, v) => { if (v !== undefined && v !== null && v !== '') rows.push([k, v]); };

  add(t('名称'), escapeHtml(m.name));
  add(t('标识'), `<code>${escapeHtml(m.id)}</code>`);
  add(t('类型'), m.type === 'azurlua' ? t('AzurLua（需注入运行时）') : t('3DMigoto（渲染层）'));
  add(t('版本'), m.version ? 'v' + escapeHtml(m.version) : '');
  add(t('作者'), m.author ? escapeHtml(m.author) : '');
  add(t('入口'), m.entry ? `<code>${escapeHtml(m.entry)}</code>` : '');
  add(t('体积'), fmtBytes(m.sizeBytes));
  add(t('内容'), [
    m.textures ? t('贴图 {0}', m.textures) : '',
    m.buffers ? t('缓冲 {0}', m.buffers) : '',
    m.shaders ? t('着色器 {0}', m.shaders) : '',
  ].filter(Boolean).join(' · '));
  add(t('状态'), (m.enabled ? t('已启用') : t('已停用')) + ' · ' + (m.compatible === false ? t('不可用') : t('可用')));
  add(t('仓库'), `<code>${escapeHtml(m.path)}</code>`);
  add(t('部署到'), d.deployed
    ? `<code>${escapeHtml(d.deployedTo)}</code>`
    : `<span class="muted">${t('尚未部署')}</span>`);

  let html = `<div class="d-sec">
    <div class="d-sec-title">${t('基本信息')}</div>
    <dl class="d-kv">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>
  </div>`;

  // 说明文档入口
  if (d.docFiles && d.docFiles.length) {
    html += `<div class="d-sec">
      <div class="d-sec-title">${t('说明文档')}</div>
      <div class="d-doc-row">
        ${d.docFiles.map(f => `
          <button class="btn btn-ghost btn-sm" data-doc="${escapeHtml(f.path)}">
            ${escapeHtml(f.name)}
          </button>`).join('')}
      </div>
    </div>`;
  }

  if (m.description) {
    html += `<div class="d-sec">
      <div class="d-sec-title">${t('描述')}</div>
      <div style="font-size:12.5px;line-height:1.7;color:var(--fg-1)">${escapeHtml(m.description)}</div>
    </div>`;
  }

  if (m.hotkeys && m.hotkeys.length) {
    const secInfo = m.keySectionCount
      ? `<div class="d-hint">${t('这个 Mod 有 {0} 个可切换项，共占用 {1} 个按键。', m.keySectionCount, m.hotkeys.length)}</div>`
      : `<div class="d-hint">${t('这个 Mod 注册了 {0} 个快捷键，进入游戏后生效。', m.hotkeys.length)}</div>`;

    html += `<div class="d-sec">
      <div class="d-sec-title">${t('占用的按键（{0}）', m.hotkeys.length)}</div>
      ${secInfo}
      <div class="d-keys">${m.hotkeys.map(k => `<span class="d-key">${escapeHtml(k)}</span>`).join('')}</div>
      <div class="d-hint" style="margin-top:8px;margin-bottom:0">${t('具体作用请参考 Mod 自带的说明文档。')}</div>
    </div>`;
  }

  // ── 可配置项 ──
  if (d.config && d.config.fields.length) {
    html += renderConfigSection(d.config);
  }

  // 原始文件
  for (const [name, content] of Object.entries(d.rawFiles || {})) {
    html += `<div class="d-sec">
      <div class="d-sec-title">${escapeHtml(name)}</div>
      <pre class="d-code">${escapeHtml(content)}</pre>
    </div>`;
  }

  // 文件树
  if (d.tree && d.tree.length) {
    const maxDepth = Math.min(3, Math.max(...d.tree.map(t => t.depth)));
    const shown = d.tree.filter(t => t.depth <= maxDepth).slice(0, 300);
    html += `<div class="d-sec">
      <div class="d-sec-title">${t('文件（{0} 项）', d.tree.length + (d.tree.length > 300 ? '+' : ''))}</div>
      <div class="d-tree">${shown.map(t => `
        <div class="row">
          <span style="padding-left:${t.depth * 14}px" class="${t.dir ? 'isdir' : ''}">${escapeHtml(t.name)}</span>
          ${t.dir ? '' : `<span class="sz">${fmtBytes(t.size)}</span>`}
        </div>`).join('')}</div>
    </div>`;
  }

  $('dBody').innerHTML = html;

  // 说明文档按钮
  $('dBody').querySelectorAll('[data-doc]').forEach(btn => {
    btn.addEventListener('click', () => api.openFolder(btn.dataset.doc));
  });

  // 配置保存 / 重置
  $('dBody').querySelectorAll('[data-cfg-save]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.cfgSave;
      const form = $('dBody').querySelector(`[data-cfg-id="${id}"]`);
      if (!form) return;
      btn.disabled = true;
      try {
        const values = collectConfigValues(form);
        await api.saveModConfig({ modId: id, values });
        toast(t('设置已保存，进游戏生效'), 'ok');
      } catch (e) {
        toast(e.message, 'err');
      } finally {
        btn.disabled = false;
      }
    });
  });

  $('dBody').querySelectorAll('[data-cfg-reset]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.cfgReset;
      if (!confirm(t('恢复这个 Mod 的默认设置？'))) return;
      try {
        await api.resetModConfig({ modId: id });
        const mod = state.mods.find(m => m.id === id);
        if (mod) openDetail(mod);
        toast(t('已恢复默认'), 'ok');
      } catch (e) {
        toast(e.message, 'err');
      }
    });
  });
}

// ── 可配置项表单 ──────────────────────────────

function renderConfigSection(cfg) {
  // 按 group 分组
  const groups = new Map();
  for (const f of cfg.fields) {
    const g = f.group || '';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(f);
  }

  let body = '';
  for (const [group, fields] of groups) {
    if (group) body += `<div class="cfg-group">${escapeHtml(group)}</div>`;
    for (const f of fields) body += renderConfigField(f, cfg.id);
  }

  return `<div class="d-sec">
    <div class="d-sec-title">${t('设置项（{0}）', cfg.fields.length)}</div>
    <div class="d-hint">${t('这些是 Mod 作者定义的可调项。改完点「保存设置」，进游戏后生效。')}</div>
    <div class="cfg-form" data-cfg-id="${escapeHtml(cfg.id)}">${body}</div>
    <div class="cfg-actions">
      <button class="btn btn-primary btn-sm" data-cfg-save="${escapeHtml(cfg.id)}">${t('保存设置')}</button>
      <button class="btn btn-ghost btn-sm" data-cfg-reset="${escapeHtml(cfg.id)}">${t('恢复默认')}</button>
      ${cfg.exists ? `<span class="cfg-path">${t('已保存过')}</span>` : ''}
    </div>
  </div>`;
}

function renderConfigField(f, modId) {
  const id = `cfg_${modId}_${f.key}`.replace(/[^\w]/g, '_');

  if (f.type === 'checkbox') {
    return `<div class="cfg-row">
      <label class="cfg-label" for="${id}">${escapeHtml(f.label)}</label>
      <div class="cfg-control">
        <label class="switch">
          <input type="checkbox" id="${id}" data-cfg-key="${escapeHtml(f.key)}" data-cfg-type="checkbox" ${f.value ? 'checked' : ''}>
          <span class="track"></span>
        </label>
      </div>
    </div>`;
  }

  if (f.type === 'number') {
    const attrs = [
      f.min !== undefined ? `min="${f.min}"` : '',
      f.max !== undefined ? `max="${f.max}"` : '',
      f.step !== undefined ? `step="${f.step}"` : 'step="any"',
    ].filter(Boolean).join(' ');
    return `<div class="cfg-row">
      <label class="cfg-label" for="${id}">${escapeHtml(f.label)}</label>
      <div class="cfg-control">
        <input type="number" class="input-num" id="${id}" ${attrs}
               data-cfg-key="${escapeHtml(f.key)}" data-cfg-type="number"
               value="${f.value ?? ''}">
        ${f.min !== undefined && f.max !== undefined
          ? `<span class="cfg-range">${f.min} ~ ${f.max}</span>` : ''}
      </div>
    </div>`;
  }

  if (f.type === 'hotkey') {
    const hk = describeHotkey(f.value);
    return `<div class="cfg-row">
      <div class="cfg-label">${escapeHtml(f.label)}</div>
      <div class="cfg-control">
        <span class="d-key">${escapeHtml(hk || t('未设置'))}</span>
        <span class="cfg-note">${t('游戏内可改')}</span>
      </div>
    </div>`;
  }

  if (f.type === 'select') {
    const opts = (f.options || []).map(o => {
      const val = (o && typeof o === 'object') ? o.value : o;
      const lbl = (o && typeof o === 'object') ? (o.label || o.value) : o;
      return `<option value="${escapeHtml(val)}" ${String(val) === String(f.value) ? 'selected' : ''}>${escapeHtml(lbl)}</option>`;
    }).join('');
    return `<div class="cfg-row">
      <label class="cfg-label" for="${id}">${escapeHtml(f.label)}</label>
      <div class="cfg-control">
        <select class="input-select" id="${id}" data-cfg-key="${escapeHtml(f.key)}" data-cfg-type="text">${opts}</select>
      </div>
    </div>`;
  }

  return `<div class="cfg-row">
    <label class="cfg-label" for="${id}">${escapeHtml(f.label)}</label>
    <div class="cfg-control">
      <input type="text" class="input-text" id="${id}"
             data-cfg-key="${escapeHtml(f.key)}" data-cfg-type="text"
             value="${escapeHtml(f.value ?? '')}">
    </div>
  </div>`;
}

/** 热键对象 → 可读字符串 */
function describeHotkey(v) {
  if (!v) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return vkName(v);
  if (typeof v !== 'object') return '';

  const mods = [];
  if (v.control) mods.push('Ctrl');
  if (v.alt) mods.push('Alt');
  if (v.shift) mods.push('Shift');
  const k = vkName(v.key);
  if (!k) return mods.join('+');
  return mods.length ? mods.join('+') + '+' + k : k;
}

const VK_MAP = {
  8: 'Backspace', 9: 'Tab', 13: 'Enter', 27: 'Esc', 32: 'Space',
  33: 'PageUp', 34: 'PageDown', 35: 'End', 36: 'Home',
  37: '←', 38: '↑', 39: '→', 40: '↓', 45: 'Insert', 46: 'Delete',
  48: '0', 49: '1', 50: '2', 51: '3', 52: '4', 53: '5', 54: '6', 55: '7', 56: '8', 57: '9',
  112: 'F1', 113: 'F2', 114: 'F3', 115: 'F4', 116: 'F5', 117: 'F6',
  118: 'F7', 119: 'F8', 120: 'F9', 121: 'F10', 122: 'F11', 123: 'F12',
  186: ';', 187: '=', 188: ',', 189: '-', 190: '.', 191: '/',
  192: '`', 219: '[', 220: '\\', 221: ']', 222: "'",
};

function vkName(code) {
  if (typeof code !== 'number') return '';
  if (VK_MAP[code]) return VK_MAP[code];
  if (code >= 65 && code <= 90) return String.fromCharCode(code);
  return '#' + code;
}

/** 收集表单里的值 */
function collectConfigValues(formEl) {
  const out = {};
  formEl.querySelectorAll('[data-cfg-key]').forEach(el => {
    const key = el.dataset.cfgKey;
    const type = el.dataset.cfgType;
    if (type === 'checkbox') out[key] = el.checked;
    else if (type === 'number') {
      const n = Number(el.value);
      out[key] = Number.isFinite(n) ? n : el.value;
    } else out[key] = el.value;
  });
  return out;
}

$('dClose').addEventListener('click', closeDetail);
$('drawerMask').addEventListener('click', closeDetail);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeDetail();
});

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

$('modSearch').addEventListener('input', (e) => {
  state.filter = e.target.value;
  renderMods();
});

// ── 导入：按钮 + 拖拽 ─────────────────────────

async function doImport(paths) {
  if (!paths || !paths.length) return;

  try {
    if (!await api.reviewImport({ paths })) return;
  } catch {
    toast(t('无法打开 Mod 检查，请重试。'), 'err');
    return;
  }

  // 先查重
  let checks = [];
  try {
    checks = await api.checkImport({ paths });
  } catch { /* 检查失败就直接导入 */ }

  checks = checks || [];
  const bad = checks.filter(c => c.error);
  if (bad.length) {
    toast(bad[0].error, 'err');
    if (!checks.some(c => !c.error)) return;
  }

  const dups = checks.filter(c => !c.error && c.dup);

  // 没有重复，直接导入
  if (!dups.length) {
    await runImport(paths, 'rename');
    return;
  }

  // 有重复，问用户怎么办
  const choice = await askDuplicate(dups);
  if (choice === null) return;           // 取消
  await runImport(paths, choice);
}

async function runImport(paths, onDup) {
  appendLog(t('── 导入 {0} 项（重复处理：{1}）──', paths.length,
    onDup === 'skip' ? t('跳过') : onDup === 'replace' ? t('覆盖') : t('保留两份')
  ));
  try {
    const r = await api.importFromPaths({ paths, onDup });
    await loadMods();

    if (r.imported.length) toast(t('导入 {0} 个 Mod', r.imported.length), 'ok');
    if (r.skipped.length) toast(t('跳过 {0} 个已存在的', r.skipped.length), 'info');
    if (r.errors.length) toast(r.errors[0].error, 'err');
    if (!r.imported.length && !r.skipped.length && !r.errors.length) {
      toast(t('没有识别到 Mod'), 'err');
    }
  } catch (e) {
    toast(e.message, 'err');
  }
}

/**
 * 弹出重复确认框。
 * @returns {Promise<string|null>} 'rename' | 'skip' | 'replace' | null（取消）
 */
function askDuplicate(dups) {
  return new Promise((resolve) => {
    const body = $('dupBody');
    const foot = $('dupFoot');

    $('dupTitle').textContent = dups.length === 1
      ? t('这个 Mod 已经存在')
      : t('{0} 个 Mod 已经存在', dups.length);

    body.innerHTML = dups.map(d => {
      const reasons = [];
      if (d.dup.sameContent) {
        reasons.push(t('内容<b>完全一样</b>，可能是同一个 Mod 又拖了一次'));
      } else {
        if (d.dup.sameId) {
          reasons.push(t('功能标识相同（<code>{0}</code>），同时启用可能互相冲突', escapeHtml(d.dup.sameId.id)));
        }
        if (d.dup.sameName) {
          reasons.push(t('文件夹名相同'));
        }
      }
      return `<div class="dup-item">
        <div class="dup-name">${escapeHtml(d.name)}</div>
        ${reasons.map(r => `<div class="dup-reason">${r}</div>`).join('')}
      </div>`;
    }).join('');

    const isExact = dups.every(d => d.dup.sameContent);

    foot.innerHTML = `
      <button class="modal-opt" data-choice="rename">
        <div>
          <div class="opt-main">${t('保留两份（会自动改名）')}</div>
          <div class="opt-desc">${t('新的一份名字后面加 (2)、(3)。适合两个版本都想留的情况。')}</div>
        </div>
      </button>
      <button class="modal-opt" data-choice="replace">
        <div>
          <div class="opt-main">${t('覆盖旧的')}</div>
          <div class="opt-desc">${t('删掉原来的，用这次导入的替换。适合更新到新版本。')}</div>
        </div>
      </button>
      <button class="modal-opt" data-choice="skip">
        <div>
          <div class="opt-main">${isExact ? t('跳过（推荐）') : t('跳过')}</div>
          <div class="opt-desc">${t('不导入，保持现状。')}</div>
        </div>
      </button>
      <button class="modal-cancel" data-choice="cancel">${t('取消本次导入')}</button>
    `;

    $('dupMask').classList.add('on');

    const finish = (val) => {
      $('dupMask').classList.remove('on');
      foot.innerHTML = '';
      body.innerHTML = '';
      resolve(val);
    };

    foot.querySelectorAll('[data-choice]').forEach(btn => {
      btn.addEventListener('click', () => {
        const c = btn.dataset.choice;
        finish(c === 'cancel' ? null : c);
      });
    });
  });
}

$('btnImport').addEventListener('click', async () => {
  try {
    const paths = await api.pickAndImport();
    await doImport(paths);
  } catch (e) {
    toast(e.message, 'err');
  }
});

$('btnOpenRepo').addEventListener('click', async () => {
  try {
    await api.repoOpen();
    toast(t('已打开 Mod 仓库'), 'ok');
  } catch (e) {
    toast(e.message, 'err');
  }
});

$('btnReload').addEventListener('click', async () => {
  const btn = $('btnReload');
  btn.disabled = true;
  appendLog(t('── 重载 Mod ──'));
  try {
    const r = await api.reloadMods();
    appendLog(r.ok ? `✓ ${r.detail}` : `✗ ${r.detail}`);
    toast(r.ok ? t('已发送 {0}', r.key) : r.detail, r.ok ? 'ok' : 'err');
  } catch (e) {
    appendLog('✗ ' + e.message);
    toast(e.message, 'err');
  } finally {
    btn.disabled = false;
  }
});

// 拖拽
let dragDepth = 0;

// 窗口重新获得焦点时刷新状态
// 启动游戏后 enabled.ini 可能被改变，界面不刷新就会显示旧状态
let lastFocusRefresh = 0;
window.addEventListener('focus', async () => {
  const now = Date.now();
  if (now - lastFocusRefresh < 1000) return;   // 防抖
  lastFocusRefresh = now;
  try {
    await loadMods();
    if ($('view-conflicts').classList.contains('active')) {
      await loadConflicts();
    }
  } catch { /* ignore */ }
});

// 以管理员身份运行时，Windows 的 UIPI 会拦截来自普通权限 explorer.exe 的拖放消息，
// 表现为完全无法拖入。这是系统安全机制，程序侧绕不过去。
let _elevated = null;
async function isElevated() {
  if (_elevated === null) {
    try { _elevated = await api.isElevated(); } catch { _elevated = false; }
  }
  return _elevated;
}

window.addEventListener('dragenter', async (e) => {
  if ($('view-replacement').classList.contains('active')) return;
  if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;

  if (await isElevated()) {
    toast(t('当前是管理员模式，Windows 会拦截拖入。请用「导入 Mod」按钮'), 'err');
    return;
  }

  dragDepth++;
  $('dropOverlay').classList.add('on');
});

window.addEventListener('dragover', (e) => {
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});

window.addEventListener('dragleave', (e) => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) $('dropOverlay').classList.remove('on');
});

window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('dropOverlay').classList.remove('on');

  if ($('view-replacement').classList.contains('active')) {
    toast(t('请使用此页的导入按钮添加替换文件。'));
    return;
  }

  if (await isElevated()) {
    toast(t('当前是管理员模式，Windows 会拦截拖入。请用「导入 Mod」按钮'), 'err');
    return;
  }

  const files = Array.from(e.dataTransfer.files || []);
  const paths = files.map(f => api.pathForFile(f)).filter(Boolean);
  if (!paths.length) {
    toast(t('拿不到文件路径，请用「导入 Mod」按钮'), 'err');
    return;
  }
  await doImport(paths);
});

// ── 启动游戏 ─────────────────────────────────

$('btnLaunch').addEventListener('click', () => doLaunch('direct'));

$('btnLaunchMenu').addEventListener('click', (e) => {
  e.stopPropagation();
  $('launchDropdown').classList.toggle('open');
});

document.addEventListener('click', () => {
  $('launchDropdown').classList.remove('open');
});

document.querySelectorAll('.launch-item').forEach(btn => {
  btn.addEventListener('click', () => {
    $('launchDropdown').classList.remove('open');
    doLaunch(btn.dataset.mode);
  });
});

function switchToDeployView() {
  document.querySelectorAll('.nav-item').forEach(b => b.classList.remove('active'));
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.querySelector('[data-view="deploy"]').classList.add('active');
  $('view-deploy').classList.add('active');
}

async function doLaunch(mode) {
  if (!state.gameDir) return;

  if (mode === 'plain') {
    try {
      const r = await api.launchGame(state.gameDir);
      appendLog(t('游戏已启动 (PID {0})', r.pid));
      toast(t('游戏启动中…'), 'ok');
    } catch (e) {
      toast(e.message, 'err');
    }
    return;
  }

  switchToDeployView();

  // direct-lua 显式带 AzurLua；direct 走设置里的默认值
  const useLua = mode === 'direct-lua'
    ? true
    : (mode === 'direct' ? savedSettings.defaultUseAzurLua !== false : false);

  // ── 先做分步诊断，失败就停在这里，把问题指清楚 ──
  appendLog(t('── 启动检查{0} ──', useLua ? t('（含 AzurLua）') : ''));
  let chk;
  try {
    chk = await api.launchCheck({ gameDir: state.gameDir, useAzurLua: useLua });
  } catch (e) {
    toast(t('检查失败：') + e.message, 'err');
    return;
  }

  for (const s of chk.steps) {
    const mark = s.status === 'ok' ? '✓' : s.status === 'warn' ? '!' : s.status === 'skip' ? '-' : '✗';
    appendLog(`${mark} ${s.name}${s.detail ? '  ' + s.detail : ''}`);
  }

  if (!chk.canStart) {
    const f = chk.firstFail;
    appendLog('');
    appendLog(t('卡在：{0}', f.name));
    if (f.fix) appendLog(t('做法：{0}', f.fix));
    toast(t('{0}：{1}', f.name, f.detail), 'err');
    return;
  }

  // ── 真正启动 ──
  appendLog('');
  appendLog(t('── 启动并注入 ──'));
  toast(t('正在启动，请稍等…'));

  // 注入要 5-10 秒，界面上给个明确状态，别让人以为死了
  const btn = $('btnLaunch');
  const oldText = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<span class="spin"></span> ' + t('启动中…');

  const tips = [
    t('等待 UAC 授权…'),
    t('创建游戏进程…'),
    t('注入加载器…'),
    t('游戏启动中…'),
  ];
  let ti = 0;
  const tipTimer = setInterval(() => {
    if (ti < tips.length) {
      appendLog(tips[ti++]);
    }
  }, 2500);

  try {
    const r = await api.launchInjected({ gameDir: state.gameDir, useAzurLua: useLua });
    if (!r.ok) {
      const msg = r.blockers && r.blockers.length
        ? r.blockers.map(b => b.title).join(t('；'))
        : String(r.error || '').split('\n')[0];
      toast(msg, 'err');
      if (r.blockers) r.blockers.forEach(b => appendLog('✗ ' + t('{0}：{1}', b.title, b.detail)));
      return;
    }
    if (r.alive) toast(t('注入成功 PID {0}', r.pid), 'ok');
    else toast(t('注入完成但游戏已退出'), 'err');
    if (r.detail) appendLog(r.detail);
  } catch (e) {
    toast(e.message, 'err');
    appendLog('✗ ' + e.message);
  } finally {
    clearInterval(tipTimer);
    btn.disabled = false;
    btn.innerHTML = oldText;
  }
}

// ── 设置 ─────────────────────────────────────

const DEFAULT_SETTINGS = {
  launchArgs: '-dx11 -start=azurpromilia_launcher',
  verifyMs: 8000,
  defaultUseAzurLua: true,
  deployBeforeLaunch: true,
  autoCleanGameDir: false,
  launchMode: 'direct',
  loaderDll: '',
  azurLuaDll: '',
  debugLog: false,
  theme: 'warm',
  language: 'auto',
  rememberWindow: true,
  hotkeyShow: 'CommandOrControl+Shift+M',
  hotkeyLaunch: 'CommandOrControl+Shift+G',
};

let savedSettings = { ...DEFAULT_SETTINGS };

const LAUNCH_MODE_HINTS = {
  direct: t('直接启动游戏并挂起注入，游戏加载最快'),
  launcher: t('先打开官方启动器，你在里面点「开始游戏」后再注入'),
};

async function loadSettings() {
  const st = await api.loadState();
  savedSettings = { ...DEFAULT_SETTINGS, ...(st.settings || {}) };
  const S = savedSettings;

  $('setLaunchMode').value = S.launchMode || 'direct';
  $('launchModeHint').textContent = LAUNCH_MODE_HINTS[S.launchMode] || LAUNCH_MODE_HINTS.direct;

  $('setUseAzurLua').checked = S.defaultUseAzurLua !== false;
  $('setDeployBefore').checked = S.deployBeforeLaunch !== false;
  $('setAutoClean').checked = !!S.autoCleanGameDir;
  $('setVerifyMs').value = S.verifyMs || 8000;
  $('setLaunchArgs').value = S.launchArgs || DEFAULT_SETTINGS.launchArgs;

  $('setLoaderPath').textContent = S.loaderDll || t('（内置）');
  $('setLoaderPath').title = S.loaderDll || '';
  $('setLuaPath').textContent = S.azurLuaDll || t('（内置）');
  $('setLuaPath').title = S.azurLuaDll || '';

  $('setDebugLog').checked = !!S.debugLog;
  $('setTheme').value = S.theme || 'warm';
  $('setRememberWindow').checked = S.rememberWindow !== false;
  $('setHotkeyShow').value = S.hotkeyShow || '';
  $('setHotkeyLaunch').value = S.hotkeyLaunch || '';

  try {
    const repo = await api.repoInfo();
    $('setRepoPath').textContent = repo.dir;
  } catch { /* ignore */ }
  try {
    const eng = await api.inspectEngine();
    $('setEnginePath').textContent = eng.dir;
    $('setLogPath').textContent = eng.dir + '\\d3d11_log.txt';
  } catch { /* ignore */ }

  await refreshCacheInfo();
}

async function refreshCacheInfo() {
  try {
    const c = await api.cacheInfo();
    $('setCacheInfo').textContent = c.count
      ? t('{0} 个文件，{1}', c.count, fmtBytes(c.bytes))
      : t('空');
  } catch { /* ignore */ }
}

async function saveSettings(patch) {
  const st = await api.loadState();
  st.settings = { ...DEFAULT_SETTINGS, ...(st.settings || {}), ...patch };
  await api.saveState(st);
  savedSettings = st.settings;
  toast(t('已保存'), 'ok');
}

// 启动方式
$('setLaunchMode').addEventListener('change', (e) => {
  $('launchModeHint').textContent = LAUNCH_MODE_HINTS[e.target.value] || '';
  saveSettings({ launchMode: e.target.value });
});

$('setUseAzurLua').addEventListener('change', (e) =>
  saveSettings({ defaultUseAzurLua: e.target.checked }));
$('setDeployBefore').addEventListener('change', (e) =>
  saveSettings({ deployBeforeLaunch: e.target.checked }));
$('setAutoClean').addEventListener('change', (e) =>
  saveSettings({ autoCleanGameDir: e.target.checked }));

$('setVerifyMs').addEventListener('change', (e) => {
  let n = parseInt(e.target.value, 10);
  if (!Number.isFinite(n)) n = 8000;
  n = Math.max(1000, Math.min(60000, n));
  e.target.value = n;
  saveSettings({ verifyMs: n });
});

$('setLaunchArgs').addEventListener('change', (e) => {
  const v = e.target.value.trim();
  if (!v) {
    e.target.value = DEFAULT_SETTINGS.launchArgs;
    return saveSettings({ launchArgs: DEFAULT_SETTINGS.launchArgs });
  }
  if (!v.includes('-start=')) {
    toast(t('警告：缺少 -start=，游戏可能弹「请使用启动器」'), 'err');
  }
  saveSettings({ launchArgs: v });
});

$('btnResetArgs').addEventListener('click', () => {
  $('setLaunchArgs').value = DEFAULT_SETTINGS.launchArgs;
  saveSettings({ launchArgs: DEFAULT_SETTINGS.launchArgs });
});

// 加载器路径
$('btnPickLoader').addEventListener('click', async () => {
  const p = await api.pickDll(t('选择主加载器 DLL'));
  if (!p) return;
  $('setLoaderPath').textContent = p;
  $('setLoaderPath').title = p;
  saveSettings({ loaderDll: p });
});

$('btnResetLoader').addEventListener('click', () => {
  $('setLoaderPath').textContent = t('（内置）');
  $('setLoaderPath').title = '';
  saveSettings({ loaderDll: '' });
});

$('btnPickLua').addEventListener('click', async () => {
  const p = await api.pickDll(t('选择 AzurLua 引导 DLL'));
  if (!p) return;
  $('setLuaPath').textContent = p;
  $('setLuaPath').title = p;
  saveSettings({ azurLuaDll: p });
});

$('btnResetLua').addEventListener('click', () => {
  $('setLuaPath').textContent = t('（内置）');
  $('setLuaPath').title = '';
  saveSettings({ azurLuaDll: '' });
});

// 调试
$('setDebugLog').addEventListener('change', async (e) => {
  const on = e.target.checked;
  try {
    await api.setDebugLog(on);
    saveSettings({ debugLog: on });
  } catch (err) {
    toast(err.message, 'err');
    e.target.checked = !on;
  }
});

$('btnOpenLogDir').addEventListener('click', async () => {
  try {
    const eng = await api.inspectEngine();
    await api.openFolder(eng.dir);
  } catch (e) { toast(e.message, 'err'); }
});

// 界面语言：选项由 lib/i18n.js 提供，切换后重新加载页面
(() => {
  const sel = $('setLanguage');
  const opts = [{ code: 'auto', name: t('跟随系统') }, ...window.i18n.languages];
  sel.replaceChildren(...opts.map(o => new Option(o.name, o.code)));
  sel.value = window.i18n.setting || 'en';
  sel.addEventListener('change', async (e) => {
    await window.i18n.setLanguage(e.target.value);
    location.reload();
  });
})();

// 外观
$('setTheme').addEventListener('change', (e) => {
  const t = e.target.value;
  document.documentElement.setAttribute('data-theme', t);
  try { localStorage.setItem('amm-theme', t); } catch {}
  saveSettings({ theme: t });
});

$('setRememberWindow').addEventListener('change', (e) =>
  saveSettings({ rememberWindow: e.target.checked }));

// 快捷键
$('setHotkeyShow').addEventListener('change', (e) =>
  saveSettings({ hotkeyShow: e.target.value.trim() }));
$('setHotkeyLaunch').addEventListener('change', (e) =>
  saveSettings({ hotkeyLaunch: e.target.value.trim() }));

// 数据
$('btnClearCache').addEventListener('click', async () => {
  if (!confirm(t('清空着色器缓存？下次启动会重新生成，首次加载会稍慢。'))) return;
  try {
    const r = await api.clearCache();
    await refreshCacheInfo();
    toast(t('已清理 {0} 个文件，释放 {1}', r.removed, fmtBytes(r.freedBytes)), 'ok');
  } catch (e) {
    toast(e.message, 'err');
  }
});

$('btnExportCfg').addEventListener('click', async () => {
  try {
    const p = await api.exportConfig();
    if (p) toast(t('已导出到 ') + p, 'ok');
  } catch (e) {
    toast(e.message, 'err');
  }
});

$('btnImportCfg').addEventListener('click', async () => {
  try {
    const r = await api.importConfig();
    if (r) {
      await loadSettings();
      toast(t('已导入设置'), 'ok');
    }
  } catch (e) {
    toast(e.message, 'err');
  }
});

$('btnSetOpenRepo').addEventListener('click', () => api.repoOpen());
$('btnSetOpenData').addEventListener('click', () => api.openDataDir());
$('btnSetOpenEngine').addEventListener('click', async () => {
  try {
    const eng = await api.inspectEngine();
    await api.openFolder(eng.dir);
  } catch (e) { toast(e.message, 'err'); }
});

$('btnSetRedeploy').addEventListener('click', async () => {
  appendLog(t('── 重新部署全部 Mod ──'));
  try {
    const r = await api.repoDeploy();
    await loadMods();
    toast(t('已部署 {0} 个', r.deployed.length), 'ok');
  } catch (e) {
    toast(e.message, 'err');
  }
});

$('btnSetReset').addEventListener('click', async () => {
  if (!confirm(t('恢复默认设置？不影响 Mod 文件。'))) return;
  await saveSettings(DEFAULT_SETTINGS);
  await loadSettings();
});

// ── 冲突 ─────────────────────────────────────

async function loadConflicts() {
  const host = $('conflictList');
  const summary = $('conflictSummary');

  try {
    const r = await api.getConflicts();
    // 渲染层兜一道排序：后端已经按严重程度排好了，但这里再排一次，
    // 免得哪天换了个数据来源，页面上红黄灰混在一起。
    const sevRank = { error: 0, warn: 1, info: 2 };
    const items = (r.items || []).slice().sort(
      (a, b) => (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9),
    );

    // 侧边栏红点（和页面用同一份数据，避免两边不一致）
    setConflictBadge(items);

    if (!items.length) {
      summary.textContent = t('检查了 {0} 个已启用的 Mod，没有发现问题', r.enabled);
      host.innerHTML = `<div class="empty-state">
        <div class="empty-icon">
          <svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.5"/><path d="M8 12.5l2.5 2.5L16 9.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </div>
        <p>${t('没有冲突')}</p>
        <span class="muted">${t('{0} 个已启用的 Mod 之间没有发现问题', r.enabled)}</span>
      </div>`;
      return;
    }

    const errCount = items.filter(i => i.severity === 'error').length;
    const warnCount = items.filter(i => i.severity !== 'error' && i.severity !== 'info').length;
    const infoCount = items.filter(i => i.severity === 'info').length;
    summary.textContent = [
      errCount ? t('{0} 个冲突', errCount) : '',
      warnCount ? t('{0} 个警告', warnCount) : '',
      infoCount ? t('{0} 条提示', infoCount) : '',
      t('（检查了 {0} 个已启用的 Mod）', r.enabled),
    ].filter(Boolean).join(t('，'));

    host.innerHTML = items.map(it => {
      // 三档：error（真冲突）/ warn（需要注意）/ info（只是提示）
      const sev = it.severity === 'error' ? 'err'
                : it.severity === 'info' ? 'info'
                : 'warn';
      const sevLabel = sev === 'err' ? t('冲突') : sev === 'info' ? t('提示') : t('警告');
      const kindLabel = {
        'same-id': t('标识重复'),
        'same-hotkey': t('快捷键重复'),
        'same-class': t('同时修改同一对象'),
        'same-hash': t('改了同一块几何'),
        'same-shader': t('共用着色器'),
        'scan-warning': t('扫描异常'),
      }[it.kind] || t('冲突');

      // 涉及的 Mod 名字单独突出显示。
      // 防御：data.names / it.mods 都可能是空甚至不是数组（scan-warning 就是空数组），
      // 一律兜成空行不渲染，别在页面上留个空 div。
      let names = (it.data && it.data.names) ? it.data.names : it.mods;
      if (!Array.isArray(names)) names = names ? [String(names)] : [];
      const namesHtml = names.length
        ? `<div class="cf-mods-row">${names
            .map(n => `<span class="cf-mod">${escapeHtml(String(n))}</span>`)
            .join('')}</div>`
        : '';

      // 涉及的字段/键/类
      let targetHtml = '';
      if (it.data && it.data.cls) {
        targetHtml = `<div class="cf-target"><span class="cf-target-label">${t('游戏对象')}</span><code>${escapeHtml(it.data.cls)}</code></div>`;
      } else if (it.data && it.data.key) {
        targetHtml = `<div class="cf-target"><span class="cf-target-label">${t('按键')}</span><code>${escapeHtml(it.data.key)}</code></div>`;
      } else if (it.data && it.data.id) {
        targetHtml = `<div class="cf-target"><span class="cf-target-label">${t('标识')}</span><code>${escapeHtml(it.data.id)}</code></div>`;
      }

      return `<div class="cf-item ${sev}">
        <div class="cf-head">
          <span class="cf-badge ${sev}">${sevLabel}</span>
          <span class="cf-kind">${escapeHtml(kindLabel)}</span>
        </div>
        <div class="cf-title">${escapeHtml(it.title || t('未命名冲突'))}</div>
        ${namesHtml}
        <div class="cf-detail">${escapeHtml(it.detail || '')}</div>
        ${targetHtml}
        ${it.advice ? `<div class="cf-advice"><b>${t('怎么做：')}</b>${escapeHtml(it.advice)}</div>` : ''}
      </div>`;
    }).join('');
  } catch (e) {
    summary.textContent = t('检查失败');
    host.innerHTML = `<p class="muted">${escapeHtml(e.message)}</p>`;
  }
}

$('btnRecheckConflicts').addEventListener('click', async () => {
  $('conflictList').innerHTML = `<p class="muted">${t('检查中…')}</p>`;
  await loadMods();
  await loadConflicts();
});

$('btnRunDiag').addEventListener('click', async () => {
  if (!state.gameDir) return toast(t('请先选择游戏 exe'), 'err');
  const host = $('diagList');
  host.innerHTML = `<p class="muted">${t('检查中…')}</p>`;

  try {
    const checks = await api.diagnose(state.gameDir);
    host.innerHTML = checks.map(c => `
      <div class="diag-item ${c.ok ? 'ok' : 'err'}">
        <div class="diag-icon">${c.ok ? ICON.check : ICON.cross}</div>
        <div class="diag-name">${escapeHtml(c.name)}</div>
        <div class="diag-detail">${escapeHtml(c.detail)}</div>
      </div>
    `).join('');
  } catch (e) {
    host.innerHTML = `<p class="muted">${escapeHtml(e.message)}</p>`;
  }
});

// ── 关于 ─────────────────────────────────────

$('btnOpenData').addEventListener('click', () => api.openDataDir());

// ── 窗口控制 ──────────────────────────────────

$('btnMin').addEventListener('click', () => api.win.minimize());
$('btnMax').addEventListener('click', () => api.win.toggleMax());
$('btnClose').addEventListener('click', () => api.win.close());

// ── 主题切换 ──────────────────────────────────

const THEME_KEY = 'amm-theme';

function applyTheme(name) {
  document.documentElement.setAttribute('data-theme', name);
  document.querySelectorAll('.theme-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.theme === name);
  });

}

document.querySelectorAll('.theme-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const t = btn.dataset.theme;
    applyTheme(t);
    try { localStorage.setItem(THEME_KEY, t); } catch { /* ignore */ }
  });
});

// 同步按钮选中态（主题本身已由 index.html 的内联脚本设好）
(function syncThemeButtons() {
  let current = document.documentElement.getAttribute('data-theme');
  if (current !== 'warm' && current !== 'cool') {
    let saved = null;
    try { saved = localStorage.getItem(THEME_KEY); } catch { /* ignore */ }
    current = saved === 'warm' ? 'warm' : 'cool';
    document.documentElement.setAttribute('data-theme', current);
  }
  document.querySelectorAll('.theme-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.theme === current);
  });
})();

// ── 启动 ─────────────────────────────────────

init();

// ── 关于页：打开许可证文件 ──────────────────────

function bindDocBtn(id, kind) {
  const el = $(id);
  if (!el) return;
  el.addEventListener('click', async () => {
    try {
      const r = await api.openDoc(kind);
      if (!r || !r.ok) toast(r && r.detail ? r.detail : t('打不开文件'), 'err');
    } catch (err) {
      toast(err.message, 'err');
    }
  });
}

bindDocBtn('btnOpenNotices', 'notices');
bindDocBtn('btnOpenLicense', 'license');
