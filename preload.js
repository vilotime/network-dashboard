'use strict';

// 通过 contextBridge 只暴露最小接口：接收数据/状态、请求接口、手动刷新、设置与本地存储
const { contextBridge, ipcRenderer } = require('electron');

// 主进程 handler 抛出的错误，Electron 会包一层
//   "Error invoking remote method 'api:get': Error: 未授权终端"
// 这层前缀属于技术噪音，界面上只该看到后面那句，所以在唯一的出口统一剥掉——
// 渲染进程里几十处 `加载失败：${err.message}` 都不用各自处理。
function cleanIpcError(err) {
  const raw = String((err && err.message) || err || '').trim();
  return raw.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '') || '未知错误';
}

function invoke(channel, ...args) {
  return ipcRenderer.invoke(channel, ...args).catch((err) => { throw new Error(cleanIpcError(err)); });
}

contextBridge.exposeInMainWorld('netana', {
  onData: (callback) => {
    ipcRenderer.on('dashboard:data', (_event, payload) => callback(payload));
  },
  onStatus: (callback) => {
    ipcRenderer.on('dashboard:status', (_event, payload) => callback(payload));
  },
  // 服务端判定客户端版本过旧（426）：渲染进程弹一次提醒
  onOutdated: (callback) => {
    ipcRenderer.on('app:outdated', (_event, payload) => callback(payload));
  },
  // 终端通道占满（429 服务器繁忙）：进锁定态；{busy:false} 表示已经恢复
  onBusy: (callback) => {
    ipcRenderer.on('app:busy', (_event, payload) => callback(payload));
  },
  // 收到 403（被停用 / 移出名单）：让页面立刻重查一次授权状态
  onAccessCheck: (callback) => {
    ipcRenderer.on('app:access', (_event, payload) => callback(payload));
  },
  refresh: () => ipcRenderer.send('dashboard:refresh'),
  // 启动加载页期间探测主进程是否仍有长任务；渲染进程用自己的帧稳定性配合判断
  mainPing: () => invoke('app:ping'),
  splashHidden: () => ipcRenderer.send('app:splash-hidden'),
  // 滚动期间先不推整卡数据，等滚动结束再刷新，避免滚动帧里夹着主进程重算和大块 DOM 更新
  setUiScrolling: (active) => ipcRenderer.send('ui:scrolling', !!active),
  // 主进程请求切页（点系统通知 → 通知中心）
  onGoto: (callback) => {
    ipcRenderer.on('app:goto', (_event, payload) => callback(payload));
  },
  // 首屏第一块内容画完了：主进程收到后才把窗口显示出来（避免先闪过骨架/占位）
  firstPaint: () => ipcRenderer.send('app:first-paint'),
  get: (pathname) => invoke('api:get', pathname),
  post: (pathname, body) => invoke('api:post', pathname, body),
  analyze: (key, force) => invoke('api:analyze', key, force),
  // 设置（API Key 本地保存 + 设备标识码 + 水印开关）
  settings: {
    get: () => invoke('settings:get'),
    setApiKey: (apiKey) => invoke('settings:set-api-key', apiKey),
    setWatermark: (enabled) => invoke('settings:set-watermark', enabled),
    // 勿扰模式：mode = off | 1h | 4h | today | custom（custom 时 minutes 有效）
    setDnd: (mode, minutes) => invoke('settings:set-dnd', mode, minutes),
  },
  // 未授权 / 被停用 / 到期：让主进程停掉数据轮询（参数 false 恢复）
  setRestricted: (restricted) => ipcRenderer.send('app:restricted', {
    restricted: !!restricted,
  }),
  // 复制文本：全站禁用了选中，渲染进程拿不到可靠的剪贴板权限，
  // 统一交给主进程的 clipboard 模块写
  copyText: (text) => invoke('app:copy-text', String(text || '')),
  quit: () => ipcRenderer.send('app:quit'),
  // 在线时长激励：手动刷新计数上报（成就用）+ 心跳回包（称号 / 成就变化）
  activityBurst: () => invoke('activity:burst'),
  onActivity: (callback) => {
    ipcRenderer.on('activity:changed', (_event, payload) => callback(payload));
  },
  // 免责声明（内容来自 notice.txt；首次启动确认一次，改文件后会自动重新确认）
  notice: {
    get: () => invoke('notice:get'),
    accept: () => invoke('notice:accept'),
    // 应用内「公告」页面：已读回执 / 问卷提交
    list: () => invoke('notice:list'),
    ack: (ids) => invoke('notice:ack', ids),
    answer: (id, values) => invoke('notice:answer', id, values),
    clear: (id) => invoke('notice:clear', id),
  },
  // 更新完成：主进程推版本号与更新说明，界面用应用内弹窗展示
  onUpdateDone: (callback) => {
    ipcRenderer.on('app:update-done', (_event, payload) => callback(payload));
  },
  // 主进程轮询到新的未读公告时推给界面（红点 + 列表）
  onNoticeUnread: (callback) => {
    ipcRenderer.on('notice:unread', (_event, payload) => callback(payload));
  },
  // 开发者选项：连接方式切换（SSH / 内网穿透）
  connection: {
    set: (payload) => invoke('connection:set', payload),
  },
  // 事件简报（本地）
  summary: {
    get: (key) => invoke('summary:get', key),
  },
  // 自定义事件（本地）
  custom: {
    list: () => invoke('custom:list'),
    get: (customId) => invoke('custom:get', customId),
    create: (payload) => invoke('custom:create', payload),
    append: (payload) => invoke('custom:append', payload),
    rename: (payload) => invoke('custom:rename', payload),
    delete: (payload) => invoke('custom:delete', payload),
    updateNode: (payload) => invoke('custom:update-node', payload),
    addNode: (payload) => invoke('custom:add-node', payload),
    setTimeline: (payload) => invoke('custom:set-timeline', payload),
    regenerate: (payload) => invoke('custom:regenerate', payload),
  },
  // 无边框窗口的自绘标题栏（拖动由 CSS 的 -webkit-app-region: drag 交给系统处理）
  minimize: () => ipcRenderer.send('win:minimize'),
  toggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
  close: () => ipcRenderer.send('win:close'),
  onWinState: (callback) => {
    ipcRenderer.on('win:state', (_event, payload) => callback(payload));
  },
  // 窗口正在做最大化/还原的缩放动画（这段时间渲染进程别逐帧重排图表）
  onWinAnimating: (callback) => {
    ipcRenderer.on('win:animating', (_event, payload) => callback(payload));
  },
  // 窗口获得/失去焦点（标题栏红黄绿灯的激活态）
  onWinFocus: (callback) => {
    ipcRenderer.on('win:focus', (_event, payload) => callback(payload));
  },
  // 数据模式从本地 RSS 切到服务器（或反向）时通知页面重新加载当前模式的数据
  onModeChanged: (callback) => {
    ipcRenderer.on('data-mode:changed', (_event, payload) => callback(payload));
  },
  // 本地 RSS 版新增：数据源管理、服务器模式、设置页等本地能力
  local: {
    info: () => invoke('app:info'),
    openDataFolder: () => invoke('app:openDataFolder'),
    refreshAll: () => invoke('data:refresh'),
    mode: {
      get: () => invoke('mode:get'),
      set: (mode) => invoke('mode:set', mode),
    },
    onUpdated: (callback) => {
      ipcRenderer.on('data:updated', () => callback());
    },
    sources: {
      list: () => invoke('sources:list'),
      save: (source) => invoke('sources:save', source),
      remove: (id) => invoke('sources:remove', id),
      test: (input) => invoke('sources:test', input),
      fetchNow: (id) => invoke('sources:fetchNow', id),
    },
    server: {
      get: () => invoke('server:get'),
      set: (config) => invoke('server:set', config),
      test: (config) => invoke('server:test', config),
      refresh: () => invoke('server:refresh'),
      sync: (options) => invoke('server:sync', options),
      cancelSync: () => invoke('server:cancel-sync'),
      onSyncProgress: (callback) => {
        ipcRenderer.on('server:sync-progress', (_event, payload) => callback(payload));
      },
      pickFrpCa: () => invoke('server:pick-frp-ca'),
      pickFrpPath: () => invoke('server:pick-frp-path'),
    },
    llm: {
      get: () => invoke('llm:get'),
      set: (config) => invoke('llm:set', config),
      test: (config) => invoke('llm:test', config),
    },
  },
});
