# 外部接口（External API）

> 代码：`src/main/extapi.ts`（HTTP 服务）、`src/main/pure/extapi.ts`（回执跟踪）、
> `src/shared/peers.ts`（`buildExternalText` / `request-id` 包装）、`src/main/pure/peers.ts`（`injectRelay`）。
> 回归：`_pw/extapi_e2e.cjs [--wsl]`（`--quick` 只跑到空闲投递）；配对逻辑单测 `npx tsx _pw/extapi_tracker_test.ts`。

## 1. 是什么

让 **cc2desk 之外的程序**（脚本、CI、别的工具、WSL 里的进程）给 cc2desk 里 **打开着的内置模式会话** 发一条消息，并拿回这一轮助手的回复。

投递和「会话间消息」是同一条链路（`deliverTo → injectRelay`），只是调用方不是会话，而且要把回复配对还回去。会话那边看到的是一条带来源说明的外部消息气泡，和收到的协作消息长得一样。

```
外部程序 ──HTTP──▶ cc2desk 主进程 ──injectRelay──▶ 目标会话（Windows / WSL / SSH）
        ◀─ reply ──       ▲
                          │ 每条 LiveEvent 都过一遍 extApiTap（窗口没了也照喂）
```

回复怎么配对（`pure/extapi.ts` 的 `ReplyTracker`，按**回合**记账，不靠正文也不靠回放）：CLI 不会在 SDK 流上回放被注入的提示（E2E 实测），所以 `request-id` 只是写进气泡和历史、不参与配对。

| 投递那一刻 | 请求变成 | 什么时候收尾 |
| --- | --- | --- |
| 目标会话空闲 | `current`（它自己开的回合） | 这条回合的 `result`；正文 = 这期间主循环的助手文本 |
| 目标会话在跑 | `pending`（CLI 那边排队） | 当前回合 `result` 之后：引擎读 jsonl 报 `queued-absorbed` → `absorbed`；否则下一条助手输出到达 = 队首开跑 → 升成 `current`，等它自己的 `result` |
| 会话回到空闲 / 停掉 / 出错 | 还没等到自己回合的全部收掉 | `absorbed`（或 `interrupted` / `error`），正文按时间切 |

顺带修了引擎里一个老问题（`pure/stream.ts`）：回合结束、还排着消息时引擎会保持 running 等"流上回放 user 提示"，而 CLI 根本不回放，只能靠 10 秒兜底计时器才报空闲——排队消息的回答完了，会话还要多"运行" 10 秒；新回合超过 10 秒又会在回合中途误报空闲。现在新回合的第一条输出一到（`queuedTurnStarted`）就认出"队首开跑了"。

## 2. 安全模型

和 `hooks.ts` 那个监听 `0.0.0.0`、不鉴权的回调服务 **分开起、不共用端口**。

| 项 | 做法 | 目的 |
| --- | --- | --- |
| 监听地址 | `127.0.0.1:<端口>`；另外在 WSL vEthernet 的 Windows 侧 IP 上用同一端口尽力再绑一个。端口默认每次启动随机，设置里可以固定（见 §2.1）。**局域网模式**（`extapiLan`，缺省关，见 §2.1）改绑 `0.0.0.0`，局域网设备（手机等）可直连 | 默认只有本机和 WSL 能连到；开了局域网模式 = 整个局域网凭令牌可连 |
| 令牌 | 请求头 `Authorization: Bearer <token>`；比对走 sha256 + `timingSafeEqual`。令牌默认每次启动随机生成 64 位十六进制，设置里可以固定（见 §2.1） | 别的本机用户 / 进程拿不到令牌就调不了 |
| 令牌文件 | `<数据目录>/extapi.json`：`{ port, token, pid, urls, file, wslFile, lan }`；写出后用 `icacls` 去继承、只留当前用户 + Administrators（失败或把文件弄成读不了就回退成继承权限） | 外部程序从这里取端口和令牌 |
| `Origin` | 只要带了这个头就 403 `origin`（局域网模式下也照旧全拒） | 网页里的脚本调不了 |
| `Host` | 必须是 `127.0.0.1:<port>` / `localhost:<port>` / `<vEthernet IP>:<port>`；局域网模式下 **IPv4 字面量（可带端口）也认**（手机连的就是 `http://<IP>:<端口>`），域名仍拒，否则 403 `host` | 防 DNS 重绑定（重绑定靠域名解析到本机，域名不认 + Origin 全拒，两条路都堵着） |
| 请求体 | 超过 1MB → 413 | — |
| 频率 | 同一个自报名字每小时 120 条，超出 429 | 失控的脚本刷不穿会话 |
| 日志 | `logs/cc2desk.log`，标签 `extapi`；不记令牌、不记正文，只记 id / 会话 id / 字数 / 等待时长；被拒请求同类 10 秒记一条 | 日志不泄密 |

