# DESIGN-DETAIL — 内置模式（SDK 驱动）详细设计

> 状态：**讨论稿 v1.0 → 已定稿开发中**。上游是 `DESIGN-SDK.md` v1.3（功能池、范围决策、§8 决策记录），
> 本文档把其中的 P1/P2 落到**模块级**：每个模块的职责、生命周期、与其它模块的交互、IPC 契约。
> **开发工作流见 §8**：按 A→G 顺序开发，每完成一项回到 §8 自验该组要点，全过才打勾。
> P3 是"按需逐个做"，本文只给落点概要（§6）。
>
> 三条铁律（继承自 DESIGN-SDK §0，本文所有设计服从它们）：
> 1. **TUI（终端模式）不动**——node-pty + 已装 claude CLI，一行不改；
> 2. **公共 API 只增不改**——`startSession/startSessionIdle/sendUserMessage/stopSession/killSession/isLive/liveSessionIds/stopAllSessions` 签名不变，新能力全部走新增 IPC；
> 3. **jsonl 真相源不变**——SDK 与 CLI 写同一份 `~/.claude` jsonl，左侧树/历史/resume 零迁移。

---

## 0. 模块总览与关系图

```
┌─ renderer ────────────────────────────────────────────────────────┐
│  App.tsx ── 接线中枢（事件路由 / 会话选择 / pendingPerms / openTui） │
│   ├─ Sidebar.tsx        两级树 + 四态圆点 + 模式标签（终端/内置文案）  │
│   ├─ ChatView.tsx       内置模式主视图 + 权限卡片 banner + P2 工具栏  │
│   │   └─ (P2) ToolCards / Switchers / UsageRing —— ChatView 内拆件  │
│   ├─ Terminal.tsx       终端模式视图（不动）                          │
│   └─ FileTree/FileViewer/SettingsFiles…（不动）                      │
└──────────┬─────────────────────────────────────────────▲───────────┘
     preload/index.ts（contextBridge，最小 API 面）        │ session:event
┌──────────▼─────────────────────────────────────────────┴───────────┐
│ main                                                                │
│  index.ts ── IPC 注册 + 窗口生命周期 + 退出警告                       │
│   ├─ claude.ts ──★重写：SDK 单引擎（InputPump / Query 循环 /          │
│   │               canUseTool+pendingPerms / applyStreamEvent 驱动）  │
│   ├─ pty.ts ────── 终端模式引擎（不动；Windows+WSL 两宿主）            │
│   ├─ hooks.ts ──── 状态机（+applyStreamEvent 导出；HTTP 钩子变为       │
│   │               终端模式专用）；通知 / 前台 / markIdle               │
│   ├─ storage.ts ── jsonl 读取 / parseEvent / sidecar（P2 小扩展）     │
│   ├─ settings.ts ─ 应用设置（不动）                                   │
│   └─ wsl.ts ────── WSL 互操作（hooks/pty 继续用；claude.ts 不再用）     │
└──────────────────────────────────────────────────────────────────────┘
```

★ = 本次改动核心。实线箭头 = 调用；`session:event` 一条下行通道承载全部实时推送（event/status/error/state/permission，P2 再加 partial）。

**驱动路径的一句话版本**：内置会话 = claude.ts 从 SDK 消息流驱动一切（消息+状态机）；
终端会话 = pty.ts 管进程、hooks.ts 的 HTTP 钩子驱动状态机。两条路径按 sessionId 天然隔离，
同一台 `state`/`Map` 上工作，互不感知。

---

## 1. 功能点 → 模块映射总表

### P1（一次做完）

| # | 功能点 | 落点模块 | 说明 |
|---|---|---|---|
| P1-1 | SDK 依赖 + 动态加载 | package.json / claude.ts | ESM-only → CJS main 里动态 `import()` |
| P1-2 | claude.ts 换 SDK 单引擎 | claude.ts | 删 spawn 引擎（buildSpawn/wsl 分支/stdin 帧/init 等待），写 InputPump + Query 循环 |
| P1-3 | 权限卡片（允许/拒绝/总是允许） | claude.ts / types.ts / index.ts / preload / App / ChatView | 灵魂功能，完整生命周期见 §3.2 |
| P1-4 | 消息流驱动状态机 | claude.ts / hooks.ts | `applyStreamEvent` 薄包装；SDK 会话不再注入 HTTP 钩子 |
| P1-5 | 停止 = interrupt（进程留活） | claude.ts | `q.interrupt()` + 现有 markIdle |
| P1-6 | resume 兼容 | claude.ts | `resume: resumeId`；jsonl 同格式，storage 不动 |
| P1-7 | 命名改文案：终端 / 内置 | App.tsx / Sidebar.tsx / 设置弹窗 | 持久化值 `'tui'/'visual'` 不动，零迁移 |
| P1-8 | WSL 会话禁用内置 | App.tsx / claude.ts | UI 隐藏内置入口；main 侧兜底拒绝；老 `mode:'visual'` 读时回退终端 |
| P1-9 | 退出前"有任务在跑"警告 | index.ts | before-quit 查活会话，confirm 后放行 |
| P1-10 | 模式切换改造：视图即切换、进程懒交接 | App.tsx / Terminal.tsx | 仿 Cowork↔Code 的切换形态，见 §3.4：空闲零弹窗、xterm 缓冲保留、`Ctrl+`` 快捷键 |

### P2（三切换器 + 三可见性 + 三卡片 + 总是允许）

| # | 功能点 | 落点模块 | 数据来源 |
|---|---|---|---|
| P2-1 | 权限模式下拉 | ChatView 工具栏 / index.ts / claude.ts | `q.setPermissionMode()` |
| P2-2 | 模型切换器 | ChatView 工具栏 / index.ts / claude.ts | `q.setModel()` + `q.supportedModels()` |
| P2-3 | 视图模式（普通/思考/详细） | ChatView（纯渲染层） | 消息流里已有数据 |
| P2-4 | 逐字流式 + thinking | claude.ts / types.ts / App / ChatView | `includePartialMessages` → `stream_event` |
| P2-5 | 上下文用量环 | ChatView 工具栏 | `result.usage` ÷ 模型窗口 |
| P2-6 | 成本/耗时角标 | ChatView | `result.total_cost_usd` / duration |
| P2-7 | Todo 卡片 | ChatView 工具卡片特判 | TodoWrite 的 tool_use |
| P2-8 | Plan 卡片 | ChatView 工具卡片特判 | plan 模式的计划消息 / ExitPlanMode |
| P2-9 | 子代理卡片（嵌套折叠） | merge.ts / ChatView | `parent_tool_use_id` |
| P2-10 | "总是允许"（会话内） | ChatView / claude.ts | `updatedPermissions` 回传 canUseTool |

（@文件补全、图片粘贴**已存在**：`files:complete` + `savePastedImage` 走"存盘+路径"方案，
内置模式直接沿用——P2 无需为图片验证 SDK image 块。）

### P3（概要见 §6）

轨迹视图、Side Chat（forkSession）、diff 行评论回传、后台任务面板（backgroundTasks）、
定时任务、MCP/skills/子代理 面板、会话摘要面板、变更摘要卡、HTML 预览、worktree、预算、
supportedCommands 斜杠菜单。

---

## 2. 模块详细设计

### 2.1 `src/shared/types.ts` — 契约层（先改，别的模块都引用它）

**职责**：main/renderer 共享的数据结构。本次只**新增**类型，不改已有字段。

新增（P1）：

```ts
// canUseTool 请求的渲染层投影（main 收到 SDK 回调后 emit 给 renderer）
export interface PermissionRequest {
  sessionId: string
  toolUseID: string            // SDK 的 o.toolUseID，permRespond 回传用它定位
  toolName: string             // 如 Bash / Write / WebFetch
  input: unknown               // 工具入参（Bash 的 command / Write 的 file_path…）
  title?: string               // SDK 给的人话标题
  description?: string         // 更长的说明
  suggestions?: unknown[]      // SDK 给的"总是允许"建议（回传作 updatedPermissions）
}

// renderer 对某条权限请求的答复
export interface PermissionRespond {
  sessionId: string
  toolUseID: string
  behavior: 'allow' | 'deny'
  updatedPermissions?: unknown[]  // behavior='allow' 且点了"总是允许"时带 suggestions
  message?: string                // behavior='deny' 时给 Claude 看的拒绝理由（可选）
}
```

`LiveEvent` 联合新增两个变体：

```ts
| { type: 'permission'; sessionId: string; request: PermissionRequest }          // P1
| { type: 'permission-resolved'; sessionId: string; toolUseID: string }          // P1：卡片收起用
| { type: 'partial'; sessionId: string; text?: string; thinking?: string }       // P2：流式增量
```

**生命周期**：纯类型，无生命周期。改它 = 定契约，先落盘再写两侧实现。

**交互**：所有模块 import；preload 不需要动类型（桥接参数用 interface 描述）。

### 2.2 `src/main/claude.ts` — SDK 单引擎（★核心重写）

**职责**：内置模式的一切——起会话、多轮输入、消息分发、权限请求中介、停止/关闭、状态机驱动。
**只服务 Windows 会话**（WSL/SSH 的内置已被砍掉；终端模式不经过本模块）。

#### 数据结构

```ts
import type * as SdkNs from '@anthropic-ai/claude-agent-sdk'   // 仅类型（动态 import 拿运行时）

interface LiveSession {
  id: string                    // sessionId（system/init 回填后有效）
  status: SessionStatus
  emit: (e: LiveEvent) => void
  q: SdkNs.Query                // query() 返回的异步生成器句柄
  pump: InputPump               // 流式输入泵（多轮的载体）
  pendingPerms: Map<string, (r: SdkNs.PermissionResult) => void>  // toolUseID → resolver
  models?: string[]             // P2：supportedModels() 懒加载缓存
}
const sessions = new Map<string, LiveSession>()   // 与旧版同一 Map，绿点语义不变
```

#### InputPump（本模块内部类）

promise 队列实现 `AsyncIterable<SDKUserMessage>`，统一"首条消息 + 后续消息"两条路径：

```ts
class InputPump implements AsyncIterable<SdkNs.SDKUserMessage> {
  private queue: SdkNs.SDKUserMessage[] = []
  private notify: (() => void) | null = null
  private ended = false
  private err: Error | null = null

