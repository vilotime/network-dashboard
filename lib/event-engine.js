'use strict';
// ---------------------------------------------------------------------------
// 事件聚簇与事件时间线 —— 按原版 network-ana/server/origin/events.py 的规则移植。
// 原版基于 SQLite 里的拉取快照、词性 + IDF + Jaccard 聚簇；这里改成本地 items 的
// rankHistory / titleHistory 快照，词性由 jieba-node 提供。
// ---------------------------------------------------------------------------
const path = require('path');
const { tokenize } = require('./topics');

const HOUR = 3600 * 1000;
const EVENT_HEAT_HOURS = 24;
const EVENT_ITEM_WINDOW_MARGIN_MS = 5 * 60 * 1000;
const EVENT_CLUSTER_CACHE_TTL_MS = 5 * 60 * 1000;
const EVENT_CLUSTER_CACHE_MAX = 8;
const eventClusterCache = new Map();
const GONE_MINUTES = 90;
const RANK_JUMP_MIN = 5;
const MAX_MEMBERS = 8;
const MAX_ENTITIES = 2;
const WEIGHT_ENTITY = 2.0;
const WEIGHT_ACTION = 1.2;
const WEIGHT_CONTENT = 1.0;
const WEIGHT_GENERIC = 0.12;
const MERGE_MIN_SCORE = 1.5;
const MIN_JACCARD_WITH_ENTITY = 0.08;
const MIN_JACCARD_NO_ENTITY = 0.50;

// 原版 userdict 只收纯中文词；这里额外给英文产品名 / 型号做一层很保守的同题兜底。
const GENERIC_LATIN_NAMES = new Set([
  'openai', 'google', 'anthropic', 'deepseek', 'meta', 'microsoft', 'apple',
  'amazon', 'tencent', 'alibaba', 'baidu', 'bytedance', 'steam', 'python',
  'claude', 'code', 'token', 'agent', 'model', 'computer', 'search', 'web',
  'api', 'app', 'ios', 'os', 'pc', 'pro', 'max', 'note', 'pay', 'ceo',
  'github', 'chrome', 'windows', 'linux', 'android', 'macos', 'gpt', 'llm',
  'ai',
]);

const DROP_TOKENS = new Set([
  '热搜', '热榜', '热度', '网友', '网民', '最新', '进展', '后续', '曝光', '内幕',
  '真相', '反转', '消息', '报道', '新闻', '记者', '媒体', '视频', '现场', '图片',
  '直播', '热议', '关注', '刷屏', '冲上', '登上', '引发', '相关', '有关', '进行',
  '目前', '已经', '正在', '表示', '认为', '看看', '什么', '怎么', '为何', '如何',
]);

const GENERIC_TOKENS = new Set([
  '暴雪', '大雪', '中雪', '小雪', '雨雪', '暴雨', '大雨', '中雨', '小雨', '雷雨',
  '台风', '高温', '寒潮', '降温', '大风', '冰雹', '雷电', '雾霾', '沙尘', '干旱',
  '预警', '警报', '红色预警', '橙色预警', '黄色预警', '蓝色预警',
  '局地', '局部', '特大', '大到', '部分', '地区', '天气', '气温', '降雪', '积雪',
  '中国', '全国', '多地', '各地', '全省', '全市', '全区', '我国', '国内', '海外',
  '官方', '警方', '部门', '政府', '企业', '公司', '人员', '群众',
  '情况', '问题', '工作', '时间', '结果', '处理', '发布', '回应', '通报', '辟谣',
  '澄清', '道歉', '致歉', '调查', '声明', '公布', '宣布', '官宣', '发生', '出现',
  '导致', '事故', '事件', '案件', '纠纷', '冲突', '原因', '影响',
  '中小学', '小学', '中学', '初中', '高中', '大学', '幼儿园', '学校', '学生',
  '家长', '教师', '老师', '医院', '法院', '检察院', '教育局', '卫健委',
  '游客', '乘客', '市民', '居民', '员工', '司机', '孩子', '女子', '男子',
  '高峰', '早高峰', '晚高峰', '高峰期', '沿线', '站台', '车厢', '路段', '片区',
]);

const ENTITY_PREFIXES = ['ns', 'nr', 'nt', 'nz', 'nrt', 'nrfg', 'j'];
const CONTENT_PREFIXES = ['n', 'a', 'i', 'eng', 'l'];

let jieba;
let jiebaTried = false;

function getJieba() {
  if (jiebaTried) return jieba || null;
  jiebaTried = true;
  try {
    // eslint-disable-next-line global-require
    const engine = require('jieba-node');
    if (engine && typeof engine.setLogLevel === 'function') engine.setLogLevel(0);

    // 原版 analyzer.py 会先加载 userdict.txt（公司名/人名/专名及其词性）。
    // jieba-node 的 posseg 各用一个独立 Tokenizer，所以必须显式把它和载入
    // 用户词典的 Tokenizer 接起来，不能只调用顶层的 loadUserDict。
    if (engine && typeof engine.Tokenizer === 'function'
        && engine.posseg && typeof engine.posseg.POSTokenizer === 'function') {
      const tokenizer = new engine.Tokenizer();
      try {
        tokenizer.loadUserDict(path.join(__dirname, '..', 'userdict.txt'));
      } catch (err) {
        console.error('[event-engine] 载入用户词典失败:', err && err.message);
      }
      const pos = new engine.posseg.POSTokenizer(tokenizer);
      pos.initialize();
      jieba = { posseg: { lcut: (text, hmm = true) => pos.lcut(text, hmm) } };
    } else {
      jieba = engine;
    }
  } catch (_err) {
    jieba = null;
  }
  return jieba;
}

