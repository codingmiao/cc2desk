# DESIGN-SDK — 双模式重设计：终端 / 内置（SDK 驱动）

> 状态：**讨论稿 v1.3**（未动代码）。§8 决策已定；§3.5 竞品功能池为 2026-11 调研新增。定稿后并入 `DESIGN.md`。
> 前置研究：SDK API 全貌已从 `@anthropic-ai/claude-agent-sdk@0.3.328` 的 `sdk.d.ts` 逐条确认（见 §3 映射表）。

---

## 0. 目标与不变量

| 目标 | 说明 |
|---|---|
| **TUI 不动** | node-pty + 已装好的 claude CLI（Windows/WSL），一行不改 |
| **GUI 模式改用 Agent SDK** | `query()` 进程内驱动，充分利用 SDK 能力把交互做好 |
| **重新命名两个模式** | "TUI" 和 "可视化" 都不够贴切（见 §1） |

不变量（不因本次改造改变）：
- 会话真相源 = jsonl 文件（SDK 同一格式追加，左侧树/历史/resume 全兼容）。
- 会话生命周期 = per-sessionId 进程常驻 main，与显示解耦；两模式互斥可切（切换杀进程、resume 续接）。
- 公共 API 签名不变：`startSession / startSessionIdle / sendUserMessage / stopSession / killSession / isLive` …新能力只**新增** IPC。

---

## 1. 命名：为什么改、候选、推荐

### 1.1 现状命名的问题

- **"TUI"**：名不副实。那不是我们做的 TUI，是**真终端里跑的官方 claude CLI**（node-pty + xterm.js）。
  用户视角它就是一个终端。且 "TUI" 是行话，设置页已经写成「TUI（终端）」来补救——说明名字本身在硬撑。
- **"可视化"**：什么都没说。GUI 里一切都是"可视化"；它不表达这个模式**是什么**（SDK 驱动的智能体对话界面），
  也不和"终端"形成对仗。做完权限卡片、流式、模型切换后，它实际上是这个应用的**旗舰模式**，配得上一个实名。

### 1.2 候选与结论（已定）

| 方案 | 按钮 | 评价 |
|---|---|---|
| **✅ 已定** | **终端 / 内置** | 来源对仗最工整：**终端 = 外部官方 CLI**（我们只提供终端模拟），**内置 = cc2desk 自带的界面**（SDK 驱动的 GUI）。用户一眼明白"这个是原版命令行，那个是软件自己的界面" |
| B | 终端 / 智能体 | "智能体"直指本质（SDK = Agent SDK），但略抽象 |
| C | 终端 / 对话 | 最直白，但像普通聊天 App，低卖了模式 |
| D | 终端 / 工作台 | 模糊，和文件查看器抢语义（已否） |
| E | CLI / SDK | 暴露实现而非体验 |

设置页下拉可写全：`内置（SDK 驱动的界面）` / `终端（claude CLI）`。

### 1.3 内部标识符（落地：不动值只动文案）

sidecar 和应用设置里持久化的 `mode: 'tui' | 'visual'`、`defaultMode` **保持原值不改**，
只改 UI 显示文案 → 零迁移、老数据直接兼容。代码内部标识符（`switchToTui/switchToVisual` 等）顺手改名，纯内部。
（备选：持久化值也改成 `'terminal' | 'agent'` + 读时兼容旧值——收益低白付迁移成本，不推荐。）

---

## 2. 两个模式的定位（重设计后的心智模型）

```
                cc2desk
        ┌──────────┴──────────┐
     终端模式                内置模式
  （官方 CLI 全保真）      （cc2desk 自带界面）
   node-pty + xterm.js      Agent SDK query()
        │                        │
   "我要原版"               "我要好用的桌面体验"
```

| | 终端模式 | 内置模式 |
|---|---|---|
| 本质 | 官方 claude CLI 跑在真终端里，我们只提供终端模拟 | cc2desk 自研的 agent 对话界面，SDK 进程内驱动 |
| 交互 | 键盘、CLI 原生交互 | 鼠标、卡片化（权限/工具）、流式、文件查看器联动 |
| 功能覆盖 | **永远 100%**（CLI 有什么就有什么） | 按我们对 SDK 的覆盖渐进（§3 路线图） |
| 版本 | 跟用户装的 claude 走 | 跟 SDK 自带的 bundled CLI 走（§7 风险） |
| 宿主 | Windows + WSL | **仅 Windows**（已定，§5）——WSL 会话只提供终端模式 |
| 适合 | power user、需要 CLI 独有功能、WSL 环境 | 日常干活、多会话监控（四态机+通知）、看 diff/文件 |

