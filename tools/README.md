# tools/push-codex —— 从另一台电脑的 Codex 提取 usage 并投递到 tokenboard

**单文件 `push-codex.cmd`**（批处理头 + 内嵌 PowerShell 主体，自包含）。无需安装任何东西：只用 Windows 自带的 PowerShell。
**投递走 HTTP 收件口 + 固定 token，不碰 Windows 共享、不需要输入任何 Windows 账号密码。**

Codex 自己不像 WorkBuddy 那样落逐请求的完整 usage，所以脚本做两步：

1. **提取**（`Export-Usage`）：读 `~/.codex/sessions/**/*.jsonl`，只认
   `session_meta`（`session_id` / `cwd`）、`turn_context`（`model` / `cwd` / `turn_id`）、
   `event_msg:token_count`（`payload.info.last_token_usage` 本次请求、`total_token_usage` 会话累计）。
   时间 UTC → 北京时间（+08:00）按北京日期归属；`event_id = session_id|turn_id|ordinal`
   （同一 session 被 fork 出多个 rollout 文件时 ordinal 会重复，加 `turn_id` 才能唯一）；
   按 `timestamp, event_id` 排序，逐日写出 `request-usage-YYYY-MM-DD.jsonl`
   （一行一条压缩 JSON，UTF-8 无 BOM，先写 `.tmp` 再原子替换，**幂等覆盖**）。
2. **投递**（HTTP PUT）：默认只把提取出的 `usage/request-usage-*.jsonl` 增量上传到 tokenboard 的收件口
   （默认 `http://100.x.x.x:3082`，请求头 `X-TB-Token`）；体积大的文件自动 gzip 压缩后上传
   （`Content-Encoding: gzip`，服务端边解压边写盘）。原始 rollout（`sessions/`）**默认不传**——它比提取文件大百倍
   （实测 88 个会话 259MB vs 提取出 5 个日期文件共 2.5MB），只有设 `TB_SESSIONS=1` 或传 `-SendSessions` 时才附带传。
   收件口落在本机 `data\inbox\codex\sessions\年\月\日\rollout-*.jsonl` 与 `...\usage\request-usage-YYYY-MM-DD.jsonl`，
   并通知服务端 3 秒后自动跑一次同步入库。

> **为什么默认不传 rollout**：收件目录里只要有 `request-usage-*.jsonl` 就能入库（扫描器对纯提取文件有专门分支），
> 几百 MB 的原始 rollout 只在你想让本机保留完整会话记录、或需要 `token_usage_record` 时才用 `TB_SESSIONS=1` 补传。
> 提取文件内容不变时不会重写（保持 mtime），所以二次运行会整批跳过，不会重复上传。

## 另一台电脑上怎么用

把 **`push-codex.cmd`** 复制到那台电脑的任意目录，并把收件口 token 写进 `%USERPROFILE%\.tokenboard\inbox-token`（单行；那台电脑需要能连上 tokenboard 的 Tailscale 网络），然后：

- **双击 `push-codex.cmd`** —— 提取并投递一次；结束时窗口会停住等按键。
- **`push-codex.cmd watch`** —— 常驻监听，默认每 30 秒看一次新会话文件（`TB_INTERVAL` 可改），有变化就投；到点（默认每 3 小时）也提取+投一次。
- **`push-codex.cmd install`** —— 注册计划任务 `TokenBoard-CodexPush`，**默认每 180 分钟（3 小时）**自动提取+投递一次
  （不需要一直开着窗口；计划任务直接回调这个 `.cmd`）。
- **`push-codex.cmd uninstall`** —— 移除计划任务。
- **`push-codex.cmd whatif`** —— 只打印将执行的提取/上传步骤，不真正写文件/上传。

### 关于「不用密码」

旧版是用 SMB 共享（`\\100.x.x.x\tokenboard-inbox`）投递的，那需要 tokenboard 那台机器的 Windows 账号密码
（而且 `robocopy` 连不上时并不会自己弹登录框，只会失败）。现在改成 HTTP 收件口：
**token 不再内置在 `push-codex.cmd` 里**（明文口令不进仓库）：脚本按下面顺序取 token，取到就能双击运行，不需要输任何密码：