function segmentWords(title) {
  const engine = getJieba();
  if (engine && engine.posseg && typeof engine.posseg.lcut === 'function') {
    try {
      const out = [];
      for (const pair of engine.posseg.lcut(String(title || ''))) {
        const word = String((pair && pair.word) || '').trim();
        if (word.length >= 2) out.push(word.toLowerCase());
      }
      return out;
    } catch (_err) { /* fall through */ }
  }
  return [...tokenize(String(title || ''))].filter((w) => w.length >= 2);
}

function analyzeTitle(title) {
  const entities = new Set();
  const actions = new Set();
  const content = new Set();
  const generic = new Set();
  const engine = getJieba();
  if (engine && engine.posseg && typeof engine.posseg.lcut === 'function') {
    try {
      for (const pair of engine.posseg.lcut(String(title || ''))) {
        const word = String((pair && pair.word) || '').trim().toLowerCase();
        const flag = String((pair && pair.flag) || '');
        if (!word || word.length < 2 || DROP_TOKENS.has(word)) continue;
        if (GENERIC_TOKENS.has(word)) {
          generic.add(word);
          continue;
        }
        if (ENTITY_PREFIXES.some((prefix) => flag.startsWith(prefix))) entities.add(word);
        else if (flag.startsWith('v')) actions.add(word);
        else if (CONTENT_PREFIXES.some((prefix) => flag.startsWith(prefix))) content.add(word);
      }
    } catch (_err) {
      // 降级到无词性分词
      entities.clear();
      actions.clear();
      content.clear();
      generic.clear();
    }
  }
  if (!entities.size && !actions.size && !content.size && !generic.size) {
    for (const tok of tokenize(String(title || ''))) {
      if (!tok || tok.length < 2 || DROP_TOKENS.has(tok)) continue;
      if (GENERIC_TOKENS.has(tok)) generic.add(tok);
      else content.add(tok);
    }
  }
  return {
    entities,
    actions,
    content,
    generic,
    tokens: new Set([...entities, ...actions, ...content, ...generic]),
  };
}

function ownMultiplier(token, info) {
  if (info.entities.has(token)) return WEIGHT_ENTITY;
  if (info.actions.has(token)) return WEIGHT_ACTION;
  if (info.generic.has(token)) return WEIGHT_GENERIC;
  return WEIGHT_CONTENT;
}

function tokenMultiplier(token, a, b) {
  if (a.entities.has(token) || b.entities.has(token)) return WEIGHT_ENTITY;
  if (a.actions.has(token) || b.actions.has(token)) return WEIGHT_ACTION;
  if (a.generic.has(token) && b.generic.has(token)) return WEIGHT_GENERIC;
  return WEIGHT_CONTENT;
}

