/**
 * Cloudflare Pages DoH Proxy (_worker.js)
 * 特性：零 KV 依赖 / ARC 自适应缓存 / 多上游健康竞速与限速退避 / 二进制 EDNS (ECS) 支持
 */

// ==================== 1. 基础配置 ====================
const DNS_PATH = '/dns-query';          // DoH 路径（建议修改为不易被扫描的路径，如 /your-secret-dns）
const ECS_ENABLED = true;               // 是否启用 EDNS Client Subnet (ECS)
const ECS_PREFIX_V4 = 24;               // IPv4 默认掩码前缀
const ECS_PREFIX_V6 = 56;               // IPv6 默认掩码前缀
const UPSTREAM_TIMEOUT_MS = 3500;       // 单次上游请求超时 (ms)

// 上游 DoH 池（包含 Cloudflare、Google、阿里云、腾讯云）
const UPSTREAM_DNS = [
  'https://dns.alidns.com/dns-query',
  'https://doh.pub/dns-query',
  'https://dns.google/dns-query',
  'https://cloudflare-dns.com/dns-query'
];

// 上游健康度与限速退避状态
const upstreamStats = UPSTREAM_DNS.map((url) => ({
  url,
  latency: 60,        // 初始估算延迟 (ms)
  fails: 0,           // 连续失败/限速计数
  penaltyUntil: 0     // 惩罚截止时间戳 (ms)
}));

// ==================== 2. 纯内存 ARC 缓存（零 KV） ====================
// ARC 维护四个逻辑列表：T1(近期访问一次)、T2(频繁访问 >=2 次)、B1(T1 淘汰幽灵记录)、B2(T2 淘汰幽灵记录)
const ARC_CAPACITY = 1024;
let pTarget = 0; // T1 目标大小自适应参数
const arcT1 = new Map(); // key -> { data: ArrayBuffer, expireAt: number }
const arcT2 = new Map(); // key -> { data: ArrayBuffer, expireAt: number }
const arcB1 = new Set(); // 仅记录 key（幽灵淘汰历史）
const arcB2 = new Set(); // 仅记录 key（幽灵淘汰历史）

function cleanupExpired(map, key) {
  const entry = map.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expireAt) {
    map.delete(key);
    return null;
  }
  return entry;
}

function trimGhostList(ghostSet, maxLen) {
  while (ghostSet.size > maxLen) {
    const oldest = ghostSet.values().next().value;
    ghostSet.delete(oldest);
  }
}

function replaceArc(inB2) {
  if (arcT1.size > 0 && ((inB2 && arcT1.size === pTarget) || arcT1.size > pTarget)) {
    const oldestKey = arcT1.keys().next().value;
    arcT1.delete(oldestKey);
    arcB1.add(oldestKey);
    trimGhostList(arcB1, ARC_CAPACITY);
  } else if (arcT2.size > 0) {
    const oldestKey = arcT2.keys().next().value;
    arcT2.delete(oldestKey);
    arcB2.add(oldestKey);
    trimGhostList(arcB2, ARC_CAPACITY);
  } else if (arcT1.size > 0) {
    const oldestKey = arcT1.keys().next().value;
    arcT1.delete(oldestKey);
    arcB1.add(oldestKey);
    trimGhostList(arcB1, ARC_CAPACITY);
  }
}

function arcGet(key) {
  // 命中 T1 -> 晋升至 T2
  const e1 = cleanupExpired(arcT1, key);
  if (e1) {
    arcT1.delete(key);
    arcT2.set(key, e1);
    return { data: e1.data, tier: 'ARC-T1->T2' };
  }

  // 命中 T2 -> 刷新至 T2 最新位置
  const e2 = cleanupExpired(arcT2, key);
  if (e2) {
    arcT2.delete(key);
    arcT2.set(key, e2);
    return { data: e2.data, tier: 'ARC-T2' };
  }

  return null;
}

