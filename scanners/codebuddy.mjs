// 扫描器：CodeBuddy（~/.codebuddy/projects/**/*.jsonl）
// jsonl 结构与 WorkBuddy 同源（providerData / rawUsage / usage），只是目录和 src 不同。
// 目前本机这些文件里一条 usage 也没有（2026-12-17 实测 16 个文件、0 条），
// 适配器先接上，等它真开始记 usage 就自动有数。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { walkFiles, feedLines } from './_jsonl.mjs';
import { localDay } from '../db.mjs';
import { pickDirs } from './_paths.mjs';

export const SRC = 'codebuddy';
export const CHANNEL = 'codebuddy';

const DIRS = [path.join(os.homedir(), '.codebuddy', 'projects')];

// 只读 WorkBuddy 那种 providerData.rawUsage / usage，字段口径与 wb.mjs 保持一致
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

  log(`[codebuddy] 文件 ${files} · 含 usage ${sawUsage} · 入库 ${added}`);
  return { scanner: 'codebuddy', files, sawUsage, added };
}
