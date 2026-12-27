'use strict';
// ---------------------------------------------------------------------------
// network-dashboard 服务器模式参考服务器
// 只依赖 Node 内置模块：按 sources.json 拉取 RSS/Atom，持续保存快照历史，
// 提供 /api/v1/meta、/api/v1/sources、/api/v1/sources/:id/snapshots 等接口。
// 默认只监听本机，令牌可选；对公网使用时应放在 HTTPS 反向代理之后并设置 TOKEN。
//
// 运行：TOKEN=你的令牌 node server.js
// 环境变量：PORT（默认 8787）、HOST（默认 127.0.0.1）、TOKEN、
// RETENTION_HOURS（默认 24，最小 24）、REFRESH_MINUTES（默认 30），
// 以及可选的 SOURCES_FILE / STATUS_FILE / SNAPSHOTS_FILE / SERVER_NAME。
// ---------------------------------------------------------------------------
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { exec, execFile } = require('child_process');
const { fetchFeed } = require('../lib/rss');

const DIR = __dirname;
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const TOKEN = String(process.env.TOKEN || '').trim();
// 内部私有能力：对外只支持 RSS/Atom。部署者自己已有爬虫脚本时，可在服务器
// 环境里显式设置 INTERNAL_CRAWLER_SOURCES=1，继续加载 sources.json 里的
// type:"crawler" 来源，或通过 type:"origin" 复用原版 origin/collect.py 的采集函数。
// 默认关闭，公开界面、示例配置和文档都只保留 RSS。
const INTERNAL_CRAWLER_SOURCES = process.env.INTERNAL_CRAWLER_SOURCES === '1';
const ORIGIN_DIR = process.env.ORIGIN_DIR || path.resolve(DIR, '..', '..', 'origin');
const ORIGIN_PYTHON = process.env.ORIGIN_PYTHON || process.env.PYTHON
  || (process.platform === 'win32' ? 'python' : 'python3');
const ORIGIN_BRIDGE = path.join(DIR, 'origin-bridge.py');
const ORIGIN_SOURCE_NAMES = {
  baidu: '百度热搜',
  weibo: '微博热搜',
  toutiao: '今日头条',
  bilibili: '哔哩哔哩',
  ifeng: '凤凰网',
  tencent: '腾讯新闻',
  douyin: '抖音',
  kuaishou: '快手',
  hupu: '虎扑',
};
const REFRESH_MINUTES = Math.max(5, Number(process.env.REFRESH_MINUTES || 30));
const RETENTION_HOURS = Math.max(24, Number(process.env.RETENTION_HOURS || 720));
const MAX_ITEMS_PER_SNAPSHOT = 500;
const SOURCES_FILE = process.env.SOURCES_FILE || path.join(DIR, 'sources.json');
const STATUS_FILE = process.env.STATUS_FILE || path.join(DIR, 'status.json');
const SNAPSHOTS_FILE = process.env.SNAPSHOTS_FILE || path.join(DIR, 'snapshots.json');
const SERVER_NAME = String(process.env.SERVER_NAME || 'network-dashboard 参考服务器').trim();

