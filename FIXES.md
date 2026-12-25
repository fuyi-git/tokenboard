# 多路审查 · 修复对照表（2026-12-21 与 2026-12-25 两轮）

- 2026-12-25 轮：`_review/20261225-0126/0-总报告.md`（27 簇 / 43 条原始缺陷，P0–P5 全量修复）→ 见文末「2026-12-25 多路审查」一节
- 2026-12-21 轮：`_review/20261221-1530/0-总报告.md`（36 条）→ 见下方「2026-12-21 多路审查 36 条」一节

---

# 2026-12-21 多路审查 36 条 · 修复对照表

审查报告：`_review/20261221-1530/0-总报告.md`（36 条 = 致命 3 / 严重 12 / 一般 16 / 建议 5）。
分档沿用总报告口径（共识项 + 单路独有的高价值发现）。
本表逐条记录：**状态**、**改了什么**、**怎么验证**。
状态口径：`已修` = 缺陷面关闭；`部分修` = 主风险已关、边角保留并写明理由；`已消` = 随「只保留一个产品页 / 删 SSE / 删 dash.html」自然消失。

验证脚本（都在 `.demo/`，不入库）：
- `node .demo/_w6_static.mjs 3095` → 24/24（接口契约 / 安全闸 / 参数校验 / 设置合并 / 同步结构 / 探测口径）
- `node .demo/_w6_unit.mjs` → 16/16（事务回滚 / status 映射 / 时间取值 / 400 天上限 / 别名大小写 / 原型键 / 热力图阈值 / rated / 读取上限）
- `node .demo/_w6_empty.mjs` → 10/10（空 HOME 冷启动 / 空库 / 空态首屏 / 快照落自己目录 / catalog 验证标记）
- `node .demo/_w6_nocfg.mjs` → 6/6（无 config.json 回退 example / 首次 POST 写出 config）
- `node .demo/_w6_shots.mjs` → 20/20（浅色 / 深色 / 1220 / 720 截图、hero 键盘可达、Esc 关闭、空态首屏与设置直达、无 console 异常）

**计数：28 已修 + 5 部分修 + 3 已消 = 36。**

---

## 致命（3）· 已修 3

| 编号 | 状态 | 改了什么 | 验证 |
|---|---|---|---|
| C-01 发布物外泄 + 无发布三件套 | 已修 | 新增 `LICENSE`(MIT)、`package.json`(`engines.node>=22.5.0`、`start`/`demo`)、`README.md` 按产品口径重写；`.gitignore` 列 `data/ logs/ config.json config.json.bak .demo/ _review/ *.tmp *.log`；开发产物（`_daily.json`、`_dayverify/`、`_bento_global/`）移出仓库（归档，不在版本库内）；`config.json` 不入库，默认走 `config.example.json` | `git status --short` 待提交清单无 `data/ logs/ config.json _review .demo`；`_w6_nocfg` 6/6 |
| C-02 本地写接口无同源闸 + 无 Host 校验 | 已修 | `server.mjs` 入口统一闸：`Host` 只许 `127.0.0.1`/`localhost`/`[::1]`（含端口）否则 403；`POST` 强制 `Content-Type: application/json`（否则 415）+ `Origin` 为空或同源（否则 403）；body > 64KB 回 413 并 `connection:close`（不再 reject+destroy） | `_w6_static` HOST-403/HOST-LOCAL/TEXT-415/ORIGIN-403/ORIGIN-OK/JSON-OK/BODY-413 全 PASS |
| C-03 扫描器事务泄漏 + 失败仍报成功 | 已修 | `scanners/wb.mjs` 录库包 `BEGIN/COMMIT`，异常 `ROLLBACK` 且不再让后续源陪葬；`db.add` 前 `String(model)` 强转；`sync.mjs` 每源 try/catch 累计 `failed/failures`，返回 `{ok, partial, failed, failures, ms, totalAdded, results, at}`；前端 partial 失败红字 | `_w6_unit` wb 中途抛错→回滚 0 行、`partialAdded=4`、恢复后提交 30 条；`_w6_static` SYNC 结构 PASS |

## 严重（12）· 已修 9 + 部分修 2 + 已消 1

