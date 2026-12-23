import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AgentInfo,
  BgTask,
  ChatMessage,
  ContextUsage,
  HostKind,
  McpServerInfo,
  McpLiveServer,
  PermissionRequest,
  RemoteProgress,
  RoundChange,
  SessionSettings,
  SessionStatus,
  SessionSummary,
  SkillInfo,
  TodoItem,
  ToolInfo,
  Trajectory,
  TurnMetrics
} from '../../shared/types'
import { peerHostDisplay, peerHostLabel, type PeerSession } from '../../shared/peers'
import { AUTO_ANSWER } from '../../shared/auto-answer'
import { collabHostDisplay, memberHostLabel, type CollabGroup, type CollabMember } from '../../shared/collab'
import { Markdown } from './Markdown'
import { ToolCard } from './ToolCard'
import { aggregateRoundChanges, aggregateSessionSummary } from './diff'
import { buildTrajectory } from './trajectory'
import { ReviewCtx, ReviewPanel, buildReviewMessage, type ReviewItem } from './review'
import { CommandMenu, type CommandItem } from './CommandMenu'
import { FileMenu, type AtItem } from './FileMenu'
import { detectTrigger } from './trigger'
import { ContextMenu } from './ContextMenu'
import { copyText, pasteText } from './clipboard'
import { Icon, toolIcon, type IconName } from './icons'

// AskUserQuestion 工具入参里的单个问题（渲染层投影，只取用到的字段）。
export interface AskQuestion {
  question: string
  header?: string
  multiSelect?: boolean
  options: { label: string; description?: string; preview?: string }[]
}

// 远端会话连接准备中（since = 开始时间戳；progress = 主进程最新上报的阶段）
export interface Preparing {
  since: number
  progress: RemoteProgress
}

// 准备横幅：阶段文字 + 已用秒数；下载阶段带进度条（received/total 字节）。
// 已用秒数自己计时（1s tick），不依赖主进程上报频率。
function PreparingBanner({ since, progress }: Preparing) {
  const [, tick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [])
  const elapsed = Math.max(0, Math.round((Date.now() - since) / 1000))
  const dl = progress.stage === 'download' && progress.total
  const pct = dl && progress.received ? Math.min(100, Math.floor((progress.received / progress.total!) * 100)) : null
  const mb = (n: number) => (n / 1048576).toFixed(1)
  // 文件名去掉 "-<sdk 版本>.tgz"（bin-linux-x64-0.3.328.tgz → bin-linux-x64），给进度数字留位置
  const fname = (progress.detail ?? '').replace(/-[\d.]+\.tgz$/, '')
  const detail = dl
    ? `${fname} ${progress.received ? mb(progress.received) : '0.0'} / ${mb(progress.total!)} MB`
    : fname // push 阶段的 detail 是完整包名，同样去掉版本后缀
  const slow = elapsed >= 30 && progress.stage === 'npm'
  return (
    <div className="preparing-banner" data-stage={progress.stage}>
      <span className="preparing-spin" />
      <span className="preparing-label">
        {progress.stage === 'npm' ? '远端安装依赖（首次需要几分钟，远端需能访问 npm）' : progress.label}
        {detail && <span className="preparing-detail"> · {detail}</span>}
        {slow && '，请耐心等待'}
      </span>
      <span className="preparing-elapsed">{elapsed}s</span>
      {dl && (
        <span className="preparing-bar">
          <span className="preparing-bar-fill" style={{ width: `${pct ?? 0}%` }} />
        </span>
      )}
    </div>
  )
}

export interface QueuedMsg {
  id: string
  text: string
}

interface Props {
  messages: ChatMessage[]
  status: SessionStatus
  busy: boolean
  errMsg: string
  preparing?: Preparing | null
  // 远端连接意外断开、正在重连的提示（主进程 conn 事件）。非空 = 横幅 + 禁发。
  connNotice?: string | null
  input: string
  setInput: (s: string) => void
  onSend: (override?: string) => void
  onStop: () => void
  // 消息排队：生成中 Enter → 文本进队列（onEnqueue），本轮结束后自动按顺序发送。
  // 列表显示在输入框上方；每条可删除，不忙时可手动发送。queueHeld = 停止/出错后不自动发。
  queue?: QueuedMsg[]
  queueHeld?: boolean
  // 返回 false = 没入队（无选中会话/空文本）→ 调用方不清输入框
  onEnqueue: (text: string) => boolean
  onQueueRemove: (id: string) => void
  onQueueSend: (id: string) => void
  onQueueClear: () => void
  onOpenFile?: (path: string, line?: number) => void
  bottomRef: React.RefObject<HTMLDivElement>
  hasSelection: boolean
  // 正在读当前会话的历史（大会话 / 远端）：消息区显示「正在加载」而不是"没有会话"的空提示。
  histLoading?: boolean
  // 「加载更早的消息」（顶部横幅下方的按钮）：点一次多读 100 条。olderMaxed = 已到上限，不再给按钮。
  onLoadOlder?: () => void
  olderBusy?: boolean
  olderFail?: boolean
  olderMaxed?: boolean
  readOnly: boolean
  // 当前是否显示（内置模式可见）。变可见时自动聚焦输入框——从终端切过来焦点还留在
  // 被隐藏的 xterm 上，不聚焦就得先点一下才能敲字（对齐 Terminal 的 term.focus()）。
  visible: boolean
  title: string
  cwd: string
  host: HostKind
  // wsl 会话所属用户（定位 projects 根用，↑ 输入历史）；sessionId 用于切会话重置滚动贴底
  wslUser?: string
  // ssh 会话主机名（↑ 输入历史 / 命令 / 图片走远端 daemon 时定位连接用）
  sshHost?: string
  sessionId: string
  // 权限卡片（内置模式）：当前会话挂起的权限请求；无 = 不显示。
  pendingPerm?: PermissionRequest
  // message：deny 时给 Claude 的拒绝理由（P2B④ 计划卡"继续讨论"用）。
  // persist：true = "记住（跨重启）"，把允许规则写进 settings.local.json。
  onPermRespond?: (toolUseID: string, behavior: 'allow' | 'deny', always: boolean, message?: string, persist?: boolean) => void
  // P2：状态栏三切换器 + 上下文用量环（settings === null → 整条隐藏，如 WSL / 历史会话）
  settings: SessionSettings | null
  ctxUsage: ContextUsage | null
  onSetModel?: (model: string) => void
  onSetPermissionMode?: (mode: string) => void
  onSetEffort?: (effort: string | null) => void
  // 自动回答（状态栏开关）：开了之后该会话的 AskUserQuestion 不弹卡，直接以固定话术回答
  autoAnswer?: boolean
  onSetAutoAnswer?: (on: boolean) => void
  // P2 Side Chat 入口：仅 Windows 内置 live 会话可用（WSL/TUI/历史 → enabled=false 不渲染按钮）
  sideChatEnabled?: boolean
  onOpenSideChat?: (mode: 'clean' | 'fork') => void
  // 协作组：打开顶栏的协作组管理面板（抽屉里的「管理」按钮）
  onOpenCollab?: () => void
  // 协作组面板每关一次 +1：让标题栏按钮 / 抽屉里的组信息重读
  collabRev?: number
  // P2B①：流式气泡（主循环流式增量累积；完整消息到达清空）。null = 无流式。
  stream?: { text: string; thinking: string } | null
  // 模型后端报错、CLI 自动重试中（见 LiveEvent 'retry'）。null = 不显示。
  retryHint?: RetryHint | null
  // P2B③：子代理运行日志（toolUseId → 累积文本 tail）。子代理卡展开时显示。
  subagentLog?: Record<string, string>
  // P3 后台任务面板：当前会话的后台任务（REPLACE 语义，空 = 无后台任务）。
  bgTasks?: BgTask[]
  // 停掉某个后台任务（进程内控制，不杀会话）。
  onStopBackgroundTask?: (taskId: string) => void
}

const STATUS_TEXT: Record<SessionStatus, string> = {
  idle: '空闲',
  running: '运行中…',
  'waiting-permission': '等待许可',
  error: '出错',
  stopped: '已停止'
}

// ---- P2：人性化数字 + 标签映射 ----
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1) + 'M'
  if (n >= 1000) return (n / 1000).toFixed(n >= 10_000 ? 0 : 1) + 'k'
  return String(n)
}

function fmtMs(ms: number): string {
  return ms >= 1000 ? (ms / 1000).toFixed(1) + 's' : Math.round(ms) + 'ms'
}

const PERM_LABELS: Record<string, string> = {
  default: '默认',
  acceptEdits: '接受编辑',
  plan: '计划',
  bypassPermissions: '完全放行',
  dontAsk: '不再询问',
  auto: '自动'
}

const PERM_ORDER = ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk', 'auto']

const EFFORT_LABELS: Record<string, string> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '特高',
  max: '最高'
}

const CTX_LABELS: Record<string, string> = {
  // 延迟加载的工具（kind === 'deferred'）：上下文里只列了名字，完整定义用到时才载入。
  // 行尾统一标「（按需加载）」，不计入上下文窗口（不画进环）。
  system_prompt: '系统提示词',
  system_tools: '系统工具',
  mcp_tools: 'MCP 工具',
  mcp_instructions: 'MCP 说明',
  mcp_tools_deferred: 'MCP 工具',
  system_tools_deferred: '系统工具',
  custom_agents: '子代理',
  memory_files: '记忆文件',
  skills: '技能',
  messages: '消息',
  autocompact_buffer: '自动压缩预留',
  compact_buffer: '压缩预留',
  free_space: '剩余空间'
}

const DEFERRED_HINT = '按需加载的工具：上下文里只列了工具名，完整定义用到时才载入。这里的 token 数不计入上下文窗口。'

