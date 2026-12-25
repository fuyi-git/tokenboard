// 扫描器：Codex（~/.codex）
//
// rollout 文件（~/.codex/sessions/**/*.jsonl）里同一次请求会写两种行：
//   · token_usage_record —— 带 payload.model / payload.usage，是**唯一的真实记录**（2026-12-18 核实）
//   · event_msg:token_count —— 只有 last_token_usage，没有模型名。以前被兜底成 model='codex'，
//     于是同一批 token 在真实模型和 "codex" 名下各记一遍（看板上多出一个 1072 万的 codex）
// · state_5.sqlite 的 threads 表只有会话级 tokens_used，等于把 rollout 的逐请求记录又整体累加一遍，
//   还有 forked_from 的会话会把上一个会话的量也带进来。只在完全没有 rollout 记录时才兜底。
//
// 现在的规则：
//   1) 只认 token_usage_record；一个文件里连一条 token_usage_record 都没有，才退回 token_count
//   2) threads 表只在 rollout 完全没有可用记录时兜底；有 rollout 时顺手清掉旧的 codex:thread:* 行
//   3) 整个文件重读（幂等：delFile + add），文件很小（最大 1.4MB），顺便修正时间戳解析
//      （token_usage_record 的 timestamp 是 ISO 字符串，以前 +o.timestamp 得 NaN → 落成扫描时刻）
//   4) 另一台电脑的用量经 tools/push-codex.cmd 提取成 request-usage-YYYY-MM-DD.jsonl 投到收件目录
//      （<codex>/usage/ 或直接指向的目录），也在这里读。提取文件与 rollout 是同一批请求的两种写法：
//      某个 session_id 已有 rollout 记录时，提取文件里的这些行整批跳过，不双算（session_id 是 UUID，跨机器唯一）。
//   5) ~/.workbuddy/projects-remote 里的扁平导出（usage-codex-*.jsonl，旧同步渠道）记的是同一台 codex 机器的
//      请求，与这里读到的 rollout / 提取文件是同一批数据。以 codex 为准（有毫秒时间戳与 turn）：
//      wb 侧匹配上的行在这里清掉（wb.mjs 读远端导出时也会先跳过与 codex 重复的行）。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { walkFiles } from './_jsonl.mjs';
import { localDay } from '../db.mjs';
import { pickDirs } from './_paths.mjs';

const MAX_CODEX_READ = 256 * 1024 * 1024;
export const SRC = 'codex';
export const CHANNEL = 'codex';

const DIR = path.join(os.homedir(), '.codex');

// ISO 字符串 / 秒 / 毫秒 都收
function toMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string' && v) {
    const n = +v;
    if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
    const d = Date.parse(v);
    if (Number.isFinite(d)) return d;
  }
  return 0;
}

// 从 usage 对象里取输入/输出/缓存
function usageOf(u) {
  if (!u) return null;
  const inp = +(u.input_tokens ?? u.prompt_tokens ?? u.inputTokens ?? 0);
  const out = +(u.output_tokens ?? u.completion_tokens ?? u.outputTokens ?? 0);
  if (!(inp + out > 0)) return null;
  const cached = +(u.cached_input_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0) || 0;
  const cw = +(u.cache_write_input_tokens ?? u.cache_creation_input_tokens ?? 0) || 0;
  return { inp, out, cached, cw };
}

// 一个目录里的 rollout 文件：优先 sessions/，没有就整个目录当根（也兼容直接指到 sessions 的配置）
function rolloutFiles(dir) {
  const SESS = path.join(dir, 'sessions');
  const root = fs.existsSync(SESS) ? SESS : dir;
  // 提取导出文件（request-usage-*.jsonl）不算 rollout，由 scanUsageExports 单独读
  return walkFiles(root, ['.jsonl'], { skipDir: '^(skills|\\.tmp|\\.sandbox)$', maxDepth: 5 })
    .filter(f => !USAGE_RE.test(path.basename(f)));
}

// 提取导出的 request-usage-YYYY-MM-DD.jsonl 放在哪：
// 收件目录约定是 <codex>/usage/；也兼容扫描路径本身就直接指到放这类文件的目录
// （如 D:\codex-usage）。只收文件名严格匹配的，避免把 sessions/ 里的 rollout 当两遍。
const USAGE_RE = /^request-usage-(\d{4}-\d{2}-\d{2})\.jsonl$/i;
function usageFiles(dir) {
  const out = [];
  const add = d => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.isFile() && USAGE_RE.test(e.name)) out.push(path.join(d, e.name));
    }
  };
  add(dir);
  add(path.join(dir, 'usage'));
  return out;
}

