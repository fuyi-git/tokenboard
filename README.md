# tokenboard · 本地 Token 用量看板

https://github.com/user-attachments/assets/c144b8f1-0b10-4fc1-8563-6bfa21828489

一个常驻本机的 Token 用量看板：把本机多种 AI harness 的 token 用量扫进本地 SQLite，起一个只绑
`127.0.0.1` 的小服务，用一页便当格看板看区间用量、缓存命中、日活热力、模型构成和单日体检。
零 npm 依赖，数据不出本机，不上传任何地方。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/agents-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="./assets/readme/agents-light.png">
  <img alt="多 Agent 用量汇总示例。近 30 天 Codex 用量为 21.03 亿，WorkBuddy 为 15.81 亿，共 36.84 亿 Token。" src="./assets/readme/agents-dark.png" width="100%">
</picture>

## 它能干什么

- **扫**：多个来源适配器（每种 harness 对应一个适配器）。已验证的来源默认启用、开箱即用；
  写好了但尚未验证的来源在设置页标「未验证」，由你自行决定要不要勾。
- **存**：扫进本地 SQLite（`data/tokenboard.db`），增量同步，历史可回溯；数据在库里，换页面不重扫。
- **同步**：启动自动扫一次（`syncOnStart`），之后默认每 180 分钟周期同步（可在设置页改），
  也能在页面点「同步」手动立刻扫；同步在 worker 线程里跑，不卡页面。
- **看**：首页便当格（区间用量 + 日均/峰值迷你柱、分模型缓存命中率排序条、逐日输入输出比折线、
  日活热力、作息三卡、模型构成、会话列表）；点「当日」就地换成单日体检视图；再点模型进详情抽屉。
- **设置**：页面右上角「设置」可检查本机已知来源、改扫描路径、增停来源、改自动同步间隔。
- **多机**：另一台电脑的用量可经 Tailscale 收件口免密投递（`inbox` + 客户端推送脚本），不用共享文件或账号。
- **离线快照**：`/snapshot` 把当前数据烘成单文件 HTML（`data/看板快照.html`），双击就能看。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/insights-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="./assets/readme/insights-light.png">
  <img alt="近 30 天用量热力图与模型排行示例。Token 用量集中在下午，排名第一的模型占 34.7%。" src="./assets/readme/insights-dark.png" width="100%">
</picture>

## 怎么用

### 方式一 · Skill（推荐，说一句话就行）

仓库根就是 Skill 包（`SKILL.md` 在根目录）。把仓库克隆到你自己的技能目录（路径以所用客户端为准）：

```
git clone https://github.com/fuyi-git/tokenboard <你的技能目录>/tokenboard
```

放好后重开一个会话，直接说「**看看我的 token 用量**」。剩下的 AI 按 `SKILL.md` 自己走：探 3081
端口 → 没起就后台拉起服务 → 等健康检查通过 → 触发同步 → 打开看板并汇报关键数字。首次使用没有
`config.json` 也能跑：默认启用已验证来源、走各自默认目录，**不需要手动去点设置页**。

### 方式二 · 双击 CMD（手动兜底 / 长期常驻）

Windows 下双击 `start-tokenboard.cmd`：它会后台起服务、挂了 5 秒自动重启、日志超 5MB 轮转，
并打开 <http://127.0.0.1:3081>。端口读 `config.json` 的 `listen.port`（或环境变量 `TB_PORT`），
判活用 `/api/health`。适合关机后要它自己起来、或者不想让 AI 起进程的场景。

macOS / Linux 直接在项目目录执行 `node server.mjs`，或 `npm start`。

### 方式三 · 页面里随时开

服务在跑的时候，浏览器直接开 <http://127.0.0.1:3081/> 就行，刷新即看最新；换区间、看详情、
切深浅色都在页面里，不用重启服务。

**第一次用出现空看板怎么办**：服务是默认配置跑的，如果本机三个默认目录里都没数据，打开页面会提示
「还没有数据」。这时才需要兜底——右上角「设置」→「检查本机已知来源」看它找到了什么，或手动填路径
（支持 `~` 与相对项目根）。设置页是兜底，正常流程里 AI 会替你把这一步做完。

