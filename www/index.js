(function(){
var API=GW.API, fmt=GW.fmt, fmtU=GW.fmtU, fmtS=GW.fmtS, nf=GW.nf, esc=GW.esc, SER=GW.SER, REST=GW.REST, sparkPoints=GW.sparkPoints, dk=GW.dk;

var DATA_MIN=new Date(), DATA_MAX=new Date();
var state={days:30,src:'all',hi:null,expand:false,range:null,cur:null};
// P3-4：离线快照模式（双击打开 data/看板快照.html 时由 snapshot.mjs 注入 __GW_SNAP__）。
// 快照只烘了 当天 / 7 天 / 30 天 三档，且 /api/day、/api/sync、/api/settings 都不支持，
// 所以这些控件统一置灰、共用一句说明；经 /snapshot 由在线服务打开时会注入 __GW_LIVE__ → 视为联机。
var SNAP_MODE = !window.__GW_LIVE__ && !!window.__GW_SNAP__;

// 整页等比缩放（2026-12-21 第四版）：桌面宽屏以 1440×810（16:9）为设计画布做 html zoom，
// 字号/边距/卡片/图表一起按比例放大；窄屏或矮屏（<1221 宽 或 <600 高）不启用，走原流式布局。
var FIT_W=1440, FIT_H=810;   // 设计画布 / 主卡片最大尺寸（第五版：只缩小、不放大）
// 第八版：顶栏缩放档位（1× / 1.25× / 1.5×），只在桌面宽屏（fit 生效）时起作用；
// 窗口放不下当前档位时自动退回「窗口能容纳的最大值」，所以 1080P 下 1.5× 也会被压到 1.33×。
var ZOOM=[1,1.25,1.5];
var zoomZ=1;
try{ var _z=parseFloat(localStorage.getItem('gw-zoom')||'1'); if(ZOOM.indexOf(_z)>=0) zoomZ=_z; }catch(e){}
function fitCanvas(){
  var r=document.documentElement, w=window.innerWidth||r.clientWidth, h=window.innerHeight||r.clientHeight;
  var fit=(w>=1221&&h>=600);
  if(!fit){
    r.classList.remove('fit','dh-s','bigview');
    ['--dw','--dh','--vw','--vh','--k'].forEach(function(p){ r.style.removeProperty(p); });
    return;
  }
  // k = min(档位, w/1440, h/810)：默认 1× 时窗口比画布大 → k=1，主卡片保持最大尺寸居中；
  // 选 1.25× / 1.5× 时按档位放大（高分屏 / 4K 用），比画布小才整体等比缩小
  // 第十四版：区间 / 当日两视图共用同一个 k（不再给当日单独扣 56px 顶栏），
  // 顶栏字号/高度在两视图切换时不再跳；当日九格高度改由 CSS 按 --vh 自适应（见 html.fit .modal.day-modal）。
  var k=Math.min(zoomZ, w/FIT_W, h/FIT_H);
  if(!(k>0)) k=1;
  k=Math.max(0.3, k);
  r.classList.add('fit');
  r.classList.add('dh-s');
  r.classList.toggle('bigview', k>=1 && (w>FIT_W+0.5 || h>FIT_H+0.5));
  r.style.setProperty('--dw', FIT_W+'px');
  r.style.setProperty('--dh', FIT_H+'px');
  r.style.setProperty('--vw', (w/k).toFixed(2)+'px');
  r.style.setProperty('--vh', (h/k).toFixed(2)+'px');
  r.style.setProperty('--k', k.toFixed(5));
}
fitCanvas();
var A=null, CONF=null;
// 请求序号：连点区间按钮时只认最后一次的结果，慢的不许盖快的
var drawSeq=0;

async function loadMeta(){
  try{
    var j=await (await fetch(API+'/api/health')).json();
    if(j.first){var d=new Date(j.first);d.setHours(0,0,0,0);DATA_MIN=d;}
    // 来源不区分：所有来源合并看，顶栏不再给来源筛选
  }catch(e){}
  var t=new Date();t.setHours(0,0,0,0);DATA_MAX=t;
}

// 头号数字：区间 Token 用量 + 每日总量柱状（下排就是主视觉，任何宽度都一行数字一行图）
// 2026-12-10 改版：图里不再只有「最高那根」的标注，另画一条日均虚线当参照。
// 日均标注里的数字：单位跟着量级走。
// 写死「亿」的话，只选一天时 12.7 万会变成 0.00亿 —— 这是实际踩到的。
function avgTxt(v){
  if(v>=1e8)return (v/1e8).toFixed(2)+'亿';
  if(v>=1e4)return (v/1e4).toFixed(1)+'万';
  return Math.round(v)+'';
}

// 柱子铺满整卡当背景，数字浮在上层（见 .hero-l::before 那块羽化遮罩）。
// 所以这里不给图单独留一条边、也不标峰值——峰值那行字已经删了，
// 量级靠左侧那个 40px 的大数字和日均标注说话。
// 便当格 hero（墨蓝）：总量 + 峰值胶囊 + 一行注脚 + 迷你柱。
function isEmptyTot(A){ return !A || !A.tot; }
function renderHero(A){
  var hn=document.querySelector('#heroCard .bt-hnote');
  if(isEmptyTot(A)){
    document.getElementById('heroVal').innerHTML='还没有数据';
    if(hn)hn.style.display='flex';
    var sub0=document.getElementById('heroSub');
    if(sub0)sub0.innerHTML='去「设置」探测本机 agent 或填扫描路径，再点「同步」 <a href="#" id="heroSetLink" style="color:#a9c6e4;text-decoration:underline;cursor:pointer">打开设置</a>';
    var sp0=document.getElementById('heroSpark'); if(sp0)sp0.innerHTML='';
    var hl=document.getElementById('heroSetLink');
    if(hl)hl.addEventListener('click',function(ev){ev.preventDefault();ev.stopPropagation();openSet();});
    return;
  }
  // 第八版：有数据时不再显示「最新 12/22 · 6.76 亿」这行小字（空态提示才用 .bt-hnote）
  if(hn)hn.style.display='none';
  document.getElementById('heroVal').innerHTML=fmtU(A.tot);

  var max=0, maxKey=null;
  A.keys.forEach(function(k){var v=A.byDay[k].tot;if(v>max){max=v;maxKey=k}});
  max=max||1;
  var days=A.days||A.keys.length||1;
  var avg=days?A.tot/days:0;

  // 第十四版：右上角「日均 / 峰值」两组统计已删除（区间主卡只留日期行 + 总量 + 迷你柱）

  // 迷你柱：每天一根，峰值那根提亮；第十四版「日均」标注挪到左侧槽位，柱子整体靠右贴齐右沿
  var el=document.getElementById('heroSpark');
  var W=el.clientWidth||480, H=el.clientHeight||48;
  // 第十一版：柱图上沿留一条呼吸带（PADT），最长那根柱不再顶到上方的大数字行；
  // 注意 viewBox 高度仍是 H（保持与 svg 实际像素 1:1，悬浮热区不用换算）
  var PADT=Math.max(16, Math.min(34, H*0.24));
  var PH=Math.max(8, H-PADT);                  // 柱子的可用高度（基线与原 viewBox 底边重合）
  var GUT=76;                                  // 左侧标注槽（够放「日均 1234.5万」）
  var PW=Math.max(40, W-GUT);
  var X0=W-PW;                                 // 柱子区的左沿（右侧对齐到 W）
  var n=A.keys.length||1;
  var step=PW/n, bw=Math.max(2,Math.min(18,step*0.62));
  var s='';
  A.keys.forEach(function(k,i){
    var v=A.byDay[k].tot, h=v?Math.max(1.5,v/max*PH):0;
    if(!h)return;
    s+='<rect data-k="'+k+'" x="'+(X0+i*step+(step-bw)/2).toFixed(1)+'" y="'+(H-h).toFixed(1)+
      '" width="'+bw.toFixed(1)+'" height="'+h.toFixed(1)+'" rx="2" '+
      'class="hvbar" opacity="'+(k===maxKey?'0.96':'0.4')+'"/>';
  });
  // 第八版：每根柱一个全高热区，悬浮显示当天日期 / 总量 / 分模型组成
  var hw=Math.max(step,6);
  A.keys.forEach(function(k,i){
    if(!A.byDay[k]||!A.byDay[k].tot)return;
    s+='<rect class="hvhit" data-k="'+k+'" x="'+(X0+i*step+(step-hw)/2).toFixed(1)+'" y="0" width="'+hw.toFixed(1)+'" height="'+H.toFixed(1)+'" fill="transparent"/>';
  });
  if(avg>0){
    var yA=H-(avg/max)*PH;
    yA=Math.max(Math.min(11,PADT+1),Math.min(H-3,yA));
    s+='<line x1="'+X0.toFixed(1)+'" y1="'+yA.toFixed(1)+'" x2="'+W.toFixed(1)+'" y2="'+yA.toFixed(1)+
      '" class="hvavg"/>';
    var ly=yA<14?yA+13:yA-5;
    s+='<text x="0" y="'+ly.toFixed(1)+'" text-anchor="start" class="hvavgtx">日均 '+esc(avgTxt(avg))+'</text>';
  }
  el.setAttribute('viewBox','0 0 '+W+' '+H);
  el.innerHTML=s;
  Array.prototype.forEach.call(el.querySelectorAll('.hvhit'),function(h){
    var k=h.getAttribute('data-k');
    var bar=el.querySelector('.hvbar[data-k="'+k+'"]');
    h.addEventListener('mouseenter',function(ev){
      if(bar)bar.classList.add('hot');   // 悬浮那根提亮成峰值同款亮度
      showTip(ev,heroTipHtml(k),h);
    });
    h.addEventListener('mousemove',function(ev){moveTip(ev);});
    h.addEventListener('mouseleave',function(){ if(bar)bar.classList.remove('hot'); hideTip(); });
  });
}

// 每日页 24 小时柱悬浮内容（第二十二版）：这一小时的总量 + 分模型构成（前 6 名 + 其余合计）。
// 数据来自 /api/day 的 hourModels[HH]（server.mjs buildDay 按小时 × 别名模型累加）；旧缓存没有该字段时只出头不报错。
function hourTipHtml(h){
  var D=DAYSTATE.data||{}, hv=((D.hours||[])[h])||0;
  var hm=(D.hourModels||[])[h]||{}, arr=[];
  Object.keys(hm).forEach(function(id){ if(hm[id]>0) arr.push({id:id,v:hm[id]}); });
  arr.sort(function(a,b){return b.v-a.v});
  var html='<div class="tt-h tt-bar">'+String(h).padStart(2,'0')+':00<span class="tt-d">'+fmtS(hv)+' tokens</span></div>';
  var showN=Math.min(arr.length,6), rest=0, restN=0;
  for(var i=0;i<arr.length;i++){ if(i>=showN){ rest+=arr[i].v; restN++; } }
  arr.slice(0,showN).forEach(function(x){
    html+='<div class="tt-r"><i class="tt-dot" style="background:var(--'+colorOf(x.id)+')"></i>'+
      '<span class="tt-n">'+esc(x.id)+'</span>'+
      '<span class="tt-v">'+fmtS(x.v)+'<small>'+((hv?x.v/hv*100:0).toFixed(1))+'%</small></span></div>';
  });
  if(restN) html+='<div class="tt-r"><i class="tt-dot" style="background:var(--sr)"></i><span class="tt-n">其余 '+restN+' 个</span><span class="tt-v">'+fmtS(rest)+'<small>'+((hv?rest/hv*100:0).toFixed(1))+'%</small></span></div>';
  return html;
}

// 主卡迷你柱悬浮内容：日期 + 当天总量 + 分模型组成（前 6 名 + 其余合计）
function heroTipHtml(k){
  var d=A.byDay[k]||{}, tot=d.tot||0;
  var mm=d.m||{}, arr=[];
  Object.keys(mm).forEach(function(id){ if(mm[id]>0) arr.push({id:id,v:mm[id]}); });
  arr.sort(function(a,b){return b.v-a.v});
  var h='<div class="tt-h tt-bar">'+k.slice(5).replace('-','/')+'<span class="tt-d">'+fmtS(tot)+' tokens</span></div>';
  var showN=Math.min(arr.length,6), rest=0, restN=0;
  for(var i=0;i<arr.length;i++){ if(i>=showN){ rest+=arr[i].v; restN++; } }
  arr.slice(0,showN).forEach(function(x){
    h+='<div class="tt-r"><i class="tt-dot" style="background:var(--'+colorOf(x.id)+')"></i>'+
      '<span class="tt-n">'+esc(x.id)+'</span>'+
      '<span class="tt-v">'+fmtS(x.v)+'<small>'+((tot?x.v/tot*100:0).toFixed(1))+'%</small></span></div>';
  });
  if(restN) h+='<div class="tt-r"><i class="tt-dot" style="background:var(--sr)"></i><span class="tt-n">其余 '+restN+' 个</span><span class="tt-v">'+fmtS(rest)+'<small>'+((tot?rest/tot*100:0).toFixed(1))+'%</small></span></div>';
  return h;
}

// ---- 全局悬浮提示（第八版）：挂在 body 下 fixed；html.fit 的 zoom 下 fixed 坐标会被一起缩放，
// 所以按 k 换算回去。提示框默认贴在指针右下方，撞到视口边缘就翻到另一侧。
function _tipK(){
  var r=document.documentElement;
  return r.classList.contains('fit')?(parseFloat(getComputedStyle(r).zoom)||1):1;
}
function _tipEl(){ return document.getElementById('tbTip'); }
function moveTip(ev){
  var t=_tipEl(); if(!t||!t.classList.contains('on'))return;
  var k=_tipK(), x=ev.clientX/k, y=ev.clientY/k;
  var vw=window.innerWidth/k, vh=window.innerHeight/k;
  var tw=t.offsetWidth, th=t.offsetHeight;
  var tx=x+14, ty=y+16;
  if(tx+tw>vw-8) tx=x-tw-14;
  if(ty+th>vh-8) ty=y-th-12;
  if(tx<6) tx=6; if(ty<6) ty=6;
  t.style.left=tx+'px'; t.style.top=ty+'px';
}
function showTip(ev,html,anchor){
  var t=_tipEl(); if(!t)return;
  t.innerHTML=html;
  t.classList.add('on');
  moveTip(ev);
}
function hideTip(){
  var t=_tipEl(); if(t)t.classList.remove('on');
}

// 日活矩阵。两种维度按区间长度自动选：
//   区间 ≥ 7 天 → 星期 × 小时（7 行）。只到「星期几」这一层，不带具体日期 ——
//     这是这套图能放上来的前提：原来那种「每天一行 × 20 分钟一格」等于把作息
//     时间表摊开，几点起、几点睡、中午几点离席、哪晚熬到几点，全都还原得出来。
//   区间 < 7 天 → 日期 × 小时（n 行）。窄区间本来就没几天，按星期摊必然五六行全空，
//     读起来像坏了；而这种窗口是使用者自己选的，按日期摊开不额外泄露什么。
function renderWdh(A){
  var el=document.getElementById('wdhSvg');
  if(!el)return;

  var wdn=['一','二','三','四','五','六','日'];
  var keys=A.keys||[];
  var M=A.wdh;
  // 窄区间走日期维度。后端只在 ≤10 天时给 hd；万一拿不到就退回星期维度，
  // 宁可有大片空行也不能白屏。
  var byDate = keys.length<7 && !!A.hd;
  var rows, labs;
  if(byDate){
    rows = keys.map(function(k){ return A.hd[k]||new Array(24).fill(0); });
    labs = keys.map(function(k){ return k.slice(5).replace('-','/'); });
  }else{
    if(!M||M.length<7){
      el.innerHTML='';el.style.display='none';
      var box=document.getElementById('liveEmpty');
      if(box)box.innerHTML='日活数据没拿到：接口返回里没有 <b>wdh</b> 字段。<br>' +
        '按 Ctrl+Shift+R 强制刷新；还是这样，说明请求打到了旧接口（页脚那个端口号可以核对）。';
      if(el.parentNode&&el.parentNode.classList)el.parentNode.classList.add('empty');
      fillLive(A);
      return;
    }
    rows = M; labs = wdn;
  }
  var n=rows.length;
  el.style.display='';
  if(el.parentNode&&el.parentNode.classList)el.parentNode.classList.remove('empty');

  var i,j;
  // 色阶（第十一版）：以「每格均值」为下界基准（0.072×），上界改为「本区间内单格最大值」——
  // 原来上界写死 25.2× 均值，而真实数据最高只到均值 7 倍左右，最高两档（lv6/lv7）常年 0 格，
  // 图例里的蓝/青就永远落不到卡片上。上界跟着区间最大值走，七档才会全部用到。
  var sum=0, cells=n*24, vmax=0;
  for(i=0;i<n;i++)for(j=0;j<24;j++){sum+=rows[i][j]; if(rows[i][j]>vmax)vmax=rows[i][j];}
  var base=sum/(cells||1);
  // 下界 = 均值 0.072×（比最低活跃格还低一点，最淡档自然落在「刚开张」的格子上）；
  // 上界 = 本区间最高格。原来上界写死 25.2× 均值 → 真实数据最高只到 7× 左右，lv6/lv7 永远是空档。
  // 档位切分：上界 = 本区间最高格，下界 = 0.072×均值，但在「对数刻度」上用分数次方
  // (v/lo)^0.55 把最亮三档拉开一些 —— 原先数值按 log 均分，实际 62% 的格子挤在 lv6/lv7 附近，深浅看不出层次。
  var LO=0.072, MINV=base*LO, HiV=Math.max(vmax, base*1.5);
  var SPAN=Math.max(1e-6, (HiV/MINV));

  // 尺寸按 SVG 实际可用宽高实时算（第六版）：格子铺满整卡宽度，不再用固定的 565 宽 viewBox
  // 被等比居中后左右各留一大片空白；格子高度上限为宽度的 1.15 倍，多出来的高度上下居中。
  var W=el.clientWidth||0, H=el.clientHeight||0;
  if(!(W>=120&&H>=40)){ fillLive(A); return; }   // 今日视图里首页藏起来了量不到尺寸；切回总览时会重画
  // 第十一版：小时刻度从顶部挪到底部（顶部留给网格，不再空一条）
  var gap=3, lw=byDate?40:28, top=1, tickH=13;
  var cw=(W-lw-23*gap)/24; if(cw<4) cw=4;
  var availH=Math.max(8,H-top-tickH);
  var chg=(availH-(n-1)*gap)/n;
  if(chg>cw*1.15) chg=cw*1.15;
  if(chg<3) chg=3;
  var gridH=n*chg+(n-1)*gap;
  var y0=top+Math.max(0,(availH-gridH)/2);
  var s='';
  // 小时刻度 0/6/12/18/24 在底部；24 落在右边界上并右对齐
  [0,6,12,18,24].forEach(function(h){
    var x=h===24?W:lw+h*(cw+gap);
    s+='<text x="'+x.toFixed(1)+'" y="'+(H-1.5).toFixed(1)+'" font-size="8.5" fill="var(--faint)"'+
      (h===24?' text-anchor="end"':'')+'>'+(h<10?'0':'')+h+'</text>';
  });
  var rx=Math.min(4,Math.max(2,cw*0.16));
  for(i=0;i<n;i++){
    s+='<text x="'+(lw-7).toFixed(1)+'" y="'+(y0+i*(chg+gap)+chg/2+3.2).toFixed(1)+
      '" font-size="'+(byDate?8.5:9)+'" fill="var(--faint)" text-anchor="end">'+labs[i]+'</text>';
    for(j=0;j<24;j++){
      var v=rows[i][j];
      var tt=v>0?(v/MINV):0;
      var t=(tt>0)?(Math.log(tt)/Math.log(SPAN)):0;
      if(!(t>0))t=0; if(t>1)t=1;
      var lv=(!v||v<MINV)?0:Math.min(7,Math.max(1,1+Math.floor(t*7)));
      s+='<rect class="wc lv'+lv+'" data-i="'+i+'" data-j="'+j+'" x="'+(lw+j*(cw+gap)).toFixed(2)+'" y="'+(y0+i*(chg+gap)).toFixed(2)+
        '" width="'+cw.toFixed(2)+'" height="'+chg.toFixed(2)+'" rx="'+rx.toFixed(1)+'"/>';
    }
  }
  el.setAttribute('viewBox','0 0 '+W.toFixed(1)+' '+H.toFixed(1));
  el.innerHTML=s;

  // 第九版：悬浮任一格 → 带底色提示卡显示「这一格」自己的值（不是区间均值）
  Array.prototype.forEach.call(el.querySelectorAll('rect.wc'),function(r){
    var ci=+r.getAttribute('data-i'), cj=+r.getAttribute('data-j');
    var v=(rows[ci]&&rows[ci][cj])||0;
    r.addEventListener('mouseenter',function(ev){
      var h0=(cj<10?'0':'')+cj, h1=((cj+1)<10?'0':'')+(cj+1);
      var lb=byDate?labs[ci]:('周'+labs[ci]);
      showTip(ev,'<div class="tt-h">'+esc(lb)+' '+h0+':00–'+h1+':00<span class="tt-d">日活</span></div>'+
        '<div class="tt-big">'+(v>0?fmtS(v)+'<small>tokens</small>':'—')+'</div>',el);
    });
    r.addEventListener('mousemove',moveTip);
    r.addEventListener('mouseleave',hideTip);
  });

  // 右侧六个数字全部由后端算好再下发，这里只负责填。
  fillLive(A);
}

// 六个数字的填法单独拎出来：热力图拿不到数据时这两处照样要填，
// 不然一张图坏了把旁边六个正常数字也带成「—」。
function fillLive(A){
  // fmtU 返回的是带 <span class="un"> 的 HTML，必须 innerHTML，
  // 用 textContent 会把标签原样当文字印出来（第一版就是这个 bug）。
  var L=A.live||{};
  function put(id,html){var e=document.getElementById(id);if(e)e.innerHTML=html}
  function hrs(x){return x>0?(x.toFixed(1)+'<span class="un">小时</span>'):'—'}
  // 第十版：主数字 = 活跃小时数；下方不再放 token 小字，改成进度条（占 24 小时的百分比）
  put('lvAvgH', L.avgH ? hrs(L.avgH) : '—');
  put('lvWdH',  L.wdN ? hrs(L.wdH)  : '—');
  put('lvWeH',  L.weN ? hrs(L.weH)  : '—');
  function bar(id,x,on){var e=document.getElementById(id); if(e)e.style.width=(on&&x>0?Math.max(2,Math.min(100,x/24*100)):0).toFixed(1)+'%';}
  bar('lvAvgF', L.avgH, L.avgH>0);
  bar('lvWdF',  L.wdH,  L.wdN>0);
  bar('lvWeF',  L.weH,  L.weN>0);
}

// 便当格里的四个小格：缓存命中率（浅蓝）、会话、轮次、输入 / 输出比。
function miniBars(A,field){
  var vals=A.keys.map(function(k){return A.byDay[k]?A.byDay[k][field]:0});
  var mx=1; vals.forEach(function(v){if(v>mx)mx=v});
  return '<div class="bt-sbars">'+vals.map(function(v,i){
    var h=Math.max(4,Math.round(v/mx*100));
    return '<i class="'+(i===vals.length-1?'on':'')+'" style="height:'+h+'%"></i>';
  }).join('')+'</div>';
}

function renderKpis(A){
  var days=A.days||A.keys.length||1;
  var inp=A.inp||0, out=A.out||0, ch=A.ch||0;
  var ce=inp?ch/inp*100:0;

  // 缓存命中率（G5 / H5，第八版）：只留图形 —— 副标题/图例/脚注/整体虚线全删，数字靠悬浮
  document.getElementById('hitTile').innerHTML=
    '<div class="bt-ptop"><i></i>缓存命中率</div>'+
    '<div class="bt-h5big">'+(inp?ce.toFixed(1)+'<small>%</small>':'—')+'</div>'+
    '<svg class="bt-h5svg" id="hitSvg" aria-hidden="true"></svg>';
  drawHit5(A);

  document.getElementById('sessTile').innerHTML=
    '<div class="bt-lab">会话</div>'+
    '<div class="bt-sval">'+nf(A.sess)+'</div>'+
    '<div class="bt-ssub">日均 '+((A.sess/days)||0).toFixed(1)+' 次</div>'+
    miniBars(A,'sess');

  document.getElementById('turnTile').innerHTML=
    '<div class="bt-lab">轮次</div>'+
    '<div class="bt-sval">'+nf(A.turns)+'</div>'+
    '<div class="bt-ssub">日均 '+nf((A.turns/days)||0)+' 轮</div>'+
    miniBars(A,'turn');

  // 输入/输出比（第八版）：逐日柱状图 —— 图上小字/均值/极值/轴刻度全删，hover 看当天比值
  document.getElementById('ioTile').innerHTML=
    '<div class="bt-io-l"><div class="bt-lab">输入 / 输出比</div>'+
      '<div class="bt-sval">'+(out?(Math.round(inp/out)+':1'):'—')+'</div></div>'+
    '<svg class="bt-i1svg" id="ioSvg" aria-hidden="true"></svg>';
  drawIo1(A);
}

// ---- G5 / H5 绘图：分模型命中率排序条 ----
// 尺寸全按 SVG 实际可用宽高实时算（跟日活图一个路子）；窄/矮时自动少画几行，最差/最好两端都保留。
var _mc5=null;
function _txtW(s,fs,wt){
  try{
    if(!_mc5)_mc5=document.createElement('canvas').getContext('2d');
    var fam=(window.getComputedStyle&&getComputedStyle(document.body).fontFamily)||'sans-serif';
    _mc5.font=(wt||400)+' '+fs+'px '+fam;
    return _mc5.measureText(String(s)).width;
  }catch(e){ return String(s).length*fs*0.58; }
}
function _fitTxt(s,fs,maxW,wt){
  s=String(s==null?'':s);
  if(_txtW(s,fs,wt)<=maxW)return s;
  var t=s;
  while(t.length>1&&_txtW(t+'…',fs,wt)>maxW)t=t.slice(0,-1);
  return t+'…';
}
function drawHit5(A){
  var el=document.getElementById('hitSvg'); if(!el)return;
  var W=el.clientWidth||0, H=el.clientHeight||0;
  if(!(W>=90&&H>=36))return;                       // 隐藏（今日视图里首页藏起来）时量不到尺寸，切回来会重画
  var all=GW.buildModelList(A,CONF).filter(function(m){return m.hasUse&&m.inp>0});
  if(!all.length){el.innerHTML='';return;}
  var ms=all.map(function(m){return {id:m.id,hit:Math.max(0,Math.min(100,m.ch/m.inp*100))}}).sort(function(a,b){return a.hit-b.hit});
  var L=2, R=2, T=1, B=1;
  var availH=H-T-B, n=ms.length;
  // 最差 3 + 最好 3（第八版）：固定取两端各 3 条，中间不取；行数太多按高度裁，始终两端对称
  var wN=Math.min(3,Math.floor(n/2)), bN=Math.min(3,n-wN);
  var pickN=Math.min(n,Math.max(1,Math.floor(availH/15)));
  if(pickN<n&&pickN>=2){ wN=Math.min(wN,Math.max(1,Math.floor(pickN/2))); bN=Math.min(bN,pickN-wN); }
  var sel=[], seen={}, i, j;
  for(i=0;i<wN;i++){sel.push(ms[i]);seen[i]=1;}
  for(j=Math.max(0,n-bN);j<n;j++)if(!seen[j]){sel.push(ms[j]);seen[j]=1;}
  if(!sel.length)sel=[ms[0]];
  sel.sort(function(a,b){return a.hit-b.hit});
  // 行距：整组 6 条最多占卡片高度的 60%（第十版，用户要求「下面占整体卡片的 60% 为上限」），
  // 底部对齐；行距封顶 30px，别再被卡片高度拉成一排稀疏的条
  var tile=el.closest?el.closest('.tile'):null;
  var tileH=tile?tile.clientHeight:H;
  var rowH=Math.max(12,Math.min(availH/sel.length, tileH*0.6/sel.length, 30)), bh=Math.max(3.5,Math.min(11,rowH*0.42));
  var T2=T+Math.max(0,availH-rowH*sel.length);

  // 左右分组（第八版）：左组 = bar（悬浮数字叠在 bar 区里），向左对齐；右组 = 模型名，向右对齐
  // 名字区宽度按最长名字量出来（封顶卡片宽度的一半），字号随之缩到整名能放下，实在放不下才省略号
  var wMax=0; sel.forEach(function(m){var w=_txtW(m.id,9.4); if(w>wMax)wMax=w;});
  var nameW=Math.max(46,Math.min(104,W*0.50));
  var fsN=Math.max(7.0,Math.min(9.4,9.4*(nameW-4)/Math.max(1,wMax)));
  var x0=L, xEnd=Math.max(24,W-R-nameW), x1End=xEnd;
  var nameX=W-R;                                    // 模型名右对齐的锚点

  // 第十一版：命中率极低的模型（0%~1%）不再画成一根看不见的细线 —— 柱长 = 最小可视占比 MINP
  // + 余量按真实命中率线性映射（仍保持单调：命中率更高的柱永远更长）；真实数值只在悬浮里忠实显示。
  var MINP=28;
  function X(v){return x0+((MINP+(100-MINP)*(Math.max(0,Math.min(100,v))/100))/100)*(x1End-x0);}
  var s='';
  sel.forEach(function(m,r){
    var cy=T2+r*rowH+rowH/2, x1=X(m.hit);
    // 最差 3 条红、最好 3 条蓝（中间不取，不再有琥珀色）
    var isW=r<wN, col=isW?'var(--hot)':'var(--accent)';
    s+='<g class="h5-row" data-hit="'+m.hit.toFixed(1)+'" data-id="'+esc(m.id)+'" data-col="'+col+'">';
    s+='<rect class="h5-bar" x="'+x0.toFixed(1)+'" y="'+(cy-bh/2).toFixed(1)+'" width="'+Math.max(3,x1-x0).toFixed(1)+'" height="'+bh.toFixed(1)+'" rx="'+(bh/2).toFixed(1)+'" fill="'+col+'" opacity="'+(isW?0.92:0.84)+'"/>';
    s+='<text class="h5-name" x="'+nameX.toFixed(1)+'" y="'+(cy+fsN*0.36).toFixed(1)+'" text-anchor="end" font-size="'+fsN.toFixed(1)+'">'+esc(_fitTxt(m.id,fsN,nameW-1))+'</text>';
    s+='</g>';
  });
  el.innerHTML=s;
  // 悬浮整行（条或名字）→ 带底色的提示卡（第九版）：模型名 + 命中率
  Array.prototype.forEach.call(el.querySelectorAll('.h5-row'),function(g){
    g.addEventListener('mouseenter',function(ev){
      var id=g.getAttribute('data-id'), val=g.getAttribute('data-hit');
      showTip(ev,'<div class="tt-h">'+esc(id)+'<span class="tt-d">缓存命中</span></div><div class="tt-big">'+val+'%</div>',g);
    });
    g.addEventListener('mousemove',function(ev){moveTip(ev);});
    g.addEventListener('mouseleave',hideTip);
  });
}

// ---- G1 / I1 绘图：逐日输入/输出比（对数轴折线） ----
function ratioTxt(v){
  if(!(v>0))return '—';
  if(v>=100)return String(Math.round(v));
  if(v>=10)return (Math.round(v*10)/10).toFixed(1);
  return (Math.round(v*100)/100).toFixed(2);
}
function drawIo1(A){
  var el=document.getElementById('ioSvg'); if(!el)return;
  var W=el.clientWidth||0, H=el.clientHeight||0;
  if(!(W>=120&&H>=40))return;
  var keys=A.keys||[], bd=A.byDay||{}, days=[], i;
  for(i=0;i<keys.length;i++){
    var d=bd[keys[i]]; if(!d)continue;
    var di=+d.inp||0, do_=+d.out||0;
    if(di>0&&do_>0)days.push({k:keys[i],ratio:di/do_,inp:di,out:do_});
  }
  if(!days.length){
    // 旧服务端（或旧快照）的 byDay 没有逐日 inp/out：老实留空，不画假图
    el.innerHTML='';
    return;
  }
  var n=days.length;
  var mx=0; days.forEach(function(x){if(x.ratio>mx)mx=x.ratio});
  mx=mx||1;
  mx*=2;   // 第九版：坐标参考系最大值取实际最大值的 2 倍 → 最高柱只占图高约一半，不再顶天
  // 第十四版：柱图压扁铺满卡片底部，柱顶上下留白收紧，高度利用到极限
  var T=3, B=1, iw=W, ih=Math.max(10,H-T-B);
  var gap=n>1?Math.max(1.5,Math.min(4,iw/n*0.28)):0;
  var bw=n>1?(iw-(n-1)*gap)/n:Math.min(22,iw);
  function X(q){ return q*(bw+gap); }
  function Y(v){ var t=Math.max(0,Math.min(1,v/mx)); return T+ih-t*ih; }
  var s='<line class="i1-base" x1="0" y1="'+(T+ih).toFixed(1)+'" x2="'+W.toFixed(1)+'" y2="'+(T+ih).toFixed(1)+'"/>';
  days.forEach(function(x,q){
    var xpos=X(q), y=Y(x.ratio), hgt=Math.max(1.5,(T+ih)-y);
    s+='<rect class="i1-bar" data-q="'+q+'" x="'+xpos.toFixed(1)+'" y="'+y.toFixed(1)+'" width="'+bw.toFixed(1)+'" height="'+hgt.toFixed(1)+'" rx="'+Math.min(3,bw*0.32).toFixed(1)+'"/>';
  });
  // 每根柱一个透明热区（全高）：hover 时高亮该柱并在 tooltip 里报当天比值
  var hw=bw+gap;
  days.forEach(function(x,q){
    s+='<rect class="i1-hit" data-q="'+q+'" x="'+(X(q)-gap/2).toFixed(1)+'" y="0" width="'+hw.toFixed(1)+'" height="'+H.toFixed(1)+'" fill="transparent"/>';
  });
  el.innerHTML=s;
  var bars=el.querySelectorAll('.i1-bar'), hits=el.querySelectorAll('.i1-hit');
  Array.prototype.forEach.call(hits,function(h){
    var q=+h.getAttribute('data-q'), day=days[q], bar=bars[q];
    h.addEventListener('mouseenter',function(ev){
      if(bars)Array.prototype.forEach.call(bars,function(b){b.classList.remove('hi')});
      if(bar)bar.classList.add('hi');
      showTip(ev,'<div class="tt-h">'+day.k.slice(5).replace('-','/')+'<span class="tt-d">输入 / 输出比</span></div>'+
        '<div class="tt-big">'+ratioTxt(day.ratio)+':1</div>'+
        '<div class="tt-sub">输入 '+fmtS(day.inp)+' · 输出 '+fmtS(day.out)+'</div>',h);
    });
    h.addEventListener('mousemove',function(ev){moveTip(ev);});
    h.addEventListener('mouseleave',function(){ if(bar)bar.classList.remove('hi'); hideTip(); });
  });
}

// 一个模型一个色，卡片、图例、堆叠图三处都查这张表，所以「同一个模型永远是同一个颜色」。
// 表按用途量降序取前 SER.length 个，第 11 名往后统一灰。
var ci={}, ciTop=[], usedCount=0;
// 后端给的模型 id 有大小写两种写法（glm-5.3 / GLM-5.3）。颜色表里它们已经是同一个色，
// 提示框那边也得按同一个名字合并，否则同一天会列出两条一模一样的模型。
var cname={};
// P4 A-05：查表字典一律用 Object.create(null) —— 模型名叫 constructor / __proto__ 时，
// 普通 {} 会从 Object.prototype 拿到函数或原型（ci['constructor'] 是 Object 构造函数），
// 颜色/归并结果直接错乱。own(d,k) 只认自身属性。
function nullDict(){ return typeof Object.create==='function' ? Object.create(null) : {}; }
function own(d,k){ return d && Object.prototype.hasOwnProperty.call(d,k); }
function syncColors(){
  ci=nullDict(); ciTop=[]; cname=nullDict();
  var used=GW.buildModelList(A,CONF).filter(function(m){return m.hasUse});
  usedCount=used.length;
  used.forEach(function(m,i){
    var c=i<SER.length?SER[i]:REST;
    ci[m.id]=c;
    (m.names||[]).forEach(function(n){ci[n]=c;cname[n]=m.id});
    if(i<SER.length)ciTop.push({id:m.id,color:c});
  });
}
function colorOf(id){return own(ci,id)?ci[id]:REST}

// 便当格模型格：一行一个模型（名次 / 色点+名 / 用量 / 占比 / 条）。
// 前 N 名横条一个色（主题蓝阶梯），其余灰；展开了就整张单子滚。
function mrowHtml(m,rank,color){
  var pct=A.tot?m.tok/A.tot*100:0;
  var barW=Math.max(pct>0?2:0,Math.min(100,pct));
  return '<div class="bt-mrow" data-m="'+esc(m.id)+'">'+
    '<span class="bt-mrank">'+(rank<10?'0':'')+rank+'</span>'+
    '<span class="bt-mname"><i style="background:var(--'+color+')"></i>'+esc(m.id)+'</span>'+
    '<span class="bt-mtok">'+(m.hasUse?fmtU(m.tok):(m.reqs>0?'0':'—'))+'</span>'+
    '<span class="bt-mpct">'+(m.hasUse?pct.toFixed(1)+'%':'—')+'</span>'+
    '<span class="bt-mbar"><i style="width:'+barW.toFixed(1)+'%;background:var(--'+color+')"></i></span>'+
  '</div>';
}

function renderModels(){
  var all=GW.buildModelList(A,CONF);
  var used=all.filter(function(m){return m.hasUse});
  var zero=all.filter(function(m){return !m.hasUse});
  // 第十四版：不再按容器高度做预算（1920 下算出来只够 7 行，第 8 行被裁 1px）。
  // 默认固定展示前 8 个（有 8 个就完整看到第 8 行），完整可见由 CSS 行高保证。
  var list=document.getElementById('mgrid');
  var show, rest;
  if(state.expand){
    show=used.concat(zero); rest=0;
  }else{
    // 第十一版：删掉「其余 N 个」汇总行（有「展开全部」按钮就够了）
    var showN=Math.max(1,Math.min(used.length,MODEL_SHOW_N));
    show=used.slice(0,showN);
    rest=(used.length-showN)+zero.length;
  }
  var html=show.map(function(m,i){
    return mrowHtml(m,i+1,i<SER.length?SER[i]:REST);
  }).join('');
  list.innerHTML=html;

  var btn=document.getElementById('mExpand'), txt=document.getElementById('mExpandTxt');
  if(rest>0||state.expand){
    btn.style.display='inline-flex';
    btn.classList.toggle('open',state.expand);
    txt.textContent=state.expand?'收起':'展开全部（还有 '+rest+' 个）';
  }else{
    btn.style.display='none';
  }
  list.classList.toggle('expanded',!!state.expand);
  Array.prototype.forEach.call(list.querySelectorAll('.bt-mrow[data-m]'),function(el){
    var id=el.getAttribute('data-m');
    el.classList.toggle('on',state.hi===id);
    el.classList.toggle('dim',!!state.hi&&state.hi!==id);
  });
}

// ── 每日详情（方案 5 · 便当格九格）渲染 ──────────────────────
var MODEL_SHOW_N=8;   // 首页模型卡默认展示前 8 个（B3）
var B5C=['var(--p1)','var(--p2)','var(--p3)','var(--p4)','var(--p5)','var(--pr)'];
function b5Top(A){
  var list=GW.buildModelList(A,CONF)||[];
  var used=list.filter(function(m){return m.hasUse});
  var top=used.slice(0,5);
  var canon=nullDict(), col=nullDict();   // P4 A-05：字典用无原型对象，避免模型名撞原型键
  list.forEach(function(m){(m.names&&m.names.length?m.names:[m.id]).forEach(function(n){canon[n]=m.id})});
  top.forEach(function(m,i){col[m.id]=B5C[i]});
  return {list:list,used:used,top:top,canon:canon,col:col,restCol:B5C[5]};
}

// 第十三版：每日详情（modalOpen）里模型格一律按「这一天的模型清单」画（DAYSTATE.data），
// 不再拿 30 天堆叠的切片；总览时只有区间恰好 1 天才走单天。
function b5IsSingle(){
  if(modalOpen) return true;
  return !!(A&&A.keys&&A.keys.length===1);
}

// 格子 8：模型构成 · 近 30 天（堆叠柱 + 图例 + meta；不在范围内时按其他灰）
function renderB5Stack(A){
  var leg=document.getElementById('b5Leg'); if(!leg||!A) return;
  var ctx=b5Top(A), keys=A.keys, n=keys.length;
  var dayMap=keys.map(function(k){
    var r=nullDict(), dm=(A.byDay[k]&&A.byDay[k].m)||{};
    Object.keys(dm).forEach(function(id){var c=(own(ctx.canon,id)?ctx.canon[id]:id); r[c]=(own(r,c)?r[c]:0)+dm[id]});
    return r;
  });
  var max=0; keys.forEach(function(k){max=Math.max(max,A.byDay[k].tot)}); max=max||1;
  var tot=A.tot||0;
  var legHtml=ctx.top.map(function(m){
    var p=tot?m.tok/tot*100:0;
    return '<span><i style="background:'+(ctx.col[m.id]||'var(--pr)')+'"></i>'+esc(m.id)+'<em>'+(p?p.toFixed(1)+'%':'')+'</em></span>';
  }).join('');
  var restTok=0; ctx.used.slice(5).forEach(function(m){restTok+=m.tok});
  if(restTok>0||ctx.used.length>5){
    legHtml+='<span><i style="background:var(--pr)"></i>其他<em>'+(tot?restTok/tot*100:0).toFixed(1)+'%</em></span>';
  }
  leg.innerHTML=legHtml;

  // 「全部」时会有 100+ 天：固定 gap 会把柱子挤成 0 宽（整块图空白），按天数自适应间距
  var pl=document.getElementById('b5Plot');
  if(pl) pl.style.gap = n > 90 ? '0.5px' : n > 55 ? '1px' : n > 35 ? '2px' : '3.5px';
  var selIx=keys.indexOf(DAYSTATE.day);
  var plot='';
  keys.forEach(function(k,ix){
    var d=A.byDay[k], t=d.tot||0;
    if(!t){plot+='<div class="b5-mslot'+(ix===selIx?' sel':'')+'" title="'+k+' · 0"></div>';return}
    var m=dayMap[ix], segs='';
    var used=0;
    ctx.top.forEach(function(tm){
      var v=m[tm.id]||0; if(!v) return; used+=v;
      segs+='<i style="height:'+(v/t*100).toFixed(2)+'%;background:'+(ctx.col[tm.id]||'var(--pr)')+'"></i>';
    });
    var rv=t-used;
    if(rv>0) segs+='<i style="height:'+(rv/t*100).toFixed(2)+'%;background:var(--pr)"></i>';
    plot+='<div class="b5-mslot'+(ix===selIx?' sel':'')+'" title="'+k+' · '+fmt(t)+'">'+
      '<div class="b5-mbar" style="height:'+(t/max*100).toFixed(2)+'%">'+segs+'</div></div>';
  });
  if(pl) pl.innerHTML=plot;
  if(pl) pl.onclick=function(e){
    var t=e.target&&e.target.closest?e.target.closest('.b5-mslot'):null;
    if(!t||!t.getAttribute('title')) return;
    var d=(t.getAttribute('title')||'').split(' · ')[0];
    if(d&&d!==DAYSTATE.day) loadDay(d);
  };

  // 轴：四个日期，选中日带「选中」
  var ax=document.getElementById('b5Maxis');
  if(ax){
    var idxs=[0,Math.round((n-1)/3),Math.round((n-1)*2/3),n-1].filter(function(v,i,a){return v>=0&&a.indexOf(v)===i});
    ax.innerHTML=idxs.map(function(ix){
      var k=keys[ix], isSel=k===DAYSTATE.day;
      return '<span'+(isSel?' class="now"':'')+'>'+k.slice(5).replace('-','/')+(isSel?' 选中':'')+'</span>';
    }).join('');
  }
  // 单天（每日详情 / 自定义单日）：堆叠一根柱子没有信息量，整格改成「当天模型构成」清单
  var single=b5IsSingle();
  var scEl=document.getElementById('b5Stack');
  if(scEl) scEl.classList.toggle('is-day',single);
  var labEl=document.getElementById('b5StackLab');
  var near=!state.range && state.days!=='all';
  if(labEl) labEl.textContent=single?((DAYSTATE.day||keys[0])===dk(new Date())?'今日模型构成':'当天模型构成'):('模型构成 · '+(near?('近 '+n+' 天'):('区间 '+n+' 天')));
  var sm=document.getElementById('b5StackMeta');
  if(sm){
    if(single){
      // 单天时头部的「合计 / 模型数」要跟正在看的那天（D）走，而不是跟区间（A）走——
      // 用 ← → 换到别的日子时区间没变，拿 A 会显示成另一天（或整个区间）的合计。
      if(!DAYSTATE.data) sm.innerHTML='<span>'+(((DAYSTATE.day||keys[0])===dk(new Date()))?'今日合计':'当天合计')+' —</span><span class="sep"></span><span>— 个模型</span>';
    }else{
      var top5=0; ctx.top.forEach(function(m){top5+=m.tok||0});
      sm.innerHTML='<span>'+(near?('近 '+n+' 天合计'):'区间合计')+' '+fmt(tot)+'</span><span class="sep"></span><span>前 5 占 '+(tot?top5/tot*100:0).toFixed(1)+'%</span>';
    }
  }
  // 底部「当天构成」在 renderDayCard 里跟 D 一起画；单天时整格由 renderB5Foot 接管
  renderB5Foot();
}

// 格子 8 的底部：多天堆叠时画「选中日的构成条」；单天时整格改成「当天模型构成」清单（见 renderB5Day）
function renderB5Foot(){
  var box=document.getElementById('b5Mfoot');
  var dy=document.getElementById('b5Mday');
  var single=b5IsSingle();
  if(box) box.style.display=single?'none':'';
  if(dy) dy.style.display=single?'flex':'none';
  var D=DAYSTATE.data;
  if(single){
    if(!dy) return;
    if(!D||!D.tok){ dy.innerHTML='<div class="b5-dm-empty">这一天没有用量记录。</div>'; return; }
    renderB5Day(dy,D);
    return;
  }
  if(!box) return;
  if(!D||!A||!D.tok){ box.innerHTML=''; return; }
  var ctx=b5Top(A), tok=D.tok;
  var ms=D.models.slice().sort(function(a,b){return b.tok-a.tok});
  var segs=[], rest=0, restN=0, restTok=0, sum=tok;
  ms.forEach(function(m){
    var c=own(ctx.canon,m.id)?ctx.canon[m.id]:m.id;
    if(own(ctx.col,c)) segs.push({id:c, tok:m.tok, col:ctx.col[c]});
    else { restN++; restTok+=m.tok; }
  });
  // 同日同模型合并（大小写别名）
  var merged=nullDict(), order=[];
  segs.forEach(function(s){ if(!own(merged,s.id)){merged[s.id]={id:s.id,tok:0,col:s.col};order.push(s.id)} merged[s.id].tok+=s.tok; });
  var bar='', lg='';
  order.forEach(function(id){
    var s=merged[id], p=s.tok/sum*100;
    bar+='<i style="width:'+p.toFixed(2)+'%;background:'+s.col+'"></i>';
    lg+='<span><i style="background:'+s.col+'"></i>'+esc(id)+' '+p.toFixed(1)+'%</span>';
  });
  if(restTok>0){
    var pr=restTok/sum*100;
    bar+='<i style="width:'+pr.toFixed(2)+'%;background:var(--pr)"></i>';
    lg+='<span><i style="background:var(--pr)"></i>其他'+(restN>1?' '+restN+' 个':'')+' '+pr.toFixed(1)+'%</span>';
  }
  box.innerHTML='<div class="b5-mfoot-h"><span>当天构成 · '+esc(dayShort(D.day))+'</span><span>'+ms.length+' 个模型</span></div>'+
    '<div class="b5-mfoot-bar">'+bar+'</div><div class="b5-mfoot-lg">'+lg+'</div>';
}

// 单天：模型构成 = 100% 构成条 + 每个模型一行（用量 / 占比 / 缓存命中率 / 调用次数）
// 单日堆叠柱只有一根、和下方构成条表达的是同一件事 —— 所以整格换成这张清单。
// 第十四版：新增「缓存命中率」列（每模型 ch/inp），卡头「今日合计 … · N 个模型」小字已删。
function renderB5Day(box,D){
  var ctx=b5Top(A);
  var ms=(D.models||[]).slice().sort(function(a,b){return b.tok-a.tok});
  var sm=document.getElementById('b5StackMeta');
  var isT=(D.day===dk(new Date()));
  if(sm) sm.innerHTML='';
  if(!ms.length){
    box.innerHTML='<div class="b5-dm-empty">这一天没有用量记录。</div>';
    return;
  }
  var merged=nullDict(), order=[];
  ms.forEach(function(m){
    var c=own(ctx.canon,m.id)?ctx.canon[m.id]:m.id;
    if(!own(merged,c)){merged[c]={id:c,tok:0,reqs:0,inp:0,ch:0,col:own(ctx.col,c)?ctx.col[c]:'var(--pr)'};order.push(c)}
    merged[c].tok+=m.tok||0; merged[c].reqs+=m.reqs||0;
    merged[c].inp+=(+m.inp||0); merged[c].ch+=(+m.ch||0);
  });
  var list=order.map(function(id){return merged[id]});
  var sum=0; list.forEach(function(m){sum+=m.tok});
  if(!sum) sum=D.tok||1;
  var top=list.slice(0,5), rest=list.slice(5);
  var restTok=0, restReq=0, restInp=0, restCh=0;
  rest.forEach(function(m){restTok+=m.tok;restReq+=m.reqs;restInp+=m.inp;restCh+=m.ch});
  var big='', rows='';
  top.forEach(function(m,i){
    var p=sum?m.tok/sum*100:0; if(p<=0) return;
    big+='<i style="width:'+p.toFixed(2)+'%;background:'+m.col+'" title="'+esc(m.id)+' '+p.toFixed(1)+'%"></i>';
    rows+=dayModelRow(m,i+1,p);
  });
  if(restTok>0||rest.length){
    var pr=sum?restTok/sum*100:0;
    big+='<i style="width:'+pr.toFixed(2)+'%;background:var(--pr)"></i>';
    rows+=dayModelRow({id:'其他'+(rest.length>1?(' '+rest.length+' 个'):''),tok:restTok,reqs:restReq,inp:restInp,ch:restCh,col:'var(--pr)',rest:true},0,pr);
  }
  box.innerHTML='<div class="b5-dm-big">'+big+'</div>'+
    '<div class="b5-dm-rows">'+rows+'</div>';
}
var HITR=8, HITC=2*Math.PI*HITR; // 缓存微圆环：r=8 → 周长 ≈ 50.27；刻度 90%（空环）→ 100%（满环）
function hitRingSvg(hitPct){
  var f=(hitPct==null)?0:Math.max(0,Math.min(1,(hitPct-90)/(100-90)));
  var off=HITC*(1-f);
  return '<svg width="20" height="20" viewBox="0 0 20 20">'+
    '<circle cx="10" cy="10" r="'+HITR+'" fill="none" stroke="var(--bar-track)" stroke-width="2.4"/>'+
    '<circle cx="10" cy="10" r="'+HITR+'" fill="none" stroke="var(--green)" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="'+HITC.toFixed(1)+'" stroke-dashoffset="'+off.toFixed(1)+'" transform="rotate(-90 10 10)" opacity="'+(f>0?'.9':'0')+'"/>'+
  '</svg>';
}
function dayModelRow(m,rank,p){
  // 命中率 = 该模型 cache_hit / 输入 token（无输入数据时显示 —）；用量占比百分比列已删（第二版方案 2）
  var hitPct=(m.inp>0)?Math.max(0,Math.min(100,m.ch/m.inp*100)):null;
  return '<div class="b5-dm-row'+(m.rest?' rest':'')+'">'+
    '<span class="b5-dm-rk">'+(rank?String(rank).padStart(2,'0'):'··')+'</span>'+
    '<span class="b5-dm-nm"><i style="background:'+m.col+'"></i>'+esc(m.id)+'</span>'+
    '<span class="b5-dm-tok">'+fmt(m.tok)+'</span>'+
    '<span class="b5-dm-req">'+(m.reqs?nf(m.reqs)+' 次':'—')+'</span>'+
    '<span class="b5-dm-hit" title="缓存命中 '+(hitPct==null?'—':hitPct.toFixed(1)+'%')+'"><span class="b5-dm-ctag">缓存</span>'+hitRingSvg(hitPct)+
      '<span class="b5-dm-cp">'+(hitPct==null?'—':hitPct.toFixed(1)+'%')+'</span></span>'+
  '</div>';
}

function b5Bars(vals,minPct){
  var mx=0; vals.forEach(function(v){if(v>mx)mx=v});
  return vals.map(function(v,i){
    var h=mx&&v?Math.max(minPct||8,Math.round(v/mx*100)):0;
    return '<i class="'+(i===vals.length-1?'on':'')+'" style="height:'+h+'%"></i>';
  }).join('');
}
function rangeOf(){
  if(state.range)return state.range;
  var t0=new Date();t0.setHours(0,0,0,0);
  // 「全部」= 库里第一条到今天，中间没干活的日子也占一格（空着），这样能看出哪天断了
  if(state.days==='all')return {from:DATA_MIN.getTime(),to:DATA_MAX.getTime()+864e5};
  return {from:t0.getTime()-(state.days-1)*864e5,to:t0.getTime()+864e5};
}

// 兜底：从烘进页面的那份数据里按天数/全部取一次。只在实时接口超时或出错时用。
function snapStats(rg){
  var S=window.__SNAP__; if(!S||!S.stats)return null;
  var days=Math.max(1,Math.round((rg.to-rg.from)/864e5));
  var box=S.stats[days];
  if(!box){
    var A0=S.stats.all;
    if(A0&&days>=A0.allDays)box=A0;
  }
  if(!box)return null;
  return box[state.src]||box.all;
}

// 顶部那条细进度条的开与关。多个请求会重叠，用计数不对——只让「最新那次」负责收尾。
var isLoading=false;
function setLoading(on){
  if(isLoading===on)return;
  isLoading=on;
  var el=document.getElementById('loadBar');
  if(el)el.classList.toggle('on',on);
}

async function draw(){
  // 连点区间按钮时，先发的慢请求可能后到，把新结果盖掉。序号只认最后一次。
  var seq=++drawSeq;
  var rg=rangeOf();
  setLoading(true);
  var rt=document.getElementById('rangeTxt');
  if(rt)rt.textContent='加载中…';
  var j=null, fb=false, why='';
  try{
    // 8 秒还没回来就别死等：全量区间冷算实测 2.6~3.0 秒（之前写 2.5 秒，点「全部」就误报超时）
    var ctl=typeof AbortController!=='undefined'?new AbortController():null;
    var tm=ctl?setTimeout(function(){ctl.abort()},8000):null;
    // 带一个时间戳参数、并显式 cache:'no-store'：服务端已经发了 no-store，但改之前
    // 落在浏览器里的旧响应还在，光靠响应头管不住它 —— 2026-12-11 中午「日活一直空着」
    // 就是页面是新的、数据是旧的缓存。URL 每次不同，缓存层根本没有命中机会。
    var r=await fetch(API+'/api/stats?from='+rg.from+'&to='+rg.to+'&src='+state.src+'&_='+Date.now(),
      ctl?{signal:ctl.signal,cache:'no-store'}:{cache:'no-store'});
    if(tm)clearTimeout(tm);
    j=await r.json();
    // 取不到区间时后端回的是 {error}。以前这玩意儿会被当成数据接着渲染，
    // 下一行 A.keys[0] 直接炸，整页白屏 —— 现在老实把原因显示出来。
    if(!j||!j.keys)throw new Error((j&&j.error)||('HTTP '+r.status));

    // 接口少了 wdh / live，就从烘进页面的那份快照里把这两块补上。
    // 什么时候会这样：面板那个 iframe 的接口是跑在 dsh 进程里的（/token-panel/api/stats
    // 转给我们这个 server.mjs 的 handleRequest），而网关模块只在第一次打开面板时 import
    // 一次、之后永远用内存里那份 —— 于是新页面配上了旧聚合逻辑。2026-12-11 日活一直空着
    // 就是这个原因：3081 那个独立进程早就是新代码，dsh 里那份停在 12-10 启动时。
    // 补齐之后日活和六个数字照样显示，代价只是这几个字段最多旧到上一次同步。
    if(!j.wdh&&!j.live){
      var sn=snapStats(rg);
      if(sn&&sn.wdh){ j.wdh=sn.wdh; j.live=sn.live; if(!j.hd&&sn.hd)j.hd=sn.hd; }
    }
  }catch(e){
    why=e&&e.name==='AbortError'?'实时接口超时':((e&&e.message)||'实时接口不可用');
    j=snapStats(rg);
    if(!j){
      if(seq===drawSeq){setLoading(false);if(rt)rt.textContent='取数失败：'+why;}
      return;
    }
    fb=true;
  }
  // 期间又点了别的区间，这次结果直接丢掉（连收尾也不做，交给最新那次）
  if(seq!==drawSeq)return;
  A=j;
  try{
    renderAll();
    // renderAll 里会重写 rangeTxt，所以这行必须放在它后面
    if(fb&&rt)rt.textContent=why+'，当前显示的是快照数据';
    if(j&&j.truncated&&rt)rt.textContent='区间超过 400 天，只显示前 400 天（更早/更晚请用日期自选区分段看）';
  }finally{
    // 渲染万一抛错也得把进度条收掉，不能让它一直转
    setLoading(false);
  }
}

function E5err(msg){
  var n=document.getElementById('b5Herr');
  if(n) n.textContent=msg;
}

function renderAll(){
  if(!A)return;
  renderHero(A);
  renderKpis(A);
  syncColors();
  renderModels();
  renderWdh(A);
  if(isEmptyTot(A)&&!A.sess&&!A.turns){
    // 空库/首屏无数据：各格给一句人话，而不是一排「—」或全 0
    // 注意要放在上面几个渲染之后：它们会把 hitTile/sessTile/turnTile/ioTile/mgrid 重写掉
    var mt=document.getElementById('mgrid');
    if(mt)mt.innerHTML='<div class="dnote">还没有用量数据。点右上角「设置」检查本机来源，或先点「同步」。</div>';
    var we=document.getElementById('liveEmpty'); if(we)we.textContent='还没有数据。';
    var hb=document.getElementById('hitTile'); if(hb)hb.innerHTML='<div class="bt-ptop"><i></i>缓存命中率</div><div class="bt-h5big" style="color:var(--faint)">—</div>';
    var se=document.getElementById('sessTile'); if(se)se.innerHTML='<div class="bt-lab">会话</div><div class="bt-sval" style="color:var(--faint)">—</div>';
    var tu=document.getElementById('turnTile'); if(tu)tu.innerHTML='<div class="bt-lab">轮次</div><div class="bt-sval" style="color:var(--faint)">—</div>';
    var ioe=document.getElementById('ioTile'); if(ioe)ioe.innerHTML='<div class="bt-io-l"><div class="bt-lab">输入 / 输出比</div><div class="bt-sval" style="color:var(--faint)">—</div></div>';
  }
  if(modalOpen){updateModalSub();renderB5Stack(A);if(DAYSTATE.data)renderDayCard();}
  var first=A.keys[0].slice(5).replace('-','/'), lastK=A.keys[A.keys.length-1].slice(5).replace('-','/');
  document.getElementById('rangeTxt').textContent=state.range
    ? '自定义 '+first+' – '+lastK+'（共 '+A.keys.length+' 天）'
    : state.days==='all'
      ? '全部 '+first+' – '+lastK+'（共 '+A.keys.length+' 天）'
      : state.days===1
        ? ((first===dk(new Date()).slice(5).replace('-','/')?'今日':'当天')+'（'+first+'）')
        : '近 '+state.days+' 天（'+first+' – '+lastK+'）';
}

// ── 详情抽屉（只读，不放表单） ─────────────────────────────
var drw=document.getElementById('drw'), scrim=document.getElementById('scrim');
var drwBody=document.getElementById('drwBody'), drwTitle=document.getElementById('drwTitle');
var detailCache={};

function openDrawer(id){
  state.cur=id;
  drw.classList.add('on');
  scrim.classList.add('on');
  var m=GW.buildModelList(A,CONF).filter(function(x){return x.id===id})[0];
  drwTitle.textContent=m?(m.conf&&m.conf.name?m.conf.name:m.id):id;
  renderUse(id);
}
function closeDrawer(){
  drw.classList.remove('on');
  scrim.classList.remove('on');
  state.cur=null;
}

async function renderUse(id){
  var rg=rangeOf();
  drwBody.innerHTML='<div style="font-size:11px;color:var(--faint)">读取中…</div>';
  var key=id+'|'+rg.from+'|'+rg.to+'|'+state.src;
  var d=detailCache[key];
  if(!d){
    try{
      d=await (await fetch(API+'/api/model?model='+encodeURIComponent(id)+'&from='+rg.from+'&to='+rg.to+'&src='+state.src+'&_='+Date.now(),{cache:'no-store'})).json();
      detailCache[key]=d;
    }catch(e){
      drwBody.innerHTML='<div style="font-size:11px;color:var(--red)">读取失败：'+esc(e.message)+'</div>';
      return;
    }
  }
  if(state.cur!==id)return;

  var m=GW.buildModelList(A,CONF).filter(function(x){return x.id===id})[0]||{};
  var tot=A?A.tot:0;
  var share=tot?d.tok/tot*100:0;
  var ce=d.inp?d.hit/d.inp*100:0;
  var io=d.out?Math.round(d.inp/d.out):0;

  // 「最近 N 天」+ 实际日期区间（自定义区间时写区间）
  var ks=(d.dayKeys&&d.dayKeys.length)?d.dayKeys:(A?A.keys:[]);
  var fk=ks[0]||'', lk=ks[ks.length-1]||'';
  var fd=fk?fk.slice(5).replace('-','/'):'', ld=lk?lk.slice(5).replace('-','/'):'';
  var rangeLabel=state.range?'自定义区间':(state.days==='all'?'全部':('最近 '+(d.days||ks.length)+' 天'));

  // 单次调用分布直方图（加 P50 / 均值 / P90 标注线）
  var hist=d.hist||[];
  var histHtml='';
  if(hist.length&&d.reqs){
    var W=380,H=112,btm=92,n=hist.length,gap=W/n,bw=gap*.62,maxN=0;
    hist.forEach(function(b){maxN=Math.max(maxN,b.n)});
    var hs='<line x1="0" y1="'+btm+'" x2="'+W+'" y2="'+btm+'" stroke="var(--line)" stroke-width="1"/>';
    hist.forEach(function(b,i){
      var h=maxN?b.n/maxN*78:0;
      hs+='<rect x="'+(i*gap+(gap-bw)/2).toFixed(1)+'" y="'+(btm-h).toFixed(1)+
        '" width="'+bw.toFixed(1)+'" height="'+Math.max(h,1).toFixed(1)+'" rx="2" fill="var(--accent)" '+
        'opacity="'+(b.n?0.92:0.14)+'"><title>'+fmtS(b.from)+' – '+fmtS(b.to)+'：'+b.n+' 次</title></rect>';
    });
    // 三条参考线：P50 / 均值 / P90，x 位置按对数刻度映射（hist 桶是对数分桶）
    var lo=Math.log10(Math.max(1,hist[0].from)), hi=Math.log10(Math.max(10,hist[n-1].to));
    var posOf=function(v){ if(!(v>0))return null; var x=(Math.log10(Math.max(1,v))-lo)/(hi-lo)*W; return Math.max(2,Math.min(W-2,x)); };
    var mean=d.reqs?d.tok/d.reqs:0;
    // 标注先挂在各自参考线上（字宽量不到，等进了 DOM 再按真实宽度重排避让，见 layoutHistMarks）
    [[d.p50,'P50','var(--amber)'], [mean,'均值','var(--accent)'], [d.p90,'P90','var(--red)']].forEach(function(it){
      var x=posOf(it[0]); if(x==null)return;
      hs+='<line x1="'+x.toFixed(1)+'" y1="10" x2="'+x.toFixed(1)+'" y2="'+btm+'" stroke="'+it[2]+'" stroke-width="1" stroke-dasharray="2 2" opacity=".85"/>';
      hs+='<text class="hmark" data-x="'+x.toFixed(1)+'" x="'+x.toFixed(1)+'" y="9" font-size="8" fill="'+it[2]+'" text-anchor="start" style="paint-order:stroke" stroke="var(--card)" stroke-width="3" stroke-linejoin="round">'+it[1]+'</text>';
    });
    [0,Math.floor(n/2),n-1].forEach(function(i){
      hs+='<text x="'+(i*gap+gap/2).toFixed(1)+'" y="'+(H-4)+'" font-size="9" fill="var(--faint)" text-anchor="'+
        (i===0?'start':i===n-1?'end':'middle')+'">'+fmtS(hist[i].from)+'</text>';
    });
    var pctCard=function(lab,v){
      return '<div class="dpct-card"><div class="dpct-lab">'+lab+'</div>'+
        '<div class="dpct-num">'+fmtS(v)+'</div></div>';
    };
    histHtml='<div class="dsec">单次调用 token 分布</div>'+
      '<div class="dhist"><svg viewBox="0 0 '+W+' '+H+'" style="display:block;width:100%;height:112px">'+hs+'</svg></div>'+
      '<div class="dpct">'+
        pctCard('50% 百分位',d.p50)+pctCard('90% 百分位',d.p90)+pctCard('均值',mean)+
      '</div>';
  }

  // 区间用量柱状图（第二版方案 2）：逐日总量，峰值柱高亮，末日淡底块，悬停看当天
  var dayBarHtml='';
  var dv=d.daily||[];
  if(dv.length){
    var bmx=0, bmi=-1;
    dv.forEach(function(v,i){ if(v>bmx){bmx=v;bmi=i;} });
    var bs='';
    for(var bi=0;bi<dv.length;bi++){
      var bv=+dv[bi]||0;
      var bh=bmx&&bv?Math.max(3,Math.round(bv/bmx*100)):0;
      var bc='b'+(bv&&bv===bmx?' peak':'')+(bi===dv.length-1?' today':'');
      var bk=(ks&&ks[bi])?ks[bi]:'';
      bs+='<div class="slot'+(bi===dv.length-1?' sel-bg':'')+'" data-k="'+esc(bk)+'" data-v="'+esc(fmtS(bv))+'">'+
        '<div class="'+bc+'" style="height:'+bh+'%"></div></div>';
    }
    // 天数多时（如「全部」100+ 天）固定 gap 会把柱子挤没：与堆叠图同一套自适应间距
    var bgap=dv.length>90?'0.5px':dv.length>55?'1px':'2px';
    dayBarHtml='<div class="dchart"><div class="bars" style="gap:'+bgap+'">'+bs+'</div></div>';
  }

  var bigHtml='<div class="dhero-num">'+fmtU(d.tok)+'</div>'+
    '<div class="dhero-sub">'+esc(rangeLabel)+' · '+esc(fd)+' – '+esc(ld)+' · 共 '+(d.days||ks.length)+' 天</div>'+
    dayBarHtml+
    '<div class="dshare"><div class="dshare-track"><div class="dshare-fill" style="width:'+share.toFixed(1)+'%"></div></div>'+
      '<span class="dshare-pct">占总用量 '+share.toFixed(1)+'%</span></div>'+
    '<div class="dkgrid">'+
      '<div class="dkbox"><div class="k">调用</div><div class="v">'+nf(d.reqs)+'<small>次</small></div></div>'+
      '<div class="dkbox"><div class="k">会话</div><div class="v">'+nf(d.sessN)+'</div></div>'+
      '<div class="dkbox"><div class="k">轮次</div><div class="v">'+nf(d.turnN)+'</div></div>'+
      '<div class="dkbox"><div class="k">失败</div>'+(d.rated?'<div class="v"'+(d.fail?' style="color:var(--red)"':' style="color:var(--green)"')+'>'+nf(d.fail)+'</div>':'<div class="v" title="来源没有记录请求结果">—</div>')+'</div>'+
    '</div>';

  var hitHtml='<div class="dsec">缓存命中率</div>'+
    '<div class="dbignum"><span class="big">'+ce.toFixed(1)+'%</span></div>'+
    '<div class="dbar"><div class="on" style="width:'+ce.toFixed(1)+'%"></div><div class="off" style="width:'+(100-ce).toFixed(1)+'%"></div></div>';

  var inShare=d.inp&&(d.inp+d.out)?d.inp/(d.inp+d.out)*100:50;
  var outShare=100-inShare;
  var ioHtml='<div class="dsec">输入 / 输出比</div>'+
    '<div class="dbignum"><span class="big">'+io+':1</span></div>'+
    '<div class="dbar io"><div class="io-in" style="width:'+inShare.toFixed(1)+'%"></div><div class="io-out" style="width:'+Math.max(outShare,0.6).toFixed(1)+'%"></div></div>';

  drwBody.innerHTML=bigHtml+hitHtml+ioHtml+histHtml;
  layoutHistMarks();
  // 区间用量柱：悬停显示当天日期 + 用量（统一的自定义 tooltip，替掉原生 title）
  if(drwBody.querySelectorAll){
    Array.prototype.forEach.call(drwBody.querySelectorAll('.dchart .slot'),function(sl){
      var bar=sl.querySelector('.b');
      sl.addEventListener('mouseenter',function(ev){
        if(bar)bar.classList.add('hot');
        var k=sl.getAttribute('data-k')||'';
        showTip(ev,'<div class="tt-h">'+esc(k.slice(5).replace('-','/'))+'</div>'+
          '<div class="tt-big">'+esc(sl.getAttribute('data-v')||'—')+'</div>',sl);
      });
      sl.addEventListener('mousemove',function(ev){moveTip(ev);});
      sl.addEventListener('mouseleave',function(){ if(bar)bar.classList.remove('hot'); hideTip(); });
    });
  }
}

// 直方图三条参考标注（P50 / 均值 / P90）的避让：按真实字宽量出来再排，
// 先按 x 排序顺次右移让开前一个，再从右往左回推保证不出右边界。
function layoutHistMarks(){
  var svg=drwBody.querySelector('.dhist svg'); if(!svg) return;
  var W=380;
  var ts=[].slice.call(svg.querySelectorAll('.hmark'));
  if(!ts.length) return;
  ts.sort(function(a,b){return +(a.getAttribute('data-x'))-+(b.getAttribute('data-x'))});
  var marks=ts.map(function(t){
    var w=0; try{ w=t.getComputedTextLength(); }catch(e){ w=12; }
    return {el:t, x:+t.getAttribute('data-x'), w:w||12};
  });
  marks.forEach(function(m,i){
    m.l=Math.max(1, Math.min(W-1-m.w, m.x-m.w/2));
    if(i) m.l=Math.max(m.l, marks[i-1].l+marks[i-1].w+4);
  });
  for(var i=marks.length-1;i>=0;i--){
    var lim=(i===marks.length-1)?(W-1-marks[i].w):(marks[i+1].l-4-marks[i].w);
    if(marks[i].l>lim) marks[i].l=lim;
    if(marks[i].l<1) marks[i].l=1;
  }
  marks.forEach(function(m){ m.el.setAttribute('x', m.l.toFixed(1)); });
}

// ── 每日弹窗（点头号卡片打开）：左「今日体检单」卡 + 右 30 天堆叠图（点柱切天） ──
// 数据走 /api/day（单日聚合 + 会话清单 + 近 30 天序列）；切天只重拉这一张卡，不动主看板。
var modal=document.getElementById('modal'), mScrim=document.getElementById('mScrim'), modalOpen=false;
var DAYSTATE={day:null, cmp:'avg', expand:false, data:null, seq:0, cache:{}};
// 对比基准：avg=近 30 天日均（含当天）、prev=昨天、w7=近 7 天均值（不含当天）
function dayShort(d){ var p=d.split('-'); return (+p[1])+'月'+(+p[2])+'日'; }
function dayDow(d){ return '周'+'日一二三四五六'[new Date(d+'T00:00:00').getDay()]; }
function dayHm(ms){ if(ms==null)return '—'; var t=new Date(ms); return String(t.getHours()).padStart(2,'0')+':'+String(t.getMinutes()).padStart(2,'0'); }
function dayFmtM(v){ // 小时值用「万」：6294 万
  if(v>=1e8) return (v/1e8).toFixed(2)+'亿';
  return Math.round(v/1e4).toLocaleString('en-US')+' 万';
}

// 第十七版（方案 01）：单圆环倍率环。R=64 → C=2πR≈402.12；整圈 = 0~3×，12 点起顺时针；1× 刻度固定 120°（4 点方向）。
// ratio 0→空环，1×→填 1/3 圈并切热色，3×→整环；超过 3× 停在整环、环心显示 3×+，title 给真实倍数。
var RING_R=64, RING_C=2*Math.PI*RING_R, RING_MAX=3;
function drawGauge(ratio, off){
  var svg=document.getElementById('b5RSvg'), fill=document.getElementById('b5RFill');
  if(!svg||!fill) return;
  var r=Math.max(0, +ratio||0), f=Math.min(r, RING_MAX)/RING_MAX;
  fill.style.strokeDasharray  = RING_C.toFixed(2);
  fill.style.strokeDashoffset = (RING_C*(1-f)).toFixed(2);
  fill.style.opacity = (f>0 && !off) ? '1' : '0';
  svg.classList.toggle('hot', !off && r>=1);
  // 第十八版：环心不放任何文字（倍率与状态已在上方 52px 大数字和副标题里），
  // 精确倍数只留在悬停 title 上
  var g=document.getElementById('b5Gauge');
  if(g) g.setAttribute('title', (off||r<=0) ? '当天用量 = 基准的 0 倍'
    : ('当天用量 = 基准的 '+r.toFixed(2)+' 倍（整圈 = 3×）'));
}

function dayBaseline(D){
  // 返回 {base, ratio}：base=所选基准的量，ratio=当天/基准
  var s=D.series, n=s.tok.length, cur=D.tok;
  var arr=s.tok;
  var iCur=n-1; // 当天在最后一位
  var avg30=n?arr.reduce(function(a,b){return a+b},0)/n:0;
  var prev=iCur>0?arr[iCur-1]:0;
  var w7=0, w7n=0;
  for(var i=Math.max(0,iCur-7); i<iCur; i++){ w7+=arr[i]; w7n++; }
  w7=w7n?w7/w7n:0;
  var cmp=DAYSTATE.cmp;
  var base=cmp==='prev'?prev:(cmp==='w7'?w7:avg30);
  var ratio=base?cur/base:0;
  return {base:base, ratio:ratio};
}

// 会话标题兜底顺序：标题 → 项目名（usage 导出的 project）→ 目录末段（cwd）→「未命名会话（时段）」
function daySessName(s){
  if(s.title) return s.title;
  if(s.project) return s.project;
  if(s.cwd) return s.cwd;
  var a=dayHm(s.a), b=dayHm(s.b);
  var name='未命名会话';
  if(a&&b&&a!==b) name+='（'+a+'–'+b+'）';
  return name;
}

function renderDayCard(){
  var D=DAYSTATE.data;
  var E=function(id){return document.getElementById(id)};
  var ctx=A?b5Top(A):{used:[],top:[],canon:{},col:{}};
  hideTip();   // 重绘小时柱会把旧的悬浮柱换掉，mouseleave 不会触发，先收掉提示
  if(!D){
    E('b5Hnum').innerHTML='—'; E('b5Hnum').style.opacity='';
    E('b5Hbars').innerHTML='';
    E('b5Pbig').innerHTML='—'; E('b5Psub').textContent='';
    drawGauge(0, true);
    E('b5ReqV').textContent='—'; E('b5SesV').textContent='—'; E('b5HitV').textContent='—'; E('b5IoV').textContent='—';
    E('b5HitBar').style.width='0'; E('b5IoIn').style.width='0'; E('b5IoOut').style.width='0';
    E('b5HitCap').innerHTML=''; E('b5IoCap').innerHTML='';
    E('b5Slist').innerHTML='';
    return;
  }
  var s=D.series, tok=D.tok||0, bl=dayBaseline(D);
  var vals=(s.tok||[]);
  var mxH=Math.max.apply(null, (D.hours||[]).concat([0]));
  var off=tok===0;

  // 1 · hero：大数字 + 右下 24 小时作息柱（每根 = 一小时；空柱矮条，峰值一点辉光）
  E('b5Hnum').innerHTML=off?'0<span class="b5-tk">tokens</span>':fmtU(tok)+'<span class="b5-tk">tokens</span>';
  E('b5Hnum').style.opacity=off?'.35':'';
  var hb='';
  for(var h=0; h<24; h++){
    var hv=(D.hours||[])[h]||0;
    if(!hv){ hb+='<i class="b5-hb z" data-h="'+h+'" title="'+String(h).padStart(2,'0')+':00 · 0 tokens"></i>'; continue; }
    var hal=(0.23+0.73*(hv/(mxH||1))).toFixed(2);
    hb+='<i class="b5-hb'+(mxH&&hv===mxH?' pk':'')+'" data-h="'+h+'" style="height:'+Math.max(4,hv/mxH*100).toFixed(1)+'%;background:rgba(var(--hb),'+hal+')" title="'+
      String(h).padStart(2,'0')+':00 · '+dayFmtM(hv)+' tokens · '+(tok?(hv/tok*100).toFixed(1):'0.0')+'%"></i>';
  }
  var hbars=E('b5Hbars');
  hbars.innerHTML=hb;
  // 第二十二版：24 小时柱悬浮 = 这一小时的总量 + 分模型构成（和区间页迷你柱同款自绘提示）
  Array.prototype.forEach.call(hbars.children,function(b){
    var hh=+b.getAttribute('data-h');
    b.addEventListener('mouseenter',function(ev){
      b.classList.add('hot');
      showTip(ev,hourTipHtml(hh),b);
    });
    b.addEventListener('mousemove',function(ev){moveTip(ev);});
    b.addEventListener('mouseleave',function(){ b.classList.remove('hot'); hideTip(); });
  });
  var herr=E('b5Herr'); if(herr) herr.textContent='';

  // 2 · 基准徽章（第十四版：倍率改简易仪表盘；「昨天/7 日均」两行小字已删）
  var pct=Math.round(bl.ratio*100);
  var baseLbl=DAYSTATE.cmp==='prev'?'昨天':(DAYSTATE.cmp==='w7'?'近 7 天日均':'30 天日均');
  E('b5Pbig').innerHTML=off?'—':(pct+'<small>%</small>');
  E('b5Pbig').classList.toggle('hot',!off&&bl.ratio>=1);
  E('b5Psub').innerHTML='较 '+esc(baseLbl)+' <i>'+(bl.base?fmtS(bl.base):'—')+'</i>';
  drawGauge(off?0:bl.ratio, off);

  // 3 · 次调用（第十四版：小字「30 天日均 … 次」已删）
  E('b5ReqV').textContent=nf(D.reqs);
  E('b5ReqB').innerHTML=b5Bars(s.reqs||[]);

  // 4 · 个会话（第十四版：小字「日均 … 个 · 会话均 …」已删）
  E('b5SesV').textContent=nf(D.sess);
  E('b5SesB').innerHTML=b5Bars(s.sess||[]);

  // 5 · 缓存命中率 + 输入 / 输出比（第十三版：一分为二，两半同一套「数值 + 占比条 + 图例」）
  var ce=D.inp?D.ch/D.inp*100:0;
  var miss=Math.max(0,(D.inp||0)-(D.ch||0));
  E('b5HitV').textContent=ce.toFixed(1)+'%';
  E('b5HitBar').style.width=Math.min(100,ce).toFixed(1)+'%';
  E('b5HitCap').innerHTML='<span>命中 <b>'+fmtS(D.ch)+'</b></span><span>未命中 <b>'+fmtS(miss)+'</b></span>';
  var inp=D.inp||0, out=D.out||0, io=out?Math.round(inp/out):0;
  var inSh=(inp+out)?inp/(inp+out)*100:0, outSh=(inp+out)?out/(inp+out)*100:0;
  E('b5IoV').textContent=out?(io+':1'):'—';
  E('b5IoIn').style.width=inSh.toFixed(1)+'%';
  E('b5IoOut').style.width=Math.max(outSh,0.6).toFixed(1)+'%';
  E('b5IoCap').innerHTML='<span>输入 <b>'+inSh.toFixed(1)+'%</b></span><span>输出 <b>'+outSh.toFixed(1)+'%</b></span>';

  // 8 · 底部当天构成（当天用量 & 模型配色随新数据重算）
  renderB5Foot();

  // 9 · 用量分布（单列铺满左半格；桌面 6 行，窄屏 3 行；拆开看 = 显示全部会话、卡内滚动，≤1220 由 max-height 约束）
  // 第十四版：去掉行内 meta 小字（时段/次数/时长/模型）与卡头 note（会话数/排序/Top 占比）
  var ss=(D.sessions||[]).slice().sort(function(a,b){return b.tok-a.tok});
  var narrow=!!(window.matchMedia&&window.matchMedia('(max-width:1220px)').matches);
  var baseN=narrow?3:6;
  var expanded=!!DAYSTATE.expand&&ss.length>baseN;
  var showN=expanded?ss.length:baseN;
  var showTop=ss.slice(0,showN);
  var top=showTop, rest=expanded?[]:ss.slice(showN);
  var restTok=0; rest.forEach(function(x){restTok+=x.tok||0});
  var rws=[];
  top.forEach(function(x,i){
    var p=tok?(x.tok||0)/tok*100:0;
    var no=String(i+1).padStart(2,'0');
    // P5-3（U-08）：子代理会话已按父会话归并，行内标出「子代理 ×N」让读者知道这一行含子代理用量
    var subTag=x.sub>0?'<span class="b5-ssub" title="含 '+x.sub+' 个子代理会话的用量">子代理 ×'+x.sub+'</span>':'';
    rws.push('<div class="b5-srow" title="'+esc(daySessName(x))+(x.model?' · '+esc(x.model):'')+(x.sub>0?' · 含子代理 ×'+x.sub:'')+'">'+
      '<span class="b5-srank">'+no+'</span>'+
      '<div class="b5-smain"><span class="b5-stitle">'+esc(daySessName(x))+'</span>'+subTag+'</div>'+
      '<span class="b5-stok">'+fmt(x.tok)+'</span><span class="b5-spct">'+p.toFixed(1)+'%</span>'+
      '<div class="b5-sbar"><i style="width:'+Math.min(100,p).toFixed(1)+'%"></i></div></div>');
  });
  if(rest.length){
    var pr=tok?restTok/tok*100:0;
    rws.push('<div class="b5-srow rest" title="其余 '+rest.length+' 个会话合计">'+
      '<span class="b5-restn">+'+rest.length+'</span>'+
      '<div class="b5-smain"><span class="b5-stitle">其余 '+rest.length+' 个会话</span></div>'+
      '<span class="b5-stok">'+fmt(restTok)+'</span><span class="b5-spct">'+pr.toFixed(1)+'%</span>'+
      '<div class="b5-sbar"><i class="restf" style="width:'+Math.min(100,pr).toFixed(1)+'%"></i></div></div>');
  }
  var sl=E('b5Slist');
  sl.classList.remove('two');
  sl.innerHTML=rws.length?rws.join(''):'<div class="b5-srow b5-srow-empty">这一天没有会话记录。</div>';
  var grid=document.getElementById('p5Grid');
  if(grid) grid.classList.toggle('sess-open',expanded);
  var more=E('b5More');
  if(more){
    more.classList.toggle('open',expanded);
    more.firstChild.textContent=expanded?'收起':'拆开看';
    more.title=expanded?'收起列表':'展开更多会话';
    more.style.visibility=(ss.length>baseN)?'visible':'hidden';
  }
  sl.scrollTop=0;   // P1-3：重写列表后回到顶部，避免继承上一天/上一次的滚动位置

  // 事件（重写 innerHTML 后重新绑定；用属性覆盖避免重复）
  E('dvCmp').value=DAYSTATE.cmp;
  E('dvCmp').onchange=function(){DAYSTATE.cmp=this.value;renderDayCard()};
  E('b5More').onclick=function(){DAYSTATE.expand=!DAYSTATE.expand;renderDayCard()};
}

// 取某一天的体检数据（带 10 分钟内存缓存；切天只重拉这一张卡，不动主看板）
async function loadDay(day){
  if(!day) return;
  var seq=++DAYSTATE.seq;
  if(DAYSTATE.day!==day) DAYSTATE.expand=false;   // P1-2：切天复位「拆开看」，不把展开态带到新的一天
  DAYSTATE.day=day; DAYSTATE.data=null;
  updateModalSub();
  if(modalOpen) renderDayCard();
  var key=day+'|'+state.src, d=DAYSTATE.cache[key];
  if(!d){
    try{
      d=await (await fetch(API+'/api/day?day='+encodeURIComponent(day)+'&src='+state.src+'&_='+Date.now(),{cache:'no-store'})).json();
    }catch(e){
      if(seq===DAYSTATE.seq){ DAYSTATE.data=null; renderDayCard(); E5err('读取失败：'+e.message); }
      return;
    }
    if(!d||d.error){
      var em=(d&&d.error)||'未知';
      if(/快照/.test(em)) em='这是离线快照页，按天数据要连上 token看板 服务（打开 http://127.0.0.1:3081/）才能看。';
      else em='读取失败：'+em;
      if(seq===DAYSTATE.seq){ DAYSTATE.data=null; renderDayCard(); E5err(em); }
      return;
    }
    DAYSTATE.cache[key]=d;
    if(DAYSTATE.cache.__n==null) DAYSTATE.cache.__n=0;
    if(++DAYSTATE.cache.__n>20){ // 只留最近 20 天
      var ks=Object.keys(DAYSTATE.cache).filter(function(k){return k.indexOf('|')>0});
      while(ks.length>20){ delete DAYSTATE.cache[ks.shift()]; }
    }
  }
  if(seq!==DAYSTATE.seq) return;
  DAYSTATE.data=d;
  renderDayCard();
  if(modalOpen && A) renderB5Stack(A);
}

// 弹窗副标题 + 顶部切天控件（‹ 日期 › / 今天）
function updateModalSub(){
  var el=document.getElementById('modalSub');
  if(el){
    var f=(A&&A.from)?dayShort(dk(new Date(A.from))):'';
    var l=(A&&A.to)?dayShort(dk(new Date(A.to-1))):'';
    var nk=(A&&A.keys)?A.keys.length:0;
    var k0=DAYSTATE.day||((A&&A.keys&&A.keys[0])||'');
    el.innerHTML=(nk===1?(((k0===dk(new Date()))?'今日':'当天')+' · '+dayShort(k0)):('近 '+(A?A.days:'—')+' 天 · '+f+' 至 '+l))+' · ← → 换一天';
  }
  var cur=document.getElementById('dCur');
  if(cur) cur.innerHTML=DAYSTATE.day?(dayShort(DAYSTATE.day)+'<span class="dow">'+dayDow(DAYSTATE.day)+'</span>'):'—';
  // 第十五版：主卡左上「今日 Token 用量」标签跟着选中的日期走（看别的日子就写「当天」）
  var hlab=document.getElementById('b5DayLab');
  if(hlab) hlab.textContent=(DAYSTATE.day && DAYSTATE.day!==dk(new Date()))?'当天 Token 用量':'今日 Token 用量';
  var ps=DAYSTATE.day?parseDay(DAYSTATE.day):null;
  var t0=parseDay(dk(new Date()));
  var prev=document.getElementById('dPrev'), next=document.getElementById('dNext');
  if(prev) prev.disabled=!ps;
  if(next) next.disabled=!ps || (t0&&ps>=t0);
}
function parseDay(s){ var t=new Date(s+'T00:00:00').getTime(); return Number.isNaN(t)?null:t; }
function stepDay(dir){
  if(!DAYSTATE.day) return;
  var t=parseDay(DAYSTATE.day); if(t==null) return;
  var n=dk(new Date(t+dir*864e5));
  if(dir>0 && n>dk(new Date())) n=dk(new Date());
  loadDay(n);
}
function openDaily(){
  if(!A)return;
  // 第十三版：打开每日详情时顶栏导航也亮「当日」；记下进来前的区间（关闭时还原数据与高亮）
  if(!todayPrev) todayPrev={days:state.days, range:state.range, A:A};
  setDayOn('1');
  // 今日视图：不是弹窗 —— 就地占首页主视觉位置（.wrap 隐藏、九格显示），顶栏透明按钮保留
  modalOpen=true;
  document.body.classList.add('view-day');
  modal.classList.add('on');
  fitCanvas();
  DAYSTATE.expand=false;
  var keys=A.keys||[];
  var k=(DAYSTATE.day&&keys.indexOf(DAYSTATE.day)>=0)?DAYSTATE.day:(keys.length?keys[keys.length-1]:null);
  if(k) DAYSTATE.day=k;
  updateModalSub();
  renderB5Stack(A);
  var mb=modal.querySelector('.modal-b'); if(mb) mb.scrollTop=0;
  if(k) loadDay(k);
}
// 从今日视图切到别的区间（7 天 / 30 天 / 自定义）：直接退出今日视图，不还原任何旧状态
function exitDay(){
  if(!modalOpen) return;
  modalOpen=false; todayPrev=null;
  document.body.classList.remove('view-day');
  modal.classList.remove('on');
  fitCanvas();
}
function closeDaily(){
  if(!modalOpen) return;
  modalOpen=false;
  document.body.classList.remove('view-day');
  modal.classList.remove('on');
  fitCanvas();
  // 「返回总览」：回到进来前的区间（把当时那份数据立刻画回去，不闪单天），顶栏高亮同步还原
  if(todayPrev){
    var p=todayPrev; todayPrev=null;
    state.days=p.days; state.range=p.range;
    setDayOn((p.days===1&&!p.range)?'1':'range');
    if(p.A){ A=p.A; renderAll(); renderB5Stack(A); }
    else draw();
  }else{
    setDayOn(state.range?'range':(state.days===1?'1':'range'));
    renderAll(); if(A) renderB5Stack(A);
  }
}
(function(){
  var pv=document.getElementById('dPrev'), nx=document.getElementById('dNext');
  if(pv) pv.addEventListener('click',function(){ stepDay(-1); });
  if(nx) nx.addEventListener('click',function(){ stepDay(1); });
  // 「回到今天」是头部单行里的按钮（#dToday）
  modal.addEventListener('click',function(e){
    if(e.target && e.target.id==='dToday') loadDay(dk(new Date()));
  });
})();
document.getElementById('heroCard').addEventListener('click',openDaily);
document.getElementById('heroCard').addEventListener('keydown',function(e){
  if(e.key==='Enter'||e.key===' '){e.preventDefault();openDaily();}
});
document.getElementById('modalClose').addEventListener('click',closeDaily);

// ── 交互 ────────────────────────────────────────────────
document.getElementById('mgrid').addEventListener('click',function(e){
  var el=e.target.closest?e.target.closest('.bt-mrow[data-m]'):null;
  if(!el)return;
  var id=el.getAttribute('data-m');
  state.hi=state.hi===id?null:id;
  renderModels();if(modalOpen&&A){renderB5Stack(A);if(DAYSTATE.data)renderDayCard();}
  openDrawer(id);
});
document.getElementById('drwClose').addEventListener('click',closeDrawer);
scrim.addEventListener('click',closeDrawer);
document.addEventListener('keydown',function(e){
  if(e.key==='Escape'){ if(modalOpen)closeDaily(); else closeDrawer(); return; }
  if(!modalOpen) return;
  if(e.key==='ArrowLeft'||e.key==='ArrowRight'){
    var t=e.target||{};
    if(t.tagName==='SELECT'||t.tagName==='INPUT'||t.tagName==='TEXTAREA') return;
    e.preventDefault(); stepDay(e.key==='ArrowLeft'?-1:1);
  }
});
document.getElementById('mExpand').addEventListener('click',function(){
  state.expand=!state.expand;renderModels();
});

// ── 区间：当日 / 区间（第十一版把顶栏收成两段：7 天 / 30 天 / 自定义都并进「区间」弹层里）──
// 「当日」= 直接进当日详情视图；「区间」= 顶栏下方弹出一条左右双滑块（带 7/30/60 天预设）：
//   左滑块拖开始日期、右滑块拖结束日期，起止日期与「共 N 天」实时刷新；点「确认」才应用。
var dpPop=document.getElementById('dpPop'), dpTrack=document.getElementById('dpTrack'),
    dpA=document.getElementById('dpA'), dpB=document.getElementById('dpB'),
    dpSel=document.getElementById('dpSel'), dpDays=document.getElementById('dpDays'),
    dpFrom=document.getElementById('dpFrom'), dpTo=document.getElementById('dpTo'),
    dpOpen=false, dpDrag=0;
function dpMinMs(){ return DATA_MIN.getTime(); }
function dpMaxMs(){ return DATA_MAX.getTime(); }
function dpCount(){ return Math.max(1, Math.round((dpMaxMs()-dpMinMs())/864e5)+1); }
function dpDate(i){ return new Date(dpMinMs()+i*864e5); }
function dpShort(i){ var d=dpDate(i); return (d.getMonth()+1)+'/'+d.getDate(); }
function dpPos(v){ var n=dpCount(); return n>1 ? (v/(n-1)) : 0; }
function dpRender(){
  if(!dpPop) return;
  var n=dpCount(), a=+dpA.value||0, b=+dpB.value||0;
  if(b<a) b=a;
  dpA.max=String(n-1); dpB.max=String(n-1);
  dpA.style.zIndex=(a>=b)?'2':'1';
  var pa=dpPos(a), pb=dpPos(b);
  dpSel.style.left='calc('+(pa*100).toFixed(2)+'% + '+(8-pa*16).toFixed(1)+'px)';
  dpSel.style.width='calc('+((pb-pa)*100).toFixed(2)+'% - '+((pb-pa)*16).toFixed(1)+'px)';
  if(dpFrom) dpFrom.textContent=dpShort(a);
  if(dpTo) dpTo.textContent=dpShort(b);
  if(dpDays) dpDays.textContent='共 '+(b-a+1)+' 天';
  var mn=document.getElementById('dpMin'), mx=document.getElementById('dpMax');
  if(mn) mn.textContent=dpShort(0);
  if(mx) mx.textContent=dpShort(n-1);
  // 预设高亮：当前选中恰好是「最近 k 天」才亮
  document.querySelectorAll('#dpPresets button').forEach(function(btn){
    var k=+btn.getAttribute('data-n');
    btn.classList.toggle('on', b===n-1 && a===Math.max(0,n-k) && (n-k)>=0 && (b-a+1)===k);
  });
}
function syncDateBounds(){
  if(!dpA||!dpB) return;
  var n=dpCount(); dpA.max=String(n-1); dpB.max=String(n-1);
  dpA.value=String(Math.min(+dpA.value||0,n-1)); dpB.value=String(Math.min(+dpB.value||1,n-1));
  dpRender();
}
function openDp(){
  if(!dpPop) return;
  var n=dpCount();
  var a=0, b=n-1;
  if(state.range){
    a=Math.max(0,Math.min(n-1,Math.round((state.range.from-dpMinMs())/864e5)));
    b=Math.max(0,Math.min(n-1,Math.round((state.range.to-864e5-dpMinMs())/864e5)));
  }else{
    // 第十六版：面板只从「区间」右边的设置按钮打开；默认预选当前区间（首页默认近 30 天，
    // 当日视图下 state.days 是 1，面板仍默认给近 30 天）
    var cnt=Math.max(1, Math.min(n, (modalOpen||state.days==='all'||typeof state.days!=='number')?30:state.days));
    a=n-cnt; b=n-1;
  }
  if(b<a){ var t=a; a=b; b=t; }
  dpA.value=String(a); dpB.value=String(b);
  dpOpen=true; dpPop.classList.add('on');
  if(rangeSetBtn) rangeSetBtn.classList.add('on');
  var _g=document.querySelector('#dayPick .tb-grp'); if(_g) _g.classList.add('on');
  dpRender();
}
function closeDp(){
  if(!dpOpen) return;
  dpOpen=false; if(dpPop) dpPop.classList.remove('on');
  if(rangeSetBtn) rangeSetBtn.classList.remove('on');
  // 在当日视图弹面板、取消/点外面时高亮仍留在「当日」，不能被翻回「区间」
  setDayOn(modalOpen?'1':'range');
}
function applyDp(){
  var a=+dpA.value||0, b=+dpB.value||0; if(b<a){ var t=a; a=b; b=t; }
  var rg={from:dpMinMs()+a*864e5, to:dpMinMs()+b*864e5+864e5};
  state.range=rg; detailCache={}; setDayOn('range'); exitDay(); closeDp(); draw();
}
if(dpPop){
  dpA.addEventListener('input',function(){
    if(+dpA.value>+dpB.value) dpB.value=dpA.value;
    dpRender();
  });
  dpB.addEventListener('input',function(){
    if(+dpB.value<+dpA.value) dpA.value=dpB.value;
    dpRender();
  });
  dpA.addEventListener('pointerdown',function(){dpDrag=1;});
  dpB.addEventListener('pointerdown',function(){dpDrag=2;});
  document.getElementById('dpOk').addEventListener('click',applyDp);
  document.getElementById('dpCancel').addEventListener('click',closeDp);
  // 预设：近 7 / 30 / 60 天 → 把两个滑块拨到「最近 k 天」，仍然要点「确认」才生效
  document.querySelectorAll('#dpPresets button').forEach(function(btn){
    btn.addEventListener('click',function(){
      var k=+btn.getAttribute('data-n')||30, n=dpCount();
      var cnt=Math.max(1, Math.min(n, k));
      dpA.value=String(n-cnt); dpB.value=String(n-1);
      dpRender();
    });
  });
  // 点弹层外面关掉（点的是设置按钮本身交给按钮的 click toggle，不在这里关）
  document.addEventListener('mousedown',function(e){
    if(!dpOpen) return;
    var t=e.target;
    if(dpPop.contains(t)) return;
    if(t&&t.closest&&t.closest('#rangeSetBtn')) return;
    closeDp();
  });
  // Esc 优先于「关闭今日视图/抽屉」的全局 Esc
  document.addEventListener('keydown',function(e){
    if(e.key==='Escape' && dpOpen){ e.stopImmediatePropagation(); e.preventDefault(); closeDp(); }
  },true);
}
function setDayOn(v){
  document.querySelectorAll('#dayPick [data-d]').forEach(function(x){x.classList.toggle('on',x.getAttribute('data-d')===v)});
  // 第二十四版：齿轮只属于「区间」—— 区间选中/设置面板打开时 .tb-grp 才亮，当日选中时收淡
  var grp=document.querySelector('#dayPick .tb-grp');
  if(grp) grp.classList.toggle('on', v==='range' || dpOpen);
}
var todayPrev=null;   // 点「当日」前的首页区间（「返回总览」时原样还原，不留「只有一天」的首页）
// P3-6：判断「进来前的范围是否就是默认近 30 天」——是的话点「区间」仍回默认 30 天（不算自定义区间）
function isDefault30Prev(p){
  if(!p) return false;
  if(p.range){
    try{
      var t0=new Date(); t0.setHours(0,0,0,0);
      return p.range.from===t0.getTime()-29*864e5 && p.range.to===t0.getTime()+864e5;
    }catch(e){ return false; }
  }
  return p.days===30;
}
var rangeSetBtn=document.getElementById('rangeSetBtn');
if(rangeSetBtn) rangeSetBtn.addEventListener('click',function(){
  // 第十六版：区间默认 30 天；只有点「区间」右侧这个设置按钮才弹时间设置面板
  if(dpOpen) closeDp(); else openDp();
});
document.querySelectorAll('#dayPick [data-d]').forEach(function(b){
  b.addEventListener('click',function(){
    var dv=b.getAttribute('data-d');
    if(dv==='range'){
      // P3-6（U-03）：进当日视图前是「自定义区间」时，点「区间」先还原它（复用 closeDaily 的 todayPrev 还原）；
      // 纯区间视图点「区间」仍回默认近 30 天（要改起止点用右侧设置按钮）。
      // 例外：进来前的范围恰好就是「默认近 30 天」（哪怕是用面板选出来的 30 天），仍回默认 30 天——
      // 保住既有约定 V16-RANGE-DEFAULT30（顶栏文案是「近 30 天」而不是「自定义 … 共 30 天」）。
      if(dpOpen) closeDp();
      if(modalOpen && todayPrev && !isDefault30Prev(todayPrev)){
        closeDaily();
        return;
      }
      var wasDay=modalOpen;
      if(modalOpen) exitDay();
      var need=wasDay || !!state.range || state.days!==30;
      state.range=null; state.days=30; detailCache={}; setDayOn('range');
      if(need) draw();
      return;
    }
    if(dpOpen) closeDp();
    // 「当日」= 就地换成当日视图（不是弹窗）：顶栏保留，主视觉直接换成当日九格；
    // 点「区间」就按正常区间切回总览。
    var tday=dk(new Date());
    if(modalOpen && DAYSTATE.day===tday) return;
    if(!modalOpen && !todayPrev) todayPrev={days:state.days, range:state.range, A:A};
    setDayOn('1');
    state.days=1;
    state.range=null;
    detailCache={};
    modalOpen=true; document.body.classList.add('view-day'); modal.classList.add('on'); fitCanvas();
    draw().then(function(){ DAYSTATE.day=tday; openDaily(); });
  });
});
// 皮肤系统（2026-12-21）：两套 —— 浅色=便当格（方案5）/ 深色=暗玻璃（方案2，第二十六版起默认）。
// 顶栏「浅色 / 深色」两段 tab 直接切换；选择记在 localStorage 'gw-skin'，下次打开保持。
// data-theme 同步（浅→light，深→dark），让 _shared.css 的零件跟随。
var SKINS=[['sg-bento','浅色','light'],['sg-dark','深色','dark']];
// 第二十三版：皮肤切换由两段 tab 改成第一行 4 枚圆形 icon 里的「颜色切换」一枚，点一下浅/深互切
var skinBtn=document.getElementById('skinBtn');
function skinNow(){ try{return document.documentElement.getAttribute('data-skin')==='sg-dark'?'sg-dark':'sg-bento';}catch(e){return 'sg-dark';} }
function applySkin(id){
  var hit=SKINS.filter(function(s){return s[0]===id})[0]||SKINS[1];
  var root=document.documentElement;
  root.setAttribute('data-skin',hit[0]);
  root.setAttribute('data-theme',hit[2]);
  try{localStorage.setItem('gw-skin',hit[0]);}catch(e){}
  if(skinBtn){
    skinBtn.setAttribute('data-skin',hit[0]);
    skinBtn.title='当前'+hit[1]+'（点击切到'+(hit[0]==='sg-dark'?'浅色':'深色')+'，记住选择）';
    var sv=document.getElementById('skinVal');
    if(sv) sv.textContent=hit[0]==='sg-dark'?'深色，点击切到浅色':'浅色，点击切到深色';
  }
}
(function(){
  var saved=''; try{saved=localStorage.getItem('gw-skin')||''}catch(e){}
  // 第二十六版：默认深色 —— 没有记录（或旧六皮肤残留值）时用深色；手动切过浅色则记住浅色
  if(saved!=='sg-dark'&&saved!=='sg-bento') saved='sg-dark';
  applySkin(saved);
  if(!skinBtn) return;
  skinBtn.addEventListener('click',function(){
    applySkin(skinNow()==='sg-dark'?'sg-bento':'sg-dark');
  });
})();

// 顶栏缩放档位（第十四版：单按钮循环 1× → 1.25× → 1.5× → 1×），仍记在 localStorage 'gw-zoom'。
// 第二十三版：按钮由文字改成圆形 icon（显示大小），当前档位显示在 hover 标注的小字里（#zoomVal）。
var zoomBtn=document.getElementById('zoomBtn');
function zoomLabel(z){ return z===1?'1×':(z===1.25?'1.25×':'1.5×'); }
function syncZoomBtn(){
  if(!zoomBtn) return;
  zoomBtn.setAttribute('data-z',String(zoomZ));
  var i=ZOOM.indexOf(zoomZ), nx=ZOOM[(i+1)%ZOOM.length];
  var zv=document.getElementById('zoomVal'); if(zv) zv.textContent='当前 '+zoomLabel(zoomZ)+'，点击切到 '+zoomLabel(nx);
  zoomBtn.title='当前缩放 '+zoomLabel(zoomZ)+'（点击切到 '+zoomLabel(nx)+'；窗口放不下时自动缩到能容纳的最大值）';
}
function applyZoom(z){
  if(ZOOM.indexOf(z)<0) z=1;
  zoomZ=z;
  try{localStorage.setItem('gw-zoom',String(z));}catch(e){}
  syncZoomBtn();
  fitCanvas();
  if(A) renderAll();   // 只重画不重取数：缩放改的是画布大小，数据没变
}
(function(){
  syncZoomBtn();
  if(zoomBtn) zoomBtn.addEventListener('click',function(){
    var i=ZOOM.indexOf(zoomZ);
    applyZoom(ZOOM[(i+1)%ZOOM.length]);
  });
})();

// 第十四版：顶栏右下角的「地址 · 版本」小字已删（A1）；版本号仍挂在 window 上供排查/断言用。
var PAGE_VER='1229b';
try{ window.__PAGE_VER__=PAGE_VER; }catch(e){}

// P3-4：离线快照的「不支持」说明（各置灰控件共用一句；第二十六版起改为临时浮出的 .snap-tip 胶囊，6 秒后收）
var SNAP_OFF_MSG='离线快照只烘了 当天 / 7 天 / 30 天 三档：当日页、拆开看、同步、设置都要连服务（http://127.0.0.1:3081/）才能用。';
var snapTipEl=null, snapTipTimer=null;
function snapExplain(){
  if(!snapTipEl){
    snapTipEl=document.createElement('div'); snapTipEl.className='snap-tip'; snapTipEl.textContent=SNAP_OFF_MSG;
    document.body.appendChild(snapTipEl);
  }
  snapTipEl.classList.add('on');
  clearTimeout(snapTipTimer); snapTipTimer=setTimeout(function(){ snapTipEl.classList.remove('on'); },6000);
}
// 置灰一个控件（只做视觉 + aria，不设 disabled：要让点击冒到 document 捕获阶段弹出说明）
function snapBlocked(el, why){
  if(!el||!SNAP_MODE) return;
  el.classList.add('is-off');
  el.title=SNAP_OFF_MSG;
  el.setAttribute('aria-disabled','true');
  if(why) el.setAttribute('data-snap-off',why);
}
// 离线快照：把所有「连服务才能用」的控件置灰（当日 / 拆开看 / 同步 / 设置 / 自定义区间与 60 天档），
// 点任何一个都在捕获阶段拦下并弹同一句说明（不跳报错页、不进半截视图）。
function initSnapMode(){
  if(!SNAP_MODE) return;
  document.documentElement.setAttribute('data-snap','1');
  snapBlocked(document.querySelector('#dayPick [data-d="1"]'),'day');
  snapBlocked(document.getElementById('b5More'),'more');
  snapBlocked(document.getElementById('syncBtn'),'sync');
  snapBlocked(document.getElementById('setBtn'),'set');
  var hc=document.getElementById('heroCard'); if(hc){ hc.classList.add('snap-off'); snapBlocked(hc,'day'); }
  document.querySelectorAll('#dpPresets button').forEach(function(b){
    var n=+b.getAttribute('data-n');
    if(n!==7&&n!==30) snapBlocked(b,'range');
  });
  var dpA=document.getElementById('dpA'), dpB=document.getElementById('dpB');
  if(dpA) dpA.disabled=true; if(dpB) dpB.disabled=true;
  // 滑块禁用、60 天档置灰；「确认」保留可用——7/30 两档预设仍能应用
}
document.addEventListener('click',function(e){
  if(!SNAP_MODE) return;
  var t=e.target, el=t&&t.closest?t.closest('.is-off,[data-snap-off]'):null;
  if(!el) return;
  e.preventDefault(); e.stopPropagation();
  snapExplain();
},true);

var pending=false;
// ── 手动同步：跑一次增量录入（WorkBuddy 的 jsonl → 库），再重拉 ──
var syncBtn=document.getElementById('syncBtn');
syncBtn.addEventListener('click',async function(){
  if(syncBtn.disabled)return;
  syncBtn.disabled=true;
  syncBtn.classList.add('busy');
  try{
    var r=await fetch(API+'/api/sync',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
    var j=await r.json();
    if(!r.ok||j.ok===false)throw new Error(j.error||('HTTP '+r.status));
    if(j.busy||j.running)return;
    detailCache={};
    await draw();
  }catch(e){
  }finally{
    syncBtn.disabled=false;
    syncBtn.classList.remove('busy');
  }
});

// ── 设置：扫描路径 ───────────────────────────────────────
var setBtn=document.getElementById('setBtn'), setModal=document.getElementById('setModal'),
    setScrim=document.getElementById('setScrim'), setBody=document.getElementById('setBody'),
    setMsgEl=document.getElementById('setMsg'), setOpen=false;
var setState={catalog:[],scanPaths:{},scanners:[],syncEveryMin:180,discover:null,busy:false,addingFor:null};

function setMsg(t,kind){setMsgEl.textContent=t||'';setMsgEl.className='msg'+(kind?' '+kind:'');}
function openSet(){
  setOpen=true; setModal.classList.add('on'); setScrim.classList.add('on');
  setMsg(''); setState.discover=null;
  setBody.innerHTML='<div class="dnote">读取设置中…</div>';
  fetch(API+'/api/settings').then(function(r){return r.json()}).then(function(j){
    if(!j||!j.ok)throw new Error((j&&j.error)||'读取失败');
    setState.catalog=j.catalog||[]; setState.scanPaths=j.scanPaths||{}; setState.scanners=j.scanners||[];
    setState.syncEveryMin=(typeof j.syncEveryMin==='number')?j.syncEveryMin:180;
    renderSet();
  }).catch(function(e){ setBody.innerHTML='<div class="dnote" style="color:var(--red)">读取设置失败：'+esc(e.message)+'</div>'; });
}
function closeSet(){ setOpen=false; setModal.classList.remove('on'); setScrim.classList.remove('on'); }

function renderSet(){
  var html='';
  html+='<div class="set-sec" style="margin-top:4px">自动探测</div>';
  html+='<div class="dnote" style="margin:0 0 8px">检查 6 类来源的 7 个默认目录在不在、有没有文件（不做全盘扫描）。</div>';
  html+='<div style="display:flex;align-items:center;gap:10px;margin-bottom:10px">'
    +'<button class="btn sm" id="dscBtn">检查本机已知来源</button>'
    +'<span class="msg" id="dscMsg"></span></div>'
    +'<div id="dscBox"></div>';
  html+='<div class="set-sec">自动同步</div>';
  html+='<div class="set-src" style="margin-bottom:0">'
    +'<div class="set-path" style="margin-bottom:4px"><input type="number" id="setEvery" min="0" max="10080" step="1" value="'+esc(String(setState.syncEveryMin))+'" style="max-width:110px">'
    +'<span style="font-size:11.5px;color:var(--faint)">分钟一次</span></div>'
    +'<div class="dnote" style="margin:0">默认 180（3 小时）；0 = 关闭。改完保存即生效，服务会按新间隔重新计时。</div></div>';
  html+='<div class="set-sec">扫描来源</div>';
  setState.catalog.forEach(function(c){
    var on = setState.scanners.indexOf(c.id)>=0;
    var paths = setState.scanPaths[c.id] || [];
    html+='<div class="set-src'+(on?'':' off')+'" data-id="'+c.id+'">'
      +'<div class="set-h"><input type="checkbox" class="set-cb" data-en="'+c.id+'"'+(on?' checked':'')+'>'
      +'<span class="set-name">'+esc(c.name)+'</span>'+(c.verified===false?'<span class="dsc-tag warn">未验证</span>':'')+'<span class="set-note">'+esc(c.note||'')+'</span></div>'
      +'<div class="set-paths" data-paths="'+c.id+'">';
    var list = paths.length?paths:[''];
    list.forEach(function(p){
      html+='<div class="set-path"><input type="text" data-p="'+c.id+'" placeholder="默认：'+esc(c.defaults.join(' ; '))+'" value="'+esc(p)+'">'
        +'<button class="rm" title="删除这一行" data-rm="'+c.id+'">×</button></div>';
    });
    html+='</div><button class="btn sm set-add" data-add="'+c.id+'">+ 添加路径</button></div>';
  });
  setBody.innerHTML=html;
  bindSet();
}
function collectSet(){
  var sp={};
  setState.catalog.forEach(function(c){
    var vals=[];
    document.querySelectorAll('input[data-p="'+c.id+'"]').forEach(function(inp){
      var v=inp.value.trim(); if(v && vals.indexOf(v)<0) vals.push(v);
    });
    if(vals.length) sp[c.id]=vals;
  });
  var sc=[];
  document.querySelectorAll('input[data-en]').forEach(function(x){ if(x.checked) sc.push(x.getAttribute('data-en')); });
  var body={scanPaths:sp, scanners:sc};
  var ev=document.getElementById('setEvery');
  if(ev){ var n=Number(ev.value); if(isFinite(n) && n>=0) body.syncEveryMin=Math.round(n); }
  return body;
}
function bindSet(){
  var dscBtn=document.getElementById('dscBtn');
  if(dscBtn) dscBtn.addEventListener('click',doDiscover);
  document.querySelectorAll('[data-add]').forEach(function(b){
    b.addEventListener('click',function(){
      var id=b.getAttribute('data-add');
      var box=document.querySelector('[data-paths="'+id+'"]');
      var c=setState.catalog.filter(function(x){return x.id===id})[0];
      var div=document.createElement('div'); div.className='set-path';
      div.innerHTML='<input type="text" data-p="'+id+'" placeholder="默认：'+esc((c&&c.defaults||[]).join(' ; '))+'">'
        +'<button class="rm" title="删除这一行" data-rm="'+id+'">×</button>';
      box.appendChild(div);
      div.querySelector('.rm').addEventListener('click',function(){ div.remove(); });
      div.querySelector('input').focus();
    });
  });
  document.querySelectorAll('[data-rm]').forEach(function(b){
    b.addEventListener('click',function(){
      var id=b.getAttribute('data-rm');
      var rows=document.querySelectorAll('[data-paths="'+id+'"] .set-path');
      if(rows.length<=1){ rows[0].querySelector('input').value=''; }
      else b.closest('.set-path').remove();
    });
  });
  document.querySelectorAll('input[data-en]').forEach(function(x){
    x.addEventListener('change',function(){
      x.closest('.set-src').classList.toggle('off',!x.checked);
    });
  });
}
function doDiscover(){
  var btn=document.getElementById('dscBtn'), msg=document.getElementById('dscMsg'), box=document.getElementById('dscBox');
  if(btn.disabled)return;
  btn.disabled=true; btn.innerHTML='<span class="spin">↻</span>检查中';
  msg.textContent='正在检查已知来源的默认路径…'; msg.className='msg';
  box.innerHTML='';
  fetch(API+'/api/discover',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).then(function(r){return r.json()}).then(function(j){
    if(!j||!j.ok)throw new Error((j&&j.error)||'检查失败');
    setState.discover=j;
    msg.textContent='检查完 · 用时 '+(j.elapsedMs/1000).toFixed(1)+'s';
    renderDiscover(j);
  }).catch(function(e){
    msg.textContent=(e.message==='Failed to fetch'?'请求失败（确认服务还在运行）':'检查失败：'+e.message); msg.className='msg err';
  }).finally(function(){
    btn.disabled=false; btn.textContent='检查本机已知来源';
  });
}
function renderDiscover(j){
  var box=document.getElementById('dscBox');
  var html='';
  // 只展示「已适配的 6 个来源的默认路径是否存在、里面有没有文件」——不做全盘探测，
  // 也不对未适配的目录许诺「加入来源」（没有扫描器收，点了只会是死路）。
  var known=(j.known||[]).filter(function(k){return k.exists});
  if(!known.length){
    box.innerHTML='<div class="dnote">没找到已知来源的默认目录。可以点「+ 添加路径」手动填实际存放位置；也可以参考 config.example.json 里的 demo 配置用示例数据体验。</div>';
    return;
  }
  known.forEach(function(k){
    var c=setState.catalog.filter(function(c2){return c2.id===k.id})[0];
    var on=setState.scanners.indexOf(k.id)>=0;
    // P3-5（U-07）：绿标按「这个来源出过数」（库内现有行数 > 0）判定，不再按「目录里有文件」；
    // 有文件但 0 行的来源标「未出数」，别让人以为它已经在出数。
    var hasRows=typeof k.rows==='number' ? k.rows>0 : false;
    html+='<div class="dsc-item"><div class="dsc-main"><div class="dsc-p">'+esc(k.abs||k.path)+'</div>'
      +'<div class="dsc-m"><b>'+esc(k.name)+'</b><span>目录存在</span><span>'+k.files+' 个文件</span>'
      +(hasRows?'<span class="dsc-tag">已出数</span><span>'+nf(k.rows)+' 条</span>':'<span class="dsc-tag warn">未出数</span>')
      +(c&&c.verified===false?'<span class="dsc-tag warn">未验证</span>':'')
      +'</div>'
      // A-08：配置里给这个来源配了自定义路径时，实际扫的不是这个默认目录 → 明说，别让人以为在扫它
      +(k.overridden?'<div class="dsc-m" style="margin-top:4px"><span>正在扫的目录：</span><span>'+esc((k.effective||[]).join('、'))+'</span></div>':'')
      +'</div></div>';
  });
  box.innerHTML=html;
}

document.getElementById('setBtn').addEventListener('click',openSet);
document.getElementById('setClose').addEventListener('click',closeSet);
document.getElementById('setCancel').addEventListener('click',closeSet);
setScrim.addEventListener('click',closeSet);
document.getElementById('setSave').addEventListener('click',async function(){
  if(setState.busy)return;
  var body=collectSet();
  if(!body.scanners.length){ setMsg('至少要启用一个来源','err'); return; }
  setState.busy=true; setMsg('检查变更…');
  // P0-1：停用来源会连历史行一起清掉（不可恢复），保存前先 dry-run 看会删多少并让用户确认
  try{
    var dr=await fetch(API+'/api/settings',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.assign({dryRun:true},body))});
    var dj=await dr.json();
    var pg=(dj&&dj.purge)||[];
    if(pg.length){
      var tr=0; pg.forEach(function(x){tr+=x.rows||0;});
      var names=pg.map(function(x){return esc(x.src);}).join('、');
      if(!window.confirm('停用来源 '+names+' 将删除 '+tr+' 行历史用量（不可恢复），并清除对应扫描状态。\n\n继续？')){
        setState.busy=false; setMsg('已取消（未保存）'); return;
      }
    }
  }catch(e){ /* dry-run 失败不拦：真保存时会再校验一次 */ }
  setMsg('保存中…');
  try{
    var r=await fetch(API+'/api/settings',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    var j=await r.json();
    if(!j||!j.ok)throw new Error((j&&j.error)||('HTTP '+r.status));
    setState.scanPaths=j.scanPaths||{}; setState.scanners=j.scanners||[];
    if(typeof j.syncEveryMin==='number') setState.syncEveryMin=j.syncEveryMin;
    if(j.warnings&&j.warnings.length) setMsg('已保存（有提醒：'+j.warnings.join('；')+'）');
    else setMsg('已保存，正在按新路径同步…');
    // 保存后自动同步一次（用户确认的行为）
    try{
      var sr=await fetch(API+'/api/sync',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
      var sj=await sr.json();
      if(sj&&sj.busy){ setMsg('设置已保存（已有同步在跑，约 10 秒；完成后请再点一次「同步」）'); }
      else if(sj&&sj.ok&&sj.ok!==false){
        detailCache={};
        await loadMeta();
        await draw();
        setMsg('已保存并同步：重读 '+(sj.totalAdded==null?'?':nf(sj.totalAdded))+' 条 · 新增 '+(sj.netAdded==null?'?':nf(sj.netAdded))+' 条 · '+(sj.ms/1000).toFixed(1)+'s','ok');
      }else if(sj&&sj.partial){
        detailCache={};
        await loadMeta();
        await draw();
        setMsg('设置已保存；同步部分失败：重读 '+(sj.totalAdded==null?'?':nf(sj.totalAdded))+' 条 · 新增 '+(sj.netAdded==null?'?':nf(sj.netAdded))+' 条，失败来源 '+sj.failed+' 个（详见日志）','err');
      }else{
        setMsg('设置已保存；同步未成功：'+(sj&&sj.error||'未知'),'err');
      }
    }catch(e2){
      setMsg('设置已保存；同步失败：'+e2.message,'err');
    }
  }catch(e){
    setMsg('保存失败：'+e.message,'err');
  }finally{
    setState.busy=false;
  }
});
document.addEventListener('keydown',function(e){
  if(e.key==='Escape' && setOpen) closeSet();
});

var rt=null;
window.addEventListener('resize',function(){fitCanvas();clearTimeout(rt);rt=setTimeout(function(){if(A)draw()},150);});

(async function(){
  // 从打开页面到第一屏数字出来之间也要有进度条，否则那半秒是纯白
  setLoading(true);
  try{
    await loadMeta();
    await fetch(API+'/api/config').then(function(r){return r.json()}).then(function(j){CONF=j}).catch(function(){});
    syncDateBounds();
    initSnapMode();
    await draw();
    // 后端在吐这个页面的同时发现数据放久了，会自己去补一次同步，并注入 __GW_AUTOSYNC__。
    // 页面不等它（等就得白屏好几秒），所以第一屏是补之前的数；补完之后自己重画两遍：
    // 4 秒那次是常态（抽取约 2~3 秒），12 秒那次兜底——万一第一次正撞上同步还没收尾。
    if(window.__GW_AUTOSYNC__){
      setTimeout(function(){detailCache={};draw();},4000);
      setTimeout(function(){detailCache={};draw();},12000);
    }
    try{
      var op=new URLSearchParams(location.search).get('open');
      if(op){state.hi=op;renderModels();openDrawer(op);}
    }catch(e){}
  }catch(e){
    var rt0=document.getElementById('rangeTxt');
    if(rt0)rt0.textContent='初始化失败：'+((e&&e.message)||'未知错误');
  }finally{
    setLoading(false);   // draw() 正常收尾时这句是空操作，异常路径靠它兜住
  }
})();
})();
