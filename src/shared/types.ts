// 共享类型：main 进程与 renderer 之间通过 IPC 传递的数据结构。

export type HostKind = 'windows' | 'wsl' | 'ssh'

// 左侧树：host → workspace → session
export interface SessionMeta {
  sessionId: string
  title: string
  mtime: number
  size: number
  live: boolean // 是否有活着的 claude 进程
  cwd?: string // 真实工作目录（从 jsonl 事件里读，resume 时 spawn 用）
  host: HostKind // 会话所在宿主（windows / wsl / ssh）
  wslUser?: string // WSL 会话所属用户（空 = 默认用户）。起 claude / 定位文件都按它。
  sshHost?: string // SSH 会话对应 settings.remoteHosts 的主机名（空 = 第一台）
  extraArgs?: string[] // 用户为该会话设置的额外参数（sidecar 持久化，下次开启带上）
  settingsPath?: string // 用户为该会话指定的 settings 文件路径（sidecar 持久化，下次开启带上）
  fullPermissions?: boolean // 完全权限（--dangerously-skip-permissions，sidecar 持久化，下次开启带上）
  maxBudgetUsd?: number // 预算上限 USD（内置模式 query 累计花费超过即停；sidecar 持久化，下次开启带上）
  mode?: 'tui' | 'visual' // 该会话的显示模式（sidecar 持久化）。未设 → 打开时回落应用默认模式。
  side?: boolean // Side Chat 隐藏会话（sidecar 标记），listWorkspaces 过滤不进侧栏
}

export interface Workspace {
  id: string // host:dir（wsl 为 wsl:<user>:<dir>，user 空 = 默认用户）
  host: HostKind
  dir: string // 编码后的目录名（wsDir，sessionDir 定位用）
  cwd: string
  label: string // 显示名（cwd 末段）
  sessions: SessionMeta[]
}

// 渲染用的消息（从 jsonl 解析或实时事件归一化而来）
export type MsgKind = 'user' | 'assistant' | 'tool' | 'system' | 'result'

// 工具卡片状态机（抄 harness 的 ToolRowState）
export type ToolState = 'preparing' | 'running' | 'ok' | 'error' | 'stopped'

export interface ToolInfo {
  name: string
  input: unknown
  result?: unknown
  isError?: boolean
  // tool_use.id ↔ tool_result.tool_use_id，用来把"发起"和"结果"合并成一张卡片
  toolUseId?: string
  state?: ToolState
  // 结构化输出（user 消息顶层 tool_use_result 原样透传）：子代理卡 / diff 卡用
  structuredResult?: unknown
}

// TodoWrite 卡的一条任务
export interface TodoItem {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  activeForm?: string
}

// P2C diff 卡：structuredPatch 的渲染投影（renderer 从 tool.structuredResult 投影，
// 避免依赖 SDK 字段拼写；live/历史同构）。
export interface DiffHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  // 统一 diff 行：' ' 上下文 / '-' 删除 / '+' 新增（首字符是标记，其余是行内容）
  lines: string[]
}
export interface DiffInfo {
  kind: 'edit' | 'write-create' | 'write-update'
  filePath: string
  hunks: DiffHunk[]
  additions: number // '+' 行数（自算，不依赖 gitDiff）
  deletions: number // '-' 行数
  fullNewText?: string // Write 的 content / Edit 的 newString（"查看全文"用，>256KB 丢弃）
}

// P3 变更摘要卡：一轮（user→…→result）内所有 Edit/Write 的聚合。
// 渲染层从该轮的 tool 消息算出（见 diff.ts aggregateRoundChanges），挂在 result 消息上。
export interface RoundChange {
  files: { filePath: string; additions: number; deletions: number; diff: DiffInfo }[]
  totalAdd: number
  totalDel: number
}

// P3 会话摘要面板：整个会话的文件操作聚合（会话级，非单轮）。
// 产出物 = Edit/Write（按文件去重，保留最后一次），引用 = Read（按首次出现顺序去重）。
// 渲染层从全部 tool 消息算出（见 diff.ts aggregateSessionSummary）。
export interface SessionSummary {
  outputs: { filePath: string; additions: number; deletions: number }[]
  inputs: string[]
  totalAdd: number
  totalDel: number
}