**想先看有数据的样子**：`node demo.mjs` 生成一份**合成示例数据**（假会话、假路径，存在 `.demo/`，
不动真实库），在 <http://127.0.0.1:3092> 起演示实例并打开页面。`node demo.mjs --keep` 只生成数据不起
服务；`TB_PORT=3100 node demo.mjs` 换端口。

**前提**：Node 22.5 或更高（`node -v` 自查）。依赖 Node 内置的 `node:sqlite`，低版本会直接报错。

## 和旧版的关系

旧版（Skill 形态，Python 单文件）：<https://github.com/fuyi-git/token-dashboard>
——它仍然在原地址可用，喜欢旧版可以照旧装。

### 旧版实际用起来的问题

旧版在当时是把看板做出来的最快路径，但因为只有一个 Python 脚本、没有常驻服务，用久了会发现：

1. **只支持单一来源**——数据源写死一个目录，本机其他工具或别的机器上的用量看不到。
2. **没有库**——每次都要现扫全部原始日志现生成一张 HTML，数据不留存、不能增量，历史越久越慢。
3. **没有同步机制**——想看就得重新跑一遍，没有自动同步、也没有页面里刷新数据。
4. **一次性快照**——看完就完，无法交互筛选模型/会话下钻到单条请求，想换区间得重生成。
5. **不能手动调配置**——路径靠命令行参数，来源/模型别名/时间口径改不了；页面上没有设置入口。
6. **要挂载成 Skill 才顺手**——不装进技能目录就得自己记住那串 Python 命令。
7. **没有许可文件**——原仓库无 LICENSE，别人默认只能看不能复用。

### 新版和旧版的区别

| 对比项 | 旧版 token-dashboard | 新版 tokenboard |
|---|---|---|
| 形态 | Skill + Python 脚本，跑一次出一张 HTML | 常驻本机 HTTP 服务 + Skill 入口（`SKILL.md`） |
| 语言 / 依赖 | Python 3.8+，标准库 | Node 22.5+，零 npm 依赖（`node:http` + `node:sqlite`） |
| 代码体量 | 1 个脚本，约 800 行 | 26 个文件，约 6,800 行（后端 + 前端拆分） |
| 数据 | 不落库，每次现读原始日志 | 本地 SQLite，增量同步，历史留存 |
| 来源 | 仅单一来源 | 多个来源适配器（已验证默认启用 + 未验证自行勾选） |
| 同步 | 无 | 启动自动扫 + 默认 180 分钟周期同步 + 手动同步 |
| 看板形态 | 一次性单文件 HTML，离线 | 交互式网页：当日/区间切换、单日体检、模型详情抽屉、深浅色 |
| 区间 | 1 / 3 / 7 / 30 天 + 自定义 | 当天 / 7 天 / 30 天 + 自定义，点「当天」直达单日页 |
| 配置 | 命令行参数 | 页面设置页（来源开关、路径、自动同步间隔） |
| 金额估算 | 有（`PRICE` 表） | 暂无（库里有 cost 字段，页面不展示） |
| 多机 | 无 | Tailscale 收件口 + 跨机推送脚本 |
| 安全 | 本地读文件，无边界处理 | 只绑 127.0.0.1、Host 白名单、POST 同源校验、413、畸形 URL 400 |
| 文档 / 许可 | README 62 行，无 LICENSE | README + FIXES.md + `demo.mjs` 合成数据，MIT |

**新版已全面升级**：常驻服务、本地库、多来源、自动同步、交互页面、页面设置、多机收件口、安全边界、
完整文档与许可。旧版有而新版暂时没有的只有一项「花费估算」——留着以后补。

## 配置（`config.json`）

首次保存设置时生成；`config.example.json` 是可改的模板。没有 `config.json` 时按模板默认跑：
启用已验证来源，路径取各自默认目录。

