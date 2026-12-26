'use strict';
// ---------------------------------------------------------------------------
// network-dashboard 主进程
// 本地模式（RSS）/ 服务器模式（自建服务器 + 可选 frp 隧道）两套数据池，
// 以及渲染进程的 IPC 接口。
// 无遥测、无账号、无在线时长/排行榜、无防截屏/水印、无自更新/系统计划任务。
// ---------------------------------------------------------------------------
const {
  app, BrowserWindow, ipcMain, Menu, shell, safeStorage, clipboard, screen, dialog,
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
// 开发/自动化联调：把 Electron profile 和单实例锁指向独立目录，避免和正在运行的实例抢锁
if (process.env.NETANA_PROFILE_DIR) {
  try {
    app.setPath('userData', path.resolve(process.env.NETANA_PROFILE_DIR));
  } catch (_err) { /* ignore */ }
}
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const { fetchFeed, validateUrl } = require('./lib/rss');
const { buildDashboard, buildEvents, normalizeTitle } = require('./lib/topics');
const compat = require('./lib/compat-api');
const eventEngine = require('./lib/event-engine');
const llmEngine = require('./lib/llm');
const remoteApi = require('./lib/remote');

const MIN_INTERVAL = 5;
const MAX_INTERVAL = 1440;
const MAX_ITEMS_PER_SOURCE = 300;
// 每次拉取给命中的条目记一条快照：原版事件聚簇用名次变化做里程碑/阶段判断。
const MAX_HISTORY_AGE_MS = 30 * 24 * 3600 * 1000;
const MAX_HISTORY_ENTRIES = 400;

// 服务器模式（自建服务器数据源）
const REMOTE_MAX_ITEMS_PER_SOURCE = 300;
const REMOTE_HISTORY_PAGE_SIZE = 50;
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
const temporaryFrpcProcs = new Set();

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

function writeJson(file, value) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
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
  writeJson(filePath('remote-items.json'), { items });
}

function clearRemoteData() {
  writeRemoteSources([]);
  writeRemoteItems([]);
}