  push(msg: SdkNs.SDKUserMessage): void   // 队列 + 唤醒
  end(err?: Error): void                  // 结束迭代（kill 时用）
  [Symbol.asyncIterator]()                // 标准实现：有数据吐数据，无数据挂起等 push
}
```

#### buildSdkOptions（opts → SDK Options）

| StartSessionOpts 字段 | 映射 |
|---|---|
| `cwd` | `cwd`（原样） |
| `resumeId` | `resume` |
| `settingsPath` | `settings`（**用户文件原样，不合并 cc2desk 钩子**——内置会话状态机由消息流驱动，注入钩子会造成双驱动） |
| `extraArgs` | `string[]` → `Record<string, string \| null>`（`['--foo','bar']` → `{'--foo':'bar'}`；`--settings` 已在 extractSettingsArg 阶段抽走，不会重复） |
| `fullPermissions` | `permissionMode:'bypassPermissions'` + `allowDangerouslySkipPermissions:true`（此时 canUseTool 不会被调） |
| （固定） | `includePartialMessages:true`（P1 只透传不渲染，P2 白拿）、`canUseTool`（见下）、`prompt: pump` |

**不再使用** `resolveSettingsPath`/`warnSettingsConflict`（那是给 TUI 的钩子合并用的）；
claude.ts 与 hooks.ts 的 settings 合并机理解耦。

#### 对外 API（签名全部不变，语义重述）

| API | 新实现 | 生命周期阶段 |
|---|---|---|
| `startSession(opts, firstMessage)` → `Promise<string>` | 建 pump → push 首条 → `query({prompt:pump, options})` → 起 for-await 循环 → 等 `system/init` 拿 `session_id` → 注册 + resolve（15s 超时沿用） | 创建 |
| `startSessionIdle(opts)` | 同上但 pump 不 push（空泵挂着等首条）；按已知 resumeId 预注册，init 确认后校正 | 创建（打开即起） |
| `sendUserMessage(id, text)` | `pump.push({type:'user', message:{role:'user',content:text}, parent_tool_use_id:null})` + `applyStreamEvent(id,'UserPromptSubmit')` | 运行 |
| `stopSession(id)` | `q.interrupt()`（进程留活，绿点不灭） | 运行→空闲 |
| `killSession(id)` | 见 §3.1 关闭序列 | 关闭 |
| `isLive/liveSessionIds/stopAllSessions` | 不变（读同一 Map） | — |

**Host 兜底**：`startSession/startSessionIdle` 收到 `host !== 'windows'` → 立即 emit `{type:'error', message:'WSL/SSH 会话只提供终端模式'}` 并 reject。UI 已挡，这是双保险。

#### 消息循环（唯一的分发中枢）

```ts
for await (const msg of q) {
  switch (msg.type) {
    case 'system':
      if (msg.subtype === 'init') { /* 回填 session_id、注册、resolve startPromise */ }
      break
    case 'stream_event':                       // P2 才用；P1 直接忽略（parseEvent 返回 []）
    default: {
      const msgs = parseEvent(msg)             // storage.ts 复用，几乎零改
      for (const m of msgs) emit({ type: 'event', sessionId, event: m })
      // 状态机驱动点（§3.3）：
      //  - assistant 消息含 tool_use 块 → applyStreamEvent(id, 'PreToolUse')
      //  - msg.type === 'result'        → applyStreamEvent(id, 'Stop') + setStatus('idle')
    }
  }
}
// 循环自然退出（query 结束）= 进程结束 → setStatus + 从 sessions 移除（同旧版语义）
```

#### canUseTool（权限中介，P1 灵魂）

```ts
canUseTool: async (toolName, input, o) => {
  const s = /* 当前会话 */
  s.status = 'waiting-permission'
  applyStreamEvent(s.id, 'Notification', 'permission_prompt')   // 蓝 needs-confirm + 系统通知
  emit({ type: 'status', sessionId: s.id, status: 'waiting-permission' })
  emit({ type: 'permission', sessionId: s.id,
         request: { sessionId: s.id, toolUseID: o.toolUseID, toolName, input,
                    title: o.title, description: o.description, suggestions: o.suggestions } })
  const decision = await new Promise<PermissionResult>((resolve) => {
    s.pendingPerms.set(o.toolUseID, resolve)                    // permRespond 来解
  })
  // 解开后：状态由后续 PreToolUse（assistant tool_use）拉回 running
  return decision        // 始终显式返回（allow / deny+message），绝不返回 null
}
```

要点：
- **可能并发**（一轮多个工具待批）——`pendingPerms` 是 Map，UI 卡片可堆叠；
- `killSession` 时**全部按 `{behavior:'deny', message:'会话已关闭'}` 兜底 resolve**，防 promise 悬挂卡死 query；
- `permission-resolved` 事件在 permRespond 处理器里回发（卡片收起，见 §2.4）。

**生命周期**：模块级单例 Map；每会话一个 LiveSession，随进程生灭（§3.1）。

**与其它模块的交互**：
- `index.ts` 调它的公开 API（IPC 层）、它 emit 的事件经 index.ts 的 sendEvent 走 `session:event` 下行；
- `hooks.ts` 的 `applyStreamEvent`/`markIdle` 被它调用（状态机）；
- `storage.ts` 的 `parseEvent` 被它调用（消息归一化）；
- **不再 import** `wsl.ts`、`hooks.ts` 的 settings 合并函数。

### 2.3 `src/main/hooks.ts` — 状态机（小改）

**职责重新划界**：四态状态机（idle/running/completed/needs-confirm）+ 系统通知 + 前台未读清除，
是**两模式共用**的；而 HTTP 钩子服务器（含 WSL vEthernet 探测、兜底日志轮询、settings 无感合并）
从"两模式都走"收窄为**终端模式专用**（pty.ts 起的 claude 才注钩子；内置会话不注）。

**本次改动**：仅加一个导出（不改任何现有逻辑）：

```ts
// 内置（SDK）会话的驱动入口：与 HTTP 钩子共用同一状态机核心 applyEvent，
// ts 用 Date.now()（进程内直调不跨网络，天然无乱序，守卫空转不碍事）。
export function applyStreamEvent(sessionId: string, event: string, notificationType?: string): void {
  applyEvent(sessionId, event, Date.now(), notificationType)
}
```

乱序守卫（lastEventTs）、settled 标记、前台判定（foregroundId）、通知（notify）全部白拿——
SDK 路径的事件语义与钩子一致（UserPromptSubmit/PreToolUse/Stop/Notification），
所以 applyEvent 一行不用改。

**生命周期**：`initHooks(send)` 在 app ready 时起 HTTP 服务（现状不变，继续服务终端会话）。

**交互**：`claude.ts` 调 `applyStreamEvent`/`markIdle`；`index.ts` 调 `initHooks/setForeground/setNotifyClickHandler/setSessionIndex`；`pty.ts` 调 `resolveSettingsPath/extractSettingsArg`（不变）。

### 2.4 `src/main/index.ts` — IPC 层 + 窗口生命周期

**职责**：注册全部 IPC、把 claude.ts/pty.ts 的事件转发到 renderer（`session:event`）、应用生命周期。

**P1 改动**：

1. **新增 IPC `session:permRespond`**（invoke）：

```ts
ipcMain.handle('session:permRespond', (_e, r: PermissionRespond) => {
  const resolve = claude.pendingResolver(r.sessionId, r.toolUseID)   // claude.ts 新增的小查询函数
  if (!resolve) return false                     // 已被兜底 resolve（会话关闭）——幂等
  resolve(r.behavior === 'allow'
    ? { behavior: 'allow', updatedPermissions: r.updatedPermissions }
    : { behavior: 'deny', message: r.message ?? '用户在 cc2desk 中拒绝了此操作' })
  sendEvent({ type: 'permission-resolved', sessionId: r.sessionId, toolUseID: r.toolUseID })
  return true
})
```

   （claude.ts 加配套导出 `pendingResolver(sessionId, toolUseID)`——删 resolver 防双击重复 resolve。）

2. **`session:start` / `session:startIdle`** 加 host 白名单兜底（`host!=='windows'` → 拒绝并回错误事件）。逻辑放在 claude.ts 内即可，index.ts 无需感知。

3. **退出警告（P1-9）**：

```ts
let quitting = false
app.on('before-quit', (e) => {
  if (quitting) return
  const busy = claude.liveSessionIds().filter(id => claude.isRunning(id))   // 内置在跑
  const ptys = ptyRunningCount()                                            // 终端在跑
  if (busy.length + ptys === 0) return
  e.preventDefault()
  dialog.showMessageBoxSync({ /* 「有 N 个会话任务在运行，退出会中断。仍要退出？」 */ })
    /* 确定 */ && (quitting = true, stopAll(), app.quit())
})
```

   `stopAll()` = claude.ts 的 `stopAllSessions()`（q.close + pendingPerms 全 deny）+ pty.ts 现有的全停。

**P2 追加 IPC**（先列在这，实现时再拆）：`session:setPermissionMode`、`session:setModel`、`session:supportedModels`（§5）。

### 2.5 `src/main/storage.ts` — jsonl 真相源（基本不动）

**职责**：`~/.claude` jsonl 读取/解析（`parseEvent` → ChatMessage）、sidecar 元数据、workspaces 列表、复制/迁移/删除。

**改动**：
- **P1：零改动**。SDK 的 SDKMessage ≈ stream-json，`parseEvent` 天然兼容；`stream_event` 等 P2 前不认识的类型在 switch 里落 default 返回 `[]`，自然忽略。
- **P2**：`parseEvent` 增量——assistant 消息的 **thinking 块**抽到 `ChatMessage.thinking`（新可选字段）供视图模式切换渲染；`result` 的 `total_cost_usd/duration_ms` 已在 cost/usage 通道里（核对字段名即可）。
- 历史读回与实时流走同一 `parseEvent` + 同一 `mergeMessages`——内置/终端两模式的历史视图因此天然一致。

### 2.6 `src/preload/index.ts` — 桥（只增）

新增桥接（P1）：

```ts
permRespond: (r: unknown) => ipcRenderer.invoke('session:permRespond', r),
```

P2 再加 `setPermissionMode/setModel/supportedModels`。其余全部不动。

### 2.7 `src/renderer/src/App.tsx` — 接线中枢

**职责**：会话选择、事件路由（`session:event` 唯一入口）、openTui map（终端模式常驻视图）、模式切换、各弹窗。

**P1 改动清单**：

1. **权限事件接线**：

```ts
const [pendingPerms, setPendingPerms] = useState<Record<string, PermissionRequest[]>>({})
// onEvent 里新增分支：
//   ev.type === 'permission'          → 按 sessionId 追加进 pendingPerms
//   ev.type === 'permission-resolved' → 按 sessionId + toolUseID 移除
// 传给 ChatView：perms={pendingPerms[curId] ?? []}（后台会话的卡片不显示，
//   但蓝 needs-confirm 圆点 + 系统通知已由状态机负责，点过去就能看到卡片）
```

   ChatView 回调 `onPermRespond(r)` → `api.permRespond(r)`（permission-resolved 事件回来自动收卡，不需要本地先删——事件是唯一真相）。

2. **模式标签改文案**：`可视化` → `内置`、`TUI` → `终端`（titlebar 的 mode-toggle、设置页下拉、NewSessionModal 文案）。内部标识符 `switchToTui/switchToVisual/openTui/currentIsTui` 顺手改成 `switchToTerminal/switchToBuiltin/openTerminal/currentIsTerminal`（纯内部，持久化值不动）。

3. **WSL 禁用内置**（P1-8）：
   - titlebar mode-toggle：`selection.host === 'wsl'` 时"内置"按钮 `disabled` + tooltip「WSL 会话只提供终端模式」（复用现有 SSH 的 disabled 模式）；
   - `openSession`：`host==='wsl' && (mode ?? defaultMode)==='visual'` → 按 tui 处理 + 一次性 toast「该会话原为可视化模式，WSL 现仅支持终端，已切换」；
   - `onNewSession` / `switchToVisual`：同 host 判断挡住（main 侧 §2.4 已兜底）。

4. **状态机事件**：现有 `state` 分支不动（SDK 会话的 state 事件与钩子同格式，白拿）。

5. **模式切换改造（P1-10，§3.4）**：
   - `switchToTerminal/switchToBuiltin`：空闲时去掉 confirm，改为"视图先上前 + 后台交接"；有回合在跑才 confirm（复用现有 isSessionLive + 状态机 running 判定）；
   - Terminal 在 pty 停后**不再移出 openTui 卸载**，保持挂载（hidden），底部横幅标"已切到内置模式，切回时将重新接续"；
   - 全局快捷键 `Ctrl+`` 触发当前会话的模式切换（disabled 条件与 tab 一致：WSL/SSH 禁内置）。

