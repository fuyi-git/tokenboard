# tokenboard · 本地 Token 用量看板

单机跑的看板：把你本机几个 AI harness（WorkBuddy / dsh / Codex）的 token 用量扫进一个本地
SQLite，用一页便当格看板展示区间用量、缓存命中、日活热力、模型构成和单日体检。
零 npm 依赖，数据不出本机，不上传任何地方。

## 先跑起来（Windows 命令提示符 / PowerShell / macOS / Linux 都可以）

1. **Node 22.5 或更高**（`node -v` 检查）。依赖 Node 内置的 `node:sqlite`，低版本会直接报错。
2. 在本目录执行 `node server.mjs`，或 `npm start`。默认地址 <http://127.0.0.1:3081>。
3. 页面打开会自动扫一次本机。没有数据时头号卡会提示「还没有数据」，点「打开设置」检查来源。

**想先看有数据的样子**：`node demo.mjs` 会生成一份**合成示例数据**（假会话、假路径，存在
`.demo/`，不动真实库），在 <http://127.0.0.1:3092> 起一个实例并打开页面。`node demo.mjs --keep`
只生成数据不起服务；`TB_PORT=3100 node demo.mjs` 换端口。

Windows 想要保活（挂了 5 秒自动重启、日志超 5MB 轮转）：双击 `start-tokenboard.cmd`；
端口读 `config.json` 的 `listen.port`（或环境变量 `TB_PORT`），判活用 `/api/health`。

## 首次使用

1. 没有 `config.json` 也能跑：会按 `config.example.json` 的默认配置来（启用 `wb`、`dsh`、`codex`
   三个已验证来源，路径取各自的默认目录）。
2. 打开页面 → 右上角「设置」→「检查本机已知来源」：只检查 6 个已知来源的默认目录在不在、
   里面有多少文件，不做全盘扫描。也可在来源卡片里手填实际路径（支持 `~` 与相对项目根的路径）。
3. 保存后会立即按新路径同步一次。被取消勾选的来源，其历史行会一并从库里清掉。

配置写在 `config.json`（首次保存设置时生成；`config.example.json` 是可改的模板）。

## 扫描哪些来源（config.json → `scanners`）

| 名字 | 默认目录 | src | 验证程度 / 已知限制 |
|---|---|---|---|
| `wb` | `~/.workbuddy/projects` + `projects-remote` | `wb` | 已验证。逐请求 jsonl；`remote` 扁平格式只有会话级汇总。`status` 字段在源记录里叫 `completed / incomplete`，没有时记空 |
| `dsh` | `~/.dsh/storages/session_projcache/sessions` | `gw` | 已验证。每会话一个 json 的**会话级**汇总，时间是会话创建时刻，没有逐请求/逐小时明细；无请求状态字段 |
| `codex` | `~/.codex`（`sessions/` rollout + `state_5.sqlite`） | `codex` | 已验证。只认 `token_usage_record`；一个文件里没有它才退回 `token_count`；`threads` 表只在 rollout 完全无记录时兜底 |
| `codebuddy` | `~/.codebuddy/projects` | `codebuddy` | **未验证**：按同源 jsonl 结构写好，本机从未见过带 usage 的记录 |
| `openmausbot` | `~/.openmausbot/usage` | `openmausbot` | **未验证**：只读 turn 级文件（`spans/` 无 token 拆分，排除） |
| `wb-orca` | `~/.wb-orca/projects` | `wb-orca` | **未验证**：同源 jsonl 结构，未见 usage |

默认只启用前三个已验证来源（见 `config.example.json`）；未验证的三个在设置里标「未验证」，
由你自行勾选。加新源：在 `scanners/` 写一个 `export function scan(db, opts)`，返回
`{scanner, added, ...}`，再把名字加进 `config.json` 的 `scanners` 数组和 `settings.mjs` 的 `CATALOG`。

**关于「失败」数字**：只有源记录里确实带了请求结果的来源（目前是 `wb`）才会计入失败数；
没有该字段的来源记为空，抽屉里显示「—」而不是绿色的「0 失败」——不知道的事不装成知道。

**会话标题**：每日详情里的会话标题来自 WorkBuddy 的 `~/.workbuddy/workbuddy.db` 的 `sessions` 表
（只读打开）。文件不存在或没有这张表就显示「未命名会话」，不影响其它字段。

