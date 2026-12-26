'use strict';
// ---------------------------------------------------------------------------
// 本地大模型分析。
// 事件分析沿用原版思路：必应检索公开报道 → 拉取正文 → DeepSeek 梳理时间线；
// 如果检索/拉取失败，退回事件自带的 RSS 摘要。自定义事件用原版的时间线简报提示词。
// 所有 API Key 都由本机用户自己填写。
// ---------------------------------------------------------------------------
const { cleanText, decodeEntities } = require('./rss');

const DEFAULT_BASE_URL = 'https://api.deepseek.com';
const DEFAULT_MODEL = 'deepseek-flash';
const MODEL_TIMEOUT_MS = 240000;
const SEARCH_TIMEOUT_MS = 20000;
const ARTICLE_TIMEOUT_MS = 15000;
const MAX_TOKENS = 900;
const MAX_ARTICLES = 5;
const MIN_ARTICLE_CHARS = 200;
const MAX_ARTICLE_CHARS = 2000;
const MAX_PROMPT_CHARS = 12000;
const MAX_QUERY_BASES = 3;
const MAX_QUERIES = 3;
const SEARCH_URL = 'https://cn.bing.com/search';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BROWSER_HEADERS = {
  'User-Agent': BROWSER_UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9',
};
const SKIP_HOST_HINTS = [
  'haokan.baidu.com', 'v.qq.com', 'youku.com', 'iqiyi.com', 'bilibili.com/video',
  'douyin.com', 'kuaishou.com', 'redianba.com', 'tophub', 'weibo.com',
  'zhihu.com/search', 'baike.baidu.com',
];

const SYSTEM_PROMPT = `你是一名资深热点分析师。任务：针对给定的话题，依据我提供的**全网公开报道正文**，
按时间顺序重建「这个事件本身」的发展经过，让读者看清事情是怎么一步步发生的。

铁律：
1. 时间线的事实只能从【全网公开报道】里提取，不允许凭空编造事件、人物、结论，
   也不允许用"近日""此前"代替具体日期。
2. 时间点必须写成 **YYYY-MM-DD HH:MM**（年月日 + 几点几分），**年份不能省**：
   报道写了"11月8日9时30分许""下午3点"，就写成 2026-11-08 09:30、2026-11-08 15:00；
   报道只给"上午/下午/晚间""当日""随后""当晚"这类线索时，**你必须据此估计一个合理时刻**，
   直接写成具体钟点，例如 2026-11-08 10:00、2026-11-08 20:30、2026-11-09 08:00；
   估计出的时刻要与报道线索一致（"凌晨"就落在 00:00–05:00，"晚间"就落在 19:00–23:00）。
   报道只写"11月8日"这类没有年份的，按【参考时间】补全年份，绝不允许只写"11-08 09:30"。
3. 时间行和正文里都**不要出现"约""（约）""大约""左右"**这类标注，也不要出现
   "时刻不详""时间不详""日期不详"这类占位说法 —— 估计值就写成普通的具体时刻。
4. 报道里没有覆盖到的关键环节，就如实写"公开报道未提及"，宁可比实际短一些，
   也不要把没发生的事补进去；若多篇报道对同一事实的表述冲突，取出现在更多、
   更晚的报道里的说法，并在该条末尾注明"（报道称）"。
5. 绝对不要输出排名、热度值、榜单名次、在榜批次、涨跌幅度等任何平台数据，
   正文里也不要提及这些词。
6. 讲事件本身：发生了什么、谁做了什么、各方如何回应、事态如何演变。
7. 严禁使用「｜」「|」竖线或表格来分隔内容，只用换行。
8. 输出必须是你自己的归纳：禁止照抄报道标题或原文句子，每条内容都要用自己的话
   概括若干报道里的事实（谁、做了什么、各方如何回应），不要复述素材。
9. 你是在写**事件发展脉络**，不是逐条解释报道：先把所有报道的事实按发展阶段归并
   （起因 → 发酵/升级 → 关键回应 → 当前状态），每个阶段输出一条；
   不要把每条报道单独列一条，也不要把一个标题对应成一条解释。

输出格式（严格遵守，中文，总长 250 字以内）：
第 1 行：一句话点明事件主体（谁 + 发生了什么）。
之后按时间顺序输出 **3~5 条**（不是每条报道一条），**每条占两行**：
  第 1 行：只写时间，格式固定为「YYYY-MM-DD HH:MM」（年-月-日 + 两位时:两位分），
          如 2026-11-08 09:30；年份、时、分都不能省略，小时必须是两位数字
          （不允许写成 2026-11-08 9:30 这种单位数小时），也不允许省略年份只写 11-08 09:30；
          估计出来的时刻也直接写钟点，不要加"约"之类的词，
          也**不允许**出现"时刻不详""上午""下午"这类没有钟点的写法。
          这一行不要加任何其他内容。
  第 2 行：该阶段发生了什么——概括这个阶段的整体事态（谁做了什么、各方如何回应、
          局面如何变化），而不是解释或转述某一条报道的标题。
确实只知道日期、连时段线索都没有的信息放在最后一条，时间那行写"补充"。
最后一行：以"讨论焦点："开头，一句话说明当前公众最关注或最争议的是什么。

每一条之间不要空行，不要写开场白、结语或对自身任务的说明。`;

