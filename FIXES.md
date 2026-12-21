# 多路审查 36 条 · 修复对照表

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