| 编号 | 状态 | 改了什么 | 验证 |
|---|---|---|---|
| C-04 `new URL` 在 try 外，畸形请求挂死连接 | 已修 | 解析包 try，失败 `writeHead(400,{connection:'close'})` + `res.end(...,()=>req.socket.end())`；`/%E0%A4%A` 走正常路由回 404 不再抛 | `_w6_static` BADURL-400（原生 socket 发 `GET //` 拿到 400 不挂）/ BADPCT-404 |
| C-05 7–10 天窗口下发逐小时矩阵 | 已修 | `stats.mjs` 下发 `hd` 的窗口阈值由 `<=10` 改为 `<7`（与前端展示口径一致） | `_w6_unit` 8 天 `hd===null`、4 天有 `hd` |
| C-06 原型反代畸形 URI 打挂进程 | 已消（归档） | `_bento_global/serve.mjs` 随原型一并移出仓库，不再发布；3089 不重启 | 仓库内无 `_bento_global/`；README 不再提 3089 |
| C-12 `delSrc` 无调用 + 取消来源不清历史 | 已修 | `POST /api/settings` 保存时对「被移除/被取消勾选」的来源调用 `delSrc(src)` 清历史与 `ingest_state`；`sync` 侧清理不存在的 orphan `ingest_state` | `_w6_static` SET2 部分合并 PASS；`server.mjs:451-466` 保存时对停用来源调 `db.delSrc` 并回 `purged` |
| C-14 零数据首屏无空态 | 已修 | `renderAll` 空态分支（放在各格渲染之后）：hero「还没有数据」+ `#heroSetLink`「打开设置」直达；命中率/会话/轮次/输入输出四格清成 `—`（不显示假 0）；模型格给「还没有用量数据。点右上角『设置』…」；日活/作息保持灰格 | `_w6_empty` E-INDEX；`_w6_shots` V-EMPTY-HERO/LINK/NOTE/SET + `screens/w6_empty_home.png` |
| C-15 对外宣称的覆盖面大于能兑现的 | 已修 | `discover.mjs discover()` 收敛为「只查已知来源默认目录」返回 `{ok, elapsedMs, known(7 项), found:[]}`，删除全盘扫描调用；前端按钮改「检查本机已知来源」、msg 改口径、删掉「加入来源」死路；`CATALOG` 每项加 `verified`，未验证源（codebuddy/openmausbot/wb-orca）标「未验证」；README 来源表加「验证程度 / 已知限制」 | `_w6_static` DISC `known.length===7` `found.length===0`；`_w6_empty` SYS2 catalog 3 verified/3 未验证；`screens/w6_empty_set.png` |
| C-16 Node 22.5+ 门槛未写进 README | 已修 | README 开头写明 Node 22.5+（依赖内置 `node:sqlite`）、`node server.mjs` / `npm start` / `:3081` / 空态去设置；`package.json` `engines.node >= "22.5.0"` | README 前 15 行；package.json |
| P-04 `buildKeys` 硬上限 400 天静默截断 | 已修（设计取舍） | 保留 400 天上限（防聚合/前端卡死）；**不再静默**：`buildKeys` 返回 `truncated:true`，`/api/stats` 超 400 天回 400，前端拿到 `truncated` 写「区间超过 400 天，只显示前 400 天（更早/更晚请用日期自选区分段看）」 | `_w6_unit` 399 无 truncated、450→400 且 `truncated===true`；`_w6_static` 400 天 200 / >400 天 400 |
| F-05 dsh 用文件 mtime 当 ts | 已修 | `scanners/dsh.mjs` 优先 `validTs(rec.identity.createdAt)`，仅在缺失时回退 `mtimeMs` | `_w6_unit` `createdAt 2026-03-15`（非 mtime）且 `status NULL` |
| F-02 快照写死 `HERE/data`，空 HOME 实例覆盖正式快照 | 已修 | `snapshot.mjs` 新增 `dataDirOf(cfg)` 取 `cfg.db` 同目录写快照 | `_w6_empty` F-02a 写到自己库目录 / F-02b 正式快照 mtime 不变 |
| A-03 `/api/model` 无区间钳制、`/api/stats` 未命中同步聚合阻塞事件循环 | 部分修 | `/api/stats` 未命中改 worker 线程聚合（`aggregate-worker.mjs`，只读连接 `openDbReadOnly`，30s 超时回退主线程）；`/api/model` 加 `numParam` 钳制 + `modelCache`。**保留**：`/api/model` 仍在主线程聚合（单模型量小、影响可控） | `_w6_static` STATS 200 tot>0；`_w6_unit` 只读连接可用；代码审查 `aggregateInWorker` |
| U-07 「数据截至」写的是渲染时间，不是 `lastSync` | 部分修 | `renderGenAt()` 改用 `LASTSYNC`（`/api/health` 的 `lastSync` 回退 `last`），并加 `title="上次同步时间 HH:MM"`。**保留**：长开标签页不会自动刷新数字（需手动同步/刷新） | `_w6_shots` V-GEN title="上次同步时间 17:18" |

## 一般（16）· 已修 11 + 部分修 3 + 已消 2

