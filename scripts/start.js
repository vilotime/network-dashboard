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

// 部分 Windows 环境的 AppContainer 权限会让 Chromium 沙箱子进程启动即退出
// （0x80000003）。页面只加载本地资源，启动器显式关闭 Chromium 沙箱。
const electronArgs = process.platform === 'win32'
  ? ['--no-sandbox', '.', ...process.argv.slice(2)]
  : ['.', ...process.argv.slice(2)];

const child = spawn(electron, electronArgs, {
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
