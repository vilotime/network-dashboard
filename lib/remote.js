'use strict';
// ---------------------------------------------------------------------------
// 服务器模式的数据源协议（v1）与 frp 配置 / 进程辅助。
// 这里不依赖 Electron，方便单独测试协议和配置生成。
// ---------------------------------------------------------------------------
const { spawn } = require('child_process');
const net = require('net');

const REQUEST_TIMEOUT_MS = 15000;
const FRP_PORT_BASE = 8610;
const FRP_PORT_TRIES = 10;

function normalizeBaseUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_err) {
    throw new Error('服务器地址格式不正确');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('服务器地址需要以 http:// 或 https:// 开头');
  }
  const localHost = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname);
  if (parsed.protocol === 'http:' && !localHost) {
    throw new Error('服务器模式直连地址必须使用 https://（仅本机回环地址允许 http://）');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function normalizeFrpServer(value) {
  let raw = String(value || '').trim();
  if (!raw) return '';
  if (/^frps?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      raw = `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ':7000'}`;
    } catch (_err) {
      throw new Error('frp 服务器地址格式不正确');
    }
  }
  let host = raw;
  let port = 7000;
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end < 0) throw new Error('frp 服务器地址格式不正确');
    host = raw.slice(0, end + 1);
    if (raw.slice(end + 1).startsWith(':')) port = Number(raw.slice(end + 2));
  } else if ((raw.match(/:/g) || []).length === 1) {
    const idx = raw.lastIndexOf(':');
    host = raw.slice(0, idx);
    port = Number(raw.slice(idx + 1));
  } else if (raw.includes(':')) {
    // 没有方括号的 IPv6 字面量，按无端口处理
    host = raw;
  }
  host = host.trim();
  if (!host) throw new Error('请填写 frp 服务器地址');
  if (!Number.isFinite(port) || port < 1 || port > 65535) {
    throw new Error('frp 服务器端口不正确');
  }
  return `${host}:${port}`;
}

function frpEndpointParts(value) {
  const raw = String(value || '').trim();
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    const host = raw.slice(0, end + 1);
    const port = raw.slice(end + 2) ? Number(raw.slice(end + 2)) : 7000;
    return { host, port: Number.isFinite(port) ? port : 7000 };
  }
  const colon = raw.lastIndexOf(':');
  if (colon > 0 && raw.indexOf(':') === colon) {
    return { host: raw.slice(0, colon), port: Number(raw.slice(colon + 1)) || 7000 };
  }
  return { host: raw, port: 7000 };
}

function remoteEndpoint(base, pathname) {
  return `${String(base || '').replace(/\/+$/, '')}${pathname}`;
}

