'use strict';

/**
 * 扫描引擎（运行于 worker_threads，独立事件循环，主进程与界面不被阻塞）。
 *
 * 性能与磁盘保护策略：
 * 1. 元数据只读：全程仅调用 readdir / lstat，不打开、不读取任何文件内容，
 *    不产生写入操作，磁盘写放大为零。
 * 2. 并发受控：所有 I/O 经固定容量的信号量调度（默认 24），既压满 I/O 队列，
 *    又避免无界 Promise 造成的句柄耗尽与内存抖动。
 * 3. 跳过重解析点：Windows 的 junction / symlink（如兼容性目录、AppData 下的
 *    历史跳转点）会造成目录环路与重复计数，一律跳过。
 * 4. 长路径安全：超过 248 字符的路径自动加 \\?\ 前缀，避免 node_modules
 *    一类深层目录被静默截断。
 * 5. 单遍聚合：目录大小在回溯时累加，不做二次遍历，也不为排序重复 stat。
 * 6. 内存有界：每个目录只保留占用最大的若干文件明细，其余折叠为聚合项，
 *    百万级文件的整盘扫描仍可控制在数百 MB 以内。
 */

const { parentPort } = require('node:worker_threads');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');

const { isSystemPath, normalize, classify } = require('./catalog');

const FILE_DETAIL_LIMIT = 120;      // 每个目录保留的文件明细条数
const SNAPSHOT_INTERVAL_MS = 320;
const SNAPSHOT_DEPTH_LIVE = 2;
const SNAPSHOT_BRANCH_LIVE = 12;
const SNAPSHOT_BRANCH_ROOT = 34;    // 根层展示全部目标，避免目标被裁掉
const SNAPSHOT_DEPTH_FINAL = 2;
const SNAPSHOT_BRANCH_FINAL = 20;
const CHILDREN_PAGE_LIMIT = 400;
const TOP_FILES_LIMIT = 60;
const TOP_FILES_MIN_BYTES = 256 * 1024 * 1024;
const LONG_PATH_THRESHOLD = 248;
const MAX_DEPTH = 96;

const IS_WIN = process.platform === 'win32';

let aborted = false;
let scanning = false;
let roots = [];            // 展示根节点
let index = new Map();     // 小写路径 -> 目录节点
let stats = null;
let topFiles = [];
let snapshotTimer = null;
let startedAt = 0;
let liveRoot = null;       // 快速扫描的虚拟根，用于实时汇总
let liveMode = 'quick';

/**
 * 固定容量 I/O 信号量。
 *
 * 队列使用头指针而非 Array.shift()：整盘扫描时挂起任务可达数万项，
 * shift() 每次出队需要搬移整个数组，会退化为二次复杂度，
 * 这是元数据扫描中最容易被忽视的吞吐杀手。
 */
function createLimiter(max) {
  let active = 0;
  let head = 0;
  let queue = [];
  function pump() {
    while (active < max && head < queue.length) {
      const job = queue[head];
      head += 1;
      active += 1;
      job.run().then(job.resolve, job.reject).finally(() => {
        active -= 1;
        pump();
      });
    }
    if (head >= 4096 && head * 2 >= queue.length) {
      queue = queue.slice(head);
      head = 0;
    }
  }
  function schedule(run) {
    return new Promise((resolve, reject) => {
      queue.push({ run, resolve, reject });
      pump();
    });
  }
  /**
   * 中止：立即终结尚未执行的排队任务。
   * 只等待真正在途的 I/O，使停止时延收敛到一次 I/O 往返。
   */
  schedule.halt = () => {
    const pending = queue.slice(head);
    head = queue.length;
    queue = [];
    for (const job of pending) job.resolve(undefined);
  };
  return schedule;
}

let limit = createLimiter(24);

function toFsPath(p) {
  if (!IS_WIN) return p;
  if (p.startsWith('\\\\?\\')) return p;
  if (p.length < LONG_PATH_THRESHOLD) return p;
  if (p.startsWith('\\\\')) return '\\\\?\\UNC\\' + p.slice(2);
  return '\\\\?\\' + p;
}

function makeDirNode(name, fullPath, parent, meta) {
  return {
    name,
    path: fullPath,
    parent,
    size: 0,
    files: [],
    fileBytes: 0,
    fileCount: 0,
    dirCount: 0,
    restBytes: 0,
    restFiles: 0,
    children: new Map(),
    denied: 0,
    links: 0,
    system: meta && typeof meta.system === 'boolean' ? meta.system : isSystemPath(fullPath),
    category: (meta && meta.category) || (parent && parent.category) || classify(fullPath),
    meta: meta || null,
    complete: false,
  };
}

