'use strict';
// ---------------------------------------------------------------------------
// 本地话题聚类与统计
// RSS 没有“热度”，这里用「跨来源数 + 出现次数 + 近期活跃」来给话题排序。
// 客户端界面与可选服务端共用这套口径。
// ---------------------------------------------------------------------------

const crypto = require('crypto');

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const SIM_THRESHOLD = 0.45;

function hashId(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 16);
}

function normalizeTitle(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, ' ')
    .replace(/[，。！？、；：""''《》〈〉【】（）()\[\]{}.,!?;:'"`~·—\-_/\\|｜]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(title) {
  const text = normalizeTitle(title);
  const tokens = new Set();
  const runs = text.match(/[\u4e00-\u9fff]+|[a-z0-9]+/g) || [];
  for (const run of runs) {
    if (/^[a-z0-9]+$/.test(run)) {
      if (run.length >= 2) tokens.add(run);
      continue;
    }
    if (run.length === 1) {
      tokens.add(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2));
  }
  return tokens;
}

function similarity(a, b) {
  if (!a || !b || !a.size || !b.size) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let inter = 0;
  for (const token of small) {
    if (large.has(token)) inter++;
  }
  if (!inter) return 0;
  if (small.size > 2 && inter < 2) return 0;
  const jaccard = inter / (a.size + b.size - inter);
  const contain = inter / small.size;
  return Math.max(jaccard, contain * 0.8);
}

function tsOf(item) {
  const time = Date.parse(item && (item.publishedAt || item.fetchedAt) || '');
  return Number.isFinite(time) ? time : 0;
}

function finalizeCluster(cluster, nowMs, sourcesById) {
  const rows = cluster.rows.slice().sort((a, b) => a.ts - b.ts);
  const items = rows.map((row) => row.item);
  const sourceIds = [];
  const seen = new Set();
  for (const item of items) {
    const id = String(item.sourceId || '');
    if (!seen.has(id)) {
      seen.add(id);
      sourceIds.push(id);
    }
  }
  const counts = new Map();
  for (const item of items) counts.set(item.title, (counts.get(item.title) || 0) + 1);
  let title = items[0].title;
  let best = 0;
  for (const [candidate, count] of counts) {
    if (count > best) {
      best = count;
      title = candidate;
    }
  }
  const firstMs = rows[0].ts;
  const lastMs = rows[rows.length - 1].ts;
  const sourceCount = sourceIds.length;
  const itemCount = items.length;
  return {
    id: 't_' + hashId(normalizeTitle(title) || title),
    title,
    itemCount,
    sourceCount,
    score: sourceCount * 100 + itemCount * 10 + (nowMs - lastMs < 6 * HOUR ? 1 : 0),
    firstAt: new Date(firstMs).toISOString(),
    latestAt: new Date(lastMs).toISOString(),
    sources: sourceIds.map((id) => ({ id, name: (sourcesById.get(id) || {}).name || id })),
    timeline: rows.map((row) => ({
      time: new Date(row.ts).toISOString(),
      title: row.item.title,
      link: row.item.link || '',
      sourceId: row.item.sourceId || '',
      sourceName: (sourcesById.get(row.item.sourceId) || {}).name || '',
    })),
  };
}

function clusterItems(items, options = {}) {
  const nowMs = options.now ? new Date(options.now).getTime() : Date.now();
  const windowMs = Number(options.windowMs) > 0 ? Number(options.windowMs) : 0;
  const minMs = windowMs ? nowMs - windowMs : -Infinity;
  const maxMs = nowMs + 5 * 60 * 1000;
  const threshold = Number.isFinite(Number(options.threshold)) ? Number(options.threshold) : SIM_THRESHOLD;

  const rows = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || !item.title) continue;
    const ts = tsOf(item);
    if (!ts || ts < minMs || ts > maxMs) continue;
    rows.push({ item, ts, tokens: tokenize(item.title) });
  }
  rows.sort((a, b) => a.ts - b.ts);

  const clusters = [];
  const index = new Map();
  for (const row of rows) {
    const candidates = new Set();
    for (const token of row.tokens) {
      const set = index.get(token);
      if (set) for (const idx of set) candidates.add(idx);
    }
    let bestIdx = -1;
    let bestScore = 0;
    for (const idx of candidates) {
      const score = similarity(row.tokens, clusters[idx].tokens);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = idx;
      }
    }
    if (bestIdx >= 0 && bestScore >= threshold) {
      clusters[bestIdx].rows.push(row);
    } else {
      const idx = clusters.length;
      clusters.push({ tokens: row.tokens, rows: [row] });
      for (const token of row.tokens) {
        if (!index.has(token)) index.set(token, new Set());
        index.get(token).add(idx);
      }
    }
  }
  return clusters.map((c) => finalizeCluster(c, nowMs, options.sourcesById || new Map()));
}