两模式共享：同一份会话（jsonl）、同一套生命周期与绿点语义、随时互切（互斥，切换 = restart + resume）。

---

## 3. SDK 能力 → 交互映射（"充分利用"的完整清单）

| SDK 能力（已确认存在于 0.3.328） | 交互/UX | 阶段 |
|---|---|---|
| `query({prompt: AsyncIterable})` 流式输入 | 单进程多轮会话（现有行为的官方姿势） | **P1** |
| `canUseTool(toolName, input, {suggestions, title, description…})` | **权限卡片**：允许/拒绝/总是允许（suggestions 作 `updatedPermissions` 回传）——补上现在"权限请求无界面可答直接卡死"的最大缺口 | **P1** |
| `interrupt()` | 停止 = 中止当前回合，进程留活（绿点不灭，语义同 TUI Ctrl+C） | **P1** |
| `system/init` 带 `session_id` | 等 init 回填真实 id，左侧树/resume 全兼容 | **P1** |
| 消息流（`SDKMessage` ≈ stream-json） | `parseEvent()` 直接复用；四态机改由消息流驱动，SDK 会话**不再注入** cc2desk HTTP 钩子（消灭双驱动） | **P1** |
| `includePartialMessages` → `stream_event` | 逐字流式 + **thinking 块**实时渲染（可折叠） | P2 |
| `setPermissionMode()` | 会话内权限模式下拉（默认/接受编辑/计划/跳过）——DESIGN.md §7 早有此设计，SDK 才真正给了开关 | P2 |
| `setModel()` + `supportedModels()` | 会话内模型切换器（下拉真实模型列表） | P2 |
| `mcpServers` / `setMcpServers()` | MCP 服务器配置面板（会话级增删改） | P3 |
| `agents` | 自定义子代理（Task 工具的 agent 定义） | P3 |
| `maxBudgetUsd`/`maxTurns`/`thinking`/`effort` | 预算上限、思考预算控制（会话设置里暴露） | P3 |
| `forkSession` | **"复制会话"官方化**——替代现在手工拷 jsonl 的 hack | P3 |
| `supportedCommands()` | 斜杠命令菜单用真实注册列表（现在靠扫目录） | P3 |
| `backgroundTasks()` / `stopTask()` | 后台任务管理 UI | P3 |
| ~~`spawnClaudeCodeProcess`（自定义 spawn）~~ | ~~WSL 走 SDK 的桥~~ ——**已砍**（内置不再支持 WSL，§5） | ✂️ |

---

## 3.5 竞品功能池 → 内置模式可实现性清单（2026-11 调研）

调研对象：**Claude Code Desktop**（官方 Code 标签页，2026-04 重设计版）、**DeepSeek Harness 桌面端**（v0.2，2026-09）与 **OpenAI Codex 桌面端**（2026-02 首发 / 03 上 Windows）。
分类口径：**SDK 直接** = Agent SDK API 直接支撑；**渲染层** = 消息流里已有数据，纯前端工作；
**需自建** = SDK 不管，cc2desk 自己写（但可行）；**不做** = 超出内置模式定位。

### A. Claude Code Desktop 的功能点

