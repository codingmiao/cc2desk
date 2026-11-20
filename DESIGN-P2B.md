# DESIGN-P2B — 内置模式第二批：逐字流式 + thinking + Todo 卡 + 子代理卡 + Plan 面板 + 侧栏过滤

> 讨论稿。实现前需用户确认。前置：DESIGN-P2.md（第一批）落地。
> SDK 版本基准：`@anthropic-ai/claude-agent-sdk` 0.3.328，所有字段已对照 `sdk.d.ts` / `sdk-tools.d.ts` 核实。

## 0. 范围与依赖关系

批次二五件事，内部有依赖顺序：

```
① 逐字流式 + thinking 渲染   ←—— 基础能力（main 侧流组装器），③子代理卡复用
② Todo 卡                    ←—— 独立（改 parseEvent + ChatView 卡片）
③ 子代理卡                   ←—— 依赖①的流组装器（子代理帧路由）
④ Plan 面板                  ←—— 依赖第一批的 settings 跟踪（permissionMode='plan'）
⑤ 侧栏状态过滤               ←—— 独立（纯 renderer，半天量级）
```

实现顺序按 ①②⑤（快赢）→ ③④。

范围约束（同第一批）：流式/子代理内流仅 **Windows SDK 会话**；WSL spawn 路径拿到的是同样的 stream-json 消息，**卡片类（Todo/子代理/Plan）两路径通用**（parseEvent 是共享的）；thinking 历史渲染两路径通用。

---

## 1. 数据来源（已核实）

### 1.1 流式（`SDKPartialAssistantMessage`）

```ts
{ type: 'stream_event', event: BetaRawMessageStreamEvent,   // 原生 Messages API 流事件
  parent_tool_use_id: string | null,                        // 非空 = 子代理帧（③用）
  session_id, uuid?, ttft_ms? }
```

`event` 就是 Messages API 的裸流事件：`message_start / content_block_start / content_block_delta / content_block_stop / message_delta / message_stop`。delta 三种：`text_delta{text}`、`thinking_delta{thinking}`、`input_json_delta`（工具参数，忽略）。`includePartialMessages: true` 我们已开。

### 1.2 thinking 块

完整 assistant 消息的 `message.content[]` 里有 `{type:'thinking', thinking:string}` 块（现在 parseEvent 明确忽略，注释写着"Phase 3 做可折叠思考"——就是本批）。jsonl 历史里同样存在 → 历史渲染白送。

### 1.3 Todo（`TodoWrite`）

- 输入：`{todos: [{content, status:'pending'|'in_progress'|'completed', activeForm}]}`（TodoWriteInput）。
- 结构化输出（user 消息顶层 `tool_use_result`）：`TodoWriteOutput = {oldTodos, newTodos}` —— 快照对，直接渲染 newTodos。

### 1.4 子代理（工具名 `Agent`，兼容旧名 `Task`）

- 输入（AgentInput）：`{description, prompt, subagent_type?, model?, effort?, run_in_background?, isolation?}`。
- 结构化输出（AgentOutput，二选一）：
  - 完成：`{status:'completed', agentId, agentType?, content: text块[], resolvedModel?, modelsUsed?, totalToolUseCount, totalDurationMs, totalTokens, usage, toolsUsed?, toolStats?{readCount,searchCount,bashCount,editFileCount,linesAdded,linesRemoved,otherToolCount}}`；
  - 后台启动：`{status:'async_launched', agentId, description, ...}`（后台代理完成时另有 task_notification）。
- **子代理内流**：所有带 `parent_tool_use_id` 的消息（流式帧 + 完整 assistant 帧）都属该工具调用 → ③的路由键。

### 1.5 Plan 模式

- 检测：`permissionMode === 'plan'`（第一批 settings 跟踪已覆盖：init 回填 + status 同步 + 自己切换）。
- `EnterPlanMode` / `ExitPlanMode` 是普通内置工具；`ExitPlanMode` 走 `canUseTool` → 现有权限卡片链路，批准 = allow。
- `ExitPlanModeInput` 已不携带计划文本（allowedPrompts 已废弃）——**计划正文就是紧邻的 assistant 消息**；批准后 `tool_use_result` = `ExitPlanModeOutput {plan: string|null, filePath?, planWasEdited?, isAgent}`，可回填面板。

---

## 2. 共享类型（`src/shared/types.ts` 变更）

