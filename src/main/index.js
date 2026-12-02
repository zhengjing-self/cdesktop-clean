'use strict';

// libuv 线程池需在首次异步 I/O 之前设定：通信为元数据密集型，
// 提高队列深度可显著提升 readdir / lstat 的并行度。
// 在文件密集型目录（数十万条目）上实测：池 64 + 并发 32 约为池 32 + 并发 16 的两倍速率。
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '64';

const { app, BrowserWindow, ipcMain, shell, clipboard, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const fsp = fs.promises;
const { Worker } = require('node:worker_threads');

const catalog = require('./catalog');
const { HistoryStore } = require('./history');

const IS_DEV = process.argv.includes('--dev');
const WORKER_ENTRY = path.join(__dirname, 'scan-worker.js');
// 并发度：负载是元数据 I/O 而非计算，不按 CPU 核数推算（多核机器上提高并发仍有明显收益）。
// 默认 32，可用 CDESKTOP_CONCURRENCY 覆盖；机械硬盘建议降到 8 左右以减少寻道。
const DEFAULT_CONCURRENCY = (() => {
  const override = Number(process.env.CDESKTOP_CONCURRENCY);
  if (Number.isFinite(override) && override >= 4) return Math.min(64, Math.round(override));
  return 32;
})();

let mainWindow = null;
let worker = null;
let history = null;
let scanState = {
  running: false,
  mode: null,
  startedAt: 0,
  sessionId: 0,
  lastSnapshot: null,
  completed: false,
};
let pendingRequests = new Map();
let requestSeq = 0;
let historyPersisted = false;

function createWindow() {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1000,
    minHeight: 620,
    backgroundColor: '#0a0d13',
    show: false,
    title: 'C 盘空间分析器',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#0a0d13',
      symbolColor: '#8c99ad',
      height: 46,
    },
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  win.once('ready-to-show', () => {
    win.show();
    if (IS_DEV) win.webContents.openDevTools({ mode: 'detach' });
  });

  win.on('closed', () => {
    mainWindow = null;
    terminateWorker();
  });

  return win;
}

function terminateWorker() {
  if (worker) {
    try {
      worker.terminate();
    } catch {
      /* 已退出 */
    }
    worker = null;
  }
  for (const [, entry] of pendingRequests) {
    clearTimeout(entry.timer);
    // 以空结果结束在途请求：调用方按「无数据」处理，避免未捕获的拒绝
    entry.resolve(null);
  }
  pendingRequests.clear();
}

function ensureWorker() {
  if (worker) return worker;
  // 限制旧生代上限：不设限时 V8 在扫描期间会把堆推到 GB 级，其中绝大部分是临时对象。
  // 设上限后 V8 提前回收，峰值明显下降，扫描耗时不变或更快；
  // 正常规模的目录树存活集远低于该上限，深度扫描仍有余量。
  const instance = new Worker(WORKER_ENTRY, {
    resourceLimits: { maxOldGenerationSizeMb: 1024 },
  });

  instance.on('message', (message) => {
    if (!message || typeof message !== 'object') return;

    if (message.type === 'children') {
      const { requestId, result } = message.payload || {};
      const entry = pendingRequests.get(requestId);
      if (entry) {
        clearTimeout(entry.timer);
        pendingRequests.delete(requestId);
        entry.resolve(result);
      }
      return;
    }

    if (!mainWindow || mainWindow.isDestroyed()) return;

    if (message.type === 'progress') {
      mainWindow.webContents.send('scan:progress', message.payload);
      return;
    }
    if (message.type === 'snapshot') {
      scanState.lastSnapshot = message.payload;
      mainWindow.webContents.send('scan:snapshot', message.payload);
      flushPendingHistory();
      return;
    }
    if (message.type === 'done') {
      scanState.running = false;
      scanState.completed = true;
      scanState.completedPayload = message.payload;
      mainWindow.webContents.send('scan:done', message.payload);
      // 最终快照在 done 之后到达，落盘需等待快照，最多等待 4 秒
      setTimeout(() => flushPendingHistory(true), 4000);
      return;
    }
    if (message.type === 'error') {
      scanState.running = false;
      mainWindow.webContents.send('scan:error', message.payload);
    }
  });

  instance.on('error', (error) => {
    scanState.running = false;
    if (mainWindow && !mainWindow.isDestroyed()) {
      const message = error && error.code === 'ERR_WORKER_OUT_OF_MEMORY'
        ? '本次扫描的目录规模超出内存上限，请改用快速扫描或分批查看'
        : (error && error.message) || '扫描线程异常终止';
      mainWindow.webContents.send('scan:error', { message });
    }
  });

  worker = instance;
  return instance;
}

