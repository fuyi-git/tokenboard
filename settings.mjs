// 设置：扫描来源目录（config.json 的 scanPaths / scanners）。
// 这里只做白名单校验 + 落盘（写前备份 .bak），不碰数据库。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// verified: 是否经过实机数据验证。未验证的适配器按同源结构写好但本机从未出过数，
// 默认只在 config.example.json 启用已验证的三个；其余在设置里标「未验证」，由用户自行勾选。
export const CATALOG = [
  { id: 'wb', name: 'WorkBuddy', verified: true, defaults: ['~/.workbuddy/projects', '~/.workbuddy/projects-remote'], note: 'projects 与 projects-remote 的会话 jsonl' },
  { id: 'dsh', name: 'dsh', verified: true, defaults: ['~/.dsh/storages/session_projcache/sessions'], note: '会话缓存 json（每会话一个文件）' },
  { id: 'codex', name: 'Codex', verified: true, defaults: ['~/.codex'], note: '指向 .codex 根目录（内含 sessions/ 与 state_5.sqlite）' },
  { id: 'codebuddy', name: 'CodeBuddy', verified: false, defaults: ['~/.codebuddy/projects'], note: 'jsonl，与 WorkBuddy 同源结构（未验证）' },
  { id: 'openmausbot', name: 'OpenMausBot', verified: false, defaults: ['~/.openmausbot/usage'], note: 'usage/*.jsonl 按 turn 记账（未验证）' },
  { id: 'wb-orca', name: 'wb-orca', verified: false, defaults: ['~/.wb-orca/projects'], note: 'jsonl，与 WorkBuddy 同源结构（未验证）' },
];

export function cfgPath() {
  return process.env.TB_CONFIG || path.join(HERE, 'config.json');
}

export function readCfgRaw() {
  const p = cfgPath();
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) {
    // 首次使用（还没有 config.json）时退回 config.example.json，不让 /api/settings 直接 500
    if (!process.env.TB_CONFIG) {
      try { return JSON.parse(fs.readFileSync(path.join(HERE, 'config.example.json'), 'utf8')); } catch {}
    }
    throw e;
  }
}

export function writeCfgRaw(obj) {
  const p = cfgPath();
  try { if (fs.existsSync(p)) fs.copyFileSync(p, p + '.bak'); } catch {}
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, p);
}

function cleanPaths(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const v of list) {
    const s = String(v == null ? '' : v).trim();
    if (!s || s.length > 400) continue;
    if (/[\r\n]/.test(s)) continue;
    if (!out.includes(s)) out.push(s);
    if (out.length >= 20) break;
  }
  return out;
}

// 返回 { scanPaths, scanners, warnings }
// 部分合并语义：body.scanPaths 里出现的来源才更新（空数组＝清掉该来源自定义路径、回到默认），
// 没出现的来源保留原配置；body.scanners 出现才更新，否则保留原配置。
export function normalizeSettings(body, cur = null) {
  const ids = new Set(CATALOG.map(c => c.id));
  const prev = cur && typeof cur === 'object' ? cur : readCfgRaw();
  const prevSp = (prev.scanPaths && typeof prev.scanPaths === 'object') ? prev.scanPaths : {};
  const inSp = body && typeof body.scanPaths === 'object' && body.scanPaths ? body.scanPaths : {};
  const scanPaths = {};
  const warnings = [];
  for (const c of CATALOG) {
    let arr = null;
    if (Object.prototype.hasOwnProperty.call(inSp, c.id)) {
      arr = cleanPaths(inSp[c.id]);           // 出现在请求里：空数组 = 清掉
      const bad = [];
      for (const p of arr) {
        const abs = expandForCheck(p);
        if (!abs) { warnings.push('路径写法不合法，已忽略：' + p); bad.push(p); continue; }
        if (!fs.existsSync(abs)) { warnings.push('路径不存在，已忽略：' + p); bad.push(p); }
      }
      const good = arr.filter(p => !bad.includes(p));
      if (good.length) scanPaths[c.id] = good;
    } else if (Array.isArray(prevSp[c.id]) && prevSp[c.id].length) {
      scanPaths[c.id] = cleanPaths(prevSp[c.id]);  // 未出现：保留原值
    }
  }
  let scanners;
  if (Array.isArray(body && body.scanners)) {
    scanners = [];
    for (const v of body.scanners) {
      const s = String(v || '').trim();
      if (ids.has(s) && !scanners.includes(s)) scanners.push(s);
    }
  } else {
    scanners = prev.scanners || CATALOG.map(c => c.id);
  }
  return { scanPaths, scanners, warnings };
}

function expandForCheck(p) {
  const s = String(p == null ? '' : p).trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (/^~[\\/]/.test(s)) return path.join(os.homedir(), s.slice(2));
  // 相对路径按项目根解析（与 scanners/_paths.mjs 同一口径），demo 配置可直接写相对目录
  return path.isAbsolute(s) ? s : path.resolve(HERE, s);
}