// P3 轨迹视图：整个会话的时间线（按轮分组）。渲染层从 messages 算出（见 trajectory.ts buildTrajectory）。
export interface TrajTool {
  name: string
  summary: string // 单行摘要（command/file_path/pattern…）
  state: ToolState
  isError: boolean
  resultSnippet: string // 结果首行截断（折叠态显示）
  resultFull: string // 完整结果文本（展开态显示）
}
export interface TrajRound {
  index: number
  userText: string // 该轮的用户 prompt
  tools: TrajTool[]
  metrics?: TurnMetrics // 该轮 result 的指标（耗时/token）
}
export interface Trajectory {
  rounds: TrajRound[]
  totalTools: number
  totalDurationMs: number
}

// P3 后台任务面板：一个后台任务（shell / subagent / monitor / workflow）。
// 数据源 = SDK 的 background_tasks_changed 事件（REPLACE 语义：整组替换，只含"活着"的任务）。
// 任务完成即从列表移除（另有 task_notification 单独通知），故面板只展示"正在后台跑"的任务。
export interface BgTask {
  id: string // task_id
  type: string // task_type：'shell' | 'subagent' | 'monitor' | 'workflow' | ...
  subagentType?: string // subagent 任务的 agent 类型（如 general-purpose）
  description: string // 人话描述（SDK 截断到 1000 字符）
  parentTaskId?: string // 发起该任务的父 subagent（无 = 主线程发起）
  ambient?: boolean // 非活动任务（watcher 等），UI 降权显示
}

// P3 技能浏览器：一个可用技能（来自 <cwd>/.claude/skills 或 ~/.claude/skills 下的 SKILL.md）。
// 数据源 = 扫描目录 + 解析 SKILL.md 的 YAML frontmatter（name/description）。
// 同名技能项目级优先（覆盖用户级）。content = SKILL.md 全文（点开看正文）。
export interface SkillInfo {
  name: string // frontmatter name（缺省 = 目录名）
  description: string // frontmatter description（缺省 = 空）
  source: 'project' | 'user' // 来自项目级还是用户级
  path: string // SKILL.md 绝对路径（点开看正文用）
  content: string // SKILL.md 全文
}

// P3 MCP 面板：一个已配置的 MCP server（只读浏览，不管理）。
// 数据源 = 三处合并：<cwd>/.mcp.json（项目级）+ ~/.claude.json 的 projects[<cwd>].mcpServers
// （按项目）+ ~/.claude.json 顶层 mcpServers（用户级）。同名 server 项目级优先。
// 只读：cc2desk 不写 MCP 配置（避免破坏用户配置），只展示"当前会话能用哪些 MCP"。
export interface McpServerInfo {
  name: string // server 名（mcpServers 的 key）
  type: string // 'stdio' | 'sse' | 'http' | 'ws'（缺省 = 空）
  command?: string // stdio 的可执行命令
  args?: string[] // stdio 参数
  url?: string // sse/http/ws 的 URL
  env?: Record<string, string> // 环境变量（展示用，值可能敏感 → UI 打码）
  source: 'project' | 'user' // 来自项目级（.mcp.json / 按项目）还是用户级
}

// 当前会话**实际加载**的 MCP server（SDK init 的 mcp_servers / mcpServerStatus() 的投影，
// 见 main/pure/mcp-status.ts）。只有在线的内置会话才有（SessionSettings.mcpServers）。
// 与 McpServerInfo（按配置文件扫出来的）的区别：这里是会话真正连上的，含 cc2desk 内置的、
// 插件带的、--settings / settings.json 里配的，并带连接状态与失败原因。
export interface McpLiveServer {
  name: string // server 名
  status: string // connected | failed | needs-auth | pending | disabled
  source?: string // 配置来源：sdk | plugin | user | project | local | dynamic | managed ...
  error?: string // status = failed 时的原因
  tools?: string[] // 已连接时提供的工具名
  type?: string // stdio | sse | http | claudeai-proxy …
  command?: string
  args?: string[]
  url?: string
  envKeys?: string[] // 环境变量名（值不投影，可能敏感）
}

