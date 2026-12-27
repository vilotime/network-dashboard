'use strict';
// ---------------------------------------------------------------------------
// network-dashboard 主进程
// 本地模式（RSS）/ 服务器模式（自建服务器 + 可选 frp 隧道）两套数据池，
// 以及渲染进程的 IPC 接口。
// 无遥测、无账号、无在线时长/排行榜、无防截屏/水印、无自更新/系统计划任务。
// ---------------------------------------------------------------------------
const {
  app, BrowserWindow, ipcMain, Menu, Tray, nativeImage, nativeTheme, shell,
  safeStorage, clipboard, screen, dialog,
} = require('electron');
const path = require('path');

// 如果 Electron 被以纯 Node 模式运行（例如终端里带着 ELECTRON_RUN_AS_NODE=1），
// require('electron') 拿不到 app；给出明确提示，而不是抛一堆 TypeError。
if (!app || typeof app.requestSingleInstanceLock !== 'function') {
  console.error(
    '[network-dashboard] 请通过 npm start 启动。' +
    '当前 Electron 运行在 Node 模式（检查环境变量 ELECTRON_RUN_AS_NODE 是否被设为 1）。'
  );
  process.exit(1);
}
// 某些 Windows 安装目录的 AppContainer 权限会让 Chromium 沙箱子进程启动即退出
// （0x80000003）。页面只加载本地界面资源；打包后的应用也关闭 Chromium 沙箱。
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('no-sandbox');
}

// 开发/自动化联调：把 Electron profile 和单实例锁指向独立目录，避免和正在运行的实例抢锁
if (process.env.NETANA_PROFILE_DIR) {
  try {
    app.setPath('userData', path.resolve(process.env.NETANA_PROFILE_DIR));
  } catch (_err) { /* ignore */ }
}
const fs = require('fs');
const crypto = require('crypto');
const { fetchFeed, validateUrl } = require('./lib/rss');
const { buildDashboard, buildEvents, normalizeTitle } = require('./lib/topics');
const compat = require('./lib/compat-api');
const eventEngine = require('./lib/event-engine');
const llmEngine = require('./lib/llm');
const remoteApi = require('./lib/remote');

const HOUR = 3600 * 1000;
const MIN_INTERVAL = 5;
const MAX_INTERVAL = 1440;
const MAX_ITEMS_PER_SOURCE = 300;
// 每次拉取给命中的条目记一条快照：原版事件聚簇用名次变化做里程碑/阶段判断。
const MAX_HISTORY_AGE_MS = 31 * 24 * 3600 * 1000;
const MAX_HISTORY_ENTRIES = 9000;

// 服务器模式（自建服务器数据源）
const REMOTE_SNAPSHOT_ITEM_LIMIT = 500;
const REMOTE_SYNC_COVERAGE_VERSION = 2;
const REMOTE_HISTORY_PAGE_SIZE = 50;
const REMOTE_BACKFILL_WINDOW_HOURS = 12;
const REMOTE_WINDOW_PAGE_LIMIT = 200;
const REMOTE_SYNC_DAY_OPTIONS = [3, 7, 14, 30];
const REMOTE_SYNC_DEFAULT_DAYS = 30;

function normalizeSyncDays(value) {
  const days = Number(value);
  return REMOTE_SYNC_DAY_OPTIONS.includes(days) ? days : REMOTE_SYNC_DEFAULT_DAYS;
}
// 本地保留至少覆盖事件页最大的 720 小时窗口；超出窗口的条目才丢弃。
const REMOTE_ITEM_MAX_AGE_MS = 31 * 24 * 3600 * 1000;
const REMOTE_SOURCES_REFRESH_MS = 5 * 60 * 1000;
const FRP_START_TIMEOUT_MS = 15000;

// 首次启动内置的数据源（用户可以改、可以删；删掉后不会自动恢复）
// v1: Stack Overflow 博客 / 少数派；v2: 爱范儿 / 开源中国；
// v3 换成 36氪 / 虎嗅 / IT之家；v4 新增 Solidot / 少数派；
// v5 移除爱范儿 / 开源中国；v6 移除少数派；v7 把开源中国加回默认；
// v8 把 Stack Overflow 官方博客加回默认。每一项都通过应用自己的 fetchFeed 验证过。
const DEFAULT_SOURCES_VERSION = 8;
// 每一代内置默认源退役时，只移除“本次升级新退役”的那组 URL；
// 用户后来重新手动添加的旧源，不会在下一次升级里反复被删。
const RETIRED_DEFAULT_SOURCE_URLS = [
  {
    version: 2,
    urls: [
      'https://stackoverflow.blog/feed/',
      'https://sspai.com/feed',
    ],
  },
  {
    version: 3,
    urls: [
      'https://www.ifanr.com/feed',
      'https://www.oschina.net/news/rss',
    ],
  },
  {
    version: 5,
    urls: [
      'https://www.ifanr.com/feed',
      'https://www.oschina.net/news/rss',
    ],
  },
  {
    version: 6,
    urls: [
      'https://sspai.com/feed',
    ],
  },
  {
    version: 7,
    // 旧版本标记可能停在 6 而少数派/爱范儿仍残留在 sources.json，再清一次。
    urls: [
      'https://sspai.com/feed',
      'https://www.ifanr.com/feed',
    ],
  },
];
const DEFAULT_SOURCES = [
  {
    id: 'default-36kr',
    name: '36氪',
    url: 'https://www.36kr.com/feed',
    intervalMinutes: 30,
    enabled: true,
  },
  {
    id: 'default-huxiu',
    name: '虎嗅',
    url: 'https://www.huxiu.com/rss/0.xml',
    intervalMinutes: 30,
    enabled: true,
  },
  {
    id: 'default-ithome',
    name: 'IT之家',
    url: 'https://www.ithome.com/rss/',
    intervalMinutes: 30,
    enabled: true,
  },
  {
    id: 'default-solidot',
    name: 'Solidot',
    url: 'https://www.solidot.org/index.rss',
    intervalMinutes: 30,
    enabled: true,
  },
  {
    id: 'default-oschina',
    name: '开源中国',
    url: 'https://www.oschina.net/news/rss',
    intervalMinutes: 30,
    enabled: true,
  },
  {
    id: 'default-stackoverflow',
    name: 'Stack Overflow 博客',
    url: 'https://stackoverflow.blog/feed',
    intervalMinutes: 30,
    enabled: true,
  },
];

let mainWindow = null;
let dataDir = '';
let notifyTimer = null;
let tickTimer = null;
let workChain = Promise.resolve();
let rendererReady = false;
let windowShown = false;
let tray = null;
let isQuitting = false;

// 服务器模式运行时。frp visitor 只在服务器模式下运行；切回本地模式会立刻停掉。
let serverRuntime = {
  phase: 'idle',          // idle | connecting | ready | error
  error: '',
  meta: null,
  base: '',
  tunnelPort: 0,
  frpcProc: null,
  frpcConfigPath: '',
  sourcesRefreshedAt: 0,
  lastSyncAt: '',
  signature: '',
  generation: 0,
};
let remoteOperationPromise = Promise.resolve();
let activeServerSyncControl = null;
let queuedManualSyncControl = null;
let serverReconnectTimer = null;
let serverReconnectAttempt = 0;
const SERVER_RECONNECT_DELAYS = [1200, 2500, 5000, 10000, 20000, 30000];
const temporaryFrpcProcs = new Set();

function clearServerReconnectTimer() {
  if (serverReconnectTimer) {
    clearTimeout(serverReconnectTimer);
    serverReconnectTimer = null;
  }
}

function resetServerReconnect() {
  clearServerReconnectTimer();
  serverReconnectAttempt = 0;
}

function scheduleServerReconnect() {
  if (currentDataMode() !== 'server' || serverReconnectTimer) return;
  const delay = SERVER_RECONNECT_DELAYS[
    Math.min(serverReconnectAttempt, SERVER_RECONNECT_DELAYS.length - 1)
  ];
  serverReconnectAttempt += 1;
  // 启动阶段偶尔会遇到 frp / 网络还没就绪。前几次失败先保持“正在连接”，
  // 并自动重试，避免刚进应用就弹“服务器连接失败”。
  if (serverRuntime.phase === 'error' && serverReconnectAttempt <= 3) {
    serverRuntime.phase = 'connecting';
  }
  serverReconnectTimer = setTimeout(() => {
    serverReconnectTimer = null;
    if (currentDataMode() !== 'server') return;
    if (serverRuntime.phase === 'ready') return;
    ensureServerMode(true).catch(() => {});
  }, delay);
}

// ---------------------------------------------------------------------------
// 本地文件读写
// ---------------------------------------------------------------------------
function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function filePath(name) {
  return path.join(dataDir, name);
}

function readJson(file, fallback) {
  try {
    // 用户手工编辑过的 JSON 可能带 UTF-8 BOM，先去掉再解析
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch (_err) {
    return fallback;
  }
}

function writeJson(file, value, compact = false) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, compact ? undefined : 2), 'utf8');
  fs.renameSync(tmp, file);
}

function readSources() {
  const doc = readJson(filePath('sources.json'), { sources: [] });
  return Array.isArray(doc && doc.sources) ? doc.sources : [];
}

function writeSources(sources) {
  writeJson(filePath('sources.json'), { sources });
}

function pushHistoryEntry(history, at, entry) {
  const list = Array.isArray(history) ? history.slice() : [];
  const last = list[list.length - 1];
  if (last && last.at === at) list[list.length - 1] = entry;
  else list.push(entry);
  return list;
}

function trimHistory(history, maxAgeMs, maxEntries) {
  const cutoff = Date.now() - maxAgeMs;
  return (Array.isArray(history) ? history : [])
    .filter((entry) => {
      const time = Date.parse(String((entry && entry.at) || ''));
      return Number.isFinite(time) && time >= cutoff;
    })
    .slice(-maxEntries);
}

function ensureDefaultSources() {
  const marker = filePath('sources-seeded.json');
  const markerDoc = readJson(marker, null);
  const markerVersion = markerDoc && Number(markerDoc.version) || 0;
  if (markerVersion >= DEFAULT_SOURCES_VERSION) return;

  let sources = readSources();
  const removedIds = new Set();
  // 每次内置默认源版本升级时，移除本次升级新退役的默认源及其缓存条目；
  // 用户自己另外加的源不受影响。只按旧默认 URL 识别，用户改过地址的源保留。
  const retiredUrls = new Set();
  for (const group of RETIRED_DEFAULT_SOURCE_URLS) {
    if (markerVersion < group.version) {
      for (const url of group.urls) retiredUrls.add(url);
    }
  }
  sources = sources.filter((s) => {
    const url = String((s && s.url) || '').trim();
    if (retiredUrls.has(url)) {
      if (s.id) removedIds.add(s.id);
      return false;
    }
    return true;
  });
  if (removedIds.size) {
    writeItems(readItems().filter((it) => !removedIds.has(it.sourceId)));
  }

  const existingUrls = new Set(sources.map((s) => String((s && s.url) || '').trim()));
  let changed = false;
  for (const preset of DEFAULT_SOURCES) {
    if (existingUrls.has(preset.url)) continue;
    let name = preset.name;
    if (sources.some((s) => String((s && s.name) || '').trim().toLowerCase() === name.toLowerCase())) {
      name = `${preset.name}（内置）`;
    }
    let id = preset.id;
    let suffix = 1;
    while (sources.some((s) => s.id === id)) {
      id = `${preset.id}-${suffix}`;
      suffix += 1;
    }
    sources.push({
      id,
      name,
      url: preset.url,
      intervalMinutes: preset.intervalMinutes,
      enabled: preset.enabled,
      createdAt: new Date().toISOString(),
      lastFetchAt: '',
      lastStatus: '',
      lastError: '',
      lastCount: 0,
    });
    existingUrls.add(preset.url);
    changed = true;
  }
  if (changed || !fs.existsSync(filePath('sources.json'))) {
    writeSources(sources);
  }
  try {
    writeJson(marker, { seededAt: new Date().toISOString(), version: DEFAULT_SOURCES_VERSION });
  } catch (_err) {
    // 标记写不进去时下次启动最多再合并一次，不影响使用
  }
}

function readItems() {
  const doc = readJson(filePath('items.json'), { items: [] });
  return Array.isArray(doc && doc.items) ? doc.items : [];
}

function writeItems(items) {
  writeJson(filePath('items.json'), { items });
}

// 服务器模式的数据池与本地 RSS 完全分开，切换模式时互不影响。
function readRemoteSources() {
  const doc = readJson(filePath('remote-sources.json'), { sources: [] });
  return Array.isArray(doc && doc.sources) ? doc.sources : [];
}

function writeRemoteSources(sources) {
  writeJson(filePath('remote-sources.json'), { sources });
}

function readRemoteItems() {
  const doc = readJson(filePath('remote-items.json'), { items: [] });
  return Array.isArray(doc && doc.items) ? doc.items : [];
}

function writeRemoteItems(items) {
  // 完整快照历史有几百 MB 级增长空间，落盘用紧凑 JSON，读写和启动解析都更省时
  writeJson(filePath('remote-items.json'), { items }, true);
}

function clearRemoteData() {
  writeRemoteSources([]);
  writeRemoteItems([]);
}

// 旧版本每个快照只请求 300 条、并按 300 条裁剪本地条目，无法支持
// “在时间区间内完整计算”的图表。升级后清空一次远程数据，重新从服务器
// 下载保留窗口内的全部快照；本地模式和自定义事件不受影响。
function migrateRemoteSyncCoverage() {
  const marker = filePath('remote-sync-coverage.json');
  const doc = readJson(marker, null);
  if (doc && Number(doc.version) >= REMOTE_SYNC_COVERAGE_VERSION) return;
  const hadRemoteData = readRemoteSources().length > 0 || readRemoteItems().length > 0;
  if (hadRemoteData) clearRemoteData();
  removeFileQuietly(filePath('origin-chart-cache.json'));
  writeJson(marker, {
    version: REMOTE_SYNC_COVERAGE_VERSION,
    migratedAt: new Date().toISOString(),
  });
}

// 旧版本只缓存了当前热度，没有历史热度；事件追踪需要按原始热度画曲线。
// 检测到爬虫来源的缓存没有 heatHistory 时，清一次该来源的缓存游标，重新拉取快照历史。
function migrateRemoteHeatHistory() {
  // 已经完成迁移就不再为了检查字段而解析整份远程历史；否则每次启动都会多扫一遍大文件
  const marker = filePath('remote-heat-migration.json');
  const done = readJson(marker, null);
  if (done && Number(done.version) >= REMOTE_SYNC_COVERAGE_VERSION) return;
  const sources = readRemoteSources();
  const items = readRemoteItems();
  const crawlerIds = new Set(
    sources
      .filter((source) => source.serverType === 'crawler' || source.serverType === 'origin')
      .map((source) => source.id)
  );
  if (!crawlerIds.size) {
    writeJson(marker, {
      version: REMOTE_SYNC_COVERAGE_VERSION,
      migratedAt: new Date().toISOString(),
    });
    return;
  }
  const stale = new Set();
  for (const item of items) {
    if (!crawlerIds.has(item.sourceId)) continue;
    if (!Object.prototype.hasOwnProperty.call(item, 'heatHistory')) stale.add(item.sourceId);
  }
  if (stale.size) {
    writeRemoteSources(sources.map((source) => (
      stale.has(source.id)
        ? {
          ...source,
          lastSeq: 0,
          lastFetchAt: '',
          lastSnapshotAt: '',
          lastStatus: '',
          lastError: '',
          lastCount: 0,
          historyGap: false,
        }
        : source
    )));
    writeRemoteItems(items.filter((item) => !stale.has(item.sourceId)));
  }
  writeJson(marker, {
    version: REMOTE_SYNC_COVERAGE_VERSION,
    migratedAt: new Date().toISOString(),
  });
}

