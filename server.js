'use strict';
/* GeoAI 数学画板 · 服务端
   1) 静态托管 math.html（含 screenshots 等资源）；
   2) /api/deepseek/* 代理：服务端注入 API Key，浏览器永远拿不到；
   3) 每人每天 token 配额（默认 10 万），日期与用量全部按服务器时钟计算（Asia/Shanghai）。

   只需 Node.js 20，无第三方依赖。环境变量：
   - AI_KEY              必填，DeepSeek API Key
   - DAILY_TOKEN_LIMIT   可选，每人每日上限，默认 100000
   - DEEPSEEK_BASE       可选，默认 https://api.deepseek.com
   - PORT                由平台注入（默认 8000）
*/
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 8000);
const ROOT = __dirname;
/* 平台不允许把密钥写进执行配置的 environment，所以支持随包装一个 secret.js
   （只在构建目录里生成，不进仓库）；两者都没有时服务仍启动，但代理返回 503。 */
let AI_KEY = String(process.env.AI_KEY || '').trim();
if (!AI_KEY) {
  try { AI_KEY = String(require('./secret').AI_KEY || '').trim(); } catch (e) { /* 没有 secret.js 也照常启动 */ }
}
const DAILY_LIMIT = Math.max(1, Number(process.env.DAILY_TOKEN_LIMIT || 100000));
const UPSTREAM = String(process.env.DEEPSEEK_BASE || 'https://api.deepseek.com').replace(/\/+$/, '');
const STORE = path.join(process.env.DATA_DIR || '/tmp', 'geoai-quota.json');
const TZ = 'Asia/Shanghai';

/* ── 配额：按 uid + 服务器当天 记账 ─────────────────────────────── */
const buckets = new Map();          /* key: `${uid}|${day}` -> { used } */
const seenUid = new Set();

function dayKey(d = new Date()) {
  /* en-CA 输出 YYYY-MM-DD；显式指定时区，不依赖服务器本地时区 */
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function resetAt(d = new Date()) {
  /* 次日 00:00（Asia/Shanghai）：先求出当地日期，再用 UTC 反推 */
  const day = dayKey(d);
  const next = new Date(day + 'T00:00:00+08:00');
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString();
}
function readQuota(uid) {
  const k = uid + '|' + dayKey();
  let b = buckets.get(k);
  if (!b) { b = { used: 0 }; buckets.set(k, b); }
  return { key: k, bucket: b };
}
function consume(uid, tokens) {
  if (!(tokens > 0)) return;
  const { bucket } = readQuota(uid);
  bucket.used += Math.round(tokens);
  saveSoon();
}
let saveTimer = null;
function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const out = {};
    for (const [k, v] of buckets) out[k] = v.used;
    fsp.writeFile(STORE, JSON.stringify(out)).catch(() => { });
  }, 800);
  saveTimer.unref && saveTimer.unref();
}
(async function loadQuota() {
  try {
    const raw = await fsp.readFile(STORE, 'utf8');
    const o = JSON.parse(raw);
    for (const [k, v] of Object.entries(o || {})) if (Number.isFinite(v)) buckets.set(k, { used: Number(v) });
  } catch (e) { /* 首次运行没有存档 */ }
})();