- `listen`：`{host, port}`，默认 `127.0.0.1:3081`
- `db`：SQLite 路径，默认 `data/tokenboard.db`
- `dayRoll`：每日定点同步时间，默认 `01:00`
- `syncEveryMin`：周期同步间隔，默认 `180`，`0` = 关闭
- `syncOnStart`：启动时自动扫一次，默认 `true`
- `scanners`：启用的扫描器名列表
- `modelAliases`：模型别名归并表
- `scanPaths`：各来源的自定义扫描路径（空 = 用默认目录）
- `inbox`：跨机收件口配置（默认 `enabled:false`）

## 扫描哪些来源（`config.json` → `scanners`）

每种 harness 一个扫描器，做法都是：给它一个目录或导出文件，它按该工具自己的日志格式读出逐条用量
并交给同步器入库。下表的「默认目录」只是适配器的默认值，可在设置页改。

| 来源 | 数据形态 | 验证程度 / 已知限制 |
|---|---|---|
| 来源 A | 逐请求明细（每会话一个 jsonl，按行读） | 已验证。同一行文本重复只收一次，会话级汇总行只留一份；与其他来源的重复请求按「会话 + 用量 + 缓存 + 300 秒时间窗」去重（只对输入/输出齐全的行生效；零明细行不入库）。其他来源的索引为空时不反向认领，等其有数据后再清 |
| 来源 B | 会话级汇总（每会话一个 json） | 已验证。时间记的是会话创建时刻，没有逐请求/逐小时明细；无请求状态字段 |
| 来源 C | rollout 文件 + 状态库 + 导出文件 | 已验证。优先读逐请求记录，没有才退回明细计数；另可读收件目录里的导出文件，同一会话已有记录时整批跳过，不双算 |
| 来源 D ～ F | 同源 jsonl 结构 | **未验证**：按结构写好，本机从未见过带 usage 的记录；只读 turn 级文件（无 token 拆分）的那一类已排除 |

默认只启用已验证的来源；未验证的在设置里标「未验证」，由你自行勾选。加新源：在 `scanners/`
写一个 `export function scan(db, opts)`，返回 `{scanner, added, ...}`，再把名字加进 `config.json` 的
`scanners` 数组和 `settings.mjs` 的 `CATALOG`。

**关于「失败」数字**：只有源记录里确实带了请求结果的来源才会计入失败数；
没有该字段的来源记为空，抽屉里显示「—」而不是绿色的「0 失败」——不知道的事不装成知道。

**会话标题**：每日详情里的会话标题按顺序取：客户端会话库里的标题 → 会话元数据里的标题 →
来源记录里的项目名 → 工作目录末段 → 前端兜底「未命名会话（时段）」。都没有时显示兜底名，
不影响其它字段。

## 模型别名（`config.json` → `modelAliases`）

聚合时把别名归到主名；库里 `model` 列保留原名（原始记录不改，可追溯）：

```
deepseek-flash              → deepseek-v4.1-flash
deepseek-v4.1-flash-1214    → deepseek-v4.1-flash
deepseek-v4.1-flash@no-think → deepseek-v4.1-flash
```

聚合在 `stats.mjs` 的 `aggregate(rows, from, to, {aliases})` 里做；`/api/model` 也按别名筛，
并且**大小写不敏感**（`minimax-m4` 与 `MiniMax-M4` 合并算一个模型，和前端同一口径）。

## 接口

所有接口只绑 `127.0.0.1`。`GET` 无副作用；`POST` 必须是 `application/json` 且 `Origin` 缺省或与
`Host` 同源，否则 403 / 415。JSON 聚合结果缓存 10 分钟（`/api/stats` 与 `/api/model`），同步完成后清空。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 看板页（`www/index.html` + `index.css` + `index.js`） |
| GET | `/api/health` | 行数、首末时间、各来源、上次同步时间、启用的 scanner、版本 |
| GET | `/api/stats?from&to&src` | 区间聚合。`from`/`to` 为毫秒时间戳数字（非法回 400），区间上限 400 天（超了回 400），`src` 缺省 `all`。`byDay[day]` = `{tot, m, sess, turn, inp, out, ch}` |
| GET | `/api/model?model=...&from&to&src` | 单模型详情（按别名归一并按小写匹配；冷查询走 worker，未知 `src` 回 400） |
| GET | `/api/day?day=YYYY-MM-DD&src=` | 单日体检（严格校验真实日期，`2026-02-31` 回 400） |
| GET | `/api/config` | 前端用的模型配置（独立版返回空壳 `{channels:[],models:[]}`） |
| GET | `/api/settings` | 读配置（scanners / scanPaths / catalog） |
| POST | `/api/settings` | 写配置。部分合并：body 里出现的 `scanPaths` 来源才更新；不存在的路径忽略并回 warnings；停用的来源历史行一并清掉（返回 `purged`） |
| POST | `/api/sync` | 立即扫描。返回 `{ok, partial, failed, totalAdded, netAdded, ms, results}`；有来源失败时 `ok:false, partial:true`；已有同步在跑回 `{ok:true, busy:true}` |
| POST | `/api/discover` | 检查 6 类来源的 7 个默认目录是否存在（单飞，60 秒超时）；每项带 `files` / `rows` |
| GET | `/snapshot` | 静态快照（同一份也写在库目录下的 `看板快照.html`，双击可看） |