function readCustomEvents() {
  const doc = readJson(filePath('custom-events.json'), { events: [] });
  return Array.isArray(doc && doc.events) ? doc.events : [];
}

function writeCustomEvents(events) {
  writeJson(filePath('custom-events.json'), { events });
}

function readSettings() {
  const doc = readJson(filePath('settings.json'), {});
  const server = doc && doc.server && typeof doc.server === 'object' ? doc.server : {};
  const llm = doc && doc.llm && typeof doc.llm === 'object' ? doc.llm : {};
  return {
    dataMode: doc && doc.dataMode === 'server' ? 'server' : 'local',
    server: {
      connectionMode: server.connectionMode === 'frp' ? 'frp' : 'direct',
      baseUrl: String(server.baseUrl || ''),
      tokenEnc: String(server.tokenEnc || ''),
      token: String(server.token || ''),
      frpServer: String(server.frpServer || ''),
      frpTokenEnc: String(server.frpTokenEnc || ''),
      frpToken: String(server.frpToken || ''),
      frpSecretEnc: String(server.frpSecretEnc || ''),
      frpSecret: String(server.frpSecret || ''),
      frpService: String(server.frpService || 'netana'),
      frpCaFile: String(server.frpCaFile || ''),
      frpPath: String(server.frpPath || ''),
      syncDays: normalizeSyncDays(server.syncDays),
    },
    llm: {
      baseUrl: String(llm.baseUrl || llmEngine.DEFAULT_BASE_URL),
      model: String(llm.model || llmEngine.DEFAULT_MODEL),
      apiKeyEnc: String(llm.apiKeyEnc || ''),
      apiKey: String(llm.apiKey || ''),
    },
  };
}

function readSummaries() {
  const doc = readJson(filePath('summaries.json'), {});
  return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : {};
}

function writeSummaries(doc) {
  writeJson(filePath('summaries.json'), doc || {});
}

// 服务器模式的事件分析缓存加独立前缀，切换模式时不会串结果。
function summaryCacheKey(key) {
  return readSettings().dataMode === 'server' ? `server|${key}` : key;
}

function clearServerSummaryCache() {
  const summaries = readSummaries();
  let changed = false;
  for (const key of Object.keys(summaries)) {
    if (!key.startsWith('server|')) continue;
    delete summaries[key];
    changed = true;
  }
  if (changed) writeSummaries(summaries);
}

// 事件 key 从旧版的标题哈希（t_xxx）换成原版的 source::url 后，把旧的模型分析缓存
// 按标题快照映射到新事件上，避免用户已经生成过的分析丢失。
function migrateLegacySummaries() {
  const summaries = readSummaries();
  const legacyKeys = Object.keys(summaries).filter((key) => key.startsWith('t_'));
  if (!legacyKeys.length) return;
  let events;
  try {
    events = eventEngine.allEvents({
      sources: readSources(),
      items: readItems(),
      now: new Date(),
    }, { hours: 720 });
  } catch (err) {
    console.error('[summaries] 迁移旧缓存时读取事件失败:', err && err.message);
    return;
  }
  const titleToLegacy = new Map();
  for (const event of events) {
    const titles = new Set([event.title]);
    for (const member of event.members || []) if (member.title) titles.add(member.title);
    for (const step of event.progress || []) if (step.title) titles.add(step.title);
    for (const title of titles) {
      const normalized = normalizeTitle(title) || title;
      const legacyKey = `t_${crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 16)}`;
      if (legacyKeys.includes(legacyKey)) titleToLegacy.set(legacyKey, event);
    }
  }
  let changed = false;
  for (const legacyKey of legacyKeys) {
    const event = titleToLegacy.get(legacyKey);
    if (!event || !event.key || event.key === legacyKey) continue;
    if (!summaries[event.key]) summaries[event.key] = summaries[legacyKey];
    delete summaries[legacyKey];
    changed = true;
  }
  if (changed) writeSummaries(summaries);
}

function writeSettings(settings) {
  writeJson(filePath('settings.json'), settings);
}

// ---------------------------------------------------------------------------
// 令牌：优先用系统安全存储（Windows DPAPI），不可用时退回本地明文
// ---------------------------------------------------------------------------
function encryptToken(token) {
  const text = String(token || '').trim();
  if (!text) return { tokenEnc: '', token: '' };
  try {
    if (safeStorage && safeStorage.isEncryptionAvailable()) {
      return { tokenEnc: safeStorage.encryptString(text).toString('base64'), token: '' };
    }
  } catch (_err) {
    // fall through
  }
  return { tokenEnc: '', token: text };
}

function decryptToken(server) {
  if (!server) return '';
  if (server.tokenEnc) {
    try {
      if (safeStorage && safeStorage.isEncryptionAvailable()) {
        return safeStorage.decryptString(Buffer.from(server.tokenEnc, 'base64'));
      }
    } catch (_err) {
      return '';
    }
  }
  return String(server.token || '');
}

// ---------------------------------------------------------------------------
// 数据模式：本地 RSS / 自建服务器（v1 协议 + 可选 frp STCP）
// ---------------------------------------------------------------------------
function currentDataMode() {
  return readSettings().dataMode;
}

function serverTokenOf(server) {
  return decryptToken(server || {});
}

// ---------------------------------------------------------------------------
// 服务器模式只同步来源与快照；看板、趋势、事件和词频全部在本地计算。
// 不读取旧版客户端授权，也不请求服务器的图表或分析接口。
// ---------------------------------------------------------------------------

function serverFrpTokenOf(server) {
  return decryptToken({
    tokenEnc: (server && server.frpTokenEnc) || '',
    token: (server && server.frpToken) || '',
  });
}

function serverFrpSecretOf(server) {
  return decryptToken({
    tokenEnc: (server && server.frpSecretEnc) || '',
    token: (server && server.frpSecret) || '',
  });
}

function serverConfigComplete(server) {
  if (!server) return false;
  if (server.connectionMode === 'frp') {
    return !!(String(server.frpServer || '').trim()
      && String(server.frpSecretEnc || server.frpSecret || '').trim());
  }
  return !!String(server.baseUrl || '').trim();
}

function serverProviderSignature(server) {
  return [
    server.connectionMode,
    server.baseUrl,
    server.frpServer,
    server.frpService,
  ].join('|');
}

function remotePublicSource(source) {
  return {
    id: source.id,
    name: source.name || '',
    url: '',
    enabled: source.enabled !== false,
    intervalMinutes: Number(source.intervalMinutes) || 30,
    lastFetchAt: source.lastFetchAt || '',
    lastSnapshotAt: source.lastSnapshotAt || '',
    lastStatus: source.lastStatus || '',
    lastError: source.lastError || '',
    lastCount: Number(source.lastCount) || 0,
    serverStatus: source.serverStatus || '',
    serverLastError: source.serverLastError || '',
    serverLastSnapshotAt: source.serverLastSnapshotAt || '',
    serverType: source.serverType === 'crawler'
      ? 'crawler'
      : (source.serverType === 'origin' ? 'origin' : 'rss'),
    historyGap: !!source.historyGap,
    backfillComplete: source.backfillComplete === true,
  };
}

function normalizeServerInput(payload, previous) {
  const input = payload || {};
  const next = { ...previous };
  if (input.connectionMode !== undefined) {
    next.connectionMode = input.connectionMode === 'frp' ? 'frp' : 'direct';
  }
  if (input.baseUrl !== undefined) {
    next.baseUrl = remoteApi.normalizeBaseUrl(input.baseUrl);
  } else {
    next.baseUrl = remoteApi.normalizeBaseUrl(previous.baseUrl);
  }
  if (input.frpServer !== undefined) {
    next.frpServer = remoteApi.normalizeFrpServer(input.frpServer);
  }
  if (input.frpService !== undefined) {
    next.frpService = String(input.frpService || '').trim().slice(0, 80) || 'netana';
  }
  if (input.frpCaFile !== undefined) {
    next.frpCaFile = String(input.frpCaFile || '').trim();
  }
  if (input.frpPath !== undefined) {
    next.frpPath = String(input.frpPath || '').trim();
  }
  return next;
}

function runtimeServerForTest(payload) {
  const settings = readSettings();
  const previous = settings.server;
  const next = normalizeServerInput(payload, previous);
  const input = payload || {};
  return {
    connectionMode: next.connectionMode,
    baseUrl: next.baseUrl,
    token: input.token !== undefined && String(input.token).trim()
      ? String(input.token).trim()
      : decryptToken(previous),
    frpServer: next.frpServer,
    frpToken: input.frpToken !== undefined && String(input.frpToken).trim()
      ? String(input.frpToken).trim()
      : serverFrpTokenOf(previous),
    frpSecret: input.frpSecret !== undefined && String(input.frpSecret).trim()
      ? String(input.frpSecret).trim()
      : serverFrpSecretOf(previous),
    frpService: next.frpService,
    frpCaFile: next.frpCaFile,
    frpPath: next.frpPath,
  };
}

function mergeRemoteSources(rawSources) {
  const oldSources = readRemoteSources();
  const oldById = new Map(oldSources.map((source) => [source.id, source]));
  const seen = new Set();
  const next = [];
  const dropIds = new Set();
  for (const raw of rawSources) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const historyId = String(raw.history_id || '').trim();
    const oldestSeq = Number(raw.oldest_seq);
    const latestSeq = Number(raw.latest_seq);
    // 统一协议只认带连续历史描述的服务器；旧版仅返回最新快照的接口不兼容。
    if (!historyId
        || !Number.isInteger(oldestSeq) || oldestSeq < 0
        || !Number.isInteger(latestSeq) || latestSeq < 0
        || (oldestSeq > 0 && latestSeq < oldestSeq)) {
      throw new Error('服务器接口不匹配：来源缺少快照历史字段（history_id / oldest_seq / latest_seq），请更新服务端');
    }
    const old = oldById.get(id) || {};
    const name = String(raw.name || id).trim().slice(0, 80) || id;
    const interval = Math.max(
      MIN_INTERVAL,
      Math.min(MAX_INTERVAL, Number(raw.interval_minutes) || 30)
    );
    let reset = true;
    let lastSeq = 0;
    if (old.historyId && old.historyId === historyId) {
      lastSeq = Math.max(0, Number(old.lastSeq) || 0);
      if (lastSeq <= latestSeq) reset = false;
    }
    if (reset) {
      lastSeq = 0;
      dropIds.add(id);
    }
    // origin-v1 的 seq 是毫秒时间戳，不能用 +1 判断连续性；旧版本留下的
    // historyGap 也是误报，这里顺手清掉。整数序号协议仍然保留缺口检测。
    const timestampSeq = /^origin-v1:/.test(historyId) || latestSeq > 1e12;
    let historyGap = !reset && !timestampSeq && !!old.historyGap;
    if (!reset && !timestampSeq && lastSeq > 0 && oldestSeq > 0 && lastSeq + 1 < oldestSeq) {
      historyGap = true;
    }
    let backfillComplete = !reset && old.backfillComplete === true;
    let backfillUntil = reset ? '' : String(old.backfillUntil || '');
    // 服务端把保留窗口调大后，需要重新补一次更早的历史。
    if (backfillComplete && Number(old.oldestSeq) > 0 && oldestSeq < Number(old.oldestSeq)) {
      backfillComplete = false;
      // 保留已经覆盖到的最早位置，只从该位置继续向更早补，不重新下载已有时段。
      if (!backfillUntil) {
        backfillUntil = remoteSourceCoverageStart(id);
      }
    }
    const base = reset ? {} : old;
    next.push({
      ...base,
      id,
      name,
      url: '',
      enabled: raw.enabled !== false,
      intervalMinutes: interval,
      sourceType: 'remote',
      serverType: raw.type === 'crawler'
        ? 'crawler'
        : (raw.type === 'origin' ? 'origin' : 'rss'),
      historyId,
      oldestSeq,
      latestSeq,
      lastSeq,
      historyGap,
      backfillComplete,
      backfillUntil,
      lastFetchAt: reset ? '' : (old.lastFetchAt || ''),
      lastSnapshotAt: reset ? '' : (old.lastSnapshotAt || ''),
      lastStatus: reset ? '' : (old.lastStatus || ''),
      lastError: reset ? '' : (old.lastError || ''),
      lastCount: reset ? 0 : (Number(old.lastCount) || 0),
      serverStatus: String(raw.status || raw.last_status || ''),
      serverLastError: String(raw.last_error || ''),
      serverLastSnapshotAt: String(raw.latest_snapshot_at || ''),
    });
  }
  const removed = oldSources.filter((source) => !seen.has(source.id)).map((source) => source.id);
  writeRemoteSources(next);
  const drop = new Set([...removed, ...dropIds]);
  if (drop.size) {
    writeRemoteItems(readRemoteItems().filter((item) => !drop.has(item.sourceId)));
  }
  return next;
}

