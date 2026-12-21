// 扫描器：WorkBuddy 的会话 jsonl（~/.workbuddy/projects/**/*.jsonl + projects-remote）
// 增量：按字节偏移续读；文件变短（被重写）则先删该文件的旧记录再重读。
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
  // 远处那批文件里有 409 条只有 tt（总数）没有 it/ot（拆分），拿 tt 兜底补齐
  let inp = +o.it || 0, out = +o.ot || 0;
  const tt = +o.tt || 0;
  if (tt > 0) {
    if (!inp && !out) inp = tt;
    else if (!inp && out < tt) inp = tt - out;
    else if (!out && inp < tt) out = tt - inp;
  }
  return {
    ts, inp, out, hit: +o.ch || 0, write: +o.cw || 0,
    model: o.md, machine: o.m || 'remote', session: o.sid || null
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
  // 分批提交：整库包一个事务会持写锁好几秒，撞上别的写入就是 SQLITE_BUSY
  const BATCH_FILES = 20;
  let inBatch = 0;
  let failed = null;
  let txOpen = false;
  const begin = () => { db.raw.exec('BEGIN'); txOpen = true; };
  const commit = () => { if (txOpen) { db.raw.exec('COMMIT'); txOpen = false; } };
  const rollback = () => { if (txOpen) { try { db.raw.exec('ROLLBACK'); } catch {} txOpen = false; } };

  if (!dry) begin();
  try {
    const dirs = pickDirs(opts, DEFAULTS);
    const filesIn = [];
    for (const d of dirs) for (const f of walk(d)) filesIn.push(f);
    for (const file of filesIn) {
      let st;
      try { st = fs.statSync(file); } catch { continue; }
      files++;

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
  return { scanner: 'wb', files, lines, sawUsage, added, skipped, ok: true };
}