const CUSTOM_SYSTEM = `你是一名资深热点分析师。我会给你一条**人工整理过的事件时间线**：
每个节点是一行「时间 | 话题标题」，可能来自不同平台，也可能是同一条事件的不同表述或不同阶段。

任务：基于这条时间线写一份**事件深度简报**——先自己把时间线归并成事件发展的阶段，再写脉络
（不是逐条解释输入节点）。

铁律：
1. 只能使用给到的时间线节点里出现的信息，不得编造人物、机构、数据、结论；
   时间线没覆盖的环节就写"时间线未包含"。
2. 你的输出是**归纳**，不是复制：禁止逐条照抄输入里的「时间｜标题」；
   相近时间或同一主题的多个节点要合并成一条，正文用自己的话概括事态进展，
   不要复制输入标题的原句。
3. 先在心里归并阶段：把时间线按「起因 → 发酵/升级 → 关键回应 → 当前状态」分成 3~5 个阶段，
   每个阶段只输出一条时间点（选该阶段最有代表性的时刻），**不要**每个输入节点都写一条。
4. 每条的内容是对**阶段事态**的概括（谁做了什么、各方如何回应、局面如何变化），
   不是对某条标题的解释或转述。
5. 不要输出排名、热度、名次等榜单侧数据。
6. 严禁使用「｜」「|」竖线或表格分隔内容，只用换行。

输出格式（中文，260 字以内）：
第 1 行：一句话点明这件事是什么（谁 + 发生了什么）。
之后按时间顺序输出 **3~5 条**（不是每个输入节点一条），每条占两行：
  第 1 行：只写时间，格式严格为「YYYY-MM-DD HH:MM」（年-月-日 + 两位时:两位分，
          如 2026-10-24 09:30），**年份必须写全，小时必须是两位数字**
          （不允许写成 2026-10-24 9:30，也不允许省略年份）
  第 2 行：该阶段发生了什么——概括这个阶段的整体事态，不是转述某条标题
最后一行：以"讨论焦点："开头，一句话说明这件事最值得关注的是什么。

不要写开场白、结语或对自身任务的说明。`;

