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
import { aggregate, modelDetail } from './stats.mjs';
import { runSyncInWorker, loadCfg, getLastSync } from './sync.mjs';
import { CATALOG, normalizeSettings, writeCfgRaw, readCfgRaw } from './settings.mjs';
import { startInbox } from './inbox.mjs';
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
// P4 A-05：必须用 hasOwnProperty 查表——模型名取到 constructor / __proto__ / toString 时，
// 裸属性查表会返回 Object.prototype 上的函数/对象，把 JSON 里的 id 弄丢、整页白屏。
function aliasFn(v) {
  const m = cfg.modelAliases;
  if (m && typeof m === 'object' && Object.prototype.hasOwnProperty.call(m, v)) return m[v];
  return v;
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

// /api/stats 与 /api/model 未命中缓存时的冷算放 worker 线程：大区间冷算 1–3 秒的同步 CPU，
// 留在主线程会把期间所有请求一起堵住（A-03 / A-06）。worker 起不来或出错就回退主线程现算。
// P4 A-13：并发上限 2 —— 每个 worker 会把区间内全部行读进内存，不限并发时 16 个不同 src 的
// 冷请求能起 16 个 worker 把内存和 CPU 打满；超出的排队等待（先进先出），不丢请求。
const WORKER_MAX = 2;
let workerActive = 0;
const workerQueue = [];
function runAggWorker(workerData, onFallback) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (done) return; done = true; resolve(v); };
    let w;
    try {
      w = new Worker(path.join(HERE, 'aggregate-worker.mjs'), { workerData });
    } catch { return finish(onFallback()); }
    const kill = setTimeout(() => { try { w.terminate(); } catch {} finish(onFallback()); }, 30000);
    kill.unref();
    w.on('message', m => {
      if (m && m.ok) finish(m.val); else finish(onFallback());
    });
    w.on('error', () => finish(onFallback()));
    w.on('exit', () => { clearTimeout(kill); if (!done) finish(onFallback()); });
  });
}
function aggregateInWorker(from, to, src, buildMain, model) {
  const wd = model == null
    ? { dbPath: DB_PATH, from, to, src, aliases: cfg.modelAliases || {} }
    : { mode: 'model', dbPath: DB_PATH, from, to, src, aliases: cfg.modelAliases || {}, model };
  return new Promise(resolve => {
    const start = () => {
      workerActive++;
      runAggWorker(wd, buildMain).then(v => {
        workerActive--;
        const next = workerQueue.shift();
        if (next) next();
        resolve(v);
      });
    };
    if (workerActive < WORKER_MAX) start();
    else workerQueue.push(start);
  });
}
// P4 A-13：src 只允许库里真实存在的来源（外加 all）；未知 src 直接 400，
// 否则任意 src 字符串都能造新缓存键、把 24 条缓存冲掉并持续起 worker。
function srcAllowed(src) {
  if (!src || src === 'all') return true;
  try { return db.raw.prepare('SELECT 1 FROM req WHERE src = ? LIMIT 1').get(src) != null; }
  catch { return true; }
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
  // P5-3（U-08）：多带 src_file 一列，识别子代理会话（…/<父会话id>/subagents/agent-*.jsonl）
  const rows = db.range(from, to, src, { withFile: true });
  const ok = r => r.status == null || (r.status >= 200 && r.status < 300);
  let tok = 0, reqs = 0, fail = 0, inp = 0, out = 0, ch = 0, cost = 0, rated = 0;
  let first = null, last = null;
  const hours = new Array(24).fill(0);
  // 第二十二版：每日页 24 小时柱悬浮要展示「这一小时的分模型构成」，和区间页迷你柱同款；
  // 聚合时顺手按小时 × 别名模型累加（与 hours 同一口径：所有状态的行都计入）。
  const hourModels = Array.from({ length: 24 }, () => Object.create(null));
  const mm = new Map(), ss = new Map();
  const turns = new Set();
  for (const r of rows) {
    const tk = (r.in_tok | 0) + (r.out_tok | 0);
    if (first == null || r.ts < first) first = r.ts;
    if (last == null || r.ts > last) last = r.ts;
    const hh = new Date(r.ts).getHours();
    hours[hh] += tk;
    const mid = aliasFn(r.model);
    const hm = hourModels[hh];
    hm[mid] = (Object.prototype.hasOwnProperty.call(hm, mid) ? hm[mid] : 0) + tk;
    let m = mm.get(mid);
    if (!m) { m = { id: mid, tok: 0, reqs: 0, inp: 0, ch: 0 }; mm.set(mid, m); }
    m.tok += tk;
    if (r.status != null) rated++;
    if (ok(r)) {
      m.reqs++; reqs++; tok += tk; inp += r.in_tok | 0; out += r.out_tok | 0; ch += r.cache_hit | 0; cost += r.cost || 0;
      m.inp += r.in_tok | 0; m.ch += r.cache_hit | 0;   // 第十四版：单天模型清单要逐模型缓存命中率
    }
    else fail++;
    if (r.turn) turns.add(r.turn);
    // 子代理文件（…/subagents/agent-*.jsonl）里的行按父会话 id 归并：一次任务 = 父会话 + N 个子代理，
    // 用量合计不变（不删数据），但在「用量分布」里不再拆成 N 行同名同时段的未命名会话。
    let sid = r.session || '';
    const fpath = String(r.src_file || '').replace(/\\/g, '/');
    const parts = fpath.split('/').filter(Boolean);
    const isSub = /\/subagents\//i.test(fpath);
    const subFile = isSub ? (parts[parts.length - 1] || 'x') : '';
    // 会话 id 兜底（U-08）：wb 有些行没带 sessionId，旧扫描器取了文件名前 8 位短 id，
    // 于是同一会话被拆成「全 id + 8 位短 id」两行；这里统一按文件路径还原成父会话 id：
    //   …/<父会话id>/subagents/agent-*.jsonl → 父会话 id；…/<会话id>.jsonl → 文件名去扩展名
    let canon = '';
    if (isSub) { const mm = fpath.match(/\/([^/]+)\/subagents\//); if (mm) canon = mm[1]; }
    else canon = (parts[parts.length - 1] || '').replace(/\.jsonl$/i, '');
    // 子代理文件里的行（不管自带什么 sessionId）一律归到父会话；其余行只在 sid 缺失/短 id 时按文件名还原
    if (isSub && canon) sid = canon;
    else if (canon && (!sid || sid.length <= 9)) sid = canon;
    let s = ss.get(sid);
    if (!s) { s = { id: sid, n: 0, tok: 0, a: r.ts, b: r.ts, ch: r.channel || '', models: Object.create(null), subSet: new Set(), subTok: 0 }; ss.set(sid, s); }
    if (isSub) { s.subSet.add(subFile); s.subTok += tk; }
    s.n++; s.tok += tk;
    if (r.ts < s.a) s.a = r.ts;
    if (r.ts > s.b) s.b = r.ts;
    s.models[mid] = (s.models[mid] || 0) + tk;   // mid 已在上面归一为字符串；null 原型字典不怕 'constructor'
  }
  const sessions = [...ss.values()].map(s => {
    const mid = Object.entries(s.models).sort((a, b) => b[1] - a[1])[0];
    const t = wbTitle(s.id);
    // P3-1：标题来源优先级 —— wb 会话表（custom_title/title）→ session_meta（threads.title）→
    // 项目名（usage 导出 project）→ 目录末段（cwd）→ 前端兜底「未命名会话（时段）」。
    const sm = db.getSessionMeta(s.id) || {};
    // P3-1：标题规整成单行短名（threads.title 里可能夹换行/整段粘贴内容/自动生成的 "# Files mentioned…"）
    const cleanT = x => {
      let v = String(x || '').replace(/\s+/g, ' ').trim();
      if (!v) return '';
      if (/^#|^Files mentioned by the user/i.test(v)) return '';
      if (v.length > 60) v = v.slice(0, 59) + '…';
      return v;
    };
    const wbT = t ? cleanT(t.custom_title || t.title) : '';
    const smT = sm.title ? cleanT(sm.title) : '';
    const title = (wbT || smT).slice(0, 80);
    const project = sm.project ? String(sm.project).trim().slice(0, 80) : '';
    const rawCwd = (t && t.cwd) || sm.cwd || '';
    let cwd = '';
    if (rawCwd) {
      const parts = String(rawCwd).replace(/^\\\\\?\\/, '').split(/[\\/]/).filter(Boolean);
      cwd = parts.length ? parts[parts.length - 1] : '';
    }
    return {
      id: s.id, title, project, cwd, ch: s.ch, n: s.n, tok: s.tok, a: s.a, b: s.b, model: mid ? mid[0] : '',
      sub: s.subSet.size, subTok: s.subTok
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
    first, last, hours, hourModels,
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
// 周期自动同步：config.syncEveryMin（分钟，默认 180 = 3 小时，0 = 关）。
// 与 dayRoll 的每日定点同步并存：谁先到点谁跑，撞上时后到的因 worker busy 自动让路。
let syncTimer = null, nextSyncAt = 0;
const syncEveryMinOf = c => {
  const v = Number(c && c.syncEveryMin);
  return Number.isFinite(v) && v >= 0 ? Math.min(Math.round(v), 7 * 24 * 60) : 180;
};
function fmtHM(ms) {
  const d = new Date(ms);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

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
        lastSync: lastSyncAt || getLastSync().at || 0,
        scanners: cfg.scanners || [],
        syncEveryMin: syncEveryMinOf(cfg),
        nextSyncAt: nextSyncAt || null,
        dayRoll: cfg.dayRoll || '01:00',
        inbox: cfg.inbox ? { enabled: cfg.inbox.enabled !== false, host: cfg.inbox.host || '127.0.0.1', port: cfg.inbox.port || 3082, hasToken: !!cfg.inbox.token } : null,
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
      if (!srcAllowed(src)) return json(res, 400, { error: 'src 不是库中存在的来源' });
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
      if (!srcAllowed(src)) return json(res, 400, { error: 'src 不是库中存在的来源' });

      // 按别名归一后再筛：点开 deepseek-v4.1-flash 抽屉时要把三个名字的用量一起算；
      // 模型名大小写按前端同一口径（小写归并），避免 minimax-m4 / MiniMax-M4 抽屉少算
      const midLow = mid.toLowerCase();
      const mck = from + '|' + to + '|' + src + '|' + midLow;
      const mhit = modelCache.get(mck);
      if (mhit && Date.now() - mhit.at < STATS_TTL) return json(res, 200, mhit.val);
      // P4 A-06：冷查询挪进 worker（原来主线程同步 db.range + 全量 filter 要 2.4–2.6 秒，
      // 期间 /api/health 一起假死）；算出后回主线程写缓存，回退路径用同一份 modelDetail。
      const payload = await aggregateInWorker(from, to, src,
        () => modelDetail(db.range(from, to, src), from, to, mid, aliasFn), mid);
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
        syncEveryMin: syncEveryMinOf(cur),
        dayRoll: cur.dayRoll || '01:00',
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
      const mapSrc = name => (name === 'dsh' ? 'gw' : name);
      // 被关掉的来源：连历史行 + ingest_state 一起清（delSrcFull），否则看板上「已停用来源」数字还在；
      // 且只删行不清 state 的话，重勾回时扫描器会按 state 跳过、历史几乎回不来（P0-1）。
      // body.dryRun=true 时只回「会删多少」，不写配置、不动库（前端保存前确认用）。
      let purgePlan = [];
      try { purgePlan = db.purgePlan(norm.scanners, mapSrc); } catch (e) { log('统计待清理来源失败：' + e.message); }
      if (data && data.dryRun === true) {
        return json(res, 200, { ok: true, dryRun: true, scanPaths: norm.scanPaths, scanners: norm.scanners, warnings: norm.warnings, purge: purgePlan });
      }
      const next = { ...cur, scanPaths: norm.scanPaths, scanners: norm.scanners };
      if (norm.syncEveryMin !== undefined) next.syncEveryMin = norm.syncEveryMin;
      try { writeCfgRaw(next); } catch (e) { return json(res, 500, { ok: false, error: '写配置失败：' + e.message }); }
      // cfg 是启动时读的常量，这里就地刷新：/api/health 的 scanners 等立刻生效
      const prevEvery = syncEveryMinOf(cfg);
      Object.assign(cfg, next);
      if (syncEveryMinOf(cfg) !== prevEvery) rescheduleAutoSync();
      const purged = [];
      try {
        const keep = new Set(norm.scanners.map(mapSrc));
        const known = new Set(db.bySrc().map(r => r.src));
        for (const srcName of known) {
          if (srcName === 'wb' && norm.scanners.includes('wb')) continue;
          if (!keep.has(srcName)) {
            const { rows, states } = db.delSrcFull(srcName);
            if (rows || states) purged.push({ src: srcName, rows, states });
          }
        }
        if (purged.length) { clearStatsCache(); log('已清理停用来源的历史行与扫描状态：' + JSON.stringify(purged)); }
      } catch (e) { log('清理停用来源失败：' + e.message); }
      log('设置已保存：scanners=' + norm.scanners.join(',') + ' scanPaths=' + JSON.stringify(norm.scanPaths) + (norm.syncEveryMin !== undefined ? (' syncEveryMin=' + norm.syncEveryMin) : ''));
      return json(res, 200, { ok: true, scanPaths: norm.scanPaths, scanners: norm.scanners, syncEveryMin: syncEveryMinOf(cfg), warnings: norm.warnings, purged });
    }

    if (p === '/api/discover' && req.method === 'POST') {
      if (discovering) return json(res, 200, { ok: false, busy: true, error: '已有探测在跑，稍后再试' });
      discovering = true;
      const t = Date.now();
      try {
        const r = await new Promise(resolve => {
          const w = new Worker(path.join(HERE, 'discover-worker.mjs'), { workerData: { scanPaths: cfg.scanPaths || {} } });
          let done = null;
          const kill = setTimeout(() => { done = { ok: false, error: '探测超过 60 秒，已终止' }; try { w.terminate(); } catch {} }, 60000);
          kill.unref();
          w.on('message', m => { done = m; });
          w.on('error', e => { done = { ok: false, error: (e && e.message) || String(e) }; });
          w.on('exit', () => { clearTimeout(kill); resolve(done || { ok: false, error: '探测无结果退出' }); });
        });
        if (r && r.ok) {
          // P3-5（U-07）：目录里有文件 ≠ 这个来源出过数。把库内每个来源的现有行数附在结果上，
          // 前端据此给绿标（而不是「目录存在且 files>0」）。
          const rowsBySrc = new Map();
          try { for (const s of db.bySrc()) rowsBySrc.set(s.src, s.n || 0); } catch {}
          const srcOf = id => (id === 'dsh' ? 'gw' : id);
          for (const k of r.known) k.rows = rowsBySrc.get(srcOf(k.id)) || 0;
          log(`已知来源目录检查完成：${r.known.length} 项中 ${r.known.filter(k => k.exists).length} 项存在 · ${Date.now() - t}ms`);
        }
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
      else if (p === '/_shared.css' || p === '/_shared.js' || p === '/index.css' || p === '/index.js') file = p.slice(1);
      else if (p === '/snapshot') {
        // 静态快照（双击可开的那份）
        const snap = path.join(path.dirname(DB_PATH), '看板快照.html');
        if (fs.existsSync(snap)) {
          // P3-4：经在线服务打开这份快照时，注入 __GW_LIVE__=1 → 页面按「联机」处理
          // （本地 fetch 走真实接口，不进入离线快照的置灰模式；文件本身仍是可双击的离线页）
          const body = fs.readFileSync(snap, 'utf8').replace(/<body([^>]*)>/i,
            m => m + '\n<script>window.__GW_LIVE__=1;</script>');
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          return res.end(body);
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

// ---- 周期自动同步（config.syncEveryMin，默认 180 分钟 = 3 小时）----------------
// 让另一台电脑投递到收件目录的用量不必手动点「同步」。调度按「从现在起每 N 分钟」，
// 改间隔（设置弹窗保存 / 改 config.json 后经 /api/settings）会重新计时；0 = 关。
function scheduleAutoSync() {
  if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
  const everyMin = syncEveryMinOf(cfg);
  if (!everyMin) { nextSyncAt = 0; log('周期自动同步已关闭（syncEveryMin=0）'); return; }
  const every = everyMin * 60 * 1000;
  nextSyncAt = Date.now() + every;
  const tick = () => {
    syncTimer = setTimeout(async () => {
      // 手动同步刚跑过、还没到下一个周期时不必重复跑：从上次同步起重新计时
      if (lastSyncAt && Date.now() - lastSyncAt < every - 5000) {
        nextSyncAt = lastSyncAt + every;
        log('周期自动同步：距上次同步不足一个周期，跳过（下次 ' + fmtHM(nextSyncAt) + '）');
        tick();
        return;
      }
      log('周期自动同步开始（每 ' + everyMin + ' 分钟）');
      try {
        const r = await runSyncInWorker({ log });
        if (r.ok) {
          lastSyncAt = r.at || Date.now();
          clearStatsCache();
          log('周期自动同步' + (r.partial ? '部分完成' : '完成'), '入库 ' + (r.totalAdded || 0) + ' 条', r.ms + 'ms');
        } else if (r.busy) {
          log('周期自动同步：已有同步在跑，本轮跳过');
        } else {
          log('周期自动同步失败', r.error || ('失败来源 ' + (r.failed || 0) + ' 个'));
        }
      } catch (e) {
        log('周期自动同步失败', e.message);
      }
      nextSyncAt = Date.now() + every;
      tick();
    }, Math.max(1000, nextSyncAt - Date.now())).unref();
  };
  tick();
}
function rescheduleAutoSync() {
  log('周期自动同步间隔改为 ' + syncEveryMinOf(cfg) + ' 分钟' + (syncEveryMinOf(cfg) ? '' : '（已关闭）'));
  scheduleAutoSync();
}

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
    // P2-3：孤儿 state——文件还在盘上、库里却已没有任何一行（曾经被 delSrc、delFile 重建为 0 行、
    // 或整批被去重跳过），ingest_state 却留着 size/rows 指针。清掉让下一轮扫描重读重建，状态与库重新闭合。
    // 虚拟键 codex:thread: 不进 req.src_file，跳过。
    try {
      const orphan = db.raw.prepare(
        "SELECT s.file FROM ingest_state s WHERE s.file NOT LIKE 'codex:thread:%' " +
        "AND NOT EXISTS (SELECT 1 FROM req r WHERE r.src_file = s.file)"
      ).all().filter(r => { try { return fs.existsSync(r.file); } catch { return false; } });
      if (orphan.length) {
        const del = db.raw.prepare('DELETE FROM ingest_state WHERE file = ?');
        db.raw.exec('BEGIN');
        for (const o of orphan) del.run(o.file);
        db.raw.exec('COMMIT');
        log(`清理无对应行的 ingest_state 孤儿 ${orphan.length} 条（对应文件仍在盘）`);
      }
    } catch (e) { log('清理 ingest_state 孤儿失败：' + e.message); }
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
    scheduleAutoSync();
    // HTTP 收件口（另一台电脑免密投递用，和 3081 看板服务分开端口；默认只绑 Tailscale 地址）
    try {
      const inboxDir = path.resolve(HERE, cfg.inbox?.dir || 'data/inbox/codex');
      // P4 A-11：防抖以前每次 notify 都 clearTimeout 重置 3 秒 —— 谁每 <3 秒 POST 一次就能把同步无限推后。
      // 改成两条兜底：① 已有 timer 不重置，只置 dirty=1（本轮排着，不再往后推）；
      // ② 上轮同步结束后若 dirty 仍为 1（期间又有新文件），补跑一轮。
      // 另加最小间隔 15 秒：连续 notify 只合并成「15 秒内最多一轮」，避免被高频通知打成同步风暴。
      let inboxTimer = null, inboxDirty = false, inboxRunning = false, inboxLastRun = 0;
      const INBOX_MIN_GAP = 15000;
      const runInboxSync = async () => {
        inboxDirty = false;
        inboxRunning = true;
        inboxLastRun = Date.now();
        log('收件口收到新文件，开始同步');
        try {
          const r = await runSyncInWorker({ log });
          if (r.ok) { lastSyncAt = r.at || Date.now(); clearStatsCache(); log('收件同步完成', '入库 ' + (r.totalAdded || 0) + ' 条', r.ms + 'ms'); }
          else if (!r.busy) log('收件同步失败', r.error || ('失败来源 ' + (r.failed || 0) + ' 个'));
        } catch (e) { log('收件同步失败', e.message); }
        inboxRunning = false;
        if (inboxDirty && !inboxTimer) {
          const wait = Math.max(1000, INBOX_MIN_GAP - (Date.now() - inboxLastRun));
          inboxTimer = setTimeout(() => { inboxTimer = null; if (inboxDirty) runInboxSync(); }, wait);
          inboxTimer.unref();
        }
      };
      startInbox({
        cfg, root: inboxDir, log,
        onNotify: () => {
          // 客户端投完通知：合并成一轮同步。已在跑/已排着的只置 dirty，绝不重置计时器（防饿死）。
          inboxDirty = true;
          if (inboxTimer || inboxRunning) return;
          const wait = Math.max(3000, INBOX_MIN_GAP - (Date.now() - inboxLastRun));
          inboxTimer = setTimeout(() => { inboxTimer = null; if (inboxDirty) runInboxSync(); }, wait);
          inboxTimer.unref();
        }
      });
    } catch (e) { log('启动收件口失败：' + e.message); }
  });
}
