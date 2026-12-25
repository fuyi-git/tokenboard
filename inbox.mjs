// 收件口（HTTP）：另一台电脑的 push-codex.cmd 通过它把 Codex usage 投到 data/inbox/codex，
// 不用 Windows 共享、也不用输 Windows 账号密码——只认一个 token（config.inbox.token）。
//
//   监听地址/端口：config.inbox.host / config.inbox.port（默认只绑 Tailscale 地址）
//   根目录：config.inbox.dir（默认 data/inbox/codex，下面就是 sessions/ 与 usage/）
//
//   GET  /inbox/ping    探活（要 token）：{ok, name, version, at}
//   GET  /inbox/list    列出已收文件：[{path, size, mtime}]（相对根目录，posix 斜杠）
//   PUT  /inbox/file?path=sessions/2026/12/24/rollout-xxx.jsonl
//                       请求体为文件原始字节（Content-Encoding: gzip 时先解压再落盘），
//                       头 X-TB-Mtime=<毫秒>；先写 .part 再 rename
//   注意：这个 server 关闭了 requestTimeout（Node 默认 300 秒会掐掉慢速上传），
//   改用「120 秒没有新字节」的空闲超时来清理死连接——慢链路（比如手机热点）传大文件
//   只要还在动就不会被掐断。
//   POST /inbox/notify  客户端投完通知一声，服务端防抖 3 秒后跑一次同步入库
//
// 只允许写两类路径（和扫描器口径一致，防止任意文件写入）：
//   sessions/YYYY/MM/DD/<文件名>.jsonl
//   usage/request-usage-YYYY-MM-DD.jsonl
// 认证：所有接口都要请求头 X-TB-Token == config.inbox.token（定长比较）。
// Tailscale 本身是 WireGuard 加密链路，所以这里用明文 HTTP 即可。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

export const INBOX_VERSION = 1;
export const MAX_FILE = 256 * 1024 * 1024;   // 与扫描器 MAX_CODEX_READ 一致（解压后的实际文件大小）
const IDLE_TIMEOUT_MS = 120000;              // 上传中途 120 秒没有新字节才算死连接
const UPLOAD_HEADERS_TIMEOUT = 120000;

// P0-2：文件名限长 {1,128}、整条相对路径 ≤240（Windows MAX_PATH 255，余量给根目录）
const SESSION_RE = /^sessions\/\d{4}\/\d{2}\/\d{2}\/[A-Za-z0-9._-]{1,128}\.jsonl$/;
const USAGE_RE = /^usage\/request-usage-\d{4}-\d{2}-\d{2}\.jsonl$/;
const MAX_REL = 240;
export function relPathOk(p) {
  if (typeof p !== 'string' || !p || p.length > MAX_REL) return false;
  return SESSION_RE.test(p) || USAGE_RE.test(p);
}

function tokenOk(req, token) {
  const got = Buffer.from(String(req.headers['x-tb-token'] || ''), 'utf8');
  const want = Buffer.from(String(token || ''), 'utf8');
  if (!want.length || got.length !== want.length) return false;
  try { return crypto.timingSafeEqual(got, want); } catch { return false; }
}

function sendJson(res, code, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(s),
    'cache-control': 'no-store'
  });
  res.end(s);
}

// 列出根目录下 sessions/ 与 usage/ 里的文件（只认真实文件，不跟目录链接）
function listInbox(root) {
  const out = [];
  const walk = (dir, rel) => {
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const full = path.join(dir, e.name);
      const r = rel ? (rel + '/' + e.name) : e.name;
      if (e.isDirectory()) { walk(full, r); continue; }
      if (!e.isFile()) continue;
      if (!relPathOk(r)) continue;
      try {
        const st = fs.statSync(full);
        out.push({ path: r, size: st.size, mtime: Math.round(st.mtimeMs) });
      } catch {}
    }
  };
  walk(path.join(root, 'sessions'), 'sessions');
  walk(path.join(root, 'usage'), 'usage');
  return out;
}