/**
 * 记录文件明细。
 *
 * 明细上限为 FILE_DETAIL_LIMIT，只有可能进入上限的文件才创建对象：
 * 目录内的长尾文件只累加到聚合值。整盘扫描时这条路径会被调用上百万次，
 * 为每个文件都分配对象会产生可观的临时垃圾，并推高堆峰值。
 */
function addFileEntry(node, name, size) {
  node.fileCount += 1;
  node.fileBytes += size;

  const files = node.files;
  if (files.length < FILE_DETAIL_LIMIT) {
    files.push({ name, size });
    if (files.length === FILE_DETAIL_LIMIT) files.sort((a, b) => b.size - a.size);
    return;
  }

  const smallest = files[files.length - 1];
  if (size <= smallest.size) {
    node.restBytes += size;
    node.restFiles += 1;
    return;
  }

  files.pop();
  node.restBytes += smallest.size;
  node.restFiles += 1;

  // 插入并维持降序，数组长度不超过上限，插入成本极低
  let index = files.length;
  files.push({ name, size });
  while (index > 0 && files[index].size > files[index - 1].size) {
    const prev = files[index - 1];
    files[index - 1] = files[index];
    files[index] = prev;
    index -= 1;
  }
}

function compactFiles(node) {
  if (node.files.length > 1) node.files.sort((a, b) => b.size - a.size);
}

function noteGlobalFile(fullPath, size) {
  if (size < TOP_FILES_MIN_BYTES) return;
  let i = topFiles.length;
  while (i > 0 && topFiles[i - 1].size < size) i -= 1;
  topFiles.splice(i, 0, { path: fullPath, name: path.win32.basename(fullPath), size });
  if (topFiles.length > TOP_FILES_LIMIT) topFiles.length = TOP_FILES_LIMIT;
}

/**
 * 遍历单个目录。目录项先一次性取出，再分块 lstat，
 * 使同一目录内的大批量文件也能形成稳定的 I/O 队列深度。
 */
async function scanDir(node, depth) {
  if (aborted) return;
  if (depth > MAX_DEPTH) {
    node.denied += 1;
    return;
  }

  let dirents;
  try {
    const fsPath = toFsPath(node.path);
    dirents = await limit(() => fsp.readdir(fsPath, { withFileTypes: true }));
  } catch {
    node.denied += 1;
    stats.denied += 1;
    return;
  }

  if (aborted) return;
  stats.dirs += 1;
  stats.lastPath = node.path;

  const subdirs = [];
  const files = [];

  for (const dirent of dirents) {
    if (dirent.isSymbolicLink()) {
      // junction / symlink：跳过以避免目录环路与重复统计
      node.links += 1;
      stats.links += 1;
      continue;
    }
    if (dirent.isDirectory()) {
      subdirs.push(dirent);
    } else if (dirent.isFile()) {
      files.push(dirent);
    }
  }

  // 目录名不含分隔符，直接拼接等价于 join，且省去逐次路径规范化：
  // 整盘扫描时该路径会被调用上百万次，是主要的热点之一。
  const prefix = node.path.endsWith('\\') ? node.path : `${node.path}\\`;

  for (let i = 0; i < files.length; i += 48) {
    if (aborted) break;
    const end = Math.min(i + 48, files.length);
    const chunk = [];
    for (let k = i; k < end; k += 1) chunk.push(files[k]);
    await Promise.all(chunk.map(async (dirent) => {
      const full = prefix + dirent.name;
      try {
        const stat = await limit(() => fsp.lstat(toFsPath(full)));
        if (aborted || !stat) return;
        if (!stat.isFile()) {
          node.links += 1;
          return;
        }
        addFileEntry(node, dirent.name, stat.size);
        stats.files += 1;
        stats.bytes += stat.size;
        noteGlobalFile(full, stat.size);
      } catch {
        stats.denied += 1;
      }
    }));
  }

  if (aborted) return;

  const pending = [];
  for (const dirent of subdirs) {
    const full = prefix + dirent.name;
    const child = makeDirNode(dirent.name, full, node, null);
    node.children.set(full, child);
    index.set(normalize(full), child);
    node.dirCount += 1;
    pending.push(scanDir(child, depth + 1).then(() => {
      node.size += child.size;
    }));
  }
  await Promise.all(pending);

  // fileBytes 已包含全部文件（含被折叠的明细），此处不再叠加 restBytes
  node.size += node.fileBytes;
  compactFiles(node);
  node.complete = true;
}

function aggregateCounts(node) {
  let files = node.fileCount;
  let dirs = node.dirCount;
  for (const child of node.children.values()) {
    const c = aggregateCounts(child);
    files += c.files;
    dirs += c.dirs;
  }
  node.totalFiles = files;
  node.totalDirs = dirs;
  return { files, dirs };
}