- 数据目录：打包版 `<exe 所在目录>/data`，开发版 `<仓库>/dev-data`。
- `wslFile` 是同一个文件在 WSL 里的路径（`/mnt/<盘符>/…`），WSL 里的程序直接读它。
- 应用退出、或设置里关掉开关 → 服务停、`extapi.json` 删除（只删 `pid` 是自己的那份）。改固定端口 / 令牌导致重启的间隔里文件会先删后写，外部程序读不到文件时稍等重试。
- 「验证实例」（`verifyMode` / `hiddenVerify`）里不启动。

### 2.1 设置：固定端口 / 固定令牌

设置弹窗里「外部接口」开关下面有两格（`src/main/settings.ts` 的 `extapiPort` / `extapiToken`，存在 `<数据目录>/cc2desk-settings.json` 明文里，用户已认可令牌在界面上可见）：

| 设置 | 留空（默认） | 填了 | 校验 |
| --- | --- | --- | --- |
| 固定端口 | 每次启动随机端口 | 每次都监听这个端口 | 1–65535 的整数；主进程 `saneExtPort` 兜底，不合法的当 0 |
| 令牌 | 每次启动随机 64 位十六进制 | 用这个令牌 | 可见 ASCII（`[\x21-\x7e]+`，不含空格），最长 256；主进程 `saneExtToken` 兜底，不合法的当空 |
| 允许局域网连接（`extapiLan`） | 关：只绑回环 + WSL 网卡 | 开：绑 `0.0.0.0`，`urls` 里追加本机所有局域网 IPv4，Host 校验放宽到 IP 字面量 | 布尔；切换视同端口变化 → 服务重启。开了以后令牌是唯一门槛，建议配合固定令牌 |

局域网模式是给移动端 / 局域网设备直连用的（cc移动端项目一阶段）：手机等同一局域网里的设备拿 `http://<电脑IP>:<端口>` + 令牌就能调这套接口。`extapi.json` 里的 `lan` 字段和 `urls` 会如实反映。注意 `0.0.0.0` 模式下 `icacls` 对 `extapi.json` 的保护不变（文件还是只给本用户读），令牌别外泄。

弹窗里同时显示 **当前** 的地址和令牌（`extApiInfo()` 给的是服务此刻真正在用的，不是输入框里的值），各带一个「复制」按钮；「生成」按钮随手填一个随机令牌。

保存后的生效规则（`applyExtApi`，`settings:set` 会等它，最多 8 秒）：

| 改了什么 | 做什么 | 代价 |
| --- | --- | --- |
| 固定端口变了，或端口 / 令牌在「固定 ↔ 随机」之间切换 | 服务重启 | 内存里的回执没了（没取走的 `reply` 查不到了）；进行中的会话不受影响 |
| 固定令牌改成另一个固定令牌 | 不重启，直接换（`extApiRetoken`） | 无；旧令牌立刻 401 |
| 固定端口被占用（`EADDRINUSE` 等） | 退回随机端口照常启动，`extApiInfo().fallback = true`，弹窗里红字提示「固定端口 N 被占用，这次用的是随机端口」 | 外部程序得重新读 `extapi.json`（`extapi.json` 永远写的是实际在用的端口，所以照常读文件就不受影响） |

- 输入不合法（端口超范围、令牌带空格 / 中文 / 超长）在弹窗里报错、不保存，原来的设置不动。
- 弹窗每次打开都重新拉一遍当前地址 / 令牌。

### 2.2 使用说明（设置里的「详情」）

设置弹窗里「外部接口」是一组设置（见下），组的大标题本身就是开关（勾上 = 开），旁边一个「详情」（`[data-testid="settings-extapi-doc"]`）。点「详情」打开说明窗（`src/renderer/src/ExtapiDoc.tsx`，`[data-testid="extapi-doc"]`）：盖在设置弹窗上面的第二层弹窗，关闭它设置弹窗原样还在（Escape 和点遮罩也只关这一层）。内容就是本文档第 3 节给调用方看的版本：

