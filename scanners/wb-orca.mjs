// 扫描器：wb-orca（~/.wb-orca/projects/**/*.jsonl）
// 目录结构和 CodeBuddy 那套 jsonl 同源（messages + providerData），但从来没见过 usage 字段：
// 2026-12-17 实测只有 1 个 jsonl、3 行、无 usage。适配器照样接上，等它落了 usage 就能进账。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { walkFiles, feedLines } from './_jsonl.mjs';
import { localDay } from '../db.mjs';
import { pickDirs } from './_paths.mjs';

export const SRC = 'wb-orca';
export const CHANNEL = 'wb-orca';

const DIRS = [path.join(os.homedir(), '.wb-orca', 'projects')];

function extract(o) {
  const pd = o && o.providerData;
  if (!pd || typeof pd !== 'object') return null;
  const ru = pd.rawUsage || {};
  const u = pd.usage || {};
  const total = ru.total_tokens || u.totalTokens;
  if (!total) return null;
  const det = ru.prompt_tokens_details || {};
  return {
    inp: +(ru.prompt_tokens || u.inputTokens || 0),
    out: +(ru.completion_tokens || u.outputTokens || 0),
    hit: +(ru.prompt_cache_hit_tokens ?? det.cached_tokens ?? 0) || 0,
    write: +(det.cached_creation_tokens ?? det.cache_write_tokens ?? ru.prompt_cache_write_tokens ?? 0) || 0,
    total: +total,
    model: pd.model || pd.requestModelId || pd.requestModelName || 'unknown',
    msgId: pd.messageId || null
  };
}

export function scan(db, opts = {}) {
  const log = opts.log || (() => {});
  let files = 0, added = 0, sawUsage = 0;

  for (const dir of pickDirs(opts, DIRS)) {
    if (!fs.existsSync(dir)) continue;
    for (const file of walkFiles(dir, ['.jsonl'], { skipDir: '^backup', maxDepth: 6 })) {
      files++;
      added += feedLines(db, file, (o, ln) => {
        const e = extract(o);
        if (!e) return 0;
        sawUsage++;
        const ts = +o.timestamp || Date.now();
        return db.add({
          ts, day: localDay(ts), src: SRC, channel: CHANNEL, model: e.model,
          in_tok: e.inp, out_tok: e.out, cache_hit: e.hit, cache_write: e.write,
          cost: 0, ms: 0, status: null, stream: 0, est: 1,
          session: o.sessionId || path.basename(file).replace(/\.jsonl$/, '').slice(0, 8),
          turn: o.parentId || e.msgId || null,
          src_file: file, src_line: ln
        });
      }, { dry: opts.dry });
    }
  }

  log(`[wb-orca] 文件 ${files} · 含 usage ${sawUsage} · 入库 ${added}`);
  return { scanner: 'wb-orca', files, sawUsage, added };
}