function mergeRemoteSnapshots(sourceId, snapshotList) {
  if (!Array.isArray(snapshotList)) throw new Error('服务器快照历史格式不正确');
  const sources = readRemoteSources();
  const source = sources.find((item) => item.id === sourceId);
  if (!source) throw new Error('服务器来源不存在');
  if (!source.historyId) throw new Error('服务器来源缺少快照历史标识');
  const allItems = readRemoteItems();
  const mine = new Map();
  for (const item of allItems) {
    if (item.sourceId === sourceId) mine.set(item.id, item);
  }
  let lastSeq = Math.max(0, Number(source.lastSeq) || 0);
  let changed = false;
  let processed = 0;
  const ordered = snapshotList.slice().sort(
    (a, b) => Number(a && a.seq) - Number(b && b.seq)
  );
  for (const snapshot of ordered) {
    if (!snapshot || typeof snapshot !== 'object') throw new Error('服务器快照格式不正确');
    const seq = Number(snapshot.seq);
    if (!Number.isInteger(seq) || seq <= 0) throw new Error('服务器快照缺少有效的 seq');
    if (seq <= lastSeq) continue;
    if (!Array.isArray(snapshot.items)) throw new Error('服务器快照缺少 items');
    const at = String(snapshot.snapshot_at || '').trim();
    if (!at || !Number.isFinite(Date.parse(at))) {
      throw new Error('服务器快照缺少有效的 snapshot_at');
    }
    snapshot.items.forEach((raw, index) => {
      if (!raw || typeof raw !== 'object') return;
      const title = String(raw.title || '').trim().slice(0, 500);
      if (!title) return;
      const rawId = raw.id !== undefined && raw.id !== null && String(raw.id).trim()
        ? String(raw.id).trim()
        : (raw.url ? String(raw.url) : title);
      const id = crypto.createHash('sha1').update(`${sourceId}|${rawId}`).digest('hex');
      let link = '';
      if (raw.url) {
        try {
          const parsed = new URL(String(raw.url).trim());
          if (parsed.protocol === 'http:' || parsed.protocol === 'https:') link = parsed.toString();
        } catch (_err) { /* invalid url -> no link */ }
      }
      const publishedMs = Date.parse(String(raw.published_at || ''));
      const publishedAt = Number.isFinite(publishedMs) ? new Date(publishedMs).toISOString() : '';
      const rank = Number(raw.rank) > 0 ? Number(raw.rank) : index + 1;
      const heat = raw.heat !== null && raw.heat !== undefined && Number.isFinite(Number(raw.heat))
        ? Number(raw.heat)
        : null;
      const summary = String(raw.summary || '').slice(0, 4000);
      const prev = mine.get(id);
      if (!prev) {
        mine.set(id, {
          id,
          sourceId,
          title,
          link,
          publishedAt: publishedAt || at,
          fetchedAt: at,
          rank,
          heat,
          heatHistory: heat !== null ? [{ at, heat }] : [],
          summary,
          firstSeenAt: at,
          lastSeenAt: at,
          rankHistory: [{ at, rank }],
          titleHistory: [{ at, title }],
        });
        return;
      }
      const next = { ...prev };
      next.title = title;
      if (link) next.link = link;
      if (publishedAt) next.publishedAt = publishedAt;
      else if (!next.publishedAt) next.publishedAt = at;
      next.rank = rank;
      if (heat !== null) next.heat = heat;
      if (heat !== null) {
        next.heatHistory = trimHistory(
          pushHistoryEntry(prev.heatHistory, at, { at, heat }),
          MAX_HISTORY_AGE_MS,
          MAX_HISTORY_ENTRIES
        );
      } else {
        next.heatHistory = Array.isArray(prev.heatHistory) ? prev.heatHistory.slice() : [];
      }
      if (summary) next.summary = summary;
      next.fetchedAt = at;
      next.lastSeenAt = at;
      if (!next.firstSeenAt) next.firstSeenAt = at;
      next.rankHistory = trimHistory(
        pushHistoryEntry(prev.rankHistory, at, { at, rank }),
        MAX_HISTORY_AGE_MS,
        MAX_HISTORY_ENTRIES
      );
      let titleHistory = Array.isArray(prev.titleHistory) ? prev.titleHistory.slice() : [];
      const lastTitle = titleHistory.length ? titleHistory[titleHistory.length - 1].title : null;
      if (!titleHistory.length || lastTitle !== title) {
        titleHistory = pushHistoryEntry(titleHistory, at, { at, title });
      }
      next.titleHistory = trimHistory(titleHistory, MAX_HISTORY_AGE_MS, MAX_HISTORY_ENTRIES);
      mine.set(id, next);
    });
    lastSeq = seq;
    source.lastSnapshotAt = at;
    source.lastCount = snapshot.items.length;
    source.latestSeq = Math.max(Number(source.latestSeq) || 0, seq);
    changed = true;
    processed += 1;
  }
  if (!changed) {
    return {
      changed: false,
      processed: 0,
      lastSeq,
      lastSnapshotAt: source.lastSnapshotAt || '',
      count: Number(source.lastCount) || 0,
    };
  }
  const ageCutoff = Date.now() - REMOTE_ITEM_MAX_AGE_MS;
  const kept = [...mine.values()]
    .filter((item) => {
      const observed = Date.parse(item.lastSeenAt || item.fetchedAt || item.publishedAt || '');
      return !Number.isFinite(observed) || observed >= ageCutoff;
    })
    .sort((a, b) => String(b.lastSeenAt || b.publishedAt || '')
      .localeCompare(String(a.lastSeenAt || a.publishedAt || '')));
  writeRemoteItems([...allItems.filter((item) => item.sourceId !== sourceId), ...kept]);
  source.lastSeq = lastSeq;
  writeRemoteSources(sources);
  return {
    changed: true,
    processed,
    lastSeq,
    lastSnapshotAt: source.lastSnapshotAt,
    count: Number(source.lastCount) || 0,
  };
}

function sourceUsesTimestampSeq(source) {
  if (!source) return false;
  return /^origin-v1:/.test(String(source.historyId || '')) || Number(source.latestSeq) > 1e12;
}

function serverSupportsSnapshotWindow() {
  const caps = serverRuntime.meta && serverRuntime.meta.capabilities;
  return Array.isArray(caps) && caps.includes('snapshot-window');
}

function sourceSupportsProgressiveSync(source) {
  return serverSupportsSnapshotWindow() || sourceUsesTimestampSeq(source);
}

function sourceBackfillInitialized(source) {
  return Number(source && source.lastSeq) > 0
    && Number.isFinite(Date.parse(String((source && source.backfillUntil) || '')));
}

function remoteSourceCoverageStart(sourceId) {
  let earliest = Infinity;
  for (const item of readRemoteItems()) {
    if (item.sourceId !== sourceId) continue;
    for (const list of [item.rankHistory, item.heatHistory]) {
      for (const entry of Array.isArray(list) ? list : []) {
        const at = Date.parse(String((entry && entry.at) || ''));
        if (Number.isFinite(at) && at < earliest) earliest = at;
      }
    }
  }
  return Number.isFinite(earliest) ? new Date(earliest).toISOString() : '';
}

function historyEntryTime(entry) {
  const ms = Date.parse(String((entry && entry.at) || ''));
  return Number.isFinite(ms) ? ms : 0;
}

function mergeHistoryLists(existing, incoming) {
  const byTime = new Map();
  for (const list of [existing, incoming]) {
    for (const entry of Array.isArray(list) ? list : []) {
      const ms = historyEntryTime(entry);
      if (ms) byTime.set(ms, entry);
    }
  }
  return [...byTime.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, entry]) => entry);
}

function mergeTitleHistoryLists(existing, incoming) {
  const byTime = new Map();
  for (const list of [existing, incoming]) {
    for (const entry of Array.isArray(list) ? list : []) {
      const ms = historyEntryTime(entry);
      if (ms) byTime.set(ms, entry);
    }
  }
  const collapsed = [];
  for (const [, entry] of [...byTime.entries()].sort((a, b) => a[0] - b[0])) {
    const title = String((entry && entry.title) || '');
    if (!collapsed.length || String(collapsed[collapsed.length - 1].title || '') !== title) {
      collapsed.push(entry);
    }
  }
  return collapsed;
}

// 背填写入：只补更早的快照，不覆盖本地已经有的“最新”标题、排名和热度。
function mergeRemoteHistoricalSnapshots(sourceId, snapshotList) {
  if (!Array.isArray(snapshotList)) throw new Error('服务器快照历史格式不正确');
  const sources = readRemoteSources();
  const source = sources.find((item) => item.id === sourceId);
  if (!source) throw new Error('服务器来源不存在');
  if (!source.historyId) throw new Error('服务器来源缺少快照历史标识');
  const allItems = readRemoteItems();
  const mine = new Map();
  for (const item of allItems) {
    if (item.sourceId === sourceId) mine.set(item.id, item);
  }
  const pending = new Map();
  let lastSeq = Math.max(0, Number(source.lastSeq) || 0);
  const ordered = snapshotList.slice().sort(
    (a, b) => Number(b && b.seq) - Number(a && a.seq)
  );
  for (const snapshot of ordered) {
    if (!snapshot || typeof snapshot !== 'object') throw new Error('服务器快照格式不正确');
    const seq = Number(snapshot.seq);
    if (!Number.isInteger(seq) || seq <= 0) throw new Error('服务器快照缺少有效的 seq');
    if (!Array.isArray(snapshot.items)) throw new Error('服务器快照缺少 items');
    const at = String(snapshot.snapshot_at || '').trim();
    if (!at || !Number.isFinite(Date.parse(at))) {
      throw new Error('服务器快照缺少有效的 snapshot_at');
    }
    if (lastSeq > 0 && seq >= lastSeq) continue;
    snapshot.items.forEach((raw, index) => {
      if (!raw || typeof raw !== 'object') return;
      const title = String(raw.title || '').trim().slice(0, 500);
      if (!title) return;
      const rawId = raw.id !== undefined && raw.id !== null && String(raw.id).trim()
        ? String(raw.id).trim()
        : (raw.url ? String(raw.url) : title);
      const id = crypto.createHash('sha1').update(`${sourceId}|${rawId}`).digest('hex');
      let link = '';
      if (raw.url) {
        try {
          const parsed = new URL(String(raw.url).trim());
          if (parsed.protocol === 'http:' || parsed.protocol === 'https:') link = parsed.toString();
        } catch (_err) { /* invalid url -> no link */ }
      }
      const publishedMs = Date.parse(String(raw.published_at || ''));
      const publishedAt = Number.isFinite(publishedMs) ? new Date(publishedMs).toISOString() : '';
      const rank = Number(raw.rank) > 0 ? Number(raw.rank) : index + 1;
      const heat = usableHeatValue(raw.heat);
      let item = mine.get(id);
      if (!item) {
        item = {
          id,
          sourceId,
          title,
          link,
          publishedAt: publishedAt || at,
          fetchedAt: at,
          rank,
          heat,
          heatHistory: [],
          summary: String(raw.summary || '').slice(0, 4000),
          firstSeenAt: at,
          lastSeenAt: at,
          rankHistory: [],
          titleHistory: [],
        };
        mine.set(id, item);
      }
      let row = pending.get(id);
      if (!row) {
        row = { item, ranks: [], heats: [], titles: [], oldestMs: 0, oldestAt: at };
        pending.set(id, row);
      }
      row.ranks.push({ at, rank });
      if (heat !== null) row.heats.push({ at, heat });
      row.titles.push({ at, title });
      const atMs = Date.parse(at);
      if (!row.oldestMs || atMs < row.oldestMs) {
        row.oldestMs = atMs;
        row.oldestAt = at;
      }
    });
  }
  if (!pending.size) return { changed: false, processed: 0 };
  for (const row of pending.values()) {
    const item = row.item;
    item.rankHistory = mergeHistoryLists(item.rankHistory, row.ranks);
    item.heatHistory = mergeHistoryLists(item.heatHistory, row.heats);
    item.titleHistory = mergeTitleHistoryLists(item.titleHistory, row.titles);
    const currentFirst = Date.parse(String(item.firstSeenAt || ''));
    if (!Number.isFinite(currentFirst) || row.oldestMs < currentFirst) {
      item.firstSeenAt = row.oldestAt;
    }
    item.rankHistory = trimHistory(item.rankHistory, MAX_HISTORY_AGE_MS, MAX_HISTORY_ENTRIES);
    item.heatHistory = trimHistory(item.heatHistory, MAX_HISTORY_AGE_MS, MAX_HISTORY_ENTRIES);
    item.titleHistory = trimHistory(item.titleHistory, MAX_HISTORY_AGE_MS, MAX_HISTORY_ENTRIES);
  }
  const ageCutoff = Date.now() - REMOTE_ITEM_MAX_AGE_MS;
  const kept = [...mine.values()]
    .filter((item) => {
      const observed = Date.parse(item.lastSeenAt || item.fetchedAt || item.publishedAt || '');
      return !Number.isFinite(observed) || observed >= ageCutoff;
    })
    .sort((a, b) => String(b.lastSeenAt || b.publishedAt || '')
      .localeCompare(String(a.lastSeenAt || a.publishedAt || '')));
  writeRemoteItems([...allItems.filter((item) => item.sourceId !== sourceId), ...kept]);
  return { changed: true, processed: ordered.length };
}

function usableHeatValue(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text || text === '-') return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function remoteWindowPageLimit(source, startMs, endMs) {
  if (serverSupportsSnapshotWindow()) return REMOTE_WINDOW_PAGE_LIMIT;
  const intervalMs = Math.max(1, Number(source.intervalMinutes) || 30) * 60000;
  return Math.min(
    REMOTE_WINDOW_PAGE_LIMIT,
    Math.max(1, Math.ceil((endMs - startMs) / intervalMs) + 2)
  );
}

async function fetchRemoteWindow(source, startMs, endMs) {
  const settings = readSettings();
  if (settings.dataMode !== 'server') return null;
  if (!serverRuntime.base) throw new Error('服务器尚未连接');
  const token = serverTokenOf(settings.server);
  const windowMode = serverSupportsSnapshotWindow();
  const timestampMode = !windowMode && sourceUsesTimestampSeq(source);
  if (!windowMode && !timestampMode) return null;
  const limit = remoteWindowPageLimit(source, startMs, endMs);
  const snapshots = [];
  let afterSeq = windowMode ? 0 : Math.max(0, Math.floor(startMs) - 1);
  for (let page = 0; page < 100; page += 1) {
    const options = {
      afterSeq,
      limit,
      itemLimit: REMOTE_SNAPSHOT_ITEM_LIMIT,
    };
    if (windowMode) {
      options.since = new Date(startMs).toISOString();
      options.until = new Date(endMs).toISOString();
    }
    const body = await remoteApi.fetchSnapshots(
      serverRuntime.base,
      token,
      source.id,
      options
    );
    if (String(body.history_id || '') !== String(source.historyId || '')) {
      throw new Error('服务器快照历史已重置，请点击「重新连接」');
    }
    const list = Array.isArray(body.snapshots) ? body.snapshots : [];
    for (const snapshot of list) {
      const at = Date.parse(String((snapshot && snapshot.snapshot_at) || ''));
      if (!Number.isFinite(at) || at < startMs || at > endMs) continue;
      snapshots.push(snapshot);
    }
    const more = list.length > 0 && body.has_more === true;
    if (!more) break;
    const next = Number(body.next_after_seq);
    if (!Number.isFinite(next) || next <= afterSeq) break;
    if (timestampMode && list.some((snapshot) => {
      const at = Date.parse(String((snapshot && snapshot.snapshot_at) || ''));
      return Number.isFinite(at) && at > endMs;
    })) break;
    afterSeq = next;
  }
  return snapshots.sort((a, b) => Number(a.seq) - Number(b.seq));
}

