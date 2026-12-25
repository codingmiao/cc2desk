# cc2desk ↔ 网关 中继协议 v0（定稿）

> 状态：v0 已经「网关开发」评审通过（2026-12-25），§8 五个问题已拍板、四条补充意见已融入，本文即定稿。
> 适用：**下一版**（NAT 场景，桌面端出站中继）。当前 v1 联调走纯反代，本协议不启用。
> 约束：手机↔网关维持现有 ExtAPI 契约一字不改；本协议只定义「网关 ↔ 桌面」内部协议。
> 桌面端骨架参照：`src/main/remote.ts`（退避重连/会话恢复）、`src/shared/remote-protocol.ts`（版本握手）、
> `src/main/pure/extapi.ts`（ReplyTracker 按回合记账）、`src/main/extapi.ts`（HTTP 服务端语义）。

## 0. 角色与传输

| 角色 | 职责 |
| --- | --- |
| 桌面端出站客户端（新模块，拟 `src/main/relay.ts`） | 主动 HTTPS 连网关：注册、长轮询拉命令、回传结果/增量 |
| 网关 | 存命令队列 + 结果/增量暂存；对手机维持 ExtAPI 语义（`/v1/send`、`/v1/replies/:id`、`/v1/sessions/:id/messages?after=N`） |

- 传输：普通 HTTPS 请求/响应，**不用 WebSocket**（v0 从简；后面要实时性再升级 SSE/WS，契约不动）。
- 桌面端单循环双向复用：同一循环里 `GET poll`（hold 长轮询）+ `POST report`（批量回传）。
- 方向只有桌面→网关出站；网关永不主动连桌面。

## 1. 注册与凭据（desktopId）

```
POST /relay/v1/register
{ registerCode, deviceName, appVersion, relayProtocol }
→ 200 { desktopId, credential, issuedAt }
```

- 注册码：网关管理端生成，一次性、短时效（建议 10 分钟）。用户在 cc2desk 设置「网关连接」里粘贴。
- 凭据落盘：`<数据目录>/relay.json`（`{ gatewayUrl, desktopId, credential }`），保护级别同 `extapi.json`
  （icacls 只留当前用户 + Administrators）。明文、界面可见可复制（用户已认可 ExtAPI 令牌可见的先例）。
- 此后所有请求带 `Authorization: Bearer <credential>`；TLS 标准校验（公网 CA，按已定①）。
- **register 幂等**（评审 a）：同 `registerCode` + 同 `deviceName` 在时效内重试 → 网关重发**同一** credential，
  桌面可安全重试网络超时（码已消费但桌面没拿到凭据的场景不用重新生成）。
- **吊销/轮换**：管理端吊销 → 桌面在**任何** `/relay/v1/*` 端点收到 401 `credential-revoked`（评审 d：poll/report 统一）
  → 停轮询、设置界面红字提示；轮换 = 重新走注册（新 credential 生效，旧的立即失效，无宽限期——桌面在线时重注册很快）。

## 2. 拉命令：长轮询

```
GET /relay/v1/poll?wait=25&cursor=<lastReportedSeq>
Headers: Authorization, X-CC2Desk-Relay: 1
```

- 网关 hold ≤30s（建议 25s + 服务端随机抖动 0–5s，防多桌面重连风暴），有命令立即返回。
- 响应：

```
{ frames: [ <frame>... ], nextSeq, holdMs? }
frame = { kind: 'cmd', ... } | { kind: 'ctrl', ... }
cmd = { id, kind: 'send', args: { to, message, name?, wait? }, issuedAt }
ctrl = { type: 'ping' } | { type: 'server-shutdown', retryAfterMs } | ...
```

- `to` 沿用 ExtAPI 语义：会话 id 或名字（桌面端按现有 `deliverTo` 路由，显示名/花名册名都认——修复①已上）。
- cmd `id` 网关生成（uuid），全局唯一。

## 3. 回传与幂等

```
POST /relay/v1/report
{ cursor, results?: [...], events?: [...], snapshot?: {...} }
→ 200 { ackSeq, needResync?: false }  | 410 { error: 'cursor-gap', sinceSeq }
```

- `results`：命令执行结果，`{ id, ok, receipt }`；`receipt` = ReplyTracker 视图快照
  `{ state: 'current'|'done'|'pending'|..., reply?, absorbed?, interrupted?, error? }`。
  手机拿 `/v1/replies/:id` 轮询时网关直接回这个暂存（未 done 的回 pending 语义）。
- **幂等**：桌面端记已处理 cmd id 的 LRU（建议 1000 条）；重复命令**不再执行**，直接回传上次的 result。
  网关重试/桌面重发都不产生第二次投递。
- `events`：增量上报（见 §4）。
- `snapshot`：重连对账用（见 §5）。

## 4. 增量上报（读侧缓存）

