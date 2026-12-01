/**
 * Cloudflare Pages DoH Proxy (_worker.js)
 * 零 KV / 纯内存 ARC 缓存 / 上游限速退避与竞速 / EDNS (ECS) 支持
 */

const DNS_PATH = '/doh-munka';
const ECS_ENABLED = true;
const ECS_V4 = 24;
const ECS_V6 = 56;
const TIMEOUT_MS = 3500;

const UPSTREAMS = [
  'https://dns.alidns.com/dns-query',
  'https://doh.pub/dns-query',
  'https://dns.google/dns-query',
  'https://cloudflare-dns.com/dns-query'
];

const stats = UPSTREAMS.map((url) => ({
  url,
  rtt: 60,
  fails: 0,
  penaltyUntil: 0
}));

// 纯内存 ARC 缓存
const CAP = 1024;
let p = 0;
const t1 = new Map();
const t2 = new Map();
const b1 = new Set();
const b2 = new Set();

function getAlive(map, key) {
  const item = map.get(key);
  if (!item) return null;
  if (Date.now() > item.exp) {
    map.delete(key);
    return null;
  }
  return item;
}

function trimSet(set, max) {
  while (set.size > max) {
    const first = set.values().next().value;
    set.delete(first);
  }
}

function replaceBlock(inB2) {
  if (t1.size > 0 && ((inB2 && t1.size === p) || t1.size > p)) {
    const k = t1.keys().next().value;
    t1.delete(k);
    b1.add(k);
    trimSet(b1, CAP);
  } else if (t2.size > 0) {
    const k = t2.keys().next().value;
    t2.delete(k);
    b2.add(k);
    trimSet(b2, CAP);
  } else if (t1.size > 0) {
    const k = t1.keys().next().value;
    t1.delete(k);
    b1.add(k);
    trimSet(b1, CAP);
  }
}

function arcGet(key) {
  const a = getAlive(t1, key);
  if (a) {
    t1.delete(key);
    t2.set(key, a);
    return { buf: a.buf, hit: 'ARC-T1->T2' };
  }
  const b = getAlive(t2, key);
  if (b) {
    t2.delete(key);
    t2.set(key, b);
    return { buf: b.buf, hit: 'ARC-T2' };
  }
  return null;
}

function arcPut(key, buf, ttlSec) {
  const ttl = Math.max(10, Math.min(Number(ttlSec) || 60, 3600));
  const entry = { buf, exp: Date.now() + ttl * 1000 };

  if (t1.has(key)) { t1.delete(key); t1.set(key, entry); return; }
  if (t2.has(key)) { t2.delete(key); t2.set(key, entry); return; }

  if (b1.has(key)) {
    p = Math.min(CAP, p + Math.max(1, Math.floor(b2.size / Math.max(1, b1.size))));
    b1.delete(key);
    while (t1.size + t2.size >= CAP) replaceBlock(false);
    t2.set(key, entry);
    return;
  }

  if (b2.has(key)) {
    p = Math.max(0, p - Math.max(1, Math.floor(b1.size / Math.max(1, b2.size))));
    b2.delete(key);
    while (t1.size + t2.size >= CAP) replaceBlock(true);
    t2.set(key, entry);
    return;
  }

  if (t1.size + b1.size >= CAP) {
    if (t1.size < CAP) {
      trimSet(b1, Math.max(0, CAP - t1.size));
      replaceBlock(false);
    } else {
      t1.delete(t1.keys().next().value);
    }
  } else {
    const total = t1.size + t2.size + b1.size + b2.size;
    if (total >= CAP) {
      if (total >= 2 * CAP) {
        trimSet(b2, Math.max(0, CAP - t1.size - t2.size - b1.size));
      }
      replaceBlock(false);
    }
  }
  t1.set(key, entry);
}

function pickUpstreams(n = 2) {
  const now = Date.now();
  return stats
    .map((s) => {
      const pen = now < s.penaltyUntil;
      const weight = pen ? 2500 + s.fails * 500 : s.fails * 120;
      return { ...s, pen, score: s.rtt + weight + Math.random() * 15 };
    })
    .sort((a, b) => a.score - b.score)
    .slice(0, Math.min(n, stats.length));
}