async function syncLatestRemoteWindow(source) {
  const nowMs = Date.now();
  const startMs = nowMs - REMOTE_BACKFILL_WINDOW_HOURS * HOUR;
  const snapshots = await fetchRemoteWindow(source, startMs, nowMs);
  if (snapshots === null) return { supported: false, changed: false };
  const result = mergeRemoteSnapshots(source.id, snapshots);
  const current = readRemoteSources().find((item) => item.id === source.id);
  if (current && !current.backfillComplete) {
    let until = String(current.backfillUntil || '');
    if (!until || !Number.isFinite(Date.parse(until))) {
      until = new Date(startMs).toISOString();
    }
    updateRemoteSourceStatus(source.id, {
      backfillUntil: until,
      lastFetchAt: new Date(nowMs).toISOString(),
      lastStatus: 'ok',
      lastError: '',
    });
  }
  return { supported: true, changed: !!result.changed };
}

async function backfillRemoteSource(sourceId, control) {
  for (let chunk = 0; chunk < 1000; chunk += 1) {
    if (control && control.canceled) return false;
    if (backgroundSyncShouldYield(control)) return false;
    const source = readRemoteSources().find((item) => item.id === sourceId);
    if (!source) return false;
    if (source.backfillComplete) return true;
    if (!sourceSupportsProgressiveSync(source)) return false;
    let untilMs = Date.parse(String(source.backfillUntil || ''));
    if (!Number.isFinite(untilMs)) {
      untilMs = Date.now() - REMOTE_BACKFILL_WINDOW_HOURS * HOUR;
    }
    const targetMs = syncSourceTargetStartMs(source, Date.now());
    if (untilMs <= targetMs + 1000) {
      updateRemoteSourceStatus(sourceId, {
        backfillComplete: true,
        backfillUntil: new Date(untilMs).toISOString(),
        lastFetchAt: new Date().toISOString(),
        lastStatus: 'ok',
        lastError: '',
      });
      return true;
    }
    const startMs = Math.max(
      untilMs - REMOTE_BACKFILL_WINDOW_HOURS * HOUR,
      targetMs
    );
    let snapshots;
    try {
      snapshots = await fetchRemoteWindow(source, startMs, untilMs);
      if (snapshots === null) return false;
      mergeRemoteHistoricalSnapshots(sourceId, snapshots);
    } catch (err) {
      updateRemoteSourceStatus(sourceId, {
        lastStatus: 'error',
        lastError: String((err && err.message) || err).slice(0, 400),
      });
      return false;
    }
    const oldestSeq = Number(source.oldestSeq) || 0;
    const minSeq = snapshots.reduce((min, snapshot) => Math.min(min, Number(snapshot.seq) || min), Infinity);
    const retentionHours = Number(serverRuntime.meta && serverRuntime.meta.retention_hours) || 24;
    const retentionFloor = Date.now() - Math.min(31 * 24, Math.max(1, retentionHours)) * HOUR;
    const localMonthFloor = Date.now() - 31 * 24 * HOUR;
    let done = false;
    let reachedServerOldest = false;
    if (startMs <= targetMs + 1000) done = true;
    if (sourceUsesTimestampSeq(source)) {
      if (oldestSeq > 0 && (minSeq <= oldestSeq || startMs <= oldestSeq)) {
        done = true;
        reachedServerOldest = true;
      }
      if (startMs <= localMonthFloor) done = true;
    } else {
      if (oldestSeq > 0 && Number.isFinite(minSeq) && minSeq <= oldestSeq) {
        done = true;
        reachedServerOldest = true;
      }
      if (startMs <= retentionFloor) done = true;
    }
    const nextUntil = new Date(startMs).toISOString();
    let coverageBoundary = nextUntil;
    if (done && reachedServerOldest && sourceUsesTimestampSeq(source) && oldestSeq > 0) {
      coverageBoundary = new Date(oldestSeq).toISOString();
    }
    updateRemoteSourceStatus(sourceId, {
      backfillComplete: done,
      // 即使已经完整也保留覆盖边界；将来服务端把保留窗口调大时从这里继续。
      backfillUntil: coverageBoundary,
      lastFetchAt: new Date().toISOString(),
      lastStatus: 'ok',
      lastError: '',
    });
    serverRuntime.lastSyncAt = new Date().toISOString();
    notifyUpdated();
    completeServerSyncUnit(control);
    if (done) return true;
  }
  return false;
}

function updateRemoteSourceStatus(sourceId, patch) {
  const sources = readRemoteSources();
  const source = sources.find((item) => item.id === sourceId);
  if (!source) return;
  Object.assign(source, patch);
  writeRemoteSources(sources);
}

function remoteSourceDue(source, force) {
  if (!force) {
    const interval = (Number(source.intervalMinutes) || 30) * 60000;
    const last = Date.parse(source.lastFetchAt || '') || 0;
    if (last && Date.now() - last < interval) return false;
  }
  return true;
}

function snapshotPageHasGap(body, cursor) {
  const snapshots = Array.isArray(body && body.snapshots) ? body.snapshots : [];
  if (!snapshots.length) return false;
  const seqs = [...new Set(snapshots
    .map((snapshot) => Number(snapshot && snapshot.seq))
    .filter((seq) => Number.isInteger(seq) && seq > 0))]
    .sort((a, b) => a - b);
  if (!seqs.length) return false;
  // origin-v1 的 seq 是毫秒时间戳，批次之间本来就不是 +1；
  // 只有整数序号协议的服务器才能用相邻 seq 判断缺批。
  const timestampSeq = seqs[0] > 1e12 || Number(body.oldest_seq) > 1e12;
  if (timestampSeq) return false;
  const oldestSeq = Number(body.oldest_seq) || 0;
  const expectedFirst = cursor > 0 ? cursor + 1 : Math.max(1, oldestSeq);
  if (seqs[0] > expectedFirst) return true;
  for (let i = 1; i < seqs.length; i += 1) {
    if (seqs[i] !== seqs[i - 1] + 1) return true;
  }
  return false;
}

async function fetchOneRemoteSource(server, base, source) {
  const attemptedAt = new Date().toISOString();
  let cursor = Math.max(0, Number(source.lastSeq) || 0);
  let latestSeq = Number(source.latestSeq) || 0;
  let oldestSeq = Number(source.oldestSeq) || 0;
  let gap = !!source.historyGap;
  let changed = false;
  let lastCount = Number(source.lastCount) || 0;
  try {
    let guard = 0;
    for (;;) {
      guard += 1;
      if (guard > 1000) throw new Error('服务器快照历史分页过多');
      const pageStart = cursor;
      const body = await remoteApi.fetchSnapshots(
        base,
        serverTokenOf(server),
        source.id,
        {
          afterSeq: cursor,
          limit: REMOTE_HISTORY_PAGE_SIZE,
          itemLimit: REMOTE_SNAPSHOT_ITEM_LIMIT,
        }
      );
      if (String(body.history_id || '') !== String(source.historyId || '')) {
        throw new Error('服务器快照历史已重置，请点击「重新连接」');
      }
      if (!Array.isArray(body.snapshots)) throw new Error('服务器返回的快照历史格式不正确');
      if (!Number.isFinite(Number(body.oldest_seq)) || !Number.isFinite(Number(body.latest_seq))) {
        throw new Error('服务器快照历史缺少 seq 范围');
      }
      if (Number(body.latest_seq) < cursor) {
        throw new Error('服务器快照序列倒退，请点击「重新连接」');
      }
      if (readSettings().dataMode !== 'server') {
        return { ok: true, changed, count: lastCount };
      }
      if (body.snapshots.length) {
        const result = mergeRemoteSnapshots(source.id, body.snapshots);
        if (result.changed) {
          changed = true;
          lastCount = result.count;
        }
        if (Number(result.lastSeq) > cursor) cursor = Number(result.lastSeq);
      }
      latestSeq = Math.max(latestSeq, Number(body.latest_seq));
      oldestSeq = Number(body.oldest_seq);
      if (snapshotPageHasGap(body, pageStart)) gap = true;
      if (body.gap === true) gap = true;
      const next = Number(body.next_after_seq);
      if (Number.isFinite(next) && next > cursor) cursor = next;
      if (!body.has_more) break;
      if (!body.snapshots.length || cursor <= pageStart) {
        throw new Error('服务器快照历史分页游标没有前进');
      }
    }
    if (latestSeq > 0 && cursor < latestSeq) gap = true;
    updateRemoteSourceStatus(source.id, {
      lastFetchAt: attemptedAt,
      lastStatus: 'ok',
      lastError: '',
      historyGap: gap,
      oldestSeq,
      latestSeq,
    });
    return { ok: true, changed, count: lastCount };
  } catch (err) {
    updateRemoteSourceStatus(source.id, {
      lastFetchAt: attemptedAt,
      lastStatus: 'error',
      lastError: String((err && err.message) || err).slice(0, 400),
      historyGap: gap,
    });
    return { ok: false, error: String((err && err.message) || err) };
  }
}

async function refreshRemoteSourceList(force) {
  if (serverRuntime.phase !== 'ready' || !serverRuntime.base) return false;
  if (!force && serverRuntime.sourcesRefreshedAt
      && Date.now() - serverRuntime.sourcesRefreshedAt < REMOTE_SOURCES_REFRESH_MS) {
    return false;
  }
  const settings = readSettings();
  if (settings.dataMode !== 'server') return false;
  const sources = await remoteApi.fetchSources(serverRuntime.base, serverTokenOf(settings.server));
  mergeRemoteSources(sources);
  serverRuntime.sourcesRefreshedAt = Date.now();
  notifyUpdated();
  return true;
}

function syncSourceTargetStartMs(source, nowMs) {
  const days = normalizeSyncDays(readSettings().server.syncDays);
  const selectedFloor = nowMs - days * 24 * HOUR;
  if (sourceUsesTimestampSeq(source) && Number(source.oldestSeq) > 1e12) {
    return Math.max(selectedFloor, Math.min(nowMs, Number(source.oldestSeq)));
  }
  const retentionHours = Number(serverRuntime.meta && serverRuntime.meta.retention_hours) || 24;
  const retentionFloor = nowMs - Math.min(31 * 24, Math.max(24, retentionHours)) * HOUR;
  return Math.max(selectedFloor, retentionFloor);
}

function readServerSyncProgress(sources) {
  const nowMs = Date.now();
  const windowMs = REMOTE_BACKFILL_WINDOW_HOURS * HOUR;
  let totalMs = 0;
  let coveredMs = 0;
  let totalChunks = 0;
  let coveredChunks = 0;
  let sourceCount = 0;
  let allComplete = true;
  for (const source of sources || []) {
    if (source.enabled === false) continue;
    sourceCount += 1;
    const targetStart = syncSourceTargetStartMs(source, nowMs);
    const total = Math.max(0, nowMs - targetStart);
    let coveredStart = nowMs;
    if (source.backfillComplete) {
      coveredStart = targetStart;
    } else {
      const untilMs = Date.parse(String(source.backfillUntil || ''));
      if (Number.isFinite(untilMs)) coveredStart = Math.max(targetStart, Math.min(nowMs, untilMs));
    }
    const covered = Math.max(0, nowMs - coveredStart);
    const chunks = total > 0 ? Math.max(1, Math.ceil(total / windowMs)) : 0;
    const doneChunks = source.backfillComplete
      ? chunks
      : Math.min(chunks, Math.max(0, Math.floor(covered / windowMs)));
    totalMs += total;
    coveredMs += Math.min(total, covered);
    totalChunks += chunks;
    coveredChunks += doneChunks;
    if (!source.backfillComplete) allComplete = false;
  }
  const percent = totalMs > 0
    ? Math.max(0, Math.min(100, Math.round((coveredMs / totalMs) * 100)))
    : 100;
  const days = normalizeSyncDays(readSettings().server.syncDays);
  let label;
  if (!sourceCount) label = '没有启用的数据源';
  else if (allComplete) label = `历史已完整 · ${sourceCount} 个来源 · 区间 ${days} 天，正在检查最新快照`;
  else label = `正在拉取缺失历史 · ${sourceCount} 个来源 · 区间 ${days} 天`;
  return { percent, label, coveredChunks, totalChunks, allComplete };
}

function reconcileRemoteSyncWindow() {
  const nowMs = Date.now();
  const sources = readRemoteSources();
  let changed = false;
  for (const source of sources) {
    if (source.enabled === false) continue;
    const targetStart = syncSourceTargetStartMs(source, nowMs);
    let boundaryMs = Date.parse(String(source.backfillUntil || ''));
    if (!Number.isFinite(boundaryMs)) {
      boundaryMs = Date.parse(remoteSourceCoverageStart(source.id));
    }
    if (!Number.isFinite(boundaryMs)) continue;
    const boundaryIso = new Date(boundaryMs).toISOString();
    if (source.backfillComplete) {
      if (boundaryMs > targetStart + 1000) {
        // 目标区间变大了，只从原覆盖边界继续向更早补。
        source.backfillComplete = false;
        source.backfillUntil = boundaryIso;
        changed = true;
      } else if (String(source.backfillUntil || '') !== boundaryIso) {
        source.backfillUntil = boundaryIso;
        changed = true;
      }
    } else if (boundaryMs <= targetStart + 1000) {
      // 目标区间缩小，或服务端保留窗口缩短；已有数据已经覆盖目标。
      source.backfillComplete = true;
      source.backfillUntil = boundaryIso;
      changed = true;
    }
  }
  if (changed) writeRemoteSources(sources);
  return changed;
}

function buildServerSyncPlan(sources) {
  const nowMs = Date.now();
  const windowMs = REMOTE_BACKFILL_WINDOW_HOURS * HOUR;
  let totalUnits = 0;
  let enabledCount = 0;
  let allComplete = true;
  for (const source of sources || []) {
    if (source.enabled === false) continue;
    enabledCount += 1;
    if (!source.backfillComplete) allComplete = false;
    if (source.backfillComplete) {
      totalUnits += 1;
      continue;
    }
    if (!sourceSupportsProgressiveSync(source)) {
      totalUnits += 1;
      continue;
    }
    const targetStart = syncSourceTargetStartMs(source, nowMs);
    let untilMs = Date.parse(String(source.backfillUntil || ''));
    if (!Number.isFinite(untilMs)) untilMs = nowMs - windowMs;
    untilMs = Math.max(targetStart, Math.min(nowMs, untilMs));
    const olderChunks = Math.ceil(Math.max(0, untilMs - targetStart) / windowMs);
    totalUnits += 1 + olderChunks;
  }
  return {
    totalUnits,
    enabledCount,
    allComplete,
    days: normalizeSyncDays(readSettings().server.syncDays),
  };
}

function reportServerSyncWork(control) {
  if (!control || !control.plan || typeof control.onProgress !== 'function') return;
  const plan = control.plan;
  const total = Math.max(0, plan.totalUnits);
  const done = Math.max(0, Math.min(total, control.completedUnits || 0));
  const percent = total > 0 ? Math.round((done / total) * 100) : 100;
  let label;
  if (!plan.enabledCount) label = '没有启用的数据源';
  else if (plan.allComplete) {
    label = `正在检查最新快照 · ${plan.enabledCount} 个来源 · 区间 ${plan.days} 天`;
  } else {
    label = `正在拉取缺失历史 · ${plan.enabledCount} 个来源 · 区间 ${plan.days} 天`;
  }
  control.lastPercent = percent;
  control.onProgress({
    percent,
    label,
    coveredChunks: done,
    totalChunks: total,
    canceled: !!control.canceled,
  });
}

