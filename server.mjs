// tokenboard —— 独立的 Token 用量看板服务
// 端口默认 127.0.0.1:3081，零 npm 依赖（node:http + node:sqlite）。
//
//   GET  /                        看板页（www/index.html）
//   GET  /api/stats?from&to&src   聚合数据
//   GET  /api/model?model=...     单个模型详情
//   GET  /api/day?day=&src        单日体检
//   GET  /api/health              健康检查 + 已扫到的来源 + 上次同步时间
//   GET  /api/config              模型列表（给前端 buildModelList 用）
//   GET  /api/settings            读配置（扫描器 / 路径）
//   POST /api/settings            写配置（强制 application/json + 同源）
//   POST /api/sync                手动扫描一次
//   POST /api/discover            探测本机 agent 目录（单飞，有超时）
//
// 每日自动扫描：启动时先跑一次，之后每天 config.dayRoll 时刻（默认 01:00）再扫。
// 安全前提：只绑 127.0.0.1；Host 白名单 + POST 校验 Content-Type/Origin，防 CSRF 与 DNS rebinding。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openDb, localDay } from './db.mjs';
import { aggregate } from './stats.mjs';
import { runSyncInWorker, loadCfg } from './sync.mjs';
import { CATALOG, normalizeSettings, writeCfgRaw, readCfgRaw } from './settings.mjs';
import { Worker } from 'node:worker_threads';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WWW = path.join(HERE, 'www');

const VERSION = '1.0.0';
const cfg = loadCfg();
const DB_PATH = path.resolve(HERE, cfg.db || 'data/tokenboard.db');
const db = openDb(DB_PATH);

function log(...a) {
  const s = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  console.log(`[${s}]`, ...a);
}

// 模型别名：三个 deepseek 名字合成一个（见 config.modelAliases）
function aliasFn(v) {
  const m = cfg.modelAliases;
  return (m && m[v]) ? m[v] : v;
}

// ---- 聚合缓存（同一区间 10 分钟内不重复算；同步完成后会整体清掉） ------------------
const statsCache = new Map();
const STATS_TTL = 10 * 60 * 1000;
const STATS_MAX = 24;
function statsCacheGet(k) {
  const h = statsCache.get(k);
  if (!h) return null;
  if (Date.now() - h.at > STATS_TTL) { statsCache.delete(k); return null; }
  return h.val;
}
function statsCacheSet(k, v) {
  if (statsCache.size >= STATS_MAX) {
    const oldest = statsCache.keys().next().value;
    if (oldest !== undefined) statsCache.delete(oldest);
  }
  statsCache.set(k, { at: Date.now(), val: v });
}
const modelCache = new Map();
function modelCacheSet(k, v) {
  if (modelCache.size >= STATS_MAX) {
    const oldest = modelCache.keys().next().value;
    if (oldest !== undefined) modelCache.delete(oldest);
  }
  modelCache.set(k, { at: Date.now(), val: v });
}
function clearStatsCache() { statsCache.clear(); dayCache.clear(); modelCache.clear(); }

// /api/stats 未命中缓存时的聚合放 worker 线程：大区间冷算 1–3 秒的同步 CPU，
// 留在主线程会把期间所有请求一起堵住（A-03）。worker 起不来或出错就回退主线程现算。
function aggregateInWorker(from, to, src, buildMain) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (done) return; done = true; resolve(v); };
    let w;
    try {
      w = new Worker(path.join(HERE, 'aggregate-worker.mjs'), {
        workerData: { dbPath: DB_PATH, from, to, src, aliases: cfg.modelAliases || {} }
      });
    } catch { return finish(buildMain()); }
    const kill = setTimeout(() => { try { w.terminate(); } catch {} finish(buildMain()); }, 30000);
    kill.unref();
    w.on('message', m => {
      if (m && m.ok) finish(m.val); else finish(buildMain());
    });
    w.on('error', () => finish(buildMain()));
    w.on('exit', () => { clearTimeout(kill); if (!done) finish(buildMain()); });
  });
}