// 旧版本只缓存了当前热度，没有历史热度；事件追踪需要按原始热度画曲线。
// 检测到爬虫来源的缓存没有 heatHistory 时，清一次该来源的缓存游标，重新拉取快照历史。
function migrateRemoteHeatHistory() {
  const sources = readRemoteSources();
  const items = readRemoteItems();
  const crawlerIds = new Set(
    sources
      .filter((source) => source.serverType === 'crawler' || source.serverType === 'origin')
      .map((source) => source.id)
  );
  if (!crawlerIds.size) return;
  const stale = new Set();
  for (const item of items) {
    if (!crawlerIds.has(item.sourceId)) continue;
    if (!Object.prototype.hasOwnProperty.call(item, 'heatHistory')) stale.add(item.sourceId);
  }
  if (!stale.size) return;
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
// 服务器模式图表：只接原版 network-ana-desktop 的服务器图表接口。
// 不修改服务器，只复用原版客户端已经获得授权的设备码去读取 /api/trend、
// /api/events、/api/event 等图表数据；其它页面数据仍然走新版本地逻辑。
// ---------------------------------------------------------------------------
const LEGACY_ORIGIN_APP_NAME = 'network-ana-desktop';
const LEGACY_DEVICE_CODE_SALT = 'network-ana/device-code/v1';
const LEGACY_DEVICE_CODE_RE = /^[a-z0-9]{16,64}$/;
let legacyOriginAuthCache;

function decryptLegacyDeviceCode(blob, legacyUserDataDir) {
  const text = String(blob || '');
  if (!text.startsWith('v3.')) return '';
  try {
    const [, ivB64, tagB64, dataB64] = text.split('.');
    const material = [
      process.env.COMPUTERNAME || os.hostname() || '',
      legacyUserDataDir || '',
      LEGACY_DEVICE_CODE_SALT,
    ].join('|');
    const key = crypto.scryptSync(material, LEGACY_DEVICE_CODE_SALT, 32);
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm', key, Buffer.from(ivB64, 'base64')
    );
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(dataB64, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  } catch (_err) {
    return '';
  }
}

function readLegacyOriginAuth() {
  if (legacyOriginAuthCache !== undefined) return legacyOriginAuthCache;
  const envCode = String(process.env.NETANA_ORIGIN_DEVICE_CODE || '').trim().toLowerCase();
  if (LEGACY_DEVICE_CODE_RE.test(envCode)) {
    legacyOriginAuthCache = { deviceCode: envCode, accessToken: '' };
    return legacyOriginAuthCache;
  }
  let legacyDir = '';
  try {
    legacyDir = path.join(app.getPath('appData'), LEGACY_ORIGIN_APP_NAME);
    const raw = fs.readFileSync(path.join(legacyDir, 'settings.json'), 'utf8')
      .replace(/^\uFEFF/, '');
    const doc = JSON.parse(raw);
    let deviceCode = '';
    if (doc && Number(doc.deviceCodeVersion) === 3) {
      deviceCode = doc.deviceCodeEnc
        ? decryptLegacyDeviceCode(doc.deviceCodeEnc, legacyDir)
        : String(doc.deviceCode || '');
    }
    if (!LEGACY_DEVICE_CODE_RE.test(String(deviceCode || '').toLowerCase())) deviceCode = '';
    legacyOriginAuthCache = {
      deviceCode: String(deviceCode || '').toLowerCase(),
      accessToken: String((doc && doc.accessToken) || ''),
    };
  } catch (_err) {
    legacyOriginAuthCache = { deviceCode: '', accessToken: '' };
  }
  return legacyOriginAuthCache;
}

function legacyOriginHeaders() {
  const auth = readLegacyOriginAuth();
  if (!auth.deviceCode) return null;
  const settings = readSettings();
  const token = serverTokenOf(settings.server) || auth.accessToken;
  const headers = {
    Accept: 'application/json',
    'X-Device-Code': auth.deviceCode,
    'X-Netana-Version': app.getVersion(),
    'X-Netana-Ui': 'open',
    'User-Agent': 'network-dashboard/chart-original',
  };
  if (token) headers['X-Access-Token'] = token;
  return headers;
}

function originSourceCode(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const sources = readRemoteSources();
  const hit = sources.find((source) => (
    String(source.id || '') === text || String(source.name || '') === text
  ));
  return hit ? String(hit.id || text) : text;
}

function mapOriginSourceParam(url) {
  if (!url.searchParams.has('source')) return;
  const mapped = originSourceCode(url.searchParams.get('source'));
  if (mapped) url.searchParams.set('source', mapped);
}

function mapOriginTopicParam(url) {
  const topic = String(url.searchParams.get('topic') || '');
  const sep = topic.indexOf('::');
  if (sep <= 0) return;
  const mapped = originSourceCode(topic.slice(0, sep));
  if (mapped) url.searchParams.set('topic', mapped + topic.slice(sep));
}

async function requestLegacyOriginJson(pathname) {
  const headers = legacyOriginHeaders();
  if (!headers) return null;
  if (!serverRuntime.base) await ensureServerMode(false);
  if (!serverRuntime.base) throw new Error('服务器尚未连接');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const url = String(serverRuntime.base).replace(/\/+$/, '') + pathname;
    const response = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: controller.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      throw new Error('服务器返回重定向；为避免设备标识泄露，已拒绝');
    }
    const raw = await response.text();
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch (_err) { /* maybe text */ }
    if (!response.ok) {
      const detail = body && body.error;
      const message = typeof detail === 'string'
        ? detail
        : (detail && (detail.message || detail.code)) || '';
      if (response.status === 401) throw new Error('服务器访问令牌无效');
      if (response.status === 426) throw new Error('原版服务器版本要求不匹配');
      if (response.status === 429) throw new Error('服务器请求过于频繁，请稍后重试');
      throw new Error(message || `服务器返回 HTTP ${response.status}`);
    }
    if (!body || typeof body !== 'object') throw new Error('服务器返回内容不是 JSON 对象');
    return body;
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('获取原版图表数据超时');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// 原版看板接口返回的 overview / trend。server 模式顶部四个指标要和老版本一致，
// 不能从客户端本地缓存（每源最多 300 条）重新汇总，所以直接读取老接口的 overview。
async function requestOriginDashboardChart(sourceId) {
  const params = new URLSearchParams();
  if (sourceId) params.set('source', sourceId);
  params.set('top', '1');
  return requestLegacyOriginJson(`/api/dashboard?${params.toString()}`);
}

// ---------------------------------------------------------------------------
// 服务器模式图表缓存：进服务器模式后把所有来源的轻量趋势系列拉到本地。
// 注意：不能把所有来源的完整 /api/dashboard 一起预取，老服务器端会同时做全库统计，
// 请求一多会把整个接口拖到所有页面都读不出数据。完整看板只在真正需要时取 top=1。
// 之后切换数据源的趋势直接读本地缓存。
// ---------------------------------------------------------------------------
const ORIGIN_CHART_CACHE_TTL_MS = 5 * 60 * 1000;
let originChartCache = null;
let originChartCacheSaveTimer = null;
let originChartPrefetchPromise = null;
let originChartPrefetchAt = 0;
const originChartInFlight = new Map();
const originTrendInFlight = new Map();

function originChartCacheKey(sourceId) {
  return String(sourceId || '');
}

function readOriginChartCache() {
  if (originChartCache) return originChartCache;
  const doc = readJson(filePath('origin-chart-cache.json'), null);
  originChartCache = {
    version: 1,
    savedAt: (doc && doc.savedAt) || '',
    provider: (doc && doc.provider) || '',
    dashboards: (doc && doc.dashboards && typeof doc.dashboards === 'object')
      ? doc.dashboards
      : {},
  };
  const provider = serverRuntime.signature || '';
  if (originChartCache.provider && provider && originChartCache.provider !== provider) {
    originChartCache.dashboards = {};
  }
  return originChartCache;
}

function scheduleOriginChartCacheSave() {
  clearTimeout(originChartCacheSaveTimer);
  originChartCacheSaveTimer = setTimeout(() => {
    const cache = readOriginChartCache();
    cache.version = 1;
    cache.savedAt = new Date().toISOString();
    cache.provider = serverRuntime.signature || cache.provider || '';
    writeJson(filePath('origin-chart-cache.json'), cache);
    originChartCacheSaveTimer = null;
  }, 600);
}

function getOriginChartEntry(sourceId) {
  const cache = readOriginChartCache();
  const entry = cache.dashboards[originChartCacheKey(sourceId)];
  if (!entry || typeof entry !== 'object') return null;
  return entry;
}

function putOriginChartEntry(sourceId, data) {
  const cache = readOriginChartCache();
  const now = Date.now();
  const key = originChartCacheKey(sourceId);
  cache.dashboards[key] = {
    at: now,
    overviewAt: now,
    trendAt: now,
    overview: (data && data.overview) || null,
    trend: (data && data.trend) || null,
  };
  scheduleOriginChartCacheSave();
}

function putOriginChartTrend(sourceId, trend) {
  const cache = readOriginChartCache();
  const key = originChartCacheKey(sourceId);
  const prev = cache.dashboards[key] && typeof cache.dashboards[key] === 'object'
    ? cache.dashboards[key]
    : {};
  cache.dashboards[key] = {
    ...prev,
    at: Date.now(),
    trendAt: Date.now(),
    trend: trend || null,
  };
  scheduleOriginChartCacheSave();
}

async function loadOriginChartData(sourceId, force) {
  const key = originChartCacheKey(sourceId);
  const cached = getOriginChartEntry(key);
  // 顶部四个指标必须来自原版 /api/dashboard 的 overview（含完整库统计）；
  // 只预取了趋势的缓存没有 overview，不能拿来伪装整张看板。
  if (!force && cached && cached.overview && cached.overviewAt
      && Date.now() - cached.overviewAt < ORIGIN_CHART_CACHE_TTL_MS) {
    return cached;
  }
  if (originChartInFlight.has(key)) return originChartInFlight.get(key);
  const task = (async () => {
    const remote = await requestOriginDashboardChart(key);
    if (!remote) return null;
    const entry = {
      at: Date.now(),
      overviewAt: Date.now(),
      trendAt: Date.now(),
      overview: remote.overview || null,
      trend: remote.trend || null,
    };
    putOriginChartEntry(key, entry);
    return entry;
  })();
  originChartInFlight.set(key, task);
  try {
    return await task;
  } finally {
    if (originChartInFlight.get(key) === task) originChartInFlight.delete(key);
  }
}

async function loadOriginTrendData(sourceId, force) {
  const key = originChartCacheKey(sourceId);
  const cached = getOriginChartEntry(key);
  if (!force && cached && cached.trend) return cached.trend;
  if (originTrendInFlight.has(key)) return originTrendInFlight.get(key);
  const trendPath = '/api/trend?source=' + encodeURIComponent(key);
  const task = (async () => {
    const trend = await requestLegacyOriginJson(trendPath);
    if (!trend) return null;
    putOriginChartTrend(key, trend);
    return trend;
  })();
  originTrendInFlight.set(key, task);
  try {
    return await task;
  } finally {
    if (originTrendInFlight.get(key) === task) originTrendInFlight.delete(key);
  }
}

async function runOriginPrefetchPool(items, limit, worker) {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      try { await worker(item); } catch (_err) { /* 单个源失败不影响其它 */ }
    }
  });
  await Promise.all(runners);
}