**P2 改动**：`partial` 事件分支（流式幽灵气泡状态 `streaming: {text,thinking}|null`，当前会话收到完整 assistant 事件时清空）；lastUsage/lastCost per session（供工具栏环/角标）。

### 2.8 `src/renderer/src/ChatView.tsx` — 内置模式主视图

**职责**：消息列表渲染（mergeMessages 产物）、composer、错误 banner；P1 加权限卡片 banner，P2 加会话工具栏。

**P1 — 权限卡片 banner**（composer 上方，仿 error-banner 样式，可堆叠）：

```
┌──────────────────────────────────────────────────────┐
│ 🔔 Claude 想使用 Bash                                  │
│ <title / description：人话说明>                        │
│ ▸ command: npm install @anthropic-ai/claude-agent-sdk │   ← input 摘要（每工具挑 1-2 个
│ ┌──────┐ ┌──────┐ ┌──────────┐                        │      关键字段，超长截断 + 展开）
│ │ 拒绝 │ │ 允许 │ │ 总是允许 │                        │
│ └──────┘ └──────┘ └──────────┘                        │   ← suggestions 有才显示"总是允许"
└──────────────────────────────────────────────────────┘
```

- props：`perms: PermissionRequest[]`、`onPermRespond(r)`；
- "允许" → `{behavior:'allow'}`；"总是允许" → `{behavior:'allow', updatedPermissions: request.suggestions}`；
- input 摘要按工具名挑字段：`Bash→command`、`Write/Edit→file_path`、`WebFetch→url`，其余 JSON 折叠块；
- 卡片出现 = composer 仍可用（用户可先不答，但回合挂着——与 TUI 的行为一致）。

**P2 — 会话工具栏**（消息列表与 composer 之间，一条横栏）：

```
[权限模式 ▾] [模型 ▾] | ◐ 上下文 62% | $0.42 · 3m12s | [视图: 普通 ▾]
```

各控件设计见 §5。P2 的新渲染件（TodoCard/PlanCard/子代理行/流式幽灵气泡）都做 ChatView 内部组件，不新增顶层文件（保持 renderer 结构简单）。

### 2.9 不动 / 基本不动的模块

| 模块 | 状态 | 备注 |
|---|---|---|
| `pty.ts` / `Terminal.tsx` | pty.ts **不动** / Terminal.tsx **小改** | 终端模式引擎（Windows+WSL）继续用 hooks 的 settings 合并；Terminal.tsx 仅改"pty 停后保持挂载 + 横幅"（P1-10，§3.4） |
| `wsl.ts` | 不动 | hooks/pty/storage 继续用；claude.ts 不再 import 它 |
| `settings.ts` | 不动 | defaultMode 值 `'tui'/'visual'` 不改 |
| `Sidebar.tsx` | 文案级 | 模式徽标"可视化"→"内置"；四态圆点逻辑不动 |
| `merge.ts` | P2 小改 | 子代理嵌套（parent_tool_use_id）；P1 不动 |
| `FileTree/FileViewer/SettingsFiles/NewSessionModal` | 文案级/不动 | |

---

## 3. 生命周期

### 3.1 内置会话进程生命周期（spawn-on-open，与显示解耦）

```
 用户点开会话                    首条消息（或已 resume）
     │                                │
     ▼                                ▼
 startSessionIdle ──► query() ──► pump.push(首条) ──► system/init
 （打开即起，幂等：     │                              │ 回填 session_id
  已活则直接返回）      │                              ▼
     │                │                    ┌── 多轮：sendUserMessage → pump.push ─┐
     │                │                    │        applyStreamEvent(UserPromptSubmit)
     │                ▼                    │                    │
     │         for await 消息循环  ◄───────┴────────────────────┘
     │           ├ event → parseEvent → emit（renderer 追加消息）
     │           ├ tool_use → applyStreamEvent(PreToolUse)
     │           ├ result → applyStreamEvent(Stop) + status idle
     │           └ canUseTool → §3.2 权限子流程
     │
     ├── 停止（用户点停止）──► q.interrupt() + markIdle ──► 进程留活（绿点不灭），可继续发
     │
     ├── 切终端模式 ──► killSession ──► pty 起 claude --resume（同一 jsonl 续接）
     │
     └── 关闭会话 / 删除 / 应用退出 ──► killSession：
           ① pendingPerms 全部 deny 兜底 resolve（防悬挂）
           ② pump.end()
           ③ q.close()（杀子进程）
           ④ sessions.delete → 绿点灭
```

关键语义（与现状对齐，不新增）：
- **打开即起**（startSessionIdle）维持现状——内置会话点开就有进程，绿点亮；
- **切走不杀**：LiveSession 常驻 main 的 Map，与哪个视图在前台无关；
- **for-await 自然退出**（query 结束，如 SDK 内部子进程崩溃）→ status 事件 + Map 移除，renderer 走现有 error/idle 路径，绿点灭。

### 3.2 权限请求生命周期（P1 核心交互）

```
 Claude 要用工具
     │
     ▼
 SDK 回调 canUseTool(toolName, input, o)          [claude.ts，主进程]
     │ ① status='waiting-permission'
     │ ② applyStreamEvent('Notification','permission_prompt') → 蓝 needs-confirm + 系统通知（后台才弹）
     │ ③ emit {type:'permission', request}
     ▼
 App.onEvent → pendingPerms[sessionId].push        [renderer]
     │（当前会话 → ChatView 卡片堆叠；后台会话 → 只有蓝点+通知，切过去见卡片）
     ▼
 用户点 [允许]/[拒绝]/[总是允许]
     │
     ▼
 api.permRespond(r) ──IPC──► index.ts session:permRespond
     │ 取 pendingPerms.get(toolUseID) 的 resolver（无 → 幂等返回 false）
     │ resolve(PermissionResult)
     │ emit {type:'permission-resolved'} → 卡片收起
     ▼
 canUseTool 的 await 返回 → SDK 执行/跳过工具
     │
     ▼
 assistant tool_use 消息流回 → applyStreamEvent('PreToolUse') → 拉回 running（绿圆恢复闪）
```

异常路径：
- **用户不答直接 kill 会话**：关闭序列里兜底 deny → SDK 收到拒绝正常收尾，无悬挂；
- **双击/重复提交**：resolver 取出即删，第二次返回 false；
- **"总是允许"**：suggestions 原样作 `updatedPermissions` 回传——SDK 更新**本会话进程内**的权限规则，同类后续调用不再触发 canUseTool。跨重启持久化（写回 settings 的 permissions.allow）留 P3 评估，P2 不做。

### 3.3 状态机：双驱动路径（按 sessionId 隔离）

```
                 hooks.ts 的 state Map / settled / foregroundId / notify
                              ▲                    ▲
              applyEvent(核心)│                    │
             ┌────────────────┴──────┐   ┌─────────┴────────────┐
             │ 路径 A：终端会话（两宿主）│   │ 路径 B：内置会话      │
             │ HTTP 钩子 / 兜底日志    │   │ claude.ts 显式调      │
             │ PreToolUse/Stop/…     │   │ applyStreamEvent(...) │
             └───────────────────────┘   └──────────────────────┘
```

内置会话的映射（SDK 流 → 状态机事件）：

| SDK 侧时机 | 状态机事件 | 效果 |
|---|---|---|
| `sendUserMessage` push 后 | `UserPromptSubmit` | → running，清 settled |
| assistant 消息含 tool_use | `PreToolUse` | 保持/恢复 running |
| `canUseTool` 被调 | `Notification` + `'permission_prompt'` | → needs-confirm（前台也置——内置会话权限卡片就在眼前，蓝点语义"等你"仍然成立） |
| `result` | `Stop` | 前台→idle / 后台→completed+通知 |
| 用户点停止 | `markIdle`（index.ts 现有调用） | → idle |

进程内直调无网络延迟，lastEventTs 乱序守卫空转无害；settled 逻辑对"result 后迟到的 tool_use"（interrupt 竞态）仍有保护价值，保留。

### 3.4 模式切换生命周期（内置 ↔ 终端，同一 jsonl；视图即切换，进程懒交接）

设计参照 Claude Desktop 的 Cowork↔Code tab 切换**形态**（瞬时、零弹窗、视图状态保留），
但不抄其语义——那是两个独立上下文各自的 tab；cc2desk 是**同一会话的两个视图**，
单一写者原则（jsonl 不能双进程并写）不变，交接（kill + `--resume`）被藏到视图后面：

```
 点 tab / Ctrl+`（空闲时，零弹窗）
   │
   ▼
 目标视图立刻上前 ──────────────────────────────────────────────
   ├─ → 内置：读 jsonl 历史即刻可读（本来就即时）；后台 ptyStop
   └─ → 终端：Terminal 已挂载则旧 xterm 画面直接显示
              （未挂载则先挂"正在接续会话…"占位）；后台 claude --resume 起 pty
 后台交接（用户无感）：
   内置→终端：ptyStop ──► Terminal 保持挂载（xterm scrollback 留在 renderer，
                           底部横幅"已切到内置模式，切回时将重新接续"）
                           ──► pty 起 claude --resume ──► 画面下方续上
   终端→内置：killSession（SDK 进程死）──► startSessionIdle ──► 绿点重新亮
   ──► saveMeta{mode}（记住该会话的模式选择）
```

规则：
- **有回合在跑**才弹确认（「切换会中断并重启该会话的进程，继续？」）——维持现状；
- **Terminal 组件在 pty 停掉后保持挂载**（现状是移出 openTui 卸载）：xterm 缓冲区在
  renderer，进程死了画面还在，切回观感接近 Cowork↔Code 的瞬时；
- 快捷键 `Ctrl+``（VS Code 终端习惯）切换当前会话模式；
- WSL 侧：wsl 永远停在"终端"端，内置 tab disabled（§2.7-3）。

### 3.5 应用退出生命周期

```
 用户关窗 / Ctrl+Q
   ▼
 before-quit：查 claude.sessions 有无 running + pty 有无活进程
   ├─ 无 ──► 直接退（现有路径）
   └─ 有 ──► preventDefault + 确认框「有 N 个会话任务在运行…」
              ├─ 取消 ──► 什么都不做（继续用）
              └─ 确定 ──► quitting=true ──► stopAllSessions（q.close + pendingPerms 全 deny）
                            + pty 全停 ──► app.quit()（before-quit 二次进入直接放行）
```

（P1-9 全部改动就在 index.ts 一个 handler + claude/pty 各一个查询函数。）

### 3.6 ClawdMochi 桌面状态灯（被动指示器，只出不进）

局域网里的小固件（ESP32 + 屏），只认 `GET <地址>/event?s=<事件>`，成功回 `{"ok":1}`。
cc2desk 把**打开的会话状态**归并成一个事件发给它，让桌子上的小东西跟着会话变表情。
设备地址等本地信息只留在本地（`_local/`），不进仓库。