function arcPut(key, data, ttlSeconds) {
  const ttl = Math.max(10, Math.min(Number(ttlSeconds) || 60, 3600));
  const entry = { data, expireAt: Date.now() + ttl * 1000 };

  // 若已在 T1 或 T2 中，直接更新
  if (arcT1.has(key)) {
    arcT1.delete(key);
    arcT1.set(key, entry);
    return;
  }
  if (arcT2.has(key)) {
    arcT2.delete(key);
    arcT2.set(key, entry);
    return;
  }

  // 幽灵命中 B1：增大 pTarget，偏向近期性
  if (arcB1.has(key)) {
    const delta = Math.max(1, Math.floor(arcB2.size / Math.max(1, arcB1.size)));
    pTarget = Math.min(ARC_CAPACITY, pTarget + delta);
    arcB1.delete(key);
    while (arcT1.size + arcT2.size >= ARC_CAPACITY) {
      replaceArc(false);
    }
    arcT2.set(key, entry);
    return;
  }

  // 幽灵命中 B2：减小 pTarget，偏向频次性
  if (arcB2.has(key)) {
    const delta = Math.max(1, Math.floor(arcB1.size / Math.max(1, arcB2.size)));
    pTarget = Math.max(0, pTarget - delta);
    arcB2.delete(key);
    while (arcT1.size + arcT2.size >= ARC_CAPACITY) {
      replaceArc(true);
    }
    arcT2.set(key, entry);
    return;
  }

  // 全新缓存项：放入 T1
  const totalT1B1 = arcT1.size + arcB1.size;
  if (totalT1B1 >= ARC_CAPACITY) {
    if (arcT1.size < ARC_CAPACITY) {
      trimGhostList(arcB1, Math.max(0, ARC_CAPACITY - arcT1.size));
      replaceArc(false);
    } else {
      const oldestT1 = arcT1.keys().next().value;
      arcT1.delete(oldestT1);
    }
  } else {
    const totalAll = arcT1.size + arcT2.size + arcB1.size + arcB2.size;
    if (totalAll >= ARC_CAPACITY) {
      if (totalAll >= 2 * ARC_CAPACITY) {
        trimGhostList(arcB2, Math.max(0, ARC_CAPACITY - arcT1.size - arcT2.size - arcB1.size));
      }
      replaceArc(false);
    }
  }

  arcT1.set(key, entry);
}

// ==================== 3. 弹性调度与限速退避 ====================
function selectUpstreams(count = 2) {
  const now = Date.now();
  const scored = upstreamStats.map((item) => {
    const penalized = now < item.penaltyUntil;
    // 惩罚期内大幅增加分值以避开限速/故障节点，但仍保留极小概率探测恢复
    const penaltyWeight = penalized ? 2500 + item.fails * 500 : item.fails * 120;
    const jitter = Math.random() * 15; // 轻微抖动避免惊群
    return {
      ...item,
      penalized,
      score: item.latency + penaltyWeight + jitter
    };
  });

  scored.sort((a, b) => a.score - b.score);

  // 确保至少选出 count 个（若全部处于惩罚期，则挑惩罚最早结束或延迟最低的）
  const chosen = scored.slice(0, Math.min(count, scored.length));
  return chosen;
}

function recordUpstreamResult(url, durationMs, ok, statusCode = 0) {
  const stat = upstreamStats.find((s) => s.url === url);
  if (!stat) return;

  // 429、503 或网络异常均视为限速/不可用信号
  const isRateLimitedOrError = !ok || statusCode === 429 || statusCode === 503 || statusCode >= 500;

  if (!isRateLimitedOrError) {
    stat.latency = Math.round(stat.latency * 0.7 + Math.max(1, durationMs) * 0.3);
    stat.fails = Math.max(0, stat.fails - 1);
    if (stat.fails === 0 && Date.now() >= stat.penaltyUntil) {
      stat.penaltyUntil = 0;
    }
  } else {
    stat.fails += 1;
    const backoffMs = statusCode === 429
      ? Math.min(stat.fails * 20000, 120000) // 429 限速更长退避
      : Math.min(stat.fails * 10000, 60000);
    stat.penaltyUntil = Date.now() + backoffMs;
  }
}