function prefetchOriginCharts(force) {
  if (!legacyOriginHeaders() || !serverRuntime.base) return Promise.resolve(false);
  if (originChartPrefetchPromise) return originChartPrefetchPromise;
  if (!force && Date.now() - originChartPrefetchAt < ORIGIN_CHART_CACHE_TTL_MS) {
    return Promise.resolve(false);
  }
  originChartPrefetchAt = Date.now();
  const ids = [''];
  const seen = new Set(['']);
  for (const source of readRemoteSources()) {
    if (source.enabled === false) continue;
    const id = String(source.id || '');
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  originChartPrefetchPromise = runOriginPrefetchPool(ids, 2, async (sourceId) => {
    if (currentDataMode() !== 'server') return;
    await loadOriginTrendData(sourceId, true);
  }).finally(() => {
    originChartPrefetchPromise = null;
    originChartPrefetchAt = Date.now();
  });
  return originChartPrefetchPromise;
}

async function serveOriginalChartApi(pathname) {
  let url;
  try {
    url = new URL(String(pathname || '/'), 'http://localhost');
  } catch (_err) {
    return undefined;
  }
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const allowed = new Set([
    '/api/trend',
    '/api/events',
    '/api/event',
    '/api/event_by_topic',
    '/api/similar',
    '/api/dashboard',
  ]);
  if (!allowed.has(path)) return undefined;
  if (!legacyOriginHeaders()) return undefined;
  if (path === '/api/dashboard') {
    const local = compat.handleGet(pathname, currentEngineContext());
    const sourceId = originSourceCode(url.searchParams.get('source') || '');
    let original = null;
    try {
      original = await loadOriginChartData(sourceId, false);
    } catch (_err) {
      // 老看板接口失败时退回原趋势接口，至少保证图表不空。
    }
    if (!original) {
      const trendPath = '/api/trend?source=' + encodeURIComponent(sourceId);
      try {
        const trend = await requestLegacyOriginJson(trendPath);
        if (trend) return { ...local, trend };
      } catch (_err) { /* 最后退回本地兼容数据 */ }
      return local;
    }
    return {
      ...local,
      overview: (original && original.overview) || local.overview,
      trend: (original && original.trend) || local.trend,
    };
  }
  if (path === '/api/trend') {
    const sourceId = originSourceCode(url.searchParams.get('source') || '');
    try {
      const trend = await loadOriginTrendData(sourceId, false);
      if (trend) return trend;
    } catch (_err) {
      // 缓存不可用时退回原来的 /api/trend。
    }
    mapOriginSourceParam(url);
  } else if (path === '/api/events') {
    mapOriginSourceParam(url);
  }
  if (path === '/api/event_by_topic') mapOriginTopicParam(url);
  const body = await requestLegacyOriginJson(url.pathname + url.search);
  return body === null ? undefined : body;
}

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
    let historyGap = !reset && !!old.historyGap;
    if (!reset && lastSeq > 0 && oldestSeq > 0 && lastSeq + 1 < oldestSeq) {
      historyGap = true;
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
  const kept = [...mine.values()]
    .sort((a, b) => String(b.lastSeenAt || b.publishedAt || '')
      .localeCompare(String(a.lastSeenAt || a.publishedAt || '')))
    .slice(0, REMOTE_MAX_ITEMS_PER_SOURCE);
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
          itemLimit: REMOTE_MAX_ITEMS_PER_SOURCE,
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
      if (body.gap === true) gap = true;
      const next = Number(body.next_after_seq);
      if (Number.isFinite(next) && next > cursor) cursor = next;
      if (!body.has_more) break;
      if (!body.snapshots.length || cursor <= pageStart) {
        throw new Error('服务器快照历史分页游标没有前进');
      }
    }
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

async function refreshRemoteSnapshots(force) {
  if (serverRuntime.phase !== 'ready' || !serverRuntime.base) return false;
  const settings = readSettings();
  if (settings.dataMode !== 'server') return false;
  const sources = readRemoteSources();
  let changed = false;
  for (const source of sources) {
    if (source.enabled === false) continue;
    if (!remoteSourceDue(source, force)) continue;
    const result = await fetchOneRemoteSource(settings.server, serverRuntime.base, source);
    if (result.ok) changed = true;
    if (readSettings().dataMode !== 'server') return changed;
  }
  if (changed) {
    serverRuntime.lastSyncAt = new Date().toISOString();
    notifyUpdated();
  }
  return changed;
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
    notifyUpdated();
    // 连接就绪后一次性预热所有来源的轻量趋势，后续切换数据源直接读本地缓存。
    prefetchOriginCharts(true).catch(() => {});
  } catch (err) {
    if (generation !== serverRuntime.generation) return;
    stopActiveFrpc();
    serverRuntime.phase = 'error';
    serverRuntime.error = String((err && err.message) || err);
    serverRuntime.meta = null;
    serverRuntime.base = '';
    notifyUpdated();
  }
}