const TITLE_NOISE = /[\s\u3000·、,，。.!！?？:：;；~～\-—_|/\\【】\[\]（）()「」『』《》〈〉“”"'‘’…]/g;

function titleKey(title) {
  return String(title || '').normalize('NFKC').replace(TITLE_NOISE, '').toLowerCase();
}

function parseMs(value) {
  const t = Date.parse(String(value || ''));
  return Number.isFinite(t) ? t : 0;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function fmtLocal(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
    + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function buildSourceMap(sources) {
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

function titleAt(titleHistory, tsMs, fallback) {
  if (!Array.isArray(titleHistory) || !titleHistory.length) return fallback || '';
  let result = titleHistory[0].title || fallback || '';
  for (const entry of titleHistory) {
    if (parseMs(entry.at) <= tsMs) result = entry.title || result;
    else break;
  }
  return result || fallback || '';
}

function phaseOf(topic) {
  if (topic.gone) return '已退榜';
  if ((topic.batches || 0) <= 1) return '刚上榜';
  const cur = topic.cur_rank;
  const best = topic.best_rank;
  const first = topic.first_rank;
  if (cur === null || cur === undefined || best === null || best === undefined) return '在榜';
  if (cur - best <= 1) return '高峰';
  if (first !== null && first !== undefined && cur < first) return '发酵中';
  return '回落';
}

function buildTopics(sources, items, now, hours) {
  const nowMs = now instanceof Date ? now.getTime() : Date.now();
  const src = buildSourceMap(sources);
  const sinceMs = nowMs - hours * HOUR;
  // 全局最新批次只看真正成功入库的条目快照；某源拉取失败不会把旧条目误判成退榜
  let globalLatest = 0;
  for (const item of items) {
    const history = Array.isArray(item.rankHistory) && item.rankHistory.length
      ? item.rankHistory
      : [{ at: item.lastSeenAt || item.fetchedAt || item.publishedAt || item.firstSeenAt || '', rank: 1 }];
    for (const entry of history) {
      const t = parseMs(entry && entry.at);
      if (t > globalLatest) globalLatest = t;
    }
  }
  const topics = [];
  for (const item of items) {
    if (!item) continue;
    const code = src.codeById.get(item.sourceId);
    if (!code) continue;
    const url = String(item.link || item.title || '');
    if (!url) continue;

    let rankHistory = Array.isArray(item.rankHistory) ? item.rankHistory.slice() : [];
    if (!rankHistory.length) {
      const at = item.lastSeenAt || item.fetchedAt || item.publishedAt || item.firstSeenAt || '';
      if (!at) continue;
      rankHistory = [{ at, rank: Number(item.rank) || 1 }];
    }
    rankHistory.sort((a, b) => parseMs(a.at) - parseMs(b.at));

    let heatHistory = Array.isArray(item.heatHistory) ? item.heatHistory.slice() : [];
    heatHistory = heatHistory
      .filter((entry) => entry && parseMs(entry.at) >= sinceMs
        && Number.isFinite(Number(entry.heat)))
      .sort((a, b) => parseMs(a.at) - parseMs(b.at));

    let titleHistory = Array.isArray(item.titleHistory) ? item.titleHistory.slice() : [];
    if (!titleHistory.length) {
      titleHistory = [{ at: rankHistory[0].at, title: item.title || '(无标题)' }];
    }
    titleHistory.sort((a, b) => parseMs(a.at) - parseMs(b.at));

    const series = rankHistory.filter((entry) => parseMs(entry.at) >= sinceMs);
    if (!series.length) continue;
    const ranks = series.map((entry) => Number(entry.rank) || 0).filter((n) => n > 0);
    if (!ranks.length) continue;
    const firstEntry = series[0];
    const lastEntry = series[series.length - 1];
    const firstAt = parseMs(firstEntry.at);
    const lastAt = parseMs(lastEntry.at);
    const title = titleAt(titleHistory, lastAt, item.title || '(无标题)');
    const firstTitle = titleAt(titleHistory, firstAt, title) || title;

    const variantSet = new Set();
    for (const entry of series) {
      variantSet.add(titleAt(titleHistory, parseMs(entry.at), title));
    }
    const titleVariants = variantSet.size || 1;
    const bestRank = Math.min(...ranks);
    const worstRank = Math.max(...ranks);
    const firstRank = Number(firstEntry.rank) || bestRank;
    const curRank = Number(lastEntry.rank) || worstRank;
    const heatOf = (rank) => Math.max(100, 1000 - (rank - 1) * 10);
    const heatValues = ranks.map(heatOf);
    const peakHeat = Math.max(...heatValues);
    const firstHeat = heatOf(firstRank);
    const curHeat = heatOf(curRank);
    const gone = globalLatest > 0 && lastAt > 0 && (globalLatest - lastAt) > GONE_MINUTES * 60 * 1000;
    const topic = {
      key: `${code}::${url}`,
      source: code,
      sourceId: item.sourceId,
      url,
      title,
      first_title: firstTitle,
      first_ts: fmtLocal(firstAt),
      last_ts: fmtLocal(lastAt),
      batches: series.length,
      best_rank: bestRank,
      worst_rank: worstRank,
      rank_span: worstRank - bestRank,
      rank_variants: new Set(ranks).size,
      title_variants: titleVariants,
      peak_heat: peakHeat,
      first_rank: firstRank,
      cur_rank: curRank,
      first_heat: firstHeat,
      cur_heat: curHeat,
      gone,
      summary: String(item.summary || ''),
      _firstMs: firstAt,
      _lastMs: lastAt,
      _series: series,
      _heatSeries: heatHistory,
      _titleHistory: titleHistory,
    };
    topic.phase = phaseOf(topic);
    topic.span_hours = Math.round(((lastAt - firstAt) / HOUR) * 10) / 10;
    topics.push(topic);
  }
  topics.sort((a, b) => b._lastMs - a._lastMs || (a.best_rank || 999) - (b.best_rank || 999));
  return topics;
}

class UnionFind {
  constructor() {
    this.parent = new Map();
  }

  find(x) {
    if (!this.parent.has(x)) this.parent.set(x, x);
    let root = x;
    while (this.parent.get(root) !== root) root = this.parent.get(root);
    let cur = x;
    while (this.parent.get(cur) !== cur) {
      const next = this.parent.get(cur);
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }

  union(a, b) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    this.parent.set(rb, ra);
  }
}

function extractStrongLatinNames(title) {
  const out = new Set();
  const matches = String(title || '').match(/[A-Za-z][A-Za-z0-9]*(?:[-_.][A-Za-z0-9]+)*/g) || [];
  for (const raw of matches) {
    const word = raw.toLowerCase();
    if (word.length < 3 || GENERIC_LATIN_NAMES.has(word)) continue;
    if (/^v?\d+(?:\.\d+)+$/.test(word)) continue;
    if (!(word.length >= 4 || /[-_.\d]/.test(word))) continue;
    out.add(word);
  }
  return out;
}

function extractNumericTokens(title) {
  const text = String(title || '').normalize('NFKC');
  const out = new Set();
  const re = /\d+/g;
  let match;
  while ((match = re.exec(text))) {
    const token = match[0];
    if (token.length < 2 || token.length > 4) continue;
    const value = Number(token);
    if (token.length === 4 && value >= 1900 && value <= 2099) continue; // 年份
    const rest = text.slice(re.lastIndex);
    const next = rest.match(/^\s*([\u4e00-\u9fa5%])/);
    if (next && '年月日号时分秒天周个条元万亿人名岁台项件次倍%款'.includes(next[1])) continue;
    out.add(token);
  }
  return out;
}

function longestCommonSubstring(a, b) {
  if (!a || !b) return '';
  const m = a.length;
  const n = b.length;
  let prev = new Uint16Array(n + 1);
  let cur = new Uint16Array(n + 1);
  let best = 0;
  let endA = 0;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      if (a.charCodeAt(i - 1) === b.charCodeAt(j - 1)) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) {
          best = cur[j];
          endA = i;
        }
      } else {
        cur[j] = 0;
      }
    }
    const swap = prev;
    prev = cur;
    cur = swap;
  }
  return best ? a.slice(endA - best, endA) : '';
}

function pairMetrics(infoA, infoB, idf) {
  const strongA = new Set([...infoA.tokens].filter((token) => ownMultiplier(token, infoA) >= WEIGHT_CONTENT));
  const strongB = new Set([...infoB.tokens].filter((token) => ownMultiplier(token, infoB) >= WEIGHT_CONTENT));
  const union = new Set([...strongA, ...strongB]);
  let intersection = 0;
  for (const token of strongA) if (strongB.has(token)) intersection += 1;
  let score = 0;
  for (const token of infoA.tokens) {
    if (!infoB.tokens.has(token)) continue;
    score += (idf.get(token) || 1.0) * tokenMultiplier(token, infoA, infoB);
  }
  return { jaccard: union.size ? intersection / union.size : 0, score };
}