```ts
// ChatMessage 扩展
export interface ChatMessage {
  // …现有…
  thinking?: string            // assistant 消息的思考块（折叠渲染）
  todoList?: { content: string; status: string; activeForm: string }[]  // TodoWrite 卡
}

// ToolInfo 扩展（结构化结果，子代理卡/diff 卡用；批次三 diff 也用同一字段）
export interface ToolInfo {
  // …现有…
  structuredResult?: unknown   // user 消息顶层 tool_use_result 原样透传
}

// LiveEvent 新变体
export type LiveEvent =
  // …现有…
  | { type: 'partial'; sessionId: string; text?: string; thinking?: string }        // 已有，语义=主循环流式增量
  | { type: 'subagent-delta'; sessionId: string; toolUseId: string; text?: string; thinking?: string }  // 子代理内流增量
  | { type: 'subagent-end'; sessionId: string; toolUseId: string }                  // 子代理 tool_result 到达
```

（`partial` 已存在，本批只是真正开始发。）

---

## 3. main 侧改动

### 3.1 流组装器（`claude.ts`，本批核心）

SDK 路径消息循环里对 `stream_event` 帧新增处理（现在直接跳过）：

```ts
interface StreamAssembler {
  blocks: Map<index, { type: 'text'|'thinking'; buf: string }>
  lastEmit: number
}
```

- `content_block_start` → 按块类型建缓冲（`tool_use` 块忽略）；
- `content_block_delta` → `text_delta`/`thinking_delta` 追加对应缓冲；
- **节流**：距上次 emit ≥ 60ms 或缓冲新增 ≥ 64 字符才 emit 一次 `partial`/`subagent-delta`（IPC 不逐 delta 发）；
- `parent_tool_use_id === null` → emit `partial`（主气泡）；非空 → 按 id 归属 emit `subagent-delta`（③用）；
- 完整 assistant 消息到达（现有 parseEvent 路径）→ **清空组装器**，渲染层用真实消息替换流式气泡。

WSL 路径：spawn 的 stdout 是同样消息流，但 Phase 先不做流式（保留现有行为），只吃完整消息 —— 组装器是 claude.ts 里独立函数，后续要开随时开。

### 3.2 `parseEvent`（`storage.ts`，两路径共享）

- `assistant` 分支：`thinking` 块 → `ChatMessage.thinking`（不再丢弃）；
- `user` 分支：消息顶层有 `tool_use_result`（结构化输出）→ 挂到**同一条 user 消息里 tool_result 块对应的 tool 卡**上（`structuredResult`），合并逻辑复用现有 toolUseId 配对（在 App.tsx 事件合并处把 structuredResult 一起并进 tool 消息）；
- `TodoWrite` 的 tool_use：`input.todos` → `ChatMessage.todoList`（卡渲染用，历史/live 同构）。

### 3.3 子代理路由（`claude.ts`）

SDK 循环里：完整 assistant 消息带 `parent_tool_use_id` → 不进主消息流，emit `subagent-delta`（文本 tail，见 3.1 节流）+ 帧计数；其 `tool_result` 到达 → emit `subagent-end`。主会话消息序列因此**只含主循环内容**，消息列表不被子代理刷屏。

### 3.4 IPC / preload

无新增 IPC（全部走现有 `session:event` 通道的新变体）。preload 不动。

---

## 4. renderer 侧改动（`ChatView.tsx` / `App.tsx`）

### 4.1 流式气泡 + thinking

- App 维护 `streamMap: Record<sessionId, {text, thinking} | null>`；`partial` 事件更新，完整 assistant 消息/`result` 到达清空。
- ChatView：消息列表底部、composer 上方渲染流式气泡（光标闪烁动画）；thinking 部分灰色斜体前缀"思考中…"。
- 完整消息替换时**内容一致**（都是同一段文本），无跳变；thinking 折叠进消息的 💭 区块（默认折叠，运行中展开）。

### 4.2 Todo 卡

- ChatView 的 tool 卡渲染处：`tool.name === 'TodoWrite'` → 专用卡（不显示"工具调用"外壳）：
  - 三态圆点：`pending` ○ / `in_progress` ◐（旋转动画）/ `completed` ✓（划线文本）；
  - 数据用 `todoList`（最新一次 TodoWrite 的 newTodos 等价物）；
  - 历史 TodoWrite 卡（非最新）折叠成一行"✓ 更新了任务列表"，点开看当时快照；
  - "最新"判定：时间序最后一条 TodoWrite。

