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
  return { inp, out, cached };
}

// 一个目录里的 rollout 文件：优先 sessions/，没有就整个目录当根（也兼容直接指到 sessions 的配置）
function rolloutFiles(dir) {
  const SESS = path.join(dir, 'sessions');
  const root = fs.existsSync(SESS) ? SESS : dir;
  return walkFiles(root, ['.jsonl'], { skipDir: '^(skills|\\.tmp|\\.sandbox)$', maxDepth: 5 });
}

function scanRollouts(db, opts, log, dirs) {
  let files = 0, added = 0, sawUsage = 0;
  const dry = !!opts.dry;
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
    for (let i = 0; i < lines.length; i++) {
      const s = lines[i];
      if (!s.trim()) continue;
      let o;
      try { o = JSON.parse(s); } catch { continue; }
      if (o.type === 'session_meta' || o.type === 'turn_context') {
        const m = o.payload && o.payload.model;
        if (typeof m === 'string' && m) curModel = m;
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
          turn: null
        });
      }
    }
    // 只有完全没有 token_usage_record 的文件才退回 token_count（旧写法兼容）
    const use = recs.length ? recs : tcs;
    if (!recs.length && tcs.length) log(`[codex] ${path.basename(file)} 无 token_usage_record，退回 token_count ${tcs.length} 条`);
    sawUsage += use.length;
    // 幂等：整个文件重读，先删旧行再写
    if (!dry) {
      db.delFile(file);
      for (const r of use) {
        added += db.add({
          ts: r.ts || Date.now(), day: localDay(r.ts || Date.now()),
          src: SRC, channel: CHANNEL, model: r.model,
          in_tok: r.e.inp, out_tok: r.e.out, cache_hit: r.e.cached, cache_write: 0,
          cost: 0, ms: 0, status: null, stream: 0, est: 1,
          session: r.session, turn: r.turn,
          src_file: file, src_line: r.ln
        }) || 0;
      }
    }
  }
  if (files) log(`[codex] rollout 文件 ${files} · 含 usage ${sawUsage} · 入库 ${added}`);
  return { files, sawUsage, added };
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
    const rows = d.prepare('SELECT id, model, created_at, updated_at, tokens_used FROM threads WHERE tokens_used > 0').all();
    n = rows.length;
    if (!opts.dry) {
      for (const r of rows) {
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
  const a = scanRollouts(db, opts, log, dirs);
  let b = { added: 0, rows: 0 };
  if (a.sawUsage > 0) {
    cleanOldThreads(db, opts, log);
  } else {
    b = scanThreads(db, opts, log, dirs);
  }
  const added = a.added + b.added;
  if (!a.sawUsage && !b.added) log('[codex] 没有可读的用量记录（本机还没聊过，或版本不落 usage）');
  return { scanner: 'codex', files: a.files, sawUsage: a.sawUsage, added };
}
