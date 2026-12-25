// 看板静态快照：把 www/index.html 需要的聚合数据预先算好、连 CSS/JS 一起内联，
// 生成一个双击就能打开的独立 HTML（data/看板快照.html）。
// 目录结构与 gateway 版一致，只是路径落在这个服务自己的 www/ 和 data/ 里。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { aggregate } from './stats.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WWW = path.join(HERE, 'www');

// 快照目录跟着 config.db 走（多实例、自定义库路径时不串到别的实例）
function dataDirOf(cfg) {
  const dbPath = path.resolve(HERE, (cfg && cfg.db) || 'data/tokenboard.db');
  return path.dirname(dbPath);
}

// P3-4（U-06）：离线快照只烘「当天 / 近 7 天 / 近 30 天」三档；其它区间（3 天、60 天、自定义、全部）
// 统一在页面上置灰并共用一句说明，避免「点了才发现不支持」。
const RANGES = [1, 7, 30];
export const SNAP_RANGES = RANGES;
export const SNAP_RANGE_LABEL = '当天 / 7 天 / 30 天';
// 来源档位由实际库里的来源推出（覆盖 wb / dsh(gw) / codex / codebuddy / openmausbot / wb-orca）
function srcListOf(db) {
  const have = new Set(db.bySrc().map(r => r.src));
  return ['all'].concat([...have].sort());
}

// P4 A-05：别名查表必须 hasOwnProperty —— constructor / __proto__ 等原型键走裸查表会返回函数/对象
export function makeAliasFn(aliases) {
  const map = aliases && typeof aliases === 'object' ? aliases : {};
  return v => (map && Object.prototype.hasOwnProperty.call(map, v)) ? map[v] : v;
}

function statsOf(db, days, src, aliasFn) {
  const t = new Date();
  t.setHours(0, 0, 0, 0);
  const to = t.getTime() + 864e5;
  let from;
  if (!days) {
    const first = db.count('all').a;
    if (first) {
      const d = new Date(first);
      d.setHours(0, 0, 0, 0);
      from = d.getTime();
    } else {
      from = to - 864e5;
    }
  } else {
    from = t.getTime() - (days - 1) * 864e5;
  }
  return aggregate(db.range(from, to, src), from, to, { aliases: aliasFn });
}

function stamp(ms) {
  const d = new Date(ms);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const STUB = [
  '(function(){',
  '  var S=window.__SNAP__;',
  '  if(window.__GW_LIVE__)return;',
  '  function ok(body){return {ok:true,status:200,json:function(){return Promise.resolve(body)},',
  '    text:function(){return Promise.resolve(JSON.stringify(body))},headers:{get:function(){return "application/json"}}};}',
  '  function no(msg){return {ok:false,status:503,json:function(){return Promise.resolve({error:msg})},',
  '    text:function(){return Promise.resolve("")},headers:{get:function(){return null}}};}',
  '  window.fetch=function(u){',
  '    var url=String(u&&u.url||u);',
  '    if(url.indexOf("/api/stats")>-1){',
  '      var f=/[?&]from=(\\d+)/.exec(url), t=/[?&]to=(\\d+)/.exec(url), s=/[?&]src=([a-z0-9_-]+)/.exec(url);',
  '      var days=f&&t?Math.max(1,Math.round(((+(t[1]))-(+(f[1])))/864e5)):30;',
  '      var box=S.stats[days];',
  '      if(!box) return Promise.resolve(no("离线快照只烘了 当天 / 7 天 / 30 天 三档；其它区间请连服务看（http://127.0.0.1:3081/）"));',
  '      var sk=(s&&s[1])||"all";',
  '      if(!box[sk]) return Promise.resolve(no("快照里没有来源 "+sk+" 的分档；请连服务查看"));',
  '      return Promise.resolve(ok(box[sk]));',
  '    }',
  '    if(url.indexOf("/api/health")>-1) return Promise.resolve(ok({ok:true,first:S.first,lastSync:S.at||0}));',
  '    if(url.indexOf("/api/config")>-1) return Promise.resolve(ok(S.conf));',
  '    if(url.indexOf("/api/day")>-1) return Promise.resolve(no("离线快照不含按天数据；请连服务看（http://127.0.0.1:3081/）"));',
  '    if(url.indexOf("/api/sync")>-1) return Promise.resolve(no("离线快照不支持手动同步"));',
  '    if(url.indexOf("/api/settings")>-1) return Promise.resolve(no("离线快照不支持设置保存"));',
  '    return Promise.resolve(no("离线快照不支持该操作；请连服务看（http://127.0.0.1:3081/）"));',
  '  };',
  '})();'
].join('\n');

export function writeSnapshot({ db, cfg, log = () => {} }) {
  const aliasFn = makeAliasFn(cfg.modelAliases);
  const SRCS = srcListOf(db);
  const DATA = dataDirOf(cfg);

  const stats = {};
  for (const d of RANGES) {
    stats[d] = {};
    for (const s of SRCS) stats[d][s] = statsOf(db, d, s, aliasFn);
  }
  stats.all = {};
  for (const s of SRCS) stats.all[s] = statsOf(db, 0, s, aliasFn);
  stats.all.allDays = stats.all.all.keys.length;

  // 独立服务没有网关那套渠道/模型配置，conf 给空壳（前端 buildModelList 能容 null）
  const conf = { channels: [], models: [] };
  const payload = { at: Date.now(), first: db.count('all').a || Date.now(), stats, conf };

  let html = fs.readFileSync(path.join(WWW, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(WWW, '_shared.css'), 'utf8');
  const js = fs.readFileSync(path.join(WWW, '_shared.js'), 'utf8');

  const idxCss = fs.readFileSync(path.join(WWW, 'index.css'), 'utf8');
  const idxJs = fs.readFileSync(path.join(WWW, 'index.js'), 'utf8');

  html = html.replace(/<link[^>]*_shared\.css[^>]*>/i, () => `<style>\n${css}\n</style>`);
  html = html.replace(/<link[^>]*index\.css[^>]*>/i, () => `<style>\n${idxCss}\n</style>`);
  html = html.replace(/<script src="\/_shared\.js"><\/script>/i, () => `<script>\n${js}\n</script>`);
  html = html.replace(/<script src="\/index\.js"><\/script>/i, () => `<script>\n${idxJs}\n</script>`);
  // JSON 内联进 <script>：把 < 转义掉，防模型名/标题里出现 </script> 提前闭合
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  // P3-4：`__GW_SNAP__=1` 让页面进入「离线快照」模式（置灰连服务控件、点置灰项浮出 .snap-tip 说明）；
  // 经 /snapshot 由在线服务打开时 server 会注入 `__GW_LIVE__=1`，此时按联机处理。
  const inject = '\n<script>window.__SNAP__=' + safeJson + ';window.__GW_SNAP__=1;</script>\n'
    + '<script>\n' + STUB + '\n</script>';
  html = html.replace(/<body([^>]*)>/i, m => m + '\n' + inject);

  fs.mkdirSync(DATA, { recursive: true });
  const out = path.join(DATA, '看板快照.html');
  const tmp = out + '.tmp';
  fs.writeFileSync(tmp, html);
  fs.renameSync(tmp, out);
  log('看板快照已更新', Math.round(html.length / 1024) + 'KB', out, '档位=' + RANGES.map(d => d === 1 ? '当天' : d + '天').join('/'), stamp(payload.at));
  return out;
}