function normalizeBaseUrl(raw) {
  let text = String(raw || '').trim();
  if (!text) text = DEFAULT_BASE_URL;
  let parsed;
  try {
    parsed = new URL(text);
  } catch (_err) {
    throw new Error('大模型接口地址格式不正确');
  }
  const local = ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) {
    throw new Error('大模型接口地址需要以 https:// 开头（本机地址可用 http://）');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function normalizeModel(raw) {
  return String(raw || '').trim().slice(0, 80) || DEFAULT_MODEL;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function nowDateText() {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function promptTime(value) {
  const text = String(value || '').trim();
  const match = text.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (!match) return text;
  return `${match[1]}-${pad2(match[2])}-${pad2(match[3])} ${pad2(match[4] || '0')}:${match[5] || '00'}`;
}

// ---- 输出后处理（沿用原版规则） ----
const LIST_PREFIX = /^(?:[-*•·]|\d+[.、)])\s+/;
const VERTICAL_SEP = /\s*[｜|]\s*/;
const EST_PREFIX = /^\s*[（(]\s*约\s*[)）]\s*/;
const EST_WORD = /\s*约\s*/;
const TIME_STRICT = /^(?:补充[:：]?|\d{1,2}:\d{2}(?::\d{2})?|(?:\d{4}[-/.年])?\d{1,2}[-/.月]\d{1,2}[日号]?(?:[ T]*\d{1,2}:\d{2})?)$/;
const TIME_LIKE = /^(?:(?:\d{4}[-/.年])?\d{1,2}[-/.月]\d{1,2}[日号]?)(?:[ T]*\d{1,2}:\d{2})?$/;
const TIME_FULL = /^(?:(?<y>\d{4})\s*[-/.年]\s*)?(?<m>\d{1,2})\s*[-/.月]\s*(?<d>\d{1,2})\s*[日号]?(?:\s*(?<h>\d{1,2})\s*[:：]\s*(?<min>\d{1,2})(?:\s*[:：]\s*(?<s>\d{1,2}))?)?$/;
const SUPPLEMENT_ONLY = /^补充[:：]?$/;
const PLACEHOLDER = /^(?<date>(?:\d{4}[-/.年])?\d{1,2}[-/.月]\d{1,2}[日号]?)\s*(?:时刻|时间|日期|时段)?不详$/;

function stripEstimate(line) {
  let text = String(line || '').replace(EST_PREFIX, '').trim();
  if (!text.includes('约')) return text;
  const candidate = text.replace(EST_WORD, ' ').trim();
  return TIME_STRICT.test(candidate) ? candidate : text;
}

function fixPlaceholder(line) {
  const match = String(line || '').match(PLACEHOLDER);
  return match && match.groups ? match.groups.date : line;
}

function canonicalTimeLine(line, year) {
  const text = String(line || '').trim();
  if (!text) return text;
  if (SUPPLEMENT_ONLY.test(text)) return '补充';
  const match = text.match(TIME_FULL);
  if (!match || !match.groups) return text;
  const g = match.groups;
  const stamp = `${g.y ? Number(g.y) : year}-${pad2(Number(g.m))}-${pad2(Number(g.d))}`;
  if (g.h === undefined) return stamp;
  return `${stamp} ${pad2(Number(g.h))}:${pad2(Number(g.min))}`;
}

function normalizeOutput(text, year) {
  const defaultYear = year || new Date().getFullYear();
  const lines = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) continue;
    line = line.replace(LIST_PREFIX, '').trim();
    if (!line) continue;
    const sep = line.match(VERTICAL_SEP);
    if (sep) {
      const left = line.slice(0, sep.index).trim();
      const right = line.slice(sep.index + sep[0].length).trim();
      if (left && right && (left.length <= 14 || TIME_LIKE.test(left))) {
        lines.push(canonicalTimeLine(fixPlaceholder(stripEstimate(left)), defaultYear));
        lines.push(stripEstimate(right));
        continue;
      }
    }
    lines.push(canonicalTimeLine(fixPlaceholder(stripEstimate(line)), defaultYear));
  }
  return lines.join('\n');
}

function buildCustomPrompt(nodes, title) {
  const lines = [
    `【参考时间】今天是 ${nowDateText()}；时间一律写全年份。`,
    `【事件标题】${title || '（未命名事件）'}`,
    `【手工时间线】共 ${nodes.length} 个节点`,
    '',
  ];
  for (const node of nodes) {
    lines.push(`${promptTime(node.time || node.first_ts)}｜${node.title || ''}`);
  }
  lines.push('', '请基于这条时间线写一份事件深度简报。');
  return lines.join('\n');
}