| 功能 | 官方做法 | 内置可实现性 | 依托 | 阶段 |
|---|---|---|---|---|
| 会话侧栏 Mission Control（按状态/项目过滤并行会话） | 侧栏 | ✅ **已有**（两级树 + 四态机 + 通知），可加过滤 | — | P2 打磨 |
| 权限卡片（允许/拒绝/总是允许） | 内联卡片 | ✅ **SDK 直接** `canUseTool` | P1 主体 | **P1** |
| 会话内权限模式下拉（手动/接受编辑/计划/bypass） | 输入框下方选择器 | ✅ **SDK 直接** `setPermissionMode()` | SDK | **P2** |
| 会话内模型切换器 | 模型选择器 | ✅ **SDK 直接** `setModel()` + `supportedModels()` | SDK | **P2** |
| Effort（思考力度）选择 | effort 菜单 | ⚠️ 部分：SDK `effort` 是启动参数，会话中切需确认 `Query` 是否有 setEffort；不行则"新会话时选" | SDK | P3 |
| 逐字流式 + thinking 实时渲染 | 流式气泡 | ✅ **SDK 直接** `includePartialMessages` → `stream_event` | SDK | **P2** |
| 视图模式（普通/思考/详细三档转写密度） | Ctrl+O 循环 | ✅ **渲染层**（thinking 块/工具折叠开关，数据都在消息流里） | 前端 | P2 |
| 上下文用量环（百分比 + 分类明细） | Context 卡片 | ✅ **渲染层**：`result.usage` 的 input+cache tokens ÷ 模型窗口 | 消息流 | P2 |
| 成本/耗时可见（每轮 tokens、耗时角标） | 流内角标 | ✅ **渲染层**：`result.total_cost_usd`/`usage`/时长 | 消息流 | P2 |
| Todo 卡片 | todo 卡 | ✅ **渲染层**：TodoWrite 工具调用渲染成卡片 | 前端 | P2（便宜、观感好） |
| Plan 卡片 | 计划卡 | ✅ **渲染层**：plan 模式产出的计划消息渲染成卡片 | 前端 | P2 |
| 子代理卡片（Task 工具折叠行） | 卡片 | ✅ **渲染层**：流里 `parent_tool_use_id` 已带 | 前端 | P2 |
| diff 审阅 + 行评论回传 Claude | diff 视图 + 行内评论批量提交 | ✅ **需自建**：Monaco diff editor（DESIGN.md §8 已规划）+ 评论拼成一条 user 消息发回（`pump.push`） | Monaco + SDK 流式输入 | P2/P3 |
| 变更摘要卡（+12 −1，点开 diff） | Changes 卡片 | ✅ **需自建**：从 jsonl 工具事件（Edit/Write）聚合，或 `git diff` | 自建 | P3 |
| 文件 @提及 / 图片拖入 | @ 补全 + 加号菜单 | ⚠️ **需自建 + 部分依赖 SDK**：@ 文件补全自建（把路径写进 prompt 即可）；图片需 SDK user 消息支持 image 块（需验证），可行则 P2 | 自建 | P2/P3 |
| 空输入框的"建议下一条 prompt"灰字 | Tab 接受 | ⚠️ **需自建**：额外一次小模型请求（SDK 起个一次性 query 或直连 API），有成本 | 自建 | P3 |
| Side Chat（不打断主任务的旁问，⌘;） | 旁聊窗格 | ✅ **SDK 直接** `forkSession`（同上下文、不影响主线） | SDK | P3 |
| 后台任务面板 | Background tasks 窗格 | ✅ **SDK 直接** `backgroundTasks()` / `stopTask()` | SDK | P3 |
| 跨会话操作（让 Claude 查看/发消息/归档其他会话） | 会话互通 | ⚠️ **需自建**：cc2desk 自定义工具（main 注入），SDK `canUseTool`+自定义 MCP 工具可承载 | 自建+SDK | P3 |
| 每会话 Git worktree 隔离 | 会话即 worktree | ✅ **需自建**：建 worktree、cwd 指过去（与 SDK 无关） | 自建 | P3 |
| 内嵌终端窗格 | 集成终端 | ✅ **已有**（cc2desk 本来就有 node-pty；内置模式加一个终端 pane 即可） | 已有 | P3 |
| 应用预览（dev server 浏览器窗格） | Browser pane，Claude 自验证 | ⚠️ **需自建（半）**：Electron webview 加 localhost 预览 pane 容易；但"Claude 自己截图/DOM 自验证"依赖官方 Desktop 的浏览器工具，SDK 不带 → 先做人工预览，自验证不做 | 自建 | P3 |
| HTML 文件预览 | 点路径预览 | ✅ **需自建**：webview 渲染本地 html | 自建 | P3 |
| 定时任务（Routines） | 云端 cron/API/Webhook | ✅ **需自建**：本地调度器 + headless SDK query（不做云端） | 自建 | P3 |
| PR 监控 / auto-fix / merge | gh 集成 | ✅ **需自建**（gh CLI 封装），工作量大 | 自建 | 不排 |
| 关窗任务继续跑 | 后台执行 | ✅ **天然已有**（per-sessionId 进程常驻 main，与窗口解耦——架构本来就是） | 已有 | — |
| 计算机使用 / iOS 模拟器 / 语音 / 云会话 / 手机 Dispatch | 官方生态 | ❌ **不做**（超出定位；终端模式 + 官方 Desktop 自行覆盖） | — | — |

