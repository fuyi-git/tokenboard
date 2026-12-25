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
    -- P3-1：会话元信息（标题 / 项目 / cwd），供 /api/day 的会话清单兜底命名。
    -- 只存「来源里本来就有的」信息：WorkBuddy 的标题仍走 ~/.workbuddy/workbuddy.db，
    -- 这里收的是 codex 的 threads 标题与 usage 导出里的 project / rollout 的 cwd。
    CREATE TABLE IF NOT EXISTS session_meta (session TEXT PRIMARY KEY, title TEXT, project TEXT, cwd TEXT, updated_at INTEGER);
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
      // P4 A-04：token 计数以前用 `x | 0` 落库 —— 32 位有符号截断，42.9 亿会变 -6、5e9 回绕成 7 亿。
      // 统一钳到 [0, 2^31-1]：负数/NaN/缺失按 0，超大取上限，不让单条脏行把合计带负。
      const tok = v => {
        const n = Number(v);
        if (!Number.isFinite(n)) return 0;
        return Math.max(0, Math.min(2147483647, Math.round(n)));
      };
      // P4 A-05：模型名若命中 Object.prototype 的成员（constructor / __proto__ / toString…），
      // 下游对象查表会把函数/原型当值（id 丢失 → 前端白屏），统一落 'unknown'。
      const BAD_MODEL = /^(?:__proto__|constructor|prototype|valueOf|toString|toLocaleString|hasOwnProperty|isPrototypeOf|propertyIsEnumerable|__defineGetter__|__defineSetter__|__lookupGetter__|__lookupSetter__)$/;
      const mdl = (typeof r.model === 'string' && r.model && !BAD_MODEL.test(r.model)) ? r.model : 'unknown';
      const info = ins.run(
        r.ts, r.day || localDay(r.ts), r.src || 'gw', r.channel || null, mdl,
        tok(r.in_tok), tok(r.out_tok), tok(r.cache_hit), tok(r.cache_write), r.cost || 0,
        r.ms | 0, r.status == null ? null : (r.status | 0), r.stream ? 1 : 0, r.session || null, r.turn || null, r.est ? 1 : 0,
        r.src_file || null, r.src_line ?? null, r.profile || null
      );
      return info.changes;
    },
    delFile(file) { db.prepare('DELETE FROM req WHERE src_file = ?').run(file); },
    delSrc(src) { return db.prepare('DELETE FROM req WHERE src = ?').run(src).changes; },
    // P0-1：停用来源时「行 + ingest_state」一起清（同一事务）。
    // 只删 req 不清 state 的话，重新启用时扫描器看到文件大小/时间没变就跳过，历史几乎回不来。
    delSrcFull(src) {
      const files = db.prepare('SELECT DISTINCT src_file FROM req WHERE src = ? AND src_file IS NOT NULL').all(src).map(r => r.src_file);
      let rows = 0, states = 0;
      db.exec('BEGIN');
      try {
        rows = db.prepare('DELETE FROM req WHERE src = ?').run(src).changes;
        const del = db.prepare('DELETE FROM ingest_state WHERE file = ?');
        for (const f of files) {
          if (String(f).startsWith('codex:thread:')) continue;  // 虚拟键，不进 ingest_state
          states += del.run(f).changes;
        }
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch {}
        throw e;
      }
      return { rows, states };
    },
    // P0-1：dry-run 用——按将被停用的来源统计会清掉多少 req 行与 ingest_state 条
    purgePlan(scanners, toSrc) {
      const keep = new Set(scanners.map(toSrc));
      const out = [];
      const qState = db.prepare('SELECT COUNT(*) c FROM ingest_state WHERE file IN (SELECT DISTINCT src_file FROM req WHERE src = ? AND src_file IS NOT NULL)');
      for (const r of db.prepare('SELECT src, COUNT(*) n FROM req GROUP BY src ORDER BY n DESC').all()) {
        const srcName = r.src;
        if (srcName === 'wb' && scanners.includes('wb')) continue;
        if (keep.has(srcName)) continue;
        out.push({ src: srcName, rows: r.n, states: qState.get(srcName).c });
      }
      return out;
    },
    range(fromMs, toMs, src, opts) {
      // P5-3（U-08）：buildDay 要识别子代理会话（src_file 路径带 /subagents/），opts.withFile 时多带一列 src_file
      const extra = opts && opts.withFile ? ',src_file' : '';
      const sql = `SELECT ts,day,channel,model,profile,in_tok,out_tok,cache_hit,cache_write,cost,status,session,turn,stream,est${extra}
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
    // P3-1：会话元信息（标题 / 项目 / cwd）。只补不清——扫描器每次给的都是「现在知道的」，
    // 不能因为某次没取到就抹掉已经有的标题（只覆盖非空字段）。
    setSessionMeta(session, { title, project, cwd } = {}) {
      const s = String(session || '').trim();
      if (!s) return 0;
      const t = title ? String(title).trim().slice(0, 200) : null;
      const p = project ? String(project).trim().slice(0, 200) : null;
      const c = cwd ? String(cwd).trim().slice(0, 400) : null;
      if (!t && !p && !c) return 0;
      db.prepare(
        'INSERT INTO session_meta (session,title,project,cwd,updated_at) VALUES (?,?,?,?,?) ' +
        'ON CONFLICT(session) DO UPDATE SET ' +
        'title=COALESCE(excluded.title, session_meta.title), ' +
        'project=COALESCE(excluded.project, session_meta.project), ' +
        'cwd=COALESCE(excluded.cwd, session_meta.cwd), updated_at=excluded.updated_at'
      ).run(s, t, p, c, Date.now());
      return 1;
    },
    getSessionMeta(session) {
      try { return db.prepare('SELECT session,title,project,cwd FROM session_meta WHERE session = ?').get(String(session || '')) || null; }
      catch { return null; }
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
