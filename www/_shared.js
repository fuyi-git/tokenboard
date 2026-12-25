/* 两个页面共用的小工具：格式化、模型卡数据整理、主题。
   页面自己只管取数和画自己那半屏。 */
(function () {
  // 关于 file://：页面引的是绝对路径 /_shared.js，双击直接打开本来就取不到脚本。
  // 离线查看请用服务生成的静态快照（data/看板快照.html，样式与脚本已内联），
  // 这里不再写死端口跳转（端口可被 config.json 改掉，跳错地方只会白屏）。

  // 页面挂在哪儿，就把它自己的前缀告诉它。dsh 插件把这两个页面挂在 /token-panel 下
  // （同源，零端口）；直接由 server.mjs 托管时没人设这个值，就是空串、走根路径。
  var API = window.__GW_API_BASE || '';

  function dk(d) {
    var m = d.getMonth() + 1, dd = d.getDate();
    return d.getFullYear() + '-' + (m < 10 ? '0' : '') + m + '-' + (dd < 10 ? '0' : '') + dd;
  }
  function fmt(n) {
    if (n == null || isNaN(n)) return '-';
    if (n >= 1e8) return (n / 1e8).toFixed(2) + '亿';
    if (n >= 1e6) return Math.round(n / 1e4) + '万';
    if (n >= 1e4) return (n / 1e4).toFixed(1) + '万';
    return String(Math.round(n));
  }
  // 大数字专用：把「49.24亿」切成数字 + 单位两段，单位用正常字重、和数字之间留一点空。
  // 只有小标题那种 600 字重的地方需要，正文里 fmt() 就够了。
  function fmtU(n) {
    var s = fmt(n);
    var m = /^([\d.,]+)(.+)$/.exec(s);
    if (!m) return esc(s);
    return m[1] + '<span class="un">' + m[2] + '</span>';
  }
  // 纯文本用：只把数字和单位之间补一个空格，不改字重
  function fmtS(n) {
    return fmt(n).replace(/([\d.])(亿|万)$/, '$1 $2');
  }
  function nf(n) { return Math.round(n || 0).toLocaleString('en-US'); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function q(arr, p) {
    if (!arr || !arr.length) return 0;
    var i = Math.min(arr.length - 1, Math.max(0, Math.round((arr.length - 1) * p)));
    return arr[i];
  }

  // 前 10 个模型各占一个色，剩下的统一灰。卡片小曲线和每日堆叠图共用这一套，
  // 所以两处的「第 N 名」永远是同一个颜色。
  var SER = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9', 's10'];
  var REST = 'sr';

  function sparkPoints(arr, w, h) {
    var n = arr.length;
    var max = Math.max.apply(null, arr), min = Math.min.apply(null, arr);
    var X = function (i) { return (n <= 1 ? 0 : i / (n - 1) * w).toFixed(1); };
    if (max === min) {
      var yy = max > 0 ? h / 2 : h - 1;
      return arr.map(function (_, i) { return X(i) + ',' + yy.toFixed(1); }).join(' ');
    }
    return arr.map(function (v, i) {
      var y = h - (v - min) / (max - min) * (h - 4) - 2;
      return X(i) + ',' + y.toFixed(1);
    }).join(' ');
  }

  /* 把「历史用量记录」和「配置里的模型」合成一份卡片数据。
     同名模型大小写不同（GLM-5.3 / glm-5.3）按小写归并成一张卡；
     P50/P90 没法跨记录合并，取用量最大那条的真实值，不估算。 */
  function buildModelList(A, CONF) {
    // P4 A-05：用 Object.create(null) 做查表字典 —— 'constructor' / '__proto__' 之类模型名
    // 走 {} 查表会命中 Object.prototype 成员（函数/对象），下面 m.id.toLowerCase() 直接抛错、整页白屏；
    // 且 m.id 缺失/非字符串时兜底成 'unknown'，不让一条脏模型名把卡片列表带崩。
    var confMap = Object.create(null), confLow = Object.create(null), out = [], seenLow = Object.create(null);
    var modelId = function (m) {
      var s = (m && typeof m.id === 'string') ? m.id.trim() : '';
      return s || 'unknown';
    };
    ((CONF && CONF.models) || []).forEach(function (m) {
      var id = modelId(m);
      confMap[id] = m;
      confLow[id.toLowerCase()] = m;
    });
    var n = A ? A.keys.length : 30, zero = [];
    for (var i = 0; i < n; i++) zero.push(0);

    if (A) {
      var byLow = Object.create(null), order = [];
      A.models.forEach(function (m) {
        var id = modelId(m);
        var k = id.toLowerCase();
        if (!byLow[k]) {
          byLow[k] = { id: id, tok: 0, reqs: 0, fail: 0, inp: 0, out: 0, ch: 0,
            p50: 0, p90: 0, sessN: 0, turnN: 0, daily: zero.slice(), names: [], conf: null, hasUse: false, main: null };
          order.push(k);
        }
        var t = byLow[k];
        t.names.push(id);
        if (id > t.id) t.id = id;
        t.tok += m.tok || 0; t.reqs += m.reqs || 0; t.fail += m.fail || 0;
        t.inp += m.inp || 0; t.out += m.out || 0; t.ch += m.ch || 0;
        t.sessN += m.sessN || 0; t.turnN += m.turnN || 0;
        if (!t.main || (m.tok || 0) > t.main.tok) t.main = { tok: m.tok || 0, p50: m.p50 || 0, p90: m.p90 || 0 };
        if (m.daily) m.daily.forEach(function (v, i2) { t.daily[i2] = (t.daily[i2] || 0) + v; });
      });
      order.forEach(function (k) {
        var t = byLow[k];
        t.p50 = t.main ? t.main.p50 : 0;
        t.p90 = t.main ? t.main.p90 : 0;
        delete t.main;
        t.conf = confMap[t.id] || confLow[k] || null;
        t.hasUse = t.tok > 0;
        seenLow[k] = 1;
        out.push(t);
      });
    }

    ((CONF && CONF.models) || []).forEach(function (c) {
      var id = modelId(c);
      if (seenLow[id.toLowerCase()]) return;
      out.push({ id: id, tok: 0, reqs: 0, fail: 0, inp: 0, out: 0, ch: 0, p50: 0, p90: 0,
        sessN: 0, turnN: 0, daily: zero.slice(), conf: c, hasUse: false, names: [id] });
    });

    out.sort(function (a, b) {
      if (a.hasUse !== b.hasUse) return a.hasUse ? -1 : 1;
      if (a.hasUse) return b.tok - a.tok;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return out;
  }

  /* 主题：两个页面各存各的记忆，切换后互不干扰也就无所谓，统一键更省事 */
  function initTheme(btn) {
    var saved = '';
    try { saved = localStorage.getItem('gw-theme') || ''; } catch (e) {}
    if (saved === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
    if (!btn) return;
    btn.textContent = document.documentElement.getAttribute('data-theme') === 'dark' ? '浅色' : '深色';
    btn.addEventListener('click', function () {
      var el = document.documentElement;
      var dark = el.getAttribute('data-theme') === 'dark';
      el.setAttribute('data-theme', dark ? 'light' : 'dark');
      try { localStorage.setItem('gw-theme', dark ? 'light' : 'dark'); } catch (e) {}
      btn.textContent = dark ? '深色' : '浅色';
    });
  }

  window.GW = {
    API: API, dk: dk, fmt: fmt, fmtU: fmtU, fmtS: fmtS, nf: nf, esc: esc, q: q, SER: SER, REST: REST,
    sparkPoints: sparkPoints, buildModelList: buildModelList, initTheme: initTheme
  };
})();