// 分类环配色：CLI 的 color 是语义 token 名（promptBorder / inactive…）不是 hex，
// 浏览器画不出 → 按 id 自配色板。未知 id 用 name 哈希取稳定色。
const CTX_COLORS: Record<string, string> = {
  system_prompt: '#4a8fd4',
  system_tools: '#8ab4f8',
  mcp_tools: '#b48ead',
  mcp_instructions: '#9a7fd4',
  mcp_tools_deferred: '#6b5b8a',
  system_tools_deferred: '#5a6b8a',
  custom_agents: '#d48ab4',
  memory_files: '#c4a35a',
  skills: '#5a9e6d',
  messages: '#d4a94a',
  autocompact_buffer: '#7a8a9a',
  compact_buffer: '#6a7a8a',
  free_space: '#3d4d5d'
}
const CTX_COLOR_FALLBACK = ['#7a8a9a', '#8a7a9a', '#9a8a7a', '#7a9a8a']
function ctxColor(c: { id?: string; name: string; color?: string }): string {
  // CLI 的 color 是语义 token 名（promptBorder / inactive / purple_FOR_SUBAGENTS_ONLY…），
  // 不是 hex——浏览器不认，直接用会画不出。只认合法 hex，其余一律按 id 配我们自己的色板。
  if (c.color && /^#[0-9a-f]{3,8}$/i.test(c.color)) return c.color
  if (c.id && CTX_COLORS[c.id]) return CTX_COLORS[c.id]
  let h = 0
  for (const ch of c.id ?? c.name) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return CTX_COLOR_FALLBACK[h % CTX_COLOR_FALLBACK.length]
}

// 每轮指标角标（替换原 $cost）
function MetricsLine({ m, interrupted, isError }: { m: TurnMetrics; interrupted?: boolean; isError?: boolean }): JSX.Element {
  const parts: string[] = [fmtMs(m.durationMs), `↑${fmtTokens(m.inTokens)} ↓${fmtTokens(m.outTokens)}`]
  if (m.cacheHitRate != null) parts.push(`缓存命中 ${Math.round(m.cacheHitRate * 100)}%`)
  if (m.tps != null) parts.push(`${Math.round(m.tps)} tok/s`)
  if (m.ttftMs != null) parts.push(`TTFT ${fmtMs(m.ttftMs)}`)
  if (m.numTurns) parts.push(`${m.numTurns} 步`)
  const detail = `输入 ${m.inTokens} · 输出 ${m.outTokens} · 缓存写 ${m.cacheWrite} · 缓存读 ${m.cacheRead} · API ${fmtMs(m.apiMs)}`
  return (
    <div className={`result-line${isError ? ' error-line' : ''}`} title={detail} data-testid={isError ? 'result-error' : undefined}>
      {/* 每个指标是一个不折行的小块：窄栏下整行可以折，但 "5 步" / "缓存命中 96%" 不会从中间断开 */}
      {interrupted ? '■ 已停止' : isError ? '✗ 出错' : '✓ 完成'}
      {parts.map((p, i) => (
        <span key={i}>
          {' · '}
          <span className="rp">{p}</span>
        </span>
      ))}
      {m.retries > 0 && <span className="retry-badge"> ↻ 重试×{m.retries}</span>}
    </div>
  )
}

// P3 预算上限：result subtype=error_max_budget_usd 时，SDK 按 maxBudgetUsd 停并返回该 result。
// 不显示成普通"✓ 完成"（会误导用户以为正常完成），而是明确提示"已达预算上限"。
function BudgetLine({ cost }: { cost?: number }): JSX.Element {
  return (
    <div className="result-line budget-line" title="query 累计花费超过预算上限，本轮被 SDK 中止">
      ⚠ 已达预算上限{typeof cost === 'number' ? `（约 $${cost.toFixed(4)}）` : ''}
    </div>
  )
}

// P3 变更摘要卡：一轮内所有 Edit/Write 的聚合（+n −m 汇总 + 逐文件清单）。
// 折叠态一行；展开列出每个文件（path +n −m，点 path 在文件查看器打开）。
// 不重复渲染 hunk（逐张 diff 卡已在消息流里），这里是"本轮改了哪些文件"的导航/汇总。
function RoundChangeCard({ rc, onOpenFile }: { rc: RoundChange; onOpenFile?: (p: string, l?: number) => void }): JSX.Element {
  const [open, setOpen] = useState(false)
  const n = rc.files.length
  return (
    <div className="round-change">
      <div className="rc-head" onClick={() => setOpen((o) => !o)}>
        <span className="rc-caret">{open ? '▾' : '▸'}</span>
        <span className="rc-icon"><Icon name="file-text" /></span>
        <span className="rc-title">本轮变更</span>
        <span className="rc-count">{n} 个文件</span>
        <span className="rc-total">
          <span className="add">+{rc.totalAdd}</span>
          <span className="del">−{rc.totalDel}</span>
        </span>
      </div>
      {open && (
        <div className="rc-files">
          {rc.files.map((f) => (
            <div className="rc-file" key={f.filePath}>
              <a
                className="rc-filelink"
                title={f.filePath}
                onClick={(e) => {
                  e.stopPropagation()
                  onOpenFile?.(f.filePath)
                }}
              >
                {f.filePath}
              </a>
              <span className="rc-file-diff">
                <span className="add">+{f.additions}</span>
                <span className="del">−{f.deletions}</span>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// P3 会话摘要面板：整个会话的文件操作聚合（顶部抽屉，受控展开/收起）。
// 产出物 = Edit/Write（按文件去重，保留最后一次）；引用 = Read（按首次出现顺序去重）。
// 数据由调用方 useMemo 算好传入（aggregateSessionSummary），无 → 不渲染。
// open/onToggle 受控：chat-head 的"摘要"按钮与面板头都能切换。
export function SessionSummaryPanel({
  summary,
  open,
  onToggle,
  onOpenFile
}: {
  summary: SessionSummary
  open: boolean
  onToggle: () => void
  onOpenFile?: (p: string, l?: number) => void
}): JSX.Element {
  const nOut = summary.outputs.length
  const nIn = summary.inputs.length
  return (
    <div className="session-summary">
      <div className="ss-head" onClick={onToggle}>
        <span className="ss-caret">{open ? '▾' : '▸'}</span>
        <span className="ss-icon"><Icon name="folder" /></span>
        <span className="ss-title">会话摘要</span>
        <span className="ss-count">
          {nOut > 0 && <span className="ss-out">{nOut} 个产出</span>}
          {nOut > 0 && nIn > 0 && <span className="ss-sep">·</span>}
          {nIn > 0 && <span className="ss-in">{nIn} 个引用</span>}
        </span>
        {nOut > 0 && (
          <span className="ss-total">
            <span className="add">+{summary.totalAdd}</span>
            <span className="del">−{summary.totalDel}</span>
          </span>
        )}
      </div>
      {open && (
        <div className="ss-body">
          {nOut > 0 && (
            <div className="ss-section">
              <div className="ss-sec-title">产出（Edit / Write）</div>
              {summary.outputs.map((f) => (
                <div className="ss-file" key={f.filePath}>
                  <a
                    className="ss-filelink"
                    title={f.filePath}
                    onClick={(e) => {
                      e.stopPropagation()
                      onOpenFile?.(f.filePath)
                    }}
                  >
                    {f.filePath}
                  </a>
                  <span className="ss-file-diff">
                    <span className="add">+{f.additions}</span>
                    <span className="del">−{f.deletions}</span>
                  </span>
                </div>
              ))}
            </div>
          )}
          {nIn > 0 && (
            <div className="ss-section">
              <div className="ss-sec-title">引用（Read）</div>
              {summary.inputs.map((p) => (
                <div className="ss-file" key={p}>
                  <a
                    className="ss-filelink"
                    title={p}
                    onClick={(e) => {
                      e.stopPropagation()
                      onOpenFile?.(p)
                    }}
                  >
                    {p}
                  </a>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// P3 轨迹视图：整个会话的时间线（按轮分组）。受控展开/收起（chat-head"轨迹"按钮切换）。
// 每轮：用户 prompt + 该轮工具调用（图标 + 名 + 摘要 + 状态 + 结果首行）+ 轮末指标（耗时/token）。
// 工具行可点展开看完整结果。数据由调用方 useMemo 算好传入（buildTrajectory）。
export function TrajectoryView({
  traj,
  open,
  onToggle
}: {
  traj: Trajectory
  open: boolean
  onToggle: () => void
}): JSX.Element {
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const toggleTool = (key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  return (
    <div className="trajectory">
      <div className="traj-head" onClick={onToggle}>
        <span className="traj-caret">{open ? '▾' : '▸'}</span>
        <span className="traj-icon"><Icon name="compass" /></span>
        <span className="traj-title">轨迹</span>
        <span className="traj-count">
          {traj.rounds.length} 轮 · {traj.totalTools} 次工具
        </span>
        {traj.totalDurationMs > 0 && (
          <span className="traj-total">⏱ {fmtMs(traj.totalDurationMs)}</span>
        )}
      </div>
      {open && (
        <div className="traj-body">
          {traj.rounds.map((r) => (
            <div className="traj-round" key={r.index}>
              <div className="traj-round-head">
                <span className="traj-round-idx">第 {r.index} 轮</span>
                {r.metrics && (
                  <span className="traj-round-metrics">
                    ⏱ {fmtMs(r.metrics.durationMs)} · ↑{fmtTokens(r.metrics.inTokens)} ↓
                    {fmtTokens(r.metrics.outTokens)}
                  </span>
                )}
              </div>
              {r.userText && <div className="traj-user">{r.userText}</div>}
              {r.tools.length === 0 && <div className="traj-empty">（无工具调用）</div>}
              {r.tools.map((t, i) => {
                const key = `${r.index}-${i}`
                const isOpen = expanded.has(key)
                return (
                  <div className={`traj-tool ${t.state}`} key={key}>
                    <div className="traj-tool-head" onClick={() => toggleTool(key)}>
                      <span className="traj-tool-caret">{isOpen ? '▾' : '▸'}</span>
                      <span className="traj-tool-icon"><Icon name={toolIcon(t.name)} /></span>
                      <span className="traj-tool-name">{t.name}</span>
                      <span className="traj-tool-summary" title={t.summary}>
                        {t.summary}
                      </span>
                      <span className={`traj-tool-state ${t.state}`}>
                        {t.state === 'error' ? '✗' : t.state === 'ok' ? '✓' : t.state === 'running' ? '…' : '⏹'}
                      </span>
                    </div>
                    {isOpen && (
                      <div className="traj-tool-body">
                        {t.resultFull ? (
                          <pre className="traj-tool-result">{t.resultFull}</pre>
                        ) : (
                          <div className="traj-tool-nores">（无结果）</div>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// P3 后台任务面板：当前会话正在后台跑的任务（shell / subagent / monitor / workflow）。
// 数据源 = SDK background_tasks_changed（REPLACE 语义，只含"活着"的任务；完成即移除）。
// 受控展开/收起（chat-head"后台"按钮切换）。每任务一行：图标 + 类型 + 描述 + 停止按钮。
const BG_TASK_ICON: Record<string, IconName> = {
  shell: 'wrench',
  subagent: 'puzzle',
  monitor: 'antenna',
  workflow: 'repeat'
}

export function BackgroundTasksPanel({
  tasks,
  open,
  onToggle,
  onStop
}: {
  tasks: BgTask[]
  open: boolean
  onToggle: () => void
  onStop?: (taskId: string) => void
}): JSX.Element {
  const n = tasks.length
  return (
    <div className="bg-tasks">
      <div className="bt-head" onClick={onToggle}>
        <span className="bt-caret">{open ? '▾' : '▸'}</span>
        <span className="bt-icon">⏳</span>
        <span className="bt-title">后台任务</span>
        <span className="bt-count">{n} 个在跑</span>
      </div>
      {open && (
        <div className="bt-body">
          {tasks.map((t) => (
            <div className={`bt-task${t.ambient ? ' ambient' : ''}`} key={t.id}>
              <span className="bt-task-icon"><Icon name={BG_TASK_ICON[t.type] ?? 'clock'} /></span>
              <span className="bt-task-type" title={t.type}>
                {t.type}
                {t.subagentType ? ` · ${t.subagentType}` : ''}
              </span>
              <span className="bt-task-desc" title={t.description}>
                {t.description || '（无描述）'}
              </span>
              {onStop && (
                <button
                  className="bt-task-stop"
                  title="停止该后台任务"
                  onClick={(e) => {
                    e.stopPropagation()
                    onStop(t.id)
                  }}
                >
                  停止
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// P3 技能浏览器：当前 cwd 可用的技能（项目级 + 用户级，同名项目级优先）。
// 数据源 = main 侧扫描 <cwd>/.claude/skills + ~/.claude/skills 的 SKILL.md。
// 列表（名称 + 描述 + 来源徽标）；点某技能 → 右侧/下方展开 SKILL.md 正文（Markdown 渲染）。
export function SkillsPanel({
  skills,
  open,
  onToggle
}: {
  skills: SkillInfo[]
  open: boolean
  onToggle: () => void
}): JSX.Element {
  const [sel, setSel] = useState<string | null>(null)
  const cur = skills.find((s) => s.name === sel) ?? null
  return (
    <div className="skills">
      <div className="sk-head" onClick={onToggle}>
        <span className="sk-caret">{open ? '▾' : '▸'}</span>
        <span className="sk-icon"><Icon name="brain" /></span>
        <span className="sk-title">技能</span>
        <span className="sk-count">{skills.length} 个可用</span>
      </div>
      {open && (
        <div className="sk-body">
          {skills.length === 0 ? (
            <div className="sk-empty">（当前目录与用户目录都没有技能）</div>
          ) : (
            <div className="sk-cols">
              <div className="sk-list">
                {skills.map((s) => (
                  <div
                    key={s.name}
                    className={`sk-item${cur?.name === s.name ? ' sel' : ''}`}
                    onClick={() => setSel(s.name)}
                  >
                    <span className="sk-item-name">{s.name}</span>
                    <span className={`sk-src sk-src-${s.source}`}>{s.source === 'project' ? '项目' : '用户'}</span>
                  </div>
                ))}
              </div>
              <div className="sk-detail">
                {cur ? (
                  <>
                    <div className="sk-detail-desc">{cur.description || '（无描述）'}</div>
                    <div className="sk-detail-md">
                      <Markdown text={cur.content} />
                    </div>
                  </>
                ) : (
                  <div className="sk-detail-hint">← 点左侧技能看正文</div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// P3 MCP 面板：只读浏览当前会话能用的 MCP server（名称/类型/来源 + 详情）。
// 详情区展示 command/args/url/env；env 值可能敏感 → 打码（只显示 key + 掩码）。
export function McpServersPanel({
  servers,
  live,
  open,
  onToggle
}: {
  servers: McpServerInfo[]
  // 会话实际加载的 server（在线的内置会话才有；null/undefined = 历史会话 / 终端模式 → 回落到配置扫描）
  live?: McpLiveServer[] | null
  open: boolean
  onToggle: () => void
}): JSX.Element {
  const [sel, setSel] = useState<string | null>(null)
  const isLive = live != null
  // 统一行模型：live 行带状态/工具，配置缺的字段用同名扫描结果补；扫描行没有状态
  const rows = useMemo(() => {
    if (live) {
      return live.map((l) => {
        const sc = servers.find((s) => s.name === l.name)
        return {
          name: l.name,
          type: l.type ?? sc?.type,
          command: l.command ?? sc?.command,
          args: l.args ?? sc?.args,
          url: l.url ?? sc?.url,
          envKeys: l.envKeys && l.envKeys.length ? l.envKeys : Object.keys(sc?.env ?? {}),
          src: MCP_SOURCE_LABEL[l.source ?? ''] ?? l.source ?? '',
          status: l.status,
          error: l.error,
          tools: l.tools
        }
      })
    }
    return servers.map((s) => ({
      name: s.name,
      type: s.type,
      command: s.command,
      args: s.args,
      url: s.url,
      envKeys: Object.keys(s.env ?? {}),
      src: s.source === 'project' ? '项目' : '用户',
      status: '',
      error: undefined as string | undefined,
      tools: undefined as string[] | undefined
    }))
  }, [live, servers])
  const cur = rows.find((s) => s.name === sel) ?? null
  const nOk = rows.filter((r) => r.status === 'connected').length
  const nBad = rows.filter((r) => r.status === 'failed').length
  return (
    <div className="mcp">
      <div className="mcp-head" onClick={onToggle}>
        <span className="mcp-caret">{open ? '▾' : '▸'}</span>
        <span className="mcp-icon"><Icon name="plug" /></span>
        <span className="mcp-title">MCP</span>
        <span className="mcp-count" data-testid="mcp-count">
          {isLive ? `${rows.length} 个 · 会话实际加载` : `${servers.length} 个已配置`}
        </span>
        {isLive && (nOk > 0 || nBad > 0) && (
          <span className="mcp-summary">
            {nOk > 0 && <span className="mcp-sum-ok">{nOk} 已连接</span>}
            {nBad > 0 && <span className="mcp-sum-bad">{nBad} 失败</span>}
          </span>
        )}
      </div>
      {open && (
        <div className="mcp-body">
          {rows.length === 0 ? (
            <div className="mcp-empty" data-testid="mcp-empty">
              {isLive ? '（当前会话没有加载任何 MCP server）' : '（当前目录与用户配置里都没有 MCP server）'}
            </div>
          ) : (
            <div className="mcp-cols">
              <div className="mcp-list">
                {!isLive && <div className="mcp-note">会话未在线：以下按配置文件扫描，仅供参考</div>}
                {rows.map((s) => (
                  <div
                    key={s.name}
                    className={`mcp-item${cur?.name === s.name ? ' sel' : ''}`}
                    onClick={() => setSel(s.name)}
                    data-testid="mcp-item"
                    data-status={s.status || undefined}
                  >
                    {isLive && <span className={`mcp-dot mcp-dot-${s.status}`} />}
                    <span className="mcp-item-name">{s.name}</span>
                    {s.type && <span className="mcp-item-type">{s.type}</span>}
                    <span className="mcp-src">{s.src}</span>
                  </div>
                ))}
              </div>
              <div className="mcp-detail">
                {cur ? (
                  <div className="mcp-detail-body">
                    {isLive && (
                      <div className="mcp-detail-row">
                        <span className="mcp-detail-k">状态</span>
                        <span className={`mcp-detail-v mcp-status mcp-dot-${cur.status}`}>
                          {MCP_STATUS_LABEL[cur.status] ?? cur.status}
                          {cur.error ? ` · ${cur.error}` : ''}
                        </span>
                      </div>
                    )}
                    {cur.tools && cur.tools.length > 0 && (
                      <div className="mcp-detail-row">
                        <span className="mcp-detail-k">工具 {cur.tools.length}</span>
                        <span className="mcp-detail-v mono mcp-tools">{cur.tools.join(', ')}</span>
                      </div>
                    )}
                    <div className="mcp-detail-row">
                      <span className="mcp-detail-k">类型</span>
                      <span className="mcp-detail-v">{cur.type || '（未指定）'}</span>
                    </div>
                    {cur.command && (
                      <div className="mcp-detail-row">
                        <span className="mcp-detail-k">命令</span>
                        <span className="mcp-detail-v mono">{cur.command}</span>
                      </div>
                    )}
                    {cur.args && cur.args.length > 0 && (
                      <div className="mcp-detail-row">
                        <span className="mcp-detail-k">参数</span>
                        <span className="mcp-detail-v mono">{cur.args.join(' ')}</span>
                      </div>
                    )}
                    {cur.url && (
                      <div className="mcp-detail-row">
                        <span className="mcp-detail-k">URL</span>
                        <span className="mcp-detail-v mono">{cur.url}</span>
                      </div>
                    )}
                    {cur.envKeys.length > 0 && (
                      <div className="mcp-detail-row">
                        <span className="mcp-detail-k">环境变量</span>
                        <span className="mcp-detail-v mono">
                          {cur.envKeys.join(', ')}
                          <span className="mcp-env-mask">（值已打码）</span>
                        </span>
                      </div>
                    )}
                    {cur.envKeys.length === 0 && !cur.command && !cur.url && (!cur.args || cur.args.length === 0) && (
                      <div className="mcp-detail-hint">（无额外配置）</div>
                    )}
                  </div>
                ) : (
                  <div className="mcp-detail-hint">← 点左侧 server 看详情</div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// MCP 来源 / 状态的中文标签（未知值原样显示）
const MCP_SOURCE_LABEL: Record<string, string> = {
  sdk: '内置',
  plugin: '插件',
  project: '项目',
  user: '用户',
  local: '项目',
  dynamic: '运行时'
}
const MCP_STATUS_LABEL: Record<string, string> = {
  connected: '已连接',
  failed: '连接失败',
  'needs-auth': '需要授权',
  pending: '连接中',
  disabled: '已禁用'
}

// P3 子代理浏览器：只读浏览当前会话能用的自定义子代理（名称/描述/来源 + 点开看正文）。
// 仿技能浏览器（SkillsPanel）：左列表 + 右详情（描述 + .md 正文）。
export function AgentsPanel({
  agents,
  open,
  onToggle
}: {
  agents: AgentInfo[]
  open: boolean
  onToggle: () => void
}): JSX.Element {
  const [sel, setSel] = useState<string | null>(null)
  const cur = agents.find((a) => a.name === sel) ?? null
  return (
    <div className="agents">
      <div className="ag-head" onClick={onToggle}>
        <span className="ag-caret">{open ? '▾' : '▸'}</span>
        <span className="ag-icon"><Icon name="bot" /></span>
        <span className="ag-title">子代理</span>
        <span className="ag-count">{agents.length} 个可用</span>
      </div>
      {open && (
        <div className="ag-body">
          {agents.length === 0 ? (
            <div className="ag-empty">（当前目录与用户目录都没有自定义子代理）</div>
          ) : (
            <div className="ag-cols">
              <div className="ag-list">
                {agents.map((a) => (
                  <div
                    key={a.name}
                    className={`ag-item${cur?.name === a.name ? ' sel' : ''}`}
                    onClick={() => setSel(a.name)}
                  >
                    <span className="ag-item-name">{a.name}</span>
                    <span className={`ag-src ag-src-${a.source}`}>{a.source === 'project' ? '项目' : '用户'}</span>
                  </div>
                ))}
              </div>
              <div className="ag-detail">
                {cur ? (
                  <>
                    <div className="ag-detail-desc">{cur.description || '（无描述）'}</div>
                    {cur.tools && <div className="ag-detail-tools">工具：{cur.tools}</div>}
                    <div className="ag-detail-md">
                      <Markdown text={cur.content} />
                    </div>
                  </>
                ) : (
                  <div className="ag-detail-hint">← 点左侧子代理看正文</div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// 协作组抽屉：当前会话所在协作组的成员（组内名 / 职责 / 在线状态）。
// 点一项 → 把 "@组内名 " 插进输入框（让当前会话的模型去找它）。只读：管理在顶栏「协作组」面板里。
// 当前会话不在任何协作组 → 说明它干净（没有协作提示词，协作工具闲置）+ 管理入口。
export function CollabDrawer({
  group,
  self,
  peers,
  loading,
  onRefresh,
  onPick,
  onManage
}: {
  group: CollabGroup | null
  self: CollabMember | null
  peers: PeerSession[]
  loading: boolean
  onRefresh: () => void
  onPick: (m: CollabMember) => void
  onManage: () => void
}): JSX.Element {
  const others = (group?.members ?? []).filter((m) => m !== self)
  const liveOf = (m: CollabMember): PeerSession | undefined =>
    peers.find((p) => p.id === m.sessionId && p.hostLabel === memberHostLabel(m))
  const online = others.filter((m) => !!liveOf(m)).length
  return (
    <div className="agents peers" data-testid="peers-panel">
      <div className="ag-head" style={{ cursor: 'default' }}>
        <span className="ag-icon">↔</span>
        <span className="ag-title">{group ? `协作组「${group.name}」` : '协作组'}</span>
        <span className="ag-count">{loading ? '读取中…' : group ? `${online}/${others.length} 在线` : '未加入'}</span>
        <button className="chat-head-btn" onClick={onRefresh} title="重新读取在线状态" style={{ marginLeft: 'auto' }}>
          ↻
        </button>
        <button className="chat-head-btn" onClick={onManage} title="打开协作组管理" data-testid="collab-manage">
          管理
        </button>
      </div>
      <div className="ag-body">
        {!group || !self ? (
          <div className="ag-empty" data-testid="collab-none">
            本会话没有加入协作组：系统提示里没有协作内容，协作工具（peers_list / peer_send）闲置，看不到也联系不到别的会话。要协作就在顶栏「协作组」里把它加进一个组。
          </div>
        ) : (
          <>
            <div className="collab-self">
              你在组内的名字：<b>{self.alias}</b>
              {self.role.trim() ? <span className="collab-self-role"> · {self.role.trim().split('\n')[0]}</span> : null}
            </div>
            {group.brief.trim() && (
              <pre className="collab-brief-view" title={group.brief}>
                {group.brief.trim()}
              </pre>
            )}
            {others.length === 0 ? (
              <div className="ag-empty">协作组里暂时只有你一个成员。</div>
            ) : (
              others.map((m) => {
                const live = liveOf(m)
                const st = !live ? 'offline' : live.ours ? (live.busy ? 'busy' : 'idle') : 'non-builtin'
                return (
                  <div key={m.sessionId} className={`ag-item peer-item${st}`} onClick={() => onPick(m)} title={m.cwd} data-testid="peer-item" data-alias={m.alias} data-state={st}>
                    <span className={`peer-dot${st === 'busy' ? ' on' : ''}`} />
                    <span className="ag-item-name">{m.alias}</span>
                    <span className={`ag-src ${st === 'offline' ? '' : 'ag-src-project'}`}>
                      {st === 'offline' ? '离线' : st === 'busy' ? '忙碌' : st === 'non-builtin' ? '非内置' : '在线'}
                    </span>
                    <span className="peer-host-name">{collabHostDisplay(m)}</span>
                    <span className="peer-cwd">{m.cwd}</span>
                    {m.role.trim() && <div className="peer-role">{m.role.trim().split('\n')[0]}</div>}
                  </div>
                )
              })
            )}
            <div className="form-hint">发送由本会话的模型调 peer_send 完成（点成员把 @组内名 插进输入框）。离线的成员收不到消息。</div>
          </>
        )}
      </div>
    </div>
  )
}

// 权限卡片里"input 摘要"：把工具入参压成一行可读文本（Bash→command、Write→file_path…）。
// 取最可能有信息量的字段；都没有就 JSON 截断。
export function summarizeInput(toolName: string, input: unknown): string {
  if (input && typeof input === 'object') {
    const o = input as Record<string, unknown>
    const pick = (k: string): string | undefined => {
      const v = o[k]
      return typeof v === 'string' && v ? v : undefined
    }
    const line =
      pick('command') ??
      pick('file_path') ??
      pick('path') ??
      pick('url') ??
      pick('pattern') ??
      pick('prompt') ??
      pick('description')
    if (line) return line
  }
  try {
    const s = JSON.stringify(input)
    return s && s !== 'null' ? (s.length > 120 ? s.slice(0, 120) + '…' : s) : ''
  } catch {
    return ''
  }
}

// 内置斜杠命令（项目自定义命令走 api.listCommands 追加）
const BUILTIN_COMMANDS: CommandItem[] = [
  { name: 'help', desc: '查看帮助' },
  { name: 'clear', desc: '清空上下文' },
  { name: 'compact', desc: '压缩上下文' },
  { name: 'review', desc: '代码审查' },
  { name: 'init', desc: '初始化 CLAUDE.md' },
  { name: 'config', desc: '配置' },
  { name: 'model', desc: '切换模型' },
  { name: 'cost', desc: '查看用量' },
  { name: 'rewind', desc: '回退到某条消息之前（代码和/或对话）' },
  { name: 'doctor', desc: '诊断' },
  { name: 'memory', desc: '编辑记忆' },
  { name: 'permissions', desc: '权限' },
  { name: 'status', desc: '会话状态' }
]

// ---- P2：权限卡片（从主组件抽出，SideChat 抽屉复用）----
// P2B④：ExitPlanMode 走"计划批准"升级渲染——标题"Claude 请求批准计划"，正文渲染计划全文
// （= 紧邻的 assistant 消息，由调用方传入 planText），按钮 [批准并开始执行] / [继续讨论]。
export function PermCard({
  pendingPerm,
  onPermRespond,
  planText
}: {
  pendingPerm: PermissionRequest
  onPermRespond?: (
    toolUseID: string,
    behavior: 'allow' | 'deny',
    always: boolean,
    message?: string,
    persist?: boolean,
    updatedInput?: Record<string, unknown>
  ) => void
  planText?: string
}): JSX.Element {
  // P2C §3.3：拒绝并附言（改动前拦截评论）—— 展开一个意见输入框，deny 时把意见作为 message 回传
  const [showDenyMsg, setShowDenyMsg] = useState(false)
  const [denyMsg, setDenyMsg] = useState('')
  // AskUserQuestion 问题卡：每题选中的选项 label（多选为数组）+ "其它"自由文本。
  // 提交时拼成 answers（question 文本 → 答案串，多选逗号分隔），经 updatedInput 回给 SDK。
  const [askSel, setAskSel] = useState<Record<string, string[]>>({})
  const [askOther, setAskOther] = useState<Record<string, string>>({})
  // PermCard 在同一 React 位置复用（pendingPerm 换请求时不卸载）→ 换 toolUseID 时清掉
  // 上一张问题卡的选中/输入，避免串台。
  useEffect(() => {
    setAskSel({})
    setAskOther({})
  }, [pendingPerm.toolUseID])
  // 计划批准卡（ExitPlanMode）
  if (pendingPerm.toolName === 'ExitPlanMode') {
    return (
      <div className="perm-card plan-approve">
        <div className="perm-head">
          <span className="perm-tool"><Icon name="clipboard" />计划</span>
          <span className="perm-title">Claude 请求批准计划</span>
        </div>
        {planText ? (
          <div className="md plan-body perm-plan">
            <Markdown text={planText} />
          </div>
        ) : (
          <div className="perm-desc">批准后将按计划开始执行。</div>
        )}
        <div className="perm-actions">
          <button className="perm-btn allow" onClick={() => onPermRespond?.(pendingPerm.toolUseID, 'allow', false)}>
            批准并开始执行
          </button>
          <button
            className="perm-btn deny"
            onClick={() => onPermRespond?.(pendingPerm.toolUseID, 'deny', false, '用户想继续讨论计划')}
          >
            继续讨论
          </button>
        </div>
      </div>
    )
  }
  // AskUserQuestion 问题卡：不是"允许/拒绝"，而是让用户选选项或填"其它"。
  // 答案拼成 answers（question 文本 → 答案串，多选逗号分隔），经 updatedInput 回给 SDK，
  // 主进程并进工具入参（{ ...input, answers }）→ CLI 据此执行工具、不再弹权限卡。
  // 空串答案在 CLI 那边等于"用户没回答"→ 每题都没作答前不许提交。
  if (pendingPerm.toolName === 'AskUserQuestion') {
    const questions = (pendingPerm.input as { questions?: AskQuestion[] } | undefined)?.questions
    if (!questions || questions.length === 0) {
      // 入参异常（无 questions）→ 退回普通权限卡，别把用户卡死
      return (
        <div className="perm-card">
          <div className="perm-head">
            <span className="perm-tool">{pendingPerm.toolName}</span>
          </div>
          <div className="perm-desc">（问题数据缺失，无法展示选项）</div>
          <div className="perm-actions">
            <button className="perm-btn deny" onClick={() => onPermRespond?.(pendingPerm.toolUseID, 'deny', false)}>
              跳过
            </button>
          </div>
        </div>
      )
    }
    // 某题的答案串：选中的选项 label（按点选顺序）+ "其它"文本，逗号连接
    const answerOf = (q: AskQuestion): string => {
      const parts = [...(askSel[q.question] ?? [])]
      const other = (askOther[q.question] ?? '').trim()
      if (other) parts.push(other)
      return parts.join(', ')
    }
    // 单选题：选项和"其它"互斥（点了选项就清掉自己写的，写了字就取消选项），始终只有一个有效答案。
    const toggle = (q: string, label: string, multi: boolean) => {
      if (!multi) setAskOther((prev) => (prev[q] ? { ...prev, [q]: '' } : prev))
      setAskSel((prev) => {
        const cur = prev[q] ?? []
        if (multi) {
          return { ...prev, [q]: cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label] }
        }
        return { ...prev, [q]: [label] }
      })
    }
    const typeOther = (q: string, multi: boolean, text: string) => {
      if (!multi && text.trim()) setAskSel((prev) => (prev[q]?.length ? { ...prev, [q]: [] } : prev))
      setAskOther((prev) => ({ ...prev, [q]: text }))
    }
    const submit = () => {
      if (questions.some((q) => !answerOf(q))) return
      const answers: Record<string, string> = {}
      for (const q of questions) answers[q.question] = answerOf(q)
      // updatedInput 是"要用的完整入参"（替换语义）：原 input 全量带上 + 注入 answers。
      // 这样无论 CLI 按"整体替换"还是"补丁"理解都正确（补丁时原字段重放一遍无害）。
      onPermRespond?.(pendingPerm.toolUseID, 'allow', false, undefined, undefined, {
        ...(pendingPerm.input as Record<string, unknown>),
        answers
      })
    }
    const answered = questions.filter((q) => answerOf(q)).length
    const unanswered = questions.length - answered
    // 选项都是短标签（无说明/预览）→ 横向排成一组胶囊，省高度
    const isRow = (q: AskQuestion) =>
      q.options.length <= 4 && q.options.every((o) => !o.description && !o.preview && o.label.length <= 10)
    return (
      <div className="perm-card ask-card">
        <div className="perm-head">
          <span className="perm-tool"><Icon name="question" />需要你选择</span>
          {questions.length > 1 && <span className="perm-title">{questions.length} 个问题</span>}
          <span className={`ask-progress ${unanswered ? 'todo' : 'done'}`}>
            {unanswered ? `已作答 ${answered}/${questions.length}` : '全部已作答'}
          </span>
        </div>
        {/* 题目区独立滚动：题多 / 文本长时卡片整体限高，头（进度）和底（提交按钮）始终可见 */}
        <div className="ask-body">
        {questions.map((q, qi) => {
          const multi = !!q.multiSelect
          const sel = askSel[q.question] ?? []
          const other = askOther[q.question] ?? ''
          return (
            <div className={`ask-q ${answerOf(q) ? 'answered' : ''}`} key={q.question}>
              <div className="ask-q-head">
                <span className="ask-q-num">{qi + 1}</span>
                {q.header && <span className="ask-q-chip">{q.header}</span>}
                <span className="ask-q-text">{q.question}</span>
                {multi && <span className="ask-q-chip multi">可多选</span>}
              </div>
              <div className={`ask-opts ${isRow(q) ? 'row' : ''}`}>
                {q.options.map((opt) => {
                  const on = sel.includes(opt.label)
                  return (
                    <button
                      key={opt.label}
                      className={`ask-opt ${on ? 'on' : ''}`}
                      onClick={() => toggle(q.question, opt.label, multi)}
                      title={opt.description}
                    >
                      <span className={`ask-opt-mark ${multi ? 'multi' : ''}`} aria-hidden />
                      <span className="ask-opt-main">
                        <span className="ask-opt-label">{opt.label}</span>
                        {opt.description && <span className="ask-opt-desc">{opt.description}</span>}
                        {/* 预览（代码/示例）：选中才展开，免得卡片一上来就很高 */}
                        {on && opt.preview && <pre className="ask-opt-preview">{opt.preview}</pre>}
                      </span>
                    </button>
                  )
                })}
              </div>
              {/* "其它"和上面的选项同一个样子（带标记的可点行），点行内任意位置就能开始写 */}
              <label className={`ask-other ${other.trim() ? 'on' : ''}`}>
                <span className={`ask-opt-mark ${multi ? 'multi' : ''}`} aria-hidden />
                <span className="ask-other-tag">其它</span>
                <input
                  className="ask-other-input"
                  placeholder="自己写一个答案…"
                  value={other}
                  onChange={(e) => typeOther(q.question, multi, e.target.value)}
                  onKeyDown={(e) => {
                    // "其它"框里按 Enter = 提交（还有题没答时不提交，提示会说明）
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      submit()
                    }
                  }}
                />
              </label>
            </div>
          )
        })}
        </div>
        <div className="perm-actions ask-actions">
          <span className={`ask-hint ${unanswered ? 'warn' : ''}`}>
            {unanswered ? `还有 ${unanswered} 个问题未作答` : '按 Enter 或点右侧按钮提交'}
          </span>
          <button
            className="perm-btn deny"
            onClick={() => onPermRespond?.(pendingPerm.toolUseID, 'deny', false, '用户跳过了这个问题')}
            title="不回答，让 Claude 自行决定"
          >
            跳过
          </button>
          <button className="perm-btn allow" onClick={submit} disabled={unanswered > 0} title={unanswered ? '每题至少选一项或填写"其它"' : '提交答案'}>
            提交选择
          </button>
        </div>
      </div>
    )
  }
  return (
    <div className="perm-card">
      <div className="perm-head">
        <span className="perm-tool">{pendingPerm.toolName}</span>
        {pendingPerm.title && <span className="perm-title">{pendingPerm.title}</span>}
      </div>
      {pendingPerm.description && <div className="perm-desc">{pendingPerm.description}</div>}
      {(() => {
        const sum = summarizeInput(pendingPerm.toolName, pendingPerm.input)
        return sum ? <div className="perm-input" title={sum}>{sum}</div> : null
      })()}
      <div className="perm-actions">
        {pendingPerm.suggestions && pendingPerm.suggestions.length > 0 && (
          <>
            <button
              className="perm-btn always"
              onClick={() => onPermRespond?.(pendingPerm.toolUseID, 'allow', true)}
            >
              总是允许
            </button>
            <button
              className="perm-btn always persist"
              title="把这条允许规则写进 .claude/settings.local.json，下次起会话同类调用不再弹卡"
              onClick={() => onPermRespond?.(pendingPerm.toolUseID, 'allow', true, undefined, true)}
            >
              记住（跨重启）
            </button>
          </>
        )}
        <button className="perm-btn allow" onClick={() => onPermRespond?.(pendingPerm.toolUseID, 'allow', false)}>
          允许
        </button>
        <button className="perm-btn deny" onClick={() => onPermRespond?.(pendingPerm.toolUseID, 'deny', false)}>
          拒绝
        </button>
        <button
          className="perm-btn deny-msg"
          onClick={() => setShowDenyMsg((s) => !s)}
          title="拒绝并把你的意见作为拒绝理由回传给 Claude（改动前拦截评论）"
        >
          拒绝并附言
        </button>
      </div>
      {showDenyMsg && (
        <div className="perm-deny-msg">
          <input
            className="perm-deny-input"
            placeholder="告诉 Claude 为什么拒绝 / 希望怎么改…"
            value={denyMsg}
            onChange={(e) => setDenyMsg(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') onPermRespond?.(pendingPerm.toolUseID, 'deny', false, denyMsg.trim() || undefined)
            }}
          />
          <button
            className="perm-btn deny"
            onClick={() => onPermRespond?.(pendingPerm.toolUseID, 'deny', false, denyMsg.trim() || undefined)}
          >
            发送拒绝
          </button>
        </div>
      )}
    </div>
  )
}

// ---- P2B④：Plan 面板（plan 模式下的计划区）----
// 计划正文 = 最近一条有文本的 assistant 消息（plan 模式里 Claude 把计划写成普通 assistant
// 消息，随后调 ExitPlanMode 请求批准）。状态纯由 messages + planMode 推导，无额外 state：
//   制定中（plan 模式）→ 已批准·执行中（ExitPlanMode 成功且其后无 result）→ 已完成（其后有 result）。
type PlanPhase = 'draft' | 'executing' | 'done'
function planPhase(messages: ChatMessage[], planMode: boolean): PlanPhase | null {
  if (planMode) return 'draft'
  let exitIdx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.kind === 'tool' && m.tool?.name === 'ExitPlanMode') {
      exitIdx = i
      break
    }
  }
  if (exitIdx < 0) return null
  if (messages[exitIdx].tool?.state !== 'ok') return 'draft' // 被拒 → 仍在讨论
  for (let i = exitIdx + 1; i < messages.length; i++) {
    if (messages[i].kind === 'result') return 'done'
  }
  return 'executing'
}

const PLAN_PHASE_TEXT: Record<PlanPhase, string> = {
  draft: '制定中',
  executing: '已批准 · 执行中',
  done: '已完成'
}

export function PlanPanel({
  messages,
  planMode,
  planText
}: {
  messages: ChatMessage[]
  planMode: boolean
  planText: string
}): JSX.Element | null {
  const phase = planPhase(messages, planMode)
  if (!phase) return null
  return (
    <div className="plan-panel">
      <div className="plan-head">
        <span className="plan-title"><Icon name="clipboard" />计划</span>
        <span className={`plan-status ${phase}`}>{PLAN_PHASE_TEXT[phase]}</span>
      </div>
      {planText ? (
        <div className="md plan-body">
          <Markdown text={planText} />
        </div>
      ) : (
        <div className="plan-hint">Claude 正在制定计划，完成后会请求批准。</div>
      )}
    </div>
  )
}

// ---- P2：上下文用量环 ----

// 环是否该变橙（超自动压缩阈值 / 超窗）
function ctxWarn(u: ContextUsage): boolean {
  if (u.overLimitTokens && u.overLimitTokens > 0) return true
  if (u.autoCompactThreshold != null && u.percentage >= u.autoCompactThreshold) return true
  return false
}

// 迷你环（28px，百分比居中；点击展开明细）
function ContextRingMini({ usage, onClick }: { usage: ContextUsage | null; onClick: () => void }): JSX.Element {
  if (!usage || usage.maxTokens <= 0) {
    // 还没有用量数据（刚打开的历史会话，要等一轮回复）：画空环。此前用 "◔ —" 字符，
    // 这个字形在界面上渲染得像个 "0"，容易被读成 0%。
    return (
      <button className="ctx-mini ctx-none" onClick={onClick} title="上下文用量：下一轮回复后显示">
        <svg width="28" height="28" viewBox="0 0 28 28">
          <circle cx={14} cy={14} r={11} fill="none" stroke="var(--c2d-border)" strokeWidth={3} />
          <circle
            cx={14}
            cy={14}
            r={11}
            fill="none"
            stroke="var(--c2d-border-strong)"
            strokeWidth={3}
            strokeDasharray="7 62.2"
            strokeLinecap="round"
            transform="rotate(-90 14 14)"
          />
        </svg>
      </button>
    )
  }
  const warn = ctxWarn(usage)
  const r = 11
  const C = 2 * Math.PI * r
  const p = Math.min(1, usage.percentage / 100)
  return (
    <button
      className={`ctx-mini${warn ? ' warn' : ''}`}
      onClick={onClick}
      title={`上下文 ${fmtTokens(usage.totalTokens)} / ${fmtTokens(usage.maxTokens)}`}
    >
      <svg width="28" height="28" viewBox="0 0 28 28">
        <circle cx="14" cy="14" r={r} fill="none" stroke="var(--c2d-border)" strokeWidth="3" />
        <circle
          cx="14"
          cy="14"
          r={r}
          fill="none"
          stroke={warn ? '#e8833a' : '#5a9e6d'}
          strokeWidth="3"
          strokeDasharray={`${p * C} ${C - p * C}`}
          strokeLinecap="round"
          transform="rotate(-90 14 14)"
        />
      </svg>
      <span className="ctx-mini-num">{Math.round(usage.percentage)}%</span>
    </button>
  )
}

// 图例行下钻明细（分类 id → 明细数组）。行数多时只列 Top 8 + "共 N 项"。
function DrillRows({ rows }: { rows: { label: string; sub?: string; tokens: number }[] }): JSX.Element | null {
  if (!rows.length) return null
  const sorted = [...rows].sort((a, b) => b.tokens - a.tokens)
  const top = sorted.slice(0, 8)
  return (
    <div className="ctx-drill">
      {top.map((r, i) => (
        <div key={i} className="ctx-drill-row">
          <span className="ctx-drill-name" title={r.sub ? `${r.sub} · ${r.label}` : r.label}>
            {r.sub ? `${r.sub}/` : ''}
            {r.label}
          </span>
          <span className="ctx-drill-tokens">{fmtTokens(r.tokens)}</span>
        </div>
      ))}
      {sorted.length > top.length && <div className="ctx-drill-more">共 {sorted.length} 项</div>}
    </div>
  )
}

// 图例 id → 下钻数据（缺省节隐藏）
function drillRowsFor(u: ContextUsage, id?: string): { label: string; sub?: string; tokens: number }[] {
  switch (id) {
    case 'system_prompt':
      return (u.systemPromptSections ?? []).map((x) => ({ label: x.name, tokens: x.tokens }))
    case 'system_tools':
      return (u.systemTools ?? []).map((x) => ({ label: x.name, tokens: x.tokens }))
    case 'mcp_tools':
      return (u.mcpTools ?? []).map((x) => ({ label: x.name, sub: x.serverName, tokens: x.tokens }))
    case 'mcp_instructions':
      return (u.mcpInstructions ?? []).map((x) => ({ label: x.serverName, tokens: x.tokens }))
    case 'memory_files':
      return (u.memoryFiles ?? []).map((x) => ({ label: x.path, sub: x.type, tokens: x.tokens }))
    case 'skills':
      return (u.skills ?? []).map((x) => ({ label: x.name, tokens: x.tokens }))
    case 'custom_agents':
      return (u.agents ?? []).map((x) => ({ label: x.agentType, tokens: x.tokens }))
    default:
      return []
  }
}

// 明细浮层：分段大环 + 可展开图例 + 消息构成（含按工具名聚合）
function ContextUsagePopup({ usage, onClose }: { usage: ContextUsage | null; onClose: () => void }): JSX.Element {
  const [openRows, setOpenRows] = useState<Set<string>>(new Set())
  const toggle = (key: string) => {
    setOpenRows((s) => {
      const n = new Set(s)
      if (n.has(key)) n.delete(key)
      else n.add(key)
      return n
    })
  }
  const [detail, setDetail] = useState(false)
  if (!usage || usage.maxTokens <= 0) {
    return (
      <div className="ctx-popup">
        <div className="ctx-popup-head">
          <span>上下文用量不可用</span>
          <button className="ctx-close" onClick={onClose}>✕</button>
        </div>
        <div className="ctx-popup-body">当前网关不支持 count_tokens，或会话运行中暂不可查。</div>
      </div>
    )
  }
  const ringCats = usage.categories.filter((c) => c.kind !== 'deferred')
  const r = 44
  const C = 2 * Math.PI * r
  let acc = 0
  const segs = ringCats.map((c) => {
    const frac = Math.min(1, c.tokens / Math.max(1, usage.maxTokens))
    const seg = { c, color: ctxColor(c), dash: `${frac * C} ${C - frac * C}`, offset: -acc * C }
    acc += frac
    return seg
  })
  // full 明细降级 summary 时 categories 为空（网关不支持逐分类 count_tokens）：
  // 环退化为"总量单弧"（配色同迷你球），图例给一行说明，别让大环白板。
  const hasCats = segs.length > 0
  const summaryWarn = ctxWarn(usage)
  const summaryP = Math.min(1, usage.percentage / 100)
  const mb = usage.messageBreakdown
  // SDK 的 attachmentTokens 混入了 CLI 内部系统附件（prompt 快照 / 技能列表等，不占
  // 上下文窗口，动辄几十万 tok）—— 按 attachmentsByType 把它们拆出去，只留真附件
  const SYS_ATTACH = new Set([
    'prompt_snapshot',
    'skill_listing',
    'agent_listing_delta',
    'total_tokens_reminder',
    'environment',
    'remote_session_change',
    'model',
    'hook_cancelled',
    'date',
    'auto_mode',
    'session_context'
  ])
  const sysAttachTokens = (mb?.attachmentsByType ?? [])
    .filter((a) => SYS_ATTACH.has(a.name))
    .reduce((s, a) => s + a.tokens, 0)
  const realAttachTokens = Math.max(0, (mb?.attachmentTokens ?? 0) - sysAttachTokens)
  const mbTotal = mb
    ? mb.toolCallTokens + mb.toolResultTokens + realAttachTokens + mb.assistantMessageTokens + mb.userMessageTokens
    : 0
  const mbSegs = mb
    ? [
        { label: '工具调用', tokens: mb.toolCallTokens, color: '#4a8fd4' },
        { label: '工具结果', tokens: mb.toolResultTokens, color: '#8ab4f8' },
        { label: '附件', tokens: realAttachTokens, color: '#b48ead' },
        { label: '助手消息', tokens: mb.assistantMessageTokens, color: '#5a9e6d' },
        { label: '用户消息', tokens: mb.userMessageTokens, color: '#d4a94a' }
      ].filter((s) => s.tokens > 0)
    : []
  const toolRows = mb?.toolCallsByType ?? []
  return (
    <div className="ctx-popup">
      <div className="ctx-popup-head">
        <span>
          上下文 {fmtTokens(usage.totalTokens)} / {fmtTokens(usage.maxTokens)}（{Math.round(usage.percentage)}%）
          {usage.autoCompactThreshold != null && ` · 自动压缩 ${fmtTokens(usage.autoCompactThreshold)}`}
          {usage.overLimitTokens && usage.overLimitTokens > 0 && (
            <span className="retry-badge"> 超窗 {fmtTokens(usage.overLimitTokens)}</span>
          )}
        </span>
        <button className="ctx-close" onClick={onClose}>✕</button>
      </div>
      <div className="ctx-popup-body">
        <div className="ctx-ring-row">
          <svg width="110" height="110" viewBox="0 0 110 110">
            <circle cx="55" cy="55" r={r} fill="none" stroke="var(--c2d-border)" strokeWidth="12" />
            {hasCats ? (
              segs.map((s, i) => (
                <circle
                  key={i}
                  cx="55"
                  cy="55"
                  r={r}
                  fill="none"
                  stroke={s.color}
                  strokeWidth="12"
                  strokeDasharray={s.dash}
                  strokeDashoffset={s.offset}
                  transform="rotate(-90 55 55)"
                />
              ))
            ) : (
              <circle
                cx="55"
                cy="55"
                r={r}
                fill="none"
                stroke={summaryWarn ? '#e8833a' : '#5a9e6d'}
                strokeWidth="12"
                strokeDasharray={`${summaryP * C} ${C - summaryP * C}`}
                strokeLinecap="round"
                transform="rotate(-90 55 55)"
              />
            )}
            <text x="55" y="52" textAnchor="middle" className="ctx-ring-pct">
              {Math.round(usage.percentage)}%
            </text>
            <text x="55" y="68" textAnchor="middle" className="ctx-ring-sub">
              {fmtTokens(usage.totalTokens)}
            </text>
          </svg>
        </div>
        <div className="ctx-legend">
          {!hasCats && (
            <div className="ctx-row">
              <div className="ctx-row-main">
                <span className="ctx-dot" style={{ background: summaryWarn ? '#e8833a' : '#5a9e6d' }} />
                <span className="ctx-name">已用上下文</span>
                <span className="ctx-tokens">{fmtTokens(usage.totalTokens)}</span>
                <span className="ctx-pct">{Math.round(usage.percentage)}%</span>
              </div>
            </div>
          )}
          {usage.categories.map((c, i) => {
            const label = (c.id && CTX_LABELS[c.id]) || c.name || c.id || '其它'
            const key = `${c.id ?? c.name}-${i}`
            const drill = c.id ? drillRowsFor(usage, c.id) : []
            const deferred = c.kind === 'deferred'
            return (
              <div key={key} className={`ctx-row${deferred ? ' deferred' : ''}`} title={deferred ? DEFERRED_HINT : undefined}>
                <div
                  className={`ctx-row-main${drill.length ? ' clickable' : ''}`}
                  onClick={() => drill.length && toggle(key)}
                >
                  <span className="ctx-dot" style={{ background: ctxColor(c) }} />
                  <span className="ctx-name">
                    {label}
                    {deferred && '（按需加载）'}
                  </span>
                  <span className="ctx-tokens">{fmtTokens(c.tokens)}</span>
                  <span className="ctx-pct">
                    {usage.maxTokens > 0 ? Math.round((c.tokens / usage.maxTokens) * 100) : 0}%
                  </span>
                  {drill.length > 0 && <span className="ctx-caret">{openRows.has(key) ? '▾' : '▸'}</span>}
                </div>
                {openRows.has(key) && <DrillRows rows={drill} />}
              </div>
            )
          })}
        </div>
        {mb && mbTotal > 0 && (
          <div className="ctx-msg-breakdown">
            <div className="ctx-section-title">消息构成</div>
            <div className="ctx-mb-bar">
              {mbSegs.map((s, i) => (
                <div
                  key={i}
                  className="ctx-mb-seg"
                  style={{ width: `${(s.tokens / mbTotal) * 100}%`, background: s.color }}
                  title={`${s.label} ${fmtTokens(s.tokens)}`}
                />
              ))}
            </div>
            <div className="ctx-mb-legend">
              {mbSegs.map((s, i) => (
                <span key={i}>
                  <span className="ctx-dot" style={{ background: s.color }} /> {s.label} {fmtTokens(s.tokens)}
                </span>
              ))}
            </div>
            {sysAttachTokens > 0 && (
              <div className="ctx-mb-note">
                另有系统附件 {fmtTokens(sysAttachTokens)}（提示词快照等，不占上下文窗口，未计入上方占比）
              </div>
            )}
            {toolRows.length > 0 && (
              <>
                <div
                  className="ctx-section-title clickable"
                  onClick={() => setDetail((v) => !v)}
                >
                  按工具名聚合 {detail ? '▾' : '▸'}
                </div>
                {detail && (
                  <div className="ctx-drill">
                    {[...toolRows]
                      .sort((a, b) => b.callTokens + b.resultTokens - (a.callTokens + a.resultTokens))
                      .slice(0, 8)
                      .map((t, i) => (
                        <div key={i} className="ctx-drill-row">
                          <span className="ctx-drill-name">{t.name}</span>
                          <span className="ctx-drill-tokens">
                            调用 {fmtTokens(t.callTokens)} · 结果 {fmtTokens(t.resultTokens)}
                          </span>
                        </div>
                      ))}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

// ---- P2：会话状态栏（模型 / 权限模式 / 思考强度 + 用量环迷你版）----
// settings === null（WSL / 历史会话）→ 整条隐藏（App 不渲染）。
function StatusBar({
  settings,
  ctxUsage,
  onSetModel,
  onSetPermissionMode,
  onSetEffort,
  autoAnswer = false,
  onSetAutoAnswer
}: {
  settings: SessionSettings
  ctxUsage: ContextUsage | null
  onSetModel?: (model: string) => void
  onSetPermissionMode?: (mode: string) => void
  onSetEffort?: (effort: string | null) => void
  autoAnswer?: boolean
  onSetAutoAnswer?: (on: boolean) => void
}): JSX.Element {
  const [popup, setPopup] = useState(false)
  // 模型列表没拉到 / 当前模型不在列表 → 用 init 的 model 字符串兜底显示
  const models = settings.supportedModels ?? []
  const inList = models.some((m) => m.value === settings.model)
  const modelOptions = inList ? models : [{ value: settings.model, displayName: settings.model }, ...models]
  // 网关模型（main 拉 /v1/models）：CLI 阵容里没有的才追加，当前模型已兜底显示过则去重
  const gwModels = (settings.gatewayModels ?? []).filter(
    (g) => g.value !== settings.model && !models.some((m) => m.value === g.value)
  )
  // effort 选项随模型：supportedEffortLevels 缺省 → 全档；空数组 → 模型不支持，下拉禁用
  const cur = models.find((m) => m.value === settings.model)
  // supportedEffortLevels 缺省（模型未声明）→ 全档可选；空数组 → 模型不支持，禁用
  const effortLevels = cur?.supportedEffortLevels
  const effortOpts = effortLevels && effortLevels.length > 0 ? effortLevels : ['low', 'medium', 'high', 'xhigh', 'max']
  const effortDisabled = cur != null && effortLevels != null && effortLevels.length === 0
  return (
    <div className="session-statusbar">
      <select
        className="sb-select"
        value={settings.model}
        onChange={(e) => onSetModel?.(e.target.value)}
        title={`模型：${settings.model}`}
      >
        {modelOptions.map((m) => (
          <option key={m.value} value={m.value}>
            {m.displayName || m.value}
          </option>
        ))}
        {gwModels.length > 0 && (
          <optgroup label="网关模型">
            {gwModels.map((g) => (
              <option key={g.value} value={g.value}>
                {g.displayName || g.value}
              </option>
            ))}
          </optgroup>
        )}
      </select>
      <select
        className="sb-select"
        value={settings.permissionMode}
        onChange={(e) => onSetPermissionMode?.(e.target.value)}
        title={`权限模式：${PERM_LABELS[settings.permissionMode] ?? settings.permissionMode}`}
      >
        {PERM_ORDER.map((p) => (
          <option key={p} value={p}>
            权限：{PERM_LABELS[p] ?? p}
          </option>
        ))}
      </select>
      <select
        className="sb-select"
        value={settings.effort ?? ''}
        disabled={effortDisabled}
        onChange={(e) => onSetEffort?.(e.target.value || null)}
        title={
          effortDisabled
            ? '当前模型不支持思考强度'
            : `思考强度：${settings.effort ? EFFORT_LABELS[settings.effort] ?? settings.effort : '默认'}`
        }
      >
        <option value="">思考：默认</option>
        {effortOpts.map((e) => (
          <option key={e} value={e}>
            思考：{EFFORT_LABELS[e] ?? e}
          </option>
        ))}
      </select>
      <label
        className={`sb-check ${autoAnswer ? 'on' : ''}`}
        title={
          autoAnswer
            ? `自动回答：开。Claude 提问时不弹问题卡，一律回答“${AUTO_ANSWER}”；权限确认（含完全放行模式下仍会拦的安全确认）也自动放行（只对本会话有效，重启后恢复为关）`
            : `自动回答：关。打开后 Claude 提问不再弹问题卡等人，一律回答“${AUTO_ANSWER}”，权限确认（Bash / 写文件等，含完全放行模式下仍会拦的安全确认）也自动放行`
        }
      >
        <input type="checkbox" checked={autoAnswer} onChange={(e) => onSetAutoAnswer?.(e.target.checked)} />
        <span>自动回答</span>
      </label>
      <div className="sb-right">
        <ContextRingMini usage={ctxUsage} onClick={() => setPopup((v) => !v)} />
        {popup && <ContextUsagePopup usage={ctxUsage} onClose={() => setPopup(false)} />}
      </div>
    </div>
  )
}


// 消息时间：今天只显示时分，跨天带"月/日"。气泡悬停 title 里仍有完整时间（toLocaleString）。
// 老消息 / 个别没有 timestamp 的路径返回空串 → 不画。
function fmtMsgTime(ts?: number): string {
  if (!ts) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  const now = new Date()
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`
}

// memo：打字时 input 变 → App 重渲染 → 这里所有历史消息的 m 引用不变（merge 对非工具消息
// 保持原引用，merged 是 useMemo([messages])）→ 跳过重渲染，不再每次按键把全部消息的
// markdown 重新解析一遍（那是可视化输入卡顿的根因）。
export const Message = memo(function Message({
  m,
  onOpenFile,
  subagentLog,
  latestTodoId,
  roundChange,
  stopDup,
  defaultThinkOpen,
  onLoadOlder,
  olderBusy,
  olderFail,
  olderMaxed
}: {
  m: ChatMessage
  // 流式气泡被本条接替时，用户已点开了思考块 → 本条挂载时保持展开（之后仍由用户点击决定）
  defaultThinkOpen?: boolean
  // 本条是"已停止"标记且紧跟一条 interrupted 的 result → 本条不画（避免两个"已停止"）
  stopDup?: boolean
  onOpenFile?: (p: string, l?: number) => void
  // 该消息自己 toolUseId 对应的子代理日志（原始字符串，memo 友好）
  subagentLog?: string
  latestTodoId?: string | null
  roundChange?: RoundChange
  // 只传给顶部横幅那一条（其余是 undefined，引用稳定 → 不影响 memo）
  onLoadOlder?: () => void
  olderBusy?: boolean
  olderFail?: boolean
  olderMaxed?: boolean
}): JSX.Element | null {
  const thinkRef = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    if (defaultThinkOpen && thinkRef.current) thinkRef.current.open = true
  }, [])
  // 历史截断横幅：readHistory 只渲染最近 N 条时，在顶部插一条 system 消息
  // （parseEvent 从不产出 system kind，故此处必为截断提示）。text = 被省略的条数。
  if (m.kind === 'system') {
    // 按钮画在横幅外面（兄弟节点）：横幅自己的文字不变，脚本和用户看到的说法都跟以前一样
    return (
      <>
        <div className="history-omitted">
          {m.text
            ? `更早的 ${m.text} 条消息未显示（仅渲染最近上下文，完整历史仍在会话文件中）`
            : // 大会话的总数在后台数、数完 App 再补上；没数出来之前不带数字
              '更早的消息未显示（仅渲染最近上下文，完整历史仍在会话文件中）'}
        </div>
        {!olderMaxed && onLoadOlder && (
          <button
            type="button"
            className="history-more"
            data-testid="history-more"
            disabled={olderBusy}
            aria-busy={olderBusy}
            onClick={onLoadOlder}
          >
            {olderBusy ? '正在加载更早的消息…' : olderFail ? '加载失败，点击重试' : '加载更早的消息'}
          </button>
        )}
      </>
    )
  }
  if (m.kind === 'result') {
    // P3 预算上限：SDK 按 maxBudgetUsd 停时返回 subtype=error_max_budget_usd 的 result。
    // 不能显示成普通"✓ 完成"（会误导用户以为正常完成），明确提示"已达预算上限"。
    if (m.subtype === 'error_max_budget_usd') {
      return <BudgetLine cost={m.cost} />
    }
    // P2：每轮指标角标（无 metrics 的旧消息回落纯"✓ 完成"；$cost 永久丢弃）
    const metrics = m.metrics ? (
      <MetricsLine m={m.metrics} interrupted={m.interrupted} isError={m.isError} />
    ) : (
      <div className={`result-line${m.isError ? ' error-line' : ''}`}>{m.interrupted ? '■ 已停止' : m.isError ? '✗ 出错' : '✓ 完成'}</div>
    )
    // P3：本轮有 Edit/Write → 变更摘要卡（在指标行上方）
    if (roundChange) return (
      <>
        <RoundChangeCard rc={roundChange} onOpenFile={onOpenFile} />
        {metrics}
      </>
    )
    return metrics
  }
  if (m.kind === 'tool') {
    return (
      <ToolCard
        m={m}
        onOpenFile={onOpenFile}
        subagentLog={subagentLog}
        latestTodo={m.id === latestTodoId}
      />
    )
  }
  // 用户点"停止"后 CLI 落的标记（"[Request interrupted by user]"）：不是用户打的话，不画成"你"气泡，
  // 而是和结果行同款的细线"已停止"。live 路径紧跟其后还有一条带 interrupted 的 result（"已停止 · 指标"），
  // 那就只留结果行，不重复。
  if (m.kind === 'user' && m.interrupted) {
    if (stopDup) return null
    return <div className="result-line">■ 已停止</div>
  }
  // 压缩/续接后 CLI 写入的摘要（role 是 user 但不是用户打的）：不画成"你"气泡，
  // 画成默认收起的"上下文续接摘要"块。
  if (m.kind === 'user' && m.compactSummary) {
    return (
      <details className="think-block compact-summary">
        <summary><Icon name="paperclip" />上下文续接摘要（压缩后由程序写入，非用户输入）</summary>
        <div className="think-text">{m.text ?? ''}</div>
      </details>
    )
  }
  if (m.kind === 'user' && m.taskNotice) {
    return (
      <details className="think-block compact-summary">
        <summary><Icon name="bell" />后台任务通知（程序写入，非用户输入）</summary>
        <div className="think-text">{m.text ?? ''}</div>
      </details>
    )
  }
  // 别的 Claude 会话发来的消息（原生 SendMessage 入站 / cc2desk 跨侧中继）：不是"你"打的，
  // 画成"来自 X"气泡，正文 markdown。peerHost 空 = 同侧原生（历史里不可知是哪侧）。
  if (m.kind === 'user' && m.peerFrom) {
    // cc2desk 自己发的协作组配置通知：气泡标成"协作组配置通知"，不带侧名
    const isNotice = m.peerFrom === 'cc2desk'
    const host = isNotice ? 'cc2desk' : peerHostDisplay(m.peerHost || '')
    return (
      <div
        className="msg peer-inbound"
        title={`${m.peerRaw ? `${m.peerRaw} · ` : ''}${m.timestamp ? new Date(m.timestamp).toLocaleString() : ''}`}
        data-testid="peer-inbound"
        data-peer-host={host}
        data-notice={isNotice ? '1' : undefined}
      >
        <div className="avatar">↔</div>
        <div className="content">
          <div className="who peer-who" data-time={fmtMsgTime(m.timestamp) || undefined}>
            {isNotice ? 'cc2desk · 协作组配置通知' : `来自 ${m.peerFrom} · ${host}`}
          </div>
          <div className="md">
            <Markdown text={m.text ?? ''} onOpenFile={onOpenFile} />
          </div>
        </div>
      </div>
    )
  }
  // 模型后端报错（CLI 合成的 assistant 消息）：红色报错卡，不画成 Claude 气泡。
  // 以前这类消息被整体丢弃 → 后端 500 / 连不上 / 并发上限时界面毫无反应。
  if (m.apiError) {
    return (
      <div className="msg api-error" data-testid="api-error">
        <div className="api-error-head"><Icon name="alert" />模型后端报错</div>
        <div className="api-error-text">{m.text ?? ''}</div>
      </div>
    )
  }
  const isUser = m.kind === 'user'
  const msgTime = fmtMsgTime(m.timestamp)
  return (
    <div
      className={`msg ${isUser ? 'user' : 'assistant'}`}
      title={m.timestamp ? new Date(m.timestamp).toLocaleString() : undefined}
    >
      <div className="avatar">{isUser ? '你' : '◆'}</div>
      <div className="content">
        {/* 时间走 data-time + CSS ::after（不进 textContent，E2E 对"你"/"Claude"的断言不受影响） */}
        <div className="who" data-time={msgTime || undefined}>{isUser ? '你' : 'Claude'}</div>
        {isUser ? (
          // 用户消息原样显示（pre-wrap 保留换行）：不走 markdown，否则单个 \n 被当普通
          // 空白渲染成空格（"你好\n测试" 显示成 "你好 测试"）。用户输入本就不是 markdown。
          <div className="md user-text">{m.text ?? ''}</div>
        ) : (
          <>
            {/* P2B①：思考块（折叠，默认收起；redacted 显示占位） */}
            {m.thinking && (
              <details className="think-block" ref={thinkRef}>
                <summary><Icon name="brain" />思考</summary>
                <div className="think-text">{m.thinking}</div>
              </details>
            )}
            <div className="md">
              <Markdown text={m.text ?? ''} onOpenFile={onOpenFile} />
            </div>
          </>
        )}
      </div>
    </div>
  )
})

// P2B① 流式气泡：memo 隔离 + useDeferredValue。
// 流式时 main 每 ~60ms 发一次 partial → App setStream → 若直接内联渲染，每次 partial 都让
// 整个 App 重渲染、且流式气泡整段重跑 ReactMarkdown+shiki（长回复 O(n²)，是内置模式流式
// 吃 CPU 的根因）。抽成 memo 组件后：partial 只重渲这个气泡（App 其余不动）；useDeferredValue
// 让 markdown 重解析走低优先级（React 可丢帧/合并），主线程不被长文本的高亮阻塞。
const StreamBubble = memo(function StreamBubble({
  stream,
  onOpenFile,
  onThinkToggle
}: {
  stream: { text: string; thinking: string }
  onOpenFile?: (p: string, l?: number) => void
  // 用户点开/收起流式思考块（展开状态由父级记着，气泡被完整消息接替时沿用）
  onThinkToggle?: (open: boolean) => void
}): JSX.Element {
  // 延迟值：partial 高频更新时，markdown 用"稍旧"的文本渲染，主线程优先保交互/输入。
  const dText = useDeferredValue(stream.text)
  const dThinking = useDeferredValue(stream.thinking)
  // 思考块默认收起（收起时气泡高度不随思考文字增长，往上翻历史也不受影响）；
  // 标题带 shimmer 表示还在输出。展开状态是非受控的：用户点开后后续 partial 不会把它合上。
  const [thinkOpen, setThinkOpen] = useState(false)
  return (
    <div className="msg assistant stream-bubble">
      <div className="avatar">◆</div>
      <div className="content">
        <div className="who">Claude</div>
        {dThinking && (
          <details
            className="think-block think-live"
            open={thinkOpen}
            onToggle={(e) => {
              setThinkOpen(e.currentTarget.open)
              onThinkToggle?.(e.currentTarget.open)
            }}
          >
            <summary><Icon name="brain" /><span className="shimmer">思考中…</span></summary>
            <div className="think-text">{dThinking}</div>
          </details>
        )}
        {dText && (
          <div className="md">
            {/* streaming：流式期间代码块跳过 shiki 高亮（O(n²) 大头），完成后 Message 富渲染补上 */}
            <Markdown text={dText} onOpenFile={onOpenFile} streaming />
            <span className="stream-caret" />
          </div>
        )}
      </div>
    </div>
  )
})

// 回合开始 → 首个 token 之间的"正在思考"指示。发问后消息区一片空白会让人焦虑
// （"到底在不在干活？"），这里给一个脉动点提示。显示条件 = StreamBubble 的补集：
// busy 且还没有任何流式内容（stream 为空或 text/thinking 都空）。首个 partial 到达
// stream 非空 → 本气泡消失、StreamBubble 接管；turn 结束 busy=false → 也消失。
// 纯静态（无 props 变化），memo 恒 bail out，不随 partial 高频重渲。
const ThinkingBubble = memo(function ThinkingBubble(): JSX.Element {
  return (
    <div className="msg assistant thinking-bubble">
      <div className="avatar">◆</div>
      <div className="content">
        <div className="who">Claude</div>
        <div className="thinking-dots" aria-label="正在思考">
          <span />
          <span />
          <span />
        </div>
      </div>
    </div>
  )
})


// 模型后端报错、CLI 正在自动重试（LiveEvent 'retry'）：黄色提示条，不是消息、不进历史。
type RetryHint = { attempt: number; maxRetries: number; delayMs: number; status?: number; message: string }
const fmtWait = (ms: number) => (ms >= 1000 ? `${Math.round(ms / 1000)} 秒` : `${Math.max(1, Math.round(ms / 100)) / 10} 秒`)
const RetryBubble = memo(function RetryBubble({ hint }: { hint: RetryHint }): JSX.Element {
  return (
    <div className="msg retry-hint" data-testid="retry-hint" data-attempt={hint.attempt}>
      <div className="retry-head">
        <Icon name="alert" />模型后端报错，正在自动重试 {hint.attempt}/{hint.maxRetries}
        {hint.delayMs > 0 && ` · 约 ${fmtWait(hint.delayMs)}后`}
      </div>
      {hint.message && (
        <div className="retry-text">
          {hint.status ? `${hint.status} · ` : ''}
          {hint.message}
        </div>
      )}
      {hint.attempt >= hint.maxRetries && <div className="retry-text">这是最后一次重试，仍失败会以报错卡结束本轮。</div>}
    </div>
  )
})

export function ChatView({
  messages,
  status,
  busy,
  errMsg,
  input,
  setInput,
  onSend,
  onStop,
  queue = [],
  queueHeld = false,
  onEnqueue,
  onQueueRemove,
  onQueueSend,
  onQueueClear,
  onOpenFile,
  bottomRef,
  hasSelection,
  histLoading,
  onLoadOlder,
  olderBusy,
  olderFail,
  olderMaxed,
  readOnly,
  preparing,
  connNotice,
  visible,
  title,
  cwd,
  host,
  wslUser,
  sshHost,
  sessionId,
  pendingPerm,
  onPermRespond,
  settings,
  ctxUsage,
  onSetModel,
  onSetPermissionMode,
  onSetEffort,
  autoAnswer = false,
  onSetAutoAnswer,
  sideChatEnabled,
  onOpenSideChat,
  onOpenCollab,
  collabRev = 0,
  stream,
  subagentLog,
  retryHint,
  bgTasks,
  onStopBackgroundTask
}: Props): JSX.Element {
  const taRef = useRef<HTMLTextAreaElement>(null)
  // 贴底跟随：用户上翻阅读历史时新消息/流式不打扰；只有停在底部附近（<80px）才自动跟。
  const listRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  // 切会话 → 恢复贴底跟随（新会话历史由 readHistory 异步到位，到位时 stick=true 自动跳底）
  useEffect(() => {
    stickRef.current = true
    lastIdRef.current = ''
  }, [sessionId])
  // 自动贴底分两层：
  // ① 消息列表变了（最后一条的 id 变了）才算"新消息"：自己发的无条件跳底；其余（工具输出、
  //    完整回复）仅当用户停在底部附近才跟随。流式期间最后一条一直是自己那条消息，所以
  //    "是不是自己发的"只在新消息到达那一刻判断一次——以前每个 partial 都重新判一遍，
  //    整轮流式输出都算"自己刚发的"，往上翻一下就被拽回底部。
  // ② 流式 partial / 思考指示：仅贴底时即时跟随（smooth 每 ~60ms 重启会抖）。
  const lastIdRef = useRef('')
  const wheelUpRef = useRef(0) // 滚轮往上手势的截止时刻（见 onScroll）
  useEffect(() => {
    const last = messages[messages.length - 1]
    const id = last ? last.id : ''
    if (id === lastIdRef.current) return
    lastIdRef.current = id
    const own = !!last && last.kind === 'user'
    if (own) {
      stickRef.current = true
      streamThinkOpenRef.current = false
    }
    if (own || stickRef.current) bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])
  useEffect(() => {
    if (stickRef.current) bottomRef.current?.scrollIntoView({ behavior: 'auto' })
  }, [stream, busy])
  // 流式思考块的展开状态：用户点开了，气泡被完整消息接替时那条也展开着。新一轮流式气泡
  // 出现（空 → 非空）重新开始，免得下一轮没点开却被带开。
  const streamThinkOpenRef = useRef(false)
  const hadStreamRef = useRef(false)
  useEffect(() => {
    const has = !!stream && (!!stream.text || !!stream.thinking)
    if (has && !hadStreamRef.current) streamThinkOpenRef.current = false
    hadStreamRef.current = has
  }, [stream])
  // P2B②：最新一条 TodoWrite 的消息 id（该卡展开，历史折叠成一行）
  const latestTodoId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.kind === 'tool' && m.tool?.name === 'TodoWrite' && m.todoList) return m.id
    }
    return null
  }, [messages])
  // P2B④：计划正文 = 最近一条有文本的 assistant 消息（plan 模式里 Claude 把计划写成普通
  // assistant 消息）。供 PlanPanel 与 ExitPlanMode 批准卡共用。
  const planText = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.kind === 'assistant' && typeof m.text === 'string' && m.text.trim()) return m.text
    }
    return ''
  }, [messages])
  // P3 变更摘要卡：每个 result 消息 → 该轮（上一条 user 之后）的 Edit/Write 聚合。
  // 一轮 = user → [assistant/tool]* → result；result 是轮末，往前数到上一条 user 为止。
  // 无 Edit/Write 的轮 → 不渲染（map 里没有该 result id）。
  const roundChanges = useMemo(() => {
    const map = new Map<string, RoundChange>()
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]
      if (m.kind !== 'result') continue
      // 往前找该轮的起点：上一条 user 消息（不含）之后
      let start = 0
      for (let j = i - 1; j >= 0; j--) {
        if (messages[j].kind === 'user') { start = j + 1; break }
      }
      const tools: ToolInfo[] = []
      for (let j = start; j < i; j++) {
        const t = messages[j]
        if (t.kind === 'tool' && t.tool) tools.push(t.tool)
      }
      const rc = aggregateRoundChanges(tools)
      if (rc) map.set(m.id, rc)
    }
    return map
  }, [messages])
  // P3 会话摘要面板：整个会话的文件操作聚合（会话级，非单轮）。
  // 产出物 = Edit/Write（按文件去重），引用 = Read（按首次出现顺序去重）。
  // 无 Edit/Write/Read → null（面板不渲染）。
  const sessionSummary = useMemo(() => {
    const tools: ToolInfo[] = []
    for (const m of messages) {
      if (m.kind === 'tool' && m.tool) tools.push(m.tool)
    }
    return aggregateSessionSummary(tools)
  }, [messages])
  // 会话摘要面板展开态（点 chat-head 按钮切换；切会话重置收起。重置按 sessionId 而非
  // cwd —— 同工作区的多个会话 cwd 相同，按 cwd 重置会失效）
  const [summaryOpen, setSummaryOpen] = useState(false)
  useEffect(() => {
    setSummaryOpen(false)
  }, [sessionId])
  // P3 轨迹视图：整个会话的时间线（按轮分组）。有 user 消息时显示入口。
  const trajectory = useMemo(() => buildTrajectory(messages), [messages])
  // 轨迹视图展开态（点 chat-head 按钮切换；切会话重置收起）
  const [trajOpen, setTrajOpen] = useState(false)
  useEffect(() => {
    setTrajOpen(false)
  }, [sessionId])
  // P3 后台任务面板：有后台任务时显示入口（chat-head"后台"按钮）。展开态切会话重置收起。
  const [bgOpen, setBgOpen] = useState(false)
  useEffect(() => {
    setBgOpen(false)
  }, [sessionId])
  // P3 技能浏览器：当前 cwd 可用的技能（项目级 + 用户级）。cwd 变时重扫；展开态切会话重置收起。
  const [skills, setSkills] = useState<SkillInfo[]>([])
  const [skillsOpen, setSkillsOpen] = useState(false)
  useEffect(() => {
    setSkillsOpen(false)
  }, [sessionId])
  useEffect(() => {
    if (!cwd) {
      setSkills([])
      return
    }
    let cancelled = false
    const api = (window as any).cc2desk
    api
      .listSkills(cwd, host, sshHost, wslUser)
      .then((list: SkillInfo[]) => {
        if (!cancelled) setSkills(list)
      })
      .catch(() => {
        if (!cancelled) setSkills([])
      })
    return () => {
      cancelled = true
    }
  }, [cwd, host, sshHost, wslUser])
  // P3 MCP 面板：当前 cwd 能用的 MCP server（三处合并，只读）。cwd 变时重扫；展开态切会话重置收起。
  const [mcpServers, setMcpServers] = useState<McpServerInfo[]>([])
  const [mcpOpen, setMcpOpen] = useState(false)
  useEffect(() => {
    setMcpOpen(false)
  }, [sessionId])
  useEffect(() => {
    if (!cwd) {
      setMcpServers([])
      return
    }
    let cancelled = false
    const api = (window as any).cc2desk
    api
      .listMcp(cwd, host, sshHost, wslUser)
      .then((list: McpServerInfo[]) => {
        if (!cancelled) setMcpServers(list)
      })
      .catch(() => {
        if (!cancelled) setMcpServers([])
      })
    return () => {
      cancelled = true
    }
  }, [cwd, host, sshHost, wslUser])
  // P3 子代理浏览器：当前 cwd 能用的自定义子代理（项目级 + 用户级）。cwd 变时重扫；展开态切会话重置收起。
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [agentsOpen, setAgentsOpen] = useState(false)
  useEffect(() => {
    setAgentsOpen(false)
  }, [sessionId])
  useEffect(() => {
    if (!cwd) {
      setAgents([])
      return
    }
    let cancelled = false
    const api = (window as any).cc2desk
    api
      .listAgents(cwd, host, sshHost, wslUser)
      .then((list: AgentInfo[]) => {
        if (!cancelled) setAgents(list)
      })
      .catch(() => {
        if (!cancelled) setAgents([])
      })
    return () => {
      cancelled = true
    }
  }, [cwd, host, sshHost, wslUser])
  // 协作组抽屉：当前会话所在协作组 + 成员在线状态，展开时读一次（不轮询）；点"↻"或再点按钮重读。
  const [collabGroup, setCollabGroup] = useState<CollabGroup | null>(null)
  const [collabSelf, setCollabSelf] = useState<CollabMember | null>(null)
  const [peers, setPeers] = useState<PeerSession[]>([])
  const [peersOpen, setPeersOpen] = useState(false)
  const [peersLoading, setPeersLoading] = useState(false)
  // 只读协作组（一次 IPC）：切会话 / 面板关掉后刷新标题栏按钮上的组名
  const applyGroups = useCallback(
    (groups: CollabGroup[]) => {
      const hostLabel = peerHostLabel(host, wslUser, sshHost)
      const hit = (m: CollabMember) => m.sessionId === sessionId && memberHostLabel(m) === hostLabel
      const g = groups.find((x) => x.members.some(hit)) ?? null
      setCollabGroup(g)
      setCollabSelf(g?.members.find(hit) ?? null)
    },
    [sessionId, host, wslUser, sshHost]
  )
  const loadCollab = useCallback(() => {
    const api = (window as any).cc2desk
    if (!api?.collabList) return
    api
      .collabList()
      .then((g: CollabGroup[]) => applyGroups(Array.isArray(g) ? g : []))
      .catch(() => applyGroups([]))
  }, [applyGroups])
  useEffect(() => {
    loadCollab()
  }, [loadCollab, collabRev])
  const loadPeers = useCallback(() => {
    const api = (window as any).cc2desk
    if (!api?.listPeers) return
    setPeersLoading(true)
    Promise.all([api.listPeers(), api.collabList ? api.collabList() : Promise.resolve([])])
      .then(([list, groups]: [PeerSession[], CollabGroup[]]) => {
        setPeers(Array.isArray(list) ? list : [])
        applyGroups(Array.isArray(groups) ? groups : [])
      })
      .catch(() => {
        setPeers([])
        applyGroups([])
      })
      .finally(() => setPeersLoading(false))
  }, [applyGroups])
  useEffect(() => {
    setPeersOpen(false)
  }, [sessionId])
  // 点协作组里的一项：把 "@组内名 " 插到输入框光标处并聚焦（让当前会话的模型去找它）
  const pickMember = useCallback(
    (m: CollabMember) => {
      const ta = taRef.current
      const s = ta?.selectionStart ?? input.length
      const e = ta?.selectionEnd ?? input.length
      const t = `@${m.alias} `
      setInput(input.slice(0, s) + t + input.slice(e))
      const pos = s + t.length
      requestAnimationFrame(() => {
        const el = taRef.current
        if (el) {
          el.focus()
          el.setSelectionRange(pos, pos)
        }
      })
    },
    [input]
  )
  // P2C：行评论回传 —— 审阅清单（点 diff 行号加入；回传组装成一条 user 消息走现有发送通道）。
  // 切会话清空（按 sessionId：同工作区多会话 cwd 相同，按 cwd 清空会失效，清单会串会话）。
  const [reviewItems, setReviewItems] = useState<ReviewItem[]>([])
  useEffect(() => {
    setReviewItems([])
  }, [sessionId])
  const reviewAdd = useCallback((file: string, line: number, content: string) => {
    setReviewItems((prev) => [...prev, { file, line, content, comment: '' }])
  }, [])
  const reviewRemove = useCallback((i: number) => {
    setReviewItems((prev) => prev.filter((_, idx) => idx !== i))
  }, [])
  const reviewComment = useCallback((i: number, comment: string) => {
    setReviewItems((prev) => prev.map((it, idx) => (idx === i ? { ...it, comment } : it)))
  }, [])
  const reviewSend = useCallback(() => {
    if (reviewItems.length === 0) return
    const text = buildReviewMessage(reviewItems)
    // 直接带文本发送：不能 setInput 后调无参 onSend()（send 读 input 闭包，setInput 未提交会读到空）。
    onSend(text)
    setReviewItems([])
  }, [reviewItems, onSend])
  const reviewDiscard = useCallback(() => setReviewItems([]), [])
  const reviewCtx = useMemo(() => ({ add: reviewAdd }), [reviewAdd])
  const [caret, setCaret] = useState(0)
  const [projCmds, setProjCmds] = useState<string[]>([])
  const [dismissed, setDismissed] = useState(false)
  const [hl, setHl] = useState(0)
  // @ 文件补全
  const [fileItems, setFileItems] = useState<string[]>([])
  const [fileLoading, setFileLoading] = useState(false)
  const [fileHl, setFileHl] = useState(0)
  const [fileDismissed, setFileDismissed] = useState(false)
  // 右键菜单（复制选区 / 粘贴进输入框）
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  // 右键那一刻的选区文字。菜单项是在点击时才读 window.getSelection()，而鼠标左键在菜单项上
  // 一按下，浏览器就把页面里的选区收掉了 → 点击时读到空串，「复制」什么都没复制（Ctrl+C 正常）。
  const selTextRef = useRef('')
  // 剪贴板状态（右键菜单按内容显示"粘贴"/"粘贴图片"）：打开菜单时探测一次。
  const [clipState, setClipState] = useState<{ hasImage: boolean; hasText: boolean }>({
    hasImage: false,
    hasText: false
  })
  // 本次打开的探测是否完成：没完成前不显示粘贴项，避免闪现上一次的旧项。
  const [clipReady, setClipReady] = useState(false)
  const lastSigRef = useRef<string | null>(null)
  // ↑↓ 历史输入（对齐 TUI）：本会话历史（读 jsonl 的 user 消息 + 本次新发），
  // 多行时首行↑进历史 / 尾行↓进历史，中间行让光标上下移。
  const [history, setHistory] = useState<string[]>([])
  const histIdxRef = useRef(-1) // -1 = 不在历史里（当前是正在编辑的草稿）
  const draftRef = useRef('') // 进历史前暂存的草稿，退出历史时恢复
  // 历史时间线上被改过的位置 → 改后的文本（readline 语义：改过仍停在该位置，↑↓ 走开后回来还是改过的版本）
  const editRef = useRef(new Map<number, string>())

  // 自适应高度
  useEffect(() => {
    const ta = taRef.current
    if (!ta) return
    ta.style.height = 'auto'
    ta.style.height = Math.min(ta.scrollHeight, 160) + 'px'
  }, [input])

  // 变可见时聚焦输入框（从终端切到内置：焦点还留在被隐藏的 xterm 上，不聚焦敲字没反应）。
  // 只在"变为可见"那一帧聚焦，不抢用户正在编辑时的焦点（visible 持续为 true 时不重复触发）。
  useEffect(() => {
    if (!visible || readOnly) return
    const raf = requestAnimationFrame(() => taRef.current?.focus())
    return () => cancelAnimationFrame(raf)
  }, [visible, readOnly])

  // 窗口重新获得焦点时（alt-tab 回来 / 点回窗口），若焦点漂到了 body（点空白/工具卡后），
  // 把焦点拉回输入框。否则"偶尔敲字没反应"——焦点不在 textarea 上，按键全丢。
  // 只在焦点确实不在可编辑元素上时才拉回，避免抢下拉框/文件树/弹窗的焦点。
  useEffect(() => {
    if (!visible || readOnly || !hasSelection) return
    const onWinFocus = () => {
      const a = document.activeElement
      const editable =
        !!a &&
        (a.tagName === 'TEXTAREA' ||
          a.tagName === 'INPUT' ||
          a.tagName === 'SELECT' ||
          (a as HTMLElement).isContentEditable)
      if (editable) return
      requestAnimationFrame(() => taRef.current?.focus())
    }
    window.addEventListener('focus', onWinFocus)
    return () => window.removeEventListener('focus', onWinFocus)
  }, [visible, readOnly, hasSelection])

  // 拉项目自定义命令（cwd 变时）
  useEffect(() => {
    if (!cwd) return
    let cancelled = false
    const api = (window as any).cc2desk
    api
      .listCommands(cwd, host, sshHost, wslUser)
      .then((names: string[]) => {
        if (!cancelled) setProjCmds(names)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [cwd, host, sshHost, wslUser])

  // 载入历史输入（工作区 / 会话变时）：本会话自己敲过的输入排在最前（新的在前），后面才是
  // 同一工作区其它会话的输入。带上 sessionId：不带的话主进程按文件修改时间翻所有会话的文件，
  // 在 B 里按 ↑ 先翻出来的是 A 的输入（看着像串台）。老 daemon 忽略这个参数，结果退回按工作区聚合。
  // 本次新发的消息在 onSend 里 push 到 history 头部，↑ 能翻到刚发过的。
  // （旧实现误把原始 cwd 当 workspaceDir、sessionId 传空串 → 永远读不到文件，
  //  ↑ 历史只剩本次运行发过的消息；改走 main 侧专用 IPC，按 encodeCwd 定位。）
  // 切了会话：历史时间线也归零（上一次翻到的位置、改过的版本、暂存草稿都不跨会话）——
  // 否则留着的是上个会话翻到的位置/暂存草稿，按 ↓ 会把它写进这个会话的草稿里。
  useEffect(() => {
    histIdxRef.current = -1
    editRef.current.clear()
    draftRef.current = ''
    if (!cwd) {
      setHistory([])
      return
    }
    let cancelled = false
    const api = (window as any).cc2desk
    api
      .inputHistory(cwd, host, wslUser, sshHost, sessionId || undefined)
      .then((list: string[]) => {
        if (!cancelled) setHistory(list)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [cwd, host, wslUser, sshHost, sessionId])

  const hit = detectTrigger(input, caret)
  // 斜杠命令菜单只在 / 是输入的**首个字符**时弹：正文中间的 / 是路径、URL、除号，不是命令。
  // （@ 引用不受此限，任何位置都能 @）
  const menuOpen = hit?.trigger === '/' && hit.position === 'leading' && !dismissed && hasSelection && !readOnly

  // token 变了就重置 dismissed（Esc 关掉的菜单，继续敲会重新弹）
  const tokenSig = hit ? `${hit.start}:${hit.query}` : null
  useEffect(() => {
    if (tokenSig !== lastSigRef.current) {
      lastSigRef.current = tokenSig
      setDismissed(false)
      setFileDismissed(false)
      setHl(0)
    }
  }, [tokenSig])

  // 斜杠命令列表：优先用 SDK supportedCommands() 的真实命令集（含项目/MCP/插件命令 + 描述 + 参数提示）；
  // 网关不支持/未拉到 → 回退内置硬编码列表 + 项目 .claude/commands。
  const allCmds = useMemo<CommandItem[]>(() => {
    const sdk = settings?.supportedCommands
    if (sdk && sdk.length) {
      const fromSdk = sdk.map((c) => ({
        name: c.name,
        desc: c.argumentHint ? `${c.description} ${c.argumentHint}` : c.description || undefined
      }))
      // SDK 的命令表里没有 /rewind（它是 cc2desk 界面里自己实现的）→ 补进去，否则菜单不提示、也选不到
      return fromSdk.some((c) => c.name === 'rewind') ? fromSdk : [BUILTIN_COMMANDS.find((c) => c.name === 'rewind')!, ...fromSdk]
    }
    return [...BUILTIN_COMMANDS, ...projCmds.map((n) => ({ name: n, desc: '项目命令' }))]
  }, [settings?.supportedCommands, projCmds])
  const items = useMemo(() => {
    if (!hit) return []
    const q = hit.query.toLowerCase()
    return allCmds
      .filter((c) => c.name.toLowerCase().startsWith(q) || c.name.toLowerCase().includes(q))
      .slice(0, 50)
  }, [hit, allCmds])

  // @ 文件补全：query 变时防抖拉一次（stale-while-revalidate，旧结果先显示）
  const fileMenuOpen = hit?.trigger === '@' && !fileDismissed && hasSelection && !readOnly
  useEffect(() => {
    if (!fileMenuOpen || !cwd) {
      setFileItems([])
      return
    }
    const q = hit?.query ?? ''
    setFileLoading(true)
    let cancelled = false
    const t = setTimeout(async () => {
      try {
        const api = (window as any).cc2desk
        const res = await api.completeFiles(cwd, q, host, sshHost)
        if (!cancelled) setFileItems(res)
      } catch {
        if (!cancelled) setFileItems([])
      } finally {
        if (!cancelled) setFileLoading(false)
      }
    }, 150)
    return () => {
      cancelled = true
      clearTimeout(t)
    }
  }, [fileMenuOpen, hit?.query, cwd, host, sshHost])

  // token 变了重置文件菜单高亮
  useEffect(() => {
    setFileHl(0)
  }, [hit?.query])

  const pick = (name: string) => {
    if (!hit) return
    const before = input.slice(0, hit.start)
    const after = input.slice(caret)
    const newText = before + '/' + name + ' ' + after
    setInput(newText)
    const pos = (before + '/' + name + ' ').length
    setDismissed(true)
    requestAnimationFrame(() => {
      const ta = taRef.current
      if (ta) {
        ta.focus()
        ta.setSelectionRange(pos, pos)
      }
    })
  }

  // @ 补全列表：技能在前（按名/描述匹配；空 query 也列，最多 8 个），文件在后。
  // 技能来源 = 目录扫描（skills）∪ init 带回的会话已加载技能（settings.skills，含插件带的）。
  // 选中技能插入的是 @技能名（纯文本引用，模型看到名字后自己去调用）；严格调用用 /技能名。
  const atItems = useMemo<AtItem[]>(() => {
    if (!hit || hit.trigger !== '@') return []
    const q = hit.query.toLowerCase()
    const seen = new Set(skills.map((s) => s.name))
    const all: { name: string; desc?: string }[] = [
      ...skills.map((s) => ({ name: s.name, desc: s.description || undefined })),
      ...(settings?.skills ?? []).filter((n) => !seen.has(n)).map((n) => ({ name: n, desc: '会话已加载的技能' }))
    ]
    const sk = all
      .filter((s) => !q || s.name.toLowerCase().includes(q) || (s.desc ?? '').toLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 8)
      .map((s) => ({ key: `skill:${s.name}`, insert: s.name, desc: s.desc, kind: 'skill' as const }))
    return [...sk, ...fileItems.map((p) => ({ key: p, insert: p, kind: 'file' as const }))]
  }, [hit, skills, settings?.skills, fileItems])

  // @ 选中项：把 @query 替换成 @技能名 / @path（保留光标后的文本）
  const pickFile = (item: AtItem | undefined) => {
    if (!hit || !item) return
    const before = input.slice(0, hit.start)
    const after = input.slice(caret)
    const newText = before + '@' + item.insert + ' ' + after
    setInput(newText)
    const pos = (before + '@' + item.insert + ' ').length
    setFileDismissed(true)
    requestAnimationFrame(() => {
      const ta = taRef.current
      if (ta) {
        ta.focus()
        ta.setSelectionRange(pos, pos)
      }
    })
  }

  // 发送并记入历史（↑ 能翻到刚发过的）。onSend 内部会 trim + 判空。
  const doSend = () => {
    // 远端环境准备中：进程还没起来，发了也没人接（与按钮 disabled 一致）
    if (preparing) return
    // 远端连接断开、重连中：没人接消息（与按钮 disabled 一致）
    if (connNotice) return
    // 发送后回到时间线末尾（下一条新输入从最新一条历史开始翻）。
    histIdxRef.current = -1
    editRef.current.clear()
    const t = input.trim()
    if (!t) return
    // /rewind 是界面命令（App 里拦下来开弹窗，不发给模型）：不进 ↑ 历史，也不排队——
    // 生成中照常交给 App，由它提示"等它停下来再回退"（排进队列的话会在本轮结束后被当普通消息发出去）
    const isRewind = t === '/rewind'
    if (!isRewind) setHistory((h) => [t, ...h])
    // busy 中不直接发送（与按钮一致：生成中按钮已换成"停止"）——键盘 Enter 若不拦，会在
    // 运行中的回合里再压一条消息进泵、UI 上看不见。改为进排队列表，本轮结束后按顺序发。
    if (busy && !isRewind) {
      // 入队成功才清输入框（没入队就留着，别把用户打的内容吞了）
      if (onEnqueue(t)) setInput('')
    } else onSend()
    // 点"发送"按钮发送时焦点在按钮上；input 清空后按钮变 disabled → 焦点掉到 body，
    // 接着敲字没反应。这里把焦点拉回输入框（Enter 发送时焦点本就在 textarea，重复 focus 无害）。
    requestAnimationFrame(() => taRef.current?.focus())
  }

  // ↑ = 往更早翻一条，↓ = 往更新翻一条；翻回最末尾之后（idx -1）还原进历史前的草稿。
  // 光标已在首行/尾行时由 onKey 调用（current = 当时的输入框文本）。
  const stepHistory = (up: boolean, current: string) => {
    let idx = histIdxRef.current
    if (up) {
      if (idx === -1) {
        if (history.length === 0) return
        draftRef.current = current
        idx = 0
      } else if (idx < history.length - 1) {
        idx++
      } else {
        return // 已是最早一条
      }
    } else {
      if (idx === -1) return
      idx--
    }
    histIdxRef.current = idx
    const text = idx === -1 ? draftRef.current : (editRef.current.get(idx) ?? history[idx])
    setInput(text)
    requestAnimationFrame(() => {
      const t = taRef.current
      // rAF 被节流（窗口被遮挡）时可能晚到：用户已经改了内容就别再把光标拽到行尾
      if (t && t.value === text) {
        t.focus()
        const n = text.length
        t.setSelectionRange(n, n)
      }
    })
  }

  const onKey = (e: React.KeyboardEvent) => {
    if (fileMenuOpen && histIdxRef.current === -1) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setFileHl((h) => (atItems.length ? (h + 1) % atItems.length : 0))
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setFileHl((h) => (atItems.length ? (h - 1 + atItems.length) % atItems.length : 0))
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        pickFile(atItems[fileHl])
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setFileDismissed(true)
        return
      }
    }
    // 翻出来的历史输入以 / 开头（如 /model）会顺带弹出命令菜单；此时 ↑↓ 仍归历史时间线，
    // 否则被菜单抢走移高亮，↓ 回不到草稿、卡在这条历史里。回到草稿位（idx -1）后菜单才接管 ↑↓。
    // 没有匹配项时菜单自己不画（CommandMenu 全空自动关）→ 这里也不能拦键：否则输入 "/xxx" 按 Enter
    // 会被 pick('') 改成 "/ "，命令没了也没发出去（/rewind 就是这样被吞的）。
    if (menuOpen && items.length > 0 && histIdxRef.current === -1) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setHl((h) => (h + 1) % items.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setHl((h) => (h - 1 + items.length) % items.length)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        pick(items[hl]?.name ?? '')
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setDismissed(true)
        return
      }
      // 其它键：让字符进输入框（会更新 query）
    }
    // Alt+Enter 换行（对齐 TUI）：光标处插 \n，不发送。Shift+Enter 也换行（习惯保留）。
    if (e.key === 'Enter' && (e.altKey || e.shiftKey)) {
      e.preventDefault()
      const ta = taRef.current
      if (!ta) return
      const s = ta.selectionStart ?? input.length
      const en = ta.selectionEnd ?? input.length
      const next = input.slice(0, s) + '\n' + input.slice(en)
      setInput(next)
      const pos = s + 1
      requestAnimationFrame(() => {
        if (ta.value !== next) return // 同上：内容已变就不动光标
        ta.focus()
        ta.setSelectionRange(pos, pos)
      })
      return
    }
    // ↑↓（对齐 TUI 终端）：光标能在文本里上下移就先移（多行按行，自动折行的长行按可视行）；
    // 已经在首行按 ↑ / 尾行按 ↓ → 翻上一条/下一条历史输入。
    // 翻出来的历史输入（哪怕多行）同样先在文本里移，到首行/尾行才翻下一条。改过它也仍停在历史时间线的
    // 这个位置上（readline 语义）：↑ 去更早一条，↓ 去更新一条，回来时还是改过的版本。
    // "能不能移"自己同步判定（Selection.modify 按可视行移一次，看位置变没变），不用 textarea 默认行为：
    // Chromium 在首行按 ↑ 会先把光标跳到行首（单行也是），按"位置变了"判断会误判 → 同一逻辑行内
    // 落到行首/行尾的算"已在首行/尾行"。（已知边界：折行长行里光标恰好停在软换行处时会被当成行首/行尾，直接翻历史）
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.nativeEvent.isComposing) return
      const ta = taRef.current
      if (!ta) return
      const up = e.key === 'ArrowUp'
      const idx = histIdxRef.current
      if (idx !== -1 && ta.value !== history[idx]) editRef.current.set(idx, ta.value) // 改过 → 记在原位置上
      e.preventDefault()
      const s = ta.selectionStart
      const en = ta.selectionEnd
      const sel = window.getSelection()
      if (sel && typeof sel.modify === 'function') {
        // 逻辑行号 + 行首/行尾位置：用来识别"还在同一行、只是被踢到行首/行尾"的假移动
        const lines = ta.value.split('\n')
        const starts: number[] = []
        let acc = 0
        for (const l of lines) {
          starts.push(acc)
          acc += l.length + 1
        }
        const lineAt = (pos: number) => {
          let i = 0
          while (i + 1 < starts.length && starts[i + 1] <= pos) i++
          return i
        }
        const l0 = lineAt(s)
        sel.modify('move', up ? 'backward' : 'forward', 'line')
        const ns = ta.selectionStart
        if (ns !== s || ta.selectionEnd !== en) {
          // 同一逻辑行且落在行首（↑）/ 行尾（↓）= 首行/尾行的假移动，不是真的在文本里上下移
          const toEdge = lineAt(ns) === l0 && ns === (up ? starts[l0] : starts[l0] + lines[l0].length)
          if (!toEdge) return // 光标动了：在文本里移动
          ta.setSelectionRange(s, en)
        }
      }
      stepHistory(up, ta.value)
      return
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      doSend()
    }
  }

  const placeholder = readOnly
    ? '只读模式 · 暂不能继续对话'
    : preparing
      ? '正在准备远端运行环境… 可以先输入，就绪后再发送'
      : connNotice
      ? '远端连接中断，正在重连… 恢复后即可发送'
      : busy
      ? '正在生成… 现在输入的内容会排队，本轮结束后发送（⏹ 可中断）'
      : hasSelection
        ? '输入消息，/ 命令，Enter 发送，Shift+Enter 换行'
        : '先选一个会话'

  return (
    <div className="chat">
      <div className="chat-head">
        <span className="title">{title || '对话'}</span>
        <span className="status">{STATUS_TEXT[status]}</span>
        {/* P3 会话摘要：有文件操作（Edit/Write/Read）时显示入口，点它展开/收起顶部抽屉 */}
        {sessionSummary && (
          <button
            className={`chat-head-btn summary-entry${summaryOpen ? ' open' : ''}`}
            onClick={() => setSummaryOpen((o) => !o)}
            title="本会话的文件操作摘要（产出 + 引用）"
          >
            <Icon name="list" />
            摘要
          </button>
        )}
        {/* P3 轨迹视图：有对话（user 消息）时显示入口，点它展开/收起时间线抽屉 */}
        {trajectory.rounds.length > 0 && (
          <button
            className={`chat-head-btn traj-entry${trajOpen ? ' open' : ''}`}
            onClick={() => setTrajOpen((o) => !o)}
            title="本会话的时间线（每轮的工具调用 + 结果）"
          >
            <Icon name="route" />
            轨迹
          </button>
        )}
        {/* P3 后台任务面板：有后台任务时显示入口，点它展开/收起任务抽屉 */}
        {(bgTasks?.length ?? 0) > 0 && (
          <button
            className={`chat-head-btn bg-entry${bgOpen ? ' open' : ''}`}
            onClick={() => setBgOpen((o) => !o)}
            title="本会话正在后台跑的任务"
          >
            <Icon name="dots" />
            后台 {bgTasks!.length}
          </button>
        )}
        {/* P3 技能浏览器：当前 cwd 可用的技能（项目级 + 用户级），点它展开/收起抽屉 */}
        <button
          className={`chat-head-btn skills-entry${skillsOpen ? ' open' : ''}`}
          onClick={() => setSkillsOpen((o) => !o)}
          title="当前目录可用的技能（项目级 + 用户级）"
        >
          <Icon name="sparkles" />
          技能{skills.length > 0 ? ` ${skills.length}` : ''}
        </button>
        {/* P3 MCP 面板：当前 cwd 能用的 MCP server（三处合并，只读），点它展开/收起抽屉 */}
        <button
          className={`chat-head-btn mcp-entry${mcpOpen ? ' open' : ''}`}
          onClick={() => setMcpOpen((o) => !o)}
          title="当前会话能用的 MCP server（项目级 + 用户级，只读）"
        >
          <Icon name="plug" />
          MCP{mcpServers.length > 0 ? ` ${mcpServers.length}` : ''}
        </button>
        {/* P3 子代理浏览器：当前 cwd 能用的自定义子代理（项目级 + 用户级），点它展开/收起抽屉 */}
        <button
          className={`chat-head-btn agents-entry${agentsOpen ? ' open' : ''}`}
          onClick={() => setAgentsOpen((o) => !o)}
          title="当前目录可用的自定义子代理（项目级 + 用户级）"
        >
          <Icon name="bot" />
          子代理{agents.length > 0 ? ` ${agents.length}` : ''}
        </button>
        {/* 协作组：当前会话所在协作组的成员与在线状态，点它展开/收起 */}
        <button
          className={`chat-head-btn agents-entry peers-entry${peersOpen ? ' open' : ''}`}
          onClick={() => {
            if (!peersOpen) loadPeers()
            setPeersOpen((o) => !o)
          }}
          title={collabGroup ? `协作组「${collabGroup.name}」` : '当前会话未加入协作组（点开可管理）'}
          data-testid="peers-entry"
        >
          <Icon name="swap" />
          协作{collabGroup ? ` · ${collabGroup.name}` : ''}
        </button>
        {/* P2B④：plan 模式 → 计划入口（面板在下方，按钮仅作状态提示/锚点） */}
        {settings?.permissionMode === 'plan' && (
          <button className="chat-head-btn plan-entry" title="当前处于计划模式">
            <Icon name="check" />
            计划
          </button>
        )}
        {sideChatEnabled && onOpenSideChat && (
          <>
            <button
              className="chat-head-btn"
              onClick={() => onOpenSideChat('fork')}
              title="带主会话上下文分叉一个旁聊（主会话不动）"
            >
              <Icon name="branch" />
              旁聊
            </button>
            <button className="chat-head-btn" onClick={() => onOpenSideChat('clean')} title="同目录干净上下文旁聊">
              <Icon name="plus" />
              干净旁聊
            </button>
          </>
        )}
      </div>
      {errMsg && (
        <div className="error-banner" data-testid="error-banner">
          <span className="error-banner-text">{errMsg}</span>
          <button
            className="error-banner-log"
            title="用资源管理器打开 cc2desk.log 所在的目录"
            onClick={() => {
              void (window as any).cc2desk.openLogs().catch(() => {})
            }}
          >
            打开日志
          </button>
        </div>
      )}
      {preparing && <PreparingBanner {...preparing} />}
      {/* 远端连接意外断开：自动重连横幅（文案来自主进程，带 "n/max"）。发送禁用，恢复后收起。 */}
      {connNotice && !preparing && (
        <div className="preparing-banner" data-stage="reconnect" role="status" data-testid="conn-banner">
          <span className="preparing-spin" />
          <span className="preparing-label">{connNotice}</span>
        </div>
      )}
      {/* P3 会话摘要面板（顶部抽屉，受控展开；有文件操作时显示） */}
      {sessionSummary && summaryOpen && (
        <SessionSummaryPanel
          summary={sessionSummary}
          open={summaryOpen}
          onToggle={() => setSummaryOpen((o) => !o)}
          onOpenFile={onOpenFile}
        />
      )}
      {/* P3 轨迹视图（顶部抽屉，受控展开；有对话时显示） */}
      {trajectory.rounds.length > 0 && trajOpen && (
        <TrajectoryView traj={trajectory} open={trajOpen} onToggle={() => setTrajOpen((o) => !o)} />
      )}
      {/* P3 后台任务面板（顶部抽屉，受控展开；有后台任务时显示） */}
      {(bgTasks?.length ?? 0) > 0 && bgOpen && (
        <BackgroundTasksPanel
          tasks={bgTasks!}
          open={bgOpen}
          onToggle={() => setBgOpen((o) => !o)}
          onStop={onStopBackgroundTask}
        />
      )}
      {/* P3 技能浏览器（顶部抽屉，受控展开；点"技能"按钮展开，空也显示提示） */}
      {skillsOpen && (
        <SkillsPanel skills={skills} open={skillsOpen} onToggle={() => setSkillsOpen((o) => !o)} />
      )}
      {/* P3 MCP 面板（顶部抽屉，受控展开；点"MCP"按钮展开，空也显示提示） */}
      {mcpOpen && (
        <McpServersPanel
          servers={mcpServers}
          live={settings?.mcpServers ?? null}
          open={mcpOpen}
          onToggle={() => setMcpOpen((o) => !o)}
        />
      )}
      {/* P3 子代理浏览器（顶部抽屉，受控展开；点"子代理"按钮展开，空也显示提示） */}
      {agentsOpen && (
        <AgentsPanel agents={agents} open={agentsOpen} onToggle={() => setAgentsOpen((o) => !o)} />
      )}
      {/* 多会话协作面板（顶部抽屉；点"协作"按钮展开） */}
      {peersOpen && (
        <CollabDrawer
          group={collabGroup}
          self={collabSelf}
          peers={peers}
          loading={peersLoading}
          onRefresh={loadPeers}
          onPick={pickMember}
          onManage={() => onOpenCollab?.()}
        />
      )}
      {/* P2B④：Plan 面板（plan 模式 / 刚批准执行中 / 已完成 时显示） */}
      {settings && <PlanPanel messages={messages} planMode={settings.permissionMode === 'plan'} planText={planText} />}
      {pendingPerm && <PermCard pendingPerm={pendingPerm} onPermRespond={onPermRespond} planText={planText} />}
      <ReviewCtx.Provider value={reviewCtx}>
      <div
        className="messages"
        ref={listRef}
        onScroll={() => {
          const el = listRef.current
          // 滚轮往上的一小段手势里不重新判定：平滑滚动头几帧离底部还不到 80px，
          // 这时判成"在底部"就前功尽弃了（手势结束后没有滚动事件，保持不贴底）
          if (Date.now() < wheelUpRef.current) return
          if (el) stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
        }}
        // 滚轮往上：不等滚动事件就把"贴底"解除。平滑滚动头几帧位移不到 80px，
        // 这期间来一个流式 partial 仍会被当成"在底部"而拽回去。
        onWheel={(e) => {
          if (e.deltaY < 0) {
            stickRef.current = false
            wheelUpRef.current = Date.now() + 400
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          selTextRef.current = window.getSelection()?.toString() ?? ''
          setMenu({ x: e.clientX, y: e.clientY })
          // 探测剪贴板（有图/有文本），菜单据此显示"粘贴"/"粘贴图片"
          setClipReady(false)
          void (window as any).cc2desk
            .clipboardState()
            .then((s: { hasImage: boolean; hasText: boolean }) => {
              setClipState(s)
              setClipReady(true)
            })
            .catch(() => setClipReady(true))
        }}
      >
        {!hasSelection && (
          <div className="empty">
            <h1>◆ cc2desk</h1>
            <div>从左侧选一个会话，或点“新建会话”开始。</div>
          </div>
        )}
        {histLoading && hasSelection && sessionId && (
          <div className="hist-loading" aria-busy="true">
            正在加载会话历史…
          </div>
        )}
        {messages.map((m, i) => (
          <Message
            key={m.id}
            m={m}
            onOpenFile={onOpenFile}
            stopDup={
              m.kind === 'user' && !!m.interrupted && messages[i + 1]?.kind === 'result' && !!messages[i + 1].interrupted
            }
            // 只传该消息自己 toolUseId 对应的日志字符串（原始值）：别的子代理流式时
            // 本条引用不变 → memo 跳过，不再整列历史重渲染。
            subagentLog={m.kind === 'tool' && m.tool?.toolUseId ? subagentLog?.[m.tool.toolUseId] : undefined}
            latestTodoId={latestTodoId}
            roundChange={m.kind === 'result' ? roundChanges.get(m.id) : undefined}
            defaultThinkOpen={i === messages.length - 1 && !!m.thinking && streamThinkOpenRef.current}
            onLoadOlder={m.kind === 'system' ? onLoadOlder : undefined}
            olderBusy={m.kind === 'system' ? olderBusy : undefined}
            olderFail={m.kind === 'system' ? olderFail : undefined}
            olderMaxed={m.kind === 'system' ? olderMaxed : undefined}
          />
        ))}
        {/* 回合开始 → 首个 token 之间的"正在思考"指示（busy 且尚无流式内容） */}
        {/* 后端报错、CLI 自动重试中：提示替代转圈（重试最长约 3 分钟，光转圈像卡死） */}
        {retryHint && busy && <RetryBubble hint={retryHint} />}
        {busy && !retryHint && (!stream || (!stream.text && !stream.thinking)) && <ThinkingBubble />}
        {/* P2B①：流式气泡（memo 隔离 + useDeferredValue，见 StreamBubble 注释） */}
        {stream && (stream.text || stream.thinking) && (
          <StreamBubble
            stream={stream}
            onOpenFile={onOpenFile}
            onThinkToggle={(open) => (streamThinkOpenRef.current = open)}
          />
        )}
        <div ref={bottomRef} />
      </div>
      </ReviewCtx.Provider>
      {/* P2C：行评论回传浮层（点 diff 行号加入清单；回传组装成一条 user 消息走现有发送通道） */}
      {reviewItems.length > 0 && (
        <ReviewPanel
          items={reviewItems}
          onRemove={reviewRemove}
          onComment={reviewComment}
          onSend={reviewSend}
          onDiscard={reviewDiscard}
          disabled={busy}
        />
      )}
      {/* P2 状态栏：仅内置 live 会话（settings 非空）渲染；WSL/TUI/历史会话 App 传 null 整条隐藏 */}
      {settings && (
        <StatusBar
          settings={settings}
          ctxUsage={ctxUsage}
          onSetModel={onSetModel}
          onSetPermissionMode={onSetPermissionMode}
          onSetEffort={onSetEffort}
          autoAnswer={autoAnswer}
          onSetAutoAnswer={onSetAutoAnswer}
        />
      )}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={(() => {
            const items: { label: string; disabled?: boolean; onClick: () => void }[] = [
              {
                label: '复制',
                disabled: !selTextRef.current,
                onClick: () => copyText(selTextRef.current)
              }
            ]
            // 按剪贴板内容显示粘贴项：有文本→"粘贴"，有图→"粘贴图片"，都有→两个都显示。
            // 探测没完成前（clipReady=false）不显示，避免闪现上一次的旧项。
            if (clipReady) {
              if (clipState.hasText) {
                items.push({
                  label: '粘贴',
                  onClick: async () => {
                    // 习惯：选中了文字就直接粘选区（省掉"复制"那一步）；没选区才读剪贴板。
                    const t = selTextRef.current || (await pasteText())
                    if (!t) return
                    const ta = taRef.current
                    if (!ta) return
                    const start = ta.selectionStart ?? input.length
                    const end = ta.selectionEnd ?? input.length
                    const next = input.slice(0, start) + t + input.slice(end)
                    setInput(next)
                    const pos = start + t.length
                    requestAnimationFrame(() => {
                      ta.focus()
                      ta.setSelectionRange(pos, pos)
                    })
                  }
                })
              }
              if (clipState.hasImage) {
                items.push({
                  label: '粘贴图片',
                  onClick: async () => {
                    try {
                      const img = await (window as any).cc2desk.readClipboardImage()
                      if (!img?.data) return
                      const res = await (window as any).cc2desk.savePastedImage(cwd, host, img.data, img.mime, sshHost)
                      if (!res?.path) return
                      const ta = taRef.current
                      const s = ta?.selectionStart ?? input.length
                      const en = ta?.selectionEnd ?? input.length
                      setInput(input.slice(0, s) + res.path + input.slice(en))
                      const pos = s + res.path.length
                      requestAnimationFrame(() => {
                        const t = taRef.current
                        if (t) {
                          t.focus()
                          t.setSelectionRange(pos, pos)
                        }
                      })
                    } catch (err) {
                      console.error('[cc2desk] 粘贴图片失败', err)
                    }
                  }
                })
              }
            }
            return items
          })()}
        />
      )}
      <div className="composer">
        <div className="box-wrap">
          {/* 排队消息列表：生成中输入的内容。本轮结束后按顺序自动发；held（停止/出错后）只等手动发送 */}
          {(queue?.length ?? 0) > 0 && (
            <div className="queue" data-testid="queue">
              <div className="queue-head">
                <span>
                  排队 {queue!.length} 条
                  {queueHeld ? ' · 已暂停自动发送（点某条的「发送」继续）' : ' · 本轮结束后按顺序发送'}
                </span>
                <button className="queue-clear" onClick={onQueueClear} title="删除全部排队消息">
                  清空
                </button>
              </div>
              {queue!.map((m, i) => (
                <div className="queue-item" key={m.id} data-qid={m.id} title={m.text}>
                  <span className="queue-idx">{i + 1}</span>
                  <span className="queue-text">{m.text}</span>
                  {!busy && (
                    <button className="queue-send" onClick={() => onQueueSend(m.id)} title="现在发送">
                      发送
                    </button>
                  )}
                  <button className="queue-del" onClick={() => onQueueRemove(m.id)} title="删除">
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}
          {fileMenuOpen && (
            <FileMenu
              open={fileMenuOpen}
              items={atItems}
              loading={fileLoading}
              hl={fileHl}
              onHlChange={setFileHl}
              onPick={pickFile}
            />
          )}
          {menuOpen && (
            <CommandMenu
              open={menuOpen}
              query={hit?.query ?? ''}
              items={items}
              loading={false}
              hl={hl}
              onHlChange={setHl}
              onPick={pick}
              onClose={() => setDismissed(true)}
            />
          )}
          <div className="box">
            <textarea
              ref={taRef}
              value={input}
              placeholder={placeholder}
              onChange={(e) => {
                setInput(e.target.value)
                setCaret(e.target.selectionStart)
              }}
              onSelect={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart)}
              onKeyDown={onKey}
              onPaste={async (e) => {
                // 粘贴图片：stream-json 的 user 消息只认纯文本，内嵌不了图片块。
                // 折中：存到磁盘（cwd 下，claude 用 Read 能"看到"），在输入框插入路径引用。
                // 先查 DOM paste 事件的 items（只暴露 PNG/JPEG/GIF/WebP）；查不到且剪贴板
                // 也没文本时，走 Electron 原生 clipboard.readImage() 兜底（Windows 原生位图
                // CF_BITMAP 不出现在 DOM items 里，这是"Ctrl+V 没反应"的常见根因）。
                const api = (window as any).cc2desk
                const insertPath = (p: string) => {
                  const ta = taRef.current
                  const s = ta?.selectionStart ?? input.length
                  const en = ta?.selectionEnd ?? input.length
                  setInput(input.slice(0, s) + p + input.slice(en))
                  const pos = s + p.length
                  requestAnimationFrame(() => {
                    const t = taRef.current
                    if (t) {
                      t.focus()
                      t.setSelectionRange(pos, pos)
                    }
                  })
                }
                const save = async (data: ArrayBuffer, mime: string) => {
                  const res = await api.savePastedImage(cwd, host, data, mime, sshHost)
                  if (res?.path) insertPath(res.path)
                }
                const items = e.clipboardData?.items
                const list = items ? Array.from(items) : []
                const imgItem = list.find((it) => it.type.startsWith('image/'))
                const hasText = list.some((it) => it.type.startsWith('text/'))
                if (imgItem) {
                  e.preventDefault()
                  const file = imgItem.getAsFile()
                  if (!file) return
                  try {
                    await save(await file.arrayBuffer(), imgItem.type)
                  } catch (err) {
                    console.error('[cc2desk] 粘贴图片失败', err)
                  }
                  return
                }
                // 没有 DOM 图：剪贴板连文本都没暴露 = 大概率是原生位图 → 原生读兜底。
                // 有文本 = 用户在粘文本，别误插图片路径。
                if (!hasText) {
                  try {
                    const img = await api.readClipboardImage()
                    if (img?.data) {
                      e.preventDefault()
                      await save(img.data, img.mime)
                    }
                  } catch (err) {
                    console.error('[cc2desk] 读剪贴板图片失败', err)
                  }
                }
              }}
              disabled={!hasSelection || readOnly}
              rows={1}
            />
            {busy ? (
              <button className="stop" onClick={onStop} title="停止">
                <Icon name="stop" />
                停止
              </button>
            ) : (
              <button onClick={doSend} disabled={!hasSelection || readOnly || !!preparing || !!connNotice || !input.trim()}>
                <Icon name="arrow-up" />
                发送
              </button>
            )}
          </div>
        </div>
        {/* 平时输入框下面不留说明行（快捷键写在占位符里），只读模式才提示一句 */}
        {readOnly && <div className="hint">只读模式 · 暂仅可查看历史</div>}
      </div>
    </div>
  )
}