// 在完全保留原版聚簇结果的前提下，额外合并两类"明显同题但原版词性识别不到"的情况：
//   1) 共享罕见的英文产品名 / 型号（Plaud、GPT-Ada、qData-mdm 等）；
//   2) 共享包含型号数字的罕见长片段（例如 2027款极氪001）。
// 仍然受原版的最大成员数 / 最大实体数限制，且必须通过 Jaccard 和分数门槛。
function buildFallbackEdges(topics, analyses, idf, distinctiveDf) {
  const candidates = new Map();
  const add = (a, b, field, token) => {
    const x = Math.min(a, b);
    const y = Math.max(a, b);
    if (x === y) return;
    const key = `${x}|${y}`;
    if (!candidates.has(key)) {
      candidates.set(key, { a: x, b: y, latin: new Set(), numbers: new Set() });
    }
    candidates.get(key)[field].add(token);
  };

  const latinSets = topics.map((topic) => extractStrongLatinNames(topic.title));
  const latinDf = new Map();
  for (const set of latinSets) for (const token of set) latinDf.set(token, (latinDf.get(token) || 0) + 1);
  const latinInverted = new Map();
  latinSets.forEach((set, index) => {
    for (const token of set) {
      if ((latinDf.get(token) || 0) < 2 || (latinDf.get(token) || 0) > distinctiveDf) continue;
      if (!latinInverted.has(token)) latinInverted.set(token, []);
      latinInverted.get(token).push(index);
    }
  });
  for (const [token, indexes] of latinInverted) {
    if (indexes.length < 2 || indexes.length > 80) continue;
    for (let i = 0; i < indexes.length; i += 1) {
      for (let j = i + 1; j < indexes.length; j += 1) {
        add(indexes[i], indexes[j], 'latin', token);
      }
    }
  }

  const numberSets = topics.map((topic) => extractNumericTokens(topic.title));
  const numberDf = new Map();
  for (const set of numberSets) for (const token of set) numberDf.set(token, (numberDf.get(token) || 0) + 1);
  const numberInverted = new Map();
  numberSets.forEach((set, index) => {
    for (const token of set) {
      if ((numberDf.get(token) || 0) < 2 || (numberDf.get(token) || 0) > distinctiveDf) continue;
      if (!numberInverted.has(token)) numberInverted.set(token, []);
      numberInverted.get(token).push(index);
    }
  });
  for (const [token, indexes] of numberInverted) {
    if (indexes.length < 2 || indexes.length > 80) continue;
    for (let i = 0; i < indexes.length; i += 1) {
      for (let j = i + 1; j < indexes.length; j += 1) {
        add(indexes[i], indexes[j], 'numbers', token);
      }
    }
  }

  const compactTitles = topics.map((topic) => titleKey(topic.title));
  const edges = [];
  for (const candidate of candidates.values()) {
    const infoA = analyses[candidate.a];
    const infoB = analyses[candidate.b];
    const metrics = pairMetrics(infoA, infoB, idf);
    if (metrics.score < MERGE_MIN_SCORE) continue;

    let merge = false;
    if (candidate.latin.size) {
      const special = [...candidate.latin].some((token) => /[-_.\d]/.test(token));
      if (special || candidate.latin.size >= 2) {
        merge = metrics.jaccard >= MIN_JACCARD_WITH_ENTITY;
      } else if (candidate.latin.size === 1) {
        merge = metrics.jaccard >= 0.25;
      }
    }
    if (!merge && candidate.numbers.size && metrics.jaccard >= MIN_JACCARD_WITH_ENTITY) {
      const lcs = longestCommonSubstring(compactTitles[candidate.a], compactTitles[candidate.b]);
      if (lcs.length >= 8 && /\d/.test(lcs)) {
        const nonDate = lcs.replace(/[0-9年月日号时分秒点:：\-/.]/g, '');
        if (nonDate.length >= 2 && [...candidate.numbers].some((token) => lcs.includes(token))) {
          let lcsDf = 0;
          for (const title of compactTitles) if (title.includes(lcs)) lcsDf += 1;
          if (lcsDf <= distinctiveDf) merge = true;
        }
      }
    }
    if (merge) edges.push({ score: metrics.score, a: candidate.a, b: candidate.b });
  }
  edges.sort((x, y) => y.score - x.score);
  return edges;
}