function publicSource(source) {
  return {
    id: source.id || '',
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

function buildDashboard(options = {}) {
  const list = Array.isArray(options.sources) ? options.sources : [];
  const nowDate = options.now ? new Date(options.now) : new Date();
  const nowMs = nowDate.getTime();
  const hours = Number(options.windowHours) > 0 ? Number(options.windowHours) : 24;
  const windowMs = hours * HOUR;
  const enabled = list.filter((s) => s && s.enabled !== false);
  const enabledIds = new Set(enabled.map((s) => s.id));
  const sourcesById = new Map(list.map((s) => [s.id, s]));
  const items = (Array.isArray(options.items) ? options.items : [])
    .filter((it) => it && it.title && enabledIds.has(it.sourceId))
    .sort((a, b) => tsOf(b) - tsOf(a))
    .slice(0, 3000);
  const clusters = clusterItems(items, { windowMs, now: nowDate, sourcesById });
  const topics = clusters
    .slice()
    .sort((a, b) => b.score - a.score || String(b.latestAt).localeCompare(String(a.latestAt)))
    .slice(0, 50);

  const bucketCount = Math.min(168, Math.max(1, Math.floor(Number(options.trendHours) || 24)));
  const currentHour = Math.floor(nowMs / HOUR) * HOUR;
  const startHour = currentHour - (bucketCount - 1) * HOUR;
  const buckets = [];
  const bucketIndex = new Map();
  for (let i = 0; i < bucketCount; i++) {
    const time = startHour + i * HOUR;
    buckets.push({ time: new Date(time).toISOString(), items: 0, topics: 0 });
    bucketIndex.set(time, i);
  }

  const perSource = new Map();
  for (const source of enabled) {
    perSource.set(source.id, {
      id: source.id,
      name: source.name || source.url || source.id,
      url: source.url || '',
      count: 0,
    });
  }
  let itemCount = 0;
  for (const item of items) {
    const ts = tsOf(item);
    if (!ts || ts < nowMs - windowMs || ts > nowMs + 5 * 60 * 1000) continue;
    itemCount++;
    if (perSource.has(item.sourceId)) perSource.get(item.sourceId).count++;
    const hour = Math.floor(ts / HOUR) * HOUR;
    const idx = bucketIndex.get(hour);
    if (idx !== undefined) buckets[idx].items++;
  }
  for (const cluster of clusters) {
    const ts = Date.parse(cluster.firstAt);
    const hour = Math.floor(ts / HOUR) * HOUR;
    const idx = bucketIndex.get(hour);
    if (idx !== undefined) buckets[idx].topics++;
  }

  const latestUpdate = list
    .map((s) => s.lastFetchAt)
    .filter(Boolean)
    .sort()
    .pop() || '';

  return {
    windowHours: hours,
    sources: list.map(publicSource),
    stats: {
      sourcesTotal: list.length,
      sourcesEnabled: enabled.length,
      windowHours: hours,
      items: itemCount,
      topics: clusters.length,
      latestUpdate,
    },
    topics,
    trend: buckets,
    sourceStats: [...perSource.values()].sort(
      (a, b) => b.count - a.count || String(a.name).localeCompare(String(b.name))
    ),
  };
}

function buildEvents(options = {}) {
  const list = Array.isArray(options.sources) ? options.sources : [];
  const enabled = list.filter((s) => s && s.enabled !== false);
  const enabledIds = new Set(enabled.map((s) => s.id));
  const sourcesById = new Map(list.map((s) => [s.id, s]));
  const items = (Array.isArray(options.items) ? options.items : [])
    .filter((it) => it && it.title && enabledIds.has(it.sourceId))
    .sort((a, b) => tsOf(b) - tsOf(a))
    .slice(0, 3000);
  const days = Number(options.days) > 0 ? Number(options.days) : 7;
  const clusters = clusterItems(items, {
    windowMs: days * DAY,
    now: options.now ? new Date(options.now) : new Date(),
    sourcesById,
  });
  const events = clusters
    .slice()
    .sort((a, b) => String(b.latestAt).localeCompare(String(a.latestAt)))
    .slice(0, Number(options.limit) || 200);
  return { windowDays: days, events };
}

module.exports = {
  buildDashboard,
  buildEvents,
  clusterItems,
  tokenize,
  similarity,
  normalizeTitle,
  publicSource,
};
