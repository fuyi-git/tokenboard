// 合成示例数据：生成一份**虚构的**会话记录（假 session、假路径、假用量），
// 写进 .demo/ 并用它起一个看板实例，让第一次打开的人看到「有数据时长什么样」。
//
//   node demo.mjs              # 生成 .demo/ 数据 + 起服务（默认 127.0.0.1:3092）
//   node demo.mjs --keep       # 只重新生成数据，不起服务
//   node demo.mjs --noopen     # 不起服务时用：--keep；起服务但不自动开浏览器
//   TB_PORT=3100 node demo.mjs # 换端口
//
// 数据按「今天」往前铺 45 天，所以默认 30 天窗口里永远有数；每次运行都重写，
// 不会和真实库混在一起（库路径固定是 .demo/tokenboard.demo.db，已在 .gitignore）。
// 生成是确定性的（固定种子），同一日期范围内每行数字一致。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEMO = path.join(HERE, '.demo');
const WB_DIR = path.join(DEMO, 'wb', 'demo-project');
const DSH_DIR = path.join(DEMO, 'dsh');

// 确定性伪随机（mulberry32）
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ri = (r, a, b) => Math.floor(a + r() * (b - a + 1));

const MODELS = [
  { id: 'deepseek-v4.1-flash', w: 30, inp: [9000, 42000], out: [200, 900] },
  { id: 'deepseek-v4-pro', w: 18, inp: [12000, 60000], out: [300, 1800] },
  { id: 'glm-5.3', w: 22, inp: [8000, 38000], out: [200, 1200] },
  { id: 'MiniMax-M4', w: 10, inp: [7000, 30000], out: [150, 900] },
  { id: 'kimi-k3', w: 20, inp: [6000, 26000], out: [250, 1400] },
];
const WEIGHTS = [];
for (const m of MODELS) for (let i = 0; i < m.w; i++) WEIGHTS.push(m);

function pickModel(r) { return WEIGHTS[Math.floor(r() * WEIGHTS.length)]; }

// 只删本次要重写的文件：某些沙箱会把 fs.rmSync 劫持成回收站操作并直接失败，
// 所以不用递归删除，逐个 unlink（删不掉就覆盖写，不影响结果）。
function rmQuiet(p) {
  // 沙箱的回收站垫片会拦截 unlink、文件被别的进程打开时也删不掉：
  // 退而求其次，先截成 0 字节（SQLite 把空文件当新库），再试一次删
  try { fs.unlinkSync(p); return; } catch {}
  try { if (fs.existsSync(p)) fs.truncateSync(p, 0); } catch {}
  try { fs.unlinkSync(p); } catch {}
}
function clearDir(dir, ext) {
  let ents = [];
  try { ents = fs.readdirSync(dir); } catch { return; }
  for (const n of ents) if (!ext || n.endsWith(ext)) rmQuiet(path.join(dir, n));
}

function localDayStart(ms) {
  const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime();
}