function scanRollouts(db, opts, log, dirs, seenReqs) {
  let files = 0, added = 0, sawUsage = 0, skippedDup = 0;
  const dry = !!opts.dry;
  const seenSessions = new Set();   // 有 rollout 记录的 session_id，供提取文件按会话去重
  const all = [];
  for (const dir of dirs) for (const f of rolloutFiles(dir)) all.push(f);
  for (const file of all) {
    files++;
    let text;
    try {
      const st = fs.statSync(file);
      if (st.size > MAX_CODEX_READ) { log(`[codex] 跳过过大文件（>${MAX_CODEX_READ} 字节）：${file}`); continue; }
      text = fs.readFileSync(file, 'utf8');
    } catch { continue; }
    const lines = text.split('\n');
    const recs = [];   // token_usage_record（有模型名）
    const tcs = [];    // token_count（无模型名，只做兜底）
    let curModel = '';
    let curTurn = null;
    let sessCwd = '';  // P3-1：session_meta 里的 cwd（给会话清单兜底命名用）
    let sessId0 = '';
    for (let i = 0; i < lines.length; i++) {
      const s = lines[i];
      if (!s.trim()) continue;
      let o;
      try { o = JSON.parse(s); } catch { continue; }
      if (o.type === 'session_meta' || o.type === 'turn_context') {
        const m = o.payload && o.payload.model;
        if (typeof m === 'string' && m) curModel = m;
        if (o.type === 'turn_context' && o.payload && o.payload.turn_id) curTurn = o.payload.turn_id;
        // P3-1：rollout 的 session_meta 带 cwd（这一条会话在哪个项目目录）
        if (o.type === 'session_meta' && o.payload) {
          if (typeof o.payload.cwd === 'string' && o.payload.cwd) sessCwd = o.payload.cwd;
          if (typeof o.payload.session_id === 'string' && o.payload.session_id) sessId0 = o.payload.session_id;
          if (!sessId0 && typeof o.payload.id === 'string' && o.payload.id) sessId0 = o.payload.id;
        }
        continue;
      }
      if (o.type === 'token_usage_record' && o.payload && o.payload.usage) {
        const e = usageOf(o.payload.usage);
        if (!e) continue;
        recs.push({
          o, ln: i, e,
          model: (typeof o.payload.model === 'string' && o.payload.model) || curModel || 'codex',
          ts: toMs(o.timestamp) || toMs(o.payload.timestamp) || 0,
          session: o.payload.session_id || o.payload.thread_id || o.session_id || path.basename(file).replace(/\.jsonl$/, ''),
          turn: o.payload.turn_id || null
        });
      } else if (o.type === 'event_msg' && o.payload && o.payload.type === 'token_count' &&
                 o.payload.info && o.payload.info.last_token_usage) {
        const e = usageOf(o.payload.info.last_token_usage);
        if (!e) continue;
        tcs.push({
          o, ln: i, e,
          model: o.payload.info.model || o.payload.model || curModel || 'codex',
          ts: toMs(o.timestamp) || 0,
          session: o.session_id || path.basename(file).replace(/\.jsonl$/, ''),
          turn: curTurn
        });
      }
    }
    // P3-1：把 rollout 里读到的会话 cwd（以及可能的 session_id）记进 session_meta，供 /api/day 命名兜底
    if (sessCwd && !dry) {
      for (const sid of new Set([sessId0, ...recs.map(r => r.session), ...tcs.map(r => r.session)].filter(Boolean))) {
        db.setSessionMeta(sid, { cwd: sessCwd });
      }
    }
    // 只有完全没有 token_usage_record 的文件才退回 token_count（旧写法兼容）
    const use = recs.length ? recs : tcs;
    if (!recs.length && tcs.length) log(`[codex] ${path.basename(file)} 无 token_usage_record，退回 token_count ${tcs.length} 条`);
    // 同一批会话可能同时存在于本机 rollout 与另一台机器的提取文件（例如整份 ~/.codex 被拷到收件目录）：
    // 同一个 (session, turn, 输入, 输出, 缓存, 时间) 视为同一条请求，后出现的整个文件跳过，避免双算。
    // key 含用量与时间，不会误伤「同 ordinal 但不同请求」的 fork 记录。
    const fresh = [];
    for (const r of use) {
      const k = `${r.session}|${r.turn || ''}|${Math.floor(r.ts / 1000)}|${r.e.inp}|${r.e.out}|${r.e.cached}`;
      if (r.session && seenReqs.has(k)) { skippedDup++; continue; }
      if (r.session) seenReqs.add(k);
      fresh.push(r);
    }
    sawUsage += fresh.length;
    for (const r of fresh) if (r.session) seenSessions.add(r.session);
    // 幂等：整个文件重读，先删旧行再写
    if (!dry) {
      db.delFile(file);
      for (const r of fresh) {
        added += db.add({
          ts: r.ts || Date.now(), day: localDay(r.ts || Date.now()),
          src: SRC, channel: CHANNEL, model: r.model,
          in_tok: r.e.inp, out_tok: r.e.out, cache_hit: r.e.cached, cache_write: r.e.cw || 0,
          cost: 0, ms: 0, status: null, stream: 0, est: 1,
          session: r.session, turn: r.turn,
          src_file: file, src_line: r.ln
        }) || 0;
      }
    }
  }
  if (files) {
    const head = skippedDup ? `（与已读请求重复跳过 ${skippedDup} 行）` : '';
    log(`[codex] rollout 文件 ${files} · 含 usage ${sawUsage} · 入库 ${added}${head}`);
  }
  return { files, sawUsage, added, seenSessions };
}

