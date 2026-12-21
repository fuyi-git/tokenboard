// 扫描器：OpenMausBot 的用量日志（~/.openmausbot/usage/*.jsonl）
// 一行一个 turn：{model, input, output, costUsd, startedAt, endedAt, usageStatus, threadId, turnId}
//
// 实况（2026-12-17 查过）：目录里的文件只到 2026-11，而且 usageStatus 全是 "unavailable"、
// input/output 全是 0 —— 那时候它的驱动没回 usage。适配器照样按字段读，等它哪天有数了直接进账。
// 注意它有两个嵌套层：usage/*.jsonl（按 turn）和 usage/spans/*.jsonl（按 step，只有 contextTokens）。
// 只读 turn 那份，span 没有 token 拆分，拿它算会重复计数。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { walkFiles, feedLines } from './_jsonl.mjs';
import { localDay } from '../db.mjs';
import { pickDirs } from './_paths.mjs';

export const SRC = 'openmausbot';
export const CHANNEL = 'openmausbot';

const DIR = path.join(os.homedir(), '.openmausbot', 'usage');

function tsOf(o) {
  for (const k of ['endedAt', 'at', 'startedAt']) {
    const v = o[k];
    if (!v) continue;
    if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return Date.now();
}

export function scan(db, opts = {}) {
  const log = opts.log || (() => {});
  let files = 0, added = 0, sawUsage = 0;

  const dirs0 = pickDirs(opts, [DIR]);
  const list = [];
  for (const dir of dirs0) {
    if (!fs.existsSync(dir)) { log('[openmausbot] 目录不存在：' + dir); continue; }
    // 只认 usage/ 这一层，spans/ 子目录排除（它只有 contextTokens，没有输入输出拆分）
    for (const f of walkFiles(dir, ['.jsonl'], { maxDepth: 1 })) if (path.dirname(f) === dir) list.push(f);
  }
  if (!list.length) return { scanner: 'openmausbot', files: 0, sawUsage: 0, added: 0 };

  for (const file of list) {
    files++;
    added += feedLines(db, file, (o, ln) => {
      const inp = +o.input || 0;
      const out = +o.output || 0;
      if (inp + out <= 0) return 0;      // 这一条没记到用量，跳过
      sawUsage++;
      const ts = tsOf(o);
      const model = String(o.model || 'unknown').replace(/^[a-z0-9-]+-official\//i, '');
      return db.add({
        ts, day: localDay(ts), src: SRC, channel: CHANNEL, model,
        in_tok: inp, out_tok: out, cache_hit: 0, cache_write: 0,
        cost: +o.costUsd || 0, ms: 0, status: null, stream: 0, est: 1,
        session: o.threadId || o.botId || null,
        turn: o.turnId || null,
        src_file: file, src_line: ln
      });
    }, { dry: opts.dry });
  }

  log(`[openmausbot] 文件 ${files} · 含 usage ${sawUsage} · 入库 ${added}`);
  return { scanner: 'openmausbot', files, sawUsage, added };
}