function clusterTopics(topics) {
  if (!topics.length) return [];
  const total = topics.length;
  const analyses = topics.map((topic) => analyzeTitle(topic.title));
  const df = new Map();
  for (const info of analyses) {
    for (const token of info.tokens) df.set(token, (df.get(token) || 0) + 1);
  }
  const idf = new Map();
  for (const [token, count] of df) {
    idf.set(token, Math.log((total + 1) / (count + 1)) + 1.0);
  }
  const inverted = new Map();
  analyses.forEach((info, index) => {
    for (const token of info.tokens) {
      if (!inverted.has(token)) inverted.set(token, []);
      inverted.get(token).push(index);
    }
  });
  const shared = new Map();
  for (const [token, keys] of inverted) {
    if (keys.length < 2 || keys.length > 80) continue;
    const sorted = keys.slice().sort((a, b) => a - b);
    for (let i = 0; i < sorted.length; i += 1) {
      for (let j = i + 1; j < sorted.length; j += 1) {
        const pairKey = `${sorted[i]}|${sorted[j]}`;
        if (!shared.has(pairKey)) shared.set(pairKey, { a: sorted[i], b: sorted[j], tokens: [] });
        shared.get(pairKey).tokens.push(token);
      }
    }
  }
  const distinctiveDf = Math.max(3, Math.floor(total * 0.015));
  const edges = [];
  for (const pair of shared.values()) {
    const infoA = analyses[pair.a];
    const infoB = analyses[pair.b];
    const strongA = new Set([...infoA.tokens].filter((token) => ownMultiplier(token, infoA) >= WEIGHT_CONTENT));
    const strongB = new Set([...infoB.tokens].filter((token) => ownMultiplier(token, infoB) >= WEIGHT_CONTENT));
    const union = new Set([...strongA, ...strongB]);
    let intersection = 0;
    for (const token of strongA) if (strongB.has(token)) intersection += 1;
    const jaccard = union.size ? intersection / union.size : 0;
    const distinctiveEntities = pair.tokens.some((token) =>
      (infoA.entities.has(token) || infoB.entities.has(token)) && (df.get(token) || 0) <= distinctiveDf);
    if (distinctiveEntities) {
      if (jaccard < MIN_JACCARD_WITH_ENTITY) continue;
    } else if (jaccard < MIN_JACCARD_NO_ENTITY) {
      continue;
    }
    let score = 0;
    for (const token of pair.tokens) {
      score += (idf.get(token) || 1.0) * tokenMultiplier(token, infoA, infoB);
    }
    if (score < MERGE_MIN_SCORE) continue;
    edges.push({ score, a: pair.a, b: pair.b });
  }
  edges.sort((x, y) => y.score - x.score);
  const uf = new UnionFind();
  const membersOf = new Map();
  const entitiesOf = new Map();
  for (let i = 0; i < analyses.length; i += 1) {
    const key = i;
    uf.find(key);
    membersOf.set(key, new Set([key]));
    entitiesOf.set(key, new Set(analyses[i].entities));
  }
  const applyEdge = (edge) => {
    const ra = uf.find(edge.a);
    const rb = uf.find(edge.b);
    if (ra === rb) return;
    const sizeA = membersOf.get(ra) || new Set();
    const sizeB = membersOf.get(rb) || new Set();
    if (sizeA.size + sizeB.size > MAX_MEMBERS) return;
    const mergedEntities = new Set([...(entitiesOf.get(ra) || []), ...(entitiesOf.get(rb) || [])]);
    if (mergedEntities.size > MAX_ENTITIES) return;
    uf.union(ra, rb);
    // UnionFind.union(ra, rb) 把 rb 挂到 ra 下，所以 ra 是合并后的根。
    membersOf.set(ra, new Set([...sizeA, ...sizeB]));
    membersOf.delete(rb);
    entitiesOf.set(ra, mergedEntities);
    entitiesOf.delete(rb);
  };
  for (const edge of edges) applyEdge(edge);
  // 原版规则先跑完；之后只对原版词性识别不到的英文产品名 / 罕见型号做兜底合并。
  for (const edge of buildFallbackEdges(topics, analyses, idf, distinctiveDf)) applyEdge(edge);
  const groups = new Map();
  for (let i = 0; i < topics.length; i += 1) {
    const root = uf.find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(topics[i]);
  }
  return [...groups.values()];
}

function rankMilestones(series) {
  const out = [];
  let lastRank = null;
  for (const row of series || []) {
    const rank = Number(row && row.rank);
    if (!rank) continue;
    if (lastRank === null) {
      lastRank = rank;
      continue;
    }
    const delta = lastRank - rank;
    if (Math.abs(delta) < RANK_JUMP_MIN) continue;
    out.push({
      ts: fmtLocal(parseMs(row.at)),
      rank,
      prev_rank: lastRank,
      kind: delta > 0 ? `排名跃升至 #${rank}` : `排名回落至 #${rank}`,
      is_milestone: true,
      jump: Math.abs(delta),
    });
    lastRank = rank;
  }
  return out;
}

function buildEventProgress(members) {
  const sortedMembers = members.slice().sort((a, b) =>
    (a._firstMs || 0) - (b._firstMs || 0) || (a.best_rank || 999) - (b.best_rank || 999));
  const merged = new Map();
  const memberKeys = new Map();
  for (const member of sortedMembers) {
    const key = titleKey(member.title);
    const step = merged.get(key);
    if (!step) {
      merged.set(key, {
        ts: member.first_ts,
        title: member.title,
        url: member.url,
        source: member.source,
        sources: [member.source],
        rank: member.first_rank,
        best_rank: member.best_rank || 999,
        batches: member.batches,
        gone: member.gone,
        last_ts: member.last_ts,
        _firstMs: member._firstMs,
        _lastMs: member._lastMs,
      });
    } else {
      if (member._firstMs < step._firstMs) {
        step.ts = member.first_ts;
        step.url = member.url;
        step.source = member.source;
        step.rank = member.first_rank;
        step._firstMs = member._firstMs;
      }
      if (!step.sources.includes(member.source)) step.sources.push(member.source);
      step.best_rank = Math.min(step.best_rank, member.best_rank || 999);
      step.batches = Math.max(step.batches, member.batches || 0);
      if (member._lastMs > step._lastMs) {
        step.last_ts = member.last_ts;
        step._lastMs = member._lastMs;
      }
      step.gone = step.gone && member.gone;
    }
    if (!memberKeys.has(key)) memberKeys.set(key, []);
    memberKeys.get(key).push(member);
  }

  const nodes = [];
  for (const [key, step] of merged) {
    const spanHours = step._firstMs && step._lastMs
      ? Math.round(((step._lastMs - step._firstMs) / HOUR) * 10) / 10
      : 0;
    nodes.push({
      ts: step.ts,
      title: step.title,
      url: step.url,
      source: step.source,
      sources: step.sources.slice(),
      rank: step.rank,
      best_rank: step.best_rank,
      batches: step.batches,
      gone: step.gone,
      last_ts: step.last_ts,
      span_hours: spanHours,
      is_milestone: false,
      kind: '',
      _tsMs: step._firstMs,
    });
    const milestones = [];
    for (const member of memberKeys.get(key) || []) {
      for (const milestone of rankMilestones(member._series)) {
        milestones.push({
          ...milestone,
          title: step.title,
          url: step.url,
          source: step.source,
          sources: step.sources.slice(),
          best_rank: step.best_rank,
          batches: step.batches,
          gone: step.gone,
          span_hours: spanHours,
          ts: milestone.ts,
          _tsMs: parseMs(milestone.ts),
        });
      }
    }
    milestones.sort((a, b) => (a._tsMs - b._tsMs) || (b.jump - a.jump));
    nodes.push(...milestones.slice(0, 3));
  }
  nodes.sort((a, b) => (a._tsMs - b._tsMs) || (Number(a.is_milestone) - Number(b.is_milestone)));
  const progress = nodes.map((node, index) => {
    const entry = { ...node };
    delete entry._tsMs;
    if (!entry.kind) entry.kind = index === 0 ? '起因 · 首次上榜' : `新进展 ${index}`;
    entry.is_new = index > 0;
    return entry;
  });
  return progress;
}

