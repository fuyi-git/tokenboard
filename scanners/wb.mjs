// 扫描器：WorkBuddy 的会话 jsonl（~/.workbuddy/projects/**/*.jsonl + projects-remote）
// 增量：按字节偏移续读；文件变短（被重写）则先删该文件的旧记录再重读。
//
// projects-remote 里的「其他机器导出」扁平 jsonl（{m,ws,sid,ts,md,tt,it,ot,ch,cw}）单独走一条路径：
// 这类文件会被外部同步工具整份重写，和 projects 里的原生会话不同——
//   · 不按字节偏移续读，整文件重读（幂等：delFile + 重新入库），重写后不会留旧残行
//   · 整行重复（同一行文本出现多次）只收一次
//   · 汇总行（agg=1，会话级汇总）只留一份，不参与跨来源匹配
//   · 与 codex 来源（同一台机器的 request-usage 导出 / rollout）可能是同一批请求：
//     按 session + 用量 + 缓存精确匹配，取时间最近的一条（旧导出的 ts 只到分钟，两边常差
//     几十秒，历史最大 250 秒），300 秒窗内视为同一条，不再重复入库（codex 那侧保留）
//
// 这是从 assistant/_gateway/ingest.mjs 抽出来的适配器版本，只保留「扫描 + 落库」这件事，
// 不再自己开库（db 由调用方传进来），也不管命令行参数。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { localDay } from '../db.mjs';
import { pickDirs } from './_paths.mjs';

const MAX_READ = 256 * 1024 * 1024;
export const SRC = 'wb';
export const CHANNEL = 'workbuddy';

const HOME = os.homedir();
const PROJECTS = path.join(HOME, '.workbuddy', 'projects');
const REMOTE = path.join(HOME, '.workbuddy', 'projects-remote');
const DEFAULTS = [PROJECTS, REMOTE];
// 跨来源匹配的时间窗：旧导出的 ts 只精确到分钟，与 codex 的毫秒级时间戳差通常 30~60 秒
const REMOTE_WIN_MS = 300000;

function underDir(file, dir) {
  const f = path.resolve(file).toLowerCase();
  const d = path.resolve(dir).toLowerCase();
  return f === d || f.startsWith(d + path.sep);
}

// 这个文件是不是「其他机器导出的扁平 jsonl」？
// projects-remote 下的按目录认；其它自定义扫描路径看前若干行有没有扁平记录（md + tt，且无 providerData）
function isRemoteFile(file) {
  if (underDir(file, REMOTE)) return true;
  if (underDir(file, PROJECTS)) return false;
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(65536);
    const n = fs.readSync(fd, buf, 0, 65536, 0);
    fs.closeSync(fd);
    const head = buf.toString('utf8', 0, n).split('\n').slice(0, 60);
    for (const s of head) {
      if (!s.trim()) continue;
      let o; try { o = JSON.parse(s); } catch { continue; }
      if (o && !o.providerData && typeof o.md === 'string' && o.md && o.tt) return true;
    }
  } catch {}
  return false;
}

// codex 来源已入库的行 → 按「会话 + 用量 + 缓存」建索引，供远端导出按请求去重（每条只认领一次）
function buildCodexIndex(db) {
  const idx = new Map();
  let rows = [];
  try {
    rows = db.raw.prepare("SELECT ts, session, in_tok, out_tok, cache_hit FROM req WHERE src = 'codex' AND session IS NOT NULL").all();
  } catch { rows = []; }
  for (const c of rows) {
    const k = `${c.session}|${c.in_tok}|${c.out_tok}|${c.cache_hit}`;
    let a = idx.get(k);
    if (!a) { a = []; idx.set(k, a); }
    a.push({ ts: +c.ts, used: false });
  }
  for (const a of idx.values()) a.sort((x, y) => x.ts - y.ts);
  return idx;
}

// 远端这条请求在 codex 里有没有同一条（时间最近且未被认领的）？有就认领掉，返回 true
function claimCodex(idx, r) {
  // P4 A-09：codex 索引为空说明此刻库里没有 codex 行（还没扫 / 被停用 / 目录不可读）。
  // 这时认领永远是 0，不如明确不认领——这些 wb@ 行先放进来，等 codex 有了数据由
  // codex.mjs 的 dropWbDuplicates 反向清掉（两边互为兜底，不会「先放后删」再「删了又来」）。
  if (!r.session || !idx || !idx.size) return false;
  const a = idx.get(`${r.session}|${r.inp}|${r.out}|${r.hit}`);
  if (!a) return false;
  let best = -1, bd = Infinity;
  for (let j = 0; j < a.length; j++) {
    if (a[j].used) continue;
    const d = Math.abs(a[j].ts - r.ts);
    if (d < bd) { bd = d; best = j; }
  }
  if (best < 0 || bd > REMOTE_WIN_MS) return false;
  a[best].used = true;
  return true;
}

