'use strict';

/**
 * 渲染进程：目录树视图、实时进度、历史记录。
 * 与主进程仅通过 preload 暴露的白名单接口通信。
 */

const api = window.cdesktop;

// 渲染层异常不应导致界面静默失效：统一记录，便于定位
window.addEventListener('error', (event) => {
  console.error('[renderer-error]', event.message, event.filename, event.lineno);
});
window.addEventListener('unhandledrejection', (event) => {
  console.error('[renderer-rejection]', event.reason && event.reason.message);
});

const state = {
  mode: 'quick',
  phase: 'idle',          // idle | scanning | stopping | done | error
  roots: [],
  nodes: new Map(),
  expanded: new Set(),
  pending: new Set(),
  stats: { files: 0, dirs: 0, denied: 0 },
  startedAt: 0,
  elapsed: 0,
  currentPath: '',
  view: 'scan',
  frozen: false,
  record: null,
  info: null,
  history: [],
  activeHistoryId: null,
  refreshTimer: null,
};

const el = (id) => document.getElementById(id);

const dom = {
  tree: el('tree'),
  treeWrap: el('treeWrap'),
  treeHead: el('treeHead'),
  empty: el('empty'),
  stageTitle: el('stageTitle'),
  stageSub: el('stageSub'),
  statusText: el('statusText'),
  statusRate: el('statusRate'),
  statusDenied: el('statusDenied'),
  primary: el('primaryBtn'),
  progress: el('progressTrack'),
  mTotal: el('mTotal'),
  mFiles: el('mFiles'),
  mDirs: el('mDirs'),
  mElapsed: el('mElapsed'),
  tickerPath: el('tickerPath'),
  ctx: el('ctxmenu'),
  ctxRevealLabel: el('ctxRevealLabel'),
  modal: el('modal'),
  modalConfirm: el('modalConfirm'),
  modalCancel: el('modalCancel'),
  toast: el('toast'),
  diskText: el('diskText'),
  diskLabel: el('diskLabel'),
  diskBar: el('diskBar'),
  quickCount: el('quickCount'),
  historyList: el('historyList'),
  expandTop: el('expandTop'),
  collapseAll: el('collapseAll'),
  appVersion: el('appVersion'),
  modeList: el('modeList'),
  viewScan: el('viewScan'),
  viewHistory: el('viewHistory'),
  historyTab: document.querySelector('.rail-tab[data-view="history"]'),
};

/* ── 格式化 ─────────────────────────────────────────────── */

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  let index = 0;
  let size = value;
  while (size >= 1024 && index < BYTE_UNITS.length - 1) {
    size /= 1024;
    index += 1;
  }
  const digits = size >= 100 ? 0 : size >= 10 ? 1 : 2;
  return `${size.toFixed(digits)} ${BYTE_UNITS[index]}`;
}

function formatCount(value) {
  return (Number(value) || 0).toLocaleString('zh-CN');
}

function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return `${minutes} 分 ${seconds} 秒`;
  return `${Math.floor(minutes / 60)} 时 ${minutes % 60} 分`;
}