function requestChildren(targetPath) {
  if (!worker) return Promise.resolve(null);
  const requestId = `req-${++requestSeq}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(requestId);
      resolve(null);
    }, 15000);
    pendingRequests.set(requestId, { resolve, timer });
    worker.postMessage({ type: 'children', payload: { requestId, path: targetPath } });
  });
}

/** 系统盘根目录，形如 "C:\\"。系统盘符由环境变量决定，不假定为 C:。 */
function systemRoot() {
  const drive = (process.env.SystemDrive || 'C:').replace(/[\\/]+$/, '');
  return `${drive}\\`;
}

function systemDriveLetter() {
  return systemRoot().slice(0, 2);
}

async function diskUsage() {
  try {
    const stat = await fsp.statfs(systemRoot());
    const total = stat.blocks * stat.bsize;
    const free = stat.bfree * stat.bsize;
    return { total, free, used: total - free, root: systemRoot() };
  } catch {
    return null;
  }
}

function registerIpc() {
  ipcMain.handle('app:info', async () => {
    const targets = await catalog.resolveQuickTargets(fs);
    return {
      version: app.getVersion(),
      electron: process.versions.electron,
      node: process.versions.node,
      platform: process.platform,
      disk: await diskUsage(),
      systemDrive: systemDriveLetter(),
      quickTargetCount: targets.length,
      quickTargets: targets.map((target) => ({ id: target.id, label: target.label, group: target.group, existing: true })),
      dataDir: app.getPath('userData'),
    };
  });

  ipcMain.handle('scan:start', async (_event, payload) => {
    const mode = payload && payload.mode === 'deep' ? 'deep' : 'quick';
    if (scanState.running) return { ok: false, error: '已有扫描任务在运行' };

    terminateWorker();
    historyPersisted = false;
    const instance = ensureWorker();
    const sessionId = scanState.sessionId + 1;
    scanState = {
      running: true,
      mode,
      startedAt: Date.now(),
      sessionId,
      lastSnapshot: null,
      completed: false,
      completedPayload: null,
    };

    const options = { mode, concurrency: DEFAULT_CONCURRENCY };
    if (mode === 'quick') {
      const targets = await catalog.resolveQuickTargets(fs);
      if (targets.length === 0) {
        scanState.running = false;
        return { ok: false, error: '未在当前系统中发现清单内的缓存目录，请改用深度扫描' };
      }
      options.targets = targets;
    } else {
      options.rootPath = systemRoot();
      options.rootLabel = `本地磁盘 (${systemDriveLetter()})`;
    }

    instance.postMessage({ type: 'start', payload: options });
    return { ok: true, sessionId, mode, targetCount: options.targets ? options.targets.length : 1 };
  });

  ipcMain.handle('scan:stop', async () => {
    if (!scanState.running || !worker) return { ok: false };
    worker.postMessage({ type: 'stop' });
    return { ok: true };
  });

  ipcMain.handle('scan:children', async (_event, payload) => {
    const targetPath = payload && payload.path;
    if (typeof targetPath !== 'string' || !targetPath) return null;
    return requestChildren(targetPath);
  });

  ipcMain.handle('shell:reveal', async (_event, payload) => {
    const targetPath = payload && payload.path;
    if (typeof targetPath !== 'string' || !targetPath) return { ok: false };
    try {
      const stat = await fsp.stat(targetPath);
      if (stat.isDirectory()) {
        const error = await shell.openPath(targetPath);
        return { ok: !error, error };
      }
      shell.showItemInFolder(targetPath);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: '路径不存在或无法访问' };
    }
  });

  ipcMain.handle('clipboard:write', async (_event, text) => {
    clipboard.writeText(String(text || ''));
    return { ok: true };
  });

  ipcMain.handle('history:list', async () => history.list());
  ipcMain.handle('history:get', async (_event, id) => history.get(id));
  ipcMain.handle('history:clear', async () => {
    await history.clear();
    return { ok: true };
  });

  ipcMain.handle('shell:openDataDir', async () => {
    const dir = path.join(app.getPath('userData'), 'history');
    await fsp.mkdir(dir, { recursive: true });
    await shell.openPath(dir);
    return { ok: true };
  });
}

async function persistHistory(payload) {
  try {
    const snapshot = scanState.lastSnapshot;
    const tree = snapshot && Array.isArray(snapshot.roots) ? snapshot.roots : [];
    await history.save({
      mode: payload.mode,
      startedAt: scanState.startedAt || Date.now() - (payload.durationMs || 0),
      durationMs: payload.durationMs,
      totalBytes: payload.totalBytes,
      files: payload.files,
      dirs: payload.dirs,
      denied: payload.denied,
      stopped: payload.stopped,
      roots: payload.roots,
      topFiles: payload.topFiles,
      tree,
    });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('history:updated');
    }
  } catch {
    /* 历史写入失败不影响扫描结果展示 */
  }
}

function flushPendingHistory(force) {
  if (historyPersisted || !scanState.completedPayload) return;
  const hasTree = scanState.lastSnapshot && Array.isArray(scanState.lastSnapshot.roots) && scanState.lastSnapshot.roots.length > 0;
  if (!hasTree && !force) return;
  historyPersisted = true;
  persistHistory(scanState.completedPayload);
}

const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    app.setAppUserModelId('com.zhengjing.cdesktopclean');
    Menu.setApplicationMenu(null);
    history = new HistoryStore(app.getPath('userData'));
    registerIpc();
    mainWindow = createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow();
    });
  });
}

app.on('window-all-closed', () => {
  terminateWorker();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  terminateWorker();
});
