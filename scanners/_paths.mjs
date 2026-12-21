// 扫描路径解析：config.json 的 scanPaths 里每个来源一组路径（支持 ~ 展开）；
// 没配（或为空）就退回扫描器自带的默认路径。
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 相对路径按项目根解析（与 settings.mjs 的校验同一口径）：demo 配置里写相对目录，
// 不管从哪个 cwd 启动都能找到；不写相对路径时行为与之前完全一致。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function expandPath(p) {
  const s = String(p == null ? '' : p).trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (/^~[\\/]/.test(s)) return path.join(os.homedir(), s.slice(2));
  if (!path.isAbsolute(s)) return path.resolve(ROOT, s);
  return path.normalize(s);
}

export function pickDirs(opts, defaults) {
  const c = opts && Array.isArray(opts.paths) ? opts.paths.map(expandPath).filter(Boolean) : [];
  if (!c.length) return defaults;
  // 去重（同一目录写两种写法时别扫两遍）
  const seen = new Set(); const out = [];
  for (const d of c) { const k = path.resolve(d).toLowerCase(); if (seen.has(k)) continue; seen.add(k); out.push(d); }
  return out;
}