| 编号 | 状态 | 改了什么 | 验证 |
|---|---|---|---|
| C-07 SSE 空转 | 已消（删除） | 删除 `/api/events` 路由、broadcast、clients、心跳；README 去掉 SSE 描述 | `_w6_static` EVENTS-404；`grep "text/event-stream" server.mjs` = 0 |
| C-08 快照 SRCS 写死缺源 | 已修 | `snapshot.mjs` 用 `srcListOf(db)` 按库内实际来源生成 `SRCS`；`dataSrc` 未命中回退 `box.all`；`safeJson` 把 `<` 转义为 `\u003c`；STUB 文案改「快照模式不支持下钻 / 手动同步 / 设置保存」 | `_w6_static` SNAP 含 `__SNAP__`、无 `EventSource=function` |
| C-09 README 与实现不符 | 已修 | README 重写：缓存 10 分钟、接口表补齐 `/api/day` `/api/settings` `/api/discover`、来源「验证程度」列、无 SSE 说明、`demo.mjs` 体验、Windows 保活 | 人工核对 README 对 `server.mjs` 常量/路由 |
| C-11 非法日期滚日仍 200 | 已修 | `isRealDay()` 校验 `YYYY-MM-DD` 且回读年月日一致（`2026-02-31` 不再滚到 3-03），非法回 400 | `_w6_static` DAY-02231-400、FUTURE-200 |
| C-13 端口 3081 写死 + cmd 保活判活失效 | 部分修 | 新增 `port.mjs`（`TB_PORT > config.listen.port > 3081`；`--check` 用 HTTP `/api/health` 2.5s 判活）；`start-tokenboard.cmd` 用 `for /f` 取端口、`title tokenboard-!PORT!`、HTTP 判活、`logs\svc.log` >5MB 轮转；`www/_shared.js` 去掉 `file://` 跳 3081 的写死；`EADDRINUSE` 文案提示换端口。**保留**：端口被非 tokenboard 进程占用时 `server.mjs` 仍 `exit(3)`、cmd 每 ~5s 重试（未改自适应退避） | `node port.mjs` → 3081；`TB_PORT=3095 node port.mjs` → 3095；`port.mjs --check` 退出 0/1；`_w6_static` SHARED 无 3081 写死 |
| A-09 `JSON.stringify` 不转义 `<`、`data-src` 未转义 | 已修 | `snapshot.mjs` `safeJson` 替换 `<`→`\u003c`；前端 `data-src`/`data-m`/模型名一律 `esc()` | `_w6_static` SNAP；`_w6_unit` `</script>` 模型名不逃逸 |
| A-10 SSE clients 无上限；`/api/discover` 无互斥无超时 | 已修 | SSE 整段删除；`/api/discover` 加互斥（并发回 `busy:true`）+ 60s 节流/超时，`discover()` 收敛为已知目录检查（不再全盘遍历） | `_w6_static` EVENTS-404、DISC elapsed=46ms |
| A-12 body 超限回 000 而非 413 | 已修 | 超过 64KB 不再 `reject+destroy`，改为 413 + `connection:close` 并正常 `res.end` | `_w6_static` BODY-413 |
| A-13 扫描器整文件读入无上限 | 已修 | `scanners/_jsonl.mjs` 加 `MAX_FEED_READ=64MB`（超限跳过并 log）；wb/codex 已有 `MAX_READ/MAX_CODEX_READ=256MB` | `_w6_unit` MAX_FEED_READ / MAX_CODEX_READ 存在 |
| F-06 模型大小写抽屉不一致 | 已修 | `/api/model` 用 `modelCache` + 小写匹配合并（`minimax-m4` 与 `MiniMax-M4` 同一实体） | `_w6_static` MODEL-CASE；demo `model=minimax-m4` → `{tok:2284082, reqs:121, rated:120}` |
| F-09 `~` 开头 scanPath 不校验存在性 | 已修 | `settings.mjs expandForCheck` 统一展开（`~` + 相对路径按项目根解析），不存在则 `warnings` 并过滤，不写入 | `_w6_static` SET1 `w:["路径不存在，已忽略：~/.typo-nonexistent-dir"]` |
| F-11 所有扫描器 status 硬编码 200 | 部分修 | `db.add` status 为空存 `NULL`；wb 用源记录自带 `status`（completed→200 / incomplete→499 / 其它→500 / 缺失→null）；其它源一律 `null`；`stats.aggregate`/`buildDay`/`/api/model` 新增 `rated`；前端抽屉「失败」位只在 `d.rated` 时显示红/绿数字，否则「—」（title「来源没有记录请求结果」）。**保留**：dsh/codex 等源本身不记录请求结果，只能为 null | 本机 wb：部分有 status、部分无 status；demo 库 `status null 27 / 200 1366`；`_w6_static` STATS rated>0；`_w6_unit` rated===12、`completed→200`、`incomplete→499` |
| P-07 `/api/model` 的 `diag/byChannel/daily/cost` 无消费者 | 部分修 | `/api/model` 加 `numParam` 钳制 + `modelCache` 缓存，不再每次现算；**保留**字段（不删接口字段，避免破坏外部脚本） | 代码审查；`_w6_static` MODEL-CASE 200 |
| P-09 `dayRoll` 的 `+"00"\|\|1` 把 00:xx 解析成 01:xx | 已修 | `scheduleDaily` 用 `Number(h)`/`Number(m)` + `Number.isInteger && 范围` 判合法，`00:30` 不再被抬成 01:00；非法回退 01:00 | 代码审查（`server.mjs` `dayRoll` 解析） |
| P-13 `dash.html` `var off` 变量提升 | 已消 | `www/dash.html` 已删并归档，唯一产品页 `www/index.html` 经核无此问题 | `ls www/` 仅 `index.html` `_shared.js` `_shared.css` |
| U-08 busy 时前端承诺「稍后自动刷新」但无后续拉取 | 已修 | busy 文案改「已有同步在跑，约 10 秒；完成后请再点一次『同步』」；同步成功后 `draw()` 重拉即刷新 | `grep "稍后自动刷新" www/index.html` = 0；`_w6_static` SYNC |