// ==================== 4. 自定义解析配置 ====================
const CONTENT_TYPE_DNS = 'application/dns-message';
const CONTENT_TYPE_JSON = 'application/dns-json';

let customDnsCache = { raw: null, map: null };
function getCustomDnsMap(env) {
  const raw = (env && env.CUSTOM_DNS) ? String(env.CUSTOM_DNS) : '';
  if (customDnsCache.map && customDnsCache.raw === raw) {
    return customDnsCache.map;
  }
  const map = new Map();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const tokens = trimmed.split(/\s+/);
    if (tokens.length === 2 && /^\d{1,3}(\.\d{1,3}){3}$/.test(tokens[1])) {
      map.set(tokens[0].toLowerCase().replace(/\.$/, ''), tokens[1]);
    }
  }
  customDnsCache = { raw, map };
  return map;
}

// ==================== 5. 主入口 ====================
export default {
  async fetch(request, env) {
    const urlObj = new URL(request.url);
    const { pathname, searchParams } = urlObj;
    const method = request.method.toUpperCase();

    const isDohRequest =
      pathname === DNS_PATH ||
      (method === 'GET' && searchParams.has('dns')) ||
      (method === 'GET' && (request.headers.get('Accept') || '').includes(CONTENT_TYPE_JSON) && searchParams.has('name'));

    if (!isDohRequest) {
      if (pathname === '/' && method === 'GET') {
        return serveStaticOrInfo(env, request);
      }
      return new Response('Not Found', { status: 404 });
    }

    try {
      return await handleDoh(request, env, urlObj);
    } catch (_) {
      return new Response('DNS Service Error', { status: 500 });
    }
  }
};