function readJson(file, fallback) {
  try {
    // 用户用记事本等工具编辑过的 JSON 可能带 UTF-8 BOM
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

function ensureSourcesFile() {
  if (fs.existsSync(SOURCES_FILE)) return;
  const example = path.join(DIR, 'sources.example.json');
  try {
    if (fs.existsSync(example)) {
      fs.copyFileSync(example, SOURCES_FILE);
    } else {
      writeJson(SOURCES_FILE, { refreshMinutes: REFRESH_MINUTES, sources: [] });
    }
  } catch (err) {
    console.warn('[warn] 创建 sources.json 失败：', err && err.message);
  }
}

function loadSourcesDoc() {
  const doc = readJson(SOURCES_FILE, { refreshMinutes: REFRESH_MINUTES, sources: [] });
  const fallbackInterval = Math.max(5, Number(doc && doc.refreshMinutes) || REFRESH_MINUTES);
  const baseDir = path.dirname(path.resolve(SOURCES_FILE));
  const raw = Array.isArray(doc && doc.sources) ? doc.sources : [];
  const sources = [];
  for (const s of raw) {
    if (!s || typeof s !== 'object') continue;
    const type = String(s.type || 'rss').trim().toLowerCase();
    if (type !== 'rss' && type !== 'crawler' && type !== 'origin') continue;
    if (type !== 'rss' && !INTERNAL_CRAWLER_SOURCES) continue;
    const intervalMinutes = Math.max(5, Number(s.intervalMinutes || fallbackInterval));
    if (type === 'rss') {
      const url = String(s.url || '').trim();
      if (!url) continue;
      const id = String(
        s.id || crypto.createHash('sha1').update(url).digest('hex').slice(0, 12)
      );
      sources.push({
        id,
        name: String(s.name || url).trim(),
        type,
        url,
        enabled: s.enabled !== false,
        intervalMinutes,
      });
      continue;
    }
    if (type === 'origin') {
      const originSource = String(s.originSource || s.source || '').trim().toLowerCase();
      if (!/^[a-z0-9_-]+$/.test(originSource)) continue;
      const id = String(s.id || `origin-${originSource}`);
      sources.push({
        id,
        name: String(s.name || ORIGIN_SOURCE_NAMES[originSource] || originSource).trim(),
        type,
        originSource,
        url: '',
        enabled: s.enabled !== false,
        intervalMinutes,
        limit: Number.isFinite(Number(s.limit)) && Number(s.limit) > 0
          ? Math.max(1, Math.min(500, Math.floor(Number(s.limit))))
          : null,
        timeoutSeconds: Math.max(10, Math.min(600, Number(s.timeoutSeconds) || 180)),
      });
      continue;
    }

    let command;
    if (Array.isArray(s.command)) {
      const tokens = s.command.map((part) => String(part === undefined || part === null ? '' : part).trim())
        .filter(Boolean);
      if (!tokens.length) continue;
      command = tokens;
    } else if (typeof s.command === 'string' && s.command.trim()) {
      command = s.command.trim();
    } else {
      continue;
    }
    const env = {};
    if (s.env && typeof s.env === 'object' && !Array.isArray(s.env)) {
      for (const [key, value] of Object.entries(s.env)) {
        if (!key || value === null || value === undefined) continue;
        env[String(key)] = String(value);
      }
    }
    const cwd = s.cwd ? path.resolve(baseDir, String(s.cwd)) : baseDir;
    const timeoutSeconds = Math.max(5, Math.min(600, Number(s.timeoutSeconds) || 60));
    // 没写 id 时按命令 + 环境生成；显式 id 更稳定，改命令或换环境还可能改变历史归属。
    const id = String(
      s.id || crypto
        .createHash('sha1')
        .update(JSON.stringify({ type, command, env }))
        .digest('hex')
        .slice(0, 12)
    );
    sources.push({
      id,
      name: String(s.name || id).trim(),
      type,
      url: '',
      enabled: s.enabled !== false,
      intervalMinutes,
      command,
      cwd,
      env,
      timeoutSeconds,
    });
  }
  return { refreshMinutes: fallbackInterval, sources };
}

function loadStatus() {
  const doc = readJson(STATUS_FILE, {});
  return {
    updatedAt: String((doc && doc.updatedAt) || ''),
    sources: doc && doc.sources && typeof doc.sources === 'object' ? doc.sources : {},
  };
}

function saveStatus(statusDoc) {
  try {
    writeJson(STATUS_FILE, statusDoc);
  } catch (err) {
    console.warn('[warn] 写 status.json 失败：', err && err.message);
  }
}

function loadHistoryDoc() {
  const doc = readJson(SNAPSHOTS_FILE, { histories: {} });
  return {
    histories: doc && doc.histories && typeof doc.histories === 'object' ? doc.histories : {},
  };
}

function saveHistoryDoc(doc) {
  writeJson(SNAPSHOTS_FILE, { histories: doc.histories || {} });
}

function ensureHistory(histories, sourceId) {
  let changed = false;
  let history = histories[sourceId];
  if (!history || typeof history !== 'object') {
    history = {};
    histories[sourceId] = history;
    changed = true;
  }
  if (!history.history_id || typeof history.history_id !== 'string') {
    history.history_id = crypto.randomUUID();
    changed = true;
  }
  if (!Array.isArray(history.snapshots)) {
    history.snapshots = [];
    changed = true;
  }
  const valid = history.snapshots
    .filter((snap) => snap && Number.isFinite(Number(snap.seq)) && snap.seq > 0)
    .sort((a, b) => Number(a.seq) - Number(b.seq));
  if (valid.length !== history.snapshots.length
      || valid.some((snap, index) => snap !== history.snapshots[index])) {
    history.snapshots = valid;
    changed = true;
  }
  let latestSeq = 0;
  for (const snap of history.snapshots) latestSeq = Math.max(latestSeq, Number(snap.seq) || 0);
  if (!Number.isFinite(Number(history.last_seq)) || Number(history.last_seq) < latestSeq) {
    history.last_seq = latestSeq;
    changed = true;
  }
  return { history, changed };
}

function pruneHistory(history, nowMs) {
  if (!Array.isArray(history.snapshots) || !history.snapshots.length) return false;
  const cutoff = nowMs - RETENTION_HOURS * 3600 * 1000;
  const before = history.snapshots;
  let kept = before.filter((snap) => {
    const time = Date.parse(String((snap && snap.snapshot_at) || ''));
    return Number.isFinite(time) && time >= cutoff;
  });
  // 即使超过保留期，也至少保留最新一条，避免客户端拿到空范围。
  if (!kept.length) kept = [before[before.length - 1]];
  if (kept.length !== before.length) {
    history.snapshots = kept;
    return true;
  }
  return false;
}

function historyBounds(history) {
  const snapshots = history.snapshots || [];
  const oldestSeq = snapshots.length ? Number(snapshots[0].seq) || 0 : 0;
  const latestSeq = Number(history.last_seq) || (snapshots.length
    ? Number(snapshots[snapshots.length - 1].seq) || 0
    : 0);
  const latestSnapshotAt = snapshots.length
    ? String(snapshots[snapshots.length - 1].snapshot_at || '')
    : '';
  return { oldestSeq, latestSeq, latestSnapshotAt };
}

function ensureHistoriesForSources(sources) {
  const doc = loadHistoryDoc();
  let changed = false;
  for (const source of sources) {
    const ensured = ensureHistory(doc.histories, source.id);
    if (ensured.changed) changed = true;
    if (pruneHistory(ensured.history, Date.now())) changed = true;
  }
  if (changed) saveHistoryDoc(doc);
  return doc;
}

let fetching = false;

async function refreshDue(force) {
  if (fetching) return;
  fetching = true;
  try {
    const config = loadSourcesDoc();
    const statusDoc = loadStatus();
    const now = Date.now();
    for (const source of config.sources) {
      if (!source.enabled) continue;
      const status = statusDoc.sources[source.id] || {};
      const last = Date.parse(status.lastFetchAt || '') || 0;
      if (!force && last && now - last < source.intervalMinutes * 60000) continue;
      await fetchOne(source, statusDoc);
    }
  } finally {
    fetching = false;
  }
}

function runSourceCommand(command, source, timeoutSeconds, label) {
  return new Promise((resolve, reject) => {
    const timeout = Math.max(5, Number(timeoutSeconds) || 60);
    const options = {
      cwd: source.cwd || DIR,
      env: { ...process.env, ...(source.env || {}) },
      timeout: timeout * 1000,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
      windowsHide: true,
    };
    const done = (err, stdout, stderr) => {
      if (!err) {
        const stderrText = String(stderr || '').trim();
        if (stderrText) {
          console.log(`[${label}] ${source.name}: ${stderrText.slice(0, 2000)}`);
        }
        resolve(String(stdout || ''));
        return;
      }
      const stderrText = String(stderr || '').trim().slice(0, 500);
      const base = err.killed
        ? `来源命令超时（${timeout} 秒）`
        : String(err.message || '来源命令失败').slice(0, 300);
      reject(new Error(stderrText ? `${base}：${stderrText}` : base));
    };
    try {
      if (Array.isArray(command)) {
        execFile(command[0], command.slice(1), options, done);
      } else {
        exec(String(command), options, done);
      }
    } catch (err) {
      reject(err);
    }
  });
}

function runCrawlerCommand(source) {
  return runSourceCommand(source.command, source, Number(source.timeoutSeconds) || 60, 'crawler');
}

function runOriginCollector(source) {
  const args = [
    ORIGIN_BRIDGE,
    '--source', source.originSource,
    '--origin-dir', ORIGIN_DIR,
  ];
  if (source.limit) args.push('--limit', String(source.limit));
  const command = [ORIGIN_PYTHON, ...args];
  return runSourceCommand(
    command,
    { ...source, cwd: DIR, env: {} },
    Number(source.timeoutSeconds) || 180,
    'origin'
  );
}

function parseCrawlerOutput(stdout) {
  const text = String(stdout || '').replace(/^\uFEFF/, '').trim();
  if (!text) throw new Error('爬虫没有输出 JSON');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_err) {
    throw new Error('爬虫输出不是有效的 JSON');
  }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.items)) return parsed.items;
  throw new Error('爬虫输出必须为 JSON 数组或 { "items": [...] }');
}

