'use strict';

/**
 * 扫描历史持久化。
 *
 * 存储位置：系统用户数据目录（app.getPath('userData')）/history。
 * 该目录位于仓库之外，扫描结果不会进入版本库。
 *
 * 结构：
 *   history/index.json     记录摘要列表，用于列表渲染
 *   history/<id>.json      单条记录明细（含剪枝后的目录树）
 * 仅保留最近 MAX_RECORDS 条，超出后按时间淘汰。
 */

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');

const MAX_RECORDS = 40;
const DETAIL_DEPTH = 3;
const DETAIL_BRANCH = 10;

class HistoryStore {
  constructor(baseDir) {
    this.dir = path.join(baseDir, 'history');
    this.indexFile = path.join(this.dir, 'index.json');
    this.ready = this.#ensureDir();
    this.queue = Promise.resolve();
  }

  async #ensureDir() {
    try {
      await fsp.mkdir(this.dir, { recursive: true });
    } catch {
      /* 目录已存在 */
    }
  }

  async #readIndex() {
    try {
      const raw = await fsp.readFile(this.indexFile, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async #writeIndex(list) {
    const tmp = `${this.indexFile}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(list, null, 2), 'utf8');
    await fsp.rename(tmp, this.indexFile);
  }

  /** 剪掉空节点与过低层级，控制单条记录体积。 */
  #prune(node, depth) {
    if (!node || typeof node !== 'object') return null;
    const out = {
      name: node.name,
      path: node.path,
      size: node.size,
      system: Boolean(node.system),
      category: node.category || null,
    };
    if (node.fileCount != null) out.fileCount = node.fileCount;
    if (depth > 0 && Array.isArray(node.children)) {
      const kept = node.children.slice(0, DETAIL_BRANCH).map((child) => this.#prune(child, depth - 1)).filter(Boolean);
      if (kept.length) out.children = kept;
    }
    return out;
  }

  async list() {
    await this.ready;
    const index = await this.#readIndex();
    return index.slice().sort((a, b) => b.startedAt - a.startedAt);
  }

  async get(id) {
    await this.ready;
    if (!/^[a-z0-9-]+$/i.test(String(id))) return null;
    try {
      const raw = await fsp.readFile(path.join(this.dir, `${id}.json`), 'utf8');
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  /**
   * 写入一条扫描记录。
   * @param {{mode:string, startedAt:number, durationMs:number, totalBytes:number,
   *          files:number, dirs:number, denied:number, stopped:boolean,
   *          roots:Array, topFiles:Array, tree:Array}} record
   */
  save(record) {
    const task = this.queue.then(async () => {
      await this.ready;
      const id = `${new Date(record.startedAt).toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 7)}`;
      const detail = {
        id,
        mode: record.mode,
        startedAt: record.startedAt,
        durationMs: record.durationMs,
        totalBytes: record.totalBytes,
        files: record.files,
        dirs: record.dirs,
        denied: record.denied || 0,
        stopped: Boolean(record.stopped),
        roots: (record.roots || []).map((root) => ({
          name: root.name,
          path: root.path,
          size: root.size,
          category: root.category,
          system: root.system,
          meta: root.meta || null,
        })),
        topFiles: (record.topFiles || []).slice(0, 20),
        tree: (record.tree || []).map((node) => this.#prune(node, DETAIL_DEPTH)).filter(Boolean),
      };

      await fsp.writeFile(path.join(this.dir, `${id}.json`), JSON.stringify(detail), 'utf8');

      const index = await this.#readIndex();
      index.push({
        id,
        mode: detail.mode,
        startedAt: detail.startedAt,
        durationMs: detail.durationMs,
        totalBytes: detail.totalBytes,
        files: detail.files,
        dirs: detail.dirs,
        denied: detail.denied,
        stopped: detail.stopped,
        top: detail.roots.slice(0, 3).map((root) => ({ name: root.name, size: root.size, path: root.path })),
      });
      index.sort((a, b) => b.startedAt - a.startedAt);
      const overflow = index.splice(MAX_RECORDS);
      await this.#writeIndex(index);

      for (const item of overflow) {
        try {
          await fsp.unlink(path.join(this.dir, `${item.id}.json`));
        } catch {
          /* 明细文件可能已不存在 */
        }
      }
      return { id };
    });
    this.queue = task.catch(() => {});
    return task;
  }

  clear() {
    const task = this.queue.then(async () => {
      await this.ready;
      let names = [];
      try {
        names = await fsp.readdir(this.dir);
      } catch {
        return true;
      }
      for (const name of names) {
        try {
          await fsp.unlink(path.join(this.dir, name));
        } catch {
          /* 忽略单个文件失败 */
        }
      }
      return true;
    });
    this.queue = task.catch(() => {});
    return task;
  }
}

module.exports = { HistoryStore };