// ---- 单日体检（/api/day）：某一天的读数 + 会话清单 + 近 30 天序列 ----------------
// 会话标题只在 WorkBuddy 的 workbuddy.db 里有（sessions 表 id→title/custom_title/cwd），
// 只读打开、懒加载；文件不在或没这张表就当没有标题，不影响其它字段。
let wbDb = null, wbDbTried = false;
function wbTitle(id) {
  if (typeof id !== 'string' || !id) return null;
  if (!wbDbTried) {
    wbDbTried = true;
    try {
      const p = path.join(os.homedir(), '.workbuddy', 'workbuddy.db');
      if (fs.existsSync(p)) wbDb = new DatabaseSync(p, { readOnly: true });
    } catch { wbDb = null; }
  }
  if (!wbDb) return null;
  try {
    return wbDb.prepare('SELECT title, custom_title, cwd FROM sessions WHERE id = ?').get(id) || null;
  } catch { return null; }
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const dayCache = new Map();
function numParam(u, key, dflt) {
  const v = u.searchParams.get(key);
  if (v == null || v === '') return dflt;
  if (!/^\d{1,15}$/.test(v)) return null;
  return +v;
}
function isRealDay(s) {
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(y, m - 1, d);
  return t.getFullYear() === y && t.getMonth() === m - 1 && t.getDate() === d;
}

function dayOfLocal(ms) {
  const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime();
}

function buildDay(day, src) {
  const t0 = new Date(day + 'T00:00:00').getTime();
  if (Number.isNaN(t0)) return null;
  const from = dayOfLocal(t0), to = from + 864e5;
  const rows = db.range(from, to, src);
  const ok = r => r.status == null || (r.status >= 200 && r.status < 300);
  let tok = 0, reqs = 0, fail = 0, inp = 0, out = 0, ch = 0, cost = 0, rated = 0;
  let first = null, last = null;
  const hours = new Array(24).fill(0);
  const mm = new Map(), ss = new Map();
  const turns = new Set();
  for (const r of rows) {
    const tk = (r.in_tok | 0) + (r.out_tok | 0);
    if (first == null || r.ts < first) first = r.ts;
    if (last == null || r.ts > last) last = r.ts;
    hours[new Date(r.ts).getHours()] += tk;
    const mid = aliasFn(r.model);
    let m = mm.get(mid);
    if (!m) { m = { id: mid, tok: 0, reqs: 0 }; mm.set(mid, m); }
    m.tok += tk;
    if (r.status != null) rated++;
    if (ok(r)) { m.reqs++; reqs++; tok += tk; inp += r.in_tok | 0; out += r.out_tok | 0; ch += r.cache_hit | 0; cost += r.cost || 0; }
    else fail++;
    if (r.turn) turns.add(r.turn);
    const sid = r.session || '';
    let s = ss.get(sid);
    if (!s) { s = { id: sid, n: 0, tok: 0, a: r.ts, b: r.ts, ch: r.channel || '', models: {} }; ss.set(sid, s); }
    s.n++; s.tok += tk;
    if (r.ts < s.a) s.a = r.ts;
    if (r.ts > s.b) s.b = r.ts;
    s.models[mid] = (s.models[mid] || 0) + tk;
  }
  const sessions = [...ss.values()].map(s => {
    const mid = Object.entries(s.models).sort((a, b) => b[1] - a[1])[0];
    const t = wbTitle(s.id);
    const cwd = t && t.cwd ? String(t.cwd).split(/[\\/]/).filter(Boolean).slice(-1)[0] : '';
    return {
      id: s.id, title: t ? String(t.custom_title || t.title || '').slice(0, 80) : '',
      cwd, ch: s.ch, n: s.n, tok: s.tok, a: s.a, b: s.b, model: mid ? mid[0] : ''
    };
  });
  sessions.sort((a, b) => (a.a || 0) - (b.a || 0));

  // 近 30 天（含当天）的每日 token 序列，给卡片画 30 天条和算「日均 / 昨天」用
  const seriesFrom = from - 29 * 864e5;
  const srows = db.range(seriesFrom, to, src);
  const sdays = [];
  for (let t = seriesFrom; t < to; t += 864e5) sdays.push(localDay(t));
  const sTok = sdays.map(() => 0), sReq = sdays.map(() => 0);
  const sSess = sdays.map(() => new Set());
  const si = new Map(sdays.map((k, i) => [k, i]));
  for (const r of srows) {
    if (!ok(r)) continue;
    const d = localDay(r.ts), i = si.get(d);
    if (i == null) continue;
    sTok[i] += (r.in_tok | 0) + (r.out_tok | 0); sReq[i]++;
    if (r.session) sSess[i].add(r.session);
  }

  return {
    day, from, to, src,
    tok, reqs, fail, rated, inp, out, ch, cost,
    sess: sessions.length, turns: turns.size,
    first, last, hours,
    models: [...mm.values()].sort((a, b) => b.tok - a.tok),
    sessions,
    series: { days: sdays, tok: sTok, reqs: sReq, sess: sSess.map(s => s.size) },
    gen: Date.now()
  };
}

function getDay(day, src) {
  const ck = day + '|' + (src || 'all');
  const hit = dayCache.get(ck);
  if (hit && Date.now() - hit.at < STATS_TTL) return hit.val;
  const val = buildDay(day, src || 'all');
  if (!val) return null;
  if (dayCache.size >= 60) dayCache.delete(dayCache.keys().next().value);
  dayCache.set(ck, { at: Date.now(), val });
  return val;
}

function json(res, code, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(s),
    'cache-control': 'no-store'
  });
  res.end(s);
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

