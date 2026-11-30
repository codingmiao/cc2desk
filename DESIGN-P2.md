# DESIGN-P2 — 内置模式第一批：状态栏三切换器 + 上下文用量环 + 每轮性能指标 + Side Chat

> 前置：DESIGN-SDK.md（内置模式 SDK 引擎）已合入 main（1af4bef）。
> SDK 版本基准：`@anthropic-ai/claude-agent-sdk` 0.3.328，所有签名已对照 `sdk.d.ts` 核实。

## 0. 背景与范围

内置模式当前"就一个美化过的聊天窗口"：当前模型 / 权限模式 / 思考强度用户无从知晓，也没有任何性能可见性。用户接的是内网模型（`ANTHROPIC_BASE_URL`），需要用 tokens / 耗时 / tokens/s / TTFT / 缓存命中来监测调优后端 —— 而这些指标全部由 CLI 客户端本地测量，与后端是谁无关，正好全可用。`result` 自带的 `total_cost_usd` 是按官方定价估算的，内网场景无意义，**本批丢弃 $ 成本显示**。

四个功能：

1. **会话状态栏三切换器**：模型 / 权限模式 / 思考强度，可看可切（SDK 进程内控制 API）。
2. **上下文用量环**：`getContextUsage()` 的百分比 + 分类明细（SVG 环 + 图例）。
3. **每轮指标角标**：每条 result 消息下方一行 —— 本轮 in/out tokens、缓存命中、耗时、tokens/s、TTFT、重试次数。
4. **Side Chat（旁聊）**：聊天区右侧抽屉，两种形态 —— 干净上下文（新会话）或带主会话上下文（`forkSession: true` + `resume` 分叉，主会话 transcript 不动）。

### Side Chat 要点（已核实）

- **干净上下文**：同 cwd 起一个隐藏新会话（`StartSessionOpts.forkFrom` 缺省）。
- **带上下文分叉**：`Options.forkSession: true` + `resume: 主会话id` → 新 sessionId，原会话分毫不动；fork 点固定在打开时刻，抽屉里给 `[重新分叉]` 同步最新。
- **隐藏**：side 会话写 sidecar meta `side: true`（`SessionMeta.side`），`listWorkspaces` 过滤不出现在侧栏；杀死即销毁（jsonl 留在磁盘但永不显示）。
- **成本**：分叉首条 = 全上下文请求，前缀与主会话逐字节相同 → 缓存大概率命中；同时只开一个旁聊；仅 Windows SDK 会话（主会话是 WSL/TUI 时入口禁用）。

范围约束：

- **仅 Windows SDK 会话**（内置模式 live 会话）。WSL spawn 路径与 TUI 不动 —— WSL 无 `q`（Query 对象），三切换器与用量环直接隐藏。
- **历史回放也带指标角标**（jsonl 里有同样字段，可离线重算）；状态栏与用量环仅 live 会话（历史会话没有 Query 对象）。

---

## 1. 数据来源（全部已核实）

### 1.1 控制类（状态栏三切换器）

| 能力 | API | 备注 |
|---|---|---|
| 模型列表 | `q.supportedModels(): Promise<ModelInfo[]>` | `ModelInfo = {value, resolvedModel?, displayName, description, supportsEffort?, supportedEffortLevels?: EffortLevel[], …}` |
| 切模型 | `q.setModel(model?: string): Promise<void>` | 传 `ModelInfo.value` |
| 切权限模式 | `q.setPermissionMode(mode: PermissionMode): Promise<void>` | `'default' \| 'acceptEdits' \| 'plan' \| 'bypassPermissions' \| 'dontAsk' \| 'auto'` |
| 切思考强度 | `q.applyFlagSettings({effortLevel}): Promise<void>` | **浅合并**；`effortLevel` 接受 `'low'|'medium'|'high'|'xhigh'|'max' | null`，`null` = 恢复默认；不带 `ultracode` 键时切 effort 会关掉 ultracode（我们不用 ultracode，无影响）；**可能 reject，必须 catch**。`setMaxThinkingTokens` 已废弃，不用 |

三项均仅 streaming-input 模式可用 —— 我们正是。

### 1.2 状态回填与同步（切换器当前值从哪来）