function stopServerSession() {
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

async function ensureServerMode(force) {
  const run = async () => {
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
      await refreshRemoteSnapshots(true);
      return;
    }
    await refreshRemoteSourceList(!!force || Date.now() - serverRuntime.sourcesRefreshedAt >= REMOTE_SOURCES_REFRESH_MS);
    await refreshRemoteSnapshots(!!force);
  };
  const next = remoteOperationPromise.then(run, run);
  remoteOperationPromise = next.catch(() => {});
  return next.catch((err) => {
    if (currentDataMode() === 'server') {
      serverRuntime.phase = 'error';
      serverRuntime.error = String((err && err.message) || err);
      notifyUpdated();
    }
  });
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
function notifyUpdated() {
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
function currentEngineContext() {
  if (currentDataMode() === 'server') {
    return {
      sources: readRemoteSources(),
      items: readRemoteItems(),
      now: new Date(),
      dataMode: 'server',
    };
  }
  return {
    sources: readSources(),
    items: readItems(),
    now: new Date(),
    dataMode: 'local',
  };
}

async function pushDashboard() {
  if (!mainWindow || mainWindow.isDestroyed() || !rendererReady) return;
  try {
    const pathname = '/api/dashboard?top=50&scope=' + encodeURIComponent('最近 24 小时');
    let dashboard;
    if (currentDataMode() === 'server') {
      dashboard = await serveOriginalChartApi(pathname);
    }
    if (!dashboard) {
      dashboard = compat.handleGet(pathname, currentEngineContext());
    }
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

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed() || windowShown) return;
  // 自动化联调时用 NETANA_TEST_HIDDEN=1 不弹窗，只通过 DevTools 协议检查页面
  if (process.env.NETANA_TEST_HIDDEN === '1') return;
  windowShown = true;
  mainWindow.show();
  mainWindow.focus();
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
  if (currentDataMode() === 'server' && legacyOriginHeaders()) {
    for (const hours of [24, 72, 168, 720]) {
      try {
        const event = await requestLegacyOriginJson(
          `/api/event?key=${encodeURIComponent(key)}&hours=${hours}`
        );
        if (event && event.title) return event;
      } catch (_err) {
        // 换一个时间窗继续找
      }
    }
    return null;
  }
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
    prefetchOriginCharts(false).catch(() => {});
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
  ipcMain.handle('api:get', async (_event, pathname) => {
    const path = String(pathname || '/');
    if (currentDataMode() === 'server') {
      const original = await serveOriginalChartApi(path);
      if (original !== undefined) return original;
    }
    return compat.handleGet(path, currentEngineContext());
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
  Menu.setApplicationMenu(null);
  // 开发/排查时可以用 NETANA_DATA_DIR 指向一个临时数据目录，不碰真实数据
  dataDir = process.env.NETANA_DATA_DIR
    ? path.resolve(process.env.NETANA_DATA_DIR)
    : path.join(app.getPath('userData'), 'data');
  ensureDir(dataDir);
  ensureDefaultSources();
  migrateLegacySummaries();
  migrateRemoteHeatHistory();
  cleanupStaleFrpConfig();
  registerIpc();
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
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
  app.whenReady().then(onReady).catch((err) => {
    console.error('[network-dashboard] 启动失败:', err);
    app.quit();
  });
}

app.on('before-quit', () => {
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