function formatClock(timestamp) {
  const date = new Date(timestamp);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

function percentOf(part, whole) {
  if (!whole) return 0;
  return Math.min(100, (part / whole) * 100);
}

/* ── 节点模型 ───────────────────────────────────────────── */

function makeNode(raw) {
  const existing = state.nodes.get(raw.path);
  const node = existing || {
    path: raw.path,
    name: raw.name,
    size: 0,
    isDir: true,
    system: false,
    category: null,
    hasChildren: false,
    children: null,
    loaded: false,
    remainder: null,
    meta: null,
  };
  node.name = raw.name;
  node.size = raw.size || 0;
  node.isDir = raw.isDir !== false;
  node.system = Boolean(raw.system);
  node.category = raw.category || null;
  node.hasChildren = raw.hasChildren !== false;
  node.fileCount = raw.fileCount || 0;
  node.dirCount = raw.dirCount || 0;
  node.denied = raw.denied || 0;
  node.complete = Boolean(raw.complete);
  node.meta = raw.meta || null;
  state.nodes.set(raw.path, node);

  if (Array.isArray(raw.children) && !node.loaded) {
    node.children = raw.children.map((child) => makeNode(child));
    node.hasChildren = node.children.length > 0;
  }
  return node;
}

function ingestSnapshot(payload) {
  if (!payload || !Array.isArray(payload.roots)) return;
  if (state.frozen) return;
  state.roots = payload.roots.map((raw) => makeNode(raw));
  if (!state.autoExpanded && state.roots.length > 0) {
    for (const root of state.roots) state.expanded.add(root.path);
    state.autoExpanded = true;
  }
}

function entriesToNodes(result) {
  const nodes = result.entries.map((entry) => {
    const node = makeNode({
      path: entry.path,
      name: entry.name,
      size: entry.size,
      isDir: entry.isDir,
      system: entry.system,
      category: entry.category,
      hasChildren: entry.hasChildren,
      fileCount: entry.fileCount,
      dirCount: entry.dirCount,
      denied: entry.denied,
      complete: entry.complete,
    });
    if (!entry.isDir) {
      node.children = null;
      node.hasChildren = false;
      node.loaded = true;
    }
    return node;
  });
  return { nodes, remainder: result.remainder || null };
}

async function loadChildren(node) {
  if (!node || !node.path || !node.isDir || state.frozen) return;
  if (node.loaded || state.pending.has(node.path)) return;
  state.pending.add(node.path);
  render();
  try {
    const result = await api.fetchChildren(node.path);
    if (result) {
      const { nodes, remainder } = entriesToNodes(result);
      node.children = nodes;
      node.remainder = remainder;
      node.loaded = true;
      node.hasChildren = nodes.length > 0 || Boolean(remainder);
      node.size = result.size || node.size;
    } else {
      node.loaded = true;
      node.children = [];
      node.hasChildren = false;
    }
  } catch {
    // 扫描会话已切换或引擎已退出，保留占位状态即可
  } finally {
    state.pending.delete(node.path);
    render();
  }
}

/* ── 渲染 ───────────────────────────────────────────────── */

function totalBytes() {
  return state.roots.reduce((acc, node) => acc + (node.size || 0), 0);
}

function tagsFor(node, depth) {
  const tags = [];
  if (node.system) tags.push('<span class="tag tag-system">系统</span>');
  if (node.denied > 0) tags.push(`<span class="tag tag-denied" title="该目录下 ${node.denied} 处无法访问">受限</span>`);
  if (depth <= 1 && !node.system && node.meta && node.meta.group && state.mode === 'quick' && !state.frozen) {
    tags.push(`<span class="tag tag-group">${escapeHtml(node.meta.group)}</span>`);
  }
  return tags.length ? `<span class="tags">${tags.join('')}</span>` : '';
}

function rowHtml(node, depth, parentSize) {
  const pct = percentOf(node.size, parentSize);
  const zero = node.size === 0 ? ' is-zero' : '';
  const classes = ['tree-row'];
  classes.push(node.isDir ? 'is-dir' : 'is-file');
  if (node.system) classes.push('is-system');
  if (node.category === 'trash') classes.push('is-trash');

  const expanded = state.expanded.has(node.path);
  const twistyClass = node.isDir ? (expanded ? 'twisty is-open' : 'twisty') : 'twisty is-leaf';
  const icon = node.isDir ? '#i-folder' : '#i-file';
  const width = Math.max(pct, pct > 0 ? 1.5 : 0).toFixed(2);

  let html = `<div class="${classes.join(' ')}" data-path="${escapeHtml(node.path)}" data-dir="${node.isDir ? '1' : '0'}" style="--depth:${depth}">
    <div class="row-main">
      <span class="row-guides"></span>
      <span class="${twistyClass}"><svg><use href="#i-chevron"/></svg></span>
      <span class="row-ico"><svg><use href="${icon}"/></svg></span>
      <span class="row-label" title="${escapeHtml(node.path)}">${escapeHtml(node.name)}</span>
      ${tagsFor(node, depth)}
    </div>
    <div class="row-dist" title="占上级目录 ${pct.toFixed(1)}%">
      <span class="dist-track"><i style="width:${width}%"></i></span>
      <span class="dist-pct">${pct >= 10 ? pct.toFixed(0) : pct.toFixed(1)}%</span>
    </div>
    <div class="row-size${zero}">${formatBytes(node.size)}</div>
  </div>`;

  if (node.isDir && expanded) {
    if (node.children && node.children.length > 0) {
      const children = node.children.slice().sort((a, b) => b.size - a.size);
      for (const child of children) {
        html += rowHtml(child, depth + 1, node.size);
      }
      if (node.remainder && node.remainder.count > 0) {
        html += `<div class="row-rest" style="--depth:${depth}">其余 ${formatCount(node.remainder.count)} 项 · ${formatBytes(node.remainder.size)}</div>`;
      }
      if (node.denied > 0) {
        html += `<div class="row-note" style="--depth:${depth}">${node.denied} 处目录无法访问，已跳过</div>`;
      }
    } else if (node.children && node.children.length === 0) {
      html += `<div class="row-rest" style="--depth:${depth}">空目录</div>`;
    } else if (!node.path || state.pending.has(node.path)) {
      html += `<div class="row-skeleton" style="--depth:${depth}"></div>`;
    } else if (state.frozen) {
      html += `<div class="row-rest" style="--depth:${depth}">历史记录仅保留三层结构</div>`;
    } else if (node.hasChildren) {
      html += `<div class="row-skeleton" style="--depth:${depth}"></div>`;
      loadChildren(node);
    } else {
      html += `<div class="row-rest" style="--depth:${depth}">无可展开内容</div>`;
    }
  }
  return html;
}

function render() {
  try {
    renderTree();
  } catch (error) {
    // 单次渲染失败不应清空已有视图，记录后等待下一次快照重试
    console.error('[render]', error && error.message);
  }
}

function renderTree() {
  const total = totalBytes();
  const scrollTop = dom.treeWrap.scrollTop;

  if (state.roots.length === 0) {
    dom.tree.innerHTML = '';
    dom.empty.hidden = false;
    dom.treeHead.hidden = true;
    dom.expandTop.disabled = true;
    dom.collapseAll.disabled = true;
    return;
  }

  dom.empty.hidden = true;
  dom.treeHead.hidden = false;
  dom.expandTop.disabled = false;
  dom.collapseAll.disabled = state.expanded.size === 0;

  const parts = [];
  const roots = state.roots.slice().sort((a, b) => b.size - a.size);
  for (const root of roots) {
    const parentSize = roots.length === 1 ? root.size : total;
    parts.push(rowHtml(root, 0, parentSize));
  }
  dom.tree.innerHTML = parts.join('');
  dom.treeWrap.scrollTop = scrollTop;
  // 指标与树共用同一次渲染的根节点数值，避免两者来自不同快照而出现偏差
  renderMetrics();
}

/* ── 指标与状态 ─────────────────────────────────────────── */

function renderMetrics() {
  const total = totalBytes();
  dom.mTotal.textContent = total > 0 ? formatBytes(total) : '—';
  dom.mFiles.textContent = state.stats.files ? formatCount(state.stats.files) : '—';
  dom.mDirs.textContent = state.stats.dirs ? formatCount(state.stats.dirs) : '—';
  dom.mElapsed.textContent = state.elapsed > 0 ? formatDuration(state.elapsed) : '—';
  dom.mTotal.classList.toggle('is-accent', state.phase === 'done');
}

function renderStatus() {
  const rate = state.phase === 'scanning' && state.elapsed > 500
    ? Math.round(state.stats.files / (state.elapsed / 1000))
    : 0;

  dom.statusRate.textContent = rate > 0 ? `${formatCount(rate)} 项/秒` : '—';
  dom.statusDenied.textContent = `受限 ${formatCount(state.stats.denied)}`;
  dom.tickerPath.textContent = state.currentPath || (state.phase === 'idle' ? '等待扫描' : '—');

  const labels = {
    idle: '就绪',
    scanning: '扫描中',
    stopping: '正在停止…',
    done: state.record && state.record.stopped ? '已停止' : '扫描完成',
    error: '扫描失败',
  };
  dom.statusText.textContent = state.frozen ? '历史记录' : labels[state.phase] || '就绪';
  dom.progress.classList.toggle('is-on', state.phase === 'scanning');

  dom.primary.classList.toggle('is-stop', state.phase === 'scanning' || state.phase === 'stopping');
  dom.primary.disabled = state.phase === 'stopping';
  dom.primary.querySelector('.primary-text').textContent =
    state.phase === 'scanning' ? '停止扫描'
      : state.phase === 'stopping' ? '正在停止…'
        : state.phase === 'done' ? '重新扫描'
          : '开始扫描';

  dom.modeList.classList.toggle('is-locked', state.phase === 'scanning');
  for (const card of dom.modeList.querySelectorAll('.mode-card')) {
    card.disabled = state.phase === 'scanning' || state.phase === 'stopping';
  }

  // 扫描进行中禁止进入历史视图：两者会争用同一棵树的展示状态
  const locked = state.phase === 'scanning' || state.phase === 'stopping';
  const historyTab = dom.historyTab;
  if (historyTab) {
    historyTab.disabled = locked;
    historyTab.title = locked ? '扫描完成后可查看历史' : '';
  }
}

function renderStageHeader() {
  if (state.frozen && state.record) {
    dom.stageTitle.textContent = '历史记录';
    dom.stageSub.textContent = `${state.record.mode === 'deep' ? '深度扫描' : '快速扫描'} · ${formatClock(state.record.startedAt)} · 耗时 ${formatDuration(state.record.durationMs)}${state.record.stopped ? ' · 中途停止' : ''}`;
    return;
  }
  if (state.phase === 'idle') {
    dom.stageTitle.textContent = '尚未扫描';
    dom.stageSub.textContent = '选择模式后开始扫描，结果按占用大小降序排列';
    return;
  }
  const modeLabel = state.mode === 'deep' ? '深度扫描' : '快速扫描';
  dom.stageTitle.textContent = state.phase === 'done'
    ? (state.record && state.record.stopped ? '扫描已停止（部分结果）' : '扫描结果')
    : `${modeLabel}进行中`;
  const targetCount = state.mode === 'quick' && state.info ? state.info.quickTargetCount : 0;
  dom.stageSub.textContent = targetCount > 0
    ? `按占用大小降序 · 覆盖 ${targetCount} 个目录 · 右键可定位到资源管理器`
    : '按占用大小降序 · 右键可定位到资源管理器';
}

function refreshAll() {
  renderMetrics();
  renderStatus();
  renderStageHeader();
}

/* ── 扫描控制 ───────────────────────────────────────────── */

function resetTree() {
  state.roots = [];
  state.nodes.clear();
  state.expanded.clear();
  state.pending.clear();
  state.stats = { files: 0, dirs: 0, denied: 0 };
  state.elapsed = 0;
  state.currentPath = '';
  state.record = null;
  state.frozen = false;
  state.activeHistoryId = null;
  state.autoExpanded = false;
  state.finalRefreshed = false;
}

async function startScan(mode) {
  if (state.phase === 'scanning' || state.phase === 'stopping') return;
  resetTree();
  state.mode = mode;
  state.phase = 'scanning';
  state.startedAt = Date.now();
  state.view = 'scan';
  dom.tree.innerHTML = '';
  dom.empty.hidden = false;
  dom.empty.querySelector('.empty-title').textContent = '正在扫描';
  dom.empty.querySelector('.empty-desc').textContent = mode === 'deep'
    ? '正在遍历整盘目录树，可随时停止。'
    : '正在读取缓存与数据目录的元数据。';
  refreshAll();

  const result = await api.startScan(mode);
  if (!result || !result.ok) {
    state.phase = 'error';
    dom.empty.querySelector('.empty-title').textContent = '无法开始扫描';
    dom.empty.querySelector('.empty-desc').textContent = (result && result.error) || '未知错误';
    refreshAll();
    return;
  }
  startRefreshLoop();
}

async function stopScan() {
  if (state.phase !== 'scanning') return;
  state.phase = 'stopping';
  refreshAll();
  await api.stopScan();
}

function startRefreshLoop() {
  stopRefreshLoop();
  state.refreshTimer = setInterval(() => {
    if (state.phase !== 'scanning') return;
    state.elapsed = Date.now() - state.startedAt;
    renderMetrics();
    renderStatus();
    refreshExpanded();
  }, 1000);
}

function stopRefreshLoop() {
  if (state.refreshTimer) {
    clearInterval(state.refreshTimer);
    state.refreshTimer = null;
  }
}

async function refreshExpanded() {
  if (state.frozen) return;
  const targets = [];
  for (const path of state.expanded) {
    if (!path) continue;
    const node = state.nodes.get(path);
    if (node && node.isDir && node.loaded && targets.length < 8) targets.push(node);
  }
  for (const node of targets) {
    if (state.pending.has(node.path)) continue;
    state.pending.add(node.path);
    try {
      const result = await api.fetchChildren(node.path);
      if (result) {
        const { nodes, remainder } = entriesToNodes(result);
        node.children = nodes;
        node.remainder = remainder;
        node.size = result.size || node.size;
      }
    } catch {
      // 忽略单次刷新失败，下一轮继续
    } finally {
      state.pending.delete(node.path);
    }
  }
  if (targets.length) render();
}

/* ── 事件绑定 ───────────────────────────────────────────── */

function toggleNode(path) {
  const node = state.nodes.get(path);
  if (!node || !node.isDir) return;
  if (state.expanded.has(path)) {
    state.expanded.delete(path);
  } else {
    state.expanded.add(path);
    if (!node.loaded && !state.frozen) loadChildren(node);
  }
  render();
}

function openContextMenu(event, node) {
  event.preventDefault();
  dom.ctx.dataset.path = node.path;
  dom.ctx.dataset.dir = node.isDir ? '1' : '0';
  dom.ctxRevealLabel.textContent = node.isDir ? '在资源管理器中打开' : '打开所在文件夹';

  const width = 214;
  const height = 78;
  const x = Math.min(event.clientX, window.innerWidth - width - 8);
  const y = Math.min(event.clientY, window.innerHeight - height - 8);
  dom.ctx.style.left = `${x}px`;
  dom.ctx.style.top = `${y}px`;
  dom.ctx.hidden = false;
}

function hideContextMenu() {
  dom.ctx.hidden = true;
}

function showToast(text) {
  dom.toast.textContent = text;
  dom.toast.hidden = false;
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => { dom.toast.hidden = true; }, 1900);
}