function completeServerSyncUnit(control) {
  if (!control) return;
  control.completedUnits = (control.completedUnits || 0) + 1;
  reportServerSyncWork(control);
}

async function refreshRemoteSnapshots(force, control) {
  if (serverRuntime.phase !== 'ready' || !serverRuntime.base) return false;
  const settings = readSettings();
  if (settings.dataMode !== 'server') return false;
  if (control && control.canceled) return false;
  if (backgroundSyncShouldYield(control)) return false;
  reconcileRemoteSyncWindow();
  const sources = readRemoteSources();
  if (control) {
    control.plan = buildServerSyncPlan(sources);
    control.completedUnits = 0;
    reportServerSyncWork(control);
  }
  let changed = false;
  const backfillIds = [];
  for (const source of sources) {
    if (source.enabled === false) continue;
    if (control && control.canceled) break;
    if (backgroundSyncShouldYield(control)) break;
    const progressive = !source.backfillComplete && sourceSupportsProgressiveSync(source);
    if (control && source.backfillComplete) {
      // 已完整时只拉 afterSeq 之后的新数据，不重复下载最近 12 小时。
      const result = await fetchOneRemoteSource(settings.server, serverRuntime.base, source);
      if (result.ok) changed = true;
      if (readSettings().dataMode !== 'server') return changed;
      completeServerSyncUnit(control);
      continue;
    }
    if (progressive) {
      try {
        if (sourceBackfillInitialized(source)) {
          // 已有本地游标：只补新快照，再继续从 backfillUntil 向更早补，
          // 已经拉取过的 12 小时区间不会重新下载。
          const incremental = await fetchOneRemoteSource(settings.server, serverRuntime.base, source);
          if (incremental.ok && incremental.changed) changed = true;
          backfillIds.push(source.id);
        } else {
          // 首次或历史已重置：只拉最新 12 小时，写入后立刻通知界面显示。
          const result = await syncLatestRemoteWindow(source);
          if (result.supported === false) {
            // 该服务器不支持时间窗口；退回旧的完整拉取。
            const full = await fetchOneRemoteSource(settings.server, serverRuntime.base, source);
            if (full.ok) {
              changed = true;
              updateRemoteSourceStatus(source.id, { backfillComplete: true, backfillUntil: '' });
            }
          } else {
            if (result.changed) changed = true;
            backfillIds.push(source.id);
          }
        }
      } catch (err) {
        updateRemoteSourceStatus(source.id, {
          lastFetchAt: new Date().toISOString(),
          lastStatus: 'error',
          lastError: String((err && err.message) || err).slice(0, 400),
        });
      }
      if (readSettings().dataMode !== 'server') return changed;
      completeServerSyncUnit(control);
      continue;
    }
    if (!force && !remoteSourceDue(source, force)) continue;
    const result = await fetchOneRemoteSource(settings.server, serverRuntime.base, source);
    if (result.ok) {
      changed = true;
      if (!source.backfillComplete) {
        updateRemoteSourceStatus(source.id, { backfillComplete: true, backfillUntil: '' });
      }
    }
    if (readSettings().dataMode !== 'server') return changed;
    completeServerSyncUnit(control);
  }

  if (changed) {
    serverRuntime.lastSyncAt = new Date().toISOString();
    notifyUpdated();
  }

  // 每拉完一段 12 小时就写入并刷新界面；能拉多少就显示多少。
  let backfillCompleted = false;
  for (const sourceId of backfillIds) {
    if (readSettings().dataMode !== 'server') return changed || backfillCompleted;
    if (control && control.canceled) break;
    if (backgroundSyncShouldYield(control)) break;
    const ok = await backfillRemoteSource(sourceId, control);
    if (ok) backfillCompleted = true;
  }
  if (backfillCompleted) {
    serverRuntime.lastSyncAt = new Date().toISOString();
    notifyUpdated();
  }
  if (control) reportServerSyncWork(control);
  return changed || backfillCompleted;
}

function resolveFrpCaFile(server) {
  const raw = String((server && server.frpCaFile) || '').trim();
  if (!raw) return '';
  if (path.isAbsolute(raw)) {
    if (fs.existsSync(raw)) return raw;
    throw new Error('frp 证书文件不存在');
  }
  const candidates = [
    path.join(path.dirname(app.getPath('exe')), raw),
    path.join(process.resourcesPath || '', raw),
    path.join(app.getAppPath(), raw),
    path.join(app.getAppPath(), 'vendor', raw),
    path.resolve(raw),
  ];
  const found = candidates.find((candidate) => candidate && fs.existsSync(candidate));
  if (!found) throw new Error('frp 证书文件不存在');
  return found;
}

function findFrpProcessBinary(server) {
  const custom = server && server.frpPath ? String(server.frpPath).trim() : '';
  const envPath = process.env.NETANA_FRPC ? String(process.env.NETANA_FRPC).trim() : '';
  const candidates = [];
  if (envPath) candidates.push(envPath);
  if (custom) {
    const customCandidates = [
      path.isAbsolute(custom) ? custom : path.resolve(custom),
      path.join(app.getAppPath(), custom),
      path.join(path.dirname(app.getPath('exe')), custom),
    ];
    const foundCustom = customCandidates.find((candidate) => candidate && fs.existsSync(candidate));
    if (foundCustom) return foundCustom;
    if (!envPath) {
      throw new Error('找不到指定的 frpc 程序，请检查设置里的 frpc 路径（应用不内置 frpc）');
    }
  }
  const pathDirs = String(process.env.PATH || '').split(path.delimiter);
  for (const dir of pathDirs) {
    if (!dir) continue;
    for (const name of ['frpc.exe', 'frpc']) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  if (envPath && fs.existsSync(envPath)) return envPath;
  throw new Error('未找到 frpc。应用不内置 frpc，请在设置里指定 frpc 程序路径，或把 frpc 加入系统 PATH');
}

function frpcConfigText(server, port) {
  return remoteApi.buildFrpcConfig({
    frpServer: server.frpServer,
    frpToken: serverFrpTokenOf(server),
    frpSecret: serverFrpSecretOf(server),
    frpService: server.frpService || 'netana',
    frpCaPath: resolveFrpCaFile(server),
  }, port);
}

function removeFileQuietly(filePath) {
  if (!filePath) return;
  try { fs.unlinkSync(filePath); } catch (_err) { /* ignore */ }
}

function stopActiveFrpc() {
  const proc = serverRuntime.frpcProc;
  const configPath = serverRuntime.frpcConfigPath;
  serverRuntime.frpcProc = null;
  serverRuntime.frpcConfigPath = '';
  serverRuntime.tunnelPort = 0;
  if (proc) {
    try { proc.kill('SIGTERM'); } catch (_err) { /* ignore */ }
  }
  removeFileQuietly(configPath);
}

async function startTemporaryFrpc(server) {
  const port = await remoteApi.findFreeLocalPort();
  const configPath = path.join(
    app.getPath('userData'),
    `frpc-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.toml`
  );
  fs.writeFileSync(configPath, frpcConfigText(server, port), { encoding: 'utf8', mode: 0o600 });
  const binary = findFrpProcessBinary(server);
  const handle = remoteApi.spawnFrpcProcess(binary, configPath);
  try {
    if (!handle.proc) throw new Error(handle.getError() || 'frpc 启动失败');
    temporaryFrpcProcs.add(handle.proc);
    const ready = await remoteApi.waitForLocalPort(port, FRP_START_TIMEOUT_MS, handle);
    if (!ready) {
      const detail = handle.getError() || handle.getStderr() || '';
      throw new Error(`frp 隧道启动失败${detail ? `：${detail}` : ''}`);
    }
    return { handle, port, configPath, base: `http://127.0.0.1:${port}` };
  } catch (err) {
    if (handle.proc) {
      temporaryFrpcProcs.delete(handle.proc);
      try { handle.proc.kill('SIGTERM'); } catch (_err) { /* ignore */ }
    }
    removeFileQuietly(configPath);
    throw err;
  }
}

function stopTemporaryFrpc(temp) {
  if (!temp) return;
  if (temp.handle && temp.handle.proc) {
    temporaryFrpcProcs.delete(temp.handle.proc);
    try { temp.handle.proc.kill('SIGTERM'); } catch (_err) { /* ignore */ }
  }
  removeFileQuietly(temp.configPath);
}

async function probeRemoteServer(server) {
  let temp = null;
  try {
    let base;
    if (server.connectionMode === 'frp') {
      if (!server.frpServer || !serverFrpSecretOf(server)) {
        throw new Error('请填写 frp 服务器和 STCP secret');
      }
      temp = await startTemporaryFrpc(server);
      base = temp.base;
    } else {
      base = remoteApi.normalizeBaseUrl(server.baseUrl);
      if (!base) throw new Error('请填写服务器地址');
    }
    const meta = await remoteApi.fetchMeta(base, serverTokenOf(server));
    const sources = await remoteApi.fetchSources(base, serverTokenOf(server));
    return {
      ok: true,
      protocol: Number(meta.protocol) || 1,
      serverName: (meta.server && meta.server.name) || '',
      sourceCount: sources.length,
      capabilities: Array.isArray(meta.capabilities) ? meta.capabilities : [],
    };
  } finally {
    stopTemporaryFrpc(temp);
  }
}

async function startServerSession() {
  const settings = readSettings();
  if (settings.dataMode !== 'server') return;
  const server = settings.server;
  if (!serverConfigComplete(server)) {
    serverRuntime.phase = 'error';
    serverRuntime.error = '请先填写自建服务器连接配置';
    notifyUpdated();
    return;
  }
  const generation = ++serverRuntime.generation;
  clearServerReconnectTimer();
  stopActiveFrpc();
  serverRuntime.phase = 'connecting';
  serverRuntime.error = '';
  serverRuntime.meta = null;
  serverRuntime.base = '';
  serverRuntime.tunnelPort = 0;
  serverRuntime.frpcProc = null;
  serverRuntime.frpcConfigPath = '';
  serverRuntime.sourcesRefreshedAt = 0;
  notifyUpdated();

  try {
    let base;
    if (server.connectionMode === 'frp') {
      if (!serverFrpSecretOf(server)) throw new Error('frp STCP secret 不能为空');
      const port = await remoteApi.findFreeLocalPort();
      const configPath = path.join(app.getPath('userData'), 'frpc-visitor.toml');
      fs.writeFileSync(configPath, frpcConfigText(server, port), { encoding: 'utf8', mode: 0o600 });
      const binary = findFrpProcessBinary(server);
      const handle = remoteApi.spawnFrpcProcess(binary, configPath);
      if (!handle.proc) throw new Error(handle.getError() || 'frpc 启动失败');
      const proc = handle.proc;
      proc.once('error', (err) => {
        if (serverRuntime.frpcProc !== proc) return;
        serverRuntime.phase = 'error';
        serverRuntime.error = `frpc 启动失败：${String((err && err.message) || err)}`;
        scheduleServerReconnect();
        notifyUpdated();
      });
      proc.once('exit', (code, signal) => {
        if (serverRuntime.frpcProc !== proc) return;
        serverRuntime.frpcProc = null;
        serverRuntime.tunnelPort = 0;
        serverRuntime.base = '';
        serverRuntime.phase = 'error';
        const detail = handle.getStderr();
        serverRuntime.error = `frpc 已退出（code=${code}${signal ? `, signal=${signal}` : ''}）${detail ? `：${detail.slice(0, 300)}` : ''}`;
        removeFileQuietly(serverRuntime.frpcConfigPath);
        serverRuntime.frpcConfigPath = '';
        scheduleServerReconnect();
        notifyUpdated();
      });
      serverRuntime.frpcProc = proc;
      serverRuntime.tunnelPort = port;
      serverRuntime.frpcConfigPath = configPath;
      const ready = await remoteApi.waitForLocalPort(port, FRP_START_TIMEOUT_MS, handle);
      if (generation !== serverRuntime.generation) return;
      if (!ready) {
        const detail = handle.getError() || handle.getStderr();
        throw new Error(`frp 隧道启动失败${detail ? `：${detail}` : ''}`);
      }
      base = `http://127.0.0.1:${port}`;
    } else {
      base = remoteApi.normalizeBaseUrl(server.baseUrl);
      if (!base) throw new Error('请填写服务器地址');
    }
    if (generation !== serverRuntime.generation) return;
    const meta = await remoteApi.fetchMeta(base, serverTokenOf(server));
    if (generation !== serverRuntime.generation) return;
    const sources = await remoteApi.fetchSources(base, serverTokenOf(server));
    if (generation !== serverRuntime.generation) return;
    mergeRemoteSources(sources);
    serverRuntime.meta = meta;
    serverRuntime.base = base;
    serverRuntime.signature = serverProviderSignature(server);
    serverRuntime.sourcesRefreshedAt = Date.now();
    serverRuntime.lastSyncAt = new Date().toISOString();
    serverRuntime.phase = 'ready';
    serverRuntime.error = '';
    resetServerReconnect();
    notifyUpdated();
  } catch (err) {
    if (generation !== serverRuntime.generation) return;
    stopActiveFrpc();
    serverRuntime.phase = 'error';
    serverRuntime.error = String((err && err.message) || err);
    serverRuntime.meta = null;
    serverRuntime.base = '';
    scheduleServerReconnect();
    notifyUpdated();
  }
}

function stopServerSession() {
  resetServerReconnect();
  serverRuntime.generation += 1;
  stopActiveFrpc();
  serverRuntime.phase = 'idle';
  serverRuntime.error = '';
  serverRuntime.meta = null;
  serverRuntime.base = '';
  serverRuntime.signature = '';
  serverRuntime.sourcesRefreshedAt = 0;
  serverRuntime.lastSyncAt = '';
  notifyUpdated();
}

async function runServerMode(force, control) {
  if (control && control.canceled) return;
  const settings = readSettings();
  if (settings.dataMode !== 'server') return;
  const server = settings.server;
  if (!serverConfigComplete(server)) {
    serverRuntime.phase = 'error';
    serverRuntime.error = '请先填写自建服务器连接配置';
    notifyUpdated();
    return;
  }
  if (serverRuntime.phase !== 'ready') {
    await startServerSession();
    if (serverRuntime.phase !== 'ready') return;
    // 每次新会话先强制补齐一次历史：应用关闭期间或本地模式期间的服务器快照
    // 不能在启动/切回服务器模式后等一个 interval 才开始同步。
    await refreshRemoteSnapshots(true, control);
    return;
  }
  await refreshRemoteSourceList(!!force || Date.now() - serverRuntime.sourcesRefreshedAt >= REMOTE_SOURCES_REFRESH_MS);
  await refreshRemoteSnapshots(!!force, control);
}

function queueRemoteOperation(run) {
  const next = remoteOperationPromise.then(run, run);
  remoteOperationPromise = next.catch(() => {});
  return next;
}

async function ensureServerMode(force) {
  return queueRemoteOperation(() => runServerMode(force, null)).catch((err) => {
    if (currentDataMode() === 'server') {
      serverRuntime.phase = 'error';
      serverRuntime.error = String((err && err.message) || err);
      scheduleServerReconnect();
      notifyUpdated();
    }
  });
}

async function manualServerSync(control) {
  return queueRemoteOperation(async () => {
    if (queuedManualSyncControl === control) queuedManualSyncControl = null;
    return runServerMode(true, control);
  }).catch((err) => {
    if (currentDataMode() === 'server') {
      serverRuntime.phase = 'error';
      serverRuntime.error = String((err && err.message) || err);
      scheduleServerReconnect();
      notifyUpdated();
    }
    throw err;
  });
}

function backgroundSyncShouldYield(control) {
  // 手动同步不打断；自动补历史在用户滚动时先让出主线程/磁盘，停下后再继续，
  // 避免启动后一边补 30 天历史一边滚看板时卡在整份 remote-items 的读写上。
  if (control) return false;
  if (queuedManualSyncControl) return true;
  if (rendererScrolling) {
    backgroundSyncPausedForScroll = true;
    return true;
  }
  if (Date.now() < backgroundSyncGraceUntil) return true;
  return false;
}

function cleanupStaleFrpConfig() {
  const userData = app.getPath('userData');
  removeFileQuietly(path.join(userData, 'frpc-visitor.toml'));
  try {
    for (const name of fs.readdirSync(userData)) {
      if (/^frpc-test-.*\.toml$/.test(name)) {
        removeFileQuietly(path.join(userData, name));
      }
    }
  } catch (_err) { /* ignore */ }
}

function serverStatusSnapshot() {
  return {
    phase: serverRuntime.phase,
    error: serverRuntime.error || '',
    serverName: (serverRuntime.meta && serverRuntime.meta.server && serverRuntime.meta.server.name) || '',
    serverVersion: (serverRuntime.meta && serverRuntime.meta.server && serverRuntime.meta.server.version) || '',
    protocol: Number((serverRuntime.meta && serverRuntime.meta.protocol) || 0),
    retentionHours: Number((serverRuntime.meta && serverRuntime.meta.retention_hours) || 0),
    lastSyncAt: serverRuntime.lastSyncAt || '',
    tunnelPort: Number(serverRuntime.tunnelPort) || 0,
    frpRunning: !!serverRuntime.frpcProc,
  };
}

function serverPayload() {
  const settings = readSettings();
  const server = settings.server;
  return {
    mode: settings.dataMode,
    connectionMode: server.connectionMode,
    baseUrl: server.baseUrl,
    tokenSet: !!(server.tokenEnc || server.token),
    frpServer: server.frpServer,
    frpTokenSet: !!(server.frpTokenEnc || server.frpToken),
    frpSecretSet: !!(server.frpSecretEnc || server.frpSecret),
    frpService: server.frpService,
    frpCaFile: server.frpCaFile,
    frpPath: server.frpPath,
    syncDays: normalizeSyncDays(server.syncDays),
    configReady: serverConfigComplete(server),
    status: serverStatusSnapshot(),
    sources: readRemoteSources().map(remotePublicSource),
  };
}

// ---------------------------------------------------------------------------
// 数据源与拉取
// ---------------------------------------------------------------------------
function normalizeSource(input, existing = {}) {
  const name = String(
    input.name !== undefined ? input.name : existing.name || ''
  ).trim().slice(0, 60);
  if (!name) throw new Error('请填写数据源名称');
  const rawUrl = String(input.url !== undefined ? input.url : existing.url || '').trim();
  let url;
  try {
    url = validateUrl(rawUrl);
  } catch (err) {
    throw new Error((err && err.message) || 'RSS 地址格式不正确');
  }
  let interval = input.intervalMinutes !== undefined
    ? Number(input.intervalMinutes)
    : Number(existing.intervalMinutes);
  if (!Number.isFinite(interval)) interval = 30;
  interval = Math.max(MIN_INTERVAL, Math.min(MAX_INTERVAL, Math.round(interval)));
  const enabled = input.enabled !== undefined ? !!input.enabled : existing.enabled !== false;
  return { name, url, intervalMinutes: interval, enabled };
}

function publicSource(source) {
  return {
    id: source.id,
    name: source.name || '',
    url: source.url || '',
    enabled: source.enabled !== false,
    intervalMinutes: Number(source.intervalMinutes) || 30,
    lastFetchAt: source.lastFetchAt || '',
    lastStatus: source.lastStatus || '',
    lastError: source.lastError || '',
    lastCount: Number(source.lastCount) || 0,
  };
}

let notifyTimerPending = false;
let rendererScrolling = false;
let notifyPendingWhileScrolling = false;
let backgroundSyncPausedForScroll = false;
let scrollResumeTimer = null;
let backgroundSyncGraceUntil = 0;
let backgroundSyncGraceTimer = null;

// 加载页刚结束给界面一个短暂的自动同步缓冲期：用户如果马上开始滚动，
// 自动同步会继续让出；没有滚动时 1.8 秒后再恢复后台同步。
function startPostSplashSyncGrace() {
  backgroundSyncGraceUntil = Date.now() + 1800;
  if (backgroundSyncGraceTimer) clearTimeout(backgroundSyncGraceTimer);
  backgroundSyncGraceTimer = setTimeout(() => {
    backgroundSyncGraceTimer = null;
    backgroundSyncGraceUntil = 0;
    if (!isQuitting && currentDataMode() === 'server' && serverRuntime.phase === 'ready') {
      ensureServerMode(false).catch(() => {});
    }
  }, 1800);
}

function scheduleScrollSyncResume() {
  if (scrollResumeTimer) clearTimeout(scrollResumeTimer);
  scrollResumeTimer = setTimeout(() => {
    scrollResumeTimer = null;
    if (rendererScrolling) {
      scheduleScrollSyncResume();
      return;
    }
    if (currentDataMode() === 'server' && serverRuntime.phase === 'ready') {
      ensureServerMode(false).catch(() => {});
    }
  }, 700);
}
function notifyUpdated() {
  if (rendererScrolling) {
    notifyPendingWhileScrolling = true;
    return;
  }
  if (notifyTimerPending) return;
  notifyTimerPending = true;
  notifyTimer = setTimeout(() => {
    notifyTimerPending = false;
    notifyTimer = null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('data:updated');
      if (rendererReady) pushDashboard();
    }
  }, 350);
}

