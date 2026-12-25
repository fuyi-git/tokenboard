// 扫描器：dsh 会话缓存（~/.dsh/storages/session_projcache/sessions/*.json）
//
// 这是从 assistant/_gateway/extract-dsh.mjs 抽出来的适配器版本，逻辑不变。
// 幂等：会话 totals 会随使用增长，所以每个文件先 delFile 再 add，每次运行都是「当前快照」。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { localDay } from '../db.mjs';
import { pickDirs } from './_paths.mjs';

export const SRC = 'gw';              // 沿用「dsh 的用量」这个来源标记，看板不必改
export const CHANNEL = 'dsh-direct';

const SESS_DIR = path.join(os.homedir(), '.dsh', 'storages', 'session_projcache', 'sessions');

// 会话缓存是个大树，model/provider 埋在不同层级，递归找第一个字符串值
function findKey(o, key, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 8) return undefined;
  if (typeof o[key] === 'string' && o[key]) return o[key];
  for (const v of Object.values(o)) {
    const r = findKey(v, key, depth + 1);
    if (r !== undefined) return r;
  }
  return undefined;
}

// 按字段特征递归找 token 用量汇总（不同版本 / 不同来源的会话结构不完全一样）
function findTotals(o, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 12) return null;
  if (o.uncachedInputTokens != null && o.outputTokens != null) return o;
  for (const v of Object.values(o)) {
    const r = findTotals(v, depth + 1);
    if (r) return r;
  }
  return null;
}

function validTs(v) {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const ms = n < 1e12 ? n * 1000 : n;
  // 1970–2100 之间才算有效时间戳
  return (ms > 0 && ms < 4102444800000) ? Math.round(ms) : 0;
}

export function scan(db, opts = {}) {
  const dry = !!opts.dry;
  const log = opts.log || (() => {});

  const explicit = Array.isArray(opts.paths) && opts.paths.length > 0;
  const dirs = pickDirs(opts, [SESS_DIR]);
  const paths = [];
  let readErr = 0;
  for (const dir of dirs) {
    // 目录本身不存在（新机器没装 / 没聊过 dsh）不是失败：跳过就好，不记 err
    if (!fs.existsSync(dir)) { log('[dsh] 目录不存在，跳过：' + dir); continue; }
    try {
      for (const f of fs.readdirSync(dir)) if (f.endsWith('.json')) paths.push(path.join(dir, f));
    } catch (e) {
      readErr++;
      log('[dsh] 会话缓存目录读不到：' + dir + '（' + e.message + '）');
    }
  }
  if (!paths.length) {
    // 目录存在也读到了、只是里面没有 json（空会话缓存）→ 正常空结果；
    // 只有「目录在、但读失败」才算这个来源真的出错。
    // P2-6：用户显式在设置里配了路径却一个 json 都读不到（路径写错 / 盘没挂上）→ 记 err 进 failed，
    //       不再静默报「同步成功」；没配路径、默认目录是空的仍是正常空结果。
    const ret = { scanner: 'dsh', files: 0, used: 0, skipped: 0, tokIn: 0, tokOut: 0, tokCache: 0 };
    if (readErr) ret.err = '会话缓存目录读不到';
    else if (explicit) { ret.err = '配置路径下没有 json'; log('[dsh] 配置路径下没有会话 json：' + dirs.join(', ')); }
    else log('[dsh] 目录里没有会话 json，跳过');
    return ret;
  }

  let used = 0, skipped = 0, tokIn = 0, tokOut = 0, tokCache = 0;
  const files = paths;

  for (const p of files) {
    const f = path.basename(p);
    let j;
    try { j = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { skipped++; continue; }
    const rec = j.record || j;
    const totals = findTotals(rec);
    if (!totals) { skipped++; continue; }

    const rawIn = totals.uncachedInputTokens | 0;
    const outTok = totals.outputTokens | 0;
    const cacheR = totals.cacheReadTokens | 0;
    const cacheW = totals.cacheWriteTokens | 0;
    // 统一口径：wb 那边 in_tok 存的是 prompt_tokens（含缓存命中），
    // 这里也记全量输入（未命中 + 缓存读 + 缓存写），cache_hit 单独留着算命中率。
    const inTok = rawIn + cacheR + cacheW;
    if (inTok + outTok <= 0) { skipped++; continue; }

    // 时间取会话创建时刻（文件里的 createdAt）；不再用 fs.mtime（重写文件会让历史数字漂移）
    const model = findKey(rec, 'model') || 'unknown';
    const ts = validTs(rec.identity && rec.identity.createdAt) || validTs(findKey(rec, 'createdAt')) || Math.round(fs.statSync(p).mtimeMs);

    if (!dry) {
      db.delFile(p);
      db.add({
        ts, day: localDay(ts), src: SRC, channel: CHANNEL, model,
        in_tok: inTok, out_tok: outTok, cache_hit: cacheR, cache_write: cacheW,
        cost: 0, est: 1, status: null, stream: 0,
        session: f.replace(/\.json$/, ''), turn: null,
        src_file: p, src_line: 0
      });
    }
    used++;
    tokIn += inTok; tokOut += outTok; tokCache += cacheR;
  }

  log(`[dsh] 文件 ${files.length} 个：写入 ${used}，跳过 ${skipped}`);
  return { scanner: 'dsh', files: files.length, used, skipped, tokIn, tokOut, tokCache };
}