// 上次同步时间（用于页面打开时判断要不要自动补一次）
let lastSyncAt = 0;
const STALE_MS = 10 * 60 * 1000;

// ---- 本机同源闸 ------------------------------------------------------------
let discovering = false;
const HOST_ALLOW = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
function hostName(h) {
  const s = String(h || '').trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('[')) { const i = s.indexOf(']'); return i > 0 ? s.slice(0, i + 1) : s; }
  return s.split(':')[0];
}
function hostOk(req) { return HOST_ALLOW.has(hostName(req.headers.host)); }
function originOk(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try {
    const u = new URL(o);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (!HOST_ALLOW.has(hostName(u.host))) return false;
    return u.host.toLowerCase() === String(req.headers.host || '').toLowerCase();
  } catch { return false; }
}
function readBody(req, limitBytes = 65536) {
  return new Promise(resolve => {
    let size = 0, over = false;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limitBytes) { over = true; return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(over ? { over: true } : { buf: Buffer.concat(chunks).toString('utf8') }));
    req.on('error', () => resolve({ err: '读取请求体失败' }));
  });
}

const server = http.createServer(async (req, res) => {
  if (!hostOk(req)) return json(res, 403, { error: 'Host 不被允许（只接受 127.0.0.1 / localhost）' });
  if (req.method === 'POST') {
    const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (ct !== 'application/json') return json(res, 415, { error: 'Content-Type 必须是 application/json' });
    if (!originOk(req)) return json(res, 403, { error: 'Origin 与 Host 不同源' });
  }
  let u, p;
  try {
    u = new URL(req.url, 'http://127.0.0.1');
    p = u.pathname;
  } catch {
    // 畸形 URL（如 --path-as-is 的 `//`）：先明确回 400，再断开，不让连接悬着（C-04）
    try {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'connection': 'close' });
      res.end('{"error":"请求 URL 不合法"}', () => { try { req.socket.end(); } catch {} });
    } catch { try { req.destroy(); } catch {} }
    return;
  }
  try {
    if (p === '/api/health') {
      const c = db.count('all');
      return json(res, 200, {
        ok: true,
        uptime: Math.round(process.uptime()),
        db: path.basename(DB_PATH), rows: c.n, first: c.a, last: c.b,
        sources: db.bySrc(),
        lastSync: lastSyncAt,
        scanners: cfg.scanners || [],
        version: VERSION
      });
    }

    if (p === '/api/config') {
      // 前端 buildModelList 要 CONF.models / CONF.channels；独立看板没有网关配置，
      // 给空数组就行（模型排序靠 A.models）。v1 先这样，等要显示配置再补。
      return json(res, 200, { channels: [], models: [] });
    }

    if (p === '/api/stats') {
      const now = Date.now();
      const dayStart = ms => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
      const qFrom = numParam(u, 'from', now - 29 * 864e5);
      const qTo = numParam(u, 'to', now + 864e5);
      if (qFrom == null || qTo == null) return json(res, 400, { error: 'from / to 必须是毫秒时间戳数字' });
      const from = dayStart(qFrom);
      const to = dayStart(qTo);
      if (to <= from) return json(res, 400, { error: 'to 必须晚于 from' });
      if (to - from > 400 * 864e5) return json(res, 400, { error: '区间最长 400 天（更早的数据请分段查看）' });
      const src = u.searchParams.get('src') || 'all';
      const ck = from + '|' + to + '|' + src;
      const hit = statsCacheGet(ck);
      if (hit) {
        res.setHeader('x-stats-cache', 'hit');
        return json(res, 200, hit);
      }
      const val = await aggregateInWorker(from, to, src, () =>
        aggregate(db.range(from, to, src), from, to, { aliases: aliasFn }));
      statsCacheSet(ck, val);
      res.setHeader('x-stats-cache', 'miss');
      return json(res, 200, val);
    }

    if (p === '/api/model') {
      const now = Date.now();
      const dayStart = ms => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
      const qFrom = numParam(u, 'from', now - 29 * 864e5);
      const qTo = numParam(u, 'to', now + 864e5);
      if (qFrom == null || qTo == null) return json(res, 400, { error: 'from / to 必须是毫秒时间戳数字' });
      const from = dayStart(qFrom);
      const to = dayStart(qTo);
      if (to <= from) return json(res, 400, { error: 'to 必须晚于 from' });
      if (to - from > 400 * 864e5) return json(res, 400, { error: '区间最长 400 天' });
      const mid = u.searchParams.get('model') || '';
      const src = u.searchParams.get('src') || 'all';
      if (!mid) return json(res, 400, { error: '缺少 model' });

      // 按别名归一后再筛：点开 deepseek-v4.1-flash 抽屉时要把三个名字的用量一起算；
      // 模型名大小写按前端同一口径（小写归并），避免 minimax-m4 / MiniMax-M4 抽屉少算
      const midLow = mid.toLowerCase();
      const mck = from + '|' + to + '|' + src + '|' + midLow;
      const mhit = modelCache.get(mck);
      if (mhit && Date.now() - mhit.at < STATS_TTL) return json(res, 200, mhit.val);
      const rows = db.range(from, to, src).filter(r => String(aliasFn(r.model || '')).toLowerCase() === midLow);
      const ok = r => r.status == null || (r.status >= 200 && r.status < 300);
      let tot = 0, reqs = 0, fail = 0, rated = 0, inp = 0, out = 0, ch = 0, cost = 0;
      const sizes = [], ss = new Set(), st = new Set();
      // 与 stats.mjs buildKeys 同为本地日期口径（toISOString 会按 UTC 少一天）
      const dayKeys = [];
      for (let t = from; t < to && dayKeys.length < 400; t += 864e5) {
        const dd = new Date(t);
        dayKeys.push(dd.getFullYear() + '-' + String(dd.getMonth() + 1).padStart(2, '0') + '-' + String(dd.getDate()).padStart(2, '0'));
      }
      if (!dayKeys.length) {
        const dd = new Date(to - 864e5);
        dayKeys.push(dd.getFullYear() + '-' + String(dd.getMonth() + 1).padStart(2, '0') + '-' + String(dd.getDate()).padStart(2, '0'));
      }
      const daily = dayKeys.map(() => 0);
      const di = new Map(dayKeys.map((k, i) => [k, i]));

      for (const r of rows) {
        const tk = (r.in_tok | 0) + (r.out_tok | 0);
        if (r.status != null) rated++;
        if (ok(r)) { reqs++; tot += tk; sizes.push(tk); inp += r.in_tok | 0; out += r.out_tok | 0; ch += r.cache_hit | 0; cost += r.cost || 0; }
        else fail++;
        if (r.session) ss.add(r.session);
        if (r.turn) st.add(r.turn);
        const ix = di.get(r.day);
        if (ix != null) daily[ix] += tk;

      }

      sizes.sort((a, b) => a - b);
      const qv = p => (sizes.length ? sizes[Math.min(sizes.length - 1, Math.max(0, Math.round((sizes.length - 1) * p)))] : 0);

      const hist = (() => {
        if (!sizes.length) return [];
        const lo = Math.log10(Math.max(1, sizes[0]));
        const hi = Math.max(lo + 0.3, Math.log10(Math.max(10, sizes[sizes.length - 1])));
        const n = 12, step = (hi - lo) / n;
        const arr = Array.from({ length: n }, (_, i) => ({
          from: Math.round(Math.pow(10, lo + i * step)),
          to: Math.round(Math.pow(10, lo + (i + 1) * step)),
          n: 0
        }));
        for (const v of sizes) {
          let i = Math.floor((Math.log10(Math.max(1, v)) - lo) / step);
          if (i < 0) i = 0; if (i >= n) i = n - 1;
          arr[i].n++;
        }
        return arr;
      })();

      const payload = {
        id: mid, from, to, days: dayKeys.length,
        tok: tot, reqs, fail, rated, inp, out, hit: ch, cost,
        sessN: ss.size, turnN: st.size,
        p50: qv(0.5), p90: qv(0.9), hist,
        daily, dayKeys
      };
      modelCacheSet(mck, payload);
      return json(res, 200, payload);
    }

    if (p === '/api/day') {
      // 单日体检：/api/day?day=YYYY-MM-DD&src=all
      // 默认取「今天」（本地日期）；传的日期没有数据也返回空读数（不算错），前端显示空态。
      const src = u.searchParams.get('src') || 'all';
      const day = u.searchParams.get('day') || localDay(Date.now());
      if (!DAY_RE.test(day) || !isRealDay(day)) return json(res, 400, { error: '日期不合法（要 YYYY-MM-DD 的真实日期）' });
      const val = getDay(day, src);
      if (!val) return json(res, 400, { error: '日期不合法' });
      return json(res, 200, val);
    }

    if (p === '/api/settings' && req.method === 'GET') {
      const cur = readCfgRaw();
      return json(res, 200, {
        ok: true,
        scanners: cur.scanners || [],
        scanPaths: cur.scanPaths || {},
        catalog: CATALOG
      });
    }

    if (p === '/api/settings' && req.method === 'POST') {
      const rb = await readBody(req, 65536);
      if (rb.over) return json(res, 413, { ok: false, error: '请求体超过 64KB' });
      if (rb.err) return json(res, 400, { ok: false, error: rb.err });
      let data;
      try { data = JSON.parse(rb.buf || '{}'); } catch { return json(res, 400, { ok: false, error: '不是合法 JSON' }); }
      const norm = normalizeSettings(data, readCfgRaw());
      const cur = readCfgRaw();
      const next = { ...cur, scanPaths: norm.scanPaths, scanners: norm.scanners };
      try { writeCfgRaw(next); } catch (e) { return json(res, 500, { ok: false, error: '写配置失败：' + e.message }); }
      // cfg 是启动时读的常量，这里就地刷新：/api/health 的 scanners 等立刻生效
      Object.assign(cfg, next);
      // 被关掉的来源：连历史行一起清掉（delSrc），否则看板上「已停用的来源」数字还在
      const purged = [];
      try {
        const known = new Set(db.bySrc().map(r => r.src));
        const mapSrc = name => (name === 'dsh' ? 'gw' : name);
        const keep = new Set(norm.scanners.map(mapSrc));
        for (const srcName of known) {
          if (srcName === 'wb' && norm.scanners.includes('wb')) continue;
          if (!keep.has(srcName)) {
            const n = db.delSrc(srcName);
            if (n) purged.push({ src: srcName, rows: n });
          }
        }
        if (purged.length) { clearStatsCache(); log('已清理停用来源的历史行：' + JSON.stringify(purged)); }
      } catch (e) { log('清理停用来源失败：' + e.message); }
      log('设置已保存：scanners=' + norm.scanners.join(',') + ' scanPaths=' + JSON.stringify(norm.scanPaths));
      return json(res, 200, { ok: true, scanPaths: norm.scanPaths, scanners: norm.scanners, warnings: norm.warnings, purged });
    }

    if (p === '/api/discover' && req.method === 'POST') {
      if (discovering) return json(res, 200, { ok: false, busy: true, error: '已有探测在跑，稍后再试' });
      discovering = true;
      const t = Date.now();
      try {
        const r = await new Promise(resolve => {
          const w = new Worker(path.join(HERE, 'discover-worker.mjs'));
          let done = null;
          const kill = setTimeout(() => { done = { ok: false, error: '探测超过 60 秒，已终止' }; try { w.terminate(); } catch {} }, 60000);
          kill.unref();
          w.on('message', m => { done = m; });
          w.on('error', e => { done = { ok: false, error: (e && e.message) || String(e) }; });
          w.on('exit', () => { clearTimeout(kill); resolve(done || { ok: false, error: '探测无结果退出' }); });
        });
        if (r && r.ok) log(`已知来源目录检查完成：${r.known.length} 项中 ${r.known.filter(k => k.exists).length} 项存在 · ${Date.now() - t}ms`);
        return json(res, r && r.ok ? 200 : 500, r);
      } finally {
        discovering = false;
      }
    }

    if (p === '/api/sync' && req.method === 'POST') {
      log('手动同步触发');
      const r = await runSyncInWorker({ log });
      if (r.busy) return json(res, 200, { ok: true, busy: true });
      if (r.ok) {
        lastSyncAt = r.at || Date.now();
        clearStatsCache();
      }
      return json(res, r.ok ? 200 : 500, r.ok ? r : { ok: false, error: r.error, failed: r.failed || 0, results: r.results || [] });
    }

    // ---- 静态页面 ----
    if (req.method === 'GET' || req.method === 'HEAD') {
      let file = null;
      if (p === '/' || p === '/index.html') file = 'index.html';
      else if (p === '/_shared.css' || p === '/_shared.js') file = p.slice(1);
      else if (p === '/snapshot') {
        // 静态快照（双击可开的那份）
        const snap = path.join(path.dirname(DB_PATH), '看板快照.html');
        if (fs.existsSync(snap)) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          return res.end(fs.readFileSync(snap));
        }
      }
      if (file) {
        try {
          const buf = fs.readFileSync(path.join(WWW, file));
          let body = buf;
          let type = TYPES[path.extname(file)] || 'application/octet-stream';
          if (file === 'index.html') {
            // 页面打开时如果数据放久了，注入 __GW_AUTOSYNC__ 让页面过几秒自己重拉
            const stale = Date.now() - lastSyncAt > STALE_MS;
            if (stale) {
              // 后台补一次，不阻塞响应
              runSyncInWorker({ log }).then(r => {
                if (r.ok) { lastSyncAt = r.at || Date.now(); clearStatsCache(); }
              }).catch(() => {});
            }
            const html = buf.toString('utf8').replace(/<\/head>/i,
              (stale ? '<script>window.__GW_AUTOSYNC__=1;</script>\n' : '') + '</head>');
            body = Buffer.from(html, 'utf8');
          }
          res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
          return res.end(req.method === 'HEAD' ? undefined : body);
        } catch (e) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          return res.end('not found');
        }
      }
    }

    json(res, 404, { error: 'not found' });
  } catch (e) {
    log('处理异常', p, e.message);
    try { json(res, 500, { error: e.message }); } catch {}
  }
});

