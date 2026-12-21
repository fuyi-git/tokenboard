// 探测 worker：全盘扫描是同步 IO/readdir 的长活，放主线程会把 HTTP 事件循环堵死。
import { parentPort } from 'node:worker_threads';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { discover } = await import('file:///' + path.join(HERE, 'discover.mjs').replace(/\\/g, '/'));
let result;
try { result = discover(); }
catch (e) { result = { ok: false, error: (e && e.message) || String(e) }; }
parentPort.postMessage(result);
