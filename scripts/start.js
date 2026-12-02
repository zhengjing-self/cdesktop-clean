'use strict';

/**
 * 启动器。
 *
 * 某些终端环境会把 ELECTRON_RUN_AS_NODE 置为 1，此时 electron 可执行文件会
 * 以纯 Node 模式运行，主进程拿不到 app 对象而直接报错。启动前清除该变量，
 * 保证 npm start 在任何 shell 环境下行为一致。
 *
 * 用法：node scripts/start.js [--dev]
 */

const { spawn } = require('node:child_process');
const path = require('node:path');
const electronBinary = require('electron');

const projectRoot = path.join(__dirname, '..');
const args = [projectRoot, ...process.argv.slice(2)];

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronBinary, args, { stdio: 'inherit', env, windowsHide: false });

child.on('close', (code) => process.exit(code == null ? 0 : code));
child.on('error', (error) => {
  console.error('启动失败:', error.message);
  process.exit(1);
});