function normalizeSnapshotItems(source, rawItems) {
  const items = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const title = String(raw.title === undefined || raw.title === null ? '' : raw.title)
      .trim()
      .slice(0, 500);
    if (!title) continue;
    const rawLink = raw.url !== undefined ? raw.url : raw.link;
    let url = '';
    if (rawLink) {
      try {
        const parsed = new URL(String(rawLink).trim());
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') url = parsed.toString();
      } catch (_err) { /* 无效链接按空处理，不让整批来源失败 */ }
    }
    const rawId = raw.id !== undefined && raw.id !== null && String(raw.id).trim()
      ? String(raw.id).trim().slice(0, 300)
      : (url || title);
    const id = crypto.createHash('sha1').update(`${source.id}|${rawId}`).digest('hex');
    const rawPublished = raw.published_at !== undefined ? raw.published_at : raw.publishedAt;
    const publishedMs = Date.parse(String(rawPublished || ''));
    const publishedAt = Number.isFinite(publishedMs) ? new Date(publishedMs).toISOString() : '';
    const rawRank = Number(raw.rank);
    const rank = Number.isFinite(rawRank) && rawRank > 0
      ? Math.floor(rawRank)
      : items.length + 1;
    let heat = null;
    if (raw.heat !== null && raw.heat !== undefined && String(raw.heat).trim() !== '') {
      const value = Number(raw.heat);
      if (Number.isFinite(value)) heat = value;
    }
    const summary = String(raw.summary || '').slice(0, 4000);
    items.push({
      id,
      title,
      url,
      published_at: publishedAt,
      rank,
      heat,
      summary,
    });
    if (items.length >= MAX_ITEMS_PER_SNAPSHOT) break;
  }
  return items;
}