// P3 子代理浏览器：一个自定义子代理（来自 <cwd>/.claude/agents 或 ~/.claude/agents 下的 *.md）。
// 数据源 = 扫描目录 + 解析 .md 的 YAML frontmatter（name/description/tools）。
// 同名子代理项目级优先（覆盖用户级）。content = .md 全文（点开看正文）。
export interface AgentInfo {
  name: string // frontmatter name（缺省 = 文件名去 .md）
  description: string // frontmatter description（缺省 = 空）
  tools?: string // frontmatter tools（逗号分隔的工具白名单，缺省 = 空）
  source: 'project' | 'user' // 来自项目级还是用户级
  path: string // .md 绝对路径（点开看正文用）
  content: string // .md 全文
}

// 文件查看器能直接显示的图片类型（扩展名 → MIME）。svg 是文本，仍走 Monaco，不在此列。
// main / daemon（读图）/ renderer（判断要不要读图）共用。
export const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif'
}
// 图片读取上限：超过不读（base64 后还要再涨 1/3，IPC 传不动）
export const MAX_IMAGE_BYTES = 20_000_000

// 历史渲染上限：只渲染最近 N 条消息。大会话（实测 73MB / ~1.6 万条）全量渲染会
// 一次性建 ~1.6 万个组件 + 跑 shiki 高亮，主线程阻塞数分钟 → 切内置模式卡死整机。
// 截断只影响渲染，不影响 resume（SDK 从 jsonl 全量恢复上下文）。main 与 renderer 共用。
export const HISTORY_RENDER_CAP = 100
// 「加载更早的消息」：每点一次多读 STEP 条；已加载条数到 MAX 为止（列表没有虚拟化，全部消息
// 都在 DOM 里，每个实时事件都要把它们过一遍——上限由实测定，见 _pw/older_perf.cjs）。
export const HISTORY_RENDER_STEP = 100
// 实测（每条助手消息都带代码块的加重会话，_pw/older_perf.cjs）：打字 / 流式输出期间 1000 条以内没有长任务，
// 2000 条偶尔一次 ~50ms，3000 条打字最大卡 ~126ms、一轮流式输出里 27 次长任务。所以停在 2000。
export const HISTORY_RENDER_MAX = 2000

export interface ChatMessage {
  id: string
  kind: MsgKind
  text?: string
  tool?: ToolInfo
  // assistant 消息的思考块（折叠渲染；redacted_thinking 渲染为占位）
  thinking?: string
  // TodoWrite 工具调用 → 任务清单快照（卡渲染用，历史/live 同构）
  todoList?: TodoItem[]
  // result 事件
  cost?: number
  usage?: Record<string, unknown>
  subtype?: string
  timestamp?: number
  // result 事件的每轮性能指标（live 由 claude.ts 算、历史由 readHistory 后处理算）
  metrics?: TurnMetrics
  // "已停止"：result = 用户点"停止"中止的那一轮（live 才标）；user = CLI 落的
  // "[Request interrupted by user]" 标记消息（历史里也有）。都不画成常规样式。
  interrupted?: boolean
  // result = 这一轮以出错收场（SDK result is_error，如后端报错 / 预算外的执行错误）：
  // 画成"✗ 出错"而不是"✓ 完成"，排队消息不自动发（同 error_* 子类型）。
  isError?: boolean
  // user = 压缩/续接后 CLI 自己写入的摘要（"This session is being continued…"）：不是用户输入，
  // 不画成"你"气泡，画成"上下文续接摘要"折叠块。
  compactSummary?: boolean
  // assistant = CLI 合成的 API 报错（模型后端 500 / 连接被拒 / 并发上限 / 未登录…）：
  // 画成红色报错卡，不画成 Claude 气泡。live 与历史回放同构（parse.ts）。
  apiError?: boolean
  // user = 后台任务完成通知（<task-notification>，CLI 写入）：同样不是用户输入，画成折叠块。
  taskNotice?: boolean
  // user = 别的 Claude 会话发来的跨会话消息（原生入站 / cc2desk 中继）：画成"来自 X"气泡，
  // text 只含内层正文。peerHost 空 = 同侧原生（host 由 hostLabel 决定）。见 shared/peers.ts。
  peerFrom?: string
  peerHost?: string
  peerRaw?: string // 发送方收件箱地址（title 里显示）
  peerRequestId?: string // 外部接口消息（历史 / 回放才有）：接口请求号，main/extapi.ts 据此配对回答
}

