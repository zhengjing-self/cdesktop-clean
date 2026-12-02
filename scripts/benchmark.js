'use strict';

/**
 * 扫描引擎基准脚本（开发工具，不参与打包）。
 *
 * 用法：
 *   node scripts/benchmark.js <目录> [并发数]
 *
 * 输出：条目数、总字节、耗时、吞吐、与朴素递归统计的一致性校验结果。
 * 该脚本以「快速扫描」单目标方式驱动引擎，不会触发整盘深度扫描。
 */

const { Worker } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');

const target = process.argv[2];
const concurrency = Number(process.argv[3]) || 24;

if (!target) {
  console.error('usage: node scripts/benchmark.js <directory> [concurrency]');
  process.exit(1);
}

const abs = path.win32.resolve(target);
if (!fs.existsSync(abs)) {
  console.error('directory not found:', abs);
  process.exit(1);
}

function naiveSum(dir) {
  let bytes = 0;
  let files = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.win32.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          bytes += fs.lstatSync(full).size;
          files += 1;
        } catch {
          /* ignore */
        }
      }
    }
  }
  return { bytes, files };
}

const worker = new Worker(path.join(__dirname, '..', 'src', 'main', 'scan-worker.js'));
const startedAt = Date.now();

worker.on('message', (message) => {
  if (message.type === 'progress') {
    const p = message.payload;
    process.stdout.write(`\r扫描中 ${(p.files / 1000).toFixed(0)}k 文件 / ${(p.bytes / 1024 ** 3).toFixed(2)} GB   `);
  }
  if (message.type === 'done') {
    const elapsed = Date.now() - startedAt;
    const payload = message.payload;
    process.stdout.write('\n');
    console.log('--- 引擎结果 ---');
    console.log('目标        :', abs);
    console.log('并发数      :', concurrency);
    console.log('文件数      :', payload.files);
    console.log('目录数      :', payload.dirs);
    console.log('总字节      :', payload.totalBytes, `(${(payload.totalBytes / 1024 ** 3).toFixed(3)} GB)`);
    console.log('耗时        :', elapsed, 'ms');
    console.log('吞吐        :', Math.round(payload.files / (elapsed / 1000)), '文件/秒');
    console.log('权限受限    :', payload.denied, '跳过的链接:', payload.links);

    const naiveStart = Date.now();
    const naive = naiveSum(abs);
    const naiveElapsed = Date.now() - naiveStart;
    console.log('--- 朴素递归对照 ---');
    console.log('文件数      :', naive.files, '总字节:', naive.bytes, '耗时:', naiveElapsed, 'ms');
    console.log('字节一致    :', naive.bytes === payload.totalBytes ? '是' : `否（差值 ${payload.totalBytes - naive.bytes}）`);
    console.log('加速比      :', (naiveElapsed / Math.max(elapsed, 1)).toFixed(2) + 'x');

    worker.terminate();
    process.exit(0);
  }
  if (message.type === 'error') {
    console.error('扫描失败:', message.payload);
    worker.terminate();
    process.exit(1);
  }
});

worker.on('error', (err) => {
  console.error('worker 异常:', err);
  process.exit(1);
});

worker.postMessage({
  type: 'start',
  payload: {
    mode: 'quick',
    concurrency,
    targets: [{ id: 'bench', label: path.win32.basename(abs), group: 'bench', category: 'data', path: abs }],
  },
});