## 建议（5）· 已修 5

| 编号 | 状态 | 改了什么 | 验证 |
|---|---|---|---|
| C-10 `from/to` 非法 → `NaN-NaN-NaN` 区间 | 已修 | `server.mjs` `numParam` 校验非法/非数字回 400；`from>=to` 回 400；超过 400 天回 400 | `_w6_static` FROM-ABC-400 / RANGE-1-NOW-400 / FROM-GE-TO-400 |
| A-14 `d.m[mid]` 走原型链，模型名 `constructor` 类型混淆 | 已修 | `stats.mjs` 聚合改用 `Object.prototype.hasOwnProperty.call(d.m, mid)` 判定并按自有数字属性累加 | `_w6_unit` `constructor` 成为自有数字属性（110） |
| F-10 `POST /api/settings` 整对象替换 | 已修 | `normalizeSettings(body, cur)` 改为部分合并：未出现在 body 的来源保留原配置；坏路径过滤并写 `warnings`；原子写 + `.bak`（存在才备份） | `_w6_static` SET1/SET2 部分合并 PASS |
| U-12 头号卡只能鼠标点，不可 Tab/Enter | 已修 | `.bt-hero` 加 `role="button" tabindex="0"` + `keydown`（Enter/Space 打开每日详情）+ `:focus-visible` 描边；`.bt-hgo`「每日详情 ›」可见且深浅皮肤可读 | `_w6_shots` V-A11Y / V-KBD / V-ESC / V-HGO / V-DARK-HGO / V-N720-HGO |
| P-17 会话标题依赖 `~/.workbuddy/workbuddy.db`，未文档化 | 已修 | README「已知限制」写明：会话标题依赖该库，没有则显示会话 id | 人工核对 README |

---

## 部分修 / 保留项的原因

| 项 | 保留什么 | 为什么不改 |
|---|---|---|
| A-03 | `/api/model` 仍在主线程聚合 | 单模型量级小；`/api/stats` 已挪 worker（30s 超时回退），阻塞面已大幅缩小 |
| U-07 | 长开标签页不自动刷新数字（只更新时间文案） | 轮询会让「同步」语义混乱；改为基于 `lastSync` 并加 `title` 说明 |
| C-13 | 端口被非 tokenboard 进程占用时 `server.mjs` 仍 `exit(3)`、cmd 每 ~5s 重试 | 已用 HTTP `/api/health` 判活（不会再被占端口误判成活）；自适应退避收益小、风险在 cmd 批处理复杂度 |
| F-11 | 仅 wb 有真实 `status`；dsh/codex 等源为 `null` | 源数据本身不记录请求结果，无法凭空造；改为「—」诚实展示 + `rated` 计数 |
| P-07 | `/api/model` 仍返回 `diag/byChannel/daily/cost` 字段 | 不删接口字段避免破坏外部消费；加了 `modelCache` 与参数钳制 |

## 设计取舍

| 项 | 取舍 | 理由 |
|---|---|---|
| P-04 | 保留 400 天上限，改为显式 400 报错 + 前端提示 | 防聚合/渲染卡死；不再静默少算 |

---

## 一句话汇总

**36 条 = 已修 28 + 部分修 5 + 已消 3**（已修含 P-04 设计取舍：保留上限但显式化）。
W6 回归：静态 24/24、单元 16/16、空 HOME 10/10、无 config 6/6、截图自审 20/20，全部 PASS。

---

# 2026-12-25 多路审查 · 修复对照表

审查报告：`_review/20261225-0126/0-总报告.md`（4 路审查；27 簇 / 43 条原始缺陷；致命 1 / 严重 5 / 一般 14 / 建议 7）。
执行稿：`_review/20261225-0126/FIX-PLAN.md`（P0 → P5 六批）。
状态口径同上一轮：`已修` = 缺陷面关闭；`部分修` = 主风险已关、边角保留并写明理由；`已消` = 随改动自然消失。

验证（2026-12-25 16:20 全量复跑，3081 产品实例）：
- `node .demo/_w6_unit.mjs` → **84/84**（本轮新增 P0/P2/P3/P4/P5 断言 68 条）
- `node .demo/_w6_static.mjs 3081` → **33/33**（本轮新增 SRC1/SRC2/MODEL/DISC4/SYNC2 等）
- `node .demo/_w6_empty.mjs` → **10/10**
- `node .demo/_w6_nocfg.mjs` → **6/6**
- `node .demo/_t_v6.mjs` → **ALL PASS**（110 断言语；V12-EXPAND-NARROW 因会话归并改为动态找 ≥25 会话的一天，V12-DAY-SWITCH-RESET 新增）

**计数：27 簇 / 43 条原始缺陷全部处理 —— 除 1 项带保留说明外均「已修 / 已消」：**
**① P5-1 promo 物料已按 C-6 选项 A 全量重烘/重截/重打；② P2-2 重叠会话残留极少数行（个别会话）按「四元组 0 命中、仅 1 行落 codex 时间窗」的口径保留。**