function walk(dir, out = []) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (/backup/i.test(e.name)) continue;
      walk(p, out);
    } else if (e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

// 「providerData.rawUsage / providerData.usage」里取 token。
// 这是 WorkBuddy 落盘的真实口径：rawUsage 是上游 OpenAI 风格（prompt_tokens 含缓存命中），
// usage 是 camelCase 变体，两边都试一遍。
function extract(o) {
  const pd = o.providerData;
  if (!pd || typeof pd !== 'object') return null;
  const ru = pd.rawUsage || {};
  const u = pd.usage || {};
  const total = ru.total_tokens || u.totalTokens;
  if (!total) return null;
  const det = ru.prompt_tokens_details || {};
  const inp = +(ru.prompt_tokens || u.inputTokens || 0);
  const out = +(ru.completion_tokens || u.outputTokens || 0);
  const hit = +(ru.prompt_cache_hit_tokens ?? det.cached_tokens ?? 0) || 0;
  const write = +(det.cached_creation_tokens ?? det.cache_write_tokens ?? ru.prompt_cache_write_tokens ?? 0) || 0;
  const model = pd.model || pd.requestModelId || pd.requestModelName || 'unknown';
  return { inp, out, hit, write, total: +total, model, msgId: pd.messageId || null };
}

// 其他机器导出的扁平格式：{m,ws,sid,ts,md,tt,it,ot,ch,cw}
// tt-only 行（2026-12-25 定案，P2-2）：导出端 push-codex.cmd 已确认跳过 last_token_usage 为
// input+output=0 的事件——那是 Codex 在「上下文压缩/线程设置变更」后写的一条
// thread_settings_applied 伴随 token_count，total_tokens 是当前上下文窗口大小（~25k–60k），
// 会话累计 total_token_usage 前后不变（本地 88 个 rollout 20/20 条复核如此）。它不是一次真实请求，
// 更不能按「只有总数」伪造成 in=tt/out=0（会把 19M token 全记成输入、缓存命中记 0、
// 且四元组去重键永远配不上 codex 行 → 296 行残留双计）。所以 tt-only 行一律不入库。
function extractRemote(o, file) {
  if (!o || !o.md || !o.tt) return null;
  const t = +o.ts || 0;
  let ts = 0;
  if (t > 1e12) ts = t;              // 毫秒
  else if (t > 1e9) ts = t * 1000;   // 秒
  else if (t > 1e6) ts = t * 60000;  // 分钟
  if (!ts) {
    const m = path.basename(file).match(/(\d{4}-\d{2}-\d{2})/);
    if (m) ts = new Date(m[1] + 'T00:00:00').getTime();
  }
  if (!ts) return null;
  const tt = +o.tt || 0;
  let inp = +o.it || 0, out = +o.ot || 0;
  // 零明细行（it=0 且 ot=0，只有 tt）：不是请求记录 → 返回 {ttOnly:true} 让上层跳过，不伪造 in=tt
  if (!inp && !out) return { ttOnly: true };
  // 只有一半明细的旧格式仍按 tt 补齐（导出端现在不再产生这种行，保留兼容）
  if (tt > 0) {
    if (!inp && out < tt) inp = tt - out;
    else if (!out && inp < tt) out = tt - inp;
  }
  return {
    ts, inp, out, hit: +o.ch || 0, write: +o.cw || 0,
    model: o.md, machine: o.m || 'remote', session: o.sid || null,
    agg: o.agg === 1 || /^codex-agg-/.test(o.sid || '')
  };
}

// 请求结果：wb 的记录自带 status（completed / incomplete / ...），没有就是没记录。
// 不认识的取值按失败(500)记；字段缺失记 null = 来源没这个信息（不是成功也不是失败）。
function statusOf(s) {
  if (s == null || s === '') return null;
  if (s === 'completed') return 200;
  if (s === 'incomplete') return 499;
  return 500;
}

// 没配价时按默认价记，字段留个估算值，看板本身不展示金额
function costOf(pricing, model, inp, out, hit, write) {
  const p = (pricing && pricing[model]) || [1, 4, 0.2];
  const billable = Math.max(0, (inp || 0) - (hit || 0));
  return billable / 1e6 * p[0] + (hit || 0) / 1e6 * p[2] + (write || 0) / 1e6 * p[0] * 1.25 + (out || 0) / 1e6 * p[1];
}

export function scan(db, opts = {}) {
  const dry = !!opts.dry;
  const log = opts.log || (() => {});
  const pricing = opts.pricing || null;

  let files = 0, lines = 0, added = 0, sawUsage = 0, skipped = 0;
  let remoteFiles = 0, remoteLines = 0, remoteAdded = 0, remoteDupLine = 0, remoteDupCodex = 0, remoteDupAgg = 0, remoteTtOnly = 0;
  // 分批提交：整库包一个事务会持写锁好几秒，撞上别的写入就是 SQLITE_BUSY
  const BATCH_FILES = 20;
  let inBatch = 0;
  let failed = null;
  let txOpen = false;
  const begin = () => { db.raw.exec('BEGIN'); txOpen = true; };
  const commit = () => { if (txOpen) { db.raw.exec('COMMIT'); txOpen = false; } };
  const rollback = () => { if (txOpen) { try { db.raw.exec('ROLLBACK'); } catch {} txOpen = false; } };

  // codex 索引按需建一次（没有远端导出文件就不查库）
  let codexIdx = null;
  const getCodexIdx = () => (codexIdx || (codexIdx = buildCodexIndex(db)));

  // 远端导出去重规则的版本号：规则升级时 +1，让旧数据强制重读一遍完成自愈
  const REMOTE_VER = '3';
  let rv = null;
  const remoteVerOk = () => {
    if (rv === null) { try { rv = db.meta('wb_remote_ver'); } catch { rv = ''; } }
    return rv === REMOTE_VER;
  };

  if (!dry) begin();
  try {
    const dirs = pickDirs(opts, DEFAULTS);
    const filesIn = [];
    for (const d of dirs) for (const f of walk(d)) filesIn.push(f);
    for (const file of filesIn) {
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      files++;

      if (isRemoteFile(file)) {
        // 远端导出：整文件重读（幂等重建）。文件会被外部同步工具整份重写，
        // 不能按偏移续读，否则重写后旧行残留、新行错位。
        // 文件没变且已按当前去重逻辑处理过就跳过（不每次同步重写 2 万多行）；
        // 版本号变了（升级扫描逻辑）强制重读一遍，把旧错行自愈掉。
        const rs = remoteVerOk() ? db.getState(file) : null;
        if (rs && rs.size === st.size && Math.abs((+rs.mtime || 0) - st.mtimeMs) < 1) continue;
        if (st.size > MAX_READ) { skipped++; log(`[wb] 跳过过大文件（>${MAX_READ} 字节）：${file}`); continue; }
        let text;
        try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
        const arr = text.split('\n');
        const seenLine = new Set();
        const seenAgg = new Set();
        const rows = [];
        let fileAdded = 0;
        remoteFiles++;
        for (let i = 0; i < arr.length; i++) {
          const s = arr[i];
          lines++; remoteLines++;
          if (!s.trim()) continue;
          if (seenLine.has(s)) { remoteDupLine++; continue; } // 整行重复（只收一次）
          seenLine.add(s);
          let o;
          try { o = JSON.parse(s); } catch { continue; }
          const r = extractRemote(o, file);
          if (!r) continue;
          if (r.ttOnly) { remoteTtOnly++; continue; }  // 零明细行：不是请求（上下文压缩/线程设置变更的伴随事件）→ 不入库
          sawUsage++;
          if (r.agg) {
            // 汇总行（某个会话没有逐请求明细时的整会话汇总）只留一份，不参与跨来源匹配
            const k = `${r.session}|${r.model}|${r.ts}|${r.inp}|${r.out}|${r.hit}`;
            if (seenAgg.has(k)) { remoteDupAgg++; continue; }
            seenAgg.add(k);
            rows.push({ ...r, ln: i });
            continue;
          }
          if (claimCodex(getCodexIdx(), r)) { remoteDupCodex++; continue; } // 与 codex 同一请求：以 codex 为准
          rows.push({ ...r, ln: i });
        }
        if (!dry) {
          db.delFile(file);
          for (const r of rows) {
            fileAdded += db.add({
              ts: r.ts, day: localDay(r.ts), src: SRC, channel: 'wb@' + r.machine,
              model: r.model, in_tok: r.inp, out_tok: r.out,
              cache_hit: r.hit, cache_write: r.write,
              cost: costOf(pricing, r.model, r.inp, r.out, r.hit, r.write),
              ms: 0, status: null, est: 1, session: r.session, turn: null,
              src_file: file, src_line: r.ln
            }) || 0;
          }
          added += fileAdded; remoteAdded += fileAdded;
          db.setState(file, st.size, st.mtimeMs, arr.length);
          if (++inBatch >= BATCH_FILES) { commit(); begin(); inBatch = 0; }
        }
        continue;
      }

      const state = db.getState(file);
      let offset = state ? state.size : 0;
      let lineNo = state ? state.rows : 0;

      if (offset > st.size) { // 文件被截断/重写
        if (!dry) db.delFile(file);
        offset = 0; lineNo = 0;
      }
      if (offset === st.size) continue;

      const len = st.size - offset;
      if (len > MAX_READ) { skipped++; log(`[wb] 跳过过大文件（>${MAX_READ} 字节）：${file}`); continue; }
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(file, 'r');
      try { fs.readSync(fd, buf, 0, len, offset); } finally { fs.closeSync(fd); }

      const text = buf.toString('utf8');
      const nl = text.lastIndexOf('\n');
      if (nl < 0) continue; // 没有完整行，下次再说

      const complete = text.slice(0, nl);
      const consumed = Buffer.byteLength(complete, 'utf8') + 1;
      const arr = complete.split('\n');

      for (let i = 0; i < arr.length; i++) {
        const ln = lineNo + i;
        const s = arr[i];
        lines++;
        if (!s.trim()) continue;
        let o;
        try { o = JSON.parse(s); } catch { continue; }

        const remote = extractRemote(o, file);
        if (remote && remote.ttOnly) { remoteTtOnly++; continue; }
        if (remote) {
          sawUsage++;
          if (!dry) added += db.add({
            ts: remote.ts, day: localDay(remote.ts), src: SRC, channel: 'wb@' + remote.machine,
            model: remote.model, in_tok: remote.inp, out_tok: remote.out,
            cache_hit: remote.hit, cache_write: remote.write,
            cost: costOf(pricing, remote.model, remote.inp, remote.out, remote.hit, remote.write),
            ms: 0, status: null, est: 1, session: remote.session, turn: null,
            src_file: file, src_line: ln
          }) || 0;
          continue;
        }

        const e = extract(o);
        if (!e) continue;
        sawUsage++;
        const ts = +o.timestamp || Date.now();
        if (!dry) added += db.add({
          ts, day: localDay(ts), src: SRC, channel: CHANNEL, model: e.model,
          in_tok: e.inp, out_tok: e.out, cache_hit: e.hit, cache_write: e.write,
          cost: costOf(pricing, e.model, e.inp, e.out, e.hit, e.write),
          ms: 0, status: statusOf(o.status), stream: 0, est: 1,
          session: o.sessionId || path.basename(file).replace(/\.jsonl$/, '').slice(0, 8),
          turn: o.parentId || e.msgId || null,
          src_file: file, src_line: ln
        }) || 0;
      }

      if (!dry) {
        db.setState(file, offset + consumed, st.mtimeMs, lineNo + arr.length);
        if (++inBatch >= BATCH_FILES) {
          commit();
          begin();
          inBatch = 0;
        }
      }
    }
    if (!dry) { try { db.meta('wb_remote_ver', REMOTE_VER); } catch {} }
    commit();
  } catch (e) {
    rollback();
    failed = e;
    log('[wb] 扫描中断：' + ((e && e.message) || e));
  }
  if (failed) {
    const err = new Error('wb 扫描中断：' + ((failed && failed.message) || failed));
    err.partialAdded = added;
    throw err;
  }

  log(`[wb] 文件 ${files} · 新读行 ${lines} · 含 usage ${sawUsage} · 入库 ${added}`);
  if (remoteFiles) {
    const tail = [
      remoteTtOnly ? `零明细行跳过 ${remoteTtOnly}` : '',
      remoteDupLine ? `整行重复跳过 ${remoteDupLine}` : '',
      remoteDupCodex ? `与 codex 重复跳过 ${remoteDupCodex}` : '',
      remoteDupAgg ? `汇总行重复 ${remoteDupAgg}` : ''
    ].filter(Boolean).join(' · ');
    log(`[wb] 远端导出 ${remoteFiles} 个 · ${remoteLines} 行 · 重读入库 ${remoteAdded}${tail ? ' · ' + tail : ''}`);
  }
  return { scanner: 'wb', files, lines, sawUsage, added, skipped, ok: true, remoteFiles, remoteTtOnly, remoteDupLine, remoteDupCodex, remoteDupAgg };
}