// 每轮性能指标（相邻两条 result 的 usage 是累计值，做差得本轮）
export interface TurnMetrics {
  inTokens: number // input_tokens 差值
  outTokens: number // output_tokens 差值
  cacheWrite: number // cache_creation 差值
  cacheRead: number // cache_read 差值
  cacheHitRate: number | null // null = 三项全 0，无意义
  durationMs: number // duration_ms（含本地等待）
  apiMs: number // duration_api_ms（纯 API 耗时）
  ttftMs: number | null // ttft_stream_ms ?? ttft_ms ?? null
  tps: number | null // 生成段吞吐；分母 ≤0 时 null
  numTurns: number
  retries: number // 期间 api_retry 次数
}

// 上下文用量（getContextUsage full detail 的渲染投影，只留 UI 要的；main 做投影）
export interface ContextUsage {
  totalTokens: number
  maxTokens: number
  percentage: number
  autoCompactThreshold: number | null
  overLimitTokens: number | null // >0 = 已超窗，橙色警示
  // 分类环（id 稳定，renderer 用 id 映射中文标签，未知 id 原样显示 name）。
  // color：CLI 发的是语义 token 名（promptBorder / inactive / purple_FOR_SUBAGENTS_ONLY…），
  // 不是 hex，浏览器画不出 → renderer 只认合法 hex，其余按 id 配自己的色板。
  categories: { id?: string; name: string; tokens: number; color?: string; kind: string }[]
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
    // 附件按类型明细：SDK 会把 CLI 内部系统附件（prompt 快照等，不占窗口）算进
    // attachmentTokens，渲染层靠这份明细把它们拆出去
    attachmentsByType?: { name: string; tokens: number }[]
  }
}

// 会话设置（状态栏数据 + settings 同步事件载荷）
export interface SessionSettings {
  model: string // 当前模型 id
  permissionMode: string // PermissionMode
  effort: string | null // 'low'…'max' | null（null = 默认）
  supportedModels?: { value: string; displayName: string; supportedEffortLevels?: string[] }[]
  // 网关模型列表：main 侧 GET {ANTHROPIC_BASE_URL}/v1/models 拉的（settings 文件 env 或
  // 进程环境变量里的网关地址）。CLI 官方阵容之外的模型也就能在下拉里选到并透传给网关。
  // 拉不到/没配网关 → undefined，下拉只显示 supportedModels。
  gatewayModels?: { value: string; displayName?: string }[]
  // P3 斜杠菜单：SDK supportedCommands() 的真实命令集（含 MCP/插件/项目命令 + 描述 + 参数提示）。
  // 网关不支持/未拉到 → undefined，UI 回退到内置硬编码列表。
  supportedCommands?: { name: string; description: string; argumentHint?: string; aliases?: string[]; builtin?: boolean }[]
  // 会话实际加载的 MCP server（MCP 面板数据源；undefined = 不是在线的内置会话，面板回落到配置文件扫描）。
  mcpServers?: McpLiveServer[]
  // 会话实际加载的技能名（init 的 skills；含插件带的）。@ 补全的技能一栏用它补齐目录扫描漏掉的。
  skills?: string[]
}

// 会话任务状态（钩子驱动，四态）：
//   idle          空闲（已看过 / 你正盯着它完成）
//   running       进行中（提交了 prompt，还没 Stop）
//   completed     已完成（后台跑完了，你还没看）
//   needs-confirm 需确认（后台卡住等你确认权限/输入）
export type TaskState = 'idle' | 'running' | 'completed' | 'needs-confirm'

// canUseTool 请求的渲染层投影（main 收到 SDK 回调后 emit 给 renderer）。
// 权限卡片 banner 的数据源；permRespond 回传用 toolUseID 定位。
export interface PermissionRequest {
  sessionId: string
  toolUseID: string // SDK 的 o.toolUseID，permRespond 回传用它定位
  toolName: string // 如 Bash / Write / WebFetch
  input: unknown // 工具入参（Bash 的 command / Write 的 file_path…）
  title?: string // SDK 给的人话标题
  description?: string // 更长的说明
  suggestions?: unknown[] // SDK 给的"总是允许"建议（回传作 updatedPermissions）
}

