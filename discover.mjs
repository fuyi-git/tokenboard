// 本机 agent 自动探测（只读）：
//   1) 已知 6 个扫描器的默认目录
//   2) 扫盘找其他 agent 的数据目录：遍历常见盘符，只认「名字像 agent」的目录，
//      看里面有没有 JSONL 会话文件 / sqlite 库；抽读每个候选目录下最多 3 个文件的前 64KB，
//      按 JSON 里有没有 token 用量字段 / 叫 usage|token|session 的库文件来判「有数据」。
// 不写任何文件、不改配置，只把候选清单返回给前端让人点确认。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { CATALOG } from './settings.mjs';

const KNOWN_IDS = new Set(CATALOG.map(c => c.id));

// 名字像 AI agent / 开发工具的数据目录（主要用来扫别人的 .xxx 隐藏目录和安装目录）
const AGENT_NAME_RE = /(codex|codebuddy|workbuddy|claude|cursor|windsurf|trae|qwen|kimi|gemini|antigravity|aider|opencode|amp|goose|copilot|cline|roo|continue|mausbot|orca|iflow|comate|lingma|marscode|tongyi|zhipu|qoder|devin|zed)/i;

// 绝不去的地方（系统目录 / 包管理缓存 / 版本库 / 这次审查的输出）
const HARD_SKIP = new Set([
  'windows', 'program files', 'program files (x86)', 'programdata', 'recovery',
  'system volume information', '$recycle.bin', 'perflogs', 'msocache', 'onedrivetemp',
  'node_modules', '.git', '.svn', 'appdata', 'application data',
  'local settings', 'my documents', 'cookies', 'netHood', 'recent', 'sendto',
  'templates', 'start menu', 'printHood', 'temporary internet files',
  'temp', 'tmp', 'cache', 'caches', 'cache_data', 'code cache', 'gpucache', 'logs',
  'local storage', 'session storage', 'service worker', 'blob_storage', 'indexeddb',
  'crashes', 'crashpad', 'dawncache', 'dawn webgpu cache', 'dumps', 'webcache',
  '.gradle', '.nuget', '.venv', 'venv', 'site-packages', '.pnpm-store', 'pip',
  'npm-cache', 'pnpm-store', 'yarn', 'go', 'pkg', 'vcpkg', '.cargo', '.rustup',
  'android-build', 'comfyui_windows_portable', 'aosp', 'build', 'dist', 'out',
  'extensions', 'extension development', 'backup', 'backups', 'backup2',
  '.agents', '.agent-browser', '.agent-reach',
]);

// 名字像 agent 的目录会在全盘去找；根目录白名单控制第一层
const ROOT_SCAN_RE = /agent|codex|claude|cursor|windsurf|trae|gemini|aider|opencode|goose|copilot|cline|roo|continue|tongyi|qwen|zhipu|qoder|zed/i;

function norm(p) { return path.resolve(p); }
function safeReaddir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function configHome() {
  // Electron/VS Code 系把配置放这儿
  return process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
}

export function roots() {
  const out = [];
  const home = os.homedir();
  out.push({ dir: home, depth: 4, hidden: true, label: '主目录' });
  const roam = configHome();
  if (roam) out.push({ dir: roam, depth: 3, hidden: false, label: 'Roaming' });
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  if (local) out.push({ dir: local, depth: 2, hidden: false, label: 'Local' });
  // 其他盘符（Windows）：只扫盘根下「名字像 agent」的目录
  if (process.platform === 'win32') {
    for (const L of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      const d = L + ':\\';
      if (L === (home[0] || 'C').toUpperCase()) continue;
      try { if (fs.existsSync(d)) out.push({ dir: d, depth: 3, hidden: true, label: '盘符 ' + L + ':', rootOnly: true }); } catch {}
    }
  }
  return out;
}

// 库文件名像「会话/用量」的才算数（Chromium 的 first_party_sets.db 这类噪声直接排除）
const DB_NAME_RE = /(usage|token|session|thread|chat|history|conversation|message|billing|account)/i;

// 在目录里找 agent 数据特征：返回 { jsonl: [..], sqlite: [..] }（最多各留 12 个）
function probeDir(dir) {
  const res = { jsonl: [], sqlite: [] };
  const ents = safeReaddir(dir);
  for (const e of ents) {
    if (e.isFile()) {
      const n = e.name.toLowerCase();
      if (n.endsWith('.jsonl') && res.jsonl.length < 12) res.jsonl.push(path.join(dir, e.name));
      else if ((n.endsWith('.sqlite') || n.endsWith('.db')) && DB_NAME_RE.test(n) && res.sqlite.length < 12) res.sqlite.push(path.join(dir, e.name));
    }
  }
  return res;
}

// 看 jsonl 前 64KB 里有没有 token 用量字段
function jsonlHasUsage(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(65536);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const txt = buf.slice(0, n).toString('utf8');
    let hits = 0;
    for (const line of txt.split('\n')) {
      const s = line.trim();
      if (!s || s[0] !== '{') continue;
      try {
        const o = JSON.parse(s);
        if (JSON.stringify(o).length > 0 && /(total_tokens|totalTokens|input_tokens|prompt_tokens|cached_input|uncachedInputTokens|outputTokens|tokens_used|token_usage_record|rawUsage|last_token_usage|costUsd)/.test(JSON.stringify(o))) hits++;
      } catch {}
    }
    return hits > 0;
  } catch { return false; } finally { if (fd != null) try { fs.closeSync(fd); } catch {} }
}