function updateStat(url, ms, ok, code = 0) {
  const s = stats.find((x) => x.url === url);
  if (!s) return;
  const bad = !ok || code === 429 || code === 503 || code >= 500;
  if (!bad) {
    s.rtt = Math.round(s.rtt * 0.7 + Math.max(1, ms) * 0.3);
    s.fails = Math.max(0, s.fails - 1);
    if (s.fails === 0 && Date.now() >= s.penaltyUntil) s.penaltyUntil = 0;
  } else {
    s.fails += 1;
    const wait = code === 429 ? Math.min(s.fails * 20000, 120000) : Math.min(s.fails * 10000, 60000);
    s.penaltyUntil = Date.now() + wait;
  }
}

const DNS_MIME = 'application/dns-message';
const JSON_MIME = 'application/dns-json';

export default {
  async fetch(request, env) {
    const u = new URL(request.url);
    const m = request.method.toUpperCase();
    const accept = request.headers.get('Accept') || '';

    const isDoh =
      u.pathname === DNS_PATH ||
      (m === 'GET' && u.searchParams.has('dns')) ||
      (m === 'GET' && accept.includes(JSON_MIME) && u.searchParams.has('name'));

    if (!isDoh) {
      if (u.pathname === '/' && m === 'GET') {
        if (env && env.ASSETS && typeof env.ASSETS.fetch === 'function') {
          const r = await env.ASSETS.fetch(request);
          if (r.status !== 404) return r;
        }
        return new Response(`OK - Path: ${DNS_PATH}`, { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    }

    try {
      if (m === 'GET' && accept.includes(JSON_MIME)) {
        const targets = pickUpstreams(2);
        return await Promise.any(
          targets.map(async (t) => {
            const t0 = Date.now();
            const tu = new URL(t.url);
            u.searchParams.forEach((v, k) => tu.searchParams.set(k, v));
            try {
              const r = await fetch(tu.toString(), {
                headers: { Accept: JSON_MIME },
                signal: AbortSignal.timeout(TIMEOUT_MS)
              });
              updateStat(t.url, Date.now() - t0, r.ok, r.status);
              if (!r.ok) throw new Error();
              return r;
            } catch (e) {
              updateStat(t.url, TIMEOUT_MS, false, 0);
              throw e;
            }
          })
        );
      }

      let reqBuf;
      if (m === 'GET' && u.searchParams.has('dns')) {
        reqBuf = b64UrlToBuf(u.searchParams.get('dns') || '');
      } else if (m === 'POST' && (request.headers.get('Content-Type') || '').includes(DNS_MIME)) {
        reqBuf = await request.arrayBuffer();
      } else {
        return new Response('Bad Request', { status: 400 });
      }

      if (!reqBuf || reqBuf.byteLength < 12) {
        return new Response('Invalid DNS', { status: 400 });
      }

      const view = new DataView(reqBuf);
      const txId = view.getUint16(0);
      const { qName, qType } = readQuestion(view);
      const ecs = getEcs(request, u.searchParams);
      const key = `${qName.toLowerCase()}|${qType}|${ecs ? `${ecs.ip}/${ecs.prefix}` : 'none'}`;

      const hit = arcGet(key);
      if (hit) {
        const out = hit.buf.slice(0);
        new DataView(out).setUint16(0, txId);
        return new Response(out, {
          status: 200,
          headers: { 'Content-Type': DNS_MIME, 'X-Cache': `HIT-${hit.hit}` }
        });
      }

      let sendBuf = reqBuf;
      if (ecs && !hasOptEcs(reqBuf)) {
        sendBuf = addEcs(reqBuf, ecs);
      }

      const cand = pickUpstreams(2);
      const raceList = cand.every((x) => x.pen) ? cand.slice(0, 1) : cand;

      const winner = await Promise.any(
        raceList.map(async (t) => {
          const t0 = Date.now();
          let targetUrl = t.url;
          let body = null;
          if (m === 'GET') {
            const tu = new URL(t.url);
            tu.searchParams.set('dns', bufToB64Url(sendBuf));
            targetUrl = tu.toString();
          } else {
            body = sendBuf;
          }
          try {
            const r = await fetch(targetUrl, {
              method: m,
              headers: { Accept: DNS_MIME, 'Content-Type': DNS_MIME },
              body,
              signal: AbortSignal.timeout(TIMEOUT_MS)
            });
            const ct = r.headers.get('Content-Type') || '';
            const ok = r.ok && ct.includes(DNS_MIME);
            updateStat(t.url, Date.now() - t0, ok, r.status);
            if (!ok) throw new Error();
            const buf = await r.arrayBuffer();
            if (buf.byteLength < 12) throw new Error();
            return { buf, src: t.url };
          } catch (e) {
            updateStat(t.url, TIMEOUT_MS, false, 0);
            throw e;
          }
        })
      );

      const ttl = readTtl(new Uint8Array(winner.buf));
      arcPut(key, winner.buf, ttl);

      return new Response(winner.buf, {
        status: 200,
        headers: {
          'Content-Type': DNS_MIME,
          'Cache-Control': `max-age=${ttl}`,
          'X-Cache': 'MISS',
          'X-Upstream': winner.src
        }
      });
    } catch (_) {
      return new Response('Upstream DNS Failed', { status: 502 });
    }
  }
};

function readQuestion(view) {
  const len = view.byteLength;
  let off = 12;
  const labels = [];
  let jumps = 0;
  while (off < len) {
    const b = view.getUint8(off);
    if (b === 0) { off += 1; break; }
    if ((b & 0xc0) === 0xc0) {
      if (off + 2 > len) break;
      if (++jumps > 10) break;
      off = ((b & 0x3f) << 8) | view.getUint8(off + 1);
      continue;
    }
    if (b > 63 || off + 1 + b > len) break;
    let s = '';
    for (let i = 0; i < b; i++) s += String.fromCharCode(view.getUint8(off + 1 + i));
    labels.push(s);
    off += 1 + b;
  }
  const qType = off + 2 <= len ? view.getUint16(off) : 1;
  return { qName: labels.join('.'), qType };
}

function readTtl(bytes) {
  try {
    if (bytes.length < 12 || (((bytes[6] << 8) | bytes[7]) === 0)) return 30;
    const qd = (bytes[4] << 8) | bytes[5];
    let off = 12;
    for (let i = 0; i < qd && off < bytes.length; i++) {
      while (off < bytes.length) {
        const b = bytes[off];
        if (b === 0) { off += 1; break; }
        if ((b & 0xc0) === 0xc0) { off += 2; break; }
        off += b + 1;
      }
      off += 4;
    }
    if (off + 10 <= bytes.length) {
      if ((bytes[off] & 0xc0) === 0xc0) off += 2;
      else { while (off < bytes.length && bytes[off] !== 0) off += bytes[off] + 1; off += 1; }
      off += 4;
      if (off + 4 <= bytes.length) {
        const ttl = ((bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]) >>> 0;
        return ttl > 0 ? ttl : 60;
      }
    }
  } catch (_) {}
  return 60;
}

function validIp(ip) {
  if (!ip) return false;
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) return ip.split('.').every((n) => Number(n) <= 255);
  return /^[0-9a-fA-F:]+$/.test(ip) && ip.includes(':');
}

function getEcs(req, params) {
  if (!ECS_ENABLED) return null;
  const raw = params.get('ecs');
  if (raw) {
    const [ipP, preP] = raw.split('/');
    const ip = (ipP || '').trim();
    if (validIp(ip)) {
      const max = ip.includes(':') ? 128 : 32;
      const def = ip.includes(':') ? ECS_V6 : ECS_V4;
      const num = preP != null ? Number(preP) : def;
      return { ip, prefix: Number.isFinite(num) ? Math.max(0, Math.min(max, Math.floor(num))) : def };
    }
  }
  const cf = (req.headers.get('CF-Connecting-IP') || '').trim();
  if (validIp(cf)) return { ip: cf, prefix: cf.includes(':') ? ECS_V6 : ECS_V4 };
  return null;
}

function hasOptEcs(buf) {
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  const len = bytes.byteLength;
  if (len < 12) return false;
  const qd = view.getUint16(4);
  const an = view.getUint16(6);
  const ns = view.getUint16(8);
  const ar = view.getUint16(10);
  if (ar === 0) return false;
  let off = 12;
  const skipName = () => {
    let j = 0;
    while (off < len) {
      const b = bytes[off];
      if (b === 0) { off += 1; return; }
      if ((b & 0xc0) === 0xc0) { off += 2; return; }
      off += b + 1;
      if (++j > 20) { off = len; return; }
    }
  };
  for (let i = 0; i < qd && off < len; i++) { skipName(); off += 4; }
  const skipRr = () => { skipName(); if (off + 10 > len) { off = len; return; } off += 10 + view.getUint16(off + 8); };
  for (let i = 0; i < an && off < len; i++) skipRr();
  for (let i = 0; i < ns && off < len; i++) skipRr();
  for (let i = 0; i < ar && off + 10 <= len; i++) {
    skipName();
    if (off + 10 > len) break;
    const t = view.getUint16(off);
    const rd = view.getUint16(off + 8);
    const s = off + 10;
    const e = s + rd;
    if (e > len) break;
    if (t === 41) {
      let p = s;
      while (p + 4 <= e) {
        if (view.getUint16(p) === 8) return true;
        p += 4 + view.getUint16(p + 2);
      }
    }
    off = e;
  }
  return false;
}

function ipBytes(ip) {
  if (ip.includes(':')) {
    const parts = ip.split('::');
    const exp = (str) => (str ? str.split(':').filter(Boolean).map((h) => parseInt(h, 16) & 0xffff) : []);
    const l = exp(parts[0] || '');
    const r = parts.length > 1 ? exp(parts[1] || '') : [];
    const z = Math.max(0, 8 - l.length - r.length);
    const w = [...l, ...new Array(z).fill(0), ...r].slice(0, 8);
    const out = new Uint8Array(16);
    for (let i = 0; i < 8; i++) { out[i * 2] = (w[i] >> 8) & 0xff; out[i * 2 + 1] = w[i] & 0xff; }
    return out;
  }
  return Uint8Array.from(ip.split('.').map((n) => Number(n) & 0xff));
}

function addEcs(buf, ecs) {
  const isV6 = ecs.ip.includes(':');
  const fam = isV6 ? 2 : 1;
  const pre = Math.max(0, Math.min(isV6 ? 128 : 32, ecs.prefix));
  const full = ipBytes(ecs.ip);
  const used = Math.ceil(pre / 8);
  const addr = new Uint8Array(used);
  for (let i = 0; i < used; i++) {
    let b = full[i] || 0;
    const rem = pre - i * 8;
    if (rem < 8) b &= (0xff << (8 - rem)) & 0xff;
    addr[i] = b;
  }
  const ecsLen = 4 + addr.length;
  const optLen = 4 + ecsLen;
  const rr = new Uint8Array(11 + optLen);
  const ov = new DataView(rr.buffer);
  rr[0] = 0;
  ov.setUint16(1, 41);
  ov.setUint16(3, 1232);
  ov.setUint32(5, 0);
  ov.setUint16(9, optLen);
  ov.setUint16(11, 8);
  ov.setUint16(13, ecsLen);
  ov.setUint16(15, fam);
  rr[17] = pre;
  rr[18] = 0;
  rr.set(addr, 19);

  const out = new Uint8Array(buf.byteLength + rr.length);
  out.set(new Uint8Array(buf), 0);
  out.set(rr, buf.byteLength);
  new DataView(out.buffer).setUint16(10, new DataView(out.buffer).getUint16(10) + 1);
  return out.buffer;
}

function b64UrlToBuf(s) {
  const p = s.replace(/-/g, '+').replace(/_/g, '/');
  const m = p.length % 4;
  const bin = atob(m ? p + '='.repeat(4 - m) : p);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

function bufToB64Url(buf) {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