async function serveStaticOrInfo(env, request) {
  if (env && env.ASSETS && typeof env.ASSETS.fetch === 'function') {
    const res = await env.ASSETS.fetch(request);
    if (res.status !== 404) return res;
  }
  return new Response(
    `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>DoH Endpoint</title></head>
<body>
  <h2>DoH Service Running</h2>
  <p>Endpoint path: <code>${DNS_PATH}</code></p>
  <p>Cache: In-Memory ARC (No KV) | EDNS (ECS): ${ECS_ENABLED ? 'Enabled' : 'Disabled'}</p>
</body>
</html>`,
    { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
  );
}

async function handleDoh(request, env, urlObj) {
  const method = request.method.toUpperCase();
  const accept = request.headers.get('Accept') || '';
  const { searchParams } = urlObj;
  const customMap = getCustomDnsMap(env);

  // --- 分支 A：JSON 格式查询 ---
  if (method === 'GET' && accept.includes(CONTENT_TYPE_JSON)) {
    const qName = (searchParams.get('name') || '').toLowerCase().replace(/\.$/, '');
    if (qName && customMap.has(qName)) {
      return Response.json(buildJsonAResponse(searchParams.get('name'), customMap.get(qName)));
    }

    const targets = selectUpstreams(2);
    const tasks = targets.map(async (target) => {
      const start = Date.now();
      const targetUrl = new URL(target.url);
      searchParams.forEach((v, k) => targetUrl.searchParams.set(k, v));

      try {
        const resp = await fetch(targetUrl.toString(), {
          method: 'GET',
          headers: { Accept: CONTENT_TYPE_JSON },
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
        });
        const elapsed = Date.now() - start;
        recordUpstreamResult(target.url, elapsed, resp.ok, resp.status);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return resp;
      } catch (err) {
        recordUpstreamResult(target.url, UPSTREAM_TIMEOUT_MS, false, 0);
        throw err;
      }
    });

    try {
      return await Promise.any(tasks);
    } catch (_) {
      return new Response('Upstream Timeout', { status: 504 });
    }
  }

  // --- 分支 B：Wireformat 二进制 DNS 查询 ---
  let dnsBuffer;
  let rawBase64Dns = '';

  if (method === 'GET' && searchParams.has('dns')) {
    rawBase64Dns = searchParams.get('dns') || '';
    try {
      dnsBuffer = base64UrlToArrayBuffer(rawBase64Dns);
    } catch (_) {
      return new Response('Invalid base64 dns parameter', { status: 400 });
    }
  } else if (method === 'POST' && (request.headers.get('Content-Type') || '').includes(CONTENT_TYPE_DNS)) {
    dnsBuffer = await request.arrayBuffer();
  } else {
    return new Response('Bad Request', { status: 400 });
  }

  if (!dnsBuffer || dnsBuffer.byteLength < 12) {
    return new Response('Malformed DNS packet', { status: 400 });
  }

  // 解析问题段与 ECS 信息
  const view = new DataView(dnsBuffer);
  const { name: qName, qType, endOffset: questionEndOffset } = parseDnsQuestion(view);
  const ecs = resolveEcs(request, searchParams);
  const ecsTag = ecs && ecs.ip ? `${ecs.ip}/${ecs.prefix}` : 'no-ecs';

  // 基于「问题域名 + 查询类型 + ECS 前缀」生成规范化缓存键（GET 与 POST 可共享命中）
  const cacheKey = `${qName.toLowerCase()}|T:${qType}|ECS:${ecsTag}`;

  const hit = arcGet(cacheKey);
  if (hit) {
    // 保留请求报文的 Transaction ID (前 2 字节)，其余复用缓存响应
    const outBuf = cloneWithTransactionId(hit.data, view.getUint16(0));
    return new Response(outBuf, {
      status: 200,
      headers: {
        'Content-Type': CONTENT_TYPE_DNS,
        'X-Cache': `HIT-${hit.tier}`
      }
    });
  }

  // 自定义域名 A 记录短路响应
  if (qName && qType === 1 && customMap.has(qName.toLowerCase())) {
    const wireResp = buildWireAResponse(dnsBuffer, questionEndOffset, customMap.get(qName.toLowerCase()));
    return new Response(wireResp, {
      status: 200,
      headers: {
        'Content-Type': CONTENT_TYPE_DNS,
        'X-Cache': 'CUSTOM'
      }
    });
  }

  // 注入 EDNS ECS 选项（若原报文尚未包含 ECS）
  let outboundBuffer = dnsBuffer;
  if (ecs && ecs.ip && !hasEcsOption(dnsBuffer)) {
    outboundBuffer = injectEcsOption(dnsBuffer, ecs);
  }

  // 多上游竞速（默认取最优 2 个；若全部处于惩罚期，则仅发 1 个减轻被限速节点压力）
  const activeCandidates = selectUpstreams(2);
  const allPenalized = activeCandidates.every((c) => c.penalized);
  const raceTargets = allPenalized ? activeCandidates.slice(0, 1) : activeCandidates;

  const racePromises = raceTargets.map(async (target) => {
    const start = Date.now();
    let reqUrl = target.url;
    let body = null;

    if (method === 'GET') {
      const u = new URL(target.url);
      u.searchParams.set('dns', arrayBufferToBase64Url(outboundBuffer));
      reqUrl = u.toString();
    } else {
      body = outboundBuffer;
    }

    try {
      const resp = await fetch(reqUrl, {
        method,
        headers: {
          Accept: CONTENT_TYPE_DNS,
          'Content-Type': CONTENT_TYPE_DNS
        },
        body,
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
      });

      const elapsed = Date.now() - start;
      const ct = resp.headers.get('Content-Type') || '';
      const valid = resp.ok && ct.includes(CONTENT_TYPE_DNS);
      recordUpstreamResult(target.url, elapsed, valid, resp.status);

      if (!valid) {
        throw new Error(`Upstream error: ${resp.status}`);
      }

      const buf = await resp.arrayBuffer();
      if (buf.byteLength < 12) {
        throw new Error('Empty DNS response');
      }

      return { buffer: buf, upstream: target.url };
    } catch (err) {
      recordUpstreamResult(target.url, UPSTREAM_TIMEOUT_MS, false, 0);
      throw err;
    }
  });

  try {
    const winner = await Promise.any(racePromises);
    const ttl = extractResponseTtl(new Uint8Array(winner.buffer));
    arcPut(cacheKey, winner.buffer, ttl);

    return new Response(winner.buffer, {
      status: 200,
      headers: {
        'Content-Type': CONTENT_TYPE_DNS,
        'Cache-Control': `max-age=${ttl}`,
        'X-Cache': 'MISS',
        'X-DNS-Upstream': winner.upstream
      }
    });
  } catch (_) {
    return new Response('All Upstream DNS Failed', { status: 502 });
  }
}

// ==================== 6. 报文解析、TTL 与 EDNS (ECS) ====================
function cloneWithTransactionId(srcBuffer, txId) {
  const copy = srcBuffer.slice(0);
  const dv = new DataView(copy);
  dv.setUint16(0, txId);
  return copy;
}

function parseDnsQuestion(view) {
  const len = view.byteLength;
  let offset = 12;
  const labels = [];
  let jumps = 0;

  while (offset < len) {
    const b = view.getUint8(offset);
    if (b === 0) {
      offset += 1;
      break;
    }
    if ((b & 0xc0) === 0xc0) {
      if (offset + 2 > len) return { name: labels.join('.'), qType: 1, endOffset: len };
      if (++jumps > 10) return { name: labels.join('.'), qType: 1, endOffset: offset + 2 };
      offset = ((b & 0x3f) << 8) | view.getUint8(offset + 1);
      continue;
    }
    if (b > 63 || offset + 1 + b > len) {
      return { name: labels.join('.'), qType: 1, endOffset: len };
    }
    let label = '';
    for (let i = 0; i < b; i++) {
      label += String.fromCharCode(view.getUint8(offset + 1 + i));
    }
    labels.push(label);
    offset += 1 + b;
  }

  const qType = offset + 2 <= len ? view.getUint16(offset) : 1;
  const endOffset = Math.min(len, offset + 4);
  return { name: labels.join('.'), qType, endOffset };
}

function buildWireAResponse(reqBuffer, questionEndOffset, ipv4Str) {
  const view = new DataView(reqBuffer);
  const txId = view.getUint16(0);
  const questionSlice = new Uint8Array(reqBuffer.slice(12, questionEndOffset));
  const octets = ipv4Str.split('.').map((n) => Number(n) & 0xff);

  // 标准响应头：QR=1, Opcode=0, RD=1, RA=1, QDCOUNT=1, ANCOUNT=1
  const header = new Uint8Array(12);
  const hv = new DataView(header.buffer);
  hv.setUint16(0, txId);
  hv.setUint16(2, 0x8180);
  hv.setUint16(4, 1);
  hv.setUint16(6, 1);

  // 压缩指针指向偏移 12 (0xC00C)，TYPE=A(1)，CLASS=IN(1)，TTL=300，RDLENGTH=4
  const answer = new Uint8Array([
    0xc0, 0x0c,
    0x00, 0x01,
    0x00, 0x01,
    0x00, 0x00, 0x01, 0x2c,
    0x00, 0x04,
    octets[0] || 0, octets[1] || 0, octets[2] || 0, octets[3] || 0
  ]);

  const out = new Uint8Array(header.length + questionSlice.length + answer.length);
  out.set(header, 0);
  out.set(questionSlice, header.length);
  out.set(answer, header.length + questionSlice.length);
  return out.buffer;
}

function extractResponseTtl(bytes) {
  try {
    if (bytes.length < 12) return 60;
    const qdcount = (bytes[4] << 8) | bytes[5];
    const ancount = (bytes[6] << 8) | bytes[7];
    if (ancount === 0) return 30;

    let off = 12;
    for (let q = 0; q < qdcount && off < bytes.length; q++) {
      while (off < bytes.length) {
        const b = bytes[off];
        if (b === 0) { off += 1; break; }
        if ((b & 0xc0) === 0xc0) { off += 2; break; }
        off += b + 1;
      }
      off += 4;
    }

    if (off + 10 <= bytes.length) {
      if ((bytes[off] & 0xc0) === 0xc0) {
        off += 2;
      } else {
        while (off < bytes.length && bytes[off] !== 0) off += bytes[off] + 1;
        off += 1;
      }
      // 跳过 TYPE (2) + CLASS (2)
      off += 4;
      if (off + 4 <= bytes.length) {
        const ttl = ((bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]) >>> 0;
        return ttl > 0 ? ttl : 60;
      }
    }
  } catch (_) {}
  return 60;
}

function resolveEcs(request, searchParams) {
  if (!ECS_ENABLED) return null;

  const paramEcs = searchParams.get('ecs');
  if (paramEcs) {
    const [ipPart, prefixPart] = paramEcs.split('/');
    const ip = (ipPart || '').trim();
    if (isValidIp(ip)) {
      const maxP = ip.includes(':') ? 128 : 32;
      const defaultP = ip.includes(':') ? ECS_PREFIX_V6 : ECS_PREFIX_V4;
      const parsedP = prefixPart != null ? Number(prefixPart) : defaultP;
      const prefix = Number.isFinite(parsedP) ? Math.max(0, Math.min(maxP, Math.floor(parsedP))) : defaultP;
      return { ip, prefix };
    }
  }

  const cfIp = (request.headers.get('CF-Connecting-IP') || '').trim();
  if (isValidIp(cfIp)) {
    return {
      ip: cfIp,
      prefix: cfIp.includes(':') ? ECS_PREFIX_V6 : ECS_PREFIX_V4
    };
  }
  return null;
}

function isValidIp(ip) {
  if (!ip) return false;
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) {
    return ip.split('.').every((n) => Number(n) >= 0 && Number(n) <= 255);
  }
  return /^[0-9a-fA-F:]+$/.test(ip) && ip.includes(':');
}