- **初始值**：`system/init` 消息带 `model: string`、`permissionMode: PermissionMode`、`effort?: EffortLevel | null`（SDK 子进程传输上有此字段；null/缺省 = 未设）。
- **中途变化**：`system/status` 消息（`SDKStatusMessage`）带 `permissionMode?`，可跟踪（如模型自己切的 plan 模式）。
- **自己切完**：`setModel` / `setPermissionMode` / `applyFlagSettings` resolve 后，main 主动更新本地状态并下发同步事件。

### 1.3 上下文用量（用量环，Desktop 同款两级下钻）

`q.getContextUsage({detail:'full'})` 返回的就是 CLI `/context` / Desktop 用的同一份完整数据（已对照 sdk.d.ts 逐字段核实）：

- **`categories[]`**：分类行，带**稳定 id**（`system_prompt` / `system_tools` / `mcp_tools` / `mcp_instructions` / `custom_agents` / `memory_files` / `skills` / `messages` / `autocompact_buffer` / `free_space`…，未知 id 当缺省忽略）+ `tokens` + `color` + `kind:'used'|'free'|'buffer'|'deferred'` → 环的分段直接用。
- **下钻明细**（均为可选数组，空了隐藏）：
  - `systemPromptSections[]` —— 系统提示词逐段 tokens；
  - `systemTools[]` / `mcpTools[]`（逐工具，MCP 含未加载标记）/ `deferredBuiltinTools[]`；
  - `mcpInstructions[]` —— 逐 MCP server 说明占比；
  - `memoryFiles[]`（逐文件）/ `skills[]` / `agents[]`；
  - `messageBreakdown` —— 工具调用 / 工具结果 / 附件 / assistant / user 各占多少 + `toolCallsByType[]`（**按工具名**聚合的调用+结果 tokens，直接看哪个工具最烧上下文）。
- `over_limit?{tokens_over, kind}`、`autoCompactThreshold?`、`isAutoCompactEnabled`。
- **占比分母**：legend 百分比一律 `tokens / maxTokens`（CLI gridRows 同款；`totalTokens` 只是 used 类之和，除它会爆出 126%）。`messageBreakdown.attachmentTokens` 混入 CLI 内部系统附件（`prompt_snapshot` 等，不占窗口、动辄 20 万 tok），按 `attachmentsByType` 拆出去单独标注。

仅在会话 idle 时调用有完整意义（running 中 API 可能拒绝或返回旧值，catch 后忽略）。

### 1.4 每轮指标（result 角标）

`SDKResultSuccess` 字段（**0.3.328 网关实测，2026-11-20**）：

- `usage: {input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens}` —— **单轮值**（与 `model_usage_since_last_result` 完全一致），直接用，**不做累计差值**（旧版曾为累计值；做差会把第二轮起全钳成 0 —— 首 bug 根因）。
- `duration_ms`（单轮总耗时）、`duration_api_ms`（**跨轮累计值**！单轮 API 时间 = 与上一条 result 的差值）、`ttft_stream_ms`（真 TTFT）、`ttft_ms`（不可靠，首轮可到 60s+，仅作老数据回落）。
- `num_turns`（本轮内 agentic 步数）。

派生公式（renderer 不算，main 算好存下）：

```
tps          = output_tokens / ((单轮apiMs - ttft_stream_ms) / 1000)   // 单轮apiMs = 累计duration_api_ms与上轮差值；差值≤0时回落 duration_ms − ttft
cacheHitRate = cache_read / (input + cache_creation + cache_read)       // 三者全 0 时显示 —
```

重试计数：`{type:'system', subtype:'api_retry'}` 消息带 `attempt / max_retries / retry_delay_ms / error_status / error`，两条 result 之间累计，计入下一条 result 的角标。

---

## 2. 共享类型（`src/shared/types.ts` 新增）