/**
 * 快照剪枝：界面一次只需看到根层与两层子目录，更深层级按需查询。
 * 层数与分支都必须受限——三层 24 分支会产生上万个节点，
 * 每次传输与实例化都会造成明显的瞬时内存峰值，而屏幕上仅能看到数十行。
 */
function snapshotNode(node, depth, branch) {
  const out = {
    name: node.name,
    path: node.path,
    size: node.size,
    isDir: true,
    system: node.system,
    category: node.category,
    fileCount: node.totalFiles || node.fileCount,
    dirCount: node.totalDirs || node.dirCount,
    denied: node.denied,
    complete: node.complete,
    meta: node.meta ? { label: node.meta.label, group: node.meta.group, note: node.meta.note, category: node.meta.category } : null,
    hasChildren: node.children.size > 0 || node.files.length > 0 || node.restFiles > 0,
  };
  if (depth > 0) {
    const limit = depth === SNAPSHOT_DEPTH_LIVE ? SNAPSHOT_BRANCH_ROOT : branch;
    const children = [...node.children.values()].sort((a, b) => b.size - a.size).slice(0, limit);
    out.children = children.map((child) => snapshotNode(child, depth - 1, branch));
  }
  return out;
}

function buildRootSnapshot(depth, branch) {
  return roots.map((node) => snapshotNode(node, depth, branch));
}

function currentPathHint() {
  return stats && stats.lastPath ? stats.lastPath : '';
}

function emitProgress() {
  if (!stats) return;
  if (liveMode === 'quick' && liveRoot) {
    // 快速扫描的总量在扫描过程中持续变化，需按当前子目标累加，
    // 否则汇总行会一直显示 0 直到全部结束。
    let sum = liveRoot.fileBytes;
    for (const child of liveRoot.children.values()) sum += child.size;
    liveRoot.size = sum;
  }
  parentPort.postMessage({
    type: 'progress',
    payload: {
      files: stats.files,
      dirs: stats.dirs,
      bytes: stats.bytes,
      denied: stats.denied,
      links: stats.links,
      elapsedMs: Date.now() - startedAt,
      currentPath: currentPathHint(),
      scanning,
    },
  });
}

function emitSnapshot(depth, branch) {
  parentPort.postMessage({
    type: 'snapshot',
    payload: { roots: buildRootSnapshot(depth, branch), depth, branch },
  });
}

function summaryPayload(mode, durationMs, stopped) {
  const rootSummaries = roots.map((node) => ({
    path: node.path,
    name: node.name,
    size: node.size,
    fileCount: node.totalFiles || node.fileCount,
    dirCount: node.totalDirs || node.dirCount,
    system: node.system,
    category: node.category,
    denied: node.denied,
    meta: node.meta ? { label: node.meta.label, group: node.meta.group, note: node.meta.note } : null,
  })).sort((a, b) => b.size - a.size);

  return {
    mode,
    stopped: Boolean(stopped),
    durationMs,
    totalBytes: roots.reduce((acc, node) => acc + node.size, 0),
    files: stats ? stats.files : 0,
    dirs: stats ? stats.dirs : 0,
    denied: stats ? stats.denied : 0,
    links: stats ? stats.links : 0,
    roots: rootSummaries,
    topFiles: topFiles.slice(0, TOP_FILES_LIMIT),
  };
}

function sortedEntries(node) {
  const dirs = [...node.children.values()].sort((a, b) => b.size - a.size);
  const files = node.files.slice().sort((a, b) => b.size - a.size);
  const merged = [];
  let di = 0;
  let fi = 0;
  while (di < dirs.length || fi < files.length) {
    const d = dirs[di];
    const f = files[fi];
    if (d && (!f || d.size >= f.size)) {
      merged.push({ kind: 'dir', node: d });
      di += 1;
    } else {
      merged.push({ kind: 'file', file: f });
      fi += 1;
    }
  }
  return { merged, total: merged.length };
}