function hasEcsOption(dnsBuffer) {
  const bytes = new Uint8Array(dnsBuffer);
  const view = new DataView(dnsBuffer);
  const len = bytes.byteLength;
  if (len < 12) return false;

  const qdcount = view.getUint16(4);
  const ancount = view.getUint16(6);
  const nscount = view.getUint16(8);
  const arcount = view.getUint16(10);
  if (arcount === 0) return false;

  let off = 12;
  const skipName = () => {
    let jumps = 0;
    while (off < len) {
      const b = bytes[off];
      if (b === 0) { off += 1; return; }
      if ((b & 0xc0) === 0xc0) { off += 2; return; }
      off += b + 1;
      if (++jumps > 20) { off = len; return; }
    }
  };

  for (let i = 0; i < qdcount && off < len; i++) { skipName(); off += 4; }
  const skipRR = () => {
    skipName();
    if (off + 10 > len) { off = len; return; }
    const rdlen = view.getUint16(off + 8);
    off += 10 + rdlen;
  };

  for (let i = 0; i < ancount && off < len; i++) skipRR();
  for (let i = 0; i < nscount && off < len; i++) skipRR();

  for (let i = 0; i < arcount && off + 10 <= len; i++) {
    skipName();
    if (off + 10 > len) break;
    const rrType = view.getUint16(off);
    const rdlen = view.getUint16(off + 8);
    const rdataStart = off + 10;
    const rdataEnd = rdataStart + rdlen;
    if (rdataEnd > len) break;

    if (rrType === 41) { // OPT RR
      let p = rdataStart;
      while (p + 4 <= rdataEnd) {
        const optCode = view.getUint16(p);
        const optLen = view.getUint16(p + 2);
        if (optCode === 8) return true; // ECS option code = 8
        p += 4 + optLen;
      }
    }
    off = rdataEnd;
  }
  return false;
}

function ipToAddressBytes(ip) {
  if (ip.includes(':')) {
    const parts = ip.split('::');
    const expand = (s) => (s ? s.split(':').filter(Boolean).map((h) => parseInt(h, 16) & 0xffff) : []);
    const left = expand(parts[0] || '');
    const right = parts.length > 1 ? expand(parts[1] || '') : [];
    const zeros = Math.max(0, 8 - left.length - right.length);
    const words = [...left, ...new Array(zeros).fill(0), ...right].slice(0, 8);
    const out = new Uint8Array(16);
    for (let i = 0; i < 8; i++) {
      out[i * 2] = (words[i] >> 8) & 0xff;
  