async function requestJson(base, token, pathname) {
  const headers = {
    Accept: 'application/json',
    'X-Client-Protocol': '1',
    'User-Agent': 'network-dashboard/remote-v1',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  let current = new URL(remoteEndpoint(base, pathname));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    for (let redirect = 0; redirect <= 3; redirect += 1) {
      const response = await fetch(current.toString(), {
        headers,
        redirect: 'manual',
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
        if (redirect === 3) throw new Error('服务器重定向次数过多');
        const next = new URL(response.headers.get('location'), current);
        if (next.origin !== current.origin) {
          throw new Error('服务器请求被重定向到其他地址；为避免令牌泄露，已拒绝');
        }
        current = next;
        continue;
      }
      const raw = await response.text();
      let body = null;
      try { body = JSON.parse(raw); } catch (_err) { /* maybe plain text */ }
      if (response.status === 401) throw new Error('服务器访问令牌无效');
      if (response.status === 426) throw new Error('服务器协议版本不兼容（需要 v1）');
      if (response.status === 429) throw new Error('服务器请求过于频繁，请稍后重试');
      if (!response.ok) {
        const err = body && body.error;
        const detail = typeof err === 'string'
          ? err
          : err && typeof err === 'object' && (err.message || err.code)
            ? (err.message || err.code)
            : '';
        throw new Error(detail ? String(detail) : `服务器返回 HTTP ${response.status}`);
      }
      if (!body || typeof body !== 'object') throw new Error('服务器返回内容不是 JSON 对象');
      if (body.ok !== true) {
        const err = body.error;
        const detail = typeof err === 'string'
          ? err
          : err && err.message
            ? err.message
            : '服务器返回格式不正确';
        throw new Error(detail);
      }
      return body;
    }
    throw new Error('服务器重定向次数过多');
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('连接服务器超时');
    if (err && err.message) throw err;
    throw new Error(`连接服务器失败：${String(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchMeta(base, token) {
  const body = await requestJson(base, token, '/api/v1/meta');
  if (Number(body.protocol) !== 1) {
    throw new Error('服务器协议版本不兼容（当前只支持 protocol 1）');
  }
  const capabilities = Array.isArray(body.capabilities) ? body.capabilities : [];
  if (!capabilities.includes('snapshot-history')) {
    throw new Error('服务器接口不匹配：缺少 snapshot-history 能力，请更新服务端');
  }
  return body;
}

async function fetchSources(base, token) {
  const body = await requestJson(base, token, '/api/v1/sources');
  if (!Array.isArray(body.sources)) throw new Error('服务器返回的来源列表格式不正确');
  for (const source of body.sources) {
    if (!source || typeof source !== 'object'
        || !String(source.id || '').trim()
        || !String(source.history_id || '').trim()
        || !Number.isInteger(Number(source.oldest_seq))
        || !Number.isInteger(Number(source.latest_seq))) {
      throw new Error('服务器接口不匹配：来源缺少快照历史字段，请更新服务端');
    }
  }
  return body.sources;
}

async function fetchSnapshot(base, token, sourceId, limit) {
  const body = await requestJson(
    base,
    token,
    `/api/v1/sources/${encodeURIComponent(sourceId)}/snapshot?limit=${Number(limit) || 300}`
  );
  if (!Array.isArray(body.items)) throw new Error('服务器返回的快照格式不正确');
  return body;
}

async function fetchSnapshots(base, token, sourceId, options = {}) {
  const params = new URLSearchParams();
  const afterSeq = Number(options.afterSeq);
  params.set('after_seq', String(Number.isFinite(afterSeq) && afterSeq > 0 ? Math.floor(afterSeq) : 0));
  if (Number(options.limit) > 0) params.set('limit', String(Math.floor(Number(options.limit))));
  if (Number(options.itemLimit) > 0) params.set('item_limit', String(Math.floor(Number(options.itemLimit))));
  if (options.since) params.set('since', String(options.since));
  if (options.until) params.set('until', String(options.until));
  const body = await requestJson(
    base,
    token,
    `/api/v1/sources/${encodeURIComponent(sourceId)}/snapshots?${params.toString()}`
  );
  if (!Array.isArray(body.snapshots)) throw new Error('服务器返回的快照历史格式不正确');
  return body;
}

function tomlString(value) {
  return JSON.stringify(String(value === null || value === undefined ? '' : value));
}

function buildFrpcConfig(config, port) {
  const endpoint = frpEndpointParts(config.frpServer);
  const token = String(config.frpToken || '');
  const secret = String(config.frpSecret || '');
  if (!secret) throw new Error('frp STCP secret 不能为空');
  const lines = [
    '# 由网络看板自动生成：frp STCP visitor',
    `serverAddr = ${tomlString(endpoint.host)}`,
    `serverPort = ${endpoint.port}`,
  ];
  if (token) {
    lines.push('auth.method = "token"');
    lines.push(`auth.token = ${tomlString(token)}`);
  }
  lines.push('transport.tls.enable = true');
  if (String(config.frpCaPath || '').trim()) {
    lines.push(`transport.tls.trustedCaFile = ${tomlString(String(config.frpCaPath).replace(/\\/g, '/'))}`);
    lines.push(`transport.tls.serverName = ${tomlString(endpoint.host)}`);
  }
  lines.push(
    '',
    '[[visitors]]',
    'name = "dashboard-visitor"',
    'type = "stcp"',
    `serverName = ${tomlString(config.frpService || 'netana')}`,
    `secretKey = ${tomlString(secret)}`,
    'bindAddr = "127.0.0.1"',
    `bindPort = ${port}`,
    ''
  );
  return lines.join('\n');
}

function findFreeLocalPort(basePort) {
  return new Promise((resolve, reject) => {
    let port = Number(basePort) || FRP_PORT_BASE;
    const limit = port + FRP_PORT_TRIES;
    const tryPort = () => {
      if (port >= limit) {
        reject(new Error('找不到可用的本机端口供 frp 使用'));
        return;
      }
      const probe = net.createServer();
      probe.once('error', () => {
        port += 1;
        tryPort();
      });
      probe.once('listening', () => {
        const found = probe.address().port;
        probe.close(() => resolve(found));
      });
      probe.listen(port, '127.0.0.1');
    };
    tryPort();
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function spawnFrpcProcess(binary, configPath) {
  let stderr = '';
  let spawnError = '';
  let proc;
  try {
    proc = spawn(binary, ['-c', configPath], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    return {
      proc: null,
      getStderr: () => '',
      getError: () => String((err && err.message) || err),
    };
  }
  proc.once('error', (err) => {
    spawnError = String((err && err.message) || err);
  });
  if (proc.stderr) {
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-1200);
    });
  }
  return {
    proc,
    getStderr: () => stderr.replace(/\s+/g, ' ').trim(),
    getError: () => spawnError,
  };
}

async function waitForLocalPort(port, timeoutMs, handle) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (handle && handle.getError && handle.getError()) {
      throw new Error(handle.getError());
    }
    if (handle && handle.proc && handle.proc.exitCode !== null) {
      const stderr = handle.getStderr ? handle.getStderr() : '';
      throw new Error(stderr || `frpc 已退出（code=${handle.proc.exitCode}）`);
    }
    const ready = await new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        socket.destroy();
        resolve(value);
      };
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
      setTimeout(() => finish(false), 400);
    });
    if (ready) return true;
    await sleep(250);
  }
  return false;
}

module.exports = {
  normalizeBaseUrl,
  normalizeFrpServer,
  frpEndpointParts,
  requestJson,
  fetchMeta,
  fetchSources,
  fetchSnapshot,
  fetchSnapshots,
  buildFrpcConfig,
  findFreeLocalPort,
  waitForLocalPort,
  spawnFrpcProcess,
};