function getChildren(targetPath, limitCount) {
  const key = normalize(targetPath);
  let node = index.get(key);
  if (!node) {
    node = roots.find((r) => normalize(r.path) === key);
  }
  if (!node) return null;

  const { merged, total } = sortedEntries(node);
  const page = merged.slice(0, limitCount);
  const entries = page.map((item) => {
    if (item.kind === 'dir') {
      const child = item.node;
      return {
        name: child.name,
        path: child.path,
        size: child.size,
        isDir: true,
        system: child.system,
        category: child.category,
        fileCount: child.totalFiles || child.fileCount,
        dirCount: child.totalDirs || child.dirCount,
        denied: child.denied,
        complete: child.complete,
        hasChildren: child.children.size > 0 || child.files.length > 0 || child.restFiles > 0,
      };
    }
    return {
      name: item.file.name,
      path: path.win32.join(node.path, item.file.name),
      size: item.file.size,
      isDir: false,
      system: node.system,
      category: node.category,
      hasChildren: false,
    };
  });

  const pageBytes = page.reduce((acc, item) => acc + (item.kind === 'dir' ? item.node.size : item.file.size), 0);
  const hiddenEntries = Math.max(total - page.length, 0) + node.restFiles;
  const hiddenBytes = Math.max(node.size - pageBytes, 0);
  const remainder = hiddenEntries > 0 ? { count: hiddenEntries, size: hiddenBytes } : null;

  return {
    path: node.path,
    size: node.size,
    entries,
    total,
    remainder,
    truncatedFiles: node.restFiles,
  };
}

async function runScan(options) {
  const mode = options.mode === 'deep' ? 'deep' : 'quick';
  const concurrency = Math.max(4, Math.min(64, Number(options.concurrency) || 24));

  limit = createLimiter(concurrency);
  aborted = false;
  scanning = true;
  index = new Map();
  roots = [];
  topFiles = [];
  liveRoot = null;
  liveMode = mode;
  startedAt = Date.now();
  stats = { files: 0, dirs: 0, bytes: 0, denied: 0, links: 0, lastPath: '' };

  snapshotTimer = setInterval(() => {
    emitProgress();
    emitSnapshot(SNAPSHOT_DEPTH_LIVE, SNAPSHOT_BRANCH_LIVE);
  }, SNAPSHOT_INTERVAL_MS);

  try {
    if (mode === 'quick') {
      const virtualRoot = makeDirNode('快速扫描', '', null, { category: 'root', system: false });
      virtualRoot.complete = false;
      roots.push(virtualRoot);
      liveRoot = virtualRoot;

      const targets = Array.isArray(options.targets) ? options.targets : [];
      const tasks = targets.map((target) => {
        const node = makeDirNode(target.label || path.win32.basename(target.path), target.path, virtualRoot, target);
        virtualRoot.children.set(target.path, node);
        index.set(normalize(target.path), node);
        return scanDir(node, 0);
      });

      await Promise.all(tasks);
      virtualRoot.size = [...virtualRoot.children.values()].reduce((acc, child) => acc + child.size, 0) + virtualRoot.fileBytes;
      virtualRoot.complete = !aborted;
      aggregateCounts(virtualRoot);
    } else {
      const drive = (process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '');
      const rootPath = options.rootPath || `${drive}\\`;
      const root = makeDirNode(options.rootLabel || '本地磁盘 (C:)', rootPath, null, { category: 'root', system: false });
      roots.push(root);
      liveRoot = root;
      index.set(normalize(rootPath), root);
      await scanDir(root, 0);
      root.complete = !aborted;
      aggregateCounts(root);
    }
  } finally {
    clearInterval(snapshotTimer);
    snapshotTimer = null;
    scanning = false;
  }

  const durationMs = Date.now() - startedAt;
  const stopped = aborted;
  emitProgress();
  parentPort.postMessage({ type: 'done', payload: summaryPayload(mode, durationMs, stopped) });
  emitSnapshot(SNAPSHOT_DEPTH_FINAL, SNAPSHOT_BRANCH_FINAL);
  return true;
}

parentPort.on('message', (message) => {
  if (!message || typeof message !== 'object') return;

  if (message.type === 'start') {
    if (scanning) {
      parentPort.postMessage({ type: 'error', payload: { message: '已有扫描任务正在运行' } });
      return;
    }
    runScan(message.payload || {}).catch((err) => {
      parentPort.postMessage({ type: 'error', payload: { message: err && err.message ? err.message : String(err) } });
    });
    return;
  }

  if (message.type === 'stop') {
    aborted = true;
    if (limit && typeof limit.halt === 'function') limit.halt();
    parentPort.postMessage({ type: 'stopping' });
    return;
  }

  if (message.type === 'children') {
    const { requestId, path: targetPath } = message.payload || {};
    let result = null;
    try {
      result = getChildren(targetPath, CHILDREN_PAGE_LIMIT);
    } catch {
      result = null;
    }
    parentPort.postMessage({ type: 'children', payload: { requestId, result } });
    return;
  }

  if (message.type === 'snapshotRequest') {
    emitSnapshot(message.payload && message.payload.deep ? SNAPSHOT_DEPTH_FINAL : SNAPSHOT_DEPTH_LIVE,
      message.payload && message.payload.deep ? SNAPSHOT_BRANCH_FINAL : SNAPSHOT_BRANCH_LIVE);
  }
});
