// 探测 worker：目录计数是同步 IO，放主线程会把 HTTP 事件循环堵住。
import { parentPort, workerData } from 'node:worker_threads';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { discover } = await import('file:///' + path.join(HERE, 'discover.mjs').replace(/\\/g, '/'));
let result;
try { result = discover({ scanPaths: workerData && workerData.scanPaths }); }
catch (e) { result = { ok: false, error: (e && e.message) || String(e) }; }
parentPort.postMessage(result);