```ts
// 每轮性能指标（live 由 claude.ts 消息循环算，历史由 readHistory 后处理算）
export interface TurnMetrics {
  inTokens: number        // input_tokens 差值
  outTokens: number       // output_tokens 差值
  cacheWrite: number      // cache_creation 差值
  cacheRead: number       // cache_read 差值
  cacheHitRate: number | null  // null = 三项全 0，无意义
  durationMs: number      // duration_ms
  apiMs: number           // duration_api_ms
  ttftMs: number | null   // ttft_stream_ms ?? ttft_ms ?? null
  tps: number | null      // 生成段吞吐；分母 ≤0 时 null
  numTurns: number
  retries: number         // 期间 api_retry 次数
}

// 上下文用量（getContextUsage full detail 的渲染投影，只留 UI 要的）
export interface ContextUsage {
  totalTokens: number
  maxTokens: number
  percentage: number
  autoCompactThreshold: number | null
  overLimitTokens: number | null        // >0 = 已超窗，橙色警示
  // 分类环（id 稳定，renderer 用 id 映射中文标签，未知 id 原样显示 name）
  categories: { id?: string; name: string; tokens: number; color: string; kind: string }[]
  // 下钻明细（main 原样透传，空数组/缺省 → UI 隐藏该节）
  systemPromptSections?: { name: string; tokens: number }[]
  systemTools?: { name: string; tokens: number }[]
  mcpTools?: { name: string; serverName: string; tokens: number }[]
  mcpInstructions?: { serverName: string; tokens: number }[]
  memoryFiles?: { path: string; type: string; tokens: number }[]
  skills?: { name: string; tokens: number }[]
  agents?: { agentType: string; tokens: number }[]
  messageBreakdown?: {
    toolCallTokens: number
    toolResultTokens: number
    attachmentTokens: number
    assistantMessageTokens: number
    userMessageTokens: number
    toolCallsByType: { name: string; callTokens: number; resultTokens: number }[]
  }
}

// 会话设置（状态栏数据 + 同步事件载荷）
export interface SessionSettings {
  model: string                  // 当前模型 id
  permissionMode: string         // PermissionMode
  effort: string | null          // 'low'…'max' | null（null = 默认）
  supportedModels?: { value: string; displayName: string; supportedEffortLevels?: string[] }[]
}
```

`ChatMessage` 加 `metrics?: TurnMetrics`；`LiveEvent` 加变体：

```ts
| { type: 'settings'; sessionId: string; settings: SessionSettings }
```

---

## 3. main 侧改动

### 3.1 `src/main/claude.ts`

`LiveSession` 增加字段：

```ts
supportedModels?: ModelInfo[]        // 首次 getSupportedModels 后缓存
settings: { model: string; permissionMode: string; effort: string | null }  // init 回填，切换后更新
prevUsage?: Usage                    // 上一条 result 的累计 usage（做差用）
retriesSinceResult: number           // api_retry 计数，result 后清零
```

消息循环（`runMessageLoop`）改动：

- `system/init` → 现有 resolveId 之外，回填 `settings`（model / permissionMode / effort），并触发一次 `getSupportedModels()` 缓存（不阻塞 init），完成后 emit `settings` 事件（带列表）。
- `system/status` → 有 `permissionMode` 时更新 settings 并 emit。
- `system/api_retry` → `retriesSinceResult++`（WSL 路径天然不会出现，不用管）。
- `result` → 计算 TurnMetrics（累计 usage 做差，负值钳 0；retries 清零），塞进 result ChatMessage 的 `metrics` 再 emit；照旧 `applyStreamEvent('Stop')` + idle。

新增导出（`index.ts` 的 IPC 调用）：

```ts
getSessionSettings(id): SessionSettings | null          // 含缓存列表（还没取到就现场 await 一次）
setSessionModel(id, model): Promise<void>               // q.setModel → 成功后更新 settings + emit
setSessionPermissionMode(id, mode): Promise<void>       // 同上
setSessionEffort(id, effort: string | null): Promise<void>  // applyFlagSettings({effortLevel}) → 同上
getContextUsage(id): Promise<ContextUsage | null>       // full 失败 → 降级 summary（下钻字段为空）→ 再失败 null
```

切换失败的错误通过现有 `{type:'error'}` 事件上抛（如 applyFlagSettings reject），设置值**不更新**（UI 下拉回弹到真实值）。

### 3.2 `src/main/index.ts` 新 IPC

`session:getSettings` / `session:setModel` / `session:setPermissionMode` / `session:setEffort` / `session:getContextUsage`，全部 `(e, sessionId, …) => …`，非 live 或 WSL 会话返回 null / no-op。

### 3.3 `src/main/storage.ts`（历史路径指标）

`readHistory` 逐行解析后加一个**顺序后处理**（`parseEvent` 是无状态的，累计差值必须整体过一遍）：