- 怎么连：地址（本机 / WSL 各一个）、`Authorization: Bearer <令牌>`、配置文件路径（Windows 路径和它在 WSL 里的 `/mnt/<盘符>/…` 路径，`extApiInfo().wslFile`）、只能发内置会话、出错时的 JSON 形状。
- 5 个接口一张表；`POST /v1/send` 的请求字段、返回字段、常见错误码。
- PowerShell 和 bash 两个例子，带「复制」按钮。例子里的地址和令牌用**当前真正生效的值**填好，复制出去就能跑；服务没开时是占位符，底下有一行黄字提示。

说明窗不存任何状态，全靠传进来的 `extApiInfo` 渲染，所以不会和弹窗里的地址 / 令牌对不上。

### 2.3 设置弹窗的布局

设置弹窗（`.modal.settings-modal`）分三段：标题、会自己滚的正文（`.set-body`）、固定在底下的取消 / 保存（`.set-actions`）——正文滚到哪按钮都在。

正文里每一类设置是一组 `.set-group`（大标题 `.set-title` + 细项），组和组之间一条横线，顺序：会话、WSL、ClawdMochi 桌面状态灯、会话配置文件、外部接口、应用更新。弹窗里只留操作必需的说明，实现细节（增量更新 / 回滚、更新服务器的目录结构、状态灯的几个状态、接口怎么鉴权）不写在弹窗里。

保存被拦下时（端口 / 令牌不合法），原因显示在底部按钮的正上方（`.set-err`），不跟着正文滚走。

**WSL 能连哪个地址**：WSL2 是 NAT 网络，够不到 Windows 的 `127.0.0.1`。WSL 里的程序要用 `urls` 里的第二个地址（vEthernet IP）。这个 IP 在 Windows 重启 / WSL 重启后会变，所以每次启动都重新探测、重新写进 `extapi.json`——**不要缓存**，每次读文件。没有 WSL 的机器上没有这个地址。

## 3. 接口

所有响应都是 JSON。出错时 `{ "error": { "code": "...", "message": "中文说明" } }`。

### `GET /v1/status`

`{ ok, pid, sessions }` — 探活用。

### `GET /v1/sessions`

```
{ sessions: [ { id, name, cwd, host, hostLabel, busy, bypass, builtin } ] }
```

只列 **本进程打开着的内置模式会话**（`builtin: true`）。`hostLabel` 是 `windows` / `wsl:<user>` / `ssh:<name>`。`bypass: true` 表示这个会话是跳过权限确认的，外部消息进会让它不经确认就执行——调用方自己掂量。

`name` 和**侧栏标题同一套规则**：用户在界面上改过名 → sidecar 里的自定义标题；没改过 → jsonl 头推导的标题；都拿不到 → 回落目录名 / 注册名。`POST /v1/send` 按名字发送时两种名字都认（这里暴露的 `name` 和回落前的原名）。

### `POST /v1/send`

请求：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `to` | 是 | 目标会话的 id 或名字（名字大小写不敏感；前面带 `@` 会去掉） |
| `message` | 是 | 正文。超过 20 万字符截断，响应里 `truncated: true` |
| `name` | 否 | 自报名字，显示在会话里的气泡上；默认 `external`，最长 60 字符 |
| `summary` | 否 | 摘要，目前不显示 |
| `wait` | 否 | 最多等多少毫秒拿回复，默认 0，上限 600000 |

响应：

```
{ id, sessionId, state, reply?, absorbed?, interrupted?, error?, stale?, name, host, truncated? }
```

- `state`：`current`（会话正在回这条：投递时空闲的请求立刻就是这个状态）→ `done`；投递时会话在跑的请求先是 `pending`（排队），轮到它才变 `current`。
- `reply`：这一回合主循环的助手正文，工具调用、思考不算。
- `absorbed: true`：没轮到自己的回合——消息被正在跑的那一轮顺手读了（`reply` 是投递之后到那一轮结束之间的正文，可能是空的），或者排队中被丢掉了。**不是失败**，但别指望 `reply` 里有完整回答。
- `interrupted: true`：会话被停掉了，这一轮没回完。
- 同一个会话连续发多条：按先后各占一个回合，`reply` 互不串。
- `error`：会话这一轮出错的原因。
- `stale: true`：等了 30 分钟没等到对应的回复（`GET /v1/replies/:id` 才会看到）。
- `wait` 到点还是没好 → 返回当下的 `state`，拿 `id` 去 `GET /v1/replies/:id` 轮询。

错误码：