// ---- 输出格式已确定，接下来是检索与正文提取 ----
function cleanQueryText(text) {
  return String(text || '')
    .normalize('NFKC')
    .replace(/[\s\u3000【】\[\]（）()「」『』《》〈〉“”"'‘’…·、,，。.!！?？:：;；~～\-—_|/\\#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildSearchQueries(event) {
  const lines = [];
  if (event && event.title) lines.push(event.title);
  for (const step of (event && event.progress) || []) {
    if (step && !step.is_milestone && step.title) lines.push(step.title);
  }
  const cleaned = [];
  for (const text of lines) {
    const q = cleanQueryText(text);
    if (q.length >= 6 && !cleaned.includes(q)) cleaned.push(q);
  }
  if (!cleaned.length) return [];
  cleaned.sort((a, b) => b.length - a.length);
  const bases = [];
  for (const text of cleaned) {
    const base = text.slice(0, 32).trim();
    if (base && !bases.includes(base)) bases.push(base);
    if (bases.length >= MAX_QUERY_BASES) break;
  }
  const queries = bases.slice();
  for (const suffix of ['最新进展', '通报 回应', '时间线']) {
    if (queries.length >= MAX_QUERIES) break;
    const expanded = `${bases[0]} ${suffix}`.trim();
    if (!queries.includes(expanded)) queries.push(expanded);
  }
  return queries.slice(0, MAX_QUERIES);
}

function shouldSkipArticle(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
    const host = parsed.hostname.toLowerCase();
    return SKIP_HOST_HINTS.some((hint) => host.includes(hint));
  } catch (_err) {
    return true;
  }
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error(`请求超时（>${Math.round(timeoutMs / 1000)}s）`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function parseBingHtml(html, limit) {
  const results = [];
  const seen = new Set();
  const blocks = [...String(html || '').matchAll(/<li class="b_algo"[\s\S]*?<\/li>/gi)];
  for (const block of blocks) {
    const match = block[0].match(/<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!match) continue;
    const url = decodeEntities(match[1]).trim();
    const title = cleanText(match[2]);
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    results.push({ title, url });
    if (results.length >= limit) break;
  }
  return results;
}

async function searchBing(query, limit = 12) {
  const url = `${SEARCH_URL}?q=${encodeURIComponent(query)}&setlang=zh-CN&count=20`;
  const response = await fetchWithTimeout(url, { headers: BROWSER_HEADERS, redirect: 'follow' }, SEARCH_TIMEOUT_MS);
  if (!response.ok) throw new Error(`必应返回 ${response.status}`);
  return parseBingHtml(await response.text(), limit);
}

function extractMainText(html) {
  let body = String(html || '').replace(/<!--[\s\S]*?-->/g, ' ');
  for (const tag of ['script', 'style', 'nav', 'header', 'footer', 'aside', 'form', 'iframe', 'noscript', 'svg', 'button']) {
    body = body.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}>`, 'gi'), ' ');
  }
  const articleMatch = body.match(/<article\b[\s\S]*?<\/article>/i);
  const articleText = articleMatch ? cleanText(articleMatch[0]) : '';
  const paragraphs = [...body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((m) => cleanText(m[1]))
    .filter(Boolean)
    .join(' ');
  const candidates = [articleText, paragraphs, cleanText(body)].filter(Boolean);
  const best = candidates.reduce((a, b) => (b.length > a.length ? b : a), '');
  return best.slice(0, MAX_ARTICLE_CHARS);
}

async function fetchArticle(url) {
  const response = await fetchWithTimeout(url, { headers: BROWSER_HEADERS, redirect: 'follow' }, ARTICLE_TIMEOUT_MS);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const type = String(response.headers.get('content-type') || '').toLowerCase();
  if (type && !type.includes('text/html') && !type.includes('text/plain') &&
      !type.includes('application/xhtml') && !type.includes('xml')) {
    throw new Error('不是网页正文');
  }
  const html = await response.text();
  const text = extractMainText(html);
  if (text.length < MIN_ARTICLE_CHARS) throw new Error('正文过短');
  return {
    title: '',
    url: response.url || url,
    host: (() => { try { return new URL(response.url || url).hostname; } catch (_e) { return ''; } })(),
    chars: text.length,
    text,
  };
}

function interleaveGroups(groups) {
  const depth = Math.max(0, ...groups.map((g) => g.length));
  const out = [];
  for (let i = 0; i < depth; i += 1) {
    for (const group of groups) {
      if (i < group.length) out.push(group[i]);
    }
  }
  return out;
}

function localArticleCandidates(event) {
  const out = [];
  const seen = new Set();
  const push = (url, title, summary) => {
    const clean = String(url || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push({ title: title || event.title || '', url: clean, summary: summary || '' });
  };
  for (const member of event.members || []) {
    if (member && member.url) push(member.url, member.title, member.summary);
  }
  for (const key of event.member_keys || []) {
    const idx = String(key).indexOf('::');
    if (idx >= 0) push(String(key).slice(idx + 2), event.title, '');
  }
  return out;
}

async function collectEventArticles(event) {
  const articles = [];
  const errors = [];
  const usedHosts = new Set();
  const seenUrls = new Set();
  const queries = buildSearchQueries(event);

  // 原版优先：必应多角度检索，按查询轮流取候选，避免只拉取到早期报道
  const perQuery = [];
  for (const query of queries) {
    try {
      const results = await searchBing(query);
      const fresh = [];
      for (const item of results) {
        if (!item.url || seenUrls.has(item.url) || shouldSkipArticle(item.url)) continue;
        seenUrls.add(item.url);
        fresh.push(item);
      }
      if (fresh.length) perQuery.push(fresh);
      else errors.push(`「${query}」没有返回可用结果`);
    } catch (err) {
      errors.push(`「${query}」检索失败：${err && err.message ? err.message : err}`);
    }
  }
  const candidates = interleaveGroups(perQuery);
  for (const candidate of candidates) {
    if (articles.length >= MAX_ARTICLES) break;
    let host = '';
    try { host = new URL(candidate.url).hostname.toLowerCase(); } catch (_e) { continue; }
    if (usedHosts.has(host)) continue;
    try {
      const article = await fetchArticle(candidate.url);
      usedHosts.add(host);
      articles.push({ ...article, title: candidate.title || article.title });
    } catch (err) {
      errors.push(`${host}: ${err && err.message ? err.message : err}`);
    }
  }

  // 检索不到时用事件自带 RSS 链接 / 摘要兜底
  if (articles.length < MAX_ARTICLES) {
    for (const candidate of localArticleCandidates(event)) {
      if (articles.length >= MAX_ARTICLES) break;
      const already = articles.some((a) => a.url === candidate.url);
      if (already) continue;
      let article = null;
      try {
        article = await fetchArticle(candidate.url);
      } catch (err) {
        if (candidate.summary && candidate.summary.trim().length >= 60) {
          article = {
            title: candidate.title,
            url: candidate.url,
            host: (() => { try { return new URL(candidate.url).hostname; } catch (_e) { return ''; } })(),
            chars: candidate.summary.trim().length,
            text: candidate.summary.trim().slice(0, MAX_ARTICLE_CHARS),
          };
        } else {
          errors.push(`本地链接 ${candidate.url}: ${err && err.message ? err.message : err}`);
        }
      }
      if (article) {
        if (candidate.title) article.title = candidate.title;
        articles.push(article);
      }
    }
  }

  return { articles, errors, queries };
}

function buildEventPrompt(event, articles) {
  const parts = [
    '【参考时间】',
    `今天是 ${nowDateText()}；报道里若只写「11月8日」这种缺年份的日期，请按这个参考时间补全年份。`,
    '',
    '【话题标识】',
    String(event.title || '（无标题）'),
  ];
  const topics = [];
  for (const step of event.progress || []) {
    if (!step || step.is_milestone) continue;
    const title = String(step.title || '');
    if (title && title !== event.title && !topics.includes(title)) topics.push(title);
  }
  if (topics.length) {
    parts.push('【该事件包含的话题】');
    for (const topic of topics.slice(0, 12)) parts.push(`- ${topic}`);
    parts.push('（以上都属于同一个事件的组成部分，梳理时要一并覆盖）');
  }
  if (Array.isArray(event.sources) && event.sources.length) {
    parts.push(`（该话题在 ${event.sources.join('、')} 被讨论过，仅用于确认对象，不要写进正文）`);
  }
  parts.push('', '【全网公开报道】');
  if (articles.length) {
    parts.push(`以下 ${articles.length} 篇为本机拉取到的公开报道正文，请从正文中的时间表述里提取事件时间线：`);
    articles.forEach((article, index) => {
      parts.push('', `—— 第 ${index + 1} 篇｜${article.title || ''}｜来源 ${article.host || ''} ——`);
      parts.push(article.text);
    });
  } else {
    parts.push('（本次没有拉取到任何公开报道正文）');
  }
  parts.push('', '请按系统提示的格式，依据以上公开报道按时间顺序分条梳理这个事件本身。');
  let prompt = parts.join('\n');
  if (prompt.length > MAX_PROMPT_CHARS) prompt = `${prompt.slice(0, MAX_PROMPT_CHARS)}\n…（素材过长已截断）`;
  return prompt;
}

function extractContent(body) {
  const choice = ((body && body.choices) || [])[0] || {};
  const message = choice.message || {};
  const content = message.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content.map((part) => (part && typeof part === 'object' ? String(part.text || '') : String(part || ''))).join('').trim();
  }
  return '';
}

async function callModel({ apiKey, baseUrl, model, messages, timeoutMs }) {
  const key = String(apiKey || '').trim();
  if (!key) return { ok: false, error: '未设置大模型 API Key（请在「设置 → 大模型分析」里填写）' };
  let base;
  try {
    base = normalizeBaseUrl(baseUrl);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const resolvedModel = normalizeModel(model);
  const payload = {
    model: resolvedModel,
    messages,
    stream: false,
    temperature: 0.3,
    max_tokens: MAX_TOKENS,
  };
  try {
    const host = new URL(base).hostname.toLowerCase();
    if (host.endsWith('deepseek.com')) payload.thinking = { type: 'disabled' };
  } catch (_err) { /* ignore */ }
  let response;
  try {
    response = await fetchWithTimeout(`${base}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    }, timeoutMs || MODEL_TIMEOUT_MS);
  } catch (err) {
    return { ok: false, error: `模型请求失败：${err && err.message ? err.message : err}` };
  }
  const raw = await response.text();
  if (!response.ok) {
    let detail = raw.slice(0, 400).replace(/\s+/g, ' ').trim();
    if (response.status === 401 || response.status === 403) {
      return { ok: false, error: `鉴权失败，请检查 API Key（接口返回 ${response.status}）` };
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.error) detail = parsed.error.message || parsed.error.code || detail;
    } catch (_err) { /* keep raw detail */ }
    if (response.status === 400 && /model/i.test(detail)) {
      return { ok: false, error: `模型名可能不被支持（接口返回 400）：${detail}` };
    }
    return { ok: false, error: `接口返回 ${response.status}：${detail}` };
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch (_err) {
    return { ok: false, error: `返回内容不是 JSON：${raw.slice(0, 200)}` };
  }
  const content = extractContent(body);
  if (!content) return { ok: false, error: '模型返回了空内容（可能触发内容过滤）' };
  return { ok: true, text: content, model: (body && body.model) || resolvedModel, usage: (body && body.usage) || {} };
}