### B. DeepSeek Harness 桌面端的功能点

| 功能 | dsh 做法 | 内置可实现性 | 依托 | 阶段 |
|---|---|---|---|---|
| **轨迹视图（trajectory）**：时间线 + 每次工具调用的 payload/结果/schema/耗时明细面板 | 官方特色 | ✅ **渲染层**：jsonl 真相源里数据全有，做一个时间线调试视图（对调 prompt/排查 agent 行为极有用，是差异化亮点） | 前端 | P2/P3 |
| 插件管理器（装/卸/禁用/查看） | 一切皆插件 | ⚠️ **映射到 cc2desk = MCP + skills 管理**：SDK `setMcpServers()` + skills 目录扫描 | SDK | P3 |
| 定时任务（带运行历史、跨重启） | 插件 | ✅ 同上"定时任务"（需自建） | 自建 | P3 |
| 关窗不中断 + 退出前警告"有任务在跑" | 后台执行 | ✅ **天然已有** + 退出警告一行代码（查 sessions 里有无 running） | 已有 | P1 顺手 |
| Office/文档预览（Word/Excel/PDF/HTML/MD） | 内置预览 | ⚠️ **需自建**：MD/代码已有（文件查看器）；HTML 加 webview；Word/Excel/PDF 工作量大，按需 | 自建 | P3（仅 HTML/MD） |
| Goal 系统（/goal、暂停/恢复/完成） | 官方特色 | ⚠️ cc2desk 等价物 = 四态机会话状态 + 后台任务面板，不另做 goal 语义 | 已有 | — |
| 语音输入 | 本地 SenseVoice | ⚠️ **需自建**（浏览器 Web Speech API 或 whisper.cpp） | 自建 | 不排 |
| 界面模式多套（standard/minimal/creator） | 插件包组合 | ❌ **不做**：cc2desk 用"视图模式（§A）+ 设置"覆盖，不做多套皮肤 | — | — |
| 多 provider 模型（第三方接入） | 模型指南 | ❌ **不做**：跟 SDK/claude 生态走（要换模型走终端模式自己配） | — | — |

### C. Codex 桌面端的功能点（2026-02 macOS 首发，2026-03 上 Windows，04 大更新）

定位口号"command center for agents"，官方四支柱：并行多代理 / skills / Automations / 代理个性。