/**
 * 启动收件口。
 * @param {{cfg:object, root:string, log:Function, onNotify?:Function}} opts
 * @returns {import('node:http').Server|null}
 */
export function startInbox({ cfg, root, log, onNotify }) {
  const ic = (cfg && cfg.inbox) || null;
  // 没配 inbox 段（老配置 / demo 配置）就完全不启，也不吵日志
  if (!ic || ic.enabled === false) return null;
  const host = String(ic.host || '127.0.0.1');
  const port = +(ic.port || 3082);
  const token = String(ic.token || '');
  if (!token) { log('收件口未启动：config.inbox.token 为空（相当于没设密码，不能对外开）'); return null; }

  const handle = async (req, res) => {
    try {
      if (!tokenOk(req, token)) return sendJson(res, 401, { ok: false, error: 'token 不对（检查另一台电脑 push-codex.cmd 里的 token 是否和本机 config.json 的 inbox.token 一致）' });
      let u;
      try { u = new URL(req.url, 'http://127.0.0.1'); } catch { return sendJson(res, 400, { ok: false, error: 'URL 不合法' }); }
      const p = u.pathname;
      const m = req.method || 'GET';

      if (p === '/inbox/ping' && m === 'GET') {
        return sendJson(res, 200, { ok: true, name: 'tokenboard-inbox', version: INBOX_VERSION, at: Date.now() });
      }

      if (p === '/inbox/list' && m === 'GET') {
        return sendJson(res, 200, { ok: true, files: listInbox(root) });
      }

      if (p === '/inbox/file' && m === 'PUT') {
        const rel = String(u.searchParams.get('path') || '');
        if (!relPathOk(rel)) return sendJson(res, 400, { ok: false, error: 'path 不允许：只接受 sessions/YYYY/MM/DD/*.jsonl 与 usage/request-usage-YYYY-MM-DD.jsonl' });
        const target = path.join(root, ...rel.split('/'));
        // 绝对路径再兜一层：Windows MAX_PATH=255，临时文件还要再加 13 字符后缀
        if (target.length + 14 > 250) return sendJson(res, 400, { ok: false, error: 'path 过长（完整路径超过系统上限）' });
        const dir = path.dirname(target);
        fs.mkdirSync(dir, { recursive: true });
        const tmp = target + '.part-' + crypto.randomBytes(4).toString('hex');
        let out;
        try {
          out = fs.createWriteStream(tmp, { flags: 'wx' });
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: '写入失败：' + ((e && e.message) || String(e)) });
        }
        let size = 0, over = false, aborted = false, done = false, writeErr = null;
        let finish = null;
        const cleanup = () => { try { fs.unlinkSync(tmp); } catch {} };
        // 空闲看门狗：120 秒没有新字节就判定客户端掉线，清理临时文件；只要还在传就一直放行
        let idleTimer = null;
        // P0-2：createWriteStream 的 error 事件必须有监听——否则会变成 Unhandled 'error' event 把主进程带崩
        out.on('error', (e) => {
          if (done) return;
          writeErr = (e && e.message) || String(e);
          aborted = true;
          try { if (gunzip) gunzip.destroy(); } catch {}
          try { req.destroy(); } catch {}
          if (idleTimer) clearTimeout(idleTimer);
          cleanup();
          if (typeof finish === 'function') finish();
          else done = true;
        });
        const armIdle = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => { if (!done) { aborted = true; try { req.destroy(); } catch {} out.destroy(); cleanup(); } }, IDLE_TIMEOUT_MS);
          idleTimer.unref();
        };
        const gz = String(req.headers['content-encoding'] || '').toLowerCase().includes('gzip');
        // gzip 解压流：客户端在大文件上走 gzip（1.5MB/10MB 这种文本压缩比很高），
        // 这里边解压边写盘，解压后大小同样受 MAX_FILE 限制
        let src = req;
        let gunzip = null;
        if (gz) {
          gunzip = zlib.createGunzip({ chunkSize: 128 * 1024 });
          req.pipe(gunzip);
          src = gunzip;
          gunzip.on('error', () => { aborted = true; try { out.destroy(); } catch {} cleanup(); });
          req.on('error', () => { aborted = true; try { gunzip.destroy(); } catch {} out.destroy(); cleanup(); });
        }
        armIdle();
        await new Promise(resolve => {
          finish = () => {
            if (done) return;
            done = true;
            if (idleTimer) clearTimeout(idleTimer);
            resolve();
          };
          src.on('data', chunk => {
            if (aborted) return;
            armIdle();
            if (size + chunk.length > MAX_FILE) {
              over = true; aborted = true;
              try { req.pause(); req.resume(); } catch {}
              if (gunzip) { try { gunzip.destroy(); } catch {} }
              out.destroy(); cleanup(); finish(); return;
            }
            size += chunk.length;
            if (!out.write(chunk)) { src.pause(); out.once('drain', () => src.resume()); }
          });
          src.on('end', () => { if (aborted) { cleanup(); return finish(); } out.end(finish); });
          src.on('error', () => { aborted = true; out.destroy(); cleanup(); finish(); });
          req.on('aborted', () => { aborted = true; if (gunzip) { try { gunzip.destroy(); } catch {} } out.destroy(); cleanup(); finish(); });
          req.on('error', () => { aborted = true; if (gunzip) { try { gunzip.destroy(); } catch {} } out.destroy(); cleanup(); finish(); });
        });
        if (idleTimer) clearTimeout(idleTimer);
        if (over) return sendJson(res, 413, { ok: false, error: `文件超过 ${MAX_FILE} 字节上限` });
        if (writeErr) return sendJson(res, 500, { ok: false, error: '写入失败：' + writeErr });
        if (aborted || !size) { cleanup(); return sendJson(res, 400, { ok: false, error: aborted ? '上传中断' : '空文件' }); }
        try {
          // rename 覆盖旧文件：同分区原子替换，扫描器不会读到写了一半的文件
          fs.renameSync(tmp, target);
          const mt = Number(req.headers['x-tb-mtime']);
          if (Number.isFinite(mt) && mt > 0) {
            const d = new Date(mt);
            try { fs.utimesSync(target, d, d); } catch {}
          }
        } catch (e) {
          cleanup();
          return sendJson(res, 500, { ok: false, error: '写入失败：' + e.message });
        }
        return sendJson(res, 200, { ok: true, path: rel, size });
      }

      if (p === '/inbox/notify' && m === 'POST') {
        req.resume();
        if (typeof onNotify === 'function') { try { onNotify(); } catch {} }
        return sendJson(res, 200, { ok: true });
      }

      return sendJson(res, 404, { ok: false, error: 'not found' });
    } catch (e) {
      try { sendJson(res, 500, { ok: false, error: (e && e.message) || String(e) }); } catch {}
    }
  };

  let attempt = 0;
  let server = null;
  const tryListen = () => {
    const s = http.createServer((req, res) => { handle(req, res); });
    // 关键：慢链路上传大文件不能在 5 分钟时被 Node 默认 requestTimeout 掐断。
    // 这里把整请求超时关掉（0 = 不限时），改用上面的空闲看门狗；请求头仍给 120 秒。
    s.requestTimeout = 0;
    s.headersTimeout = UPLOAD_HEADERS_TIMEOUT;
    s.timeout = 0;
    s.keepAliveTimeout = 5000;
    let settled = false;
    s.on('error', e => {
      if (settled) return;
      settled = true;
      if (e.code === 'EADDRNOTAVAIL' || e.code === 'EADDRINUSE') {
        if (attempt === 0) log(`收件口暂时绑不上 ${host}:${port}（${e.code}），15 秒后重试（Tailscale 可能还没起来）`);
        attempt++;
        const tm = setTimeout(tryListen, 15000);
        tm.unref();
      } else {
        log('收件口监听失败：' + e.message);
      }
    });
    s.listen(port, host, () => {
      settled = true;
      server = s;
      log(`收件口已启动 http://${host}:${port}  收件目录=${root}`);
    });
  };
  tryListen();
  return null;
}