没有 SSE / 实时推送：页面靠「同步」按钮或打开时自动补扫；顶栏不显示同步时间小字（点刷新只转圈）。

静态文件：`GET /` 或 `/index.html`、`GET /index.css`、`GET /index.js`、`GET /_shared.css`、
`GET /_shared.js`、`GET /snapshot`。`/inbox/*`（收件口）是独立端口上的另一个服务，不在 3081 的路由表里。

## 自动同步频率（`config.json` → `syncEveryMin`）

- `syncEveryMin`：周期自动同步间隔，单位分钟，**默认 180（每 3 小时一次）**，`0` = 关闭。
  与 `dayRoll` 的每日定点同步并存（谁先到点谁跑，撞上时后到的因 worker busy 自动让路）。
- 改法：页面右上角「设置」里的「自动同步 · 分钟一次」输入框，保存即生效；也可以直接改
  `config.json` 后重启服务。`/api/health` 返回 `syncEveryMin` 与下次执行时间 `nextSyncAt`。
- 到点跑的是 `runSyncInWorker`（和手动「同步」同一条路径）；距上次同步不足一个周期时会跳过并顺延。
- 跨机器投递由客户端推送脚本（单文件，内嵌 PowerShell）负责：默认每 3 小时「提取 usage →
  上传到收件口」，收件口收到文件会通知服务端立刻同步入库。详见 `tools/README.md`。

## 收件口（`config.json` → `inbox`，另一台电脑免密投递）

另一台电脑的用量不用共享目录、不用系统账号，走一个只绑 Tailscale 地址的 HTTP 收件口：

```json
"inbox": { "enabled": true, "host": "100.x.x.x", "port": 3082, "dir": "data/inbox/…", "token": "tb_…" }
```

- `host` 建议写本机 Tailscale IP（不是 `0.0.0.0`，不要暴露到局域网/公网）；`enabled:false` 整段关闭。
- 认证只认请求头 `X-TB-Token == inbox.token`（定长比较）；没设 token 时收件口拒绝启动。
- 接口：`GET /inbox/ping`、`GET /inbox/list`、`PUT /inbox/file?path=...`、`POST /inbox/notify`。
  只放行约定的两类路径（按 kind 分目录，防任意文件写入）；先写 `.part-*` 再原子 rename；
  收到 `notify` 后进防抖队列：最快 3 秒后、两次同步至少间隔 15 秒。
- 上传支持 `Content-Encoding: gzip`（边解压边写盘，256MB 上限按解压后大小算）。
- 超时：关掉 `requestTimeout` 的总时长限制，改 120 秒空闲看门狗（连续无数据才断）。
- 客户端推送脚本头里内置 `TB_TOKEN` 默认值，复制到另一台电脑双击即可；默认只传提取出的
  `usage/request-usage-*.jsonl`，原始会话文件要设 `TB_SESSIONS=1` 才附带传。
- `/api/health` 的 `inbox` 字段返回 `{enabled, host, port, hasToken}`（不回显 token）。

## 目录

