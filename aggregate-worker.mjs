// 聚合 worker：把 /api/stats 的冷算（读库 + 聚合，实测大区间 1–3 秒的同步 CPU）
// 从主线程挪到 worker 线程，避免一个冷查询把 HTTP 事件循环堵住（连点区间、多人同时开页时明显）。
//
// 协议：
//   workerData: { dbPath, from, to, src, aliases }
//   postMessage({ ok:true, val }) / { ok:false, error }
import { parentPort, workerData } from 'node:worker_threads';
import { openDbReadOnly } from './db.mjs';
import { aggregate } from './stats.mjs';

try {
  const { dbPath, from, to, src, aliases } = workerData || {};
  const db = openDbReadOnly(dbPath);
  if (!db) throw new Error('数据库只读打开失败');
  let rows;
  try { rows = db.range(from, to, src); } finally { db.close(); }
  const aliasMap = aliases && typeof aliases === 'object' ? aliases : {};
  const aliasFn = v => (aliasMap && aliasMap[v]) ? aliasMap[v] : v;
  const val = aggregate(rows, from, to, { aliases: aliasFn });
  parentPort.postMessage({ ok: true, val });
} catch (e) {
  parentPort.postMessage({ ok: false, error: (e && e.message) || String(e) });
}
