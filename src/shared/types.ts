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
  extraArgs?: string[] // 用户为该会话设置的额外参数（sidecar 持久化，下次开启带上）
  settingsPath?: string // 用户为该会话指定的 settings 文件路径（sidecar 持久化，下次开启带上）
  fullPermissions?: boolean // 完全权限（--dangerously-skip-permissions，sidecar 持久化，下次开启带上）
  mode?: 'tui' | 'visual' // 该会话的显示模式（sidecar 持久化）。未设 → 打开时回落应用默认模式。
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
}

export interface ChatMessage {
  id: string
  kind: MsgKind
  text?: string
  tool?: ToolInfo
  // result 事件
  cost?: number
  usage?: Record<string, unknown>
  subtype?: string
  timestamp?: number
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
  message?: string // behavior='deny' 时给 Claude 看的拒绝理由（可选）
}

// 实时事件（main → renderer）
export type LiveEvent =
  | { type: 'event'; sessionId: string; event: ChatMessage }
  | { type: 'status'; sessionId: string; status: SessionStatus }
  | { type: 'error'; sessionId: string; message: string }
  | { type: 'state'; sessionId: string; state: TaskState }
  | { type: 'permission'; sessionId: string; request: PermissionRequest } // P1：权限卡片
  | { type: 'permission-resolved'; sessionId: string; toolUseID: string } // P1：卡片收起
  | { type: 'partial'; sessionId: string; text?: string; thinking?: string } // P2：流式增量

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
  // 完全权限：起 claude 时附加 --dangerously-skip-permissions（bypass permissions）。
  fullPermissions?: boolean
}