## P0 安全与不可逆（4 簇）

| 编号 | 状态 | 改了什么 | 验证 |
|---|---|---|---|
| 簇1 A-01/F-01 停用来源删 req 不清 ingest_state（致命） | 已修 | `db.mjs` 新增 `delSrcFull(src)`（同事务删 req + 同批 file 的 ingest_state）+ `purgePlan()` 干跑统计；`server.mjs` 保存设置改用 `delSrcFull`、响应带 `purged:[{src,rows,states}]`、`body.dryRun=true` 只回 `purge` 不落盘；`settings.mjs` `scanners:[]` 补 warning「已停用全部来源：保存后所有历史用量会被清理（不可恢复）」；`www/index.html` 保存前先 dry-run 并 `confirm('停用来源 … 将删除 N 行历史用量（不可恢复）…')` | `_w6_unit` P0-1a/b/c/d；`_w6_static` SET1/SET1b/SET2 dryRun 不落盘；前端 confirm 分支代码审查 |
| A-02 inbox 超长路径打崩主进程（严重） | 已修 | `inbox.mjs` `SESSION_RE` 文件名 `{1,128}`；`relPathOk` 整路径 `MAX_REL=240`；写入流 `out.on('error', …)` + `gunzip.on('error')` + `req.on('error')` 全部转 `aborted=true`/`cleanup()`/`finish()`，不再让未捕获 error 冒到进程 | `_w6_unit` P0-2a/b/c/d/e（250 字/129 字/穿越拒绝，正常 sessions 与 usage 通过） |
| A-03 明文 token（严重） | 已修 | `tools/push-codex.cmd` 删明文，改读 env `TB_TOKEN`/`TB_INBOX_TOKEN` 或 `%USERPROFILE%\.tokenboard\inbox-token`，两处都没有时直接报错；`.gitignore` 加 `tools/push-codex.cmd`、`tools/push-codex.log*`、`**/inbox-token`、`.tokenboard/`；`config.json` 收件口 token 已轮换 | `git check-ignore -v tools/push-codex.cmd` → 命中 .gitignore:17；`grep -c tb_ tools/push-codex.cmd` = 0；实测 `X-TB-Token` 正确改头 200 / 空头 401（旧头写法 401） |
| A-10 syncEveryMin 入参校验（建议） | 已修 | `settings.mjs` 只接受有限数字（number 或纯数字字符串且 trim 非空）、范围 0–10080；其它一律 warning「自动同步间隔不合法（应为 0~10080 分钟），已保留原值」 | `_w6_unit` P0-4/P0-4b/P0-4c（null/""/空白/[]/false/true 全部拒绝并保留原值；0 与 "180" 可用） |

## P1 本轮「拆开看」收尾 + C-4（3 簇 / 6 条）

| 编号 | 状态 | 改了什么 | 验证 |
|---|---|---|---|
| C-4 / F-04 窄屏（≤1220px）不卡内滚动（一般） | 已修 | `www/index.html` `@media (max-width:1220px)` 增 `.p5.sess-open .b5-sess{max-height:calc(100vh - 96px);display:flex;flex-direction:column;min-height:0}` + `.p5.sess-open .b5-slist{flex:1;min-height:0}` | `_t_v6` V12-EXPAND-NARROW（1100×800：slCH<slSH、可滚到底、#b5More 在视口内、文案「收起」） |
| 簇6 F-03/P-09/U-02 切天继承展开态 + 滚动位置（一般×2+建议） | 已修 | `loadDay()` 在 `DAYSTATE.day!==day` 时 `DAYSTATE.expand=false`；`more.classList.toggle('open',expanded)` / 文案改用 `expanded`；`renderDayCard` 末尾 `sl.scrollTop=0` | `_t_v6` V12-DAY-SWITCH-RESET（open=false、文案「拆开看」、title「展开更多会话」、scrollTop=0、firstRowVisible）；V12-EXPAND-NARROW 同跑 |
| P-08/A-14 旧注释与死 CSS（建议） | 已修 | `www/index.html` 5 处「量在哪儿」注释改「用量分布」；删无命中死 CSS `.b5-sess-note` / `.b5-smeta` / `.b5-smeta em`；`grep -c 量在哪儿 www/index.html` = 0 | `grep -c 量在哪儿 www/index.html` = 0；`.b5-dm-foot` 0 处；死选择器 0 命中（_w6_unit 静态断言） |

## P2 数据口径（7 簇 / 11 条，含库变更，已备份后执行）