- 维护 `cumUsage`（最近一次 result 的累计 usage）与 `retryCount`；`raw` 行里 `subtype==='api_retry'` 计数、`type==='result' && usage` 做差 → 给对应 result 消息挂 `metrics`（公式同 live 路径，抽一个公共 `computeTurnMetrics(prev, cur, retries)` 放 `claude.ts` 或独立 util，两路共用）。
- 差值为负（`/clear` 后的首条 result）钳 0。

> **⚠️ 实测修正（2026-11-20）**：jsonl 里**没有 `type:'result'` 条目**（type 直方图只有 user/assistant/system/cost-state/attachment 等；`system` 仅 `local_command`，无 `api_retry`）。turn 级 `duration_ms`/`ttft`/`num_turns` 只存在于 live 的 `result` 消息，**不落盘**；`cost-state` 只有会话级累计（`totalAPIDuration` 等），无法拆到单轮。因此 `readHistory` 的 metrics 分支是**死代码**，历史会话一律回落 `✓ 完成`（优雅降级，不崩）。**历史指标角标 = 已知限制**，非 bug。若要支持，需另存 turn 指标（如写 sidecar 或改 jsonl 结构），超出本批范围。

### 3.4 `src/preload/index.ts`

加五个桥：`getSessionSettings` / `setSessionModel` / `setSessionPermissionMode` / `setSessionEffort` / `getContextUsage`。

---

## 4. renderer 侧改动

### 4.1 `ChatView.tsx`

**状态栏**（composer 上方一条细栏，仅 builtin live 且非 WSL 会话显示）：

```
┌────────────────────────────────────────────────────┐
│ [opus-4-6 ▾] [权限:默认 ▾] [思考:高 ▾]      ◔ 43%  │
└────────────────────────────────────────────────────┘
```

- 三个下拉：模型（displayName + value）、权限模式（中文标签：默认/接受编辑/计划/完全放行/不再询问/auto）、思考强度（当前模型的 `supportedEffortLevels` + 首项"默认"；模型不支持 effort 时整个下拉禁用）。
- 最右侧放**上下文环迷你版**（见下），点开弹出明细面板。
- 数据来源：新 prop `settings: SessionSettings | null` + 回调 `onSetModel/onSetPermissionMode/onSetEffort`；`settings === null`（WSL / 历史）→ 整条隐藏。

**上下文用量环（环 + 两级下钻，Desktop 同款）**：

- 迷你 SVG 环（28px，百分比数字居中，超 `autoCompactThreshold` / `over_limit` 变橙）。
- 点击展开浮层，从上到下：
  1. **大环**（按 categories 分段着色，`stroke-dasharray` 拼环，`color` 直接用 SDK 给的）+ 图例（中文名 + tokens + 占比；id→中文映射：系统提示词/系统工具/MCP 工具/MCP 说明/子代理/记忆文件/技能/消息/自动压缩预留/剩余空间，未知 id 显示原 name）。
  2. **分类下钻**：图例行可展开 —— 系统提示词 → `systemPromptSections` 逐段；系统工具 → `systemTools` 逐工具；MCP 工具 → `mcpTools` 逐工具（带 server 名）；MCP 说明 → `mcpInstructions` 逐 server；记忆文件/技能/子代理 → 各自逐项。明细行只列 Top（按 tokens 降序，默认前 8 行 + "共 N 项"）。
  3. **消息构成**（固定节）：工具调用 / 工具结果 / 附件 / assistant / user 五段占比条 + `toolCallsByType` 按工具名聚合 Top 列表（调用 tokens / 结果 tokens 两列）——调优时直接看哪个工具最烧上下文。
- `deferred` 类别的行单独灰显并标注"（按需加载）"（不占上下文窗口，仅提示；鼠标悬停有说明）。
- 刷新时机（App.tsx 驱动）：会话打开/切换到该会话时、收到该会话 status→idle 时（即每轮结束）、`/clear` 后的下一条 result。调 `api.getContextUsage(sessionId)` 存 state 传给 ChatView；null（不支持/失败）→ 环显示 `—`。

**每轮指标角标**（替换现有 result-line 的 `$cost`）：

```
✓ 完成 · 12.4s · ↑1.2k ↓856 · 缓存命中 94% · 78 tok/s · TTFT 320ms · 3 步
                                                          [↻ 重试×2]   ← retries>0 时才显示，橙色
```

- 数字人性化（1.2k / 3.4M）；`cacheHitRate`/`tps`/`ttftMs` 为 null 时整段省略；`durationMs` 用 `duration_ms`（含本地等待，更贴近体感）。
- 历史消息同样走 `m.metrics`（readHistory 已挂上），无 metrics 的旧会话回落到现在的 `✓ 完成`。

