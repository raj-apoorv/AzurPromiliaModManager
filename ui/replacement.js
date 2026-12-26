'use strict';

(() => {
  const el = id => document.getElementById(id);
  const api = window.api.replacement;
  const t = window.i18n.t;
  const pageSize = 80;
  let draft;
  let busy = false;

  function node(tag, text, className) {
    const item = document.createElement(tag);
    if (text) item.textContent = text;
    if (className) item.className = className;
    return item;
  }

  function status(text, kind = '') {
    const item = el('replacementStatus');
    item.textContent = text;
    item.dataset.kind = kind;
    item.hidden = !text;
  }

  function result(value) {
    if (value?.error) throw new Error(value.error);
    return value;
  }

  function refreshDisabled() {
    for (const id of ['replacementFolder', 'replacementZip', 'replacementFiles', 'replacementCancel']) {
      el(id).disabled = busy;
    }
    el('replacementList').querySelectorAll('button').forEach(button => { button.disabled = busy || button.dataset.unavailable === 'true'; });
    el('replacementDraft').querySelectorAll('input, #replacementMore').forEach(control => { control.disabled = busy; });
    el('replacementSave').disabled = busy || !draft?.entries.some(row => row.target.trim());
  }

  async function operation(action, message) {
    if (busy) return;
    busy = true;
    status(message || '');
    refreshDisabled();
    try {
      await action();
    } catch (error) {
      status(error.message, 'error');
    } finally {
      busy = false;
      refreshDisabled();
    }
  }

  function card(mod, gameDir) {
    const holder = node('article', '', 'panel replacement-card');
    const header = node('div', '', 'replacement-card-head');
    const label = node('div');
    label.append(node('h2', mod.name));
    const installed = mod.phase === 'installed';
    const needsRestore = Boolean(mod.phase) && !installed;
    label.append(node('p', installed ? t('已安装') : needsRestore ? t('需要恢复') : t('未安装'), 'muted'));
    if (mod.resourceBuild) label.append(node('p', t('此 Mod 所需的资源版本：{0}', mod.resourceBuild), 'muted'));
    if (mod.installedIn) label.append(node('p', mod.installedIn, 'muted'));

    const buttonText = installed ? t('卸载') : needsRestore ? t('恢复原文件') : t('安装');
    const button = node('button', buttonText, installed || needsRestore ? 'btn btn-ghost' : 'btn btn-primary');
    if (!gameDir && !mod.phase) {
      button.dataset.unavailable = 'true';
      button.title = t('请先选择游戏 exe');
    }
    button.addEventListener('click', () => operation(async () => {
      try {
        if (mod.phase) {
          result(await api.uninstall(mod.id));
          status(t('已恢复原文件。'));
        } else {
          const install = result(await api.install(mod.id));
          status(install.skippedLocations
            ? t('替换 Mod 已安装。跳过了 {0} 个不存在的等效资源路径。', install.skippedLocations)
            : t('替换 Mod 已安装。'));
        }
      } finally {
        await refresh();
      }
    }, mod.phase ? t('正在恢复原文件…') : t('正在备份并替换游戏文件…')));
    header.append(label, button);
    const details = node('details');
    details.append(node('summary', t('目标文件（{0}）', mod.targets.length)));
    const list = node('ul');
    list.append(...mod.targets.map(target => node('li', target)));
    details.append(list);
    holder.append(header, details);
    return holder;
  }

  async function refresh() {
    const { mods, gameDir } = result(await api.list());
    el('replacementGame').textContent = gameDir || t('请先选择游戏 exe');
    const library = el('replacementList');
    library.replaceChildren(...(mods.length ? mods.map(mod => card(mod, gameDir)) :
      [node('p', t('导入要替换的文件，安装时会备份原文件。'), 'muted')]));
    refreshDisabled();
  }

  function countMappings() {
    const count = draft.entries.filter(row => row.target.trim()).length;
    el('replacementMapped').textContent = t('已指定 {0} 个目标文件', count);
    el('replacementSave').disabled = busy || count === 0;
  }

  function mappingInput(labelText, value, change, maxLength) {
    const label = node('label', labelText);
    const input = node('input', '', 'input-text');
    input.type = 'text';
    input.value = value || '';
    input.maxLength = maxLength;
    input.spellcheck = false;
    input.addEventListener('input', () => change(input.value));
    label.append(input);
    return label;
  }

  function renderMapping() {
    const query = el('replacementFilter').value.trim().toLowerCase();
    const rows = draft.entries.filter(row => row.source.toLowerCase().includes(query));
    const mapping = el('replacementMapping');
    mapping.replaceChildren();
    for (const row of rows.slice(0, draft.visible)) {
      const item = node('div', '', 'replacement-map-row');
      const target = mappingInput(t('游戏相对路径'), row.target, value => {
        row.target = value;
        countMappings();
      }, 1024);
      const hash = mappingInput(t('原文件 SHA-256（可选）'), row.originalSha256, value => {
        row.originalSha256 = value;
      }, 64);
      item.append(node('strong', row.source), target, hash);
      mapping.append(item);
    }
    if (!rows.length) mapping.append(node('p', t('未找到匹配的文件。'), 'muted'));
    el('replacementMore').hidden = rows.length <= draft.visible;
    countMappings();
  }

  for (const [id, kind] of [
    ['replacementFolder', 'folder'], ['replacementZip', 'zip'], ['replacementFiles', 'files'],
  ]) {
    el(id).addEventListener('click', () => operation(async () => {
      const packageDraft = result(await api.pick(kind));
      if (!packageDraft) return;
      if (packageDraft.imported) {
        draft = undefined;
        el('replacementDraft').hidden = true;
        await refresh();
        status(t('已按清单导入 {0} 个替换文件。', packageDraft.count));
        return;
      }
      draft = { ...packageDraft, visible: pageSize };
      el('replacementName').value = draft.name.slice(0, 120);
      el('replacementFilter').value = '';
      el('replacementDraft').hidden = false;
      el('replacementWarnings').textContent = draft.warnings.join(' ');
      el('replacementWarnings').hidden = !draft.warnings.length;
      renderMapping();
      el('replacementName').focus();
    }));
  }

  el('replacementFilter').addEventListener('input', () => {
    draft.visible = pageSize;
    renderMapping();
  });
  el('replacementMore').addEventListener('click', () => {
    draft.visible += pageSize;
    renderMapping();
  });
  el('replacementCancel').addEventListener('click', () => {
    draft = undefined;
    el('replacementDraft').hidden = true;
  });
  el('replacementDraft').addEventListener('submit', event => {
    event.preventDefault();
    if (!draft) return;
    operation(async () => {
      const rows = draft.entries.filter(row => row.target.trim()).map(row => ({
        source: row.source, target: row.target.trim(), originalSha256: row.originalSha256?.trim(),
      }));
      result(await api.save({ id: draft.id, name: el('replacementName').value, rows }));
      draft = undefined;
      el('replacementDraft').hidden = true;
      await refresh();
      status(t('替换 Mod 已保存到仓库。'));
    }, t('正在保存替换文件…'));
  });
  el('replacementOpen').addEventListener('click', () => operation(async () => result(await api.open())));
  el('navReplacement').addEventListener('click', () => operation(refresh));
  window.addEventListener('replacement:refresh', () => operation(refresh));
})();