async function fetchSourceItems(source) {
  if (source.type === 'origin') {
    const stdout = await runOriginCollector(source);
    return parseCrawlerOutput(stdout);
  }
  if (source.type === 'crawler') {
    const stdout = await runCrawlerCommand(source);
    return parseCrawlerOutput(stdout);
  }
  const feed = await fetchFeed(source.url, { fetchedAt: new Date().toISOString() });
  return (feed.items || []).map((item) => ({
    id: item.link || item.title,
    title: item.title,
    url: item.link,
    published_at: item.publishedAt,
    summary: item.summary,
  }));
}

async function fetchOne(source, statusDoc) {
  try {
    const rawItems = await fetchSourceItems(source);
    if (!Array.isArray(rawItems)) throw new Error('来源返回的条目格式不正确');
    const items = normalizeSnapshotItems(source, rawItems);
    // 与 RSS 拉取和 origin 的采集口径一致：一条可用条目都没有时算失败，不生成空快照。
    if (!items.length) throw new Error('来源没有返回可用条目');
    const historyDoc = loadHistoryDoc();
    const ensured = ensureHistory(historyDoc.histories, source.id);
    const history = ensured.history;
    const seq = Math.max(Number(history.last_seq) || 0, 0) + 1;
    const previousAt = history.snapshots.length
      ? Date.parse(String(history.snapshots[history.snapshots.length - 1].snapshot_at || '')) || 0
      : 0;
    let atMs = Date.now();
    if (previousAt && atMs <= previousAt) atMs = previousAt + 1;
    const snapshotAt = new Date(atMs).toISOString();
    history.snapshots.push({ seq, snapshot_at: snapshotAt, items });
    history.last_seq = seq;
    pruneHistory(history, Date.now());
    saveHistoryDoc(historyDoc);
    statusDoc.sources[source.id] = {
      lastFetchAt: new Date().toISOString(),
      lastStatus: 'ok',
      lastError: '',
      lastCount: items.length,
      lastSnapshotAt: snapshotAt,
    };
    statusDoc.updatedAt = new Date().toISOString();
    console.log(`[ok] ${source.name}: ${items.length} 条（seq ${seq}）`);
  } catch (err) {
    const message = String((err && err.message) || err).slice(0, 300);
    statusDoc.sources[source.id] = {
      ...(statusDoc.sources[source.id] || {}),
      lastFetchAt: new Date().toISOString(),
      lastStatus: 'error',
      lastError: message,
    };
    console.error(`[fail] ${source.name}: ${message}`);
  }
  saveStatus(statusDoc);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function authorized(req) {
  if (!TOKEN) return true;
  const header = String(req.headers.authorization || '');
  const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return safeEqual(given, TOKEN);
}

function sendV1Error(res, status, code, message) {
  sendJson(res, status, { ok: false, error: { code, message: String(message || '') } });
}

function v1Meta() {
  return {
    ok: true,
    protocol: 1,
    server: {
      name: SERVER_NAME,
      version: String(require('../package.json').version || '1.0.0'),
      time: new Date().toISOString(),
    },
    capabilities: ['sources', 'snapshots', 'snapshot-history', 'snapshot-window'],
    retention_hours: RETENTION_HOURS,
  };
}

function sourceApiPayload(source, statusDoc, histories) {
  const history = histories[source.id] || { history_id: '', last_seq: 0, snapshots: [] };
  const status = statusDoc.sources[source.id] || {};
  const bounds = historyBounds(history);
  return {
    id: source.id,
    name: source.name,
    type: source.type,
    enabled: source.enabled,
    interval_minutes: source.intervalMinutes,
    history_id: history.history_id,
    oldest_seq: bounds.oldestSeq,
    latest_seq: bounds.latestSeq,
    latest_snapshot_at: bounds.latestSnapshotAt,
    status: status.lastStatus || (history.snapshots.length ? 'ok' : 'idle'),
    last_error: status.lastError || '',
  };
}

function v1Sources() {
  const config = loadSourcesDoc();
  const statusDoc = loadStatus();
  const historyDoc = ensureHistoriesForSources(config.sources);
  const sources = config.sources.map((source) => sourceApiPayload(source, statusDoc, historyDoc.histories));
  return { ok: true, sources };
}

function parseIntegerParam(raw, fallback, min, max) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) return null;
  return value;
}

