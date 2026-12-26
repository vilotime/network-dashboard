'use strict';
// ---------------------------------------------------------------------------
// npm start 的启动器。
// 有些终端/工具链会设置 ELECTRON_RUN_AS_NODE=1，这会让 electron 以纯 Node
// 模式运行 main.js（require('electron') 拿不到 app 等 API），表现为一启动就报错。
// 这里在拉起 Electron 前把这个环境变量去掉。
// ---------------------------------------------------------------------------
const path = require('path');
const { spawn } = require('child_process');
const electron = require('electron');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electron, ['.', ...process.argv.slice(2)], {
  cwd: path.join(__dirname, '..'),
  stdio: 'inherit',
  env,
  windowsHide: false,
});

child.on('error', (err) => {
  console.error('[network-dashboard] 启动 Electron 失败：', err && err.message ? err.message : err);
  process.exit(1);
});
child.on('close', (code) => {
  process.exit(code === null ? 0 : code);
});