- **seq 由网关分配**（评审 b，桌面侧同意）：桌面只保证**批内顺序**，且 report **串行化**（同一时刻只有一个在途，
  回 ack 再发下一批）→ 网关到达序 = 桌面发送序，per-desktop 单调分配 seq。
  **桌面零持久状态**：cursor 就是上次 report 拿到的 ackSeq（内存即可），重启后从网关 `nextSeq` 恢复；
  重启缺口由"重连即推 snapshot"（§8.4 已拍板）兜住，不靠桌面自发 seq 补拉。
- event = `{ seq(网关填), sessionId, type, payload }`。
  - `type: 'message'`：payload 与 ExtAPI messages 条目同构 `{ index, role, text|tool…, timestamp, from?, requestId? }`；
  - `type: 'turn-end'`：payload = 该回合收尾后的 receipt 快照（ReplyTracker 记账的自然产物）；
  - `type: 'session-status'`：`{ busy, state }`（手机侧「正在输入」灯）。
- 事件来源 = 现有 `extApiTap`（每条 LiveEvent 已经过一遍），中继只是多一个消费者，不改会话引擎。
- 网关按 `(desktopId, sessionId)` 存事件流，手机 `?after=N` 由网关用自己的游标答——**对手机就是原 ExtAPI**。

## 5. 断线补偿（gap → 重连对账）

- 正常：桌面带 `cursor`（已 ack 的 seq），网关从 cursor 之后发命令、ack 新 seq。
- 网关存不下那么多历史 / 桌面离线太久 → `report` 回 `410 cursor-gap`：
  1. 桌面重连后发 `snapshot`：每个**打开着的内置会话**的 `{ sessionId, name, busy, lastEvents: 最近 ≤500 条 }`；
  2. 网关按 `(sessionId, index)` 去重合并（messages 的 index 天然幂等键）；
  3. 回执（replies）不补偿——网关暂存过期就按现有语义回 `unknown-id`（和 cc2desk 重启即清一致）。
- 命令补偿不需要桌面参与：命令存在网关侧队列（TTL 建议 30 分钟），桌面上线拉走；过期 → 手机侧
  `/v1/send` 得 `503 desktop-offline`（新错误码，手机↔网关契约**新增**错误码、不改既有字段——需要移动端知情）。
- **桌面在线语义**（评审 c）：`GET /v1/status` **新增字段** `{ ok, desktopOnline, lastSeenAt }`（只加不改既有字段），
  网关按最近一次 poll/report 时间判定；和 `503 desktop-offline` 一起由网关开发同步移动端知情。

## 6. 版本握手

- `register` 请求带 `relayProtocol: 1`；此后每个请求带 `X-CC2Desk-Relay: <n>` 头。
- 版本不兼容 → 网关回 `426 upgrade-required { minVersion }`，桌面停止轮询、设置界面提示升级 cc2desk。
- 与 `REMOTE_PROTOCOL_VERSION` 同一思想：常量单点定义，两端 import 同一份（桌面端放 `src/shared/relay-protocol.ts`，
  若网关是别的语言栈则各自维护常量 + 集成测试卡版本一致）。

## 7. 桌面端实现要点（我这边）

- 连接管理照 `remote.ts`：指数退避 1s→60s、网络恢复立即重连、连续失败上限后拉长间隔；
- 长轮询用 https + AbortController；应用退出全部 abort；遵守 main 进程定时器规矩（不用 unref）；
- 设置新增「网关连接」组（开关 + 网关地址 + 注册码粘贴 + 状态/错误显示），`applyRelay` 式"改配置→重启循环"，同 `applyExtApi`；
- 日志 `logs/cc2desk.log` 标签 `relay`：不记令牌、不记正文，只记 id/字数/耗时；
- 与局域网直连（extapiLan）**并行不冲突**：两条通道各自独立，手机用哪条由 App 的 baseUrl 决定。

## 8. 原待定问题（2026-12-25 网关开发已拍板）

1. **desktopId：一装一 ID**——注册时网关生成，绑数据目录（双开 = 两套 data/ = 两个 ID），用户靠 deviceName 区分。
2. **队列/限流算网关头上**——每名字每小时 120 条限流由网关按 ExtAPI 同规则实现；命令队列 per-desktop 上限
   （建议 200 条待转发），超限手机侧 `/v1/send` 回 429/503（ExtAPI 风格错误体）。均为网关侧工作量。
3. **bypass 原样保留**，列表带 busy/bypass 标记。
4. **上线即推会话列表快照：要**——轻量版（只列表不含 events）；重连/首连都推。
5. **v0 不加 stop**，与现有 ExtAPI 保持一致。

补充意见（已融入正文）：a → §1 register 幂等重发；b → §4 seq 由网关分配、桌面串行 report、零持久状态；
c → §5 /v1/status 加 `desktopOnline` / `lastSeenAt`；d → §1 所有 `/relay/v1/*` 的 401 统一按凭据失效处理。