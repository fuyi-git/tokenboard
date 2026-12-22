// 聚合层：把 req 行折算成看板要的结构（与前端 A 契约一致）

export const MAX_RANGE_DAYS = 400;

export function buildKeys(fromMs, toMs) {
  const keys = [];
  const cur = new Date(fromMs); cur.setHours(0, 0, 0, 0);
  const last = new Date(toMs - 1); last.setHours(0, 0, 0, 0);
  let truncated = false;
  while (cur.getTime() <= last.getTime()) {
    if (keys.length >= MAX_RANGE_DAYS) { truncated = true; break; }
    keys.push(fmtDay(cur));
    cur.setDate(cur.getDate() + 1);
  }
  if (!keys.length) keys.push(fmtDay(last));
  if (truncated) keys.truncated = true;
  return keys;
}

function fmtDay(d) {
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${dd}`;
}

function quant(sorted, p) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)));
  return sorted[i];
}

// 模型别名归一：三个名字（deepseek-flash / deepseek-v4.1-flash / deepseek-v4.1-flash-1214）
// 在看板里合并成一个 deepseek-v4.1-flash。库里的 model 列不改名——原始记录要留得住，
// 以后要分开看还能按名字拆；这里只在聚合时映射一次。
// 别名表在 config.json 的 modelAliases 里，调用方把「函数」传进来，聚合层不碰配置。
const IDENTITY = v => v;

export function aggregate(rows, fromMs, toMs, opts = {}) {
  const norm = typeof opts.aliases === 'function' ? opts.aliases : IDENTITY;
  const keys = buildKeys(fromMs, toMs);
  const dayIdx = new Map(keys.map((k, i) => [k, i]));
  const byDay = {};
  // ss/st 是临时集合，循环结束后折成 sess/turn 两个数字
  // inp/out/ch 是逐日的输入 / 输出 / 缓存命中 token（2026-12-22 起）：逐日输入输出比折线要用
  for (const k of keys) byDay[k] = { tot: 0, m: {}, ss: new Set(), st: new Set(), inp: 0, out: 0, ch: 0 };

  const byModel = new Map();
  const sess = new Set();
  const turns = new Set();
  let tot = 0, inp = 0, out = 0, ch = 0, cost = 0, reqs = 0, failReqs = 0, rated = 0;

  // 日活矩阵：7 行（周一至周日）× 24 列（0-23 时），格子里放 token。
  // 这里只保留「星期几 × 几点」两维，刻意不带具体日期——这是隐私边界：
  // 作息规律看得出来（「周三上午最忙」），但任何一天的轨迹都还原不出来。
  // 用 token 而不是请求次数：wb 侧是逐请求、gw 侧是逐会话，两边的「次数」含义不一样，
  // 混在一起算会得出没有意义的数；token 两个来源口径一致，也和上面那张每日图对得上。
  const wdh = Array.from({ length: 7 }, () => new Array(24).fill(0));

  // 窄区间的备用维度：日期 × 小时。
  // 区间不足一周时，星期矩阵必然有五六行全空，读起来像坏了；而窄区间是使用者
  // 自己选的窗口，按日期摊开不额外泄露什么。只在窄区间产出，宽区间一律 null——
  // 这不是性能取舍，是隐私边界：一旦给出「每天 × 每小时」，作息时间表就又回来了。
  const hd = keys.length < 7 ? Object.fromEntries(keys.map(k => [k, new Array(24).fill(0)])) : null;

  // 每天有量的小时数。只在这一个循环里攒，出口只给「平均每天几小时」这种聚合值，
  // 按日的小时明细不下发 —— 墙上那张作息表就是这么被拼回来的。
  const hourByDay = new Map();

  for (const r of rows) {
    if (r.ts < fromMs || r.ts >= toMs) continue;
    const dt = new Date(r.ts);
    const day = fmtDay(dt);
    const d = byDay[day];
    if (!d) continue;
    // status 为空 = 来源没有记录过结果（不是成功也不是失败）：token 照算，
    // 但不算进「有状态」的条数；失败数/成功率只在 rated>0 时才有意义（F-11）。
    const ok = r.status == null || (r.status >= 200 && r.status < 300);
    if (r.status != null) rated++;
    const tk = r.in_tok + r.out_tok;
    wdh[(dt.getDay() + 6) % 7][dt.getHours()] += tk;   // getDay(): 周日=0 → 转成周一=0
    if (hd) hd[day][dt.getHours()] += tk;
    let hArr = hourByDay.get(day);
    if (!hArr) { hArr = new Array(24).fill(0); hourByDay.set(day, hArr); }
    hArr[dt.getHours()] += tk;
    d.tot += tk;
    d.inp += r.in_tok; d.out += r.out_tok; d.ch += r.cache_hit;
    const mid = norm(r.model);
    d.m[mid] = (Object.prototype.hasOwnProperty.call(d.m, mid) ? d.m[mid] : 0) + tk;
    if (r.session) d.ss.add(r.session);
    if (r.turn) d.st.add(r.turn);

    let m = byModel.get(mid);
    if (!m) {
      m = { id: mid, tok: 0, reqs: 0, fail: 0, rated: 0, inp: 0, out: 0, ch: 0, cost: 0, sizes: [], daily: new Array(keys.length).fill(0), ss: new Set(), st: new Set() };
      byModel.set(mid, m);
    }
    m.tok += tk; m.inp += r.in_tok; m.out += r.out_tok;
    m.ch += r.cache_hit; m.cost += r.cost;
    m.daily[dayIdx.get(day)] += tk;
    if (r.status != null) m.rated++;
    if (ok) { m.reqs++; m.sizes.push(tk); } else { m.fail++; }
    if (r.session) m.ss.add(r.session);
    if (r.turn) m.st.add(r.turn);

    tot += tk; inp += r.in_tok; out += r.out_tok; ch += r.cache_hit; cost += r.cost;
    if (ok) reqs++; else failReqs++;
    if (r.session) sess.add(r.session);
    if (r.turn) turns.add(r.turn);
  }

  const models = [...byModel.values()].map(m => {
    m.sizes.sort((a, b) => a - b);
    m.p10 = quant(m.sizes, 0.1); m.p25 = quant(m.sizes, 0.25); m.p50 = quant(m.sizes, 0.5);
    m.p75 = quant(m.sizes, 0.75); m.p90 = quant(m.sizes, 0.9);
    m.sessN = m.ss.size; m.turnN = m.st.size;
    delete m.sizes; delete m.ss; delete m.st;
    return m;
  }).sort((a, b) => b.tok - a.tok);

  const days = keys.filter(k => byDay[k].tot > 0).length || 1;

  // 日活块的六个数字，服务端算完再下发。天数要各算各的：
  // 区间往往不是整周，工作日/周末的日均直接拿总量比会偏。
  const live = (() => {
    let wdN = 0, weN = 0, wdTok = 0, weTok = 0, wdH = 0, weH = 0;
    for (const [k, arr] of hourByDay) {
      const dow = new Date(k + 'T00:00:00').getDay();
      const we = dow === 0 || dow === 6;
      let h = 0;
      for (let i = 0; i < 24; i++) if (arr[i] > 0) h++;
      const tk = byDay[k].tot;
      if (we) { weN++; weTok += tk; weH += h; }
      else { wdN++; wdTok += tk; wdH += h; }
    }
    const n = hourByDay.size || 1;
    return {
      avg: tot / n, avgH: (wdH + weH) / n,
      wdAvg: wdN ? wdTok / wdN : 0, wdH: wdN ? wdH / wdN : 0,
      weAvg: weN ? weTok / weN : 0, weH: weN ? weH / weN : 0,
      wdN, weN
    };
  })();

  // Set 直接 JSON 出去会变成 {}，折成数字
  for (const k of keys) {
    const d = byDay[k];
    d.sess = d.ss.size;
    d.turn = d.st.size;
    delete d.ss; delete d.st;
  }

  return {
    keys, byDay, models, tot, inp, out, ch, cost, reqs, failReqs, rated, truncated: !!keys.truncated,
    sess: sess.size, turns: turns.size, days, wdh, hd, live,
    from: fromMs, to: toMs,
    gen: Date.now()
  };
}