1. 环境变量 `TB_TOKEN`（或 `TB_INBOX_TOKEN`）；
2. 文件 `%USERPROFILE%\.tokenboard\inbox-token`（单行，只写 token 本身）——**推荐方式**，在另一台电脑上新建这个文件即可。

两处都没有时，脚本会直接报错提示怎么配，不会带着空 token 去投递（脚本不读同目录文件）。

token 只是「允许往收件目录写文件」的固定口令，不是 Windows 账号，也不能用于登录那台机器。

收件口只监听 tokenboard 的 Tailscale 地址 `100.x.x.x:3082`（不是公网、不是局域网 IP），
传输走 Tailscale 的 WireGuard 加密；服务端只接受 token 匹配的请求，且只允许写
`sessions/YYYY/MM/DD/*.jsonl` 和 `usage/request-usage-YYYY-MM-DD.jsonl` 两类路径。

### 慢链路与超时

服务端**关闭了整个请求的总时长限制**（Node 默认 `requestTimeout = 5 分钟`，慢速上传会正好在第 5 分钟被掐断，
表现为另一台电脑上「远程主机强迫关闭了一个现有的连接」），改成 **120 秒空闲看门狗**：只要还有字节在持续到达就不会断，
连续 120 秒没有任何数据才放弃；客户端超时也放宽到 30 分钟（`Timeout` / `ReadWriteTimeout = 1800000`）。
另外上传默认走 gzip（`Content-Encoding: gzip`），链路慢的时候实际传输量只有原来的约 1/3，2.5MB 的提取文件通常一两分钟传完。

### 上传进度

在控制台（双击运行或 `watch`）里，每个文件上传时都会在**同一行原地刷新**进度条，例如：

```
    [1/5] 2026-12-18  1.24 MB / 2.48 MB [##########..........  50%]  30.5 KB/s  剩 41s  18:33:12
```

- 左边 `[i/N]` 是第几个文件 / 共几个，`2026-12-18` 是日期（窗口够宽时会显示完整文件名 `request-usage-2026-12-18.jsonl`）；
- 进度按**实际发出到网络的字节数**统计（已关掉 `HttpWebRequest` 的写缓冲 `AllowWriteStreamBuffering = $false`，否则会瞬间显示 100% 然后干等）；
- 后面依次是 平均速率 / 预计剩余时间 / 当前时间；gzip 压缩后传的显示的是压缩后的字节数（会标明「原 xx MB，已压缩」）；
- 发送完等待收件口确认时会显示 `已交给本机网络，等收件口确认 Ns`，每秒刷新一次；
- 每个文件完成后打印一行 `[i/N] 已上传 <文件名>（<大小>）`，整批结束打印 `投递提取文件：上传 X 个、跳过 Y 个、失败 Z 个`。

进度条只画在真正的控制台上：输出被重定向（管道、`>` 重定向、**计划任务**）时会自动不画，只留普通日志行；
也可以设 `TB_NOPROGRESS=1` 强制关掉。若终端窗口比较窄（80 列），进度条会自动改用短标签并裁掉多余文字，不会折行。

## 同步间隔（默认 3 小时，可改）

间隔是分钟数，默认 `180`。

```bat
rem 环境变量方式：先设 TB_EVERY，再执行
set TB_EVERY=60
push-codex.cmd install
```

- `install` 和 `watch` 都读 `TB_EVERY`；已注册过时重新 `install` 一次即可覆盖（`-Force`）。
- 本机（tokenboard 那台）侧还有一层：`config.json` 的 `syncEveryMin`（默认 180 = 每 3 小时自动同步一次，
  `0` 关闭），页面「设置 → 自动同步」里也能改。收件口收到文件后还会立刻触发一次同步，所以通常不用等这两层。