function bindTreeEvents() {
  dom.tree.addEventListener('click', (event) => {
    const row = event.target.closest('.tree-row');
    if (!row) return;
    const path = row.dataset.path;
    if (!state.nodes.has(path)) return;
    if (row.dataset.dir === '1') toggleNode(path);
  });

  dom.tree.addEventListener('contextmenu', (event) => {
    const row = event.target.closest('.tree-row');
    if (!row) return;
    const node = state.nodes.get(row.dataset.path);
    if (node) openContextMenu(event, node);
  });

  dom.tree.addEventListener('dblclick', async (event) => {
    const row = event.target.closest('.tree-row');
    if (!row) return;
    await api.reveal(row.dataset.path);
  });

  dom.ctx.addEventListener('click', async (event) => {
    const button = event.target.closest('button');
    if (!button) return;
    const targetPath = dom.ctx.dataset.path;
    hideContextMenu();
    if (button.dataset.action === 'reveal') {
      const result = await api.reveal(targetPath);
      if (result && !result.ok) showToast(result.error || '无法打开该位置');
    } else if (button.dataset.action === 'copy') {
      await api.copyText(targetPath);
      showToast('已复制路径');
    }
  });

  document.addEventListener('click', (event) => {
    if (!dom.ctx.hidden && !dom.ctx.contains(event.target)) hideContextMenu();
  });

  window.addEventListener('blur', hideContextMenu);
  window.addEventListener('resize', hideContextMenu);
}