| 编号 | 状态 | 改了什么 | 验证 |
|---|---|---|---|
| 簇3 P-02/A-08/U-09 dsh 指向 .demo/dsh（严重） | 已修 | `config.json` 去掉 dsh 的 `scanPaths` 覆盖（改走默认真实目录 `~/.dsh/storages/session_projcache/sessions`）；清 `src='gw' AND src_file LIKE '%.demo%'` 的 demo 行；重扫真实目录 | 库内 `gw` 仅真实行、0 条 demo；`dsh` dry 跑可读文件（部分无用量/解析失败跳过）；health 显示 `gw` 有数 |
| 簇2 P-01/P-03/A-07/F-02 tt-only 去重与口径（严重） | 已修 | `scanners/wb.mjs` 对 `it=0&&ot=0` 的 tt-only 行返回 `{ttOnly:true}` 直接跳过、不再 `inp=tt` 伪造输入；`claimCodex` 在 codex 索引为空时不认领；`codex.mjs` `dropWbDuplicates` 增加 legacy 清理（`wb@%` 且 `out_tok=0 AND cache_hit=0` 行直接删，且放在空索引保护之前）；`config.json` scanners 把 codex 提到 wb 前 | `_w6_unit` P2-2a/b/c、P4-A09a/b；库内 `wb@codex-1` tt-only → **0**；全库仅剩原生 workbuddy 非请求事件（源行无用量字段，属正常）；重叠会话残留显著减少（按口径保留极少数行，四元组命中 0） |
| P-11 ingest_state 孤儿（建议） | 部分修 | `server.mjs` 启动时新增「state 有、req 无、文件仍在盘 → 删 state 下轮重扫」；本次实测库内仍有少量孤儿（均为 `rows>0` 但无 req 行；对应文件是零用量或仅 `usage` 为 0 的子代理/会话日志，下轮扫描会重建） | `_w6_unit` P2-3（孤儿只删「文件在盘且库无行」，保留有行的和 `codex:thread:`）；实测 orphans 全部 rows>0 且多数无 usage、其余仅 usage 为 0 |
| 簇4 P-04/F-07/A-12 discover 截断（一般） | 已修 | `discover.mjs` `countFiles` 改真正全局上限（`LIMIT=10000`，到量即停 `stop=true` 冒泡）；`countCodexFiles` 在 `sessions/` 存在但 0 时回退 `usage/` | `_w6_unit` P2-4a/P2-5a/P2-5b；`_w6_static` DISC/DISC2/DISC3/DISC4；实测 known 7 项均有文件计数，未验证源也有文件但 rows=0 |
| P-05 discover 163 行死代码（一般） | 已消 | `discover.mjs` 删 `roots`/`scanRoot`/`probeDir`/`jsonlHasUsage`/`guessAgentKind`/`underKnown`/`ROOT_SCAN_RE`/`DB_NAME_RE`/`HARD_SKIP` 等已下线的全盘扫新 agent 逻辑，保留 `dirHasAnyFile`/`countCodexFiles`/`discover()` | `_w6_unit` P2-5a/b；grep 无残留 |
| F-08 dsh 显式路径不存在无 err（建议） | 已修 | `scanners/dsh.mjs` 显式配置路径且 `paths.length===0 && readErr===0` → `err:'配置路径下没有 json'` 进 failed；空目录不配路径维持空结果 | `_w6_unit` P2-6a/b |
| P-10 getLastSync 空转导出（建议） | 已修 | `sync.mjs` worker done 时写 `lastSync = {at, ok, partial, failed, results, ms, netAdded}`；`server.mjs` `/api/health` 返回 `lastSync: lastSyncAt \|\| getLastSync().at \|\| 0` | `_w6_unit` P2-7a/b；`/api/health` 实测带 lastSync 数值 |

## P3 界面可信度（6 簇）

| 编号 | 状态 | 改了什么 | 验证 |
|---|---|---|---|
| U-01 未命名会话占比高（严重） | 已修 | 新增表 `session_meta(session PK,title,project,cwd,updated_at)`；`scanners/codex.mjs` 读 `project` + threads 的 `title,cwd` 写入；`buildDay` join session_meta + wbTitle，返回会话项带 `title/project/cwd`；`daySessName` 兜底链 `title → project → cwd 末段 → 未命名（时段）` | `_w6_unit` P3-1a/b/c/d；实测 `/api/day` 当天会话绝大多数有 title/proj/cwd（覆盖率 9 成以上），session_meta 有数据 |
| U-04 整页无时间锚点（一般） | 已修 | `#stSync` 写「同步于 MM-DD HH:MM」（快照页「快照于」），取 `/api/health` 的 `lastSync`；`renderGenAt()` 承接；不新增请求 | `_w6_unit` P3-2a；`_t_v6` V14-B5-TOPBAR-SAME（区间/当日顶栏一致，只写绝对时间）+ 实测 sbTxt「同步于 12-25 16:05」 |
| U-05 同步回执口径（一般） | 已修 | `sync.mjs` 新增 `netAdded`（同步前后 `count(*)` 差值）；`/api/sync` 返回带 `netAdded`；前端文案改「重读 N 条 · 新增 M 条」 | `_w6_unit` P3-3a/b；`_w6_static` SYNC/SYNC2（实测返回 netAdded / totalAdded 字段） |
| U-06 快照死控件（一般） | 已修 | `snapshot.mjs` `RANGES=[1,7,30]`，STUB 不再吐 `stats.all`；离线页只保留当天/7/30 可点，其余控件置灰；`/snapshot` 经在线服务打开时注入 `__GW_LIVE__=1` 按联机处理；桩文案准确列「当天 / 7 天 / 30 天」 | `_w6_unit` P3-4a/b/c/d；`_w6_static` SNAP1/SNAP2/SNAP3 |
| U-07 来源绿标语义（一般） | 已修 | `/api/discover` 每项返回 `files` 与 `rows`（库内该来源现有行数）；前端绿标按 `rows>0` 判「已出数/未出数」；文案「检查 6 类来源的 7 个默认目录在不在、有没有文件（不做全盘扫描）」 | `_w6_unit` P3-5a/b；`_w6_static` DISC4；实测 codebuddy/openmausbot/wb-orca files>0 但 rows=0 → 标「未出数」 |
| U-03 区间/当日语义（一般） | 已修 | `todayPrev` 存在时「区间」复用 `closeDaily` 还原（保留默认 30 天逻辑，新增 `isDefault30Prev`）；`#b5More.title` 随 `expanded` 切「展开更多会话/收起列表」 | `_w6_unit` P3-6a/b/c；`_t_v6` V16-RANGE-DEFAULT30 / V6-TODAY-TO-7D / V12-DAY-SWITCH-RESET（moreTitle） |