### 4.2 `App.tsx`

- 新 state：`settingsMap: Record<string, SessionSettings>`、`ctxUsage: ContextUsage | null`（只存当前打开的会话）。
- 事件接线：`settings` 事件 → 更新 `settingsMap[sessionId]`（不受前台选择守卫限制，后台会话切换也要同步）。
- `send()` 后（本轮开始）不拉 usage；收到该会话 `status === 'idle'` 事件时拉 `getContextUsage`。
- 打开/切换到 builtin live 会话时：`api.getSessionSettings(id)` 拉一次（SDK 会话 init 已完成，立即有值），同时拉 usage。
- 三个切换回调 → `api.setSessionModel/…`；失败时 main 已 emit error，弹现有 error-banner，下拉因 settings 未变自动回弹。

---

## 5. 边界与风险

| 场景 | 处理 |
|---|---|
| `applyFlagSettings` reject（如模型降级不支持） | catch → error 事件，settings 不更新，UI 回弹 |
| `/clear` 后累计 usage 归零，差值为负 | 钳 0；TPS 分母 ≤0 → null |
| fullPermissions（bypassPermissions）会话 | 状态栏照常显示三切换器；权限下拉仍可切（SDK 允许），无权限卡片行为不变 |
| WSL spawn 路径 | 无 q：状态栏/环隐藏；WSL 的 result 消息里也有 usage 字段（stream-json 同构），**指标角标照常**（claude.ts 的 WSL 分支同样过 computeTurnMetrics） |
| 历史会话（未打开 live） | 指标角标有（readHistory 后处理）；状态栏/环隐藏 |
| getContextUsage 在 running 中被调 | catch → null → 环保持上次值 |
| 网关无 `count_tokens` 端点（`full` 模式失败） | 降级链：`full` 失败 → 重试 `summary`（总数/百分比/缓存仍准，分类为本地估算，逐段/逐工具下钻节隐藏）→ 再失败 → 环显示 `—`。刷新仅在每轮结束/切会话时拉一次，克制 count_tokens 流量 |
| 老版本 jsonl 缺 ttft 字段 | `?? null` 链，角标省略该段 |
| supportedModels 拉取失败/慢 | 状态栏先显示 init 的 model 字符串，列表到了再补（settings 事件再发一次） |

---

## 6. 验收清单（分组自验，全过才打勾；打勾注明方式+日期）

### A. 共享类型 + IPC 通路
- [x] `TurnMetrics` / `ContextUsage` / `SessionSettings` / `settings` 事件类型就位，typecheck 通过（typecheck 0 错误，2026-11-20）
- [x] 五个新 IPC（getSettings/setModel/setPermissionMode/setEffort/getContextUsage）main↔preload↔renderer 打通（index.ts handle + preload 桥 + renderer api 调用审查，2026-11-20）

### B. main：状态栏数据链
- [x] SDK 会话 init 后 settings（model/permissionMode/effort）回填并下发；supportedModels 缓存后二次下发（Playwright：状态栏三下拉已填充，模型 6 项含 supportedModels，2026-11-20）
- [ ] `setModel` / `setPermissionMode` / `setEffort(null 含)` 各自生效且 settings 事件同步（`/model` `/perm` 等价）（部分：Playwright 已验 `setPermissionMode` 回环 default→acceptEdits→default，select 值同步更新；`setModel`/`setEffort` 未单独回环验证，2026-11-21）
- [ ] 切换失败（构造一个非法 effort）→ error 事件、值不更新

### C. main：每轮指标
- [x] live：连发两轮，第二轮角标为**差值**而非累计（Playwright 连发两轮：第1轮 `↑206 ↓20`、第2轮 `↑47 ↓59`，第2轮 in<第1轮 in 证明 usage 为单轮值；duration_api_ms 为跨轮累计、代码做差得单轮 API 时间，tps 合理，2026-11-21）
- [ ] live：`/clear` 后首轮差值为负被钳 0，不出现负数
- [ ] api_retry 注入（内网断连模拟或代码路径审查）→ retries 计入下一条 result
- [~] 历史：关会话重开，result 角标与 live 时一致 —— **已知限制，无法达成**：jsonl 无 `result` 条目、无 turn 级 duration/ttft/num_turns（仅会话级 cost-state 累计），历史一律回落 `✓ 完成`（详见 §3.3 实测修正，2026-11-20）