function bindControls() {
  dom.modeList.addEventListener('click', (event) => {
    const card = event.target.closest('.mode-card');
    if (!card || card.disabled) return;
    state.mode = card.dataset.mode === 'deep' ? 'deep' : 'quick';
    for (const item of dom.modeList.querySelectorAll('.mode-card')) {
      item.classList.toggle('is-active', item === card);
    }
    refreshAll();
  });

  dom.primary.addEventListener('click', () => {
    if (state.phase === 'scanning') {
      stopScan();
      return;
    }
    if (state.mode === 'deep') {
      showModal();
      return;
    }
    startScan('quick');
  });

  dom.expandTop.addEventListener('click', async () => {
    const roots = state.roots.slice();
    for (const root of roots) {
      state.expanded.add(root.path);
      if (root.path && !root.loaded && !state.frozen) await loadChildren(root);
    }
    render();
  });

  dom.collapseAll.addEventListener('click', () => {
    state.expanded.clear();
    render();
  });

  el('modalCancel').addEventListener('click', hideModal);
  el('modalConfirm').addEventListener('click', () => {
    hideModal();
    startScan('deep');
  });
  dom.modal.addEventListener('click', (event) => {
    if (event.target === dom.modal) hideModal();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      hideContextMenu();
      hideModal();
    }
  });

  for (const tab of document.querySelectorAll('.rail-tab')) {
    tab.addEventListener('click', () => switchView(tab.dataset.view));
  }

  el('openDataDir').addEventListener('click', () => api.openDataDir());
  el('clearHistory').addEventListener('click', async () => {
    await api.history.clear();
    await loadHistory();
    showToast('历史已清空');
  });
}