// 读提取导出的 request-usage-YYYY-MM-DD.jsonl（一行 = 一次请求，字段见 README）。
// 与 rollout 是同一批请求：某个 session_id 已有 rollout 记录时，提取文件里的这些行整批跳过，
// 不双算（session_id 是 UUID，跨机器唯一）。只在单独机器（收件目录里没有它的 rollout）才用提取文件入库。
// 幂等：整个文件重读（delFile + add）。
function scanUsageExports(db, opts, log, dirs, seenSessions, seenReqs) {
  const dry = !!opts.dry;
  let files = 0, rows = 0, added = 0, skippedDup = 0;
  const seen = new Set();
  for (const dir of dirs) {
    for (const file of usageFiles(dir)) {
      files++;
      let text;
      try {
        const st = fs.statSync(file);
        if (st.size > MAX_CODEX_READ) { log(`[codex] 跳过过大文件（>${MAX_CODEX_READ} 字节）：${file}`); continue; }
        text = fs.readFileSync(file, 'utf8');
      } catch { continue; }
      const lines = text.split('\n');
      const list = [];
      const proj = new Map();   // P3-1：提取行里的 project → session_meta.project
      for (let i = 0; i < lines.length; i++) {
        const s = lines[i];
        if (!s.trim()) continue;
        let o;
        try { o = JSON.parse(s); } catch { continue; }
        const e = usageOf(o.request_usage || o.usage || o.last_token_usage);
        if (!e) continue;
        const sid = o.session_id || o.session || '';
        const eid = (sid || '') + '\u0000' + (o.event_id || '');
        if (seen.has(eid)) { skippedDup++; continue; }
        seen.add(eid);
        if (sid && seenSessions.has(sid)) { skippedDup++; continue; }
        const ts = toMs(o.timestamp) || 0;
        // 与 rollout 同一请求的兜底去重：key 含 turn/用量/时间（秒级，两种格式的时间戳会差几毫秒），
        // 不会误伤 fork 的不同请求
        const rk = `${sid}|${o.turn_id || ''}|${Math.floor(ts / 1000)}|${e.inp}|${e.out}|${e.cached}`;
        if (sid && seenReqs.has(rk)) { skippedDup++; continue; }
        if (sid) seenReqs.add(rk);
        if (sid && typeof o.project === 'string' && o.project && !proj.has(sid)) proj.set(sid, o.project);
        list.push({
          ln: i, e,
          model: (typeof o.model === 'string' && o.model) || 'codex',
          ts,
          session: sid || null,
          turn: o.turn_id || null
        });
      }
      rows += list.length;
      if (!dry && proj.size) {
        for (const [sid, p] of proj) db.setSessionMeta(sid, { project: p });
      }
      if (!dry) {
        db.delFile(file);
        for (const r of list) {
          added += db.add({
            ts: r.ts || Date.now(), day: localDay(r.ts || Date.now()),
            src: SRC, channel: CHANNEL, model: r.model,
            in_tok: r.e.inp, out_tok: r.e.out, cache_hit: r.e.cached, cache_write: r.e.cw || 0,
            cost: 0, ms: 0, status: null, stream: 0, est: 1,
            session: r.session, turn: r.turn,
            src_file: file, src_line: r.ln
          }) || 0;
        }
      }
    }
  }
  if (files) {
    const head = skippedDup ? `（与 rollout 重复跳过 ${skippedDup} 行）` : '';
    log(`[codex] 提取文件 ${files} 个 · 含 usage ${rows} · 入库 ${added}${head}`);
  }
  return { files, rows, added, skippedDup };
}