## 模型别名（config.json → `modelAliases`）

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
| GET | `/` | 看板页（`www/index.html`） |
| GET | `/api/health` | 行数、首末时间、各来源、上次同步时间、启用的 scanner、版本 |
| GET | `/api/stats?from&to&src` | 区间聚合。`from`/`to` 为毫秒时间戳数字（非法回 400），区间上限 400 天（超了回 400），`src` 缺省 `all`。`byDay[day]` = `{tot, m, sess, turn, inp, out, ch}`（逐日总量/分模型/会话/轮次/输入/输出/缓存命中 token，后三项 2026-12-22 起） |
| GET | `/api/model?model=...&from&to&src` | 单模型详情（按别名归一并按小写匹配） |
| GET | `/api/day?day=YYYY-MM-DD&src=` | 单日体检（严格校验真实日期，`2026-02-31` 回 400） |
| GET | `/api/config` | 前端用的模型配置（独立版返回空壳 `{channels:[],models:[]}`） |
| GET | `/api/settings` | 读配置（scanners / scanPaths / catalog） |
| POST | `/api/settings` | 写配置。部分合并：body 里出现的 `scanPaths` 来源才更新；不存在的路径忽略并回 warnings；停用的来源历史行一并清掉（返回 `purged`） |
| POST | `/api/sync` | 立即扫描。返回 `{ok, partial, failed, totalAdded, ms, results}`；有来源失败时 `ok:false, partial:true` |
| POST | `/api/discover` | 检查 6 个已知来源默认目录是否存在（单飞，60 秒超时） |
| GET | `/snapshot` | 静态快照（同一份也写在库目录下的 `看板快照.html`，双击可看） |

没有 SSE / 实时推送：页面靠「同步」按钮或打开时自动补扫；上一次同步时间来自 `/api/health` 的
`lastSync`，超过 10 分钟会在「数据截至」后追注「N 分钟前」。

## 目录

```
tokenboard/
  server.mjs        HTTP + 每日定时 + 本机同源闸
  sync.mjs          扫描编排（worker 线程里跑，失败可见）
  worker.mjs        同步 worker 入口
  stats.mjs         聚合（别名归并、400 天上限、日活矩阵、rated 计数）
  db.mjs            SQLite 数据层（req / meta / ingest_state）
  settings.mjs      设置读取/合并/校验/CATALOG
  snapshot.mjs      静态快照（路径跟 config.db 走）
  discover.mjs      已知来源默认目录检查（+ discover-worker.mjs）
  demo.mjs          合成示例数据 + 起演示实例
  port.mjs          给 start-tokenboard.cmd 用的端口读取/健康探测
  scanners/         各 harness 适配器（wb / dsh / codex / codebuddy / openmausbot / wb-orca）
  www/              index.html（唯一产品页）+ _shared.css + _shared.js
  config.example.json   配置模板
  config.json           本机配置（首次保存设置时生成；不进版本库）
  data/             首次运行自动生成：tokenboard.db（+ -wal/-shm）与 看板快照.html
  logs/             仅 start-tokenboard.cmd 写 svc.log
```

前端页面与静态快照里的 `_shared.js` 只提供格式化、模型列表归并等小工具（页面本身不依赖
外网资源；字体用系统字体）。

## 已知限制