// ---- 每日自动扫描 -----------------------------------------------------------
// 启动先跑一次（补上停机期间的）；之后每天 dayRoll 时刻再跑。
function scheduleDaily() {
  const hm = String(cfg.dayRoll || '01:00').split(':');
  // 「00:30」的 00 是合法小时，不能被 || 兜成 1 点（P-09）；非法值才回退 01:00
  const hhN = Number(hm[0]), mmN = Number(hm[1]);
  const hh = (hm[0] !== '' && Number.isInteger(hhN) && hhN >= 0 && hhN <= 23) ? hhN : 1;
  const mm = (hm[1] !== '' && Number.isInteger(mmN) && mmN >= 0 && mmN <= 59) ? mmN : 0;
  const next = () => {
    const d = new Date();
    d.setHours(hh, mm, 0, 0);
    if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
    return d.getTime() - Date.now();
  };
  const tick = () => {
    setTimeout(async () => {
      log('每日自动扫描开始');
      try {
        const r = await runSyncInWorker({ log });
        if (r.ok) {
          lastSyncAt = r.at || Date.now();
          clearStatsCache();
          log('每日自动扫描' + (r.partial ? '部分完成' : '完成'), '入库 ' + (r.totalAdded || 0) + ' 条',
            r.partial ? ('失败来源 ' + r.failed + ' 个') : '', r.ms + 'ms');
        } else log('每日自动扫描失败', r.error || ('失败来源 ' + (r.failed || 0) + ' 个'), r.busy ? '' : (r.error ? '' : ''));
      } catch (e) {
        log('每日自动扫描失败', e.message);
      }
      tick();
    }, next()).unref();
  };
  tick();
}