// 与 wb 的 projects-remote 导出重复的行：旧导出把同一台 codex 机器的请求又记了一份
// （src='wb', channel='wb@<机器>'，session 相同、ts 只到分钟）。按「会话 + 用量 + 缓存」精确匹配，
// 取时间最近且未被认领的一条，300 秒窗内视为同一请求（旧导出与 codex 的 ts 差历史最大 250 秒）。
// 以 codex 为准，把 wb 那侧的行删掉；一个 codex 行只认领一次，不会把不同请求误删成一堆。
const WB_DUP_WIN_MS = 300000;
function dropWbDuplicates(db, opts, log) {
  if (opts.dry) return 0;
  let wb, cx;
  try {
    wb = db.raw.prepare("SELECT id, ts, session, in_tok, out_tok, cache_hit FROM req WHERE src = 'wb' AND channel LIKE 'wb@%' AND session IS NOT NULL AND session NOT LIKE 'codex-agg-%'").all();
    cx = db.raw.prepare("SELECT ts, session, in_tok, out_tok, cache_hit FROM req WHERE src = 'codex' AND session IS NOT NULL").all();
  } catch { return 0; }
  const del = db.raw.prepare('DELETE FROM req WHERE id = ?');
  // P2-2 历史残留：旧版 wb.mjs:141 把 tt-only 行写成 in_tok=tt / out_tok=0 / cache_hit=0。
  // 新规则已不再产生这种行（零明细 = 上下文压缩伴随事件，不是请求；导出里完整行 ot 恒 >0，已核实 26962/26962）。
  // 库里遗留的 wb@ 渠道 tt-only 行都属于同一类非请求行 → 清掉，避免 19M token 混在输入里、命中率被拉低。
  // 这一步不依赖 codex 索引，放在 A-09 的空索引保护之前（codex 还没数时也能自愈）。
  let legacy = 0;
  const legacyRows = db.raw.prepare("SELECT id, session FROM req WHERE src = 'wb' AND channel LIKE 'wb@%' AND out_tok = 0 AND cache_hit = 0 AND in_tok > 0").all();
  for (const r of legacyRows) { del.run(r.id); legacy++; }
  if (legacy) log(`[codex] 清掉 wb 侧旧口径 tt-only 残留行 ${legacy} 行（非请求事件，新版已跳过）`);
  // A-09：codex 侧一行都没有时不做任何认领/删除（交 wb 侧按当前库状态处理）；
  // 否则索引为空时把本该跳过的 wb 行全放过、等 codex 有数据又整批删掉，数字来回跳。
  if (!wb.length || !cx.length) return legacy;
  const idx = new Map();
  for (const c of cx) {
    const k = `${c.session}|${c.in_tok}|${c.out_tok}|${c.cache_hit}`;
    let a = idx.get(k);
    if (!a) { a = []; idx.set(k, a); }
    a.push({ ts: +c.ts, used: false });
  }
  for (const a of idx.values()) a.sort((x, y) => x.ts - y.ts);
  wb.sort((x, y) => x.ts - y.ts);
  const legacyIds = new Set(legacyRows.map(r => r.id));
  let n = 0;
  for (const w of wb) {
    if (legacyIds.has(w.id)) continue; // 已被上面清掉，别再重复计数
    const a = idx.get(`${w.session}|${w.in_tok}|${w.out_tok}|${w.cache_hit}`);
    if (!a) continue;
    let best = -1, bd = Infinity;
    for (let j = 0; j < a.length; j++) {
      if (a[j].used) continue;
      const d = Math.abs(a[j].ts - w.ts);
      if (d < bd) { bd = d; best = j; }
    }
    if (best >= 0 && bd <= WB_DUP_WIN_MS) { a[best].used = true; del.run(w.id); n++; }
  }
  return n + legacy;
}

