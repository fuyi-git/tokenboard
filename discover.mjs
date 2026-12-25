// 本机已知来源目录检查（只读）：
//   对 CATALOG 里每个扫描器的默认目录，检查「目录是否存在 + 里面有多少个它的扫描器会读的文件」。
// 不写任何文件、不改配置，只把结果返回给设置页展示。
//
// 2026-12-25 起不再保留已下线的「全盘扫新 agent」逻辑（roots/scanRoot/probeDir 等 163 行死代码）。
// 计数口径对齐各扫描器的实际读取深度与文件类型，且不再在 60 个处截断（P2-4 / P2-5）。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { CATALOG } from './settings.mjs';

function safeReaddir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

// 计数上限（足够覆盖单机常见量级）
const LIMIT = 10000;

// 递归数目录下满足 pred 的文件数；depth=0 只看这一层；limit 为真正的全局上限（到量即停）
function countFiles(dir, pred, limit = LIMIT, maxDepth = 2, skipDir = null) {
  let n = 0;
  let stop = false;
  const walk = (d, depth) => {
    if (stop || depth < 0) return;
    for (const e of safeReaddir(d)) {
      if (stop) return;
      if (e.isDirectory()) {
        if (skipDir && skipDir.test(e.name)) continue;
        walk(path.join(d, e.name), depth - 1);
        continue;
      }
      if (pred(e.name)) {
        n++;
        if (n >= limit) { stop = true; return; }
      }
    }
  };
  walk(dir, maxDepth);
  return n;
}

// Codex 的用量数据不在 ~/.codex 顶层，而在 sessions/YYYY/MM/DD/*.jsonl（逐层嵌套）
// 与 usage/request-usage-*.jsonl；顶层只有 auth.json / dictation-history 这类配置噪声。
// 按扫描器实际会读的目录去数，才不会把「有 88 个 rollout」报成「0 个文件」。
// sessions/ 存在但里面 0 个文件时，回退看 usage/（只有提取文件的机器，P2-4 / F-07）。
export function countCodexFiles(abs) {
  const sessN = dirHasAnyFile(path.join(abs, 'sessions'), n => n.endsWith('.jsonl'), LIMIT, 6, /^(skills|\.tmp|\.sandbox)$/);
  if (sessN > 0) return sessN;
  const usageN = dirHasAnyFile(path.join(abs, 'usage'), n => /^request-usage-.*\.jsonl$/i.test(n), LIMIT, 0);
  if (usageN > 0) return usageN;
  return dirHasAnyFile(abs, n => n.endsWith('.jsonl'), LIMIT, 0);
}

function dirHasAnyFile(dir, pred, limit = LIMIT, maxDepth = 2, skipDir = null) {
  if (!fs.existsSync(dir)) return 0;
  return countFiles(dir, pred, limit, maxDepth, skipDir);
}

// 每个来源默认目录按扫描器口径计数（深度/类型与 scanners/*.mjs 对齐）
function countForSource(id, abs) {
  if (id === 'codex') return countCodexFiles(abs);
  if (id === 'wb' || id === 'codebuddy' || id === 'wb-orca') {
    return dirHasAnyFile(abs, n => n.endsWith('.jsonl'), LIMIT, 8, /^backup/i);
  }
  if (id === 'dsh') return dirHasAnyFile(abs, n => n.endsWith('.json'), LIMIT, 0);
  if (id === 'openmausbot') return dirHasAnyFile(abs, n => n.endsWith('.jsonl'), LIMIT, 0);
  return dirHasAnyFile(abs, n => /\.(jsonl|json)$/i.test(n), LIMIT, 2);
}

export function discover(opts = {}) {
  const t0 = Date.now();
  const known = [];
  const scanPaths = (opts && opts.scanPaths && typeof opts.scanPaths === 'object') ? opts.scanPaths : {};

  // 只做「已知扫描器的默认目录是否存在 + 文件数」这一半：
  // 之前还会全盘扫 20+ 种 agent 目录并给「加入来源」，但除已适配的源外没有扫描器能收，
  // 点了只会得到一句死路提示，还先付一次全盘扫描的等待。现在收敛到能兑现的范围。
  for (const c of CATALOG) {
    for (const p of c.defaults) {
      const abs = p.startsWith('~') ? path.join(os.homedir(), p.slice(2)) : p;
      let exists = false, files = 0;
      try { exists = fs.existsSync(abs); } catch {}
      if (exists) files = countForSource(c.id, abs);
      // 生效路径：配置里给了自定义路径时，扫描器实际扫的是它，不是默认目录
      const eff = Array.isArray(scanPaths[c.id]) && scanPaths[c.id].length ? scanPaths[c.id] : null;
      known.push({
        id: c.id, name: c.name, path: p, abs, exists, files, note: c.note, default: true,
        effective: eff,          // null = 用默认目录；非空 = 配置覆盖（A-08 让「探测到的」与「正在扫的」可对照）
        overridden: !!eff
      });
    }
  }

  return { ok: true, elapsedMs: Date.now() - t0, known, found: [] };
}