| HTTP | code | 意思 |
| --- | --- | --- |
| 400 | `bad-json` / `bad-request` | 不是 JSON；缺 `to` / `message` |
| 401 | `unauthorized` | 没带令牌或令牌不对 |
| 403 | `origin` / `host` | 带 `Origin`，或 `Host` 不是本机地址 |
| 404 | `not-found` / `no-route` | 没有这个会话；没有这个接口 |
| 409 | `not-builtin` | 会话开着，但是终端模式（TUI）打开的，收不了 |
| 409 | `ambiguous` | 多个会话同名，响应带 `error.candidates[]`，改用 id |
| 409 | `undelivered` | 目标所在侧拒收（连接断了、daemon 不在等） |
| 413 | `too-large` | 请求体超过 1MB |
| 429 | `rate-limited` | 这个名字一小时内已发 120 条 |
| 503 | `unreachable` | 目标所在侧连接异常 |

### `GET /v1/replies/:id`

`POST /v1/send` 返回的 `id`（`ext_<16 位十六进制>`）查回执，字段同上（没有 `name` / `host` / `truncated`）。不认识 → 404 `unknown-id`。回执只在内存里，cc2desk 重启就没了。

### `GET /v1/sessions/:id/messages?after=N&limit=M`

```
{ sessionId, after, count, limit?, messages: [ { index, role, text | tool…, timestamp, from?, requestId? } ] }
```

会话历史（读 jsonl 全量，`count` 是总条数），只要带正文的条目。`index` 是在整个历史里的位置，`after=N` 只要 `index >= N` 的，用来增量拉。

`limit=M`（可选）：只返回**最后 M 条**（长会话首屏别拉全量），`count` 仍是总条数，响应里回显 `limit`。不传 = 全量（老行为）。典型用法：首屏 `?after=0&limit=50`，之后 `?after=<最后一条的 index+1>` 增量拉、不带 limit。

- `role: 'user' | 'assistant'`：`text` 是正文。
- 外部消息和协作消息：多一个 `from`（来源名字），外部消息再多一个 `requestId`（就是 `/v1/send` 的 `id`）。
- `role: 'tool'`：`{ tool, isError }`；`role: 'result'`：`{ subtype, interrupted }`。

## 4. 会话那边看到什么

外部消息以一条带包装的 user 消息进入会话的输入队列：

- 会话 **空闲** → 立刻开始新一轮，气泡上显示「来自 <name>（外部程序）」。
- 会话 **正在跑** → 排在 CLI 的输入队列里，等当前这轮结束后作为新的一轮跑；如果正好卡在工具调用的间隙，会被当前这轮顺手读掉（`absorbed`）。

CLI 不会在 SDK 流上回放这条注入的提示，所以回执不靠流上的标记配对，而是按回合记账（见 §1）。会话里的助手照常回答就行，不需要知道是谁问的；`request-id` 写在气泡和历史里（`GET /v1/sessions/:id/messages` 的 `requestId`），方便对账。

## 5. 例子

Windows（PowerShell）：

```powershell
$s = Get-Content "<数据目录>\extapi.json" -Raw | ConvertFrom-Json
$h = @{ Authorization = "Bearer $($s.token)" }
Invoke-RestMethod "$($s.urls[0])/v1/sessions" -Headers $h
$b = @{ to = "<会话 id 或名字>"; message = "看一下 src/a.ts 有没有空指针"; name = "ci"; wait = 120000 } | ConvertTo-Json
Invoke-RestMethod "$($s.urls[0])/v1/send" -Method Post -Headers $h -ContentType "application/json; charset=utf-8" -Body $b
```

WSL（bash）：

```bash
S=$(cat /mnt/<盘符>/…/data/extapi.json)
URL=$(echo "$S" | grep -o '"http://[0-9.]*:[0-9]*"' | grep -v 127.0.0.1 | head -1 | tr -d '"')
TOK=$(echo "$S" | grep '"token"' | cut -d'"' -f4)
curl -s "$URL/v1/sessions" -H "Authorization: Bearer $TOK"
```

## 6. 现在的范围

- **只收不发**：外部只能发消息、取回复，收不到会话主动推的东西（没有 webhook / 订阅）。要双向的话，用 `GET /v1/sessions/:id/messages?after=N` 增量拉。
- **只能找打开着的内置会话**。终端模式的会话没法注入消息；没打开的会话不会被自动打开。
- **没有「停止会话」之类的控制接口**。v1 只做收发。
- **跳过权限的目标也能发**（`bypass: true` 会标出来）。这是用户自己开的会话，不另外拦。
- 回执和频率计数都在内存里，重启即清。