bootstrap();

function bootstrap() {
  const host = cfg.listen?.host || '127.0.0.1';
  const port = +(process.env.TB_PORT || cfg.listen?.port || 3081);

  process.on('unhandledRejection', (e) => log('未处理的 rejection', (e && e.message) || String(e)));
  server.requestTimeout = 120000;
  server.headersTimeout = 30000;
  server.on('error', e => {
    if (e.code === 'EADDRINUSE') {
      log(`端口 ${port} 已被占用，本实例退出（换端口用环境变量 TB_PORT 或改 config.json 的 listen.port）`);
      process.exit(3);
    }
    log('服务错误', e.message);
  });

  server.listen(port, host, async () => {
    log(`tokenboard 已启动 http://${host}:${port}  库=${DB_PATH}`);
    try {
      const gone = db.raw.prepare('SELECT file FROM ingest_state').all().filter(r => {
        if (String(r.file).startsWith('codex:thread:')) return false;
        try { return !fs.existsSync(r.file); } catch { return false; }
      });
      if (gone.length) {
        const del = db.raw.prepare('DELETE FROM ingest_state WHERE file = ?');
        let rows = 0;
        db.raw.exec('BEGIN');
        for (const g of gone) { rows += db.delFile(g.file); del.run(g.file); }
        db.raw.exec('COMMIT');
        log(`清理已不存在文件的 ingest_state ${gone.length} 条、对应旧行 ${rows} 行`);
      }
    } catch (e) { log('清理 ingest_state 失败：' + e.message); }
    const c = db.count('all');
    log(`已有 ${c.n} 条记录`);
    if (cfg.syncOnStart !== false) {
      try {
        // worker 里跑：扫描完它自己会把静态快照重烘一遍，主线程不阻塞
        const r = await runSyncInWorker({ log });
        if (r.ok) { lastSyncAt = r.at || Date.now(); clearStatsCache(); log('启动扫描完成', '入库 ' + (r.totalAdded || 0) + ' 条', r.partial ? ('（' + r.failed + ' 个来源失败）') : ''); }
        else if (r.busy) { /* 上一轮还没完，随它 */ }
        else log('启动扫描失败：' + (r.error || '未知'));
      } catch (e) {
        log('启动扫描失败', e.message);
      }
    } else {
      lastSyncAt = Date.now();
      // 不扫描时至少烘一份静态快照（页面双击兜底），同样放 worker 里
      runSyncInWorker({ log, snapOnly: true }).catch(() => {});
    }
    scheduleDaily();
  });
}
