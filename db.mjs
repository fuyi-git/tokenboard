// tokenboard 数据层：单库三表（req / meta / ingest_state）
// 只依赖 node:sqlite（Node 22.5+ 内置），零 npm 依赖。

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function localDay(ms) {
  const d = new Date(ms);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${dd}`;
}

export function openDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS req (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      day TEXT NOT NULL,
      src TEXT NOT NULL,
      channel TEXT,
      model TEXT,
      in_tok INTEGER DEFAULT 0,
      out_tok INTEGER DEFAULT 0,
      cache_hit INTEGER DEFAULT 0,
      cache_write INTEGER DEFAULT 0,
      cost REAL DEFAULT 0,
      ms INTEGER,
      status INTEGER,
      stream INTEGER DEFAULT 0,
      session TEXT,
      turn TEXT,
      est INTEGER DEFAULT 0,
      src_file TEXT,
      src_line INTEGER,
      profile TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_req_ts ON req(ts);
    CREATE INDEX IF NOT EXISTS idx_req_day ON req(day);
    CREATE INDEX IF NOT EXISTS idx_req_model ON req(model);
    CREATE INDEX IF NOT EXISTS idx_req_src ON req(src);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_req_dedup ON req(src_file, src_line) WHERE src_file IS NOT NULL;
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE IF NOT EXISTS ingest_state (file TEXT PRIMARY KEY, size INTEGER, mtime INTEGER, rows INTEGER);
  `);

  const cols = db.prepare('PRAGMA table_info(req)').all().map(c => c.name);
  if (!cols.includes('profile')) db.exec('ALTER TABLE req ADD COLUMN profile TEXT');

  const ins = db.prepare(`
    INSERT OR IGNORE INTO req (ts,day,src,channel,model,in_tok,out_tok,cache_hit,cache_write,cost,ms,status,stream,session,turn,est,src_file,src_line,profile)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);

  return {
    raw: db,
    add(r) {
      const info = ins.run(
        r.ts, r.day || localDay(r.ts), r.src || 'gw', r.channel || null, typeof r.model === 'string' && r.model ? r.model : 'unknown',
        r.in_tok | 0, r.out_tok | 0, r.cache_hit | 0, r.cache_write | 0, r.cost || 0,
        r.ms | 0, r.status == null ? null : (r.status | 0), r.stream ? 1 : 0, r.session || null, r.turn || null, r.est ? 1 : 0,
        r.src_file || null, r.src_line ?? null, r.profile || null
      );
      return info.changes;
    },
    delFile(file) { db.prepare('DELETE FROM req WHERE src_file = ?').run(file); },
    delSrc(src) { return db.prepare('DELETE FROM req WHERE src = ?').run(src).changes; },
    range(fromMs, toMs, src) {
      const sql = `SELECT ts,day,channel,model,profile,in_tok,out_tok,cache_hit,cache_write,cost,status,session,turn,stream,est
                   FROM req WHERE ts >= ? AND ts < ?` + (src && src !== 'all' ? ' AND src = ?' : '') + ' ORDER BY ts';
      const args = src && src !== 'all' ? [fromMs, toMs, src] : [fromMs, toMs];
      return db.prepare(sql).all(...args);
    },
    count(src) {
      const q = src && src !== 'all'
        ? db.prepare('SELECT COUNT(*) n, MIN(ts) a, MAX(ts) b FROM req WHERE src = ?')
        : db.prepare('SELECT COUNT(*) n, MIN(ts) a, MAX(ts) b FROM req');
      return src && src !== 'all' ? q.get(src) : q.get();
    },
    bySrc() {
      return db.prepare("SELECT src, COUNT(*) n, SUM(in_tok+out_tok) tok, MIN(ts) a, MAX(ts) b FROM req GROUP BY src ORDER BY n DESC").all();
    },
    getState(file) { return db.prepare('SELECT * FROM ingest_state WHERE file = ?').get(file); },
    setState(file, size, mtime, rows) {
      db.prepare('INSERT INTO ingest_state (file,size,mtime,rows) VALUES (?,?,?,?) ' +
        'ON CONFLICT(file) DO UPDATE SET size=excluded.size, mtime=excluded.mtime, rows=excluded.rows')
        .run(file, size, mtime, rows);
    },
    meta(k, v) {
      if (v === undefined) {
        const r = db.prepare('SELECT v FROM meta WHERE k = ?').get(k);
        return r ? r.v : null;
      }
      db.prepare('INSERT INTO meta (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v));
    },
    close() { try { db.close(); } catch {} }
  };
}

// 只读连接（给聚合 worker 用）：不建表、不写 WAL，只提供 range 查询与关闭。
// 文件不存在或还没建表时返回 null，调用方回退到主线程路径。
export function openDbReadOnly(file) {
  if (!fs.existsSync(file)) return null;
  let db;
  try { db = new DatabaseSync(file, { readOnly: true }); } catch { return null; }
  const sql = `SELECT ts,day,channel,model,profile,in_tok,out_tok,cache_hit,cache_write,cost,status,session,turn,stream,est
               FROM req WHERE ts >= ? AND ts < ?` + '';
  const stAll = db.prepare(sql + ' ORDER BY ts');
  const stSrc = db.prepare(sql + ' AND src = ? ORDER BY ts');
  return {
    range(fromMs, toMs, src) {
      return (src && src !== 'all') ? stSrc.all(fromMs, toMs, src) : stAll.all(fromMs, toMs);
    },
    close() { try { db.close(); } catch {} }
  };
}