function smoothHeatValues(values, windowSize = 5) {
  if (windowSize < 3 || values.length <= 2) return values.slice();
  const half = Math.floor(windowSize / 2);
  return values.map((_, index) => {
    const chunk = values.slice(Math.max(0, index - half), index + half + 1);
    return chunk.length ? chunk.reduce((a, b) => a + b, 0) / chunk.length : null;
  });
}

// 本地模式：沿用原来的排名合成热度（不读真实 heat）。
function buildLocalEventHeat(members) {
  const bucketMs = 30 * 60 * 1000;
  const stamps = new Set();
  for (const member of members) {
    for (const entry of member._series || []) stamps.add(parseMs(entry.at));
  }
  const times = [...stamps].filter((t) => t > 0).sort((a, b) => a - b);
  if (times.length < 2) return [];
  const buckets = new Map();
  for (const t of times) {
    const bucket = Math.floor(t / bucketMs) * bucketMs;
    let total = 0;
    for (const member of members) {
      let value = null;
      for (const entry of member._series || []) {
        if (parseMs(entry.at) <= t + 1) {
          const rank = Number(entry.rank) || 1;
          value = Math.max(100, 1000 - (rank - 1) * 10);
        }
      }
      if (value !== null) total += value;
    }
    if (!buckets.has(bucket)) buckets.set(bucket, []);
    buckets.get(bucket).push(total);
  }
  const series = [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([bucket, values]) => ({
      ts: fmtLocal(bucket),
      value: values.reduce((a, b) => a + b, 0) / values.length,
    }));
  if (series.length < 2) return [];
  const peak = Math.max(...series.map((p) => p.value)) || 1;
  return series.map((p) => ({ ts: p.ts, rel: Math.round((p.value / peak) * 1000) / 1000 }));
}

// 服务器连接模式：照搬原版 origin 的事件热度算法。
// 和原版一样只取最后一条匹配记录之前的 24 小时，按话题前向填充求和，
// 半小时桶取均值，再做 5 点平滑和峰值归一化。
function buildOriginalEventHeat(members) {
  const bucketMs = 60 * 60 * 1000;
  const windowMs = EVENT_HEAT_HOURS * HOUR;
  const allSeries = [];
  let lastMs = 0;
  for (const member of members) {
    const entries = [];
    for (const entry of member._heatSeries || []) {
      const t = parseMs(entry && entry.at);
      const heat = Number(entry && entry.heat);
      if (t > 0 && Number.isFinite(heat)) entries.push({ t, heat });
    }
    if (!entries.length) continue;
    entries.sort((a, b) => a.t - b.t);
    allSeries.push(entries);
    lastMs = Math.max(lastMs, entries[entries.length - 1].t);
  }
  if (!allSeries.length || lastMs <= 0) return [];
  const startMs = lastMs - windowMs;
  const windowedSeries = allSeries
    .map((entries) => entries.filter((entry) => entry.t >= startMs))
    .filter((entries) => entries.length);
  if (!windowedSeries.length) return [];
  const stampSet = new Set();
  for (const entries of windowedSeries) {
    for (const entry of entries) stampSet.add(entry.t);
  }
  const times = [...stampSet].sort((a, b) => a - b);
  if (times.length < 2) return [];
  const cursor = new Array(windowedSeries.length).fill(-1);
  const buckets = new Map();
  for (const t of times) {
    const bucket = Math.floor(t / bucketMs) * bucketMs;
    let total = 0;
    for (let i = 0; i < windowedSeries.length; i += 1) {
      const entries = windowedSeries[i];
      while (cursor[i] + 1 < entries.length && entries[cursor[i] + 1].t <= t + 1) {
        cursor[i] += 1;
      }
      if (cursor[i] >= 0) total += entries[cursor[i]].heat;
    }
    if (!buckets.has(bucket)) buckets.set(bucket, []);
    buckets.get(bucket).push(total);
  }
  const bucketed = [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([bucket, values]) => ({
      ts: fmtLocal(bucket),
      value: values.reduce((a, b) => a + b, 0) / values.length,
    }));
  if (bucketed.length < 2) return [];
  const smoothedValues = smoothHeatValues(bucketed.map((point) => point.value), 5);
  const smoothed = bucketed
    .map((point, index) => ({ ts: point.ts, value: smoothedValues[index] }))
    .filter((point) => Number.isFinite(point.value));
  if (smoothed.length < 2) return [];
  const peak = Math.max(...smoothed.map((p) => p.value)) || 1;
  return smoothed.map((p) => ({
    ts: p.ts,
    rel: Math.round((p.value / peak) * 1000) / 1000,
  }));
}