function v1Snapshots(sourceId, query) {
  const config = loadSourcesDoc();
  const source = config.sources.find((item) => item.id === sourceId);
  if (!source) {
    return { error: { status: 404, code: 'not_found', message: '数据源不存在' } };
  }
  const afterSeq = parseIntegerParam(query.get('after_seq'), 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = parseIntegerParam(query.get('limit'), 100, 1, 200);
  const itemLimit = parseIntegerParam(query.get('item_limit'), 500, 1, 500);
  if (afterSeq === null || limit === null || itemLimit === null) {
    return { error: { status: 400, code: 'bad_request', message: 'after_seq / limit / item_limit 参数不正确' } };
  }
  const sinceRaw = query.get('since');
  const untilRaw = query.get('until');
  const sinceMs = sinceRaw ? Date.parse(sinceRaw) : null;
  const untilMs = untilRaw ? Date.parse(untilRaw) : null;
  if ((sinceRaw && !Number.isFinite(sinceMs)) || (untilRaw && !Number.isFinite(untilMs))) {
    return { error: { status: 400, code: 'bad_request', message: 'since / until 不是有效时间' } };
  }
  const historyDoc = ensureHistoriesForSources(config.sources);
  const ensured = ensureHistory(historyDoc.histories, source.id);
  const history = ensured.history;
  const pruned = pruneHistory(history, Date.now());
  if (pruned || ensured.changed) saveHistoryDoc(historyDoc);
  const bounds = historyBounds(history);
  const candidates = history.snapshots.filter((snap) => {
    if (Number(snap.seq) <= afterSeq) return false;
    if (sinceMs === null && untilMs === null) return true;
    const at = Date.parse(String(snap.snapshot_at || ''));
    if (!Number.isFinite(at)) return false;
    if (sinceMs !== null && at < sinceMs) return false;
    if (untilMs !== null && at > untilMs) return false;
    return true;
  });
  const gap = afterSeq > 0 && bounds.oldestSeq > 0 && afterSeq + 1 < bounds.oldestSeq;
  const page = candidates.slice(0, limit);
  const snapshots = page.map((snap) => ({
    seq: Number(snap.seq),
    snapshot_at: String(snap.snapshot_at || ''),
    items: Array.isArray(snap.items) ? snap.items.slice(0, itemLimit) : [],
  }));
  return {
    ok: true,
    source: { id: source.id, name: source.name },
    history_id: history.history_id,
    oldest_seq: bounds.oldestSeq,
    latest_seq: bounds.latestSeq,
    snapshots,
    next_after_seq: snapshots.length ? snapshots[snapshots.length - 1].seq : afterSeq,
    has_more: candidates.length > page.length,
    gap,
  };
}

function v1Snapshot(sourceId, limit) {
  const config = loadSourcesDoc();
  const source = config.sources.find((item) => item.id === sourceId);
  if (!source) {
    return { error: { status: 404, code: 'not_found', message: '数据源不存在' } };
  }
  const historyDoc = ensureHistoriesForSources(config.sources);
  const ensured = ensureHistory(historyDoc.histories, source.id);
  const history = ensured.history;
  if (!history.snapshots.length) {
    return { error: { status: 404, code: 'snapshot_not_found', message: '该数据源还没有快照' } };
  }
  const latest = history.snapshots[history.snapshots.length - 1];
  const max = Math.max(1, Math.min(500, Number(limit) || 100));
  return {
    ok: true,
    source: { id: source.id, name: source.name },
    history_id: history.history_id,
    seq: Number(latest.seq),
    snapshot_at: String(latest.snapshot_at || ''),
    items: Array.isArray(latest.items) ? latest.items.slice(0, max) : [],
  };
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (_err) {
    sendJson(res, 400, { ok: false, error: '请求地址不正确' });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/health') {
    sendJson(res, 200, { ok: true, now: new Date().toISOString() });
    return;
  }
  if (url.pathname.startsWith('/api/v1/')) {
    if (req.method !== 'GET') {
      sendV1Error(res, 405, 'method_not_allowed', '只支持 GET');
      return;
    }
    if (!authorized(req)) {
      sendV1Error(res, 401, 'unauthorized', '令牌无效');
      return;
    }
    const clientProtocol = req.headers['x-client-protocol'];
    if (clientProtocol !== undefined && Number(clientProtocol) !== 1) {
      sendV1Error(res, 426, 'unsupported_protocol', '当前只支持 protocol 1');
      return;
    }
    if (url.pathname === '/api/v1/meta') {
      sendJson(res, 200, v1Meta());
      return;
    }
    if (url.pathname === '/api/v1/sources') {
      sendJson(res, 200, v1Sources());
      return;
    }
    const historyMatch = /^\/api\/v1\/sources\/([^/]+)\/snapshots$/.exec(url.pathname);
    if (historyMatch) {
      let sourceId;
      try {
        sourceId = decodeURIComponent(historyMatch[1]);
      } catch (_err) {
        sendV1Error(res, 400, 'bad_request', '数据源标识不正确');
        return;
      }
      const payload = v1Snapshots(sourceId, url.searchParams);
      if (payload.error) {
        sendV1Error(res, payload.error.status, payload.error.code, payload.error.message);
        return;
      }
      sendJson(res, 200, payload);
      return;
    }
    const snapshotMatch = /^\/api\/v1\/sources\/([^/]+)\/snapshot$/.exec(url.pathname);
    if (snapshotMatch) {
      let sourceId;
      try {
        sourceId = decodeURIComponent(snapshotMatch[1]);
      } catch (_err) {
        sendV1Error(res, 400, 'bad_request', '数据源标识不正确');
        return;
      }
      const payload = v1Snapshot(sourceId, url.searchParams.get('limit'));
      if (payload.error) {
        sendV1Error(res, payload.error.status, payload.error.code, payload.error.message);
        return;
      }
      sendJson(res, 200, payload);
      return;
    }
    sendV1Error(res, 404, 'not_found', '未知接口');
    return;
  }
  sendJson(res, 404, { ok: false, error: '未知接口' });
});

ensureSourcesFile();
ensureHistoriesForSources(loadSourcesDoc().sources);
refreshDue(false).catch(() => {});
setInterval(() => {
  refreshDue(false).catch(() => {});
}, 60000);

server.listen(PORT, HOST, () => {
  console.log(`[server] 监听 http://${HOST}:${PORT}`);
  console.log(`[server] 数据源配置：${SOURCES_FILE}`);
  console.log(`[server] 快照历史：${SNAPSHOTS_FILE}（保留至少 ${RETENTION_HOURS} 小时）`);
  console.log('[server] 接口：/api/v1/meta、/api/v1/sources、/api/v1/sources/:id/snapshots、/api/v1/sources/:id/snapshot');
  console.log(
    TOKEN
      ? '[server] 已启用 Bearer 令牌校验'
      : '[server] 未设置 TOKEN（建议设置 TOKEN 后再暴露到公网）'
  );
});
