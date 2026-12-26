'use strict';
// ---------------------------------------------------------------------------
// 极简 RSS / Atom 解析与拉取（零依赖）
// 只取展示需要的字段：标题、链接、发布时间、摘要。
// ---------------------------------------------------------------------------

const USER_AGENT = 'NetworkDashboard/1.0 (local RSS reader)';
const MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 20000;

function decodeEntities(input) {
  return String(input || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const n = parseInt(hex, 16);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const n = parseInt(dec, 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, '&');
}

function cleanText(raw) {
  let text = String(raw || '');
  text = text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  text = text.replace(/<[^>]*>/g, ' ');
  text = decodeEntities(text);
  // 有些源把 HTML 再转义了一层（&lt;p&gt;…），解码后需要再清一次标签
  text = text.replace(/<[^>]*>/g, ' ');
  return text.replace(/\s+/g, ' ').trim();
}

function findTag(xml, names) {
  for (const name of names) {
    const re = new RegExp(
      `<(?:[a-z0-9]+:)?${name}\\b[^>]*>([\\s\\S]*?)<\\/(?:[a-z0-9]+:)?${name}>`,
      'i'
    );
    const m = re.exec(xml);
    if (m) return m[1];
  }
  return '';
}

function attrValue(attrs, name) {
  const re = new RegExp(`${name}\\s*=\\s*"([^"]*)"|${name}\\s*=\\s*'([^']*)'`, 'i');
  const m = re.exec(String(attrs || ''));
  return m ? decodeEntities(m[1] !== undefined ? m[1] : m[2]) : '';
}

function extractLink(block) {
  // Atom: <link rel="alternate" href="..."/>
  const links = [];
  const re = /<(?:[a-z0-9]+:)?link\b([^>]*)\/?>/gi;
  let m;
  while ((m = re.exec(block))) {
    const href = attrValue(m[1], 'href');
    if (href) links.push({ href, rel: attrValue(m[1], 'rel') || 'alternate' });
  }
  const preferred = links.find((l) => l.rel === 'alternate');
  if (preferred && preferred.href) return preferred.href.trim();
  // RSS: <link>https://...</link>（优先于 rel=self / enclosure 这类辅助链接）
  const raw = findTag(block, ['link']);
  const textLink = cleanText(raw);
  if (textLink) return textLink;
  const fallback = links.find((l) => l.rel !== 'self' && l.rel !== 'enclosure') || links[0];
  return fallback ? fallback.href.trim() : '';
}

function parseDate(value, fallback) {
  const text = cleanText(value);
  if (!text) return fallback;
  const time = Date.parse(text);
  if (!Number.isFinite(time)) return fallback;
  return new Date(time).toISOString();
}

function parseItem(block, fetchedAt) {
  const title = cleanText(findTag(block, ['title']));
  const link = extractLink(block);
  const rawDate = findTag(block, ['pubDate', 'published', 'updated', 'date']);
  const publishedAt = parseDate(rawDate, fetchedAt);
  const summary = cleanText(
    findTag(block, ['description', 'summary', 'content', 'content:encoded'])
  ).slice(0, 400);
  if (!title && !link) return null;
  return {
    title: title || link,
    link,
    publishedAt,
    summary,
  };
}

function parseFeed(xml, options = {}) {
  const text = stripBom(String(xml || ''));
  if (!text.trim()) throw new Error('返回内容为空');
  const fetchedAt = options.fetchedAt || new Date().toISOString();
  const blocks = [];
  let m;
  const itemRe = /<item\b[\s\S]*?<\/item>/gi;
  while ((m = itemRe.exec(text))) blocks.push(m[0]);
  if (!blocks.length) {
    const entryRe = /<entry\b[\s\S]*?<\/entry>/gi;
    while ((m = entryRe.exec(text))) blocks.push(m[0]);
  }
  if (!blocks.length) throw new Error('没有找到 RSS/Atom 条目');

  const head = text.replace(/<item\b[\s\S]*?<\/item>/gi, '').replace(/<entry\b[\s\S]*?<\/entry>/gi, '');
  const feedTitle = cleanText(findTag(head, ['title'])) || '';

  const seen = new Set();
  const items = [];
  for (const block of blocks) {
    const item = parseItem(block, fetchedAt);
    if (!item) continue;
    const key = (item.link || item.title).trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }
  if (!items.length) throw new Error('没有解析到有效条目');
  return {
    title: feedTitle,
    items: items.slice(0, 300),
  };
}

function stripBom(text) {
  return text.replace(/^\uFEFF/, '');
}

function validateUrl(value) {
  const url = String(value || '').trim();
  let parsed;
  try {
    parsed = new URL(url);
  } catch (_err) {
    throw new Error('RSS 地址格式不正确');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('RSS 地址需要以 http:// 或 https:// 开头');
  }
  return parsed.toString();
}

async function fetchFeed(url, options = {}) {
  const target = validateUrl(url);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Number(options.timeoutMs) || TIMEOUT_MS);
  try {
    const response = await fetch(target, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
      },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.text();
    if (Buffer.byteLength(body, 'utf8') > MAX_BYTES) throw new Error('订阅内容过大');
    return parseFeed(body, options);
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('请求超时');
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

module.exports = {
  parseFeed,
  fetchFeed,
  validateUrl,
  cleanText,
  decodeEntities,
};
