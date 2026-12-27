'use strict';
// ---------------------------------------------------------------------------
// 本地 RSS 数据 → 「原版界面」所需接口形状的兼容层。
//
// 原版网络看板（network-ana-desktop）的 renderer 是按 /api/dashboard、
// /api/events 等接口写死的；这里用本地 RSS 数据算出同名接口需要的字段，
// 不连服务器、不落数据库。RSS 没有平台热度，热度统一用
// 「跨来源数 + 出现次数 + 近期活跃」派生的本地指数，界面只把它当排序依据。
// ---------------------------------------------------------------------------
const { clusterItems, tokenize, normalizeTitle } = require('./topics');
const eventEngine = require('./event-engine');

const HOUR = 3600 * 1000;
const DASHBOARD_WINDOW_HOURS = 24;
const SERVER_DASHBOARD_WINDOW_HOURS = 24;
const TREND_HOURS = 24;
// 本地 RSS 的条目稀疏：把趋势拉长到 7 天，并用 6 小时桶保留日内分布，
// 避免 24h 小时桶里只剩一个尖峰/孤点。服务器模式的趋势仍按原版 24h、小时桶。
const LOCAL_TREND_DAYS = 7;
const LOCAL_TREND_BUCKET_HOURS = 6;

// 与原版 analyzer.py 的英文停用词保持一致；英文标题按词计数，但 the/is/at 这类词不应占据高频榜。
const ENGLISH_STOPWORDS = new Set(`
the a an and or of to in on at for with is are was were be been being this that these
those it its as by from not no you your we our they them he she his her i me my do does
did have has had will would can could should may might must about into over after before
more most other some such than then there their what which who whom when where why how
all any both each few nor only own same so too very just also
isn aren wasn weren don doesn didn won wouldn couldn shouldn hasn haven hadn mustn needn
`.trim().split(/\s+/));

function parseMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const t = Date.parse(String(value || ''));
  return Number.isFinite(t) ? t : 0;
}