```
tokenboard/
  SKILL.md          给 AI 代理读的说明书（Skill 形态入口）
  server.mjs        HTTP + 每日定时 + 本机同源闸
  sync.mjs          扫描编排（worker 线程里跑，失败可见）
  worker.mjs        同步 worker 入口
  stats.mjs         聚合（别名归并、400 天上限、日活矩阵、rated 计数）
  db.mjs            SQLite 数据层（req / meta / ingest_state）
  settings.mjs      设置读取/合并/校验/CATALOG
  snapshot.mjs      静态快照（路径跟 config.db 走）
  discover.mjs      已知来源默认目录检查（+ discover-worker.mjs）
  inbox.mjs         HTTP 收件口（另一台电脑免密投递用量文件）
  demo.mjs          合成示例数据 + 起演示实例
  port.mjs          给 start-tokenboard.cmd 用的端口读取/健康探测
  scanners/         各来源适配器（一个来源一个文件，见上文来源表）
  www/              index.html + index.css + index.js + _shared.css + _shared.js
  config.example.json   配置模板
  config.json           本机配置（首次保存设置时生成；不进版本库）
  data/             首次运行自动生成：tokenboard.db（+ -wal/-shm）与 看板快照.html
  logs/             仅 start-tokenboard.cmd 写 svc.log
```

前端页面与静态快照里的 `_shared.js` 只提供格式化、模型列表归并等小工具（页面本身不依赖外网资源；
字体用系统字体）。

## 已知限制

- `/api/stats` 与 `/api/model` 未命中缓存时在 worker 线程冷算（并发上限 2，超出排队），30 秒超时回退
  主线程；单次大区间冷算 1–3 秒，但不再堵住 `/api/health` 等其它请求。
- 「全部」区间超过 400 天时只算前 400 天，接口带 `truncated:true`，页面会给出提示。
- 逐日输入输出比折线依赖 `/api/stats` 的 `byDay[*].inp/out`；旧版服务端或旧版快照没有这两个字段时，
  卡片会改写「逐日明细暂不可用」，不画假图。
- 会话/轮次数按来源各自口径累计：有的来源是逐请求，有的是整会话，跨来源的会话数**不是**去重加总。
- 顶栏是居中的两行控件（透明无底框）：第一行 4 个附属圆形图标按钮（28px，立即刷新 / 数据来源 /
  显示大小 1×·1.25× / 颜色切换）；第二行主体视觉「当日 ⇄ 区间 ⚙」带 1px 圆角细线描边。**默认深色**
  （无 `gw-skin` 记录时为 sg-dark；手点到浅色会记住）。顶栏下方无任何小字。
- 首页没有最外层包裹卡片：便当格直接铺在页面背景上。
- 桌面宽屏（宽 > 1220、高 ≥ 600）以 1440×810（16:9）为设计画布：主卡片固定 1384×726 设计尺寸、
  在顶栏下方居中；窗口比画布大时不放大，比画布小时按 k=min(1, 宽/1440, 高/810) 对 html 做 zoom
  （1366×768 为 0.948、1280×720 为 0.889），不出现滚动条；窄屏/矮屏不缩放，走卡片堆叠与滚动。
- 首页卡片（第七版）：主卡（区间 Token 用量）顶部一行日期区间，右上角并列「日均 + 峰值（带日期）」；
  **缓存命中率 = 分模型命中率排序条**（红=最差、琥珀=中间、蓝=最好，0–100 全量程，琥珀虚线 = 整体命中率）；
  **输入 / 输出比 = 逐日 ratio 对数折线**（log10 动态纵轴，均值虚线，最高/最低点标值，单日不画均值线）；
  日活热力按卡片实际宽高实时算；作息拆成三张卡（整体 / 工作日 / 周末）。
- 每日详情/今日窗口在首页文档流里就地显示（不是 fixed 弹窗）；单日「模型构成」改成清单
  （100% 构成条 + 每模型用量/占比/调用次数/占比条）。
- 静态快照只烘当天 / 7 天 / 30 天三档，自定义区间和每日弹窗要连服务看。
- 不采集也不展示失败请求体、提示词内容或任何会话正文；库里只有用量数字、模型名、会话/轮次 id
  和来源文件路径（`src_file`）。

## 许可

MIT，见 `LICENSE`。