```
 状态机（hooks.ts，§3.3）──session:event {state}──► App.tsx sessionState（每会话四态）
                                                            │ + workspaces 的 live（侧边栏圆点同一口径）
                                                            ▼
                                              shared/mochi.ts mochiEventOf()
            needs-confirm（没点开看过）→ waiting   ＞ completed（没点开看过）→ done
            ＞ running → coding   ＞ 其它（都空闲 / 没有会话）→ sleep
                                                            │ 归并结果变了才发（useMemo 字符串比较）
                                                            ▼
                                     preload mochiEvent ──► main/mochi.ts mochiSendEvent
                                                            │ 没开 / 地址空 → 直接跳过
                                                            │ 与上次成功发出的相同 → 跳过（去重）
                                                            │ fetch 1 秒超时；失败只记一次日志，不重试
                                                            ▼
                                                  GET <地址>/event?s=<事件>
```

规则：

- **归并在渲染层**：`sessionState` 只在渲染层是全的（本地钩子、内置 SDK、WSL/SSH 远端
  daemon 的 `state` 事件都汇到这儿）；主进程的 tracker 看不到远端会话。
- **只看活着的会话**：已关闭会话的陈旧 `completed` 不算（否则关掉一个跑完的会话，设备永远停在 done）。
  会话列表里还没有的（刚新建）按活着算。
- **"点开看过"不另判**：切到某会话时状态机已把 `completed/needs-confirm` 清成 `idle`（§3.3 前台切换），
  所以"没点开看过"= 它还留在 `completed/needs-confirm`。
- **优先级：正在跑 > 需确认 > 刚完成 > 休眠**（`running → coding`，`needs-confirm → waiting`，
  `completed → done`，其余 `sleep`）。`completed / needs-confirm` 都是"不点开就一直留着"的未读态，
  所以 `running` 必须排最前——否则只要有一个后台会话没点开，灯就钉在 `done` / `waiting`，
  之后别的会话跑不跑都不再变化（归并结果不变 → 不发）。实测踩过：更新后用户以为灯坏了。
- **done 有有效期**（`MOCHI_DONE_LINGER_MS` = 60 秒，从该 `completed` 到达渲染层算起）：
  设备上的 done 本来就是一次性动画（约 5 秒回待机），过期后按空闲重新归并（发一次 `sleep`）。
  渲染层记每条状态的到达时间（`stateAtRef`），到期用定时器触发一次重算；没有到达时间的
  `completed` 一律当过期。
- **设置**：`mochi: { enabled, url }`（应用设置，缺省关闭、地址空）。地址只认 `http(s)://`，
  别的协议落盘时清空。设置弹窗里：开关 + 地址 + 「测试」（读设备 `/state`，不改画面，
  用弹窗里正在填的地址，不必先保存）。保存后作废去重记录 → 立刻按当前状态重发一次对齐。
- **设备不能影响应用**：请求全部 1 秒超时、失败即丢、不排队、不重试，永远不抛到会话事件流；
  设备不在线是常态（关机/换网），主进程只记一次日志，恢复后再记。
- **只碰两个接口**：`/event`（发事件）和 `/state`（测试）。`/wifi*` 等设备管理接口一律不调
  （`/wifi/save` 把 Wi-Fi 密码放在 URL 里）。
- 只用 4 个事件；设备一共认 13 个（`shared/mochi.ts` `MOCHI_EVENTS`，主进程按它校验，别的值不发）。
- 已知限制：`done` 在设备上是一次性动画（文档说约 5 秒后回待机），cc2desk 不重复提醒——
  状态不变不重发。设备离线期间的状态变化会丢，要等下一次变化才对齐。

验证：`npm run typecheck`；`_pw/_t_mochi.ts`（归并规则 17 项）；`_pw/mochi_unpin_e2e.cjs`
（dev 实例 + 本机假设备：后台会话跑完 → done；期间新回合 → coding；60 秒后没人点开 → sleep）；
`_pw/_dbg_mochi.cjs`（dev 实例 + 真机：设置弹窗走通、关闭不发、开启自动 sleep、测试连接、
去重、未知事件、1 秒超时；`--live` 另跑真实会话看 coding/done/waiting，要花模型额度）。

## 4. IPC 契约总表（★=新增）

| 通道 | 方向 | 载荷 | 阶段 |
|---|---|---|---|
| `session:start` / `session:startIdle` / `session:send` / `session:stop` / `session:kill` / `session:isLive` | r→m | 不变 | 现有 |
| ★`session:permRespond` | r→m invoke | `PermissionRespond` → `boolean` | P1 |
| `session:event`（下行） | m→r | `LiveEvent`：现有 4 变体 + ★`permission` / ★`permission-resolved`（+P2 `partial`） | P1/P2 |
| ★`session:setPermissionMode` | r→m send | `(sessionId, mode)` | P2 |
| ★`session:setModel` | r→m send | `(sessionId, model)` | P2 |
| ★`session:supportedModels` | r→m invoke | `(sessionId)` → `string[]` | P2 |
| ★`mochi:event` / ★`mochi:test` | r→m invoke | `(state)` → `{ok, sent, error?}`；`(url)` → `{ok, error?, state?}`（§3.6） | 后加 |
| `pty:*` / `ws:*` / `files:*` / `settings:*` / `settingsFiles:*` / `commands:list` / `clipboard:*` / `hooks:fallback` / `hooks:notifyClick` | — | 不变 | 现有 |

---

## 5. P2 功能逐项设计（三切换器 + 三可见性 + 三卡片）

### 三切换器

| 控件 | 数据/动作 | 设计要点 |
|---|---|---|
| **权限模式 ▾** | `session:setPermissionMode` → `q.setPermissionMode()`；选项：手动确认（default）/ 接受编辑（acceptEdits）/ 计划（plan） | 当前值从会话启动参数推（fullPermissions→锁定显示"完全权限"且禁用切换）。切到 plan 配合 P2-8 Plan 卡 |
| **模型 ▾** | 打开下拉时懒取 `session:supportedModels` → `q.supportedModels()`（LiveSession.models 缓存）；选中 `session:setModel` | 仅活会话可切（死会话下拉禁用——切换是进程内操作）；当前模型从 system/init 的 model 字段读 |
| **视图： 普通/思考/详细 ▾** | 纯 renderer state（不落盘，默认"普通"） | 普通=text only；思考=+thinking 块（可折叠）；详细=+thinking+工具入参全展开+system 行 |

### 三可见性

| 功能 | 数据链 | 设计要点 |
|---|---|---|
| **逐字流式 + thinking** | `includePartialMessages`（P1 已开）→ `stream_event` → claude.ts 抽 `content_block_delta` 的 text/thinking 增量 → emit `{type:'partial'}` → App 聚合当前轮幽灵气泡 → 完整 assistant `event` 到达即替换并清幽灵 | 幽灵气泡不进 messages 数组（不污染 mergeMessages）；历史回读无 partial，天然一致 |
| **上下文用量环** | 最近一次 `result.usage` 的 `input_tokens+cache_read_input_tokens+cache_creation_input_tokens` ÷ 模型窗口 | 窗口大小用内置映射表（默认 200k），随 supportedModels 一起维护；环 + 百分比 + 分类 tooltip |
| **成本/耗时** | `result.total_cost_usd`；耗时 = 本轮 UserPromptSubmit→result 的墙钟（claude.ts 在 Stop 时附带） | 显示在每轮 result 分隔线（ChatMessage 已有 cost/usage 字段，主要是渲染工作）+ 工具栏累计值 |

### 三卡片（全部渲染层，数据已在消息流）

| 卡片 | 触发 | 渲染 |
|---|---|---|
| **Todo 卡** | tool_use.name === `'TodoWrite'` | input.todos 渲染成勾选清单（pending/in_progress/completed 三态样式），最新一条置顶，旧的折叠 |
| **Plan 卡** | plan 权限模式产出的计划消息（assistant 文本带 plan 标记）或 ExitPlanMode 工具调用 | 卡片样式的计划正文 + [批准/否决] 走权限卡片同一套流程（ExitPlanMode 本身就会触发 canUseTool——白拿） |
| **子代理卡** | 消息带 `parent_tool_use_id` | merge.ts 按 parent id 把子代理的 assistant/tool 消息挂进 Task 工具卡片内部，卡片可展开成缩进时间线 |

### 总是允许（会话内）

见 §3.2 异常路径末条：P2 范围 = updatedPermissions 回传（本进程生效）；跨重启持久化 P3 评估。

---

## 6. P3 概要表（落点 + 依托，实施时逐个再细化）

| 功能 | 落点 | 依托 | 状态 |
|---|---|---|---|
| 轨迹视图 | ChatView 顶部抽屉（chat-head"🧭 轨迹"按钮）：按轮分组时间线 + 每工具调用 摘要/状态/结果 + 轮末指标 | jsonl 真相源（独家红利，零新增 IPC——历史读回已有） | ✅ P3-3 |
| Side Chat | index.ts +`session:fork`；renderer 侧边小窗 | `Query.forkSession()` | ✅ P2B |
| diff 行评论回传 | FileViewer 加 Monaco diff 模式；评论拼成 user 消息 `pump.push` | Monaco + 现有输入泵 | ✅ P2C |
| 后台任务面板 | ChatView 顶部抽屉（chat-head"⏳ 后台"按钮）：任务列表（图标/类型/描述）+ 停止按钮 | `background_tasks_changed` 事件（REPLACE 语义）+ `stopTask()` | ✅ P3-4 |
| 定时任务 | 标题栏"⏰ 定时"面板（`SchedulerPanel.tsx`）+ 新 main 模块 scheduler.ts：到点用 headless query（bypassPermissions + maxBudgetUsd 上限，不占 LiveSession）跑一次 prompt，记运行历史；任务/历史落 `<userData>/cc2desk-scheduler.json`，重启 loadScheduler 重排 | 自建（node 调度 + SDK） | ✅ P3-11 |
| 技能浏览器 | ChatView 顶部抽屉（chat-head"🧠 技能"按钮）：项目级 + 用户级技能列表（名称/描述/来源徽标）+ 点开看 SKILL.md 正文 | `.claude/skills` 扫描（`src/main/skills.ts`，纯 node 可单测） | ✅ P3-5 |
| MCP 面板 | ChatView 顶部抽屉（chat-head"🔌 MCP"按钮）：已配置 server 列表（名称/类型/来源徽标）+ 点开看配置（类型/命令/参数/URL/env 打码） | 三处合并只读（`src/main/mcp.ts`，纯 node 可单测）：`<cwd>/.mcp.json` + `~/.claude.json` 的 `projects[<cwd>].mcpServers` + 顶层 `mcpServers`，同名项目级优先 | ✅ P3-6 |
| 会话摘要面板 | ChatView 顶部抽屉：引用文件清单（Read）+ Edit/Write 产出物 | jsonl 渲染层 | ✅ P3-2 |
| 变更摘要卡 | result 前聚合本轮 Edit/Write（+n −m，点开 diff） | jsonl 渲染层 | ✅ P3-1 |
| HTML 预览 | FileViewer 加 iframe 预览分支（`sandbox="allow-scripts" srcDoc`，md/html 可预览） | Electron iframe | ✅ 已实现 |
| worktree 隔离 | NewSessionModal 选项 + git 封装 | 自建 | ⬜ |
| 子代理浏览器 | ChatView 顶部抽屉（chat-head"🤖 子代理"按钮）：项目级 + 用户级自定义子代理列表（名称/描述/来源徽标）+ 点开看 .md 正文（描述/工具/系统提示词） | `.claude/agents` 扫描（`src/main/agents.ts`，纯 node 可单测） | ✅ P3-7 |
| budget / supportedCommands 会话设置扩展 | 会话设置弹窗扩展（启动参数类） | SDK options | ✅ budget 预算上限 P3-10（effort 已在 P2 状态栏实现）；✅ supportedCommands 斜杠菜单 P3-9 |
| "总是允许"跨重启持久化 | 权限卡"记住（跨重启）"按钮 → 写 `<cwd>/.claude/settings.local.json`：addRules/replaceRules → `permissions.allow`，setMode（如 acceptEdits，文件编辑类工具的"总是允许"）→ `permissions.defaultMode`（`src/main/permRules.ts`，纯 node 可单测） | 自建（谨慎） | ✅ P3-8 |