- `/api/stats` 是同步聚合（`node:sqlite` 同步 API），大区间冷算要 1–3 秒；期间其它请求会排队。
- 「全部」区间超过 400 天时只算前 400 天，接口带 `truncated:true`，页面会给出提示。
- 逐日输入输出比折线依赖 `/api/stats` 的 `byDay[*].inp/out`；旧版服务端或旧版快照没有这两个字段时，卡片会改写「逐日明细暂不可用（接口未返回逐日输入/输出）」，不画假图（新快照已重烘，含这三个字段）。
- 会话/轮次数按来源各自口径累计：`wb` 是逐请求，`dsh` 是整会话，跨来源的会话数**不是**去重加总。
- 顶栏是一条横幅 banner：左侧是看板名与状态信息（统计天数 / 模型数 / 数据截至 / 版本），右侧是全部操作按钮——「今日 / 7 天 / 30 天 / 自定义」、同步、设置、图标化的浅/深色切换；来源不区分，全部来源合并统计；自定义日期在弹窗里选，不在顶栏外露输入框。「今日」= 直接把首页主视觉换成今日窗口（就地视图，不是弹窗；没有遮罩、没有弹出/退回动画），顶栏保留，点 7 天 / 30 天 / 自定义即切回对应区间；「返回总览」/ Esc 还原打开前的区间（首页区间不切成单天）。
- 首页没有最外层包裹卡片：便当格直接铺在页面背景上（`.tray` 只剩 1384×726 的尺寸容器，无底色、无圆角、无阴影）。
- 桌面宽屏（宽 > 1220、高 ≥ 600）以 1440×810（16:9）为设计画布：主卡片固定 1384×726 设计尺寸、在顶栏下方居中；窗口比画布大时**不放大**（1920×1080 与 2560×1440 里主卡片都是 1384×726，只多出居中留白）；窗口比画布小时按 k=min(1, 宽/1440, 高/810) 对 html 做 zoom（今日窗口把 56px 顶栏算进画布高，取 k=min(1, 宽/1440, 高/866)），字号、边距、卡片、图表一起等比缩小（1366×768 为 0.948、1280×720 为 0.889），不出现滚动条；窄屏/矮屏（≤1220 宽 或 <600 高）不缩放，仍走原来的卡片堆叠与滚动。
- 首页卡片（第七版，2026-12-22 把两块低区分度卡片换掉）：主卡（区间 Token 用量）顶部一行日期区间，右上角并列「日均 + 峰值（带日期）」，迷你柱右侧留 76px 标注槽、柱子画在槽位左边、日均虚线在槽内右对齐标注；
  **缓存命中率 = 分模型命中率排序条（H5）**：大数字仍是整体命中率，下面两行小字写明「N 个模型命中率 最低% – 最高% / 差 X pp · 整体 Y% 只是平均」；图例（红=最差、琥珀=中间、蓝=最好，没画中间档时该格隐藏）；模型按命中率升序，条从 0 画到命中率（**0–100 全量程不压缩，条长对比的就是绝对命中率**），最差 3 红 `--hot`、最好 4 蓝 `--accent`、中间琥珀；琥珀竖虚线 = 整体命中率；值标签贴着条尾，会压到虚线时自动右挪；条数按卡片可用高度自适应 3–7 条（最差/最好两端按 3:4 分配、都保留），模型名按可用宽实时算字号、放不下才省略号；
  **输入 / 输出比 = 逐日 ratio 对数折线（I1）**：左栏大数字 `输入÷输出:1`（如 `113:1`）+ 小字「输入 ÷ 输出（倍数）」，右侧 SVG 按区间逐日算 `in_tok/out_tok`，**log10 动态纵轴**（按区间 min–max 留 12% 边距，刻度 1/2/5×10ⁿ 自动取、相邻 <12px 跳过），面积 + 折线 + 逐日圆点（≤46 天画点），琥珀横虚线 = 区间均值、左上标注「虚线 均值 N×」，最高点/最低点标值（夹在绘图区内），x 轴每 6 天 + 末日（≤8 天逐日标日号两位）。**空库、单日（今日 / 自定义单日）不画均值线和极值虚线**，只有单点；接口未返回逐日 `inp/out`（旧服务端/旧快照）时显示「逐日明细暂不可用」；
  日活热力图的 SVG 按卡片实际宽高实时算（格子横向铺满、无大片留白，图例前标注「近 N 天着色 / 今日着色 / 全部着色 / 自定义区间着色」——色阶一直就是按当前选定区间重算的，不是按全部历史）；作息拆成三张卡（整体 / 工作日 / 周末），与日活同列同宽对齐。
  服务和数据口径：`/api/stats` 的 `byDay[YYYY-MM-DD]` 现含逐日 `{tot, m, sess, turn, inp, out, ch}`（`inp/out/ch` 为 2026-12-22 新增，逐日输入/输出/缓存命中 token；`aggregate` 里直接累加，单测与快照自动继承）。
- 每日详情/今日窗口在首页文档流里就地显示（不是 fixed 弹窗）：fit 下是顶栏下方居中的 1440×810 卡片（大窗口带圆角阴影），窄屏占满宽度、页面可纵向滚动；看的是今天时文案写「今日模型构成 / 今日合计」，切到别的日子写「当天模型构成 / 当天合计」；单日时不再画单根堆叠柱，改成清单（100% 构成条 + 每模型用量/占比/调用次数/占比条）。「量在哪儿」桌面两列（左栏靠前名次、右栏接后，共 6 条，展开 8 条），窄屏仍单列 3 条。
- 静态快照只烘当天 / 7 天 / 30 天三档，自定义区间和每日弹窗要连服务看。
- 不采集也不展示失败请求体、提示词内容或任何会话正文；库里只有用量数字、模型名、会话/轮次 id
  和来源文件路径（`src_file`）。

## 许可

MIT，见 `LICENSE`。