### D. renderer：状态栏三切换器
- [x] 三下拉显示当前真实值；模型列表来自 supportedModels；effort 选项随模型变化（Playwright：模型=claude-opus-5-5 权限=default 思考=默认，选项 6/6/6，2026-11-20）
- [ ] 三项各切换一次：下一轮回复确实按新设置走（如切 plan 模式 → 回复变计划）
- [ ] WSL / 历史会话：状态栏整条隐藏（代码路径：settings===null 不渲染；未单独 Playwright 验证）

### E. renderer：上下文用量环
- [x] 环百分比与 `/context` 大致吻合；分类明细颜色/占比与 CLI 一致（Playwright：环 17%、7 行分类 + 消息构成，2026-11-20）
- [x] 分类下钻：系统提示词逐段 / MCP 工具逐个 / 记忆文件逐个 / 消息构成（含按工具名聚合）都能展开看到（Playwright：popup 展开 7 行分类 + 消息构成，2026-11-21）
- [x] 打开/切会话时刷新（Playwright：settings 事件触发补拉后环从 `—` 变百分比，2026-11-20）
- [ ] 每轮结束后（status→idle）自动刷新；超 autoCompact 阈值 / 超窗变橙
- [x] 不支持/失败时显示 `—` 不报错；无 MCP/技能的会话对应下钻节隐藏（Playwright：无 MCP 会话下钻节隐藏，2026-11-20）
- [ ] 无 count_tokens 网关（模拟 full reject）：降级 summary，环+粗分类可用、下钻节隐藏

### F. renderer：每轮指标角标
- [x] 角标字段完整显示（耗时/in-out/缓存命中/TPS/TTFT/步数），数字人性化（Playwright live：`✓ 完成 · 7.2s · ↑22k ↓72 · 缓存命中 1% · 9 tok/s · TTFT 5.8s · 1 步`，2026-11-20）
- [x] 旧 jsonl（无 ttft）会话回落不崩；无 metrics 的老消息只显示 `✓ 完成`（Playwright：历史会话 0 指标行、不崩，2026-11-20）
- [x] $cost 不再显示（Playwright live：指标角标无 `$` 金额，2026-11-21）

### G. 回归
- [ ] 权限卡片 / 停止(interrupt) / resume / WSL spawn / TUI 全不受影响
- [x] `npm run typecheck` 通过（0 错误，2026-11-20）

### H. Side Chat
- [x] 内置会话打开旁聊（干净 / 带上下文两形态）→ 抽屉出现、可对话、主会话消息列表不动（Playwright：干净抽屉打开含 composer；fork 抽屉打开并可对话；主会话为独立 session 结构上不受影响，2026-11-21）
- [x] 带上下文形态：旁聊能答出主会话前文内容（fork 生效）；主会话 transcript 文件无新增（Playwright：fork 答出"先列出 cc2desk 根目录文件清单"等主会话前文；fork 走 `forkSession:true` 建新会话文件，主 transcript 结构上不受影响，2026-11-21）
- [ ] 重新分叉 → 旁聊替换为新 fork，能看到主会话最新进展
- [x] side 会话不出现在侧栏（重启应用后也不出现）（Playwright：fork 旁聊后侧栏会话数 18→18 不变；side:true 写 sidecar，侧栏按 side 过滤，2026-11-21）
- [ ] 同时只开一个旁聊；主会话切走再切回，旁聊仍活着（生命周期同主会话）
- [ ] WSL / TUI / 历史会话：入口禁用或隐藏
- [x] 关闭抽屉 = 杀旁聊进程；退出应用正常（before-quit 清理）（Playwright：点"关闭"按钮抽屉消失、旁聊进程被 kill；before-quit 清理为代码路径，2026-11-21）

---

## 7. 不做（本批明确排除）

- 逐字流式 / thinking 展示（批次二，见 DESIGN-P2B.md）
- Plan 面板、Todo 卡、子代理卡、侧栏过滤（批次二，见 DESIGN-P2B.md）
- diff 审阅 + 行评论回传（批次三，见 DESIGN-P2C.md）
- `total_cost_usd` 显示（内网模型无意义，永久丢弃）
- ultracode / fastMode 切换（applyFlagSettings 支持但 UI 不暴露）