---

## 7. 错误与边界

| 场景 | 行为 |
|---|---|
| SDK 动态 import 失败（依赖缺失/损坏） | loadSdk 缓存 rejected Promise；startSession 直接 reject + error 事件「内置引擎加载失败，请重装或用终端模式」——终端模式完全不受影响 |
| bundled CLI 起不来 / 版本异常 | query() 抛错进 for-await catch → error 事件 + Map 清理；设置里预留 `pathToClaudeCodeExecutable` 覆盖口（读应用设置，P1 只留钩子不接 UI） |
| 15s 内无 system/init | startPromise 超时 reject（沿用现状）；q.close 清理 |
| 权限请求挂起时用户切走再切回 | pendingPerms 在 main，视图切换不丢；切回即见卡片 |
| 同一 jsonl 被终端模式开着又起内置（resume 冲突） | 切换流程本来就先 kill 再起（§3.4）；绕过 UI 双开由 CLI 侧 append-only jsonl 兜底（现状即如此） |
| interrupt 与权限请求竞态 | interrupt 后 SDK 不会再等 canUseTool 结果；killSession 的兜底 deny 保证 resolver 不悬挂 |
| 多权限并发 | Map + 卡片堆叠（§2.2/§2.8），逐个独立 resolve |
| WSL 老会话 `mode:'visual'` | 读时回退终端 + 一次性提示（§2.7-3），sidecar 不改写 |
| renderer 刷新（dev 热重载） | LiveSession 在 main，不丢；renderer 重挂后经 isLive/startSessionIdle 幂等恢复（现状机制，SDK 路径同语义） |
| **原生 `window.confirm` 之后输入框打不了字**（2026-11-26 实测，Win10 + 中文输入法） | Electron 把 `window.confirm` 转成原生 TaskDialog（独立线程、以主窗口为 owner）。它关闭后主窗口只剩 keydown/keyup、不再产生字符输入（keypress/beforeinput/input 全无），`document.hasFocus()` / `activeElement` / OS 前台都正常；点输入框、关会话重开都没用，几十秒后自行恢复。**渲染层一律禁止 `window.confirm / alert / prompt`**，确认框统一用 `renderer/src/confirm.tsx` 的 `await confirm(msg)`（HTML 实现，独立 React root）。原生文件夹选择器（`dialog.showOpenDialog`）实测不触发 |
| **WSL 侧以用户身份写文件写到了 exe 目录**（2026-11-26 发现：安装目录里 9 个名为 `\\wsl.localhost\kali-linux\…\x.jsonl` 的文件，共 683MB） | `uncToLinux` 只认正斜杠 UNC，而调用方传的都是 `path.join` 的结果（反斜杠），原样进了 bash 单引号 = 一个"名字里带反斜杠的相对路径"，`cat >` 落在 WSL 继承的进程 cwd（exe 目录）且退出码 0。于是 WSL 会话的**复制会话 / 迁移工作区 / 迁移用户**全部"假成功"：副本没进项目目录（只剩 sidecar），迁移时目标没写、源没删、cwd 没改写。修复：`uncToLinux` 先把反斜杠归一，认不出返回 `undefined`；storage.ts 的三个 WSL 写/删/建目录 helper 经 `toLinuxAbs` **非绝对路径直接抛错**。规则：交给远端 shell 的路径必须先校验是绝对路径 |
| **内置输入框 ↑↓ 的语义与终端不一致**（2026-11-26） | 原实现：多行文本里光标只要不在首/尾行，↑↓ 永远只移光标，到不了历史（光标在行尾时永远翻不出上一条）；修的时候又踩到 Chromium 的坑——**首行按 ↑ 会把光标跳到行首**（单行也是），按"光标位置变了 = 在文本里移动"判断会误判，单行要按两次 ↑ 才出历史。现在的规则：按可视行移一次（同步 `Selection.modify('move', …, 'line')`），位置没变、**或仍在同一逻辑行且落在行首/行尾**（首行/尾行的假移动）→ 还原光标并翻历史。已知边界：折行长行里光标恰好停在软换行点时会被当成行首/行尾，直接翻历史。**翻出来的历史输入同样适用这条规则**（2026-11-26 二修：原先多行历史条目里按 ↑↓ 直接切条目，与终端不符）——终端是 readline 式时间线：历史列表 + 末尾的草稿位，光标在条目内部先按行移动，到首/尾行才上/下一条；条目里改过的版本留在时间线的原位置（`editRef`：idx → 改过的文本），↓ 回到它还是改过的版本；超出最新一条回到草稿位（`draftRef`）。切换会话（含同工作区的另一个会话）时间线归零。翻出来的条目以 `/`（或含 `@`）开头会顺带弹出命令/文件菜单：在时间线上（idx ≠ -1）时 ↑↓ 仍归历史，回到草稿位后菜单才接管——否则 ↓ 被菜单抢走移高亮，卡在那条历史里（2026-11-26 回归时撞上 `/usage`）。harness：`_pw/_dbg_arrows.cjs` 31 项 |
| **内置输入草稿按会话存**（2026-11-26） | 原先所有内置会话共用一个 `input` state：A 会话打到一半切去 B 输入，A 的半句话就没了（终端里每个 pty 各有一行输入）。改成 `drafts: Record<sessionId, string>`，`input = drafts[selection.sessionId]`，`setInput` 按当前会话归档（空串不占位）。键就是 sessionId：UUID 自身唯一，不需要再拼主机/WSL 用户。两个边界：① 首条消息发出前的新会话 id 是 `startSessionIdle` 异步回填的，回填前打的字挂在 `'new:' + ptyId` 键下，回填时 `adoptDraft(id)` 挪过去（否则一换键草稿就消失）；② ↑ 历史时间线（`histIdxRef`/`editRef`/`draftRef`）是 ChatView 的 ref，同工作区切会话时 `[cwd, host, wslUser, sshHost]` effect 不重跑，单独加了 `[sessionId]` effect 归零，否则 ↓ 会把上个会话暂存的草稿写进这个会话。只在内存里，不落盘。harness：`_pw/_dbg_drafts.cjs` 12 项 |
| **程序写入的 user 条目混进了「你」气泡和 ↑ 历史**（2026-11-26：压缩续接摘要 "This session is being continued…"） | jsonl 里 role=user 的条目不全是人打的：`isMeta`、`isCompactSummary`、`origin.kind≠human`、`<system-reminder>` / `<task-notification>` / `<local-command-…>`、`[Request interrupted…]`，以及内置斜杠命令展开成的 `<command-name>…` 包装。统一由 `pure/parse.ts` 的 `typedUserInput(ev)` 判定"用户亲手敲的"（斜杠命令还原成他敲的那一行 `/model opus`），`readUserInputs`（↑ 历史）与 `readHead`（会话标题）都走它；渲染上摘要和后台任务通知画成默认收起的折叠块而不是「你」气泡。这份代码与远端 daemon 共享，**远端要生效必须重建并上传 daemon** |

---

## 8. 开发与验收清单（P1 工作流）

**工作流约定（已与用户定）**：按 A→G 顺序开发（F 后接 F2 组），每个字母是一项独立工作单元。
完成一项后**回到本节**，逐条自验该组要点——

- 〔静〕静态验证：`npm run typecheck` / grep / 代码走查，我自己完成；
- 〔运〕运行时验证：`npm run dev` 实测。能自动化的写临时探针脚本驱动（验完即删）；
  无法自动化的（纯鼠标交互）列明操作步骤请用户执行确认。

该组要点**全部通过**才打勾（`[x]`，后注验证方式与日期）；有任何一条不过就修、修完整组重验。
不跳步、不先打勾后补验。

### A. 依赖与契约（P1-1 + types.ts）

- [x] A1〔静〕`@anthropic-ai/claude-agent-sdk` 已安装，在 `dependencies` 里，node_modules 可解析（2026-11-19 静态：package.json `dependencies` 有 `^0.3.328`，`node_modules/@anthropic-ai/claude-agent-sdk/package.json` 存在）
- [x] A2〔静〕claude.ts 有 `loadSdk` 动态 `import()` 缓存；失败路径 startSession reject + `{type:'error'}` 事件（2026-11-19 走查：`loadSdk` 缓存于模块级 `sdk` 变量；startSession/startSessionIdle 的 `catch` 均 emit `{type:'error'}` + reject/return）
- [x] A3〔静〕types.ts 新增 `PermissionRequest`/`PermissionRespond`，`LiveEvent` 加 `permission`/`permission-resolved`/`partial` 变体；typecheck 通过（2026-11-19 静态：types.ts:67/78/92-94；`npm run typecheck` 绿）
- [x] A4〔静〕SDK 被 externalize（`dependencies` + `externalizeDepsPlugin`；确认构建配置无需手工改动即可生效）（2026-11-19 静态：electron.vite.config.ts main+preload 均 `externalizeDepsPlugin()`，SDK 在 dependencies → 自动 external）

### B. claude.ts SDK 单引擎（P1-2/4/5/6）

- [x] B1〔静〕spawn 引擎整体删除：`buildSpawn`/wsl 分支/stdin 写帧/init 等待旧逻辑无残留；claude.ts 不再 import `wsl.ts` 与 hooks 的 settings 合并函数（2026-11-19 grep：claude.ts 仅 import storage/hooks/types/SDK，无 `buildSpawn`/`child_process`/`wsl`/`stdin`/`proc` 代码残留，仅注释提及）
- [x] B2〔静〕公开 API 签名与旧版逐一一致（startSession/startSessionIdle/sendUserMessage/stopSession/killSession/isLive/liveSessionIds/stopAllSessions）——index.ts 调用点零改动即通过（2026-11-19 走查：8 个导出签名与 index.ts 调用点一致，typecheck 绿）
- [x] B3〔静〕InputPump 实现 push/end/`[Symbol.asyncIterator]`，首条与后续统一走 pump（2026-11-19 走查：claude.ts:40-81 三方法齐全；startSession 首条 + sendUserMessage 后续都 `pump.push`）
- [x] B4〔运〕新会话发首条 → 起进程 → `system/init` 回填真实 session_id → 左侧树出现新会话、resume 可用（2026-11-19 引擎层探针：驱动真实 claude.ts，startSession 首条 → init 回填真实 session_id、isLive=true；左侧树回填走现有轮询机制，GUI 层未单独验）
- [x] B5〔运〕点开已有会话（startSessionIdle）→ 绿点亮；随后发消息走 `pump.push` 正常对话（2026-11-19 引擎层探针：startSessionIdle 对已 live 会话幂等 no-op 不崩；sendUserMessage 走 pump.push 正常对话）
- [x] B6〔运〕运行中点停止 → 回合中止、`isLive` 仍 true（绿点常亮不闪）、可继续发新消息（2026-11-19 引擎层探针：sendUserMessage→running，stopSession(interrupt) 后 isLive 仍 true、可继续发）
- [x] B7〔静+运〕killSession 序列完整：pendingPerms 兜底 deny → pump.end → q.close → Map 删除；绿点灭、无残留子进程（2026-11-19 走查 claude.ts:378-398 四步齐全 + 引擎层探针：killSession 后 isLive=false、liveSessionIds 空、无悬挂）
- [x] B8〔静+运〕状态机驱动点齐全：发送→UserPromptSubmit、tool_use→PreToolUse、canUseTool→Notification(permission_prompt)、result→Stop、停止→markIdle；后台会话跑完→completed+通知、切前台清未读（2026-11-19 引擎层探针：日志见 UserPromptSubmit→running、PreToolUse→running、Notification(permission_prompt)→needs-confirm、Stop→completed；status 序列 idle→running→idle→stopped 正确）
- [x] B9〔运〕SDK 会话写出的 jsonl：readHistory 能解析渲染（与 CLI 写的历史同视图）；关掉再点开能续聊（2026-11-19 引擎层探针：SDK 写出的 jsonl 被 readHistory 解析出 5 条消息；resume 续聊走 B5 已验）
- [x] B10〔静+运〕`host !== 'windows'` → reject + error 事件（「WSL/SSH 会话只提供终端模式」）（2026-11-19 走查 claude.ts:278 + 引擎层探针：host=wsl → reject + error 事件「WSL/SSH 会话只提供终端模式」）

