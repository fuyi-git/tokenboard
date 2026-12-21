// 扫描器公用：jsonl 增量续读 + 目录遍历。
// codebuddy / wb-orca / openmausbot 这类「文件或目录里按行记账」的源共用它。
//
// 约定：每个扫描器有自己的 src（看板上「存量/增量」筛选按 src 聚合）。
// 增量续读靠 ingest_state 表按「文件 + 字节偏移」记录，同一个文件只读新增的完整行。

import fs from 'node:fs';
import path from 'node:path';
import { localDay } from '../db.mjs';

export function walkFiles(dir, exts, opts = {}) {
  const out = [];
  const skip = opts.skipDir ? new RegExp(opts.skipDir) : null;
  const maxDepth = opts.maxDepth ?? 8;
  const rec = (d, depth) => {
    if (depth > maxDepth) return;
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (skip && skip.test(e.name)) continue;
        rec(p, depth + 1);
      } else if (exts.some(x => e.name.endsWith(x))) {
        out.push(p);
      }
    }
  };
  rec(dir, 0);
  return out;
}

/**
 * 按字节偏移增量读一个文件的新增完整行，逐行回调 handler(lineObj, lineNo)。
 * 文件变短（被重写）则从 0 重读，并先删掉该文件旧记录。
 * @returns {number} 新增入库条数（handler 返回值累加）
 */
const MAX_FEED_READ = 64 * 1024 * 1024;   // 单个 jsonl 一次新读几十 MB 以上就跳过，别把内存撑爆

export function feedLines(db, file, handler, opts = {}) {
  const dry = !!opts.dry;
  let st;
  try { st = fs.statSync(file); } catch { return 0; }

  const state = db.getState(file);
  let offset = state ? state.size : 0;
  let lineNo = state ? state.rows : 0;

  if (offset > st.size) {
    if (!dry) db.delFile(file);
    offset = 0; lineNo = 0;
  }
  if (offset === st.size) return 0;

  const len = st.size - offset;
  if (len > MAX_FEED_READ) {
    if (opts.log) opts.log(`[jsonl] 跳过过大文件（新增 >${MAX_FEED_READ} 字节）：${file}`);
    return 0;
  }
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buf, 0, len, offset); } finally { fs.closeSync(fd); }

  const text = buf.toString('utf8');
  const nl = text.lastIndexOf('\n');
  if (nl < 0) return 0;

  const complete = text.slice(0, nl);
  const consumed = Buffer.byteLength(complete, 'utf8') + 1;
  const arr = complete.split('\n');
  let added = 0;

  for (let i = 0; i < arr.length; i++) {
    const s = arr[i];
    if (!s.trim()) continue;
    let o;
    try { o = JSON.parse(s); } catch { continue; }
    try { added += handler(o, lineNo + i) || 0; } catch { /* 单行解析失败不拖垮整份文件 */ }
  }

  if (!dry) db.setState(file, offset + consumed, st.mtimeMs, lineNo + arr.length);
  return added;
}

export { localDay };