function buildEventHeat(members, options = {}) {
  return options.useOriginalHeat
    ? buildOriginalEventHeat(members)
    : buildLocalEventHeat(members);
}

function buildEvents(topics, options = {}) {
  const groups = clusterTopics(topics);
  const includeHeat = options.includeHeat !== false;
  const events = [];
  for (const members of groups) {
    const sorted = members.slice().sort((a, b) =>
      (a._firstMs || 0) - (b._firstMs || 0) || (a.best_rank || 999) - (b.best_rank || 999));
    const primary = sorted.slice().sort((a, b) =>
      (a.best_rank || 999) - (b.best_rank || 999) || (a._firstMs || 0) - (b._firstMs || 0))[0];
    const sources = [...new Set(sorted.map((m) => m.source))].sort();
    const gone = sorted.every((m) => m.gone);
    const progress = buildEventProgress(sorted);
    const keys = sorted.map((m) => m.key);
    const stepKeys = new Set(progress.filter((p) => !p.is_milestone).map((p) => titleKey(p.title)));
    const titleSteps = stepKeys.size;
    const event = {
      key: primary.key,
      event_key: primary.key,
      title: primary.title,
      sources,
      source_count: sources.length,
      member_count: titleSteps,
      progression_count: titleSteps,
      milestone_count: progress.filter((p) => p.is_milestone).length,
      row_count: progress.length,
      phase: gone ? '已退榜' : primary.phase,
      first_ts: sorted.reduce((min, m) => (!min || m.first_ts < min ? m.first_ts : min), ''),
      last_ts: sorted.reduce((max, m) => (!max || m.last_ts > max ? m.last_ts : max), ''),
      gone,
      dynamic: titleSteps >= 2,
      best_rank: Math.min(...sorted.map((m) => m.best_rank || 999)),
      batches: Math.max(...sorted.map((m) => m.batches || 0)),
      span_hours: Math.max(...sorted.map((m) => m.span_hours || 0)),
      member_keys: keys,
      members: sorted,
      progress,
      heat: includeHeat ? buildEventHeat(sorted, { useOriginalHeat: !!options.useOriginalHeat }) : [],
    };
    events.push(event);
  }
  events.sort((a, b) => (b.member_count - a.member_count)
    || String(b.last_ts).localeCompare(String(a.last_ts)));
  return events;
}

function nodesFromEvent(event) {
  return (event.members || []).map((member) => ({
    id: `${member.title || ''}|${member.first_ts || ''}`,
    time: member.first_ts || '',
    title: member.title || '',
    sources: [member.source],
    url: member.url || '',
  }));
}

function summarizeEvent(event) {
  return {
    key: event.key,
    title: event.title,
    sources: event.sources,
    source_count: event.source_count,
    member_count: event.member_count,
    phase: event.phase,
    first_ts: event.first_ts,
    last_ts: event.last_ts,
    progression_count: event.progression_count,
    row_count: event.row_count,
    milestone_count: event.milestone_count,
    gone: event.gone,
    dynamic: event.dynamic,
    member_keys: event.member_keys,
  };
}

function detailEvent(event) {
  return {
    ...summarizeEvent(event),
    members: (event.members || []).map((member) => ({
      title: member.title,
      url: member.url,
      source: member.source,
      sources: [member.source],
      first_ts: member.first_ts,
      last_ts: member.last_ts,
      best_rank: member.best_rank,
      cur_rank: member.cur_rank,
      peak_heat: member.peak_heat,
      gone: member.gone,
      summary: member.summary || '',
    })),
    progress: event.progress,
    heat: event.heat,
  };
}

function eventClusterCacheKey(ctx, hours, source) {
  if (!ctx || !ctx.revision) return '';
  return `${ctx.dataMode || ''}|${ctx.revision}|${hours}|${source || ''}`;
}

// 服务器模式的本地缓存包含完整 30 天历史；事件页只选了 24h/72h 时，
// 先把明显不在窗口内的条目剔掉再聚类，避免每次扫完整库（本地模式本身数据少，保持原样）。
function itemsForEventWindow(ctx, hours) {
  if (!ctx || ctx.dataMode !== 'server' || !Array.isArray(ctx.items)) return ctx.items;
  // 服务端最多保留 30 天；720h 已是全量，再过滤只会多做一次遍历
  if (hours >= 720) return ctx.items;
  const nowMs = ctx.now ? new Date(ctx.now).getTime() : Date.now();
  const since = nowMs - hours * HOUR - EVENT_ITEM_WINDOW_MARGIN_MS;
  return ctx.items.filter((item) => {
    if (!item) return false;
    const seen = parseMs(item.lastSeenAt || item.fetchedAt || item.firstSeenAt || '');
    if (seen) return seen >= since;
    const history = Array.isArray(item.rankHistory) ? item.rankHistory : [];
    const last = history[history.length - 1];
    return parseMs(last && last.at) >= since;
  });
}