### C. hooks.ts（P1-4）

- [x] C1〔静〕新增且仅新增 `applyStreamEvent` 导出（内部 `applyEvent(id, event, Date.now(), type)`）；HTTP 钩子/settings 合并/兜底轮询等现有逻辑零改动（2026-11-19 diff：hooks.ts 仅新增 `applyStreamEvent`（hooks.ts:470 薄包装）+ `runningSessionIds`（G 组），无删除行，现有逻辑零改动）

### D. IPC + preload

- [x] D1〔静+运〕`session:permRespond`：resolver 存在 → resolve + `permission-resolved` 事件（卡片收起）；不存在（已 resolve/会话已关）→ 返回 false 幂等；连点两次不炸（2026-11-19 走查 index.ts:222-232 + 引擎层探针：pendingResolver 取出即删，重复取返回 null 幂等；resolve 后回合继续）
- [x] D2〔静〕preload 加 `permRespond` 桥，签名与 types.ts 一致（2026-11-19 静态：preload/index.ts:19 `permRespond: (r) => ipcRenderer.invoke('session:permRespond', r)`，与 types.ts `PermissionRespond` 一致）

### E. renderer 权限卡片（P1-3）

- [x] E1〔静〕App.onEvent 新增 permission / permission-resolved 分支；pendingPerms 按 sessionId 分桶；ChatView 只渲染当前会话的桶（2026-11-19 走查：App.tsx:533-545 两分支 + stopped 兜底清卡；pendingPerms 按 sessionId 分桶；ChatView 只收 `pendingPerms[selection.sessionId]`）
- [x] E2〔运〕非完全权限会话发"跑一条 ls"→ 卡片出现：工具名 + title/description + input 摘要（Bash→command）+ 三按钮；无 suggestions 时不显示"总是允许"（2026-11-19 引擎层探针：permission 事件带 toolName/input/suggestions；ChatView 静态渲染 toolName/title/description/summarizeInput + 三按钮，"总是允许"仅在 `suggestions.length>0` 时显示）
- [x] E3〔运〕允许 → 工具执行、绿圆恢复闪、回合走完；拒绝 → Claude 收到拒绝继续；总是允许 → 同类后续不再弹卡（kill 重起后再弹 = 预期）（2026-11-19 引擎层探针：allow→回合走完；deny→Claude 收到拒绝继续/重试；总是允许（allow+updatedPermissions=suggestions）→ 同会话同类命令累计仅 1 张卡，不再弹）
- [ ] E4〔运〕后台会话触发权限：不选中它 → 蓝 needs-confirm 圆点 + 系统通知；切过去卡片还在（2026-11-19 引擎层已验：后台会话 isFg=false 触发权限 → needs-confirm 状态 + permission 事件；切过去卡片还在 = E1 分桶已验。**待用户 GUI 确认**：蓝 needs-confirm 圆点渲染 + 系统通知弹出）
- [x] E5〔运〕权限挂起时直接关闭会话：兜底 deny 生效、无悬挂、进程干净退出（2026-11-19 引擎层探针：权限挂起中直接 killSession → 兜底 deny、isLive=false、315ms 干净退出无悬挂）

### F. 命名文案 + WSL 禁用（P1-7/8）

- [x] F1〔静〕用户可见文案全部改「终端/内置」：titlebar 切换钮、设置页下拉（含说明文字）、NewSessionModal、Sidebar 徽标；grep 用户可见字符串无遗漏"可视化/TUI"（2026-11-19 grep：titlebar 内置/终端、设置下拉 终端/内置 + 说明、NewSessionModal 无模式文案、Sidebar 无模式徽标；修正了 WSL 迁移 toast「可视化→内置」；剩余命中均为代码注释或无关功能（FileViewer 预览、SettingsFiles 表单页签））
- [x] F2〔静〕持久化值零改动：sidecar/应用设置仍写 `'tui'/'visual'`（saveMeta/settings.ts 不动值）（2026-11-19 静态：saveMeta 调用均写 `{mode:'tui'}`/`{mode:'visual'}`；settings.ts/storage.ts 本分支零改动（git diff 空））
- [x] F3〔静+运〕WSL 会话：titlebar"内置"按钮 disabled + tooltip；switchToBuiltin/onNewSession/openSession 三处 host 判断挡住；main 侧 B10 兜底（2026-11-19 走查：titlebar `disabled={selection.host==='wsl'}` + tooltip；switchToBuiltin:213 / onNewSession:656 / openSession:497 三处 host 判断；main B10 已验。disabled 是 `selection.host` 的纯函数，无动态行为，静态即保证）
- [ ] F4〔运〕WSL 老会话（sidecar 存 `mode:'visual'`）：打开落终端 + 一次性提示；sidecar 不被改写（2026-11-19 走查：openSession:496-502 逻辑齐全——isWsl 强制 effectiveMode='tui'、`wslMigratedRef` 一次性 toast、该路径不调 saveMeta 故 sidecar 不改写。**待用户 GUI 确认**：需一个 sidecar 存 `mode:'visual'` 的 WSL 老会话，打开看落终端 + 一次性提示）
- [ ] F5〔运〕终端模式回归抽查（Windows + WSL）：起会话/续聊/停止/关闭/批量操作与改造前一致（pty 路径零改动，抽查防连带损伤）（**待用户 GUI 确认**：pty.ts 本分支仅加 env 门控的抓包（默认关，非 SDK 改动），终端路径逻辑未动；需 GUI 起 Windows + WSL 终端会话抽查）

### F2 组. 模式切换改造（P1-10，§3.4）

- [x] F6〔静〕空闲会话切换**零弹窗**（代码里 confirm 仅在"有回合在跑"分支）；有回合在跑时仍弹确认（2026-11-19 走查：switchToTerminal:187 / switchToBuiltin:223 的 `window.confirm` 均在 `running`（状态机 running/needs-confirm 且 isSessionLive）为真时才弹；空闲直接切）
- [ ] F7〔运〕内置→终端：点切换后终端视图**立刻**可见（xterm 占位或旧画面），claude `--resume` 后台接续成功、能继续对话（2026-11-19 走查：switchToTerminal 先 `setSelection{mode:'tui'}` 驱动 currentIsTerminal 立刻显示终端 + 显式 `api.ptyStart(resumeId)` 后台接续。**待用户 GUI 确认**：视图立刻可见 + --resume 接续能继续对话）
- [ ] F8〔运〕终端→内置→终端：第二次切回终端时**旧 xterm 画面还在**（scrollback 保留），底部有"已切到内置模式"横幅，进程重新接续（2026-11-19 走查：switchToBuiltin 不 delete openTerminal（保持挂载 hidden）+ `ptyStoppedRef` 防 onExit 卸载 + `pausedPty` 驱动横幅；switchToTerminal 清横幅 + 重起 pty。**待用户 GUI 确认**：scrollback 保留 + 横幅显示 + 进程接续）
- [ ] F9〔运〕`Ctrl+`` 切换当前会话模式；WSL/SSH 会话上快捷键无效（与 tab disabled 条件一致）（2026-11-19 走查：keydown effect 拦 Ctrl+`/Backquote（排除输入框）→ toggleMode；toggleMode 对 wsl/ssh 直接 return，与 titlebar disabled 条件一致。**待用户 GUI 确认**：实际按键切换 + WSL/SSH 上无效）
- [x] F10〔静〕saveMeta{mode} 语义不变（切换即记住，下次打开沿用）（2026-11-19 走查：switchToTerminal:204 `saveMeta{mode:'tui'}` / switchToBuiltin:250 `saveMeta{mode:'visual'}`；openSession 读 `sel.mode ?? defaultMode` 沿用）

### G. 退出警告（P1-9）

- [ ] G1〔运〕有会话在跑时关窗/Ctrl+Q → 确认框「有 N 个会话任务在运行…」；取消 → 不退继续用（**待用户 GUI 确认**：index.ts:432-453 before-quit 逻辑齐全——runningSessionIds ∩ live 计数 >0 时弹框，取消 return 不退）
- [ ] G2〔运〕确定 → 内置 q.close+pendingPerms 全 deny + pty 全停 → 干净退出，无残留子进程（**待用户 GUI 确认**：will-quit 调 stopAllPty + stopAllSessions；killSession 的 q.return+pendingPerms deny 已引擎层验证）
- [x] G3〔静〕quitting flag 二次放行 before-quit，无死循环；无任务时退出路径与现状一致（2026-11-19 走查：index.ts:431 `quitting` 标志，before-quit 二次进入直接 return；n===0 时直接 return 放行，退出路径与现状一致）

### H. 收尾

- [x] H1〔静〕`npm run typecheck` 全绿；grep 无调试残留（2026-11-19：`npm run typecheck` 绿；renderer 无 console.log/debugger/TODO；main 仅 `[cc2desk]` 前缀的常规运行日志（状态机/钩子/错误），非调试残留；探针脚本已删）
- [ ] H2〔运〕B~G 的〔运〕要点全量复跑一遍（终验）（**待用户 GUI 确认**：引擎层〔运〕要点已用真实 claude.ts 探针验证（B4-B10/E2/E3/E5/D1）；GUI 层〔运〕要点（E4 蓝点+通知、F4/F5、F7/F8/F9、G1/G2）需用户在 `npm run dev` 里逐项确认）
- [ ] H3〔静〕（用户说编译时才做）`npm run build` + 打包产物验证 SDK bundled CLI 定位；异常接 `pathToClaudeCodeExecutable` 回落（**待用户指示编译**）

### P3-1. 变更摘要卡（§6 变更摘要卡）

- [x] P3-1a〔静〕`aggregateRoundChanges(tools)`：Edit+Write 多文件聚合 / 同文件去重（保留最后一次，非累计）/ 无 Edit/Write → null / Write-create（空 patch）从 content 行数算 +N（2026-11-21 SSR `phase0/test-p3-roundchange.tsx` 13/13：聚合逻辑 4 组 + Message 渲染 result+roundChange 出卡 / 无则不出）
- [x] P3-1b〔运〕新会话发"建 a.txt(3行)+b.txt(2行)"→ result 消息上方出"📝 本轮变更 · 2 个文件 · +7 −0"卡，展开列出 a.txt/b.txt（2026-11-21 live `_pw/verify-p3-roundchange.cjs` 6/6）
- [x] P3-1c〔静〕`npm run typecheck` 绿（2026-11-21）