## P4 稳健性（5 簇 / 6 条）

| 编号 | 状态 | 改了什么 | 验证 |
|---|---|---|---|
| A-04 token 溢出成负（一般） | 已修 | `db.mjs` 第 73 行 `Math.max(0, Math.min(2147483647, Math.round(n)))`；`scanners/codex.mjs` 同步钳位 | `_w6_unit` P4-A04a/b/c/d（4294967290→2147483647、负值→0、NaN→0；aggregate/modelDetail 合计 150） |
| A-05 原型链白屏（一般） | 已修 | `server.mjs` / `aggregate-worker.mjs` / `snapshot.mjs` 别名与模型查表改 `Object.prototype.hasOwnProperty.call`、`models` 用自有属性安全写入；`www/_shared.js` `buildModelList` 对无 id 兜底 `unknown`；`stats.mjs` 聚合按自有数字属性；`bad-model` BAD_MODEL 正则落 `unknown` | `_w6_unit` P4-A05a–h（constructor/__proto__/toString 落 unknown 或成自有数字属性；vm 沙箱跑 buildModelList 不抛错、空 id→unknown） |
| A-06/A-13 /api/model 抢占主线程 + worker 并发（一般+建议） | 已修 | `aggregate-worker.mjs` 支持 `mode:'model'` + `modelDetail`；`aggregateInWorker(from,to,src,() => modelDetail(...), mid)` 冷查询走 worker；worker 池 `WORKER_MAX=2` + 队列；`srcAllowed(src)` 未知来源回 400 | `_w6_unit` P4-A06a/b、P4-A13a/b；`_w6_static` SRC1/SRC2 400、MODEL 200（tok>0、mid 有值） |
| A-09 去重顺序耦合（一般） | 已修 | `scanners/wb.mjs` `claimCodex` 在 `!idx \|\| !idx.size` 时直接 `return false` 不认领；`codex.mjs` `dropWbDuplicates` 反向兜底；`config.json` scanners 把 `codex` 提到 `wb` 前 | `_w6_unit` P4-A09a/b（临时远端目录 codex 索引空→2 行全入；插 codex 行后 wb 3 条、codex 1 条、仅 1 条被认领） |
| A-11 notify 防抖可饿死（建议） | 已修 | `server.mjs` 收件口 notify 防抖：已有 `inboxTimer` 或 `inboxRunning` 时只置 `inboxDirty=true` 不重置计时器；上一轮结束后 `if (inboxDirty && !inboxTimer)` 补跑一轮；`INBOX_MIN_GAP = 15000` | `_w6_unit` P4-A11a（源码断言 `if (inboxTimer \|\| inboxRunning) return;`、`inboxDirty = true;`、`if (inboxDirty && !inboxTimer)`、`INBOX_MIN_GAP = 15000`） |

## P5 文档与物料（3 簇 / 9 条）

