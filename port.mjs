// 启动脚本的小助手（start-tokenboard.cmd 用）：
//   node port.mjs            打印当前配置的端口（config.json，缺省 3081）
//   node port.mjs --check    探测本机该端口上的看板是否健康（退出码 0=活着，1=没起/不健康）
// 端口口径与 server.mjs 一致：TB_PORT > config.json.listen.port > 3081。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const cfgPath = process.env.TB_CONFIG || path.join(HERE, 'config.json');

function readPort() {
  if (process.env.TB_PORT) return String(+process.env.TB_PORT || 3081);
  for (const f of [cfgPath, path.join(HERE, 'config.example.json')]) {
    try {
      const c = JSON.parse(fs.readFileSync(f, 'utf8'));
      const p = Number(c && c.listen && c.listen.port);
      if (p > 0 && p < 65536) return String(p);
    } catch {}
  }
  return '3081';
}

const port = readPort();

if (process.argv.includes('--check')) {
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/api/health', { signal: AbortSignal.timeout(2500) });
    const j = await r.json();
    process.exit(r.ok && j && j.ok ? 0 : 1);
  } catch {
    process.exit(1);
  }
} else {
  process.stdout.write(port);
}
