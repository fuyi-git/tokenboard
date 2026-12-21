// 同步 worker：把「扫描本机所有 harness + 重烘快照」整段挪到 worker 线程里跑。
// 原因：这段是纯同步 IO/CPU（node:sqlite 同步 API + 全量聚合烘快照）实测要 8~13 秒，
// 放主线程上会把 HTTP 事件循环一起堵死——页面此时发 /api/stats 只能干等，前端就报「实时接口超时」。
//
// 协议：parentPort 消息
//   { type:'log', args:[...] }           每一行日志原样转给主线程 console
//   { type:'done', result: {...} }       runSync 的返回值
import { parentPort, workerData } from 'node:worker_threads';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { runSync } = await import('file:///' + path.join(HERE, 'sync.mjs').replace(/\\/g, '/'));

const log = (...a) => parentPort.postMessage({ type: 'log', args: a.map(String) });

let result;
try {
  result = await runSync({ log, dry: !!workerData?.dry, snapOnly: !!workerData?.snapOnly });
} catch (e) {
  result = { ok: false, error: (e && e.message) || String(e) };
}
parentPort.postMessage({ type: 'done', result });