async function analyzeCustomEvent(nodes, title, options = {}) {
  const active = (nodes || []).filter((n) => n && !n.deleted && n.title);
  if (!active.length) return { ok: false, error: '自定义事件还没有任何节点' };
  const result = await callModel({
    apiKey: options.apiKey,
    baseUrl: options.baseUrl,
    model: options.model,
    timeoutMs: options.timeoutMs,
    messages: [
      { role: 'system', content: CUSTOM_SYSTEM },
      { role: 'user', content: buildCustomPrompt(active, title) },
    ],
  });
  if (!result.ok) return result;
  return { ok: true, text: normalizeOutput(result.text), model: result.model, usage: result.usage };
}

async function analyzeEvent(event, options = {}) {
  if (!options.apiKey) return { ok: false, error: '未设置大模型 API Key（请在「设置 → 大模型分析」里填写）' };
  if (!event) return { ok: false, error: '没有找到事件' };
  const { articles, errors, queries } = await collectEventArticles(event);
  const meta = {
    articles: articles.map((a) => ({ title: a.title, url: a.url, host: a.host, chars: a.chars })),
    query: (queries || []).join(' / '),
  };
  if (!articles.length) {
    const detail = (errors || []).slice(0, 3).join('；') || '没有检索到可用报道';
    return { ok: false, error: `没有拿到可用的公开报道正文，未生成分析（${detail}）。可以稍后重试，或直接在数据源里点一次立即拉取。`, ...meta };
  }
  const result = await callModel({
    apiKey: options.apiKey,
    baseUrl: options.baseUrl,
    model: options.model,
    timeoutMs: options.timeoutMs,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: buildEventPrompt(event, articles) },
    ],
  });
  if (!result.ok) return { ...result, ...meta };
  return { ok: true, text: normalizeOutput(result.text), model: result.model, usage: result.usage, ...meta };
}

async function testConnection(options = {}) {
  const result = await callModel({
    apiKey: options.apiKey,
    baseUrl: options.baseUrl,
    model: options.model,
    timeoutMs: 30000,
    messages: [
      { role: 'system', content: '你是一个连接测试助手。' },
      { role: 'user', content: '请只回复两个字符：OK' },
    ],
  });
  if (!result.ok) return result;
  return { ok: true, reply: result.text.slice(0, 80), model: result.model };
}

module.exports = {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  normalizeBaseUrl,
  normalizeModel,
  analyzeEvent,
  analyzeCustomEvent,
  testConnection,
  // 供测试使用
  _internal: {
    normalizeOutput,
    buildSearchQueries,
    buildEventPrompt,
    buildCustomPrompt,
    collectEventArticles,
    extractMainText,
    parseBingHtml,
  },
};