/* ── 工具 ─────────────────────────────────────────────────────── */
function uidOf(req, res) {
  const cookie = String(req.headers.cookie || '');
  const m = /(?:^|;\s*)geo_uid=([a-f0-9]{32})/.exec(cookie);
  let uid = m && m[1];
  if (!uid) {
    uid = crypto.randomBytes(16).toString('hex');
    res.setHeader('Set-Cookie', 'geo_uid=' + uid + '; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax');
  }
  if (!seenUid.has(uid)) seenUid.add(uid);
  return uid;
}
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}
function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => {
      n += c.length;
      if (n > limit) { reject(new Error('payload too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/* ── 代理 ─────────────────────────────────────────────────────── */
async function proxy(req, res, uid) {
  if (!AI_KEY) return json(res, 503, { error: { message: '服务端未配置 AI_KEY，请联系管理员' } });
  const sub = req.url.slice('/api/deepseek'.length) || '/';   /* /v1/chat/completions */
  if (!/^\/v1\/[a-z0-9/_\-.]+$/i.test(sub)) return json(res, 404, { error: { message: '未知接口' } });

  const q = readQuota(uid);
  const remaining = Math.max(0, DAILY_LIMIT - q.bucket.used);
  if (remaining <= 0) {
    return json(res, 429, {
      error: {
        message: '今日免费额度已用完（' + DAILY_LIMIT + ' tokens/人/天，按服务器时间次日 00:00 重置），可以明天再来，或在设置里换成自己的 API Key',
        code: 'daily_quota_exceeded',
        limit: DAILY_LIMIT, used: q.bucket.used, reset_at: resetAt(),
      },
    });
  }

  let body;
  try { body = await readBody(req); } catch (e) { return json(res, 413, { error: { message: '请求体过大' } }); }

  let payload = null;
  try { payload = body.length ? JSON.parse(body.toString('utf8')) : null; } catch (e) { payload = null; }
  if (payload && typeof payload === 'object') {
    /* 剩余额度不足时收紧 max_tokens，避免单次就把额度用穿 */
    const want = Number(payload.max_tokens) || 8192;
    payload.max_tokens = Math.max(1, Math.min(want, remaining));
    if (payload.stream === true) payload.stream_options = Object.assign({}, payload.stream_options, { include_usage: true });
    body = Buffer.from(JSON.stringify(payload), 'utf8');
  }

  const target = new URL(UPSTREAM + sub);
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    authorization: 'Bearer ' + AI_KEY,
    accept: String(req.headers.accept || (payload && payload.stream ? 'text/event-stream' : 'application/json')),
  };
  const ctrl = new AbortController();
  res.on('close', () => ctrl.abort());
  const timer = setTimeout(() => ctrl.abort(), 180000);

  let up;
  try {
    up = await fetch(target, { method: 'POST', headers, body, signal: ctrl.signal });
  } catch (e) {
    clearTimeout(timer);
    return json(res, 502, { error: { message: '上游服务不可达：' + ((e && e.message) || e) } });
  }

  if (!up.ok) {
    clearTimeout(timer);
    const text = await up.text().catch(() => '');
    res.writeHead(up.status, { 'content-type': up.headers.get('content-type') || 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(text);
  }

  const ctype = up.headers.get('content-type') || '';

  /* 非流式：整包读回，按 usage 记账 */
  if (!/text\/event-stream/i.test(ctype)) {
    const text = await up.text().catch(() => '');
    clearTimeout(timer);
    try {
      const j = JSON.parse(text);
      const u = j && j.usage;
      if (u) consume(uid, u.total_tokens || ((u.prompt_tokens || 0) + (u.completion_tokens || 0)));
    } catch (e) { }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(text);
  }

  /* 流式：边转发边嗅探 usage，结束后记账 */
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
  const dec = new TextDecoder('utf-8');
  let buf = '', usage = null, outChars = 0;
  try {
    for await (const chunk of up.body) {
      res.write(chunk);
      buf += dec.decode(chunk, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const pl = t.slice(5).trim();
        if (!pl || pl === '[DONE]') continue;
        try {
          const j = JSON.parse(pl);
          if (j.usage) usage = j.usage;
          const d = j.choices && j.choices[0] && (j.choices[0].delta || {});
          if (d && typeof d.content === 'string') outChars += d.content.length;
        } catch (e) { }
      }
    }
  } catch (e) {
    res.write('data: ' + JSON.stringify({ error: { message: '上游连接中断' } }) + '\n\n');
  } finally {
    clearTimeout(timer);
    if (usage) consume(uid, usage.total_tokens || ((usage.prompt_tokens || 0) + (usage.completion_tokens || 0)));
    else consume(uid, Math.ceil(outChars / 3));    /* 上游没给 usage 时按输出粗略折算，防止白用 */
    res.end();
  }
}

/* ── 静态 ─────────────────────────────────────────────────────── */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
};
async function serveStatic(req, res) {
  let rel = decodeURIComponent((req.url || '/').split('?')[0]);
  if (rel === '/' || rel === '') rel = '/math.html';
  const file = path.resolve(ROOT, '.' + rel);
  if (!file.startsWith(ROOT + path.sep)) { res.writeHead(403); return res.end('forbidden'); }
  const ext = path.extname(file).toLowerCase();
  if (!MIME[ext]) { res.writeHead(404); return res.end('not found'); }
  try {
    const st = await fsp.stat(file);
    if (!st.isFile()) throw new Error('not a file');
    res.writeHead(200, {
      'content-type': MIME[ext], 'content-length': st.size,
      'cache-control': ext === '.html' ? 'no-store' : 'public, max-age=86400',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  } catch (e) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
}

/* ── 路由 ─────────────────────────────────────────────────────── */
const server = http.createServer(async (req, res) => {
  const uid = uidOf(req, res);
  const url = req.url || '/';
  try {
    if (url === '/api/quota' || url.startsWith('/api/quota?')) {
      const q = readQuota(uid);
      return json(res, 200, {
        limit: DAILY_LIMIT, used: q.bucket.used,
        remaining: Math.max(0, DAILY_LIMIT - q.bucket.used),
        reset_at: resetAt(), server_time: new Date().toISOString(), timezone: TZ,
      });
    }
    if (url.startsWith('/api/deepseek/')) {
      if (req.method !== 'POST') return json(res, 405, { error: { message: 'method not allowed' } });
      return proxy(req, res, uid);
    }
    if (url.startsWith('/api/')) return json(res, 404, { error: { message: 'not found' } });
    return serveStatic(req, res);
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: { message: 'server error: ' + ((e && e.message) || e) } });
    else res.end();
  }
});
server.listen(PORT, '0.0.0.0', () => {
  console.log('[geoai] listening on ' + PORT + ' · quota ' + DAILY_LIMIT + '/day · upstream ' + UPSTREAM + ' · key ' + (AI_KEY ? 'set' : 'MISSING'));
});