function dirHasAnyFile(dir, pred, limit = 60) {
  let n = 0;
  const walk = (d, depth) => {
    if (depth < 0) return;
    for (const e of safeReaddir(d)) {
      if (e.isDirectory()) { walk(path.join(d, e.name), depth - 1); continue; }
      if (pred(e.name)) { n++; if (n >= limit) return; }
    }
  };
  walk(dir, 2);
  return n;
}

function guessAgentKind(name) {
  const s = name.toLowerCase();
  const map = [
    [/claude/, 'Claude Code 系'], [/cursor/, 'Cursor'], [/windsurf/, 'Windsurf'], [/trae/, 'Trae'],
    [/gemini/, 'Gemini'], [/aider/, 'Aider'], [/opencode/, 'OpenCode'], [/goose/, 'Goose'],
    [/copilot/, 'Copilot'], [/cline/, 'Cline'], [/roo/, 'Roo'], [/continue/, 'Continue'],
    [/qwen/, '通义千问系'], [/qoder/, 'Qoder'], [/zhipu/, '智谱系'], [/zed/, 'Zed'],
    [/codex/, 'OpenAI Codex'], [/codebuddy/, 'CodeBuddy'], [/workbuddy/, 'WorkBuddy'],
    [/orca/, 'Orca'], [/mausbot/, 'OpenMausBot'],
  ];
  for (const [re, label] of map) if (re.test(s)) return label;
  return '';
}

function underKnown(p, knownRanges) {
  const low = norm(p).toLowerCase();
  for (const k of knownRanges) if (low === k || low.startsWith(k + path.sep)) return true;
  return false;
}

function scanRoot(rt, found, seenDir, knownRanges) {
  const start = rt.dir;
  if (!fs.existsSync(start)) return;
  const top = safeReaddir(start);
  const queue = [];
  for (const e of top) {
    if (!e.isDirectory()) continue;
    const name = e.name;
    const low = name.toLowerCase();
    if (HARD_SKIP.has(low) || low.startsWith('$')) continue;
    const full = path.join(start, name);
    // 第一层：名字像 agent 的目录 或 隐藏配置目录（如 .codex）
    if (rt.rootOnly) {
      if (!AGENT_NAME_RE.test(name)) continue;
      queue.push({ d: full, depth: rt.depth });
    } else {
      queue.push({ d: full, depth: rt.depth });
    }
  }
  while (queue.length) {
    const { d, depth } = queue.shift();
    const key = norm(d).toLowerCase();
    if (seenDir.has(key)) continue;
    seenDir.add(key);
    if (!fs.existsSync(d)) continue;
    if (underKnown(d, knownRanges)) continue;      // 已知扫描器的目录已经被它自己的扫描器覆盖，不再当新发现
    if (depth < 0) continue;

    const probe = probeDir(d);
    const hasJsonl = probe.jsonl.length > 0;
    const hasDb = probe.sqlite.length > 0;
    const nameLike = AGENT_NAME_RE.test(path.basename(d));
    if (nameLike || hasJsonl || hasDb) {
      const js = probe.jsonl.length ? dirHasAnyFile(probe.jsonl[0] ? d : d, n => n.endsWith('.jsonl'), 40) : 0;
      let usage = false;
      if (probe.jsonl.length) {
        for (const f of probe.jsonl.slice(0, 3)) { if (jsonlHasUsage(f)) { usage = true; break; } }
      }
      if (usage || hasDb || (nameLike && (hasJsonl || hasDb))) {
        found.push({
          path: d,
          name: path.basename(d),
          kind: guessAgentKind(path.basename(d)) || '未知',
          jsonl: js,
          db: probe.sqlite.map(p => path.basename(p)).slice(0, 4),
          hasUsage: usage,
          known: false,
        });
      }
    }
    if (depth <= 0) continue;
    for (const e of safeReaddir(d)) {
      if (!e.isDirectory()) continue;
      const nm = e.name;
      const low = nm.toLowerCase();
      if (HARD_SKIP.has(low) || low.startsWith('$')) continue;
      if (nm.startsWith('.') && !AGENT_NAME_RE.test(nm)) continue;    // 隐藏目录只有名字像 agent 的才进
      if (!nameLike && !ROOT_SCAN_RE.test(nm) && !AGENT_NAME_RE.test(nm)) continue;
      queue.push({ d: path.join(d, nm), depth: depth - 1 });
    }
  }
}

export function discover() {
  const t0 = Date.now();
  const known = [];

  // 只做「已知 6 个扫描器的默认目录是否存在 + 文件数」这一半：
  // 之前还会全盘扫 20+ 种 agent 目录并给「加入来源」，但除已适配的源外没有扫描器能收，
  // 点了只会得到一句死路提示，还先付一次全盘扫描的等待。现在收敛到能兑现的范围。
  for (const c of CATALOG) {
    for (const p of c.defaults) {
      const abs = p.startsWith('~') ? path.join(os.homedir(), p.slice(2)) : p;
      let exists = false, files = 0;
      try { exists = fs.existsSync(abs); } catch {}
      if (exists) files = dirHasAnyFile(abs, n => /\.(jsonl|json)$/i.test(n), 60);
      known.push({ id: c.id, name: c.name, path: p, abs, exists, files, note: c.note, default: true });
    }
  }

  return { ok: true, elapsedMs: Date.now() - t0, known, found: [] };
}