// renderer 对某条权限请求的答复（session:permRespond 载荷）。
export interface PermissionRespond {
  sessionId: string
  toolUseID: string
  behavior: 'allow' | 'deny'
  updatedPermissions?: unknown[] // behavior='allow' 且点了"总是允许"时带 suggestions
  // AskUserQuestion 专用：用户在问题卡里选/填的答案（question 文本 → 答案串，多选逗号分隔）。
  // 主进程把它并进工具入参（{ ...input, answers }）回给 SDK，CLI 据此执行工具、不再弹权限卡。
  updatedInput?: Record<string, unknown>
  message?: string // behavior='deny' 时给 Claude 看的拒绝理由（可选）
  cwd?: string // 会话工作目录（"记住"持久化时定位 <cwd>/.claude/settings.local.json）
  persist?: boolean // true = 把 suggestions 的允许规则写进 settings.local.json（跨重启）
}

// 实时事件（main → renderer）
export type LiveEvent =
  | { type: 'event'; sessionId: string; event: ChatMessage }
  | { type: 'status'; sessionId: string; status: SessionStatus }
  // stage: 'start' = 会话进程没建起来（点开即起 / 续接在 init 之前就退了）：文案走 start-fail 的"原因 + 办法"翻译，
  // sessionId 是真实 id（续接时已知），所以不能靠 "id 为空" 来认
  | { type: 'error'; sessionId: string; message: string; stage?: 'start' }
  | { type: 'state'; sessionId: string; state: TaskState }
  | { type: 'permission'; sessionId: string; request: PermissionRequest } // P1：权限卡片
  | { type: 'permission-resolved'; sessionId: string; toolUseID: string } // P1：卡片收起
  | { type: 'partial'; sessionId: string; text?: string; thinking?: string } // P2：主循环流式增量
  | { type: 'subagent-delta'; sessionId: string; toolUseId: string; text?: string; thinking?: string } // P2B：子代理内流增量
  | { type: 'subagent-end'; sessionId: string; toolUseId: string } // P2B：子代理 tool_result 到达
  // 模型后端报错、CLI 正在自动重试（system/api_retry）：退避重试最长约 3 分钟才放弃，期间界面只转圈
  // 像卡死 → 显示一条"后端报错 · 正在重试 n/m"提示，下一条 assistant / result / 状态变化时清掉。
  | { type: 'retry'; sessionId: string; attempt: number; maxRetries: number; delayMs: number; status?: number; message: string }
  | { type: 'settings'; sessionId: string; settings: SessionSettings } // P2：状态栏数据同步（init 回填 / 切换后 / status 变更）
  | { type: 'background-tasks'; sessionId: string; tasks: BgTask[] } // P3：后台任务面板（REPLACE 语义，空 = 无后台任务）
  // 排在回合进行中的一条消息被 CLI 当前回合吸收了（pure/stream.ts holdIfQueued 读 jsonl 得知）。
  // 只给主进程的外部接口配对用，不转发给渲染层（index.ts sendToWin）。
  | { type: 'queued-absorbed'; sessionId: string; text: string }
  // 远端（WSL/SSH）会话点开时的连接准备进度：首装远端包要几十秒，UI 显示"正在准备"。
  // 没有 sessionId（会话还没起来），只发给"正在等这条连接起来"的那次 start/startIdle 的发起方窗口。
  | { type: 'remote-progress'; progress: RemoteProgress } // 见下方 RemoteProgress
  // 远端连接状态（仅主进程发出，不来自 daemon）：意外掉线后的重连过程。见 remote.ts reconnectLoop。
  //   reconnecting：正在第 attempt/max 次重试，message 可直接显示（"连接已断开，正在重连（n/max）…"）
  //   reconnected：重连成功，会话已在远端重新拉起（idle）
  //   failed：重试耗尽，会话回落 stopped
  | { type: 'conn'; sessionId: string; state: 'reconnecting' | 'reconnected' | 'failed'; attempt: number; max: number; message: string }

// 远端连接准备阶段（remote.ts onRemoteProgress）。download 带 received/total 字节数。
export interface RemoteProgress {
  stage: 'check' | 'upload' | 'download' | 'push' | 'extract' | 'npm' | 'launch' | 'done'
  label: string
  received?: number
  total?: number
  detail?: string
}

export type SessionStatus = 'idle' | 'running' | 'waiting-permission' | 'error' | 'stopped'