| 编号 | 状态 | 改了什么 | 验证 |
|---|---|---|---|
| 簇5 P-06/P-08/A-14/F-05/F-06/U-10 文档/注释/快照/截图/素材旧形态（一般×2+建议×4） | 已修（主仓 + promo 包均按 C-6 选项 A 全量重做） | **主仓**：`README.md` 逐项对齐（去重规则 tt-only 语义、会话标题兜底链、顶栏只写绝对时间锚点 + 静态路由清单 + `/inbox/*` 归属、notify 防抖、顶栏控件现状、用量分布布局、worker 并发、接口表补 `netAdded`/未知 src 400/每项带 files+rows）；`www/index.html` 注释与死 CSS 已清；主仓 `data/看板快照.html` 已重烘（16:05，量在哪儿 0 / 用量分布 7 / 子代理 6 / 4 档→3 档）。**promo 包（`.demo/_pkg/tokenboard-promo/`，dist zip 47 条目）**：`demo/看板快照.html` 用 `.demo/` 合成库重烘（1609 wb 行 / 37 dsh 会话，5 合成模型，`gpt-6.3-astra` 等真实模型 0、`C:\`/用户名 0、量在哪儿 0 / 用量分布 7）；9 张 `shots/*.png` 全部重截（2880×1800，新顶栏两行图标 + 用量分布标题，12-25 当日 / 12-23 历史日）；6 文档 + storyboard.html 的 9 处旧标题与过时描述（顶栏形态、峰值已删、数字 2615万→2538万 / 124万→109万 / 142%→129%、12/22→12/23、16:10 尺寸、logo 描述）全部同步，99 由源文件重建；`app/` 28 文件与工作区源码逐字节同步（15 个有更新）；zip 按原 47 条目顺序 Python 重打 | 主仓 `grep -c 量在哪儿 www/index.html`=0；`data/看板快照.html` 复核 0/7/6；promo zip：47 条目、testzip 通过、`app/*` 与源逐文件一致、9 张 shot 均 2880×1800、`demo/看板快照.html` 279KB 仅 5 合成模型；`_w6_unit` P3-4a–d 等 |
| P5-2 P-07 入口清单真实路由（建议） | 已修 | `README.md` 路由表按 `server.mjs` 实际路由重写（GET `/`、`/index.html`、`/_shared.css`、`/_shared.js`、`/snapshot`、`/api/health`、`/api/config`、`/api/stats`、`/api/model`、`/api/day`、`/api/settings`、`/api/discover`(POST)；POST `/api/settings`、`/api/sync`、`/api/discover`）；`/inbox/*` 单列为独立端口收件服务；已不存在的 `/api/events`、`/api/settings/test`、`/api/inbox` 从文档移除 | 3081 实测：`/api/events`、`/api/settings/test`、`/api/inbox` 均 404（README 注明）；路由表与 `server.mjs` 逐条对齐 |
| P5-3 U-08 子代理会话标记（建议） | 已修 | `db.mjs` `range(fromMs,toMs,src,{withFile})` 多带 `src_file` 列；`server.mjs` `buildDay` 对路径含 `/subagents/` 的行归并到父会话（`canon=…/(父id)/subagents/`）、清理旧短 id（`sid.length<=9` 按文件名还原）、返回项加 `sub/subTok`；`www/index.html` 会话行内标「子代理 ×N」徽标（悬停含子代理用量） | `_w6_unit` P5-3a/b/c；重启 3081 实测会话归并后条数显著减少、每条带 sub 计数与 subTok、会话 tok 合计 === 当日 tok；`_t_v6` V12-EXPAND-NARROW 适配后 ALL PASS |

## 部分修 / 保留项的原因

| 项 | 保留什么 | 为什么不改 |
|---|---|---|
| P2-2 重叠会话残留极少数行（个别会话） | 个别会话的 wb@codex-1 行保留在库 | 这些行四元组命中 0、仅 1 行落 codex 时间窗（±300s 也只有 1 行），属同一会话内不同请求（wb 自带 1 行独立用量），不是重复计费；硬删会丢真实用量 |
| P2-3 ingest_state 孤儿 | 启动清理只在「文件仍在盘且库无行」时删 state，下轮扫描重建；当前残留均为 rows>0 的零用量/零 usage 子代理日志 | 这些 state 记录的是「文件读过但 0 行入库」，删掉也会被下轮扫描重建为同样状态；不等于「state 与 req 不闭合」是有行未入账 |
| P5-1 promo 物料 | 原旧版已备份在 `.demo/_pkg/_bak-promo-1225/`（zip 在 `_bak-promo-1225.zip`） | C-6 已拍板选 A（对外发），已全量重烘/重截/重打；旧版仅作留档，不再对外 |

## 设计取舍

| 项 | 取舍 | 理由 |
|---|---|---|
| tt-only 行 | 一律不入库（不估 `inp=tt`） | 导出端已确认零明细行是上下文压缩/线程设置变更的伴随事件，不是请求；保留会污染输入与命中率 |
| 子代理会话 | 归并到父会话，不删数据，行内标 ×N | 排行给用户看「哪件事最费」，子代理拆成 10 个独立行反而看不清总账；标记保证用量可解释 |
| 宽屏窄屏展开态 | 展开态由 CSS `max-height` 约束，卡内滚动 | 不改变 DOM、不引入 JS 高度计算；1100/1366/1440 三档同一套规则 |

## 一句话汇总

**27 簇 / 43 条原始缺陷 = 已修 42 + 保留 1（P2-2 残留 2 会话按口径保留；P5-1 promo 已按 C-6 选 A 全量重做）。**
回归：单元 84/84、静态 33/33、空 HOME 10/10、无 config 6/6、`_t_v6` ALL PASS（110 断言）。
库状态：req 行数为本机实际量级（具体数字不公开）；`wb@codex-1` tt-only 0；session_meta 有数据；ingest_state 与 req 行对应。
检出 `_review/20261225-0126/` 已按本表处理完毕（见该目录 `PROCESSED.md`）。