- 提取文件输出目录默认是源目录上级的 `usage\`（即 `~/.codex/usage`），可用 `TB_USAGEOUT` 改。

## 参数（环境变量覆盖）

来源默认 `%USERPROFILE%\.codex\sessions`，目标默认
`http://100.x.x.x:3082`（脚本会自动拼 `/inbox/file?path=sessions/...` 与 `usage/...` 上传）。

| 环境变量 | 含义 | 默认 |
|---|---|---|
| `TB_SOURCE` | Codex 会话目录 | `%USERPROFILE%\.codex\sessions` |
| `TB_TARGET` | 收件口地址 | `http://100.x.x.x:3082` |
| `TB_TOKEN` | 收件口 token（在 tokenboard 的 `config.json` → `inbox.token`） | 读 `%USERPROFILE%\.tokenboard\inbox-token` 或 `TB_INBOX_TOKEN` |
| `TB_USAGEOUT` | 提取文件输出目录 | `<TB_SOURCE 的上级>\usage` |
| `TB_EVERY` | 自动同步间隔（分钟） | `180` |
| `TB_NOEXTRACT=1` | 不提取，只投原始 rollout | 关 |
| `TB_SESSIONS=1` | 额外上传 `sessions/` 原始 rollout（默认只传提取出的 usage） | 关 |
| `TB_NOPROGRESS=1` | 不画上传进度条（输出重定向/计划任务时本来就不画） | 关 |
| `TB_WHATIF=1` | 同 `whatif` 参数 | 关 |
| `TB_MODE` | 无参数启动时的模式（`run`/`watch`/`install`/`uninstall`） | `run` |
| `TB_INTERVAL` | watch 模式多少秒检查一次新文件 | `30` |

```bat
set TB_TARGET=http://100.x.x.x:3082
set TB_SOURCE=D:\Users\me\.codex\sessions
set TB_EVERY=60
push-codex.cmd
```

计划任务内部回调用的形态（一般不用手敲，路径要带引号）：

```bat
push-codex.cmd run "D:\x\.codex\sessions" "http://100.x.x.x:3082" "D:\codex-usage" 180
```

## 服务端（tokenboard 那台）怎么配

`config.json` 里：

```json
"inbox": {
  "enabled": true,
  "host": "100.x.x.x",
  "port": 3082,
  "dir": "data/inbox/codex",
  "token": "tb_…（随机串，和另一台电脑上的 inbox-token 文件内容一致）"
}
```

- `host` 写这台机器的 Tailscale IP；`enabled:false` 可整个关掉。
- 重启 tokenboard（`start-tokenboard.cmd` 会自动拉起）后，`/api/health` 里的 `inbox` 字段能看到
  `{enabled, host, port, hasToken}`（不会回显 token 本身）。日志里会有 `收件口已启动 http://…`。
- 换 token：改 `config.json` 的 `inbox.token`，再重启服务；另一台电脑上把 `%USERPROFILE%\.tokenboard\inbox-token` 的内容改成同一个新 token 即可（`.cmd` 不用换）。

## 落盘层级为什么不能变

投递后在本机是 `data\inbox\codex\sessions\年\月\日\rollout-*.jsonl` 与
`data\inbox\codex\usage\request-usage-YYYY-MM-DD.jsonl`。
tokenboard 的去重键是 `(src_file, src_line)`，`src_file` 是文件绝对路径——
层级或文件名一变就会被当新来源重复计数，所以收件口只放行这两类路径、保留原子目录。

## 到本机之后

收件口收到文件并通知后会自动同步；也可以在看板点顶栏「同步」或等周期同步（`syncEveryMin`，默认每 3 小时），
codex 的用量就会合并进来。
收件目录已加进 `config.json` 的 `scanPaths.codex`（和本机 `~/.codex` 两条并存）。
本机扫描器优先信 rollout（`token_usage_record`），同一 `session_id` 的提取行整批跳过，不会双算；
只有收件目录里没有对应 rollout 的机器（纯提取文件）才按提取文件入库。