function showModal() {
  dom.modal.hidden = false;
}

function hideModal() {
  dom.modal.hidden = true;
}

/* ── 视图切换 ───────────────────────────────────────────── */

function switchView(view) {
  if (view === 'history' && (state.phase === 'scanning' || state.phase === 'stopping')) return;
  state.view = view === 'history' ? 'history' : 'scan';
  for (const tab of document.querySelectorAll('.rail-tab')) {
    tab.classList.toggle('is-active', tab.dataset.view === state.view);
  }
  dom.viewScan.hidden = state.view !== 'scan';
  dom.viewHistory.hidden = state.view !== 'history';
  if (state.view === 'history') {
    loadHistory();
  } else if (state.frozen) {
    exitHistoryView();
  }
}

async function loadHistory() {
  state.history = await api.history.list();
  if (!state.history.length) {
    dom.historyList.innerHTML = '<div class="history-empty">暂无扫描记录<br/>完成一次扫描后会保留在此处</div>';
    return;
  }
  dom.historyList.innerHTML = state.history.map((item) => {
    const chipClass = item.stopped ? 'is-stopped' : item.mode === 'deep' ? 'is-deep' : '';
    const chipText = item.stopped ? '已停止' : item.mode === 'deep' ? '深度' : '快速';
    return `<button class="history-item${item.id === state.activeHistoryId ? ' is-active' : ''}" data-id="${item.id}">
      <div class="history-row1">
        <span class="history-size">${formatBytes(item.totalBytes)}</span>
        <span class="history-chip ${chipClass}">${chipText}</span>
      </div>
      <div class="history-meta">
        <span>${formatClock(item.startedAt)}</span>
        <span>${formatDuration(item.durationMs)}</span>
        <span>${formatCount(item.files)} 文件</span>
      </div>
    </button>`;
  }).join('');

  for (const item of dom.historyList.querySelectorAll('.history-item')) {
    item.addEventListener('click', () => openHistory(item.dataset.id));
  }
}