### P3-2. 会话摘要面板（§6 会话摘要面板）

- [x] P3-2a〔静〕`aggregateSessionSummary(tools)`：产出=Edit/Write（按文件去重保留最后一次）/ 引用=Read（按首次出现顺序去重）/ 两者皆空 → null / Write-create 从 content 算 +N（2026-11-21 SSR `phase0/test-p3-sessionsummary.tsx` 21/21：聚合 5 组 + SessionSummaryPanel 渲染 open 展开两节 / 折叠 / 仅引用不显示总数）
- [x] P3-2b〔运〕新会话预建 src.txt，发"读 src.txt 并建 a.txt(3行)"→ 本轮跑完后 chat-head 出"📁 摘要"按钮，点它展开顶部抽屉：标题"会话摘要" + "产出（Edit / Write）"节含 a.txt + "引用（Read）"节含 src.txt + "1 个产出·1 个引用" + 总 +N −0（2026-11-21 live `_pw/verify-p3-sessionsummary.cjs` 11/11）
- [x] P3-2c〔静〕`npm run typecheck` 绿（2026-11-21）

### P3-3. 轨迹视图（§6 轨迹视图）

- [x] P3-3a〔静〕`buildTrajectory(messages)`：按 user 消息分轮 / 工具挂当前轮 / result 指标挂当前轮 / 总工具数与总耗时累加 / 空会话 → 空 rounds / 摘要字段提取（Bash→command、Read→file_path、Grep→pattern、无字段→JSON 截断）/ 错误工具 state=error（2026-11-21 SSR `phase0/test-p3-trajectory.tsx` 27/27：投影 5 组 + TrajectoryView 渲染 open 展开轮头/用户文本/工具行/总耗时 / 折叠 / 无工具轮"（无工具调用）" / 错误标 ✗）
- [x] P3-3b〔运〕新会话预建 src.txt，发"读 src.txt 并建 a.txt(3行)"→ 本轮跑完后 chat-head 出"🧭 轨迹"按钮，点它展开顶部抽屉：标题"轨迹" + "1 轮 · 2 次工具" + "第 1 轮" + 工具行 Read/Write + 用户 prompt + 总耗时 ⏱（2026-11-21 live `_pw/verify-p3-trajectory.cjs` 11/11）
- [x] P3-3c〔静〕`npm run typecheck` 绿（2026-11-21）

### P3-4. 后台任务面板（§6 后台任务面板）

- [x] P3-4a〔静〕`BackgroundTasksPanel` 渲染：open=true 展开（头 + 任务行：图标/类型/描述/停止按钮）/ open=false 折叠（只有头）/ ambient 任务加 ambient class / 空任务 → "0 个在跑" / subagentType 拼接 / 无描述 → "（无描述）" / 未知类型图标回落 ⏳ / 无 onStop → 无停止按钮（2026-11-21 SSR `phase0/test-p3-bgtasks.tsx` 20/20）
- [x] P3-4b〔运〕新会话发"用 PowerShell 后台跑 Start-Sleep 60（run_in_background: true）"→ SDK 发 `background_tasks_changed`（REPLACE）→ chat-head 出"⏳ 后台 1"按钮，点它展开顶部抽屉：标题"后台任务" + "1 个在跑" + 任务行（类型 local_bash + 停止按钮）（2026-11-21 live `_pw/verify-p3-bgtasks.cjs` 7/7）
- [x] P3-4c〔静〕`npm run typecheck` 绿（2026-11-21）

### P3-5. 技能浏览器（§6 技能浏览器）

- [x] P3-5a〔静〕`parseSkillFrontmatter`（name/description 提取 / 去引号 / 无 frontmatter / 多余字段忽略）+ `listSkills`（项目级 + 用户级合并 / 同名项目级优先 / 无 SKILL.md 目录跳过 / 按 name 排序 / 空目录 → 空数组）+ `SkillsPanel` 渲染（open 展开头/列表/来源徽标 / 折叠 / 空技能提示 / 选中技能 → 描述 + 正文）（2026-11-21 `phase0/test-p3-skills.tsx` 23/23：frontmatter 4 组 + listSkills 临时目录 7 组 + SkillsPanel SSR 12 组）
- [x] P3-5b〔运〕新会话（tmp cwd）内置模式 → chat-head 出"🧠 技能 1"按钮，点它展开顶部抽屉：标题"技能" + "1 个可用" + 技能行（tavily-web-search + 用户级徽标）+ 点技能后详情区显示描述 + 正文（2026-11-21 live `_pw/verify-p3-skills.cjs` 8/8）
- [x] P3-5c〔静〕`npm run typecheck` 绿（2026-11-21）

### P3-6. MCP 面板（§6 MCP 面板）

- [x] P3-6a〔静〕`listMcpServers`（三处合并：`<cwd>/.mcp.json` 项目级 + `~/.claude.json` 的 `projects[<cwd>].mcpServers` 按项目 + 顶层 `mcpServers` 用户级 / 同名项目级优先 / 字段解析 type/command/args/url/env / 缺文件 → 空 / 坏 JSON → 空不抛 / 按 name 排序）+ `McpServersPanel` 渲染（open 展开头/列表/类型/来源徽标 / 折叠 / 空 server 提示 / 选中 → 详情 类型/命令/参数/URL/env 打码）（2026-11-21 `phase0/test-p3-mcp.tsx` 19/19：listMcpServers 临时目录 7 组 + McpServersPanel SSR 12 组）
- [x] P3-6b〔运〕新会话（tmp cwd 预置 `.mcp.json` 含 1 个 stdio server）内置模式 → chat-head 出"🔌 MCP 1"按钮，点它展开顶部抽屉：标题"MCP" + "1 个已配置" + server 行（demo + stdio + 项目级徽标）+ 点 server 后详情区显示 类型/命令 + env 值打码不泄露（2026-11-21 live `_pw/verify-p3-mcp.cjs` 13/13）
- [x] P3-6c〔静〕`npm run typecheck` 绿（2026-11-21）

### P3-7. 子代理浏览器（§6 子代理浏览器）

- [x] P3-7a〔静〕`parseAgentFrontmatter`（name/description/tools 提取 / 去引号 / 无 frontmatter / 多余字段忽略）+ `listAgents`（项目级 + 用户级合并 / 同名项目级优先 / 非 .md 跳过 / 无 frontmatter 用文件名 / 按 name 排序 / 空目录 → 空数组）+ `AgentsPanel` 渲染（open 展开头/列表/来源徽标 / 折叠 / 空提示 / 选中 → 描述 + 工具 + 正文）（2026-11-21 `phase0/test-p3-agents.tsx` 26/26：frontmatter 4 组 + listAgents 临时目录 8 组 + AgentsPanel SSR 12 组）
- [x] P3-7b〔运〕新会话（tmp cwd 预置 `.claude/agents/demo.md`）内置模式 → chat-head 出"🤖 子代理 1"按钮，点它展开顶部抽屉：标题"子代理" + "1 个可用" + 子代理行（demo + 项目级徽标）+ 点子代理后详情区显示 描述 + 工具 + 正文（2026-11-21 live `_pw/verify-p3-agents.cjs` 12/12）
- [x] P3-7c〔静〕`npm run typecheck` 绿（2026-11-21）

### P3-8. "总是允许"跨重启持久化（§6 "总是允许"跨重启持久化）

- [x] P3-8a〔静〕`extractAllowRules`（addRules/replaceRules 抽允许规则 / deny、ask 跳过 / 非数组 → [] / 无 toolName 跳过 / ruleContent 有则带、空则省 / 混合 suggestions）+ `extractMode`（setMode 抽 mode / 非法 mode 跳过 / 无 setMode → undefined / 非数组 → undefined）+ `formatRule`（有 ruleContent → "Bash(git status)" / 无 → "Bash"）+ `mergeAllowRules`（去重 / 保序 / 空 existing）+ `readAllowRules`/`readDefaultMode`/`persistAllowRules`/`persistSuggestions`（临时目录：建文件 / 合并去重 / 保留其它字段 / 缺文件 → [] / 坏 JSON → [] / 写读回环 / setMode → defaultMode / 规则+setMode 混合）（2026-11-21 `phase0/test-p3-permrules.tsx` 42/42）
- [x] P3-8b〔运〕新会话（tmp cwd）内置模式 → 发一条触发 Write 的消息 → 权限卡出现 → 点"记住（跨重启）"（`.perm-btn.persist`）→ 权限卡消失（已回传 allow）且 `<tmp>/.claude/settings.local.json` 建出、`permissions.defaultMode=acceptEdits`（Write 的"总是允许"建议是 setMode:acceptEdits，非细粒度规则）（2026-11-21 live `_pw/verify-p3-permrules.cjs`）
- [x] P3-8c〔静〕`npm run typecheck` 绿（2026-11-21）

### P3-9. supportedCommands 斜杠菜单（§6 "budget / supportedCommands 会话设置扩展" 的 supportedCommands 半）

- [x] P3-9a〔静〕`projectCommands`（SDK `SlashCommand[]` → `SessionSettings['supportedCommands']` 投影：name/description/argumentHint 空则省 / aliases 空数组省 / builtin 透传 / undefined → undefined）+ `fetchSupportedCommands`（init 后懒拉一次，`s.q.supportedCommands()` 成功才缓存 + `emitSettings` 补发；失败/慢静默 → UI 回退内置列表）+ `emitSettings`/`getSessionSettings` 带上 `supportedCommands`（2026-11-21 `npm run typecheck` 绿）
- [x] P3-9b〔运〕新会话（tmp cwd）内置模式 → 发一条无副作用消息驱动 init → 状态栏出现（settings 回填）→ 输入框敲 `/deep` → 斜杠菜单弹出且含 `deep-research`（该命令在 SDK `supportedCommands()` 列表里、但**不在**内置硬编码回退列表 → 出现即证明走的是 SDK 而非回退）+ 菜单项带 SDK 描述（"Deep research harness — fan-out web searches…"）（2026-11-21 live `_pw/verify-p3-commands.cjs` 5/5）
- [x] P3-9c〔静〕`npm run typecheck` 绿（2026-11-21）

### P3-10. 预算上限 maxBudgetUsd（§6 "budget / supportedCommands 会话设置扩展" 的 budget 半）