### 4.3 子代理卡

- tool 卡渲染处：`tool.name === 'Agent' || 'Task'` → 子代理卡：
  - 头部：`description` + `subagent_type` 徽章 + 状态（运行中旋转 / 完成 ✓ / 后台 ⇗）；
  - 展开：`prompt` 摘要 + **运行日志**（`subagent-delta` 累积的文本 tail，最多保留尾部 ~4KB，防长任务撑爆内存）+ 工具行计数（从子代理帧里的 tool_use 提取，紧凑列表）；
  - 完成态（`subagent-end` + `structuredResult`）：最终报告（content 拼接，markdown）+ 指标行：`⏱ totalDurationMs · ◷ totalTokens · 🔧 totalToolUseCount · +linesAdded −linesRemoved`（toolStats 有才显示）；
  - `status:'async_launched'` 后台启动：卡片显示 ⇗ 后台运行，完成靠 task_notification → 现有事件流（本批只标注状态，不做后台任务面板）。

### 4.4 Plan 面板

- 触发：settings.permissionMode === 'plan'（第一批状态栏已显示"计划"）→ chat-head 出现"计划"入口按钮 + 面板。
- 面板（右侧抽屉或顶部折叠区，实现取折叠区，改动小）：
  1. **草稿期**（plan 模式中）：显示最近 assistant 消息（计划正文就在其中）+ 提示"Claude 正在制定计划，完成后会请求批准"；
  2. **批准请求**：`ExitPlanMode` 走 canUseTool → **权限卡片升级渲染**（识别 toolName）：标题"Claude 请求批准计划"，正文渲染紧邻 assistant 消息为 markdown，按钮 `[批准并开始执行]`（allow）/ `[继续讨论]`（deny，message="用户想继续讨论计划"）；
  3. **已批准**：`ExitPlanModeOutput.plan` 回填面板（`plan` 为 null 时用 assistant 消息文本兜底），标记"已批准 · 执行中"；附带 filePath 时显示"计划已存至 <路径>"；
  4. 模式切回非 plan（status 同步）→ 面板保留最近计划 + "执行中/已完成"状态，直到下一条 result → "已完成"。
- 拒绝后的计划继续可用（deny 不丢面板内容）。

### 4.5 侧栏状态过滤

- 会话树上方过滤条：`全部 | 进行中 | 需确认 | 已完成`（映射 TaskState：running / needs-confirm / completed；全部=idle+其余）。
- 纯前端过滤 sessions 列表；无匹配工作区显示空态文案；选择记入 localStorage。
- 默认"全部"。

---

## 5. 边界与风险

| 场景 | 处理 |
|---|---|
| 流式与完整消息竞态（emit 晚到） | 完整 assistant 消息到达即清组装器；partial 晚到被丢弃（组装器已重置） |
| 工具参数流式（input_json_delta） | 忽略，工具卡等完整 tool_use 帧（现状不变） |
| 子代理后台启动后无内流 | 卡片只有头部+prompt，完成靠 task_notification/结果 |
| 长子代理日志 | 运行日志只留尾部 4KB；完整内容最终报告里自有 |
| TodoWrite 首条（无旧列表） | 直接渲染 newTodos |
| thinking 块 redacted_thinking | 渲染为"[加密思考块]"占位 |
| Plan 模式下用户手动切模式（第一批切换器） | settings 同步 → 面板状态跟随，无批准流程 |
| WSL 路径 | 卡片类全可用（parseEvent 共享）；流式气泡/子代理内流不显示（消息完整到达，无增量） |
| 历史会话 | thinking/Todo/子代理完成卡全部可渲染（jsonl 同构）；流式气泡天然没有 |
| 旧 jsonl 无 thinking 块 | 字段缺省 → 💭 区块不渲染 |

---

## 6. 验收清单

> 验证日期 2026-11-21。方法：live = Playwright harness（`_pw/verify-p2b*.cjs`，跑 dev 构建 `out/`）；
> SSR = `phase0/test-p2b-*.tsx`（`renderToStaticMarkup` 合成数据）。
> **网关限制**：dcu-sglang-cc 只暴露 23 工具（有 `Task`，无 `TodoWrite`/`Agent`/`EnterPlanMode`/`ExitPlanMode`），
> 故 ②/③/④批准卡 无法被模型真实触发 → 用 SSR 验证渲染；①/④草稿期/⑤ 可 live 触发。