async function openHistory(id) {
  if (state.phase === 'scanning' || state.phase === 'stopping') return;
  const record = await api.history.get(id);
  if (!record) {
    showToast('记录不存在或已被清理');
    return;
  }
  const payloadRoots = record.tree || [];
  state.frozen = true;
  state.record = { ...record };
  state.mode = record.mode;
  state.nodes.clear();
  state.expanded.clear();
  state.pending.clear();
  state.roots = payloadRoots.map((raw) => makeNode(raw));
  const normalizeHistory = (node) => {
    node.hasChildren = Boolean(node.children && node.children.length);
    node.loaded = true;
    if (node.children) for (const child of node.children) normalizeHistory(child);
  };
  for (const root of state.roots) normalizeHistory(root);

  // 历史记录已保存三层结构，默认展开，便于直接观察当时分布
  const walk = (node) => {
    if (node.children && node.children.length) state.expanded.add(node.path);
    if (node.children) for (const child of node.children) walk(child);
  };
  for (const root of state.roots) walk(root);

  state.stats = { files: record.files, dirs: record.dirs, denied: record.denied };
  state.elapsed = record.durationMs;
  state.activeHistoryId = id;
  stopRefreshLoop();
  state.phase = 'done';
  render();
  refreshAll();
  state.view = 'history';
  for (const tab of document.querySelectorAll('.rail-tab')) {
    tab.classList.toggle('is-active', tab.dataset.view === 'history');
  }
  dom.viewScan.hidden = true;
  dom.viewHistory.hidden = false;
  loadHistory();
}