// 旧版落库的 threads 会话级总量（src_file='codex:thread:<id>'）与 rollout 逐请求记录重复，清掉
function cleanOldThreads(db, opts, log) {
  if (opts.dry) return 0;
  try {
    const r = db.raw.prepare("DELETE FROM req WHERE src = ? AND src_file LIKE 'codex:thread:%'").run(SRC);
    if (r.changes) log(`[codex] 清掉旧的 threads 会话级记录 ${r.changes} 行`);
    return r.changes || 0;
  } catch { return 0; }
}

// 兜底：rollout 完全没有记录时才用 threads 表（只有会话级 tokens_used，没拆分输入输出）
function scanThreads(db, opts, log, dirs) {
  let n = 0;
  for (const dir of dirs) {
    if (!fs.existsSync(path.join(dir, 'state_5.sqlite'))) continue;
    n += scanThreadFile(db, opts, log, path.join(dir, 'state_5.sqlite'));
  }
  return { added: n, rows: n };
}

function scanThreadFile(db, opts, log, file) {
  let n = 0;
  try {
    const d = new DatabaseSync(file, { readOnly: true });
    try { d.exec('PRAGMA busy_timeout = 2000'); } catch {}
    // P3-1：threads 表带 title/cwd，顺手记进 session_meta 供 /api/day 会话命名兜底；
    // 旧库没有 title/cwd 列时退回只查必要列。
    let rows = [];
    try {
      rows = d.prepare("SELECT id, model, created_at, updated_at, tokens_used, COALESCE(title,'') AS title, COALESCE(cwd,'') AS cwd FROM threads WHERE tokens_used > 0").all();
    } catch {
      rows = d.prepare('SELECT id, model, created_at, updated_at, tokens_used FROM threads WHERE tokens_used > 0').all();
    }
    n = rows.length;
    if (opts.metaOnly) {
      if (!opts.dry) for (const r of rows) {
        if (r.title || r.cwd) db.setSessionMeta(r.id, { title: r.title || undefined, cwd: r.cwd || undefined });
      }
      d.close();
      return { added: 0, rows: 0 };
    }
    if (!opts.dry) {
      for (const r of rows) {
        if (r.title || r.cwd) db.setSessionMeta(r.id, { title: r.title || undefined, cwd: r.cwd || undefined });
        const ts = toMs(r.updated_at) || toMs(r.created_at) || Date.now();
        db.delFile('codex:thread:' + r.id);
        db.add({
          ts, day: localDay(ts), src: SRC, channel: CHANNEL, model: r.model || 'codex',
          in_tok: +r.tokens_used || 0, out_tok: 0, cache_hit: 0, cache_write: 0,
          cost: 0, ms: 0, status: null, stream: 0, est: 1,
          session: r.id, turn: null,
          src_file: 'codex:thread:' + r.id, src_line: 0
        });
      }
    }
    d.close();
  } catch (e) {
    log('[codex] state_5.sqlite 读取失败：' + e.message);
    return { added: 0, rows: 0 };
  }
  if (n) log(`[codex] threads 表 ${n} 行有 tokens_used（rollout 无记录，用会话级兜底）`);
  return { added: n, rows: n };
}

export function scan(db, opts = {}) {
  const log = opts.log || (() => {});
  const dirs = pickDirs(opts, [DIR]).filter(d => fs.existsSync(d));
  if (!dirs.length) {
    log('[codex] 目录不存在：' + DIR);
    return { scanner: 'codex', files: 0, sawUsage: 0, added: 0 };
  }
  const seenReqs = new Set();   // 已读请求指纹，跨 rollout / 提取文件去重
  const a = scanRollouts(db, opts, log, dirs, seenReqs);
  const u = scanUsageExports(db, opts, log, dirs, a.seenSessions, seenReqs);
  dropWbDuplicates(db, opts, log);
  let b = { added: 0, rows: 0 };
  if (a.sawUsage + u.rows > 0) {
    cleanOldThreads(db, opts, log);
  } else {
    b = scanThreads(db, opts, log, dirs);
  }
  const added = a.added + u.added + b.added;
  // P3-1：threads 表（title/cwd）即使 rollout 有记录也读一遍，只补 session_meta 不写 req
  if (a.sawUsage + u.rows > 0) scanThreads(db, { ...opts, metaOnly: true }, log, dirs);
  if (!a.sawUsage && !u.rows && !b.added) log('[codex] 没有可读的用量记录（本机还没聊过，或版本不落 usage）');
  return { scanner: 'codex', files: a.files + u.files, sawUsage: a.sawUsage + u.rows, added };
}