export interface StartSessionOpts {
  host: HostKind
  cwd: string
  resumeId?: string
  extraArgs?: string[]
  // 用户为该会话指定的 settings 文件路径（sidecar 持久化）。
  // 有 → 检测是否含 cc2desk 钩子，无则拷贝一份加上（不动原文件）；无 → 用 cc2desk 自己的。
  settingsPath?: string
  // WSL 会话所属用户（空 = 默认用户）。resume / 起 claude 都按它，修掉"resume 用错用户"。
  wslUser?: string
  // SSH 会话对应 settings.remoteHosts 的主机名（空 = 第一台）。daemon 路由用。
  sshHost?: string
  // 完全权限：起 claude 时附加 --dangerously-skip-permissions（bypass permissions）。
  fullPermissions?: boolean
  // 预算上限（USD）：内置模式 query 累计花费超过即停（返回 error_max_budget_usd）。
  // 仅 SDK 路径生效（TUI/WSL 无对应 CLI 参数）；每次起进程（含 resume）按全额计。
  maxBudgetUsd?: number
  // Side Chat 带上下文分叉：resume = forkFrom 且 forkSession: true → 新 sessionId，原会话不动。
  forkFrom?: string
  // 分叉点（与 forkFrom 搭配的历史用法）：forkFrom + resumeSessionAt。
  forkAt?: string
  // /rewind 原地回退：与 resumeId 同用 → resume = resumeId 且 resumeSessionAt = 该条消息的 parentUuid，
  // 不 forkSession。同一个会话 id 从回退点继续（对齐 CLI 的 /rewind），jsonl 里旧尾巴成废弃分支，
  // 历史回放按主链过滤不显示（pure/jsonl-tail.ts）。回退到第一条消息之前时调用方走"新空会话"。
  resumeAt?: string
  // 协作组成员会话：追加进系统提示的"协作组"一节（主进程 collabAppendForOpts 算好，随 opts 带给远端 daemon）。非成员不设。
  collabAppend?: string
}

// ---- /rewind（内置模式，对齐终端的 /rewind）----
// 列表里的一行 = 用户亲手发的一条消息（旧 → 新）。files/insertions/deletions = 这条消息之后那一轮里
// Edit/Write 改动的统计（从会话记录里的补丁算，只是列表上的概览）。
export interface RewindRow {
  uuid: string
  // 这条消息在会话记录里的上一条：原地回退时作为 resumeAt（回退到这条消息之前）。
  // null = 它是第一条（原地回退表达不了，走"同 id 起全新空会话"）
  parentUuid: string | null
  text: string
  ts: number
  files: number
  insertions: number
  deletions: number
  // 改动的文件里第一个的完整路径（列表上只显示文件名）
  file?: string
}
// SDK rewindFiles 的结果（dryRun 试算与真恢复同一形状）
export interface RewindFilesResult {
  canRewind: boolean
  error?: string
  filesChanged?: string[]
  insertions?: number
  deletions?: number
  // 真恢复时因符号链接/硬链接等安全原因被跳过的文件数（试算不带）
  skippedLinks?: number
}

// ---- P3 定时任务（scheduler）----
// 一条定时任务：到点用 headless query（不占 LiveSession）跑一次 prompt，记运行历史。
// 安全：每次运行带 maxBudgetUsd 上限（防失控烧钱）；运行中可取消（q.close()）。
export interface ScheduledTask {
  id: string
  name: string
  prompt: string // 到点发给 headless query 的指令
  cwd: string // 运行目录（query 的 cwd）
  intervalMs: number // 间隔（毫秒）；最小 60s
  maxBudgetUsd: number // 单次运行预算上限（USD）
  enabled: boolean
  lastRunAt?: number // 上次运行开始时间（epoch ms）
  nextRunAt?: number // 下次计划运行时间（epoch ms）
  runCount: number // 累计运行次数
  lastStatus?: 'success' | 'error' | 'budget' | 'cancelled' // 上次运行结果
  lastCostUsd?: number // 上次运行花费
  lastError?: string // 上次运行错误信息
}

// 一次运行的历史快照（面板展示用，最多保留最近 N 条）
export interface ScheduledRun {
  taskId: string
  taskName: string
  startedAt: number
  finishedAt?: number
  status: 'running' | 'success' | 'error' | 'budget' | 'cancelled'
  costUsd?: number
  numTurns?: number
  durationMs?: number
  text?: string // 结果文本（截断）
  error?: string
}