function exitHistoryView() {
  state.frozen = false;
  state.record = null;
  state.activeHistoryId = null;
  state.roots = [];
  state.nodes.clear();
  state.expanded.clear();
  state.phase = 'idle';
  state.elapsed = 0;
  state.currentPath = '';
  state.stats = { files: 0, dirs: 0, denied: 0 };
  dom.empty.querySelector('.empty-title').textContent = '等待扫描';
  dom.empty.querySelector('.empty-desc').textContent = '快速扫描覆盖常用缓存与数据目录；深度扫描遍历整盘目录树。';
  render();
  refreshAll();
}

/* ── 主进程事件 ─────────────────────────────────────────── */

function subscribe() {
  api.on('scan:progress', (payload) => {
    if (!payload || state.frozen) return;
    state.stats.files = payload.files;
    state.stats.dirs = payload.dirs;
    state.stats.denied = payload.denied;
    state.elapsed = payload.elapsedMs;
    state.currentPath = payload.currentPath || state.currentPath;
    renderMetrics();
    renderStatus();
  });

  api.on('scan:snapshot', (payload) => {
    if (state.frozen) return;
    ingestSnapshot(payload);
    dom.empty.hidden = true;
    render();
    renderStageHeader();
    if (state.phase === 'done' && !state.finalRefreshed) {
      state.finalRefreshed = true;
      refreshExpanded();
    }
  });

  api.on('scan:done', (payload) => {
    stopRefreshLoop();
    state.phase = 'done';
    state.elapsed = payload.durationMs;
    state.stats.files = payload.files;
    state.stats.dirs = payload.dirs;
    state.stats.denied = payload.denied;
    state.record = payload;
    dom.empty.querySelector('.empty-title').textContent = '等待扫描';
    dom.empty.querySelector('.empty-desc').textContent = '快速扫描覆盖常用缓存与数据目录；深度扫描遍历整盘目录树。';
    refreshAll();
    render();
    // 终局数据以完整快照为准
    setTimeout(() => { if (state.phase === 'done' && !state.frozen) render(); }, 600);
  });

  api.on('scan:error', (payload) => {
    stopRefreshLoop();
    state.phase = 'error';
    state.currentPath = (payload && payload.message) || '扫描线程异常';
    refreshAll();
  });

  api.on('history:updated', () => {
    if (state.view === 'history') loadHistory();
  });
}

/* ── 初始化 ─────────────────────────────────────────────── */

async function init() {
  bindTreeEvents();
  bindControls();
  subscribe();
  render();
  refreshAll();

  try {
    const info = await api.info();
    state.info = info;
    dom.quickCount.textContent = `${info.quickTargetCount} 项`;
    dom.appVersion.textContent = `v${info.version}`;
    if (info.systemDrive) dom.diskLabel.textContent = info.systemDrive;
    if (info.disk) {
      const used = info.disk.used;
      const total = info.disk.total;
      const pct = percentOf(used, total);
      dom.diskText.textContent = `已用 ${formatBytes(used)} / ${formatBytes(total)} · 可用 ${formatBytes(info.disk.free)}`;
      dom.diskBar.style.width = `${pct.toFixed(1)}%`;
      dom.diskBar.classList.toggle('is-tight', pct >= 88);
    } else {
      dom.diskText.textContent = '磁盘信息不可用';
    }
  } catch {
    dom.diskText.textContent = '磁盘信息不可用';
  }

  await loadHistory();
}

init();