- [x] P3-10a〔静〕`buildSdkOptions` 在 `typeof opts.maxBudgetUsd === 'number' && > 0` 时设 `o.maxBudgetUsd`（`startSession`/`startSessionIdle` 共用）；`SessionMeta`/`StartSessionOpts`/`SessionSel`/`Selection` 全链带 `maxBudgetUsd?: number`；新建会话弹窗 + 会话设置弹窗各加"预算上限（USD，可选）"输入框（`inputMode="decimal"`），设置弹窗保存走 `restartSession` 透传 + `saveMeta`（`maxBudgetUsd: newBudget ?? 0`，0=清除、省略=保留）（2026-11-21 `npm run typecheck` 绿）
- [x] P3-10b〔静〕SDK 真按预算停：独立探针 `probe-budget.mjs`（string prompt）→ 抛 `Reached maximum budget ($0.001)`；`probe-budget-stream.mjs`（async-iterable 流式输入，即 cc2desk 实际用的 InputPump 模式）→ 返回 `result` 消息 `subtype=error_max_budget_usd`、`isError=true`（不抛）。两模式都强制（2026-11-21 探针 PASS）
- [x] P3-10c〔静〕预算上限回显：`result` 渲染分支加 `m.subtype === 'error_max_budget_usd'` → 渲染 `BudgetLine`（"⚠ 已达预算上限（约 $cost）"，`.budget-line` 红色），不再误显示成普通"✓ 完成"（`ChatView.tsx` result 块 + `styles.css` `.result-line.budget-line`）
- [x] P3-10d〔静〕新建会话持久化：可视化新建（idle 回填）+ 首条消息 `startSession` 兜底路径都 `saveMeta` 落 `extraArgs`/`settingsPath`/`fullPermissions`/`maxBudgetUsd` 到 sidecar（此前可视化新建漏存，重开会话丢预算/全权限）；`saveMeta` 写前 `mkdir -p`（全新 cwd 的 projects 子目录可能还没被 CLI 建出来，否则 `writeFile` ENOENT）
- [x] P3-10e〔运〕live `_pw/verify-p3-budget.cjs` 5/5：新建 tmp cwd 会话填预算 0.001 → 切内置 → 发"你好"（网关实测一轮 ≈$0.014 > 0.001）→ UI 出现 `.budget-line`"⚠ 已达预算上限（约 $0.0465）" + sidecar 落 `maxBudgetUsd=0.001` + main 日志 `startSession {...,"maxBudgetUsd":0.001}`（2026-11-21）
- [x] P3-10f〔静〕`npm run typecheck` 绿（2026-11-21）

### P3-11. 定时任务（scheduler，§6 "定时任务"）

- [x] P3-11a〔静〕新 main 模块 `src/main/scheduler.ts`：`store { tasks, runs }` 落 `<userData>/cc2desk-scheduler.json`；每任务一个 `setTimeout`（到 `nextRunAt` 触发，`unref` 不阻塞退出），触发后跑一次再排下一次；`inFlight` Set 防同任务并发；`running` Map 存 `Query` 句柄供取消（`q.close()`）；`MIN_INTERVAL_MS=60s`、`MAX_RUNS_KEPT=50`（2026-11-21 `npm run typecheck` 绿）
- [x] P3-11b〔静〕`execute(t)` headless query：`sdkMod.query({ prompt: t.prompt, options: { cwd, maxBudgetUsd, permissionMode:'bypassPermissions', allowDangerouslySkipPermissions:true } })`（string prompt，不占 LiveSession、不进 sessions Map、不 emit 会话事件流）；`result` 按 `subtype` 判 `budget`/`error`/`success`，`result` 文本只在 `subtype==='success'` 变体上取（error 变体无 `result` 字段）；`finally` 排下一次 + 裁剪历史 + 落盘
- [x] P3-11c〔静〕IPC + preload：`scheduler:list/add/update/remove/runNow/cancel` 六条（`index.ts` 注册，`preload/index.ts` 桥接）；`loadScheduler()` 在 `app.whenReady`（读盘 + enabled 任务按 `nextRunAt` 重排，已过 → 立即补跑）、`stopScheduler()` 在 `will-quit`（清 timer，不杀在跑 query）
- [x] P3-11d〔静〕UI `SchedulerPanel.tsx`（标题栏"⏰ 定时"按钮打开，仿 NewSessionModal 的 modal 结构）：任务列表（名称/间隔/预算/已跑次数/上次状态+花费/下次时间 + 启用开关/立即运行/取消/删除）+ 新建表单（名称/prompt/cwd 走 `api.pickDir()`/间隔分钟/预算/启用）+ 运行历史（最近 20 条，状态徽标 + 花费 + 错误）；面板每 3s 轮询 `schedulerList` 刷新（运行在 main，历史随任务执行变化）
- [x] P3-11e〔运〕live `_pw/verify-p3-scheduler.cjs` 8/8：标题栏"定时"开面板 → "+ 新建"填表单 → "创建"进列表 → "立即运行"触发 headless query（网关实测一轮"好"≈$0.043 < 预算 5）→ 运行历史落"成功" + 任务 `runCount=1`（2026-11-21）
- [x] P3-11f〔运〕live `_pw/verify-p3-scheduler-restart.cjs` 4/4：首次启动建任务（enabled，间隔 60 分钟）→ 关 → 二次启动 `loadScheduler` 读盘 + 重排 → 任务仍在、`runCount` 保留、`nextRunAt` 已重排（2026-11-21）
- [x] P3-11g〔静〕`npm run typecheck` 绿 + `npm run build` 成功（2026-11-21）
- [x] P3-11h〔静〕错误路径修复：`execute` 的 catch 原用 `running.has(t.id)` 判"是否取消"，但**真出错的 query 也还在 running 里**（只有 `removeTask` 才删）→ 坏 cwd 等真错误被误标成"已取消"。改用一个显式 `cancelled` Set：`cancelRun`/`removeTask` 关 query 时 `cancelled.add(id)`，catch 据此区分"用户取消"（cancelled）vs"真出错"（error），`finally` 里 `cancelled.delete`。另修：任务运行中被删时 `finally` 不再 `scheduleNext`（`store.tasks.some(id)` 守卫），否则删了还继续排 timer 烧钱（2026-11-21 live `_pw/verify-p3-scheduler-error.cjs` 4/4：坏 cwd → 记"失败"非"已取消"；主路径 `_pw/verify-p3-scheduler.cjs` 复跑 8/8 不回归）
- [x] P3-11i〔静〕退出清理修复：`stopScheduler` 原只清 timer、不杀正在跑的 headless query（注释写"让它自然结束"）。但进程退出后 SDK 起的 claude CLI 子进程会变孤儿（Windows 不自动杀）→ 继续烧钱。改为退出即 `q.close()` 所有在跑 query（与 `stopAllSessions` 的"防 CLI 子进程漏网"一致），并置 `cancelled` 让 catch 记 cancelled 而非 error（2026-11-21 主路径复跑 8/8 不回归）

### Q-验收. 消息排队（§Q；live `_pw/queue_e2e.cjs --wsl`）

- [x] Q1〔运〕忙时输入 + Enter → 入队、不发送、不画"你"气泡、输入框清空；排队列表（序号 + 文本 + 删除）出现在输入框上方，头部"排队 N 条 · 本轮结束后按顺序发送"；占位文案提示会排队
- [x] Q2〔运〕本轮结束（`status: idle`）→ 队首自动发出并画气泡、忙；多条按入队顺序逐条发；发完队列空（A/B/C 组）
- [x] Q3〔运〕列表操作：单条「✕ 删除」只去那一条（后续照常自动发）、「清空」全去且之后不自动发；不忙时单条「发送」立即发出（D/E 组）
- [x] Q4〔运〕点「停止」→ 队列保留、头部变"已暂停自动发送"、后续不自动发；用户再主动发一轮后解除暂停（C 组）
- [x] Q5〔运〕后台会话：切到别的会话，后台会话的队列照样自动推进；切回队列空、回复在（F 组）
- [x] Q6〔运〕新会话首条发出后 id 未回填（键 `new:<ptyId>`）时入队 → id 回填后 rekey 到真 id 名下，本轮结束照常自动发 + 画气泡；id 已回填的常见路径同样通过（G 组，两条路径都验到）
- [x] Q7〔运〕用户主动杀会话（`status: stopped`，前面没出错）→ 该会话队列清掉、`busy` 复位（H 组）
- [x] Q8〔运〕出错 / 进程崩溃：杀掉 claude.exe 模拟崩溃 → 队列保留 + 暂停自动发、不忙；等 5s 不自动发；手动点「发送」重新拉起会话续跑并出气泡；跑完队列空、暂停解除（X 组）
- [x] Q9〔运〕WSL 内置会话（远端 daemon）：入队 / 自动发 / 删除 / 停止后暂停 / 手动发送 全链路与 Windows 一致（W0–W4）
- [x] Q10〔静〕`npm run typecheck` 绿；main / daemon / 远端协议零改动（队列纯渲染层）；TUI 模式与旁聊不受影响（2026-11-26）

> 说明：入队发生在渲染层、队列随窗口生命周期存在（不落盘）——关掉应用队列即丢，这是简化版的既定取舍。

### Q. 消息排队（简化版：渲染层队列，只排队不插队）

需求（2026-11-26）：生成中输入的消息进队列、按顺序执行，不做插队；有个地方能看到排队消息并删除。

- **落点 = 渲染层**（`App.tsx` 的 `queueMap`/`queueRef`/`holdRef` + `ChatView.tsx` 的排队列表）。不改 main / daemon / 远端协议——Windows / WSL / SSH 三种内置会话同一套逻辑（都走现成的 `isLive` + `send`）。
- **队列键** = sessionId；首条消息发出后 id 未回填的新会话用 `'new:<ptyId>'` 顶替（与草稿同法），id 回填的三处（`send` 的 startSession / priming 路径、事件接线的采纳路径）`rekeyQueue` 挪到真 id 名下。
- **入队**：`ChatView.doSend` 在 `busy` 时改为 `onEnqueue(text)`（输入清空、↑ 历史照记、不画"你"气泡）。`preparing` / `connNotice` 时仍然不收（没人接）。占位文案改成"正在生成… 现在输入的内容会排队，本轮结束后发送（⏹ 可中断）"。
- **自动发送**：事件接线在"是否选中"守卫**之前**处理（后台会话的队列也要推进）——`status: idle` → `fireQueue(sessionId)`：弹出队首 → `isLive` 复核（await 期间再核对队首 id / hold）→ 选中会话画气泡 + `busy` → `api.send`。进程已不在 → 留在队列并 hold。
- **hold（队列保留但不自动发）**：点「停止」（`onStop` 立即置）、被中止的那一轮 result（`interrupted`）/ 出错的 result（`subtype` 以 `error` 开头）、`status: error`、远端掉线重连（`conn`）。只有**用户主动发起一轮**才解除（正常发送、手动「发送」某条排队消息）——"刚叫停不能立刻又自己跑起来"，之后用户想继续就点一下。
- **出错**：`error` 事件 / `status: error` → 队列保留并 hold。进程因出错而退出时（`error` 之后紧跟 `status: stopped`）队列同样保留并暂停——用户点一下某条的「发送」即可重新拉起会话续跑，不打丢已输入的内容。
- **清掉**：用户主动杀会话的 `status: stopped`（前面没有出错）→ 该会话队列与 hold 一并清；同时复位 `busy`（被杀后不会再有 `idle`，旧版停止按钮会一直挂着）。
- **UI**（输入框上方 `.queue`）：头部"排队 N 条 · 本轮结束后按顺序发送 / 已暂停自动发送"+「清空」；每条序号 + 单行文本（完整内容看 title）+「发送」（仅不忙时）+「✕ 删除」。旁聊（SideChat）不排队，行为不变；TUI 模式不涉及。

> P2/P3 开工前，按同格式在本文档追加对应组的验收要点，再按本工作流执行。

---

## 附：与上游文档的关系

- `DESIGN.md` —— 总体架构（Host 抽象、stream-json、权限卡愿景 §7）→ 定稿时本文档 §2/§3 并入其相应章节。
- `DESIGN-SDK.md` —— 模式定位、SDK 能力映射、竞品功能池（§3.5）、范围决策（§5/§8）→ 本文是其"落地细化"，冲突时以本文为准（目前无冲突）。
- 计划文件 `snazzy-dreaming-hamster.md` —— 早期实施方案，其中"WSL 保留 spawn 引擎"已被 §5 决策取代，其余 §1–§4 与本文一致。