function fmtLocal(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function clampInt(value, min, max, fallback) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function sourceCodes(sources) {
  const list = (Array.isArray(sources) ? sources : []).filter((s) => s && s.enabled !== false);
  const codeById = new Map();
  const codeToSource = new Map();
  const used = new Map();
  for (const s of list) {
    const id = String(s.id || '');
    if (!id) continue;
    const label = String(s.name || s.url || id).trim() || id;
    const n = used.get(label) || 0;
    used.set(label, n + 1);
    const code = n === 0 ? label : `${label} #${n + 1}`;
    codeById.set(id, code);
    codeToSource.set(code, s);
  }
  return { list, codeById, codeToSource };
}

function prepare(ctx) {
  const now = ctx && ctx.now ? new Date(ctx.now) : new Date();
  const nowMs = Number.isFinite(now.getTime()) ? now.getTime() : Date.now();
  const src = sourceCodes(ctx && ctx.sources);
  const items = [];
  for (const raw of (ctx && ctx.items) || []) {
    if (!raw) continue;
    const code = src.codeById.get(raw.sourceId);
    if (!code) continue;
    const published = parseMs(raw.publishedAt);
    const fetched = parseMs(raw.fetchedAt);
    const seen = parseMs(raw.lastSeenAt) || fetched;
    const time = published || fetched;
    if (!time) continue;
    items.push({
      ...raw,
      _code: code,
      _published: published,
      _fetched: fetched,
      _seen: seen,
      _time: time,
    });
  }
  return {
    now,
    nowMs,
    mode: ctx && ctx.dataMode === 'server' ? 'server' : 'local',
    sources: src.list,
    codeById: src.codeById,
    codeToSource: src.codeToSource,
    items,
  };
}

function itemsForCode(prep, code) {
  return prep.items.filter((it) => it._code === code);
}

// 服务器模式的本地缓存会保留 30 天。看板 / 词频 / 榜单的默认视图只需要最近一天；
// 先在原始条目上裁到 24 小时，再构建趋势、词频和看板，避免每次刷新扫描整月历史。
// 累计概览仍然从完整数据独立计算，不改变指标口径。
function serverWindowContext(ctx, hours = SERVER_DASHBOARD_WINDOW_HOURS) {
  if (!ctx || ctx.dataMode !== 'server' || !Array.isArray(ctx.items)) return ctx;
  const now = ctx.now ? new Date(ctx.now) : new Date();
  const nowMs = Number.isFinite(now.getTime()) ? now.getTime() : Date.now();
  const since = nowMs - hours * HOUR - 5 * 60 * 1000;
  const items = ctx.items.filter((item) => {
    if (!item) return false;
    const seen = parseMs(item.lastSeenAt) || parseMs(item.fetchedAt) || parseMs(item.firstSeenAt);
    return seen >= since;
  });
  return { ...ctx, items };
}

function overviewForRawContext(ctx, code) {
  const src = sourceCodes(ctx && ctx.sources);
  const fetchedSet = new Set();
  const codesSeen = new Set();
  const latestByCode = new Map();
  let rows = 0;
  for (const raw of (ctx && ctx.items) || []) {
    if (!raw) continue;
    const itemCode = src.codeById.get(raw.sourceId);
    if (!itemCode) continue;
    const published = parseMs(raw.publishedAt);
    const fetched = parseMs(raw.fetchedAt);
    if (!(published || fetched)) continue;
    rows += 1;
    codesSeen.add(itemCode);
    if (fetched) {
      fetchedSet.add(fetched);
      const current = latestByCode.get(itemCode);
      if (!current || fetched > current.at) latestByCode.set(itemCode, { at: fetched, count: 1 });
      else if (fetched === current.at) current.count += 1;
    }
  }
  let latestCount = 0;
  const addCount = (sourceCode) => {
    const source = src.codeToSource.get(sourceCode);
    const stored = Number(source && source.lastCount);
    if (Number.isFinite(stored) && stored > 0) latestCount += stored;
    else {
      const current = latestByCode.get(sourceCode);
      latestCount += current ? current.count : 0;
    }
  };
  if (code) addCount(code);
  else {
    for (const source of src.list) {
      const sourceCode = src.codeById.get(source.id);
      if (sourceCode) addCount(sourceCode);
    }
  }
  return {
    latest_count: latestCount,
    rows,
    batches: fetchedSet.size,
    sources: codesSeen.size,
  };
}

function recentFor(items, nowMs, hours) {
  const span = Number(hours) > 0 ? Number(hours) : DASHBOARD_WINDOW_HOURS;
  const to = nowMs + 5 * 60 * 1000;
  const from = nowMs - span * HOUR;
  return items.filter((it) => it._time >= from && it._time <= to);
}

// 24 小时内有内容用 24 小时，没有就退回全部（慢更新的订阅源不至于整页空白）
function effectiveForSource(prep, code) {
  const items = itemsForCode(prep, code);
  const recent = recentFor(items, prep.nowMs, DASHBOARD_WINDOW_HOURS);
  return recent.length ? recent : items;
}

// 本地 RSS：当前这一批 feed 里的条目。lastSeenAt 相同的那一组就是最近一次成功拉取时
// 仍留在 feed 里的条目；老文章不会因为发布时间早于 24 小时就被榜单藏掉。
function latestFeedItems(prep, code) {
  const items = itemsForCode(prep, code);
  let latest = 0;
  for (const it of items) {
    if (it._seen > latest) latest = it._seen;
  }
  if (!latest) return effectiveForSource(prep, code);
  const current = items.filter((it) => it._seen === latest);
  return current.length ? current : effectiveForSource(prep, code);
}

function effectiveAll(prep) {
  const groups = new Map();
  for (const s of prep.sources) {
    const code = prep.codeById.get(s.id);
    if (code) groups.set(code, []);
  }
  for (const it of prep.items) {
    if (!groups.has(it._code)) groups.set(it._code, []);
    groups.get(it._code).push(it);
  }
  const out = [];
  for (const [code, arr] of groups.entries()) {
    const source = prep.codeToSource.get(code);
    if (source && !isCrawlerSource(source)) {
      out.push(...latestFeedItems(prep, code));
      continue;
    }
    const recent = recentFor(arr, prep.nowMs, DASHBOARD_WINDOW_HOURS);
    out.push(...(recent.length ? recent : arr));
  }
  return out;
}

function clustersFor(prep, items, windowMs) {
  if (!items.length) return [];
  const byId = new Map();
  for (const s of prep.sources) {
    byId.set(s.id, { ...s, name: prep.codeById.get(s.id) });
  }
  const clusters = clusterItems(items, {
    windowMs: windowMs || 0,
    now: prep.now,
    sourcesById: byId,
  });
  for (const cluster of clusters) {
    cluster.sources = (cluster.sources || []).map((s) => ({
      id: s.id,
      name: prep.codeById.get(s.id) || s.name,
    }));
    for (const tl of cluster.timeline || []) {
      tl.sourceName = prep.codeById.get(tl.sourceId) || tl.sourceName || '';
    }
  }
  return clusters;
}

function boardRows(prep, clusters, limit) {
  if (!clusters.length) return [];
  const maxScore = Math.max(1, ...clusters.map((c) => Number(c.score) || 0));
  const rows = clusters.map((cluster) => {
    const timeline = (cluster.timeline || []).slice().sort((a, b) => parseMs(b.time) - parseMs(a.time));
    const rep = timeline[0] || {};
    const sources = (cluster.sources || []).map((s) => s.name).filter(Boolean);
    return {
      title: cluster.title || '',
      url: rep.link || '',
      source: rep.sourceName || sources[0] || '',
      source_label: rep.sourceName || sources[0] || '',
      rel_heat: Math.round((100 * (Number(cluster.score) || 0)) / maxScore),
      heat: Number(cluster.score) || 0,
      sources,
      platform_count: sources.length,
      _score: Number(cluster.score) || 0,
    };
  });
  rows.sort((a, b) => b._score - a._score || b.rel_heat - a.rel_heat);
  return rows.slice(0, Math.max(1, limit)).map(({ _score, ...row }) => row);
}

function isCrawlerSource(source) {
  return !!(source && (source.serverType === 'crawler' || source.serverType === 'origin'));
}

// crawler/origin 来源的完整快照本身就是一批榜单；单源视图只展示最新一批非空快照。
function latestSnapshotItems(prep, code) {
  const items = itemsForCode(prep, code);
  if (!items.length) return [];
  let latest = 0;
  for (const it of items) {
    if (it._fetched > latest) latest = it._fetched;
  }
  return latest ? items.filter((it) => it._fetched === latest) : items;
}

function rawHeatOf(item) {
  if (item.heat === null || item.heat === undefined || String(item.heat).trim() === '') return null;
  const value = Number(item.heat);
  return Number.isFinite(value) ? value : null;
}

function hotlistForSource(prep, code, limit) {
  const source = prep.codeToSource.get(code);
  const crawler = isCrawlerSource(source);
  const items = (crawler ? latestSnapshotItems(prep, code) : latestFeedItems(prep, code))
    .slice()
    .sort(crawler
      ? (a, b) => (Number(a.rank) || 999999) - (Number(b.rank) || 999999)
        || (b._fetched - a._fetched)
      : (a, b) => b._time - a._time);
  const lastFetch = parseMs(source && source.lastFetchAt);
  const seen = new Set();
  const rows = [];
  for (const it of items) {
    const key = it.link || it.title;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const idx = rows.length;
    const rawHeat = crawler ? rawHeatOf(it) : null;
    rows.push({
      rank: crawler && Number(it.rank) > 0 ? Math.floor(Number(it.rank)) : idx + 1,
      title: it.title || '',
      url: it.link || '',
      heat: crawler && rawHeat !== null ? rawHeat : Math.max(100, 1000 - idx * 10),
      source: code,
      fetched_at: fmtLocal(it._fetched || it._time),
      is_new: !!(lastFetch && it._fetched && Math.abs(it._fetched - lastFetch) <= 10 * 60 * 1000),
    });
    if (rows.length >= limit) break;
  }
  return rows;
}

function sourceOverview(prep) {
  return prep.sources
    .map((s) => {
      const code = prep.codeById.get(s.id);
      const crawler = isCrawlerSource(s);
      const rawItems = crawler ? latestSnapshotItems(prep, code) : latestFeedItems(prep, code);
      const items = rawItems.slice().sort(crawler
        ? (a, b) => (Number(a.rank) || 999999) - (Number(b.rank) || 999999)
        : (a, b) => b._time - a._time);
      let latest = parseMs(s.lastSnapshotAt) || parseMs(s.lastFetchAt);
      for (const it of items) if (it._fetched > latest) latest = it._fetched;
      const age = latest ? Math.max(0, (prep.nowMs - latest) / 60000) : null;
      let avg = null;
      if (items.length) {
        const rawHeats = crawler ? items.map(rawHeatOf).filter((value) => value !== null) : [];
        if (rawHeats.length) {
          avg = Math.round(rawHeats.reduce((sum, value) => sum + value, 0) / rawHeats.length);
        } else {
          avg = Math.round(items.reduce(
            (sum, _it, i) => sum + Math.max(100, 1000 - i * 10),
            0
          ) / items.length);
        }
      }
      return {
        source: code,
        label: code,
        n: items.length,
        avg_heat: avg,
        ts: latest ? fmtLocal(latest) : '',
        age_minutes: age,
        fresh: age !== null && age <= 120,
      };
    })
    .sort((a, b) => String(a.source).localeCompare(String(b.source)));
}

function latestBatchFallback(prep, code) {
  let latestAt = 0;
  let count = 0;
  for (const it of prep.items) {
    if (it._code !== code || !it._fetched) continue;
    if (it._fetched > latestAt) {
      latestAt = it._fetched;
      count = 1;
    } else if (it._fetched === latestAt) {
      count += 1;
    }
  }
  return count;
}

// 最近一次采集中来源最新批次的条目数。对照 origin 的 load_latest_count：
// 传来源时只取该来源最新一批，不传时把每个来源各自最新一批相加，而不是把 24 小时
// 内所有批次的条目加在一起。
function overviewFor(prep, code) {
  const all = prep.items;
  let latestCount = 0;
  if (code) {
    const source = prep.codeToSource.get(code);
    const stored = Number(source && source.lastCount);
    latestCount = Number.isFinite(stored) && stored > 0
      ? stored
      : latestBatchFallback(prep, code);
  } else {
    for (const source of prep.sources) {
      const sourceCode = prep.codeById.get(source.id);
      if (sourceCode) {
        const stored = Number(source.lastCount);
        latestCount += Number.isFinite(stored) && stored > 0
          ? stored
          : latestBatchFallback(prep, sourceCode);
      }
    }
  }
  const batches = new Set(all.map((it) => it._fetched).filter(Boolean)).size;
  const sources = new Set(all.map((it) => it._code)).size;
  return {
    latest_count: latestCount,
    rows: all.length,
    batches,
    sources,
  };
}

function latestBatchPool(prep, base) {
  const lastByCode = new Map();
  for (const s of prep.sources) lastByCode.set(prep.codeById.get(s.id), parseMs(s.lastFetchAt));
  return base.filter((it) => {
    const last = lastByCode.get(it._code);
    return !!(last && it._fetched && Math.abs(it._fetched - last) <= 10 * 60 * 1000);
  });
}

// 本地 RSS 的「最新一批 / 最近 24 小时」都按本次 feed 内容统计；
// 否则 Stack Overflow 这类发布时间较老的订阅源会只剩 1 篇文章。
function latestFeedPool(prep, base) {
  const codes = new Set(base.map((it) => it._code));
  const out = [];
  for (const code of codes) {
    const source = prep.codeToSource.get(code);
    if (source && !isCrawlerSource(source)) {
      out.push(...latestFeedItems(prep, code));
    } else {
      out.push(...base.filter((it) => it._code === code));
    }
  }
  return out;
}

function wordsFor(prep, code, scope, limit) {
  const base = code ? itemsForCode(prep, code) : prep.items;
  const localMode = prep.mode !== 'server';
  const localFeeds = localMode && prep.sources.length > 0
    && prep.sources.every((source) => !isCrawlerSource(source));
  let pool;
  if (scope === '全库') {
    pool = base;
  } else if (localFeeds) {
    pool = latestFeedPool(prep, base);
    if (!pool.length) pool = base;
  } else if (scope === '最新一批') {
    pool = latestBatchPool(prep, base);
    if (!pool.length) pool = recentFor(base, prep.nowMs, DASHBOARD_WINDOW_HOURS);
    if (!pool.length) pool = base;
  } else {
    pool = recentFor(base, prep.nowMs, DASHBOARD_WINDOW_HOURS);
    if (!pool.length) pool = base;
  }
  const counts = new Map();
  for (const it of pool) {
    for (const token of tokenize(it.title || '')) {
      if (!token || token.length < 2) continue;
      if (/^\d+$/.test(token)) continue;
      // 类目标题常见「视频 | XXX」；竖线只作为分隔符，不能进入词频/词云。
      if (/[|｜]/.test(token)) continue;
      if (localMode && ENGLISH_STOPWORDS.has(token)) continue;
      counts.set(token, (counts.get(token) || 0) + 1);
    }
  }
  const n = clampInt(limit, 1, 500, 120);
  const words = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .slice(0, n)
    .map(([word, count]) => ({ word, count }));
  return { words, segmenter: '本地词频' };
}

function startOfLocalBucket(ms, bucketHours) {
  const size = Number(bucketHours) > 0 ? Number(bucketHours) : 1;
  const d = new Date(ms);
  d.setMinutes(0, 0, 0);
  d.setHours(Math.floor(d.getHours() / size) * size, 0, 0, 0);
  return d.getTime();
}

// 本地 RSS 的历史只能靠客户端积累；刚接入的源可能只有一天数据。
// 固定显示 7 天会出现大量前导 0，所以按当前选中来源实际覆盖的天数自适应，
// 最多 7 天、最少 1 天。服务器模式不走这里。
function localTrendWindowDays(scoped, currentBucket, bucketMs) {
  const maxBuckets = Math.ceil((LOCAL_TREND_DAYS * 24) / LOCAL_TREND_BUCKET_HOURS);
  const minStart = currentBucket - (maxBuckets - 1) * bucketMs;
  let earliest = 0;
  for (const it of scoped) {
    const ts = it._time;
    if (!ts) continue;
    const bucket = startOfLocalBucket(ts, LOCAL_TREND_BUCKET_HOURS);
    if (bucket > currentBucket || bucket < minStart) continue;
    if (!earliest || bucket < earliest) earliest = bucket;
  }
  if (!earliest) return 1;
  const buckets = Math.floor((currentBucket - earliest) / bucketMs) + 1;
  const days = Math.ceil((buckets * LOCAL_TREND_BUCKET_HOURS) / 24);
  return Math.max(1, Math.min(LOCAL_TREND_DAYS, days));
}

// ---------------------------------------------------------------------------
// 服务器模式趋势：按原版服务端的 snapshot_metrics / aggregate_timeline
// 口径，从本地同步下来的完整快照历史重新计算。服务器只提供快照，
// 图表结果必须和原版 /api/trend 保持一致。
// ---------------------------------------------------------------------------
const CST_OFFSET_MS = 8 * HOUR;
const SERVER_TREND_WINDOW_HOURS = 24;
const SERVER_SMOOTH_WINDOW = 5;
const SERVER_TREND_MAX_POINTS = 480;
const SERVER_MAX_HEAT_CARRY = 3;

function parseTrendTime(value) {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? ms : 0;
}

function fmtCst(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms + CST_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function serverHourBucket(ms) {
  return Math.floor((ms + CST_OFFSET_MS) / HOUR) * HOUR - CST_OFFSET_MS;
}

// Python 的 round() 是四舍六入五成双；排行榜算法由 Python 服务端定义，
// 这里保持一致，避免临界值出现 1 的偏差。
function pyRound(value) {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

function pyRoundTo(value, digits) {
  const factor = 10 ** digits;
  return pyRound(value * factor) / factor;
}

function medianOf(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function smoothServer(values) {
  if (SERVER_SMOOTH_WINDOW < 3 || values.length <= 2) return values.slice();
  const half = Math.floor(SERVER_SMOOTH_WINDOW / 2);
  return values.map((_value, index) => {
    const chunk = [];
    for (let i = Math.max(0, index - half); i <= Math.min(values.length - 1, index + half); i += 1) {
      if (values[i] !== null && values[i] !== undefined) chunk.push(values[i]);
    }
    return chunk.length ? chunk.reduce((sum, value) => sum + value, 0) / chunk.length : null;
  });
}

function usableHeat(value) {
  if (value === null || value === undefined) return false;
  const text = String(value).trim();
  if (!text || text === '-') return false;
  return Number.isFinite(Number(value));
}

function serverSnapshotMetrics(prep, code) {
  const scoped = code ? itemsForCode(prep, code) : prep.items;
  const bySource = new Map();
  for (const item of scoped) {
    const sourceId = String(item.sourceId || '');
    if (!sourceId) continue;
    let source = bySource.get(sourceId);
    if (!source) {
      source = { presenceByTime: new Map(), heatByTime: new Map() };
      bySource.set(sourceId, source);
    }
    const link = String(item.link || '');
    for (const entry of item.rankHistory || []) {
      const at = parseTrendTime(entry && entry.at);
      if (!at) continue;
      let present = source.presenceByTime.get(at);
      if (!present) {
        present = new Set();
        source.presenceByTime.set(at, present);
      }
      present.add(link);
    }
    for (const entry of item.heatHistory || []) {
      if (!usableHeat(entry && entry.heat)) continue;
      const at = parseTrendTime(entry && entry.at);
      if (!at) continue;
      let rows = source.heatByTime.get(at);
      if (!rows) {
        rows = [];
        source.heatByTime.set(at, rows);
      }
      rows.push({ link, heat: Number(entry.heat) });
    }
  }

  const sinceMs = prep.nowMs - SERVER_TREND_WINDOW_HOURS * HOUR;
  const metrics = [];
  for (const [sourceId, source] of bySource) {
    const times = [...source.heatByTime.keys()].sort((a, b) => a - b);
    let previousTime = 0;
    for (const t of times) {
      const heatRows = source.heatByTime.get(t) || [];
      if (!heatRows.length) continue;
      const noPrev = !previousTime;
      let newItems = heatRows.length;
      if (!noPrev) {
        const previousPresent = source.presenceByTime.get(previousTime) || new Set();
        newItems = 0;
        for (const row of heatRows) {
          if (!previousPresent.has(row.link)) newItems += 1;
        }
      }
      let heatSum = 0;
      for (const row of heatRows) heatSum += row.heat;
      metrics.push({
        sourceId,
        t,
        items: heatRows.length,
        heat_cnt: heatRows.length,
        heat_sum: heatSum,
        new_items: newItems,
        no_prev: noPrev,
      });
      previousTime = t;
    }
  }
  return metrics.filter((row) => row.t >= sinceMs);
}

function aggregateServerTimeline(metrics) {
  if (!metrics.length) return [];
  const bySource = new Map();
  for (const row of metrics) {
    let rows = bySource.get(row.sourceId);
    if (!rows) {
      rows = [];
      bySource.set(row.sourceId, rows);
    }
    rows.push(row);
  }
  for (const rows of bySource.values()) rows.sort((a, b) => a.t - b.t);

  const newFallback = new Map();
  for (const [sourceId, rows] of bySource) {
    const clean = rows.filter((row) => !row.no_prev).map((row) => row.new_items);
    if (clean.length) newFallback.set(sourceId, pyRound(medianOf(clean)));
  }
  const fallbackValues = [...newFallback.values()];
  const globalFallback = fallbackValues.length ? pyRound(medianOf(fallbackValues)) : 0;
  for (const sourceId of bySource.keys()) {
    if (!newFallback.has(sourceId)) newFallback.set(sourceId, globalFallback);
  }

  const stamps = [...new Set(metrics.map((row) => row.t))].sort((a, b) => a - b);
  const cursor = new Map([...bySource.keys()].map((sourceId) => [sourceId, -1]));
  const lastHeat = new Map();
  const heatMiss = new Map();
  const points = [];
  for (const stamp of stamps) {
    let items = 0;
    let newItems = 0;
    let heatSum = 0;
    let heatCnt = 0;
    let sources = 0;
    for (const [sourceId, rows] of bySource) {
      let index = cursor.get(sourceId);
      while (index + 1 < rows.length && rows[index + 1].t <= stamp) index += 1;
      cursor.set(sourceId, index);
      if (index < 0) continue;
      const row = rows[index];
      sources += 1;
      items += row.items;
      newItems += row.no_prev ? newFallback.get(sourceId) : row.new_items;

      let rowSum = Number(row.heat_sum) || 0;
      let rowCnt = Number(row.heat_cnt) || 0;
      if (rowCnt <= 0) {
        const misses = (heatMiss.get(sourceId) || 0) + 1;
        heatMiss.set(sourceId, misses);
        if (misses <= SERVER_MAX_HEAT_CARRY && lastHeat.has(sourceId)) {
          [rowSum, rowCnt] = lastHeat.get(sourceId);
        } else {
          rowSum = 0;
          rowCnt = 0;
        }
      } else {
        heatMiss.set(sourceId, 0);
        lastHeat.set(sourceId, [rowSum, rowCnt]);
      }
      heatSum += rowSum;
      heatCnt += rowCnt;
    }
    points.push({
      t: stamp,
      items,
      new_items: newItems,
      heat_sum: heatSum,
      heat_cnt: heatCnt,
      avg_heat: heatCnt ? heatSum / heatCnt : null,
      sources,
    });
  }
  return points.length > SERVER_TREND_MAX_POINTS
    ? points.slice(-SERVER_TREND_MAX_POINTS)
    : points;
}

function bucketServerNewCounts(metrics) {
  const clean = new Map();
  for (const row of metrics) {
    if (row.no_prev) continue;
    let values = clean.get(row.sourceId);
    if (!values) {
      values = [];
      clean.set(row.sourceId, values);
    }
    values.push(row.new_items);
  }
  const fallback = new Map();
  for (const [sourceId, values] of clean) {
    if (values.length) fallback.set(sourceId, pyRound(medianOf(values)));
  }
  const fallbackValues = [...fallback.values()];
  const globalFallback = fallbackValues.length ? pyRound(medianOf(fallbackValues)) : 0;
  const counts = new Map();
  for (const row of metrics) {
    const key = serverHourBucket(row.t);
    const delta = row.no_prev
      ? (fallback.has(row.sourceId) ? fallback.get(row.sourceId) : globalFallback)
      : row.new_items;
    counts.set(key, (counts.get(key) || 0) + delta);
  }
  return counts;
}

function bucketServerTrend(points, counts) {
  if (!points.length) return [];
  const groups = new Map();
  for (const point of points) {
    const key = serverHourBucket(point.t);
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push(point);
  }
  const merged = [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([key, group]) => {
      const newItems = counts
        ? Number(counts.get(key) || 0)
        : pyRound(group.reduce((sum, point) => sum + point.new_items, 0) / group.length);
      return { t: key, new_items: newItems };
    });
  const smooth = smoothServer(merged.map((row) => row.new_items));
  return merged.map((row, index) => ({
    t: row.t,
    new_items: pyRound(smooth[index] === null ? 0 : smooth[index]),
  }));
}

function bucketServerHeat(points) {
  if (!points.length) return [];
  const groups = new Map();
  for (const point of points) {
    const key = serverHourBucket(point.t);
    let bucket = groups.get(key);
    if (!bucket) {
      bucket = { heat_sum: 0, heat_cnt: 0 };
      groups.set(key, bucket);
    }
    bucket.heat_sum += Number(point.heat_sum) || 0;
    bucket.heat_cnt += Number(point.heat_cnt) || 0;
  }
  const out = [...groups.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([key, bucket]) => ({
      t: key,
      avg_heat: bucket.heat_cnt ? bucket.heat_sum / bucket.heat_cnt : null,
    }));
  const smooth = smoothServer(out.map((row) => row.avg_heat));
  return out.map((row, index) => ({
    t: row.t,
    avg_heat: smooth[index] === null ? null : pyRoundTo(smooth[index], 2),
  })).filter((row) => row.avg_heat !== null);
}

function serverTrendFor(prep, code) {
  const metrics = serverSnapshotMetrics(prep, code);
  const points = aggregateServerTimeline(metrics);
  const trendPoints = bucketServerTrend(points, bucketServerNewCounts(metrics));
  const heat = bucketServerHeat(points);
  return {
    points: trendPoints.map((row) => ({ ts: fmtCst(row.t), new_items: row.new_items })),
    heat: heat.map((row) => ({ ts: fmtCst(row.t), avg_heat: row.avg_heat })),
    has_heat: heat.length > 0,
    window_days: 1,
    bucket_hours: 1,
  };
}

function trendFor(prep, code) {
  if (prep.mode === 'server') return serverTrendFor(prep, code);
  const localMode = true;
  const nowMs = prep.nowMs;
  const bucketMs = localMode ? LOCAL_TREND_BUCKET_HOURS * HOUR : HOUR;
  const currentBucket = localMode
    ? startOfLocalBucket(nowMs, LOCAL_TREND_BUCKET_HOURS)
    : Math.floor(nowMs / HOUR) * HOUR;
  const scoped = code ? itemsForCode(prep, code) : prep.items;
  const windowDays = localMode
    ? localTrendWindowDays(scoped, currentBucket, bucketMs)
    : 1;
  const bucketCount = localMode
    ? windowDays * Math.ceil(24 / LOCAL_TREND_BUCKET_HOURS)
    : TREND_HOURS;
  const start = currentBucket - (bucketCount - 1) * bucketMs;
  const buckets = new Map();
  for (let t = start; t <= currentBucket; t += bucketMs) {
    buckets.set(t, { count: 0, heatBySource: new Map(), countsBySource: new Map() });
  }

  for (const it of scoped) {
    // 新上榜话题数按 RSS 源给出的发布时间（没有发布时间才退回拉取时间）统计，
    // 而不是按我们拉取的时间；否则启动后刚抓取到的文章都会堆在「现在」。
    const ts = it._time;
    if (!ts) continue;
    const bucketTime = localMode
      ? startOfLocalBucket(ts, LOCAL_TREND_BUCKET_HOURS)
      : Math.floor(ts / HOUR) * HOUR;
    const bucket = buckets.get(bucketTime);
    if (!bucket) continue;
    bucket.count += 1;
    bucket.countsBySource.set(
      it.sourceId,
      (bucket.countsBySource.get(it.sourceId) || 0) + 1
    );
    const history = Array.isArray(it.rankHistory) ? it.rankHistory : [];
    const firstRank = history.length ? Number(history[0] && history[0].rank) : Number(it.rank);
    const rank = Number.isFinite(firstRank) && firstRank > 0 ? firstRank : 1;
    // 直接使用来源榜单的 1000 制本地热值：名次 1 为 1000，按 10 递减，下限 100。
    const heat = Math.max(100, 1000 - (rank - 1) * 10);
    let scores = bucket.heatBySource.get(it.sourceId);
    if (!scores) {
      scores = [];
      bucket.heatBySource.set(it.sourceId, scores);
    }
    scores.push(heat);
  }
  const bucketsSorted = [...buckets.entries()].sort((a, b) => a[0] - b[0]);
  // 服务器模式保持原版：24h 小时桶。本地按来源实际覆盖天数自适应，最多 7 天，统一 6 小时桶。
  const points = bucketsSorted.map(([t, b]) => ({ ts: fmtLocal(t), new_items: b.count }));
  const range = { start: fmtLocal(start), end: fmtLocal(currentBucket) };

  // 平均热度按文章发布桶（服务器小时 / 本地 6 小时）聚合；每桶先算各来源平均值，
  // 再只在当前桶实际有数据的来源之间平均。没有数据的来源不补 0，不进入分母。
  const heat = bucketsSorted
    .filter(([, b]) => b.heatBySource.size > 0)
    .map(([t, b]) => {
      const sourceAverages = [...b.heatBySource.values()].map((scores) =>
        scores.reduce((sum, value) => sum + value, 0) / scores.length
      );
      const avg = sourceAverages.reduce((sum, value) => sum + value, 0) / sourceAverages.length;
      return { ts: fmtLocal(t), avg_heat: Math.round(avg) };
    });

  // 本地模式的河流图按来源拆成多条 stream；每条 stream 覆盖完整时间桶（没有新增补 0）。
  let streams;
  if (localMode) {
    const sourceIds = new Set();
    for (const [, bucket] of bucketsSorted) {
      for (const id of bucket.countsBySource.keys()) sourceIds.add(id);
    }
    streams = [...sourceIds].map((id) => {
      const pointsForSource = bucketsSorted.map(([t, b]) => ({
        ts: fmtLocal(t),
        new_items: b.countsBySource.get(id) || 0,
      }));
      const total = pointsForSource.reduce((sum, row) => sum + row.new_items, 0);
      return {
        name: prep.codeById.get(id) || String(id),
        total,
        points: pointsForSource,
      };
    }).sort((a, b) => b.total - a.total || String(a.name).localeCompare(String(b.name)));
  }

  return {
    points,
    heat,
    range,
    has_heat: heat.length > 0,
    window_days: localMode ? windowDays : 1,
    bucket_hours: localMode ? LOCAL_TREND_BUCKET_HOURS : 1,
    streams: localMode ? streams : undefined,
  };
}

function customHeatPayload(prep, body) {
  const nodes = Array.isArray(body && body.timeline) ? body.timeline : [];
  const urls = new Set();
  const titles = new Set();
  for (const node of nodes) {
    if (node && node.url) urls.add(String(node.url).trim());
    if (node && node.title) {
      const norm = normalizeTitle(node.title);
      if (norm) titles.add(norm);
    }
  }
  if (!urls.size && !titles.size) return { heat: [] };
  const matched = prep.items.filter((it) => {
    if (it.link && urls.has(String(it.link).trim())) return true;
    if (it.title && titles.has(normalizeTitle(it.title))) return true;
    return false;
  });
  if (!matched.length) return { heat: [] };
  const buckets = new Map();
  for (const it of matched) {
    const ts = it._time || it._fetched;
    if (!ts) continue;
    const hour = Math.floor(ts / HOUR) * HOUR;
    buckets.set(hour, (buckets.get(hour) || 0) + 1);
  }
  const max = Math.max(0, ...buckets.values());
  return {
    heat: [...buckets.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([hour, value]) => ({
        ts: fmtLocal(hour),
        rel: max ? Math.round((value / max) * 100) / 100 : 0,
      })),
  };
}

function localMe() {
  return {
    state: 'ok',
    role: 'member',
    admin: false,
    ssh: false,
    expireLabel: '永久',
    daysLeft: null,
    name: '本机',
    dndActive: false,
    dndUntil: '',
    dndRemainMinutes: 0,
    dndMode: '',
    applyEnabled: false,
    applyAutoClosed: null,
    allSuspended: false,
    maintenanceStart: '',
    maintenanceEnd: '',
  };
}

function dashboardPayload(ctx, query) {
  const source = String(query.source || '');
  const top = clampInt(query.top, 1, 50, 10);
  const scope = String(query.scope || '最近 24 小时');
  const serverWindowed = !!(ctx && ctx.dataMode === 'server' && scope !== '全库');
  const fullCtx = ctx;
  const prep = prepare(serverWindowed ? serverWindowContext(ctx) : ctx);
  const effective = source ? effectiveForSource(prep, source) : effectiveAll(prep);
  const clusters = clustersFor(prep, effective, 0);
  const wordsData = wordsFor(prep, source, scope, 120);
  // 用最近一次拉取的时间而不是「当前时间」，这样同一批数据反复推送时签名稳定，
  // 原版界面不会因为 generated_at 变了而每 5 分钟整页重画一次。
  const latestFetch = Math.max(0, ...prep.items.map((it) => it._fetched || 0));
  return {
    generated_at: latestFetch ? fmtLocal(latestFetch) : fmtLocal(prep.nowMs),
    // 顶部指标是全局概览，不随数据源筛选变化（否则切源时“最新批次条目”会跳）。
    // 24 小时视图只裁计算用数据，概览仍按本地完整缓存统计。
    overview: serverWindowed ? overviewForRawContext(fullCtx, '') : overviewFor(prep, ''),
    sources: sourceOverview(prep),
    trend: trendFor(prep, source),
    words: wordsData.words.slice(0, top),
    cloud: wordsData.words.slice(0, 60),
    segmenter: wordsData.segmenter,
    board: source ? [] : boardRows(prep, clusters, top),
    hotlist: source ? hotlistForSource(prep, source, top) : [],
  };
}

function hotlistsPayload(ctx, query) {
  const prep = prepare(serverWindowContext(ctx));
  const top = clampInt(query.top, 1, 50, 10);
  const hotlists = {};
  for (const s of prep.sources) {
    const code = prep.codeById.get(s.id);
    hotlists[code] = hotlistForSource(prep, code, top);
  }
  return {
    hotlists,
    board: boardRows(prep, clustersFor(prep, effectiveAll(prep), 0), top),
  };
}

function parseUrl(pathname) {
  return new URL(String(pathname || '/'), 'http://network-dashboard.local');
}

function handleGet(pathname, ctx) {
  const url = parseUrl(pathname);
  const path = url.pathname;
  const q = (name, fallback = '') => {
    const value = url.searchParams.get(name);
    return value === null ? fallback : value;
  };
  switch (path) {
    case '/api/health':
      return { ok: true, minVersion: '' };
    case '/api/me':
      return localMe();
    case '/api/dashboard':
      return dashboardPayload(ctx, {
        source: q('source'),
        top: q('top', '10'),
        scope: q('scope', '最近 24 小时'),
      });
    case '/api/hotlists':
      return hotlistsPayload(ctx, { top: q('top', '10') });
    case '/api/trend':
      return trendFor(prepare(serverWindowContext(ctx)), q('source'));
    case '/api/words': {
      const wordsScope = q('scope', '最近 24 小时');
      const wordsCtx = wordsScope === '全库' ? ctx : serverWindowContext(ctx);
      return wordsFor(prepare(wordsCtx), q('source'), wordsScope, q('limit', '120'));
    }
    case '/api/events':
      return eventEngine.eventsPayload(ctx, {
        hours: q('hours', '24'),
        dynamicOnly: q('dynamic', '0') === '1',
        limit: q('limit', ''),
        source: q('source'),
      });
    case '/api/event':
      return eventEngine.eventPayload(ctx, {
        key: q('key'),
        hours: q('hours', '24'),
        source: q('source'),
      });
    case '/api/event_by_topic':
      return eventEngine.eventByTopicPayload(ctx, {
        topic: q('topic'),
        hours: q('hours', '24'),
      });
    case '/api/similar':
      return eventEngine.similarPayload(ctx, {
        key: q('key'),
        hours: q('hours', '24'),
        top: q('top', '5'),
      });
    case '/api/custom_heat':
      return { heat: [] };
    case '/api/notice/list':
      return { items: [] };
    case '/api/monitor':
      return { summary: {}, runs: [], failures: [] };
    case '/api/activity/me':
      return { activity: null };
    case '/api/activity/stats':
      return { stats: { days: [] } };
    case '/api/leaderboard':
      return { items: [] };
    case '/api/admin/overview':
      return { devices: [], applications: [], notices: [], settings: {} };
    case '/api/admin/notices':
      return { notices: [] };
    default:
      return {};
  }
}

function handlePost(pathname, body, ctx) {
  const url = parseUrl(pathname);
  const prep = prepare(ctx);
  switch (url.pathname) {
    case '/api/custom_heat':
      return customHeatPayload(prep, body);
    case '/api/similar':
      return eventEngine.similarPayload(ctx, {
        titles: body && body.titles,
        hours: body && body.hours,
        top: body && body.top,
      });
    default:
      return { ok: true };
  }
}

module.exports = {
  handleGet,
  handlePost,
  // 下面这些导出给单元测试用
  _internal: {
    prepare,
    dashboardPayload,
    hotlistsPayload,
    customHeatPayload,
    eventsPayload: eventEngine.eventsPayload,
    eventPayload: eventEngine.eventPayload,
    eventByTopicPayload: eventEngine.eventByTopicPayload,
    similarPayload: eventEngine.similarPayload,
  },
};