| 功能 | Codex 做法 | 内置可实现性 | 依托 | 阶段 |
|---|---|---|---|---|
| 按项目组织的多代理并行（线程切换不丢上下文） | threads by projects | ✅ **已有**（per-sessionId 进程常驻 + 两级树，切走不杀） | 已有 | — |
| 内置 worktree 隔离（同仓库多代理不打架） | 内置 | ✅ **需自建**（同 §A 已列） | 自建 | P3 |
| 线程内 diff 审阅 + 行评论 + "在编辑器里手改" | diff + 编辑器联动 | ✅ 已列（§A：diff 行评论回传 + Monaco 查看器本来就是 cc2desk 规划项） | Monaco | P2/P3 |
| Skills（把工具+约定打包复用） | 官方特色 | ✅ Claude 生态原生有 skills：扫 `.claude/skills` 展示 + `supportedCommands()` 斜杠菜单 | SDK | P3 |
| Automations（定时/重复任务，可产图/图表） | 官方特色 | ✅ 已列（§A/B：本地定时任务 + headless query） | 自建 | P3 |
| 代理个性/自定义行为 | personality | ⚠️ **需自建（轻）**：会话设置里给 CLAUDE.md/`--append-system-prompt` 一个快捷编辑口（SDK `systemPrompt`/settings 支持） | 自建 | P3（可选） |
| 计算机使用 | macOS only | ❌ **不做**（同 §A 结论） | — | — |
| 内置浏览器 | 自带 browser | ⚠️ 已列（§A：dev server/HTML 预览 pane，Electron webview） | 自建 | P3 |
| 多终端标签 | 内置 | ✅ 已列（§A：内置模式加终端 pane；cc2desk 本有 node-pty） | 已有 | P3 |
| SSH 远程 devbox | 早期测试 | ❌ **暂不做**（cc2desk 的 Host 抽象预留了 SSH 位，但本轮不排；WSL 已砍同理） | — | — |
| 文件侧栏富预览（PDF/表格/幻灯片/文档） | 侧栏预览 | ⚠️ 已列（§B：只做 MD/代码/HTML，Office 类不做） | 自建 | P3（仅 HTML/MD） |
| **摘要面板**（跟踪代理计划、引用来源、产出物） | summary pane | ✅ **渲染层（新增采纳）**：会话详情卡展示 Plan 消息、工具引用的文件清单、Edit/Write 产出物列表——jsonl 里全有，便宜且提升"掌控感" | 前端 | P3 |
| GitHub review 评论处理 | gh 集成 | ❌ 不排（同 §A） | — | — |
| 与 CLI/IDE 共享会话历史与配置 | 无缝衔接 | ✅ **天然已有**（真相源就是 `~/.claude` 同一套 jsonl，cc2desk 天生和 CLI 互通） | 已有 | — |

### D. 结论：内置模式的功能主线

按"依托 SDK 的独占能力"排优先级，避免做成大而全：

1. **P1（已定）**：权限卡片（`canUseTool`）——别的方案做不了的灵魂功能。
2. **P2 = 三切换器 + 三可见性 + 三卡片**：
   - 三切换器：权限模式（`setPermissionMode`）、模型（`setModel`）、视图模式（渲染层）
   - 三可见性：逐字流式+thinking、上下文用量、成本/耗时
   - 三卡片：Todo、Plan、子代理（纯渲染层、便宜、观感提升大）
3. **P3 差异化**：**轨迹视图**（jsonl 真相源的独家红利）、Side Chat（`forkSession`）、diff 行评论回传、后台任务面板（`backgroundTasks`）、定时任务、MCP/skills 面板、**会话摘要面板**（Plan/引用来源/产出物，借鉴 Codex summary pane）。
4. 明确不做：云端会话、PR 监控全家桶、计算机使用、语音、多 provider、多套界面皮肤、SSH 远程——保"薄后端 + 好前端"的定位。

---


### 4.1 main：`claude.ts` 改为 SDK 单引擎

```
LiveSession（同一个 Map，绿点/生命周期语义不变）
  └─ SDK 引擎（仅 Windows 会话——WSL 已无内置模式）
        q: Query                 // query() 返回的异步生成器
        pump: InputPump          // promise 队列实现 AsyncIterable<SDKUserMessage>
        pendingPerms: Map<toolUseID, resolver>
```

原 spawn 引擎（`buildSpawn` 及其 wsl 分支、stdin 写帧、init 等待逻辑）**整体删除**——
TUI 模式不经过 `claude.ts`（走 node-pty），删掉不影响终端模式。

- `buildSdkOptions(opts)`：`cwd` / `resume` / `settings`（用户 settings 原样，**不**合并 cc2desk 钩子）/
  `extraArgs`（`string[]`→`Record`）/ `includePartialMessages` / `canUseTool`；
  `fullPermissions` → `permissionMode:'bypassPermissions'` + `allowDangerouslySkipPermissions`。
- SDK 是 ESM-only、main 输出 CJS → 动态 `import()`；在 `dependencies` 里 → `externalizeDepsPlugin()` 自动 external。
- 停止 = `q.interrupt()`；关闭 = `q.close()` + pendingPerms 全部按 deny 解析（防悬挂）。

### 4.2 状态机

