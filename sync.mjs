// 同步编排：按配置文件逐个叫扫描器，汇总结果，顺手把快照重烘。
// 扫描器接口统一：export function scan(db, opts) → { scanner, added, ... }。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { openDb } from './db.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function loadCfg() {
  const p = process.env.TB_CONFIG || path.join(HERE, 'config.json');
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    // 首次使用：还没有 config.json 就按 config.example.json 的默认配置跑
    if (!process.env.TB_CONFIG) {
      const ex = path.join(HERE, 'config.example.json');
      if (fs.existsSync(ex)) return JSON.parse(fs.readFileSync(ex, 'utf8'));
    }
    throw e;
  }
}

let syncing = null;
let lastSync = { at: 0, ok: false, results: [] };

export function getLastSync() { return lastSync; }

/**
 * 跑一次完整扫描（所有扫描器）。
 * @param {{log?: Function, dry?: boolean}} [opts]
 */
export async function runSync(opts = {}) {
  const log = opts.log || (() => {});
  if (syncing) return { ok: false, busy: true };

  syncing = (async () => {
    const t0 = Date.now();
    const cfg = loadCfg();
    const dbPath = path.resolve(HERE, cfg.db || 'data/tokenboard.db');
    const db = openDb(dbPath);
    const results = [];
    let totalAdded = 0;
    let netAdded = 0;
    const failed = [];
    let rowsBefore = 0;
    try { rowsBefore = db.count('all').n || 0; } catch {}

    try {
      const names = opts.snapOnly ? [] : (cfg.scanners || ['wb', 'dsh']);
      for (const name of names) {
        let mod;
        try {
          mod = await import('file:///' + path.join(HERE, 'scanners', name + '.mjs').replace(/\\/g, '/'));
        } catch (e) {
          log(`扫描器 ${name} 加载失败：${e.message}`);
          results.push({ scanner: name, err: e.message, added: 0 });
          continue;
        }
        try {
          const paths = (cfg.scanPaths && cfg.scanPaths[name]) || null;
          const r = await mod.scan(db, { log, dry: opts.dry, pricing: cfg.pricing || null, paths });
          results.push(r);
          totalAdded += r.added || 0;
          if (r && r.err) failed.push({ scanner: name, err: r.err });
        } catch (e) {
          const msg = (e && e.message) || String(e);
          log(`扫描器 ${name} 执行失败：${msg}`);
          results.push({ scanner: name, err: msg, added: 0 });
          failed.push({ scanner: name, err: msg });
        }
      }
      // P3-3（U-05）：扫描器是整文件重读（delFile+add），totalAdded 是「重读行数」不是净增；
      // 同步前后 count(*) 的差值才是用户想知道的「新增」。
      try { netAdded = (db.count('all').n || 0) - rowsBefore; } catch { netAdded = 0; }
    } finally {
      try { db.close(); } catch {}
    }

    // 同步完成后重烘快照（静态 HTML，供双击打开 / 无服务时兜底）
    if (!opts.dry) {
      try {
        const { writeSnapshot } = await import('./snapshot.mjs');
        const db2 = openDb(dbPath);
        try { writeSnapshot({ db: db2, cfg, log }); } finally { db2.close(); }
      } catch (e) {
        log('快照生成失败：' + e.message);
      }
    }

    const ms = Date.now() - t0;
    const partial = failed.length > 0;
    const at = Date.now();
    lastSync = { at, ok: !partial, partial, failed: failed.length, results, ms, netAdded };
    if (partial) {
      log(`同步部分失败 · 重读 ${totalAdded} 条 · 新增 ${netAdded} 条 · 失败来源 ${failed.length} 个（${failed.map(f => f.scanner).join(',')}）· ${ms}ms`);
      return { ok: false, partial: true, failed: failed.length, failures: failed, ms, totalAdded, netAdded, results };
    }
    log(`同步完成 · 重读 ${totalAdded} 条 · 新增 ${netAdded} 条 · ${ms}ms`);
    return { ok: true, partial: false, failed: 0, ms, totalAdded, netAdded, results, at };
  })();

  try { return await syncing; } finally { syncing = null; }
}

// 同步 + 烘快照是一段 8~13 秒的同步阻塞活（node:sqlite 同步 API），放主线程会把 HTTP
// 事件循环一起堵死、页面点什么都超时。所以服务端走这个入口：整段丢进 worker 线程，
// 主线程只等消息。同一时刻只允许一个 worker 在跑（busy 语义与 runSync 一致）。
let workerRunning = null;

export function runSyncInWorker(opts = {}) {
  const log = opts.log || (() => {});
  if (workerRunning) return Promise.resolve({ ok: false, busy: true });
  const timeoutMs = opts.timeoutMs || 120000;
  return new Promise(resolve => {
    const w = new Worker(path.join(HERE, 'worker.mjs'), { workerData: { dry: !!opts.dry, snapOnly: !!opts.snapOnly } });
    let done = null;
    // 扫描 worker 卡死（文件锁、超大文件、异常 db）时不能永久占位：
    // 到点强制 terminate，workerRunning 由 exit 处理器清空，同步功能自愈
    const kill = setTimeout(() => {
      log(`同步 worker 超 ${Math.round(timeoutMs / 1000)} 秒未返回，强制终止`);
      done = done || { ok: false, error: `同步超时（${Math.round(timeoutMs / 1000)}s）被终止` };
      try { w.terminate(); } catch {}
    }, timeoutMs);
    kill.unref();
    w.on('message', m => {
      if (m && m.type === 'log') log(...(m.args || []));
      else if (m && m.type === 'done') {
        done = m.result;
        // P2-7：worker 里跑的同步在这里落地到 lastSync，getLastSync() 才有真实内容
        // （以前只有主线程直接跑 runSync 才更新它，服务端全走 worker → 导出空转）
        if (done && typeof done === 'object') {
          lastSync = {
            at: done.at || Date.now(), ok: !!done.ok, partial: !!done.partial,
            failed: done.failed || 0, results: done.results || [], ms: done.ms || 0,
            netAdded: done.netAdded || 0, totalAdded: done.totalAdded || 0
          };
        }
      }
    });
    w.on('error', e => { log('同步 worker 出错：' + ((e && e.message) || e)); done = done || { ok: false, error: (e && e.message) || String(e) }; });
    w.on('exit', () => { clearTimeout(kill); workerRunning = null; resolve(done || { ok: false, error: 'worker 无结果退出' }); });
    workerRunning = w;
  });
}

export { loadCfg };