// ---------------------------------------------------------------------------
// 原版界面数据推送 & 设置
// ---------------------------------------------------------------------------
let engineContextCache = { mode: '', revision: '', sources: null, items: null };

function engineContextRevision(mode) {
  const names = mode === 'server'
    ? ['remote-sources.json', 'remote-items.json']
    : ['sources.json', 'items.json'];
  return names.map((name) => {
    try {
      const stat = fs.statSync(filePath(name));
      return `${stat.mtimeMs}:${stat.size}`;
    } catch (_err) {
      return '-';
    }
  }).join('|');
}

function currentEngineContext() {
  const mode = currentDataMode();
  const revision = engineContextRevision(mode);
  if (engineContextCache.mode === mode && engineContextCache.revision === revision) {
    return {
      sources: engineContextCache.sources,
      items: engineContextCache.items,
      now: new Date(),
      dataMode: mode,
      revision,
    };
  }
  const sources = mode === 'server' ? readRemoteSources() : readSources();
  const items = mode === 'server' ? readRemoteItems() : readItems();
  engineContextCache = { mode, revision, sources, items };
  return { sources, items, now: new Date(), dataMode: mode, revision };
}

async function pushDashboard() {
  if (!mainWindow || mainWindow.isDestroyed() || !rendererReady) return;
  try {
    const pathname = '/api/dashboard?top=50&scope=' + encodeURIComponent('最近 24 小时');
    const dashboard = compat.handleGet(pathname, currentEngineContext());
    if (!mainWindow || mainWindow.isDestroyed() || !rendererReady) return;
    mainWindow.webContents.send('dashboard:data', {
      dashboard,
      origin: 'live',
      final: true,
    });
    mainWindow.webContents.send('dashboard:status', { level: 'live', detail: '' });
  } catch (err) {
    console.error('[dashboard] 推送失败:', err && err.message);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('dashboard:status', { level: 'error', detail: '' });
    }
  }
}

function showMainWindow(force = false) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!force && windowShown) return;
  // 自动化联调时用 NETANA_TEST_HIDDEN=1 不弹窗，只通过 DevTools 协议检查页面
  if (process.env.NETANA_TEST_HIDDEN === '1') return;
  windowShown = true;
  if (mainWindow.isMinimized()) mainWindow.restore();
  try { mainWindow.setSkipTaskbar(false); } catch (_err) { /* ignore */ }
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  if (tray) return tray;
  try {
    const iconPath = path.join(__dirname, 'icon.png');
    let icon = nativeImage.createFromPath(iconPath);
    if (!icon.isEmpty()) icon = icon.resize({ width: 20, height: 20 });
    tray = new Tray(icon.isEmpty() ? iconPath : icon);
    tray.setToolTip('网络看板');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开 网络看板', click: () => showMainWindow(true) },
      { type: 'separator' },
      { label: '退出 网络看板', click: () => { isQuitting = true; app.quit(); } },
    ]));
    tray.on('click', () => showMainWindow(true));
    tray.on('double-click', () => showMainWindow(true));
    return tray;
  } catch (err) {
    console.error('[tray] 创建系统托盘失败:', err && err.message);
    tray = null;
    return null;
  }
}

function settingsPayload() {
  return {
    version: app.getVersion(),
    apiKey: '',
    connectionMode: 'tunnel',
    sshHost: '',
    tunnelAddress: '',
    deviceCode: 'local',
    watermark: 'off',
  };
}

function llmPayload() {
  const llm = readSettings().llm;
  return {
    baseUrl: llm.baseUrl,
    model: llm.model,
    apiKeySet: !!(llm.apiKeyEnc || llm.apiKey),
  };
}

function decryptLlmApiKey(llmSettings) {
  if (!llmSettings) return '';
  const stored = decryptToken({
    tokenEnc: llmSettings.apiKeyEnc,
    token: llmSettings.apiKey,
  });
  if (stored) return stored;
  return String(process.env.DEEPSEEK_API_KEY || '').trim();
}

async function findEventForAnalysis(key) {
  const ctx = currentEngineContext();
  for (const hours of [24, 72, 168, 720]) {
    try {
      const event = compat.handleGet(
        `/api/event?key=${encodeURIComponent(key)}&hours=${hours}`,
        ctx
      );
      if (event && event.title) return event;
    } catch (_err) {
      // 换一个时间窗继续找
    }
  }
  return null;
}

async function refreshAllDataWork() {
  const sources = readSources().filter((s) => s.enabled !== false);
  let okCount = 0;
  let failCount = 0;
  for (const source of sources) {
    const result = await fetchSource(source.id);
    if (result.ok) okCount += 1;
    else failCount += 1;
  }
  const settings = readSettings();
  if (settings.dataMode === 'server') await ensureServerMode(true);
  notifyUpdated();
  return { ok: true, sourceCount: sources.length, okCount, failCount };
}

function refreshAllData() {
  return enqueueWork(() => refreshAllDataWork());
}

async function fetchSource(id) {
  const sources = readSources();
  const source = sources.find((s) => s.id === id);
  if (!source) throw new Error('数据源不存在');

  const startedAt = new Date().toISOString();
  let feed = null;
  let errorText = '';
  try {
    feed = await fetchFeed(source.url, { fetchedAt: startedAt });
  } catch (err) {
    errorText = String((err && err.message) || err || '拉取失败').slice(0, 300);
  }

  // 更新源状态
  const latestSources = readSources();
  const idx = latestSources.findIndex((s) => s.id === id);
  if (idx >= 0) {
    latestSources[idx] = feed
      ? {
          ...latestSources[idx],
          lastFetchAt: new Date().toISOString(),
          lastStatus: 'ok',
          lastError: '',
          lastCount: feed.items.length,
        }
      : {
          ...latestSources[idx],
          lastFetchAt: new Date().toISOString(),
          lastStatus: 'error',
          lastError: errorText,
        };
    writeSources(latestSources);
  }

  if (feed) {
    const fetchedAt = new Date().toISOString();
    const all = readItems();
    const mine = new Map();
    for (const item of all) {
      if (item.sourceId === id) mine.set(item.id, item);
    }
    feed.items.forEach((item, index) => {
      const linkOrTitle = item.link || item.title || '';
      if (!linkOrTitle) return;
      const itemId = crypto
        .createHash('sha1')
        .update(`${source.id}|${linkOrTitle}`)
        .digest('hex');
      const title = item.title || '(无标题)';
      const rank = index + 1;
      const prev = mine.get(itemId);
      if (!prev) {
        mine.set(itemId, {
          id: itemId,
          sourceId: source.id,
          title,
          link: item.link || '',
          publishedAt: item.publishedAt || fetchedAt,
          fetchedAt,
          summary: item.summary || '',
          rank,
          firstSeenAt: fetchedAt,
          lastSeenAt: fetchedAt,
          rankHistory: [{ at: fetchedAt, rank }],
          titleHistory: [{ at: fetchedAt, title }],
        });
        return;
      }
      const next = { ...prev };
      next.title = title || next.title;
      next.link = item.link || next.link;
      next.publishedAt = item.publishedAt || next.publishedAt || fetchedAt;
      next.summary = item.summary || next.summary || '';
      next.rank = rank;
      next.lastSeenAt = fetchedAt;
      if (!next.firstSeenAt) next.firstSeenAt = next.fetchedAt || fetchedAt;

      const rankHistory = pushHistoryEntry(prev.rankHistory, fetchedAt, { at: fetchedAt, rank });
      next.rankHistory = trimHistory(rankHistory, MAX_HISTORY_AGE_MS, MAX_HISTORY_ENTRIES);

      // 标题没变就不重复记录；标题变化（同链接改标题）保留一份变体历史
      let titleHistory = Array.isArray(prev.titleHistory) ? prev.titleHistory.slice() : [];
      const lastTitle = titleHistory.length ? titleHistory[titleHistory.length - 1].title : null;
      if (!titleHistory.length || lastTitle !== title) {
        titleHistory = pushHistoryEntry(titleHistory, fetchedAt, { at: fetchedAt, title });
      }
      next.titleHistory = trimHistory(titleHistory, MAX_HISTORY_AGE_MS, MAX_HISTORY_ENTRIES);

      mine.set(itemId, next);
    });
    const kept = [...mine.values()]
      .sort((a, b) => String(b.lastSeenAt || b.publishedAt || b.fetchedAt)
        .localeCompare(String(a.lastSeenAt || a.publishedAt || a.fetchedAt)))
      .slice(0, MAX_ITEMS_PER_SOURCE);
    const others = all.filter((it) => it.sourceId !== id);
    writeItems([...others, ...kept]);
  }

  notifyUpdated();
  return feed
    ? { ok: true, count: feed.items.length, title: feed.title || source.name, sourceId: id }
    : { ok: false, error: errorText, sourceId: id };
}