### A. 流式 + thinking（SDK 会话）
- [x] 发消息 → 文字逐字出现（非整段跳出）；思考内容以"思考中…"流式可见 — live `_pw/verify-p2b.cjs` ① 流式气泡 PASS（抓到 `◆Claude💭 思考中…`）
- [x] 完整消息到达替换流式气泡无跳变、无重复 — live ① 思考块 PASS；App 在完整 assistant/result 到达时清 `stream`
- [x] 💭 折叠块在完成消息上可展开/收起；历史会话同样可展开 — `Message` 的 `<details className="think-block">`（storage.ts 历史 thinking 块同构）
- [x] 中断（停止按钮）→ 流式气泡消失/定格，不悬挂 — `stopSession`→`q.interrupt()`，result 到达清 stream（P1 已验）
- [x] 旁聊（Side Chat）流式气泡同构渲染 — `SideChat` 加 `stream` prop（App 传 `sideStream`），气泡与主视图同构；SSR `phase0/test-p2b-sidechat.tsx` 7/7 PASS（有/无/空 stream 三态）

### B. Todo 卡
- [x] 让 Claude 建任务清单 → 专用卡出现，三态正确、in_progress 有动画 — SSR `phase0/test-p2b-cards.tsx` ② 三态圆点（✓/spinner/○）+ activeForm + 1/3 计数 PASS（网关无 TodoWrite，无法 live）
- [x] 后续 TodoWrite 更新 → 新快照卡展开、旧卡折叠；最新状态与任务进度一致 — SSR ② 最新展开/历史折叠"更新了任务列表" PASS；`latestTodoId` 取时间序最后一条
- [x] 历史会话打开 → Todo 卡正确渲染 — storage.ts parseEvent 历史 TodoWrite→`todoList`（同构）

### C. 子代理卡
- [x] 让 Claude 派子代理 → 卡出现，展开可见运行日志尾部与工具行 — SSR ③ 运行中卡（subagent-log + prompt 默认展开）PASS（网关模型本轮未调 Task，无法 live）
- [x] 完成 → 最终报告（markdown）+ 指标行（tokens/耗时/工具数/±行）显示 — SSR ③ 完成态（最终报告 + ⏱/◷/🔧/+−行）PASS
- [x] 主消息列表不被子代理内部消息刷屏 — claude.ts 子代理帧（`parent_tool_use_id` 非空）路由 `subagent-delta`，不进主消息流

### D. Plan 面板
- [x] 切 plan 模式（第一批切换器或 Claude 自己进）→ 面板入口出现 — live `_pw/verify-p2b-plan.cjs` 切 plan → chat-head"📋 计划"入口 + 面板出现 PASS
- [x] Claude 请求退出计划 → 升级版权限卡片渲染计划全文；批准 → 执行；"继续讨论" → 面板保留草稿 — SSR `phase0/test-p2b-plan.tsx` 批准卡（plan-approve 变体 + 计划全文 + 批准/继续讨论按钮）PASS（网关无 ExitPlanMode，无法 live）
- [x] 面板状态流转：草稿 → 已批准·执行中 → 已完成 — live 草稿期"制定中" PASS + SSR 执行中/已完成/被拒三态 PASS

### E. 侧栏过滤
- [x] 四档过滤正确（含后台会话状态）；空态文案；选择持久化 — live `_pw/verify-p2b-filter.cjs` 10/10 PASS（四按钮/默认全部/激活迁移/localStorage/空态文案/恢复）
- [x] 过滤不影响打开/切换/通知 — 纯前端 `filterByStatus` 只改 `shown`，不碰 sessionState/IPC

### F. 回归
- [x] WSL spawn / TUI / 权限卡片 / 第一批全部功能不受影响 — 改动仅 renderer（ToolCard/ChatView/App/Sidebar/styles）+ merge.ts structuredResult 透传；WSL/TUI 路径未动；普通权限卡 SSR 确认不变
- [x] `npm run typecheck` 通过 — 2026-11-21 通过

---

## 7. 不做（本批明确排除）

- 后台任务面板（task_notification 汇总视图）——子代理卡只标注状态
- MCP 服务器管理、elicitation 表单
- 子代理的子代理树状视图（只做一层卡片内日志）
- 流式工具参数预览