`hooks.ts` 加薄包装 `applyStreamEvent(id, event, type?)` → 复用现有 `applyEvent`（乱序/settled/前台/通知全继承）。
SDK 会话从消息流驱动：发送→`UserPromptSubmit`；tool_use→`PreToolUse`；`canUseTool` 被调→`Notification('permission_prompt')`；`result`→`Stop`。
TUI 会话（两宿主）继续走 HTTP 钩子，两路径按 sessionId 天然隔离。

### 4.3 新增 IPC + UI

- `session:permRespond(sessionId, toolUseID, behavior, updatedPermissions?)` → resolve pendingPerm。
- `LiveEvent` 新增 `{type:'permission', sessionId, request}`。
- `ChatView` composer 上方权限卡片 banner（工具名 + title/description + input 摘要 + 允许/拒绝/总是允许）。

---

## 5. 范围决策

| 事项 | 决策 | 理由 |
|---|---|---|
| Windows 内置模式 | **SDK** | 本方案主体 |
| WSL 内置模式 | **✂️ 已砍：内置仅限 Windows** | 双引擎是为 WSL 保留 spawn 的过渡态，代价是 SDK 能力（权限卡片/流式/模型切换…）WSL 全吃不到，"内置"名不副实且债务随 P2 增长。砍掉后 `claude.ts` 收敛为 SDK 单引擎（原 spawn 引擎整体删除），交互能力只对齐一套 |
| WSL 会话 | **只提供终端模式** | WSL 会话 UI 隐藏/禁用"内置"按钮；已存 `mode:'visual'` 的 WSL 老会话回退终端并提示一次 |
| TUI | 完全不动 | — |
| 持久化 `mode` 值 | 不改值只改文案 | 零迁移（WSL 老会话的 visual 值读时按终端对待，不改文件） |

---

## 6. 分阶段

- **P1（核心，一次做完）**：SDK 依赖+动态加载、claude.ts 换 SDK 单引擎（删 spawn 引擎）、权限卡片（IPC+UI）、消息流驱动状态机、interrupt 停止、resume 兼容、命名改文案、WSL 会话禁用内置（老 visual 回退终端）、退出前"有任务在跑"警告。
- **P2（体验，见 §3.5.C）**：三切换器（权限模式 `setPermissionMode` / 模型 `setModel`+`supportedModels` / 视图模式）+ 三可见性（逐字流式+thinking `includePartialMessages`、上下文用量、成本/耗时）+ 三卡片（Todo/Plan/子代理，渲染层）+ "总是允许"持久化。
- **P3（差异化，按需逐个做）**：**轨迹视图**、Side Chat（`forkSession`）、diff 行评论回传、后台任务面板（`backgroundTasks`）、定时任务、MCP/skills 面板（`setMcpServers`）、子代理定义（`agents`）、预算控制、`supportedCommands` 斜杠菜单、worktree 隔离、HTML 预览、变更摘要卡。

## 7. 风险

| 风险 | 应对 |
|---|---|
| SDK 自带 bundled CLI 与用户装的 claude **版本可能不一致**（两模式行为差异） | 默认用 bundled（与 SDK 配套最稳）；必要时 `pathToClaudeCodeExecutable` 指向用户已装 claude |
| 便携包里 SDK 找不到 bundled CLI | 打包验证；回落 `pathToClaudeCodeExecutable` |
| ESM/CJS 边界 | 动态 `import()`，已确认 main 是 CJS + externalizeDeps |
| WSL 用户想要 GUI 体验 | 明确取舍：WSL = 终端模式。将来需求强了再评估 `spawnClaudeCodeProcess` 桥接（本轮不做） |

## 8. 决策记录

1. **命名：已定 → 终端 / 内置**（来源对仗：终端 = 外部 CLI，内置 = cc2desk 自带界面）。
2. **WSL：已定 → 砍掉内置连 WSL，内置仅限 Windows**（原"默认完全权限"方案随之作废——不再有 WSL 内置会话）。WSL 会话只提供终端模式，老 visual 会话回退终端。理由：保留 spawn 双引擎会让 WSL 吃不到全部 SDK 能力，债随 P2 增长；砍掉后单引擎、交互只对齐一套。
3. P2 里"流式"和"模型/权限切换器"的实施顺序——可并行，不阻塞 P1，做的时候再定。