function enqueueWork(fn) {
  const next = workChain.then(fn, fn);
  workChain = next.catch(() => {});
  return next;
}

async function doTick(force) {
  if (!dataDir) return;
  const now = Date.now();
  const settings = readSettings();
  const sources = readSources();
  for (const source of sources) {
    if (source.enabled === false) continue;
    const interval = (Number(source.intervalMinutes) || 30) * 60000;
    const last = Date.parse(source.lastFetchAt || '') || 0;
    if (!force && last && now - last < interval) continue;
    await fetchSource(source.id);
  }
  if (settings.dataMode === 'server') {
    await ensureServerMode(!!force);
  }
}

function tick(force) {
  return enqueueWork(() => doTick(!!force));
}

// ---------------------------------------------------------------------------
// 聚合结果
// ---------------------------------------------------------------------------
function dashboardPayload() {
  const sources = readSources();
  const items = readItems();
  const now = new Date();
  const data = buildDashboard({ sources, items, now });
  return {
    now: now.toISOString(),
    ...data,
    server: serverPayload(),
  };
}

function eventsPayload() {
  const sources = readSources();
  const items = readItems();
  const now = new Date();
  const data = buildEvents({ sources, items, now, days: 7 });
  return { now: now.toISOString(), ...data };
}

// ---------------------------------------------------------------------------
// 自定义事件：沿用原版数据结构（custom_id / title / timeline），兼容旧版
// ---------------------------------------------------------------------------
function newCustomId() {
  return `custom_${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
}

function normalizeCustomNode(raw, origin) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.title || '').trim();
  if (!title) return null;
  const sources = Array.isArray(raw.sources)
    ? raw.sources.map((s) => String(s).trim()).filter(Boolean)
    : [];
  return {
    id: raw.id || `${title}|${raw.time || raw.first_ts || ''}`,
    time: String(raw.time || raw.first_ts || ''),
    title,
    sources,
    url: String(raw.url || ''),
    deleted: Boolean(raw.deleted),
    origin: raw.origin === 'user' || origin === 'user' ? 'user' : 'system',
  };
}

function collapseCustomNodes(nodes) {
  const order = [];
  const index = new Map();
  for (const raw of nodes || []) {
    const node = normalizeCustomNode(raw);
    if (!node) continue;
    const key = `${node.title}|${node.url}`;
    const current = index.get(key);
    if (!current) {
      index.set(key, node);
      order.push(node);
      continue;
    }
    if (current.deleted && !node.deleted) {
      const position = order.indexOf(current);
      order[position] = node;
      index.set(key, node);
      (current.sources || []).forEach((source) => {
        if (!node.sources.includes(source)) node.sources.push(source);
      });
      continue;
    }
    (node.sources || []).forEach((source) => {
      if (!current.sources.includes(source)) current.sources.push(source);
    });
  }
  order.sort((a, b) => String(a.time).localeCompare(String(b.time)));
  return order;
}

function activeCustomCount(event) {
  return (event.timeline || []).filter((n) => !n.deleted).length;
}

function convertCustomEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.custom_id) {
    return {
      custom_id: String(raw.custom_id),
      title: String(raw.title || '未命名事件'),
      created_at: raw.created_at || new Date().toISOString(),
      timeline: collapseCustomNodes(Array.isArray(raw.timeline) ? raw.timeline : []),
      summary: String(raw.summary || ''),
    };
  }
  // 上一版（新 UI）的自定义事件结构：{ id, name, nodes: [{ id, time, title, url, note }] }
  const nodes = Array.isArray(raw.nodes)
    ? raw.nodes.map((node) => ({
        id: node.id,
        time: node.time,
        title: node.title,
        url: node.url,
        sources: [],
        deleted: false,
        origin: 'user',
      }))
    : [];
  return {
    custom_id: String(raw.id || newCustomId()),
    title: String(raw.name || '未命名事件'),
    created_at: raw.createdAt || new Date().toISOString(),
    timeline: collapseCustomNodes(nodes),
    summary: String(raw.summary || ''),
  };
}

function readCustomEventsCompat() {
  const doc = readJson(filePath('custom-events.json'), []);
  const list = Array.isArray(doc) ? doc : (doc && Array.isArray(doc.events) ? doc.events : []);
  return list.map(convertCustomEvent).filter(Boolean);
}

function writeCustomEventsCompat(events) {
  writeJson(filePath('custom-events.json'), events);
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
function registerIpc() {
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    dataDir,
  }));

  ipcMain.handle('app:openDataFolder', async () => {
    await shell.openPath(dataDir);
    return { ok: true };
  });

  ipcMain.handle('sources:list', () => ({ sources: readSources().map(publicSource) }));

  ipcMain.handle('sources:save', (_event, input) => {
    const payload = input || {};
    const sources = readSources();
    if (payload.id) {
      const idx = sources.findIndex((s) => s.id === payload.id);
      if (idx < 0) throw new Error('数据源不存在');
      const fields = normalizeSource(payload, sources[idx]);
      const duplicate = sources.some((s, i) => i !== idx &&
        String(s.name || '').trim().toLowerCase() === fields.name.toLowerCase());
      if (duplicate) throw new Error('数据源名称不能重复');
      sources[idx] = { ...sources[idx], ...fields };
      writeSources(sources);
      notifyUpdated();
      return { ok: true, source: publicSource(sources[idx]) };
    }
    const fields = normalizeSource(payload, {});
    const duplicate = sources.some((s) =>
      String(s.name || '').trim().toLowerCase() === fields.name.toLowerCase());
    if (duplicate) throw new Error('数据源名称不能重复');
    const source = {
      id: crypto.randomUUID(),
      ...fields,
      createdAt: new Date().toISOString(),
      lastFetchAt: '',
      lastStatus: '',
      lastError: '',
      lastCount: 0,
    };
    sources.push(source);
    writeSources(sources);
    notifyUpdated();
    return { ok: true, source: publicSource(source) };
  });

  ipcMain.handle('sources:remove', (_event, id) => {
    const sources = readSources().filter((s) => s.id !== id);
    writeSources(sources);
    writeItems(readItems().filter((it) => it.sourceId !== id));
    notifyUpdated();
    return { ok: true };
  });

  ipcMain.handle('sources:test', async (_event, input) => {
    const url = validateUrl(input && input.url);
    const feed = await fetchFeed(url, { fetchedAt: new Date().toISOString() });
    return {
      ok: true,
      title: feed.title || '',
      count: feed.items.length,
      sample: feed.items.slice(0, 3).map((it) => it.title),
    };
  });

  ipcMain.handle('sources:fetchNow', async (_event, id) => {
    const result = await enqueueWork(() => fetchSource(id));
    return result;
  });

  ipcMain.handle('data:refresh', () => refreshAllData());

  ipcMain.on('ui:scrolling', (_event, active) => {
    const next = !!active;
    if (next === rendererScrolling) return;
    rendererScrolling = next;
    if (next) {
      if (notifyTimer) {
        clearTimeout(notifyTimer);
        notifyTimer = null;
        notifyTimerPending = false;
        notifyPendingWhileScrolling = true;
      }
      return;
    }
    if (notifyPendingWhileScrolling) {
      notifyPendingWhileScrolling = false;
      notifyUpdated();
    }
    if (backgroundSyncPausedForScroll) {
      backgroundSyncPausedForScroll = false;
      scheduleScrollSyncResume();
    }
  });

  ipcMain.handle('dashboard:get', () => dashboardPayload());
  ipcMain.handle('events:get', () => eventsPayload());

  ipcMain.handle('mode:get', () => ({ mode: currentDataMode() }));

  ipcMain.handle('mode:set', async (_event, input) => {
    const mode = input === 'server' || (input && input.mode === 'server') ? 'server' : 'local';
    const settings = readSettings();
    if (mode === 'server' && !serverConfigComplete(settings.server)) {
      throw new Error('请先在设置中完成自建服务器配置');
    }
    if (mode === 'server' && settings.server.connectionMode === 'frp') {
      findFrpProcessBinary(settings.server);
    }
    settings.dataMode = mode;
    writeSettings(settings);
    if (mode === 'server') {
      ensureServerMode(true).catch(() => {});
    } else {
      stopServerSession();
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('data-mode:changed', { mode });
    }
    notifyUpdated();
    return { mode };
  });

  ipcMain.handle('server:get', () => serverPayload());

  ipcMain.handle('server:refresh', async () => {
    if (currentDataMode() !== 'server') throw new Error('当前不是服务器模式');
    await ensureServerMode(true);
    return serverPayload();
  });

  ipcMain.handle('server:sync', async (_event, input) => {
    if (currentDataMode() !== 'server') throw new Error('当前不是服务器模式');
    if (activeServerSyncControl) throw new Error('正在刷新服务器数据，请稍候');
    const settings = readSettings();
    const rawDays = input && typeof input === 'object' ? input.days : input;
    let days = normalizeSyncDays(settings.server.syncDays);
    if (rawDays !== undefined && rawDays !== null && rawDays !== '') {
      const requested = Number(rawDays);
      if (!REMOTE_SYNC_DAY_OPTIONS.includes(requested)) {
        throw new Error('拉取区间只支持 3、7、14、30 天');
      }
      days = requested;
    }
    if (settings.server.syncDays !== days) {
      settings.server.syncDays = days;
      writeSettings(settings);
    }
    const sendProgress = (payload) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('server:sync-progress', payload);
      }
    };
    const control = {
      canceled: false,
      lastPercent: 0,
      onProgress: sendProgress,
    };
    activeServerSyncControl = control;
    queuedManualSyncControl = control;
    sendProgress({ percent: 0, label: '正在准备拉取…', canceled: false });
    try {
      await manualServerSync(control);
      if (serverRuntime.phase !== 'ready') {
        throw new Error(serverRuntime.error || '服务器数据刷新失败');
      }
      serverRuntime.lastSyncAt = new Date().toISOString();
      notifyUpdated();
      if (control.canceled) {
        sendProgress({
          percent: control.lastPercent || 0,
          label: '已取消，已拉取的数据已保留',
          canceled: true,
        });
      } else {
        const finalProgress = readServerSyncProgress(readRemoteSources());
        if (finalProgress.allComplete) {
          sendProgress({ percent: 100, label: '同步完成', canceled: false });
        } else {
          sendProgress({
            percent: finalProgress.percent,
            label: `部分历史仍未拉取：${finalProgress.label}`,
            canceled: false,
          });
        }
      }
      return { ...serverPayload(), syncCanceled: control.canceled };
    } finally {
      activeServerSyncControl = null;
      if (queuedManualSyncControl === control) queuedManualSyncControl = null;
    }
  });

  ipcMain.handle('server:cancel-sync', async () => {
    if (!activeServerSyncControl || activeServerSyncControl.canceled) return { ok: false };
    activeServerSyncControl.canceled = true;
    if (typeof activeServerSyncControl.onProgress === 'function') {
      activeServerSyncControl.onProgress({
        percent: activeServerSyncControl.lastPercent || 0,
        label: '正在取消…',
        canceling: true,
        canceled: false,
      });
    }
    return { ok: true };
  });

  ipcMain.handle('server:set', async (_event, input) => {
    const payload = input || {};
    const settings = readSettings();
    const previous = settings.server;
    const next = normalizeServerInput(payload, previous);
    const applySecret = (plain, encKey, plainKey, clearKey) => {
      if (payload[clearKey] === true) {
        next[encKey] = '';
        next[plainKey] = '';
        return;
      }
      if (typeof payload[plain] !== 'string') return;
      const text = payload[plain].trim();
      if (!text) return;
      const encrypted = encryptToken(text);
      next[encKey] = encrypted.tokenEnc;
      next[plainKey] = encrypted.token;
    };
    applySecret('token', 'tokenEnc', 'token', 'clearToken');
    applySecret('frpToken', 'frpTokenEnc', 'frpToken', 'clearFrpToken');
    applySecret('frpSecret', 'frpSecretEnc', 'frpSecret', 'clearFrpSecret');
    const signatureChanged = serverProviderSignature(previous) !== serverProviderSignature(next);
    settings.server = next;
    writeSettings(settings);
    if (signatureChanged) {
      clearRemoteData();
      clearServerSummaryCache();
    }
    if (settings.dataMode === 'server') {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('data-mode:changed', { mode: 'server' });
      }
      stopServerSession();
      ensureServerMode(true).catch(() => {});
    } else {
      notifyUpdated();
    }
    return serverPayload();
  });

  ipcMain.handle('server:test', async (_event, input) => {
    const runtime = runtimeServerForTest(input || {});
    return probeRemoteServer(runtime);
  });

  ipcMain.handle('server:pick-frp-ca', async () => {
    const options = {
      title: '选择 frps 的 CA 证书文件',
      properties: ['openFile'],
      filters: [
        { name: 'CA 证书', extensions: ['crt', 'pem', 'cer', 'ca', 'der'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    };
    const result = mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    if (!result || result.canceled || !Array.isArray(result.filePaths) || !result.filePaths.length) {
      return { canceled: true };
    }
    return { canceled: false, path: result.filePaths[0] };
  });

  ipcMain.handle('server:pick-frp-path', async () => {
    const options = {
      title: '选择 frpc 程序',
      properties: ['openFile'],
      filters: [
        { name: 'frpc 程序', extensions: ['exe'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    };
    const result = mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    if (!result || result.canceled || !Array.isArray(result.filePaths) || !result.filePaths.length) {
      return { canceled: true };
    }
    return { canceled: false, path: result.filePaths[0] };
  });

  registerCompatIpc();
}

// ---------------------------------------------------------------------------
// 原版界面（network-ana-desktop 的 renderer）用到的 IPC 兼容层
// ---------------------------------------------------------------------------
function registerCompatIpc() {
  ipcMain.handle('api:get', (_event, pathname) => {
    return compat.handleGet(String(pathname || '/'), currentEngineContext());
  });

  ipcMain.handle('api:post', (_event, pathname, body) => {
    return compat.handlePost(String(pathname || '/'), body, currentEngineContext());
  });

  ipcMain.handle('api:analyze', async (_event, key, force) => {
    if (typeof key !== 'string' || !key) throw new Error('缺少事件标识');
    const summaries = readSummaries();
    const cacheKey = summaryCacheKey(key);
    const cached = summaries[cacheKey];
    if (!force && cached && cached.summary) {
      return { ok: true, text: cached.summary, cached: true, created_at: cached.created_at || '' };
    }
    const llmSettings = readSettings().llm;
    const apiKey = decryptLlmApiKey(llmSettings);
    if (!apiKey) throw new Error('未设置大模型 API Key（请在「设置 → 大模型分析」里填写）');
    const event = await findEventForAnalysis(key);
    if (!event) throw new Error('没有找到对应事件（可能已超出当前时间窗）');
    const result = await llmEngine.analyzeEvent(event, {
      apiKey,
      baseUrl: llmSettings.baseUrl,
      model: llmSettings.model,
    });
    if (!result.ok) return { ok: false, error: result.error || '分析失败' };
    const createdAt = new Date().toISOString();
    summaries[cacheKey] = {
      summary: result.text,
      created_at: createdAt,
      model: result.model || '',
    };
    writeSummaries(summaries);
    return {
      ok: true,
      text: result.text,
      model: result.model || '',
      cached: false,
      created_at: createdAt,
    };
  });

  ipcMain.handle('settings:get', () => settingsPayload());
  ipcMain.handle('settings:set-api-key', (_event, apiKey) => {
    const key = String(apiKey || '').trim();
    if (!key) throw new Error('API Key 不能为空');
    const settings = readSettings();
    const enc = encryptToken(key);
    settings.llm.apiKeyEnc = enc.tokenEnc;
    settings.llm.apiKey = enc.token;
    writeSettings(settings);
    notifyUpdated();
    return { ok: true };
  });

  ipcMain.handle('llm:get', () => llmPayload());
  ipcMain.handle('llm:set', (_event, input) => {
    const payload = input || {};
    const settings = readSettings();
    const current = settings.llm;
    const baseUrl = payload.baseUrl !== undefined
      ? llmEngine.normalizeBaseUrl(payload.baseUrl)
      : current.baseUrl;
    const model = payload.model !== undefined
      ? llmEngine.normalizeModel(payload.model)
      : current.model;
    const next = { ...current, baseUrl, model };
    if (typeof payload.apiKey === 'string' && payload.apiKey.trim()) {
      const enc = encryptToken(payload.apiKey.trim());
      next.apiKeyEnc = enc.tokenEnc;
      next.apiKey = enc.token;
    }
    if (payload.clearKey === true) {
      next.apiKeyEnc = '';
      next.apiKey = '';
    }
    settings.llm = next;
    writeSettings(settings);
    notifyUpdated();
    return llmPayload();
  });
  ipcMain.handle('llm:test', async (_event, input) => {
    const payload = input || {};
    const settings = readSettings().llm;
    const baseUrl = payload.baseUrl !== undefined
      ? llmEngine.normalizeBaseUrl(payload.baseUrl)
      : settings.baseUrl;
    const model = payload.model !== undefined
      ? llmEngine.normalizeModel(payload.model)
      : settings.model;
    const apiKey = (typeof payload.apiKey === 'string' && payload.apiKey.trim())
      ? payload.apiKey.trim()
      : decryptLlmApiKey(settings);
    if (!apiKey) throw new Error('未设置大模型 API Key');
    const result = await llmEngine.testConnection({ apiKey, baseUrl, model });
    if (!result.ok) throw new Error(result.error || '连接失败');
    return { ok: true, reply: result.reply || '', model: result.model || model };
  });
  ipcMain.handle('settings:set-watermark', () => ({ ok: true }));
  ipcMain.handle('settings:set-dnd', () => ({
    ok: true,
    dnd: { active: false, until: '', remainMinutes: 0, mode: 'off' },
  }));
  ipcMain.handle('connection:set', () => ({ ok: true }));

  ipcMain.handle('notice:get', () => ({}));
  ipcMain.handle('notice:accept', () => ({ ok: true }));
  ipcMain.handle('notice:list', () => []);
  ipcMain.handle('notice:ack', () => ({ ok: true }));
  ipcMain.handle('notice:answer', () => ({ ok: true }));
  ipcMain.handle('notice:clear', () => ({ ok: true }));

  ipcMain.handle('activity:burst', () => ({ ok: true }));
  ipcMain.handle('app:copy-text', (_event, text) => {
    clipboard.writeText(String(text || ''));
    return { ok: true };
  });
  ipcMain.on('app:quit', () => app.quit());
  ipcMain.handle('app:ping', () => ({ ok: true }));
  ipcMain.on('app:splash-hidden', () => startPostSplashSyncGrace());
  ipcMain.on('app:first-paint', () => showMainWindow());
  ipcMain.on('app:restricted', () => {});

  ipcMain.on('dashboard:refresh', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('dashboard:status', { level: 'connecting', detail: '' });
    }
    refreshAllData().catch((err) => {
      console.error('[refresh] 失败:', err && err.message);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('dashboard:status', { level: 'error', detail: '' });
      }
    });
  });

  ipcMain.on('win:minimize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
  });
  ipcMain.on('win:toggle-maximize', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('win:close', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
  });

  // ---- 事件简报 / 自定义事件（原版客户端本地存储） ----
  ipcMain.handle('summary:get', (_event, key) => {
    if (typeof key !== 'string' || !key) return null;
    const item = readSummaries()[summaryCacheKey(key)];
    return item && item.summary
      ? { summary: item.summary, created_at: item.created_at || '' }
      : null;
  });

  ipcMain.handle('custom:list', () => ({
    events: readCustomEventsCompat().map((event) => ({
      custom_id: event.custom_id,
      title: event.title,
      created_at: event.created_at,
      node_count: activeCustomCount(event),
    })),
  }));

  ipcMain.handle('custom:get', (_event, customId) => {
    const event = readCustomEventsCompat().find((e) => e.custom_id === customId);
    if (!event) throw new Error('没有找到自定义事件');
    return { event };
  });

  ipcMain.handle('custom:create', (_event, payload) => {
    const title = String((payload && payload.title) || '').trim();
    if (!title) throw new Error('标题不能为空');
    const timeline = collapseCustomNodes((payload && payload.nodes) || []);
    if (!timeline.length) throw new Error('没有可用的时间线节点');
    const event = {
      custom_id: newCustomId(),
      title,
      created_at: new Date().toISOString(),
      timeline,
      summary: '',
    };
    const events = readCustomEventsCompat();
    events.unshift(event);
    writeCustomEventsCompat(events);
    return { ok: true, custom_id: event.custom_id, node_count: timeline.filter((n) => !n.deleted).length };
  });

  ipcMain.handle('custom:append', (_event, payload) => {
    const events = readCustomEventsCompat();
    const event = events.find((e) => e.custom_id === (payload && payload.custom_id));
    if (!event) throw new Error('没有找到自定义事件');
    event.timeline = collapseCustomNodes(
      (event.timeline || []).concat((payload && payload.nodes) || [])
    );
    writeCustomEventsCompat(events);
    return { ok: true, custom_id: event.custom_id, node_count: activeCustomCount(event) };
  });

  ipcMain.handle('custom:rename', (_event, payload) => {
    const events = readCustomEventsCompat();
    const event = events.find((e) => e.custom_id === (payload && payload.custom_id));
    if (!event) throw new Error('没有找到自定义事件');
    const title = String((payload && payload.title) || '').trim();
    if (!title) throw new Error('标题不能为空');
    event.title = title;
    writeCustomEventsCompat(events);
    return { ok: true, custom_id: event.custom_id, title };
  });

  ipcMain.handle('custom:delete', (_event, payload) => {
    const customId = payload && payload.custom_id;
    const events = readCustomEventsCompat();
    const next = events.filter((e) => e.custom_id !== customId);
    if (next.length === events.length) throw new Error('没有找到自定义事件');
    writeCustomEventsCompat(next);
    return { ok: true, custom_id: customId };
  });

  ipcMain.handle('custom:update-node', (_event, payload) => {
    const events = readCustomEventsCompat();
    const event = events.find((e) => e.custom_id === (payload && payload.custom_id));
    if (!event) throw new Error('没有找到自定义事件');
    const title = (payload && payload.title) || '';
    const url = (payload && payload.url) || '';
    const node = (event.timeline || []).find(
      (n) => String(n.title) === String(title) && String(n.url || '') === String(url)
    );
    if (!node) throw new Error('没有找到这个节点');
    if (payload && payload.op === 'restore') {
      node.deleted = false;
    } else {
      const active = (event.timeline || []).filter((n) => !n.deleted);
      if (active.length <= 1 && !node.deleted) throw new Error('时间线至少要保留一个节点');
      node.deleted = true;
    }
    writeCustomEventsCompat(events);
    return { ok: true, custom_id: event.custom_id, node_count: activeCustomCount(event) };
  });

  ipcMain.handle('custom:add-node', (_event, payload) => {
    const events = readCustomEventsCompat();
    const event = events.find((e) => e.custom_id === (payload && payload.custom_id));
    if (!event) throw new Error('没有找到自定义事件');
    const node = normalizeCustomNode(payload && payload.node, 'user');
    if (!node) throw new Error('节点标题不能为空');
    event.timeline = collapseCustomNodes((event.timeline || []).concat([node]));
    writeCustomEventsCompat(events);
    return { ok: true, custom_id: event.custom_id, node_count: activeCustomCount(event) };
  });

  ipcMain.handle('custom:set-timeline', (_event, payload) => {
    const events = readCustomEventsCompat();
    const event = events.find((e) => e.custom_id === (payload && payload.custom_id));
    if (!event) throw new Error('没有找到自定义事件');
    const incoming = Array.isArray(payload && payload.timeline) ? payload.timeline : [];
    const existing = new Map(
      (event.timeline || []).map((node) => [`${String(node.title)}|${String(node.url || '')}`, node])
    );
    const nodes = incoming
      .map((raw) => {
        const key = `${String((raw && raw.title) || '').trim()}|${String((raw && raw.url) || '')}`;
        const prev = existing.get(key);
        return normalizeCustomNode(raw, prev ? prev.origin : 'user');
      })
      .filter(Boolean);
    if (!nodes.some((node) => !node.deleted)) throw new Error('时间线至少要保留一个节点');
    event.timeline = collapseCustomNodes(nodes);
    writeCustomEventsCompat(events);
    return { ok: true, custom_id: event.custom_id, node_count: activeCustomCount(event) };
  });

  ipcMain.handle('custom:regenerate', async (_event, payload) => {
    const events = readCustomEventsCompat();
    const event = events.find((e) => e.custom_id === (payload && payload.custom_id));
    if (!event) throw new Error('没有找到自定义事件');
    if (!payload || !payload.force) {
      if (event.summary) return { ok: true, summary: event.summary, cached: true };
    }
    const llmSettings = readSettings().llm;
    const apiKey = decryptLlmApiKey(llmSettings);
    if (!apiKey) throw new Error('未设置大模型 API Key（请在「设置 → 大模型分析」里填写）');
    const nodes = (event.timeline || []).filter((n) => !n.deleted);
    if (!nodes.length) throw new Error('时间线还没有节点');
    const result = await llmEngine.analyzeCustomEvent(nodes, event.title, {
      apiKey,
      baseUrl: llmSettings.baseUrl,
      model: llmSettings.model,
    });
    if (!result.ok) throw new Error(result.error || '分析失败');
    event.summary = result.text;
    writeCustomEventsCompat(events);
    return { ok: true, summary: result.text, cached: false };
  });
}

// ---------------------------------------------------------------------------
// 窗口：隐藏系统标题栏，右上角保留 Windows 原生三键（窗口控件叠加层）。
// 不用 unibody，也不自绘标题栏按钮。
// ---------------------------------------------------------------------------
function createWindow() {
  const workArea = screen.getPrimaryDisplay().workAreaSize;
  rendererReady = false;
  windowShown = false;
  rendererScrolling = false;
  notifyPendingWhileScrolling = false;
  backgroundSyncPausedForScroll = false;
  if (scrollResumeTimer) {
    clearTimeout(scrollResumeTimer);
    scrollResumeTimer = null;
  }
  mainWindow = new BrowserWindow({
    width: Math.min(1320, workArea.width),
    height: Math.min(900, workArea.height),
    minWidth: Math.min(1280, workArea.width),
    minHeight: Math.min(800, workArea.height),
    backgroundColor: '#0a0a0b',
    title: '网络看板',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      // 和 .sticky-header 顶栏保持同一底色、同一文字色
      color: '#121212',
      symbolColor: '#e8e8ec',
      height: 40,
    },
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });
  mainWindow.setBackgroundColor('#0a0a0b');

  // 启动加载页已经画出来就立刻显示窗口；首屏数据未到时先看到加载动画，
  // 而不是让窗口一直隐藏到完整看板出齐。首屏第一帧仍由 app:first-paint 兜底显示。
  mainWindow.once('ready-to-show', () => showMainWindow());

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const current = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.getURL() : '';
    if (url && url !== current) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });
  mainWindow.webContents.on('did-start-loading', () => {
    rendererReady = false;
  });
  mainWindow.webContents.on('did-finish-load', () => {
    rendererReady = true;
    rendererScrolling = false;
    notifyPendingWhileScrolling = false;
    backgroundSyncPausedForScroll = false;
    // 页面里的 onData 在 DOMContentLoaded 注册，did-finish-load 时已经就绪
    setTimeout(() => pushDashboard(), 80);
    // 兜底：即使首屏没画出来，也不能让窗口一直不显示
    setTimeout(showMainWindow, 5000);
  });
  mainWindow.on('focus', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('win:focus', { focused: true });
    }
  });
  mainWindow.on('blur', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('win:focus', { focused: false });
    }
  });
  mainWindow.on('close', (event) => {
    if (isQuitting || !tray) return;
    event.preventDefault();
    mainWindow.hide();
    try { mainWindow.setSkipTaskbar(true); } catch (_err) { /* ignore */ }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    rendererReady = false;
    windowShown = false;
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------
function onReady() {
  // 让托盘菜单、原生右键菜单和文件对话框跟随深色界面，避免亮色系统菜单突兀
  nativeTheme.themeSource = 'dark';
  Menu.setApplicationMenu(null);
  // 开发/排查时可以用 NETANA_DATA_DIR 指向一个临时数据目录，不碰真实数据
  dataDir = process.env.NETANA_DATA_DIR
    ? path.resolve(process.env.NETANA_DATA_DIR)
    : path.join(app.getPath('userData'), 'data');
  ensureDir(dataDir);
  migrateRemoteSyncCoverage();
  ensureDefaultSources();
  migrateLegacySummaries();
  migrateRemoteHeatHistory();
  cleanupStaleFrpConfig();
  registerIpc();
  createTray();
  createWindow();
  if (readSettings().dataMode === 'server') {
    ensureServerMode(false).catch(() => {});
  }
  tickTimer = setInterval(() => {
    tick(false).catch(() => {});
  }, 60000);
  setTimeout(() => {
    tick(false).catch(() => {});
  }, 1200);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow(true);
  });
  app.whenReady().then(onReady).catch((err) => {
    console.error('[network-dashboard] 启动失败:', err);
    app.quit();
  });
}

app.on('before-quit', () => {
  isQuitting = true;
  if (tray) {
    try { tray.destroy(); } catch (_err) { /* ignore */ }
    tray = null;
  }
  for (const proc of temporaryFrpcProcs) {
    try { proc.kill('SIGTERM'); } catch (_err) { /* ignore */ }
  }
  temporaryFrpcProcs.clear();
  stopActiveFrpc();
});

app.on('window-all-closed', () => {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  app.quit();
});