async function main() {
  fs.mkdirSync(WB_DIR, { recursive: true });
  fs.mkdirSync(DSH_DIR, { recursive: true });
  clearDir(WB_DIR, '.jsonl');
  clearDir(DSH_DIR, '.json');
  for (const f of ['tokenboard.demo.db', 'tokenboard.demo.db-wal', 'tokenboard.demo.db-shm', '看板快照.html']) rmQuiet(path.join(DEMO, f));

  const r = rng(20261221);
  const today = localDayStart(Date.now());
  const DAYS = 45;

  // ---- wb：45 天，每天 3~9 个会话，每个会话 2~11 次调用 ----
  // 每行格式与 WorkBuddy 落盘的 jsonl 同源（type=message/assistant，providerData.rawUsage）
  let wbRows = 0;
  const wbLines = [];   // 按天分文件，方便看
  for (let d = DAYS - 1; d >= 0; d--) {
    const dayBase = today - d * 864e5;
    const dayFile = path.join(WB_DIR, 'demo-wb-' + new Date(dayBase).toISOString().slice(0, 10) + '.jsonl');
    const dayRows = [];
    const weekend = [0, 6].includes(new Date(dayBase).getDay());
    const sessN = weekend ? ri(r, 2, 5) : ri(r, 4, 9);
    for (let s = 0; s < sessN; s++) {
      const sid = 'demo-wb-s' + d + '-' + s;
      const turns = ri(r, 2, 10);
      let t = dayBase + ri(r, 8, 22) * 36e5 + ri(r, 0, 59) * 6e4;
      for (let k = 0; k < turns; k++) {
        t += ri(r, 1, 14) * 6e4;
        const m = pickModel(r);
        const inp = ri(r, m.inp[0], m.inp[1]);
        const cached = Math.round(inp * (0.25 + r() * 0.5));
        const out = ri(r, m.out[0], Math.min(m.out[1], Math.round(inp * 0.09)));
        const rec = {
          id: 'demo-wb-m' + d + '-' + s + '-' + k,
          parentId: k ? 'demo-wb-m' + d + '-' + s + '-' + (k - 1) : null,
          timestamp: t,
          type: k % 3 === 2 ? 'function_call' : 'message',
          role: k % 3 === 2 ? undefined : 'assistant',
          status: k % 17 === 16 ? 'incomplete' : 'completed',
          sessionId: sid,
          message: { role: 'assistant', content: [{ type: 'text', text: '示例回复（合成数据）' }] },
          providerData: {
            model: m.id,
            messageId: 'demo-msg-' + d + '-' + s + '-' + k,
            rawUsage: {
              prompt_tokens: inp,
              completion_tokens: out,
              total_tokens: inp + out,
              prompt_tokens_details: { cached_tokens: cached }
            }
          }
        };
        dayRows.push(JSON.stringify(rec));
        wbRows++;
      }
    }
    wbLines.push([dayFile, dayRows.join('\n') + '\n']);
  }
  for (const [f, txt] of wbLines) fs.writeFileSync(f, txt, 'utf8');

  // ---- dsh：每会话一个 json（45 天里挑 18 天，每天 1~3 个）----
  let dshRows = 0;
  for (let d = DAYS - 1; d >= 0; d--) {
    if (r() > 0.42) continue;
    const dayBase = today - d * 864e5;
    const n = ri(r, 1, 3);
    for (let k = 0; k < n; k++) {
      const m = pickModel(r);
      const inp = ri(r, 4000, 18000);
      const cached = Math.round(inp * (0.2 + r() * 0.4));
      const out = ri(r, m.out[0], Math.min(m.out[1], Math.round(inp * 0.09)));
      const ts = dayBase + ri(r, 9, 21) * 36e5 + ri(r, 0, 59) * 6e4;
      const rec = {
        record: {
          identity: { id: 'demo-dsh-s' + d + '-' + k, createdAt: ts },
          model: m.id,
          sessionStats: {
            title: '合成示例会话（dsh）',
            tokenUsage: {
              uncachedInputTokens: inp - cached,
              cacheReadTokens: cached,
              cacheWriteTokens: 0,
              outputTokens: out
            }
          },
          rows: { 'demo-turn-1': { text: '示例内容' } }
        }
      };
      fs.writeFileSync(path.join(DSH_DIR, 'demo-dsh-s' + d + '-' + k + '.json'), JSON.stringify(rec), 'utf8');
      dshRows++;
    }
  }

  const cfg = {
    listen: { host: '127.0.0.1', port: 3092 },
    db: '.demo/tokenboard.demo.db',
    dayRoll: '01:00',
    syncOnStart: true,
    scanners: ['wb', 'dsh'],
    modelAliases: {
      'deepseek-flash': 'deepseek-v4.1-flash',
      'deepseek-v4.1-flash-1214': 'deepseek-v4.1-flash',
      'deepseek-v4.1-flash@no-think': 'deepseek-v4.1-flash'
    },
    scanPaths: { wb: ['.demo/wb'], dsh: ['.demo/dsh'] }
  };
  fs.writeFileSync(path.join(DEMO, 'config.json'), JSON.stringify(cfg, null, 2) + '\n', 'utf8');

  console.log(`[demo] 合成数据已生成：wb ${wbRows} 条 / dsh ${dshRows} 个会话 → ${DEMO}`);
  if (process.argv.includes('--keep')) return { cfg, wbRows, dshRows };

  process.env.TB_CONFIG = path.join(DEMO, 'config.json');
  if (!process.env.TB_PORT) process.env.TB_PORT = String(cfg.listen.port);
  await import('./server.mjs');
  const url = 'http://127.0.0.1:' + (process.env.TB_PORT || cfg.listen.port) + '/';
  console.log('[demo] 看板：' + url + '（Ctrl+C 结束；数据都在 ' + DEMO + '，不动真实库）');
  if (!process.argv.includes('--noopen') && process.platform === 'win32') {
    try { (await import('node:child_process')).spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore', detached: true }).unref(); } catch {}
  }
}

main().catch(e => { console.error('[demo] 失败：' + ((e && e.stack) || e)); process.exit(1); });