function cachedEventClusters(ctx, hours, source = '') {
  const key = eventClusterCacheKey(ctx, hours, source);
  if (key) {
    const cached = eventClusterCache.get(key);
    if (cached) {
      if (Date.now() - cached.at < EVENT_CLUSTER_CACHE_TTL_MS) return cached.clusters;
      eventClusterCache.delete(key);
    }
  }
  const now = ctx && ctx.now ? new Date(ctx.now) : new Date();
  const topics = buildTopics(ctx.sources, itemsForEventWindow(ctx, hours), now, hours);
  const filtered = source ? topics.filter((topic) => topic.source === source) : topics;
  const clusters = buildEvents(filtered, {
    useOriginalHeat: ctx && ctx.dataMode === 'server',
    includeHeat: false,
  });
  if (key) {
    eventClusterCache.set(key, { at: Date.now(), clusters });
    while (eventClusterCache.size > EVENT_CLUSTER_CACHE_MAX) {
      const oldest = eventClusterCache.keys().next().value;
      eventClusterCache.delete(oldest);
    }
  }
  return clusters;
}

function allEvents(ctx, options = {}) {
  const hours = Number(options.hours) || 24;
  const clusters = cachedEventClusters(ctx, hours, options.source || '');
  if (!options.includeHeat) return clusters;
  for (const event of clusters) {
    if (!event.heat || !event.heat.length) {
      event.heat = buildEventHeat(event.members, {
        useOriginalHeat: ctx && ctx.dataMode === 'server',
      });
    }
  }
  return clusters;
}

function parseLimit(value) {
  if (value === '0' || value === 0) return 5000;
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return 400;
  return Math.max(1, Math.min(5000, n));
}

function eventsPayload(ctx, options = {}) {
  const hours = Math.max(0.1, Math.min(720, Number(options.hours) || 24));
  const clusters = cachedEventClusters(ctx, hours, options.source || '');
  const dynamicOnly = !!options.dynamicOnly;
  const details = dynamicOnly ? clusters.filter((e) => e.dynamic) : clusters.slice();
  const limit = parseLimit(options.limit);
  const stats = {
    total: details.length,
    with_progress: details.filter((e) => e.member_count >= 2).length,
    multi_source: details.filter((e) => e.source_count >= 2).length,
    active: details.filter((e) => !e.gone).length,
    gone: details.filter((e) => e.gone).length,
  };
  const events = details.slice(0, limit).map(summarizeEvent);
  return {
    stats,
    events,
    hidden_dynamic: dynamicOnly ? clusters.length - details.length : 0,
    truncated: details.length > events.length,
  };
}

function findEvent(ctx, key, hours, source) {
  const list = cachedEventClusters(ctx, hours, source || '');
  return list.find((event) => event.key === key) || null;
}

function eventPayload(ctx, query = {}) {
  const key = String(query.key || '');
  if (!key) throw new Error('缺少事件 key');
  const hours = Math.max(0.1, Math.min(720, Number(query.hours) || 24));
  let event = findEvent(ctx, key, hours, '');
  if (!event) {
    const source = key.includes('::') ? key.slice(0, key.indexOf('::')) : '';
    if (source) event = findEvent(ctx, key, hours, source);
  }
  if (!event) throw new Error(`没有找到事件：${key}`);
  event.heat = buildEventHeat(event.members, {
    useOriginalHeat: ctx && ctx.dataMode === 'server',
  });
  return detailEvent(event);
}

function eventByTopicPayload(ctx, query = {}) {
  const topic = String(query.topic || '');
  if (!topic) return {};
  const hours = Math.max(0.1, Math.min(720, Number(query.hours) || 24));
  const events = allEvents(ctx, { hours });
  const found = events.find((event) => (event.member_keys || []).includes(topic));
  if (found) return { key: found.key };
  const source = topic.includes('::') ? topic.slice(0, topic.indexOf('::')) : '';
  const url = topic.includes('::') ? topic.slice(topic.indexOf('::') + 2) : topic;
  const loose = events.find((event) => (event.members || []).some((member) =>
    member.url === url || (source && member.source === source && titleKey(member.title) === titleKey(url))));
  return loose ? { key: loose.key } : {};
}

function tokensForTitles(titles) {
  const tokens = new Set();
  for (const title of titles || []) {
    for (const word of segmentWords(String(title || ''))) tokens.add(word);
  }
  return tokens;
}

function similarPayload(ctx, options = {}) {
  const hours = Math.max(0.1, Math.min(720, Number(options.hours) || 24));
  const top = Math.max(1, Math.min(20, Number(options.top) || 5));
  const events = allEvents(ctx, { hours });
  let queryTitles = Array.isArray(options.titles) ? options.titles : [];
  let excludeKey = String(options.key || '');
  if (excludeKey) {
    const current = events.find((e) => e.key === excludeKey);
    if (!current) return { candidates: [] };
    queryTitles = (current.members || []).map((m) => m.title).filter(Boolean);
  }
  const query = tokensForTitles(queryTitles);
  if (!query.size) return { candidates: [] };
  const scored = [];
  for (const event of events) {
    if (event.key === excludeKey) continue;
    const candidateTokens = tokensForTitles([event.title]);
    if (!candidateTokens.size) continue;
    let overlap = 0;
    for (const token of query) if (candidateTokens.has(token)) overlap += 1;
    if (!overlap) continue;
    const union = new Set([...query, ...candidateTokens]);
    const score = overlap / union.size;
    scored.push({
      id: event.key,
      title: event.title,
      score: Math.round(score * 1000) / 1000,
      nodes: nodesFromEvent(event),
    });
  }
  scored.sort((a, b) => b.score - a.score || String(a.title).localeCompare(String(b.title)));
  return { candidates: scored.slice(0, top) };
}

module.exports = {
  eventsPayload,
  eventPayload,
  eventByTopicPayload,
  similarPayload,
  allEvents,
  buildTopics,
  // for tests
  _internal: {
    analyzeTitle,
    clusterTopics,
    buildEvents,
    titleKey,
    rankMilestones,
    buildEventHeat,
  },
};
