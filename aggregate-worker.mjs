// 聚合 worker：把 /api/stats 与 /api/model 的冷算（读库 + 聚合 / 过滤 + 排序，实测大区间 1–3 秒的同步 CPU）
// 从主线程挪到 worker 线程，避免一个冷查询把 HTTP 事件循环堵住（连点区间、多人同时开页时明显）。
// P4 A-06：/api/model 也走这里（workerData.mode === 'model'）——以前它在主线程同步 db.range + 全量 filter，
// 一次冷请求能把 /api/health 拖到 2.5 秒。
// P4 A-05：别名查表改 hasOwnProperty，模型名为 constructor / __proto__ 时不再拿到原型成员。
//
// 协议：
//   workerData: { dbPath, from, to, src, aliases }                        → 返回聚合结果
//   workerData: { mode:'model', dbPath, from, to, src, aliases, model }   → 返回单模型详情
//   postMessage({ ok:true, val }) / { ok:false, error }
import { parentPort, workerData } from 'node:worker_threads';
import { openDbReadOnly } from './db.mjs';
import { aggregate, modelDetail } from './stats.mjs';

try {
  const wd = workerData || {};
  const { dbPath, from, to, src, aliases } = wd;
  const db = openDbReadOnly(dbPath);
  if (!db) throw new Error('数据库只读打开失败');
  let rows;
  try { rows = db.range(from, to, src); } finally { db.close(); }
  const aliasMap = aliases && typeof aliases === 'object' ? aliases : {};
  const aliasFn = v => (aliasMap && Object.prototype.hasOwnProperty.call(aliasMap, v)) ? aliasMap[v] : v;
  if (wd.mode === 'model') {
    parentPort.postMessage({ ok: true, val: modelDetail(rows, from, to, wd.model, aliasFn) });
  } else {
    const val = aggregate(rows, from, to, { aliases: aliasFn });
    parentPort.postMessage({ ok: true, val });
  }
} catch (e) {
  parentPort.postMessage({ ok: false, error: (e && e.message) || String(e) });
}
