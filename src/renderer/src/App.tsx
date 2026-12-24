import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  BgTask,
  ChatMessage,
  ContextUsage,
  HostKind,
  LiveEvent,
  PermissionRequest,
  RemoteProgress,
  SessionMeta,
  SessionSettings,
  SessionStatus,
  TaskState,
  Workspace
} from '../../shared/types'
import { HISTORY_RENDER_CAP, HISTORY_RENDER_MAX, HISTORY_RENDER_STEP } from '../../shared/types'
import { HISTORY_BANNER_ID, spliceOlder } from './historySplice'
import { copyText } from './clipboard'
import { mochiEventOf, MOCHI_DONE_LINGER_MS, type MochiCfg } from '../../shared/mochi'
import { Sidebar, type SessionAction, type SessionSel } from './Sidebar'
import { ChatView, type Preparing } from './ChatView'
import { AUTO_ANSWER } from '../../shared/auto-answer'
import { startFailText, ptyExitText } from '../../shared/start-fail'
import type { AskQuestion } from './ChatView'
import { SideChat, type SideChatMode } from './SideChat'
import { NewSessionModal } from './NewSessionModal'
import { Terminal } from './Terminal'
import { disposeFileModel } from './fileModelCache'
// FileViewer 懒加载：它 import monaco（编辑器核心 ~4MB + 5 个 worker 注册），只在打开文件 tab
// 时才需要。React.lazy 把它拆成独立 chunk，启动时不加载 → 省首屏内存 + 解析时间。
const FileViewer = lazy(() => import('./FileViewer').then((m) => ({ default: m.FileViewer })))
import { FileTree } from './FileTree'
import { SettingsFilesPanel, SettingsFilePicker } from './SettingsFiles'
import { UpdatePanel, type UpdateState } from './UpdatePanel'
import { SchedulerPanel } from './SchedulerPanel'
import { CollabPanel } from './CollabPanel'
import { findMemberSession } from './collabView'
import type { CollabGroup, CollabMember } from '../../shared/collab'
import { mergeMessages } from './merge'
import { confirm } from './confirm'
import { RewindDialog, type RewindOutcome, type RewindSel } from './RewindDialog'
import ExtapiDoc, { type ExtapiInfo } from './ExtapiDoc'
import { Icon } from './icons'

// preload 暴露的 API（见 preload/index.ts）
const api = (window as any).cc2desk

interface Selection {
  wsDir: string // 编码后的目录名（如 D--IDEA-me-...）
  cwd: string
  sessionId: string
  title: string
  host: HostKind
  wslUser?: string // WSL 会话的用户（空 = 默认用户）；起 pty / 读历史时带上
  sshHost?: string // SSH 会话对应 settings.remoteHosts 的主机名（空 = 第一台）
  extraArgs?: string[] // 该会话的额外参数（sidecar 持久化，开启时带上）
  settingsPath?: string // 该会话的 settings 文件路径（sidecar 持久化，开启时带上）
  fullPermissions?: boolean // 完全权限（--dangerously-skip-permissions，sidecar 持久化，开启时带上）
  maxBudgetUsd?: number // 预算上限 USD（内置模式 query 累计花费超过即停；sidecar 持久化，开启时带上）
  mode?: 'tui' | 'visual' // 该会话的显示模式（sidecar 持久化）；未设 → 打开时回落应用默认模式
  ptyId?: string // 新会话的 ptyId（tui-new-<tok>）；已有会话可省，按 sessionId 推导
}

// 内置 live 会话（有 SDK 句柄、能拉 settings/用量/旁聊）：windows 本地 + wsl/ssh 远端 daemon。
// 本地和远端现在都是 SDK（claude.ts 里 host!=='windows' 一律委托远端 daemon），能力对称。
// TUI 会话虽 host 也是 windows/wsl，但 settingsMap 为空、getContextUsage 返回 null →
// 环/状态栏自然隐藏，故谓词不必排除 tui（保持简单）。
// 类型守卫：命中即收窄成非空 Selection（调用方多从 selectionRef/selection 拿，可能为 null）。
const isBuiltinLive = (sel?: Selection | null): sel is Selection =>
  !!sel?.sessionId && (sel.host === 'windows' || sel.host === 'wsl' || sel.host === 'ssh')

// extraArgs 里替换 / 追加 --model（--model x 与 --model=x 两种写法都认）。切网关模型用：
// CLI 运行时不认未知模型名，只能带着新 --model 重启进程。
function withModelArg(extra: string[] | undefined, model: string): string[] {
  const src = extra ?? []
  const out: string[] = []
  for (let i = 0; i < src.length; i++) {
    const a = src[i]
    if (a === '--model') {
      i++
      continue
    }
    if (a.startsWith('--model=')) continue
    out.push(a)
  }
  out.push('--model', model)
  return out
}

// 一个会话对应的 ptyId：新会话用创建时定的 ptyId（tui-new-<tok>，回填后不变），
// 已有会话按 sessionId 推导（tui-<sessionId>）。ptyId 是"活进程"的稳定身份，
// openTerminal 以它为键，回填 sessionId 时 ptyId 不变，<Terminal> 不会重挂。
const ptyIdOf = (sel: { sessionId: string; ptyId?: string }): string =>
  sel.ptyId || (sel.sessionId ? `tui-${sel.sessionId}` : '')

// 把点进来的路径转成"相对 cwd"（文件树以 cwd 为根）。
// - 相对路径 → 原样
// - 绝对路径且在 cwd 下 → 去掉 cwd 前缀
// - 绝对路径但不在 cwd 下 → null（树里定位不到）
function toRel(cwd: string, p: string): string | null {
  const norm = (s: string) => s.replace(/\\/g, '/')
  const c = norm(cwd).replace(/\/+$/, '')
  const q = norm(p)
  if (q === c) return ''
  if (q.startsWith(c + '/')) return q.slice(c.length + 1)
  if (!/^[A-Za-z]:/.test(q) && !q.startsWith('/')) return q // 相对
  return null
}


export default function App(): JSX.Element {
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [selection, setSelection] = useState<Selection | null>(null)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  // messages 里装的是哪个会话的消息（'' = 空的）。切会话时据此判断要不要先撤下旧内容、重读。
  const shownSidRef = useRef('')
  // 每个会话历史读取的序号：await 期间又切走、或又发起了一次读取，晚到的旧结果作废。
  const histSeqRef = useRef(new Map<string, number>())
  // 正在读当前会话的历史（消息区先显示「正在加载」，不再挂着上一个会话的内容）。
  const [histLoading, setHistLoading] = useState(false)
  // 发起一次读取：返回序号；await 之后 histCurrent 为 false 就别再 setMessages
  const beginHist = useCallback((sessionId: string): number => {
    const n = (histSeqRef.current.get(sessionId) ?? 0) + 1
    histSeqRef.current.set(sessionId, n)
    return n
  }, [])
  const histCurrent = useCallback((sessionId: string, seq: number): boolean => {
    return selectionRef.current?.sessionId === sessionId && histSeqRef.current.get(sessionId) === seq
  }, [])
  // 「加载更早的消息」：当前显示着的会话从文件里读了多少条（默认 HISTORY_RENDER_CAP，点一次 +100）。
  // 只属于正在显示的会话：切走再回来按默认条数重读（大会话一上来就挂几千条，切会话又变慢）。
  // 切内置 / 重连 / 改设置这些重读历史的地方都按这个条数读，否则一重读就缩回 100。
  const histTailRef = useRef({ sid: '', n: HISTORY_RENDER_CAP })
  const tailOf = (sid: string): number => (histTailRef.current.sid === sid ? histTailRef.current.n : HISTORY_RENDER_CAP)
  // messages 开头有多少条来自上一次读文件（其后的都是读完后实时追加的）
  const baseLenRef = useRef(0)
  // 一次读文件的结果交给消息区：记下上面的条数和已读条数
  const showHist = (sid: string, hist: ChatMessage[], wrap?: (h: ChatMessage[]) => ChatMessage[]) => {
    baseLenRef.current = hist.length
    histTailRef.current = { sid, n: hist.length - (hist[0]?.id === HISTORY_BANNER_ID ? 1 : 0) }
    setMessages(wrap ? wrap(hist) : hist)
  }
  const [olderBusy, setOlderBusy] = useState(false)
  const olderBusyRef = useRef(false)
  const [olderFail, setOlderFail] = useState(false)
  // 点「加载更早的消息」时用的是上一次渲染的消息快照（真正替换仍走函数式更新，不丢这期间到达的事件）
  const messagesRef = useRef<ChatMessage[]>([])
  messagesRef.current = messages
  const loadOlder = useCallback(async () => {
    const sel = selectionRef.current
    const sid = sel?.sessionId
    if (!sel || !sid || olderBusyRef.current) return
    const loaded = tailOf(sid)
    if (loaded >= HISTORY_RENDER_MAX) return
    const seq = histSeqRef.current.get(sid) ?? 0
    const prev = messagesRef.current
    const base = Math.min(baseLenRef.current, prev.length)
    // 要读的条数 = 已显示的文件消息数（不含横幅）+ 读完后实时追加的条数 + 再往前 100 条：这样文件里
    // "上次读到的最后一条"一定还在这次结果的窗口里，能按 id 精确对上，实时那一截原样接在后面。
    const want = loaded + (prev.length - base) + HISTORY_RENDER_STEP
    olderBusyRef.current = true
    setOlderBusy(true)
    setOlderFail(false)
    try {
      const hist = await api.readHistory(sel.wsDir, sid, sel.host, sel.wslUser, want, sel.sshHost)
      // 读的期间重读过（切会话 / 重连 / 改设置）或切走了：这份结果作废
      if (selectionRef.current?.sessionId !== sid || (histSeqRef.current.get(sid) ?? 0) !== seq) return
      if (!spliceOlder(prev, hist, base)) {
        setOlderFail(true)
        return
      }
      baseLenRef.current = hist.length
      histTailRef.current = { sid, n: hist.length - (hist[0]?.id === HISTORY_BANNER_ID ? 1 : 0) }
      setMessages((cur) => spliceOlder(cur, hist, base) ?? cur)
    } catch {
      if (selectionRef.current?.sessionId === sid) setOlderFail(true)
    } finally {
      olderBusyRef.current = false
      setOlderBusy(false)
    }
  }, [])
  const atHistoryMax = messages[0]?.id === HISTORY_BANNER_ID && tailOf(selection?.sessionId ?? '') >= HISTORY_RENDER_MAX
  const [status, setStatus] = useState<SessionStatus>('idle')
  // 每会话任务状态（钩子驱动，四态）：sessionId → idle/running/completed/needs-confirm
  const [sessionState, setSessionState] = useState<Record<string, TaskState>>({})
  // 上表每条状态的到达时间（ms）：ClawdMochi 状态灯算 done 的有效期用（shared/mochi.ts）
  const stateAtRef = useRef<Record<string, number>>({})
  // 上表的 ref 镜像：openSession（deps []，不随状态机事件重建）切会话时要读最新值
  // 重 derive busy
  const sessStateRef = useRef<Record<string, TaskState>>({})
  // 权限卡片（内置模式）：sessionId → 挂起的权限请求。按会话分桶，后台会话也存
  // （切过去卡片还在，E4）；会话被杀（status:stopped）或答复后清掉。
  const [pendingPerms, setPendingPerms] = useState<Record<string, PermissionRequest>>({})
  // 同步镜像：事件回调（只建一次）里要问"这条会话此刻有没有挂着的卡"，不能读 state
  const pendingPermsRef = useRef<Record<string, PermissionRequest>>({})
  const putPendingPerm = (sessionId: string, request: PermissionRequest) => {
    pendingPermsRef.current = { ...pendingPermsRef.current, [sessionId]: request }
    setPendingPerms(pendingPermsRef.current)
  }
  const dropPendingPerm = (sessionId: string): boolean => {
    if (!(sessionId in pendingPermsRef.current)) return false
    const n = { ...pendingPermsRef.current }
    delete n[sessionId]
    pendingPermsRef.current = n
    setPendingPerms(n)
    return true
  }
  // 自动回答（状态栏开关）：sessionId → 开，只在内存里，默认关。真正答掉提问 / 放行确认的是
  // 主进程 / daemon（canUseTool 里直接放行，请求根本不会发到这里）。这里再兜一层：万一权限事件
  // 还是到了（比如远端 daemon 刚重连、开关还没重新下发），开着的会话照样当场答掉 / 放行，
  // 不让人卡在提问或确认上。
  const autoAnswerRef = useRef<Record<string, boolean>>({})
  const [autoAnswer, setAutoAnswer] = useState<Record<string, boolean>>({})
  // 以固定话术答掉一条提问。返回 false = 入参里没有问题，答不了（调用方照常弹卡）。
  const autoAnswerAsk = (sessionId: string, request: PermissionRequest): boolean => {
    const questions = (request.input as { questions?: AskQuestion[] } | undefined)?.questions
    if (!questions || questions.length === 0) return false
    const answers: Record<string, string> = {}
    for (const q of questions) answers[q.question] = AUTO_ANSWER
    void api
      .permRespond({
        sessionId,
        toolUseID: request.toolUseID,
        behavior: 'allow',
        updatedInput: { ...(request.input as Record<string, unknown>), answers }
      })
      .catch(() => {})
    return true
  }
  // 卡片失效的统一说辞（掉线 / 进程没了 / resolver 已不在）
  const deadPermNotice = (request: PermissionRequest, cause: string): string =>
    request.toolName === 'AskUserQuestion'
      ? `${cause}等待回答的提问已失效（那一轮已中止），请重新发送消息，Claude 会再问一次。`
      : `${cause}等待确认的操作已被取消（那一轮已中止），需要时请重新发送消息。`
  // P2 状态栏：每会话 settings（settings 事件驱动，含后台会话）；ctxUsage 只存当前会话
  const [settingsMap, setSettingsMap] = useState<Record<string, SessionSettings>>({})
  const [ctxUsage, setCtxUsage] = useState<ContextUsage | null>(null)
  // P3 后台任务面板：sessionId → 当前后台任务列表（REPLACE 语义，空 = 无后台任务）。
  // 按会话分桶，后台会话也存（切过去面板还在）。
  const [bgTasksMap, setBgTasksMap] = useState<Record<string, BgTask[]>>({})
  // P2B①：流式气泡（主视图 + 旁聊各一份）。partial 事件累积，完整 assistant/result 到达清空。
  const [stream, setStream] = useState<{ text: string; thinking: string } | null>(null)
  const [sideStream, setSideStream] = useState<{ text: string; thinking: string } | null>(null)
  // 模型后端报错、CLI 自动重试中的提示（选中会话的；重试成功 / 本轮结束 / 切走即清）
  const [retryHint, setRetryHint] = useState<{ attempt: number; maxRetries: number; delayMs: number; status?: number; message: string } | null>(null)
  // P2B③：子代理运行日志（toolUseId → 累积文本 tail，最多留尾部 ~4KB）。subagent-delta 累积，
  // subagent-end / 完整 tool_result 到达后保留（完成态卡展示最终报告用 structuredResult，日志作补充）。
  const [subagentLog, setSubagentLog] = useState<Record<string, string>>({})
  // P2 Side Chat：同时只一个；{ baseSel, mode, forkPoint } 为打开时快照，sessionId 懒启动回填
  const [sideChat, setSideChat] = useState<{
    baseSel: Selection
    mode: SideChatMode
    forkPoint: string | null // fork 时的主 sessionId（重新分叉时重新取）
    sessionId: string | null
  } | null>(null)
  const [sideMessages, setSideMessages] = useState<ChatMessage[]>([])
  const [sideStatus, setSideStatus] = useState<SessionStatus>('idle')
  const [sideBusy, setSideBusy] = useState(false)
  const [sideErrMsg, setSideErrMsg] = useState('')
  // 输入草稿按会话存（键 = sessionId）：在 A 会话打到一半切去 B 输入，A 的半句话留着，切回来还在
  // （对齐终端：每个 pty 各有一行输入）。sessionId 是 UUID，自身唯一，不需要再拼主机/WSL 用户。
  // 首条消息发出前的新会话还没有 id（空串），用 ptyId 顶替；发出后 selection 回填 id，此时草稿已清空。
  // 只在内存里，不落盘。
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const draftKey = selection ? selection.sessionId || 'new:' + (selection.ptyId ?? '') : ''
  const draftKeyRef = useRef('')
  useLayoutEffect(() => {
    draftKeyRef.current = draftKey
  }, [draftKey])
  const input = drafts[draftKey] ?? ''
  // 稳定引用（ChatView 的回调以它为依赖）；写入时按"当前会话"归档
  const setInput = useCallback((s: string): void => {
    const k = draftKeyRef.current
    setDrafts((prev) => {
      if ((prev[k] ?? '') === s) return prev
      const next = { ...prev }
      if (s) next[k] = s
      else delete next[k] // 空草稿不占位
      return next
    })
  }, [])
  // 新会话的 id 是异步回填的（init 之后才有）：回填前用户已经打了字的话，草稿还挂在 'new:' 键下，
  // 必须跟着挪到 id 名下，否则 selection 一换键草稿就"消失"了。只在选中的仍是这个新会话时调。
  const adoptDraft = useCallback((id: string): void => {
    const k = draftKeyRef.current
    if (!k.startsWith('new:')) return
    setDrafts((prev) => {
      if (prev[k] === undefined) return prev
      const next = { ...prev }
      next[id] = prev[k]
      delete next[k]
      return next
    })
  }, [])
  const [showNew, setShowNew] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errMsg, setErrMsg] = useState('')
  // 远端连接状态（主进程 conn 事件）：当前选中会话"意外掉线、正在重连"的提示文案；null = 连接正常。
  // 按会话记在 ref 里（后台会话掉线也要记住），切换会话时重 derive —— 与 busy/status 同理是视图级态。
  const [connNotice, setConnNotice] = useState<string | null>(null)
  const connNoticeRef = useRef<Record<string, string>>({})
  const [toast, setToast] = useState('')
  // 切到内置后 pty 已停、终端保持挂载（hidden）的会话（key = ptyId）。终端视图底部据此显示
  // "已切到内置模式，切回时将重新接续"横幅（§3.4 / F8）；切回终端重起 pty 后清除。
  const [pausedPty, setPausedPty] = useState<Set<string>>(new Set())
  // 打开着的 TUI 会话（key = ptyId → 该会话的 Selection）。模式是"每会话"的：
  // 一个会话在 TUI 里就在这个 map 里，切走只是隐藏视图，进程/pty 继续跑。
  const [openTerminal, setOpenTerminal] = useState<Record<string, Selection>>({})
  // 当前新会话的 token（ptyId = tui-new-<tok>）。新会话没有 sessionId，用 tok 当稳定身份，
  // 回填真实 id 后 ptyId 不变（避免 <Terminal> 重挂）。
  const [newTok, setNewTok] = useState('')
  const newTokRef = useRef('')
  useEffect(() => {
    newTokRef.current = newTok
  }, [newTok])
  // 新会话「信任目录」瞬时提示（新目录首次起 claude 会问是否信任，提示用户在终端确认）
  const [trustHint, setTrustHint] = useState(false)
  // 新建终端会话时预检给出的提醒（没检测到登录配置等）：用户选了照常启动，提示带到终端上方。
  // 按 ptyId 存：只显示在那个终端上，别的会话不受影响。
  const [startNotes, setStartNotes] = useState<{ ptyId: string; notes: string[] } | null>(null)
  // 启动失败的横幅文案：原因 + 办法（shared/start-fail 统一翻译），带上当前会话的上下文
  const startFailMsg = useCallback(
    (e: unknown) => {
      const s = selectionRef.current
      return startFailText(errText(e), { host: s?.host, cwd: s?.cwd, wslUser: s?.wslUser })
    },
    []
  )
  // 会话「设置」弹窗：名称 + 额外参数 + settings 文件路径 + 完全权限 + 预算上限（合并写 sidecar，下次开启带上）。
  // oldSettingsPath / oldExtra / oldFullPermissions / oldMaxBudgetUsd 记打开时的旧值，保存时据此判断"settings 是否变了"——
  // 变了且会话在跑才需要提示重启（settings / 权限 / 预算只在 spawn 时读，活进程不会自动换）。
  const [settings, setSettings] = useState<
    | {
        sel: SessionSel
        title: string
        extra: string
        settingsPath: string
        fullPermissions: boolean
        maxBudgetUsd: string
        oldSettingsPath: string
        oldExtra: string
        oldFullPermissions: boolean
        oldMaxBudgetUsd: string
      }
    | null
  >(null)
  // 目录右键「新建会话」：预填该目录的 cwd + host
  const [newInDir, setNewInDir] = useState<Workspace | null>(null)
  // 迁移弹窗：dir = 整工作区挪到新路径；user = WSL 会话挪到目标用户。
  const [migrate, setMigrate] = useState<
    | { kind: 'dir'; ws: Workspace; newCwd: string }
    | { kind: 'user'; sel: SessionSel; toUser: string }
    | null
  >(null)
  // 打开的文件 tab（右侧下方）。active = 当前显示的 tab。
  const [tabs, setTabs] = useState<{ path: string; line?: number }[]>([])
  const [activeTab, setActiveTab] = useState<string | null>(null)
  // 文件树要展开/定位到的目录（相对 cwd）。点对话/工具卡片里的"目录"路径时设，
  // 让树跳过去（而不是像文件那样开 tab）。
  const [treeReveal, setTreeReveal] = useState<string | null>(null)
  // 右侧文件区宽度（可拖拽）。默认 420，拖拽时按窗口右缘反推。上限 = 窗口 90%（留 10% 给左侧）。
  const [viewerWidth, setViewerWidth] = useState(420)
  // 文件查看器全屏：铺满整个窗口（覆盖侧边栏 + 对话区），Esc 或再点按钮退出
  const [viewerFullscreen, setViewerFullscreen] = useState(false)
  const startViewerDrag = (e: React.MouseEvent) => {
    e.preventDefault()
    const onMove = (ev: MouseEvent) => {
      const w = Math.min(window.innerWidth * 0.9, Math.max(280, window.innerWidth - ev.clientX))
      setViewerWidth(w)
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
    }
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }
  const bottomRef = useRef<HTMLDivElement>(null)
  const selectionRef = useRef<Selection | null>(null)
  // P2.4 新内置会话的 idle 起进程 promise（打开即 priming）：send() 在 id 回填前的竞态守卫
  const newIdleRef = useRef<Promise<string> | null>(null)
  // 会话标题跟着列表走：新建时是"新会话"，首条消息后列表给出真实标题（首条用户消息前
  // 60 字）。selection 里的标题是点开那一刻冻结的，不查列表页眉就一直显示"新会话"。
  // "(无标题)" 同理：选中项可能是在会话刚落盘、还没标题时从列表回填进来的，
  // 这两个占位值都不算"已有标题"，一律先查列表。
  const titleOf = (sel: Selection | null): string => {
    if (!sel || !sel.sessionId) return sel?.title ?? ''
    if (sel.title && sel.title !== '新会话' && sel.title !== '(无标题)') return sel.title
    for (const w of workspacesRef.current) {
      const s = w.sessions.find((x) => x.sessionId === sel.sessionId)
      if (s && s.title && s.title !== '(无标题)') return s.title
    }
    return sel.title
  }
  // 远端（WSL/SSH）会话连接准备横幅：since = 开始时间，progress = 主进程最新阶段。
  // 首装远端包要几十秒（下载 + 推送 + 解压），之前这段时间界面完全空白。
  const [preparing, setPreparing] = useState<Preparing | null>(null)
  const PREPARING0: RemoteProgress = { stage: 'check', label: '连接远端' }
  const errText = (e: unknown): string =>
    String((e && typeof e === 'object' && 'message' in e ? (e as { message?: unknown }).message : e) || e).replace(
      /^Error invoking remote method '[^']+': (Error: )?/,
      ''
    )
  // idle 起进程的进度/失败收尾。fatal = 新建的会话（进程起不来这个会话就没了，要红条 +
  // 置 error）；非 fatal = 重开的已有会话（历史还能看，首条 send 仍走 startSession 兜底，
  // 只提示不置 error）。以前两条路的失败都被静默吞掉：WSL 没装 Node 时界面什么都不显示。
  // 新建会话的"还是当前选中"判断：idle 起进程期间 selectionRef.current 会被换成派生对象
  // （init 事件回填 id、then 回填），不能用对象恒等——否则成功后横幅永远收不掉、发送一直
  // 禁用。resolve 前看"还是这条空 id 的新会话"，resolve 后看 id。
  const isNewSel =
    (selObj: Selection) =>
    (id?: string): boolean => {
      const c = selectionRef.current
      if (!c) return false
      if (id) return c.sessionId === id
      return c === selObj || (!c.sessionId && c.cwd === selObj.cwd && c.host === selObj.host && c.mode === selObj.mode)
    }
  // 正在被 track 的那条准备的归属判定。remote-progress 事件不带 sessionId（主进程按连接
  // 上报），而 preparing 是视图级全局态：用户在远端首装期间切到别的会话后，后续进度事件
  // 不能把横幅重新立到别人头上（会连带禁用发送）。
  const prepOwnerRef = useRef<((id?: string) => boolean) | null>(null)
  const trackIdle = useCallback((p: Promise<string>, fatal: boolean, isCurrent: (id?: string) => boolean) => {
    prepOwnerRef.current = isCurrent
    setPreparing({ since: Date.now(), progress: PREPARING0 })
    void p.then(
      (id: string) => {
        if (prepOwnerRef.current === isCurrent) prepOwnerRef.current = null
        if (isCurrent(id) && (newIdleRef.current === p || !newIdleRef.current)) setPreparing(null)
      },
      (e: unknown) => {
        if (prepOwnerRef.current === isCurrent) prepOwnerRef.current = null
        if (newIdleRef.current === p) newIdleRef.current = null
        if (!isCurrent()) return // 用户已切走：别把错误挂到别的会话上
        setPreparing(null)
        // 翻成"原因 + 办法"（以前是引擎的原始报错，WSL 没装 Node 之类用户看不懂）
        setErrMsg(startFailMsg(e))
        if (fatal) setStatus('error')
      }
    )
    return p
  }, [])
  // "别人的"会话 id：发过事件但不是当前选中会话的会话（含刚切走的那个）。
  // 新会话回填 id 时只采纳从没见过的来源，防止把后台会话的事件认成新会话的（串台）。
  const foreignIdsRef = useRef(new Set<string>())
  const prevSelIdRef = useRef('')
  // 非选中会话收到的 cc2desk 侧入站气泡（协作组通知 / 中继）：事件被选中守卫丢弃，但切过去时
  // 重读的历史可能还没这一行（CLI 写 jsonl 有延迟：通知推进去 100ms 内就切过去，文件里还没落）。
  // 先攒着，openSession 读完历史后按（来源 + 正文）去重补到列表尾。
  const peerBacklogRef = useRef(new Map<string, ChatMessage[]>())
  const withPeerBacklog = useCallback((sessionId: string, list: ChatMessage[]): ChatMessage[] => {
    const backlog = peerBacklogRef.current.get(sessionId)
    if (!backlog || backlog.length === 0) return list
    peerBacklogRef.current.delete(sessionId)
    const keyOf = (m: ChatMessage): string => `${m.peerFrom ?? ''}\u0000${(m.text ?? '').slice(0, 80)}`
    const have = new Set(list.filter((m) => m.kind === 'user' && m.peerFrom).map(keyOf))
    const add: ChatMessage[] = []
    for (const m of backlog) {
      const k = keyOf(m)
      if (have.has(k)) continue
      have.add(k)
      add.push(m)
    }
    return add.length ? [...list, ...add] : list
  }, [])
  // 进程活着的会话（收过 status running/idle/…，stopped 之前都算）：点开"当前已选中的活会话"时
  // 不重读历史 —— live 视图已经是最新的，重读反而会用 jsonl 快照盖掉刚到的事件
  //（协作组通知气泡 E2E 实测：注入 0.8s 后点了一下会话，气泡消失、模型的回应却还在）。
  const aliveRef = useRef(new Set<string>())
  // 协作组「全部打开」的后台启动结果（按 sessionId）：init 到达（settings 事件）= 成功；error 事件 = 失败。
  // Windows 上 startSessionIdle(resumeId) 立刻 resolve，起不起得来要看后面的事件。
  const collabOpenOkRef = useRef(new Set<string>())
  const collabOpenFailRef = useRef(new Map<string, string>())
  const collabTrackedRef = useRef(new Set<string>()) // 「全部打开」正在等结果的会话 id
  // ---- 消息排队（渲染层，按会话分桶；Windows / WSL / SSH 同一套逻辑，不改 daemon 协议）----
  // 生成中（busy）Enter → 进队列而不是被忽略；本轮"正常"结束（status idle 且没被停止/出错）
  // → 自动发队首一条；用户点"停止"、本轮出错、远端掉线重连 → hold（队列保留但不自动发，
  // 每条可手动「发送」/「删除」）；会话被杀（stopped）→ 队列清掉。
  // hold 只由"用户主动发起的一轮"解除（正常发送 / 手动发送某条排队消息）。
  interface QueuedMsg {
    id: string
    text: string
  }
  // 队列键 = sessionId；首条消息发出后 id 还没回填的新会话用 'new:<ptyId>' 顶替（与草稿同法），
  // id 回填时 rekeyQueue 挪过去。
  const queueKeyOf = (sel: { sessionId: string; ptyId?: string } | null | undefined): string =>
    sel?.sessionId || 'new:' + (sel?.ptyId ?? '')
  const queueRef = useRef<Record<string, QueuedMsg[]>>({})
  const holdRef = useRef(new Set<string>())
  // 最近一轮是出错的（error 事件 / status error）：随后的 stopped 不清队列
  const erroredRef = useRef(new Set<string>())
  const [queueMap, setQueueMap] = useState<Record<string, QueuedMsg[]>>({})
  const qSeqRef = useRef(0)
  // ref 为准、state 只为触发重渲染（事件接线/回调里读的是 ref，闭包不会旧）
  const bumpQueue = useCallback(() => setQueueMap({ ...queueRef.current }), [])
  const updQueue = useCallback((key: string, fn: (q: QueuedMsg[]) => QueuedMsg[]) => {
    const next = fn(queueRef.current[key] ?? [])
    if (next.length) queueRef.current[key] = next
    else delete queueRef.current[key]
    bumpQueue()
  }, [bumpQueue])
  const setHold = useCallback((key: string, on: boolean) => {
    if (on) holdRef.current.add(key)
    else holdRef.current.delete(key)
    bumpQueue()
  }, [bumpQueue])
  const rekeyQueue = useCallback((from: string, to: string) => {
    if (from === to || !to) return
    if (queueRef.current[from]) {
      queueRef.current[to] = [...(queueRef.current[to] ?? []), ...queueRef.current[from]]
      delete queueRef.current[from]
    }
    if (holdRef.current.has(from)) {
      holdRef.current.delete(from)
      holdRef.current.add(to)
    }
    bumpQueue()
  }, [bumpQueue])
  // 生成中输入 → 入队（输入框由 ChatView 清空，↑ 历史也在 ChatView 记）
  const enqueue = useCallback((text: string) => {
    const t = text.trim()
    const sel = selectionRef.current
    if (!t || !sel) return false
    updQueue(queueKeyOf(sel), (q) => [...q, { id: `q-${Date.now()}-${qSeqRef.current++}`, text: t }])
    return true
  }, [updQueue])
  // 本轮结束 → 没被 hold 就把队首一条发出去（后台会话也发；只在选中会话上画"你"气泡）
  const fireQueue = useCallback((sessionId: string) => {
    if (holdRef.current.has(sessionId)) return
    const q = queueRef.current[sessionId]
    if (!q || q.length === 0) return
    const cur = selectionRef.current
    const isCur = !!cur && cur.sessionId === sessionId
    void (async () => {
      let live = false
      try {
        live = await api.isLive(sessionId)
      } catch {
        live = false
      }
      // await 期间用户可能删了队首 / 清空 / 点了停止：逐项复核
      if (holdRef.current.has(sessionId)) return
      const now = queueRef.current[sessionId]
      if (!now || now.length === 0 || now[0].id !== q[0].id) return
      if (!live) {
        // 进程已不在：留在队列里等用户手动发（重开会话后点「发送」）
        setHold(sessionId, true)
        return
      }
      updQueue(sessionId, (list) => list.slice(1))
      if (isCur) {
        setBusy(true)
        setStatus('running')
        setErrMsg('')
        setMessages((prev) => [
          ...prev,
          { id: `local-${Date.now()}`, kind: 'user', text: now[0].text, timestamp: Date.now() }
        ])
      }
      api.send(sessionId, now[0].text)
    })()
  }, [updQueue, setHold])
  // 旁聊引用（事件接线里读，避免闭包旧值）
  const sideChatRef = useRef<{ baseSel: Selection; mode: SideChatMode; forkPoint: string | null; sessionId: string | null } | null>(null)
  useEffect(() => {
    sideChatRef.current = sideChat
  }, [sideChat])
  const openTerminalRef = useRef<Record<string, Selection>>({})
  const workspacesRef = useRef<Workspace[]>([])
  // 切到内置时 ptyStop 会异步触发 pty:exit → Terminal 的 onExit。onExit 默认会卸载终端，
  // 但 §3.4 要求切到内置后终端【保持挂载】（hidden）以保留 scrollback。用这个 ref 标记
  // "刚因切模式而停的 pty"，onExit 见到就跳过卸载（只清标记）。真实退出（用户 Ctrl+D /
  // claude 退出）不在此集合里 → 正常卸载。
  const ptyStoppedRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    selectionRef.current = selection
  }, [selection])
  useEffect(() => {
    openTerminalRef.current = openTerminal
  }, [openTerminal])
  useEffect(() => {
    workspacesRef.current = workspaces
  }, [workspaces])

  // 会话当前是否有活进程（可视化进程 或 TUI pty）—— 即侧边栏绿点亮的"打开"状态。
  // 切换模式会杀掉它并重启 → 切换前先据此提示用户。
  const isSessionLive = useCallback(async (sel: Selection): Promise<boolean> => {
    if (sel.sessionId && (await api.isLive(sel.sessionId))) return true
    if (sel.host === 'ssh') return false // ssh 无 pty；daemon 断开时主进程自会推 stopped
    const pid = ptyIdOf(sel)
    if (pid && (await api.ptyIsLive(pid))) return true
    return false
  }, [])

  // 切到终端：停掉该会话的内置进程（同一会话 内置/终端 互斥），
  // 把会话加入 openTerminal —— 对应 <Terminal> 挂载时幂等起 pty（resume 续接同一会话）。
  // §3.4：空闲时零弹窗（视图先上前 + 后台交接）；有回合在跑才 confirm。
  // 切完把该会话模式记为终端（saveMeta{mode:'tui'}，F10），并更新 selection.mode 驱动显示。
  const switchToTerminal = useCallback(async () => {
    const sel = selectionRef.current
    if (!sel) return
    if (sel.host === 'ssh') {
      setErrMsg('该会话在 SSH 远程上，终端模式暂不支持。')
      return
    }
    if (!ptyIdOf(sel)) {
      setErrMsg('该会话无法进入终端。')
      return
    }
    // 有回合在跑才确认（F6）：状态机 running/needs-confirm 且会话仍 live。
    const st = sessionState[sel.sessionId]
    const running = (st === 'running' || st === 'needs-confirm') && (await isSessionLive(sel))
    if (running && !(await confirm('切换到终端会中断并重启该会话的进程，继续？'))) return
    api.kill(sel.sessionId) // 切到终端前真杀内置进程（同一会话 内置/终端 互斥）
    const pid = ptyIdOf(sel)
    setOpenTerminal((prev) => ({ ...prev, [pid]: sel }))
    // 终端可能已挂载（从内置切回）→ 挂载 effect 不会重跑，需显式重起 pty（幂等：已活则 no-op）。
    void api.ptyStart(pid, sel.cwd, sel.sessionId || undefined, sel.host, sel.extraArgs, sel.settingsPath, sel.wslUser, sel.fullPermissions)
    // 切回终端：清掉"已切到内置"横幅（pty 重起后 scrollback 续上）
    setPausedPty((prev) => {
      if (!prev.has(pid)) return prev
      const n = new Set(prev)
      n.delete(pid)
      return n
    })
    // 更新 selection.mode → 驱动 currentIsTerminal（显示模式切到终端）
    setSelection((p) => (p ? { ...p, mode: 'tui' } : p))
    setBusy(false)
    setStatus('running')
    if (sel.sessionId) api.saveMeta(sel.wsDir, sel.sessionId, { mode: 'tui' }, sel.host, sel.wslUser, sel.sshHost)
  }, [isSessionLive, sessionState])

  // 切到内置：停该会话的 pty（ptyStop），终端【保持挂载】（hidden）以保留 scrollback（§3.4），
  // 起内置 idle 进程（后台待命，幂等），重读 jsonl。
  // §3.4：空闲时零弹窗；有回合在跑才 confirm。切完把该会话模式记为内置（saveMeta{mode:'visual'}）。
  const switchToBuiltin = useCallback(async () => {
    const sel = selectionRef.current
    if (!sel) return
    // WSL/SSH 已解禁：内置走远端 daemon（remote.ts，DESIGN-REMOTE batch C/D）。
    const st = sessionState[sel.sessionId]
    const running = (st === 'running' || st === 'needs-confirm') && (await isSessionLive(sel))
    if (running && !(await confirm('切换到内置会中断并重启该会话的进程，继续？'))) return
    const pid = ptyIdOf(sel)
    // 标记"因切模式而停"：ptyStop 会异步触发 pty:exit → onExit，见到就跳过卸载（保留 scrollback）。
    ptyStoppedRef.current.add(pid)
    api.ptyStop(pid)
    // 终端保持挂载（不 delete openTerminal[pid]）—— 只停 pty，xterm 画面留在 renderer。
    setPausedPty((prev) => new Set(prev).add(pid))
    setErrMsg('')
    // 视图级状态重置：切换瞬间该会话是 idle（旧回合已停、内置进程 idle 待命）。
    // busy 若从上个视图残留（如别的会话生成中切过来），其 idle 事件会被 sid 守卫丢弃、
    // 永远清不掉 → 停止按钮 + 思考气泡卡死。status 同理（TUI 新建时设过 running）。
    setBusy(false)
    setStatus('idle')
    setStream(null)
    setRetryHint(null)
    // 起内置 idle 进程（同一会话 内置/终端 互斥，pty 已停；P2.4 起带 priming）
    if (sel.sessionId) {
      void api
        .startSessionIdle({
          host: sel.host,
          cwd: sel.cwd,
          resumeId: sel.sessionId,
          extraArgs: sel.extraArgs,
          settingsPath: sel.settingsPath,
          wslUser: sel.wslUser,
          sshHost: sel.sshHost,
          fullPermissions: sel.fullPermissions,
          maxBudgetUsd: sel.maxBudgetUsd
        })
        .catch(() => {})
    }
    // 先把"内置"落盘，再去读历史：读历史要等（大会话 / WSL / SSH 冷启动），之前是读完才存，
    // 这中间出错或关掉应用，这次切换就没记上，下次点开又按旧模式进终端。
    if (sel.sessionId) api.saveMeta(sel.wsDir, sel.sessionId, { mode: 'visual' }, sel.host, sel.wslUser, sel.sshHost)
    // 读历史失败（远端没连上等）不能挡住切换：模式照样切过去，消息区空着。
    if (sel.sessionId) {
      // 终端视图里没有消息（messages 是空的）：读历史期间显示「正在加载」
      setHistLoading(true)
      const seq = beginHist(sel.sessionId)
      let hist: ChatMessage[] = []
      try {
        hist = await api.readHistory(sel.wsDir, sel.sessionId, sel.host, sel.wslUser, tailOf(sel.sessionId), sel.sshHost)
      } catch {
        /* 切换本身不受影响 */
      }
      // 读的期间切到别的会话了：这份结果是旧会话的，不覆盖当前会话
      if (!histCurrent(sel.sessionId, seq)) return
      shownSidRef.current = sel.sessionId
      setHistLoading(false)
      showHist(sel.sessionId, hist)
    } else {
      shownSidRef.current = ''
      setHistLoading(false)
      setMessages([])
    }
    // 更新 selection.mode → 驱动 currentIsTerminal（显示模式切到内置）
    setSelection((p) => (p ? { ...p, mode: 'visual' } : p))
  }, [isSessionLive, sessionState])

  // 把 tool_use + tool_result 合并成工具卡片（历史与实时流都走这里）
  const merged = useMemo(() => mergeMessages(messages), [messages])

  // 历史横幅的数字还没数出来（大会话先出内容、总数在后台数）：单独取一次补上。
  // 取不到（老版本 daemon 不认这个 op 等）就一直显示不带数字的说法。
  const bannerSid = messages[0]?.id === '__history-omitted__' && !messages[0].text ? (selectionRef.current?.sessionId ?? '') : null
  useEffect(() => {
    if (!bannerSid) return
    const sel = selectionRef.current
    if (!sel) return
    let dead = false
    api
      .historyOmitted(sel.wsDir, bannerSid, sel.host, sel.wslUser, sel.sshHost)
      .then((n: number | null) => {
        if (dead || n === null || n === undefined) return
        setMessages((prev) => (prev[0]?.id === '__history-omitted__' && !prev[0].text ? [{ ...prev[0], text: String(n) }, ...prev.slice(1)] : prev))
      })
      .catch(() => {})
    return () => {
      dead = true
    }
    // 多带一个依赖：点「加载更早的消息」后顶部是一条新的、还没数字的横幅（会话没变，bannerSid 没变）
  }, [bannerSid, messages[0]])

  // 切会话（cwd 变）时清掉旧 tab：tab 路径相对 cwd，跨会话无意义
  const curCwd = selection?.cwd ?? ''
  useEffect(() => {
    tabs.forEach((t) => disposeFileModel(t.path))
    setTabs([])
    setActiveTab(null)
    setTreeReveal(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curCwd])

  // 文件可点击：打开右侧 tab（已开则切到该 tab）。树 / 对话 / 工具卡片统一走这里。
  // 点的是"目录"（对话/工具卡片里的路径可能是目录）→ 不 readFile（会 EISDIR），
  // 改成让文件树展开定位到该目录。
  const onOpenFile = useCallback(
    async (path: string, line?: number) => {
      const sel = selectionRef.current
      if (!sel) return
      let dir = false
      try {
        dir = await api.isDir(sel.cwd, path, sel.host, sel.sshHost)
      } catch {
        /* 判不了就当文件 */
      }
      if (dir) {
        const rel = toRel(sel.cwd, path)
        if (rel != null) setTreeReveal(rel)
        return
      }
      setTabs((prev) => (prev.some((t) => t.path === path) ? prev : [...prev, { path, line }]))
      setActiveTab(path)
    },
    []
  )

  // 关闭 tab：释放 Monaco model，切到相邻 tab
  const closeTab = useCallback(
    (path: string) => {
      disposeFileModel(path)
      const idx = tabs.findIndex((t) => t.path === path)
      const next = tabs.filter((t) => t.path !== path)
      setTabs(next)
      if (activeTab === path) {
        setActiveTab(next.length === 0 ? null : next[Math.max(0, idx - 1)].path)
      }
    },
    [tabs, activeTab]
  )

  // 停止会话
  const onStop = useCallback(() => {
    const sel = selectionRef.current
    if (sel?.sessionId) api.stop(sel.sessionId)
    // 停止后排队消息不自动发（用户刚叫停，不能立刻又自己跑起来）；留在列表里等手动发送/删除
    setHold(queueKeyOf(sel), true)
    setBusy(false)
    setStatus('stopped')
  }, [])

  // 应用设置：轮询间隔（毫秒）+ WSL 监听用户 + 默认显示模式。改设置后动态生效。
  const [refreshMs, setRefreshMs] = useState(5000)
  const [showSettings, setShowSettings] = useState(false)
  // P3 定时任务面板（全局功能，非会话级）
  const [showScheduler, setShowScheduler] = useState(false)
  // 协作组管理面板（全局，顶栏「↔ 协作组」）
  const [showCollab, setShowCollab] = useState(false)
  const [collabRev, setCollabRev] = useState(0)
  // 协作组列表（侧栏「协作组」选项卡 + 管理面板共用）。保存 / 删除后由面板回调 reload。
  const [collabGroups, setCollabGroups] = useState<CollabGroup[]>([])
  const [collabOpening, setCollabOpening] = useState<Set<string>>(() => new Set()) // 正在「全部打开」的组 id
  const collabOpeningRef = useRef(new Set<string>())
  const [wslUsers, setWslUsers] = useState<string[]>([])
  const [newWslUser, setNewWslUser] = useState('')
  const [refreshMsInput, setRefreshMsInput] = useState('5000')
  // 默认显示模式（打开会话时该会话没设 mode 就按它来）。'tui' | 'visual'，缺省 'visual'（内置）。
  const [defaultMode, setDefaultMode] = useState<'tui' | 'visual'>('visual')
  const [defaultModeInput, setDefaultModeInput] = useState<'tui' | 'visual'>('visual')
  // ClawdMochi 桌面状态灯：生效中的配置（来自应用设置）+ 设置弹窗里的输入/测试结果。
  const [mochi, setMochi] = useState<MochiCfg>({ enabled: false, url: '' })
  const [mochiOnInput, setMochiOnInput] = useState(false)
  const [mochiUrlInput, setMochiUrlInput] = useState('')
  // 测试连接的结果：ok=true 绿（含"连接中…"）/ false 红
  const [mochiTest, setMochiTest] = useState<{ ok: boolean; msg: string } | null>(null)
  // 外部接口（main/extapi.ts）开关 + 主进程报上来的端口 / 地址 / 当前令牌
  const [extapiInput, setExtapiInput] = useState(true)
  // 固定端口（'' = 每次启动随机）/ 固定令牌（'' = 每次启动随机）；保存前的校验错误
  const [extapiPortInput, setExtapiPortInput] = useState('')
  const [extapiTokenInput, setExtapiTokenInput] = useState('')
  const [extapiLanInput, setExtapiLanInput] = useState(false)
  const [extapiErr, setExtapiErr] = useState('')
  const [extapiCopied, setExtapiCopied] = useState('')
  const [extapiInfo, setExtapiInfo] = useState<ExtapiInfo | null>(null)
  // 设置弹窗里「外部接口 → 详情」的说明窗（盖在设置弹窗上面）
  const [showExtapiDoc, setShowExtapiDoc] = useState(false)
  const loadExtapiInfo = () =>
    api
      .extapiInfo()
      .then((r: ExtapiInfo) => setExtapiInfo(r))
      .catch(() => setExtapiInfo(null))
  // 设置弹窗每次打开都重读：服务可能中途重启过（端口 / 令牌跟着变）
  useEffect(() => {
    if (showSettings) loadExtapiInfo()
  }, [showSettings])
  const extapiCopy = (key: string, text: string) => {
    navigator.clipboard?.writeText(text).catch(() => {})
    setExtapiCopied(key)
    setTimeout(() => setExtapiCopied((k) => (k === key ? '' : k)), 1500)
  }
  const defaultModeRef = useRef<'tui' | 'visual'>('visual')
  useEffect(() => {
    defaultModeRef.current = defaultMode
  }, [defaultMode])

  // 当前选中会话的"显示模式"（终端 / 内置）。
  // 关键：与"终端是否挂载"解耦——§3.4 要求终端在切到内置后【保持挂载】（hidden）以保留
  // xterm scrollback，所以"挂载"≠"当前显示"。显示模式由 selection.mode 驱动（切换时更新），
  // 没设 mode 的会话（新会话 / 未持久化）回落应用默认模式。
  const currentIsTerminal = !!selection && (selection.mode ?? defaultModeRef.current) === 'tui'

  // Ctrl+` 切换当前会话模式（§3.4 / F9）。disabled 条件与 titlebar 一致：
  // SSH 禁终端 → 该会话上快捷键无效（WSL 内置已解禁，走远端 daemon）。
  const toggleMode = useCallback(() => {
    const sel = selectionRef.current
    if (!sel) return
    if (sel.host === 'ssh') return // 终端 tab disabled
    if (currentIsTerminal) void switchToBuiltin()
    else void switchToTerminal()
  }, [currentIsTerminal, switchToBuiltin, switchToTerminal])

  // 自动轮询：poll=true，死会话吃缓存（0 IO），只重读 live（jsonl 在写，会变）。
  // 签名去重：5s 轮询若工作区/会话元数据没变（死会话吃缓存、live 没动），就不 setWorkspaces，
  // 避免每 5s 无条件重渲 App+Sidebar+ChatView（新数组引用 → 整棵重渲）。数据没变时跳过是安全的：
  // 任何真实变化（新会话 / live 状态 / 标题 / mtime）都会改签名 → 正常更新。
  const wsSigRef = useRef<string>('')
  // WSL 目录读不到时的降级提示（侧栏横幅）。签名去重之前先取：列表没变时提示也可能变了
  // （比如 WSL 的共享刚坏掉 / 刚恢复）。
  const [wslIssue, setWslIssue] = useState<string | null>(null)
  const pullWslIssue = useCallback(async () => {
    const issue: string | null = await api.wslIssue()
    setWslIssue((prev) => (prev === issue ? prev : issue))
  }, [])
  const refresh = useCallback(async () => {
    const ws = await api.listWorkspaces(true)
    void pullWslIssue()
    const sig = JSON.stringify(ws)
    if (sig === wsSigRef.current) return
    wsSigRef.current = sig
    setWorkspaces(ws)
  }, [pullWslIssue])
  // 手动刷新 / 变更后：poll=false，全量重读并重建死会话缓存（rename/saveMeta 改了死会话的
  // sidecar，poll=true 会吃旧缓存，所以变更后的刷新必须走全量）。同步更新签名，让后续轮询
  // 以它为基线比较（否则轮询会拿旧签名比，多渲一次）。
  const refreshFull = useCallback(async () => {
    const ws = await api.listWorkspaces(false)
    void pullWslIssue()
    wsSigRef.current = JSON.stringify(ws)
    setWorkspaces(ws)
  }, [pullWslIssue])

  // 重启某会话的进程（settings 文件 / 额外参数变了才需要——它们只在 spawn 时读，
  // 改完不重启，活着的进程继续用老配置，用户会觉得"没生效"）。
  //   TUI：停 pty 再按新 settings 重起（ptyId 不变，<Terminal> 的 onPtyEvent 订阅
  //        按 ptyId 过滤，新 pty 的输出自动接上，无需重挂）。
  //   可视化：kill 旧进程（同步从 sessions 移除）再 startSessionIdle 重起（幂等）。
  // 调用方负责先确认（会中断正在进行的回合）。
  const restartSession = useCallback(
    async (sel: Selection, settingsPath?: string, extraArgs?: string[], fullPermissions?: boolean, maxBudgetUsd?: number) => {
      const fullPerm = fullPermissions ?? !!sel.fullPermissions
      const budget = maxBudgetUsd ?? sel.maxBudgetUsd
      const pid = ptyIdOf(sel)
      if (openTerminalRef.current[pid]) {
        // TUI：停 pty + 重起（ptyId 不变，Terminal 不重挂）
        api.ptyStop(pid)
        setOpenTerminal((prev) => (prev[pid] ? { ...prev, [pid]: { ...prev[pid], settingsPath, extraArgs } } : prev))
        void api.ptyStart(pid, sel.cwd, sel.sessionId || undefined, sel.host, extraArgs, settingsPath, sel.wslUser, fullPerm)
      } else {
        // 可视化：kill（同步移除）+ 重起 idle 进程
        if (sel.sessionId) {
          api.kill(sel.sessionId)
          void api
            .startSessionIdle({
              host: sel.host,
              cwd: sel.cwd,
              resumeId: sel.sessionId,
              extraArgs,
              settingsPath,
              wslUser: sel.wslUser,
              sshHost: sel.sshHost,
              fullPermissions: fullPerm,
              maxBudgetUsd: budget
            })
            .catch(() => {})
        }
        // 当前选中的会话：同步 selection + 重读历史（进程已换，旧实时流作废）
        const cur = selectionRef.current
        if (cur?.sessionId === sel.sessionId) {
          const next = { ...cur, settingsPath, extraArgs, fullPermissions: fullPerm, maxBudgetUsd: budget }
          setSelection(next)
          selectionRef.current = next
          const seq = beginHist(sel.sessionId)
          const hist = await api.readHistory(sel.wsDir, sel.sessionId, sel.host, sel.wslUser, tailOf(sel.sessionId), sel.sshHost)
          if (histCurrent(sel.sessionId, seq)) showHist(sel.sessionId, hist)
        }
      }
      refreshFull()
    },
    [refreshFull]
  )

  // 关闭全部：批量停掉所有 live 会话（可视化进程 + TUI pty），清空 openTerminal 与选中
  const closeAllSessions = useCallback(async () => {
    const live = workspacesRef.current.flatMap((ws) =>
      ws.sessions.filter((s) => s.live).map((s) => s.sessionId)
    )
    if (live.length === 0) return
    if (!(await confirm(`关闭全部 ${live.length} 个打开的会话？`))) return
    for (const id of live) {
      api.kill(id)
      api.ptyStopBySession(id)
    }
    setOpenTerminal({})
    setSelection(null)
    setMessages([])
    setStatus('idle')
    setBusy(false)
    setErrMsg('')
    refreshFull()
  }, [refreshFull])

  // 初始加载 + 按 refreshMs 轮询：让后台运行/退出的会话及时反映到绿圆（live 状态）。
  // 间隔来自应用设置（默认 5s），改设置后重设 interval。
  useEffect(() => {
    refresh()
    const t = setInterval(refresh, refreshMs)
    return () => clearInterval(t)
  }, [refresh, refreshMs])

  // 启动时读应用设置：轮询间隔 + WSL 监听用户 + 默认显示模式（回显到设置弹窗）。
  useEffect(() => {
    api
      .settingsGet()
      .then((s: { refreshMs: number; wslUsers: string[]; defaultMode?: 'tui' | 'visual'; mochi?: MochiCfg; extapi?: boolean; extapiPort?: number; extapiToken?: string; extapiLan?: boolean }) => {
      setRefreshMs(s.refreshMs)
      setRefreshMsInput(String(s.refreshMs))
      setWslUsers(s.wslUsers)
      const dm = s.defaultMode === 'tui' ? 'tui' : 'visual'
      setDefaultMode(dm)
      setDefaultModeInput(dm)
      const mo = s.mochi ?? { enabled: false, url: '' }
      setMochi(mo)
      setMochiOnInput(mo.enabled)
      setMochiUrlInput(mo.url)
      setExtapiInput(s.extapi !== false)
      setExtapiPortInput(s.extapiPort ? String(s.extapiPort) : '')
      setExtapiTokenInput(s.extapiToken ?? '')
      setExtapiLanInput(s.extapiLan === true)
      loadExtapiInfo()
    })
  }, [])

  // ClawdMochi 桌面状态灯：把打开的会话状态归并成一个设备事件（优先级见 shared/mochi.ts），
  // 变了才发（main 侧去重 + 1 秒超时，失败即丢，不影响会话）。
  // 口径跟侧边栏圆点一致：只看活着的会话（dotClass(live, state)）；还没进会话列表的
  // （刚新建、列表没刷到）按活着算。"点开看过"不用另判：切到会话时 completed/needs-confirm
  // 已被状态机清成 idle。没开 → 不发任何请求。
  // completed 带到达时间：done 只在 MOCHI_DONE_LINGER_MS 内有效，到期要重新归并一次
  // （mochiTick 只是用来触发这次重算），否则没点开的后台会话会把灯钉在 done。
  const [mochiTick, setMochiTick] = useState(0)
  const mochiInputs = useMemo(() => {
    const liveOf = new Map<string, boolean>()
    for (const ws of workspaces) for (const s of ws.sessions) liveOf.set(s.sessionId, s.live)
    void mochiTick
    return Object.entries(sessionState)
      .filter(([id]) => liveOf.get(id) !== false)
      .map(([id, st]) => ({ state: st, at: stateAtRef.current[id] }))
  }, [workspaces, sessionState, mochiTick])
  const mochiEvent = useMemo(() => mochiEventOf(mochiInputs, Date.now()), [mochiInputs])
  useEffect(() => {
    if (mochiEvent !== 'done') return
    // 最新的那个 completed 过期的时刻再归并一次
    const latest = Math.max(-Infinity, ...mochiInputs.filter((x) => x.state === 'completed').map((x) => x.at ?? -Infinity))
    const t = setTimeout(() => setMochiTick((n) => n + 1), Math.max(0, latest + MOCHI_DONE_LINGER_MS - Date.now()) + 50)
    return () => clearTimeout(t)
  }, [mochiEvent, mochiInputs])
  useEffect(() => {
    if (!mochi.enabled) return
    api.mochiEvent(mochiEvent).catch(() => {})
  }, [mochiEvent, mochi])

  // 应用更新（DESIGN-UPDATE.md §5）：挂载即取一次，之后由 main 推送。
  // updateGet 兼作"新版存活信号"——自更新后的验证实例里，这次调用让应用器知道新版能跑。
  const [update, setUpdate] = useState<UpdateState | null>(null)
  const updateMounted = useRef(false)
  useEffect(() => {
    if (!api.updateGet) return
    api.updateGet().then((s: UpdateState | undefined) => {
      if (s) setUpdate(s)
    })
    const off = api.onUpdateState((s: UpdateState) => setUpdate(s))
    return () => {
      off()
    }
  }, [])
  // 阶段变化 → toast。首次加载（上次退出时更新的结果）只报 成功/回滚；每个 (阶段, 版本) 只报一次。
  const updateToastKey = useRef('')
  useEffect(() => {
    const s = update
    if (!s || !s.enabled) return
    const first = !updateMounted.current
    updateMounted.current = true
    const ph = s.phase
    const want =
      ph === 'done' || ph === 'rolledback' || ph === 'ready' || ph === 'manual' || (ph === 'available' && (!first || !s.autoDownload || !!s.error))
    if (!want) return
    const key = `${ph}:${s.version ?? ''}`
    if (updateToastKey.current === key) return
    updateToastKey.current = key
    const toast = (msg: string, ms: number) => {
      setToast(msg)
      setTimeout(() => setToast(''), ms)
    }
    if (ph === 'ready') toast(`新版本 ${s.version} 已下载，退出应用时自动安装（设置 → 应用更新 可立即重启）`, 8000)
    else if (ph === 'done') toast(`已更新到 ${s.currentVersion}`, 6000)
    else if (ph === 'rolledback') toast(`更新失败：${s.error ?? '新版本启动失败，已回滚'}`, 10000)
    else if (ph === 'manual')
      toast(
        s.tooOld ? `当前版本过低，不能在线更新到 ${s.version}，请下载安装包手动安装（设置 → 应用更新）` : `发现新版本 ${s.version}，需要手动下载安装包（设置 → 应用更新）`,
        8000
      )
    else if (ph === 'available') toast(`发现新版本 ${s.version}${s.error ? ` · ${s.error}` : '（自动下载已关闭，可到 设置 → 应用更新 下载）'}`, 8000)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [update])

  // 新会话 TUI 回填：onNewSession 已同步快照该 cwd 下已有 session id；之后每次 workspaces 更新，
  // 若该 cwd 出现快照外的新 id → 采纳（回填 selection + openTerminal 的 sessionId，ptyAdopt 点亮绿圆，
  // saveMeta 存 extraArgs）。信任目录提示只是让 id 晚出现，轮询对这段延迟健壮。
  const newSnapshotRef = useRef<Set<string> | null>(null)
  useEffect(() => {
    const tok = newTokRef.current
    if (!tok) return
    const sel = selectionRef.current
    if (!sel || sel.sessionId || sel.ptyId !== `tui-new-${tok}`) return
    const snap = newSnapshotRef.current
    if (!snap) return
    const ws = workspacesRef.current.find((w) => w.cwd === sel.cwd && w.host === sel.host)
    if (!ws) return
    const fresh = ws.sessions.find((s) => !snap.has(s.sessionId))
    if (!fresh) return
    // 采纳：回填真实 id
    const realId = fresh.sessionId
    const wsDir = ws.dir
    api.ptyAdopt(`tui-new-${tok}`, realId)
    setSelection((p) => (p && p.ptyId === `tui-new-${tok}` ? { ...p, sessionId: realId, wsDir } : p))
    setOpenTerminal((prev) => {
      const cur = prev[`tui-new-${tok}`]
      if (!cur) return prev
      return { ...prev, [`tui-new-${tok}`]: { ...cur, sessionId: realId, wsDir } }
    })
    // 存 extraArgs + settingsPath + fullPermissions + maxBudgetUsd 到 sidecar（下次开启带上）。
    // mode 同理：新建后、id 回填前点过"内置"的会话也要把 visual 落盘，否则重开变回终端。
    const wantVisual = sel.mode === 'visual'
    if (wantVisual || sel.extraArgs?.length || sel.settingsPath || sel.fullPermissions || sel.maxBudgetUsd) {
      api.saveMeta(
        wsDir,
        realId,
        {
          ...(wantVisual ? { mode: 'visual' } : {}),
          ...(sel.extraArgs?.length ? { extraArgs: sel.extraArgs } : {}),
          ...(sel.settingsPath ? { settingsPath: sel.settingsPath } : {}),
          ...(sel.fullPermissions ? { fullPermissions: true } : {}),
          ...(sel.maxBudgetUsd ? { maxBudgetUsd: sel.maxBudgetUsd } : {})
        },
        sel.host,
        sel.wslUser,
        sel.sshHost
      )
    }
    newSnapshotRef.current = null
    setNewTok('')
    setTrustHint(false)
  }, [workspaces])

  const openSession = useCallback(
    async (sel: {
      wsDir: string
      cwd: string
      sessionId: string
      title: string
      host: HostKind
      wslUser?: string
      sshHost?: string
      extraArgs?: string[]
      settingsPath?: string
      fullPermissions?: boolean
      maxBudgetUsd?: number
      mode?: 'tui' | 'visual'
    }) => {
      // 多会话并发：切走不停上一个会话的进程。不同会话各写各的 jsonl，互不冲突。
      const host = sel.host
      // WSL 内置已解禁（远端 daemon，DESIGN-REMOTE batch C）；SSH 内置同路（batch D，终端不支持）。
      // 协作组「全部打开」会在后台把成员按内置模式起起来（只有内置进程收得到协作消息）。
      // 终端模式的会话被它起了之后再点开：跟着活着的内置进程走（显示内置视图），
      // 不去挂终端 —— 同一会话 内置/终端 互斥，挂终端就得先杀掉它。保存的显示模式不改，
      // 进程关掉后再点开照旧回终端。
      const wantTui = host !== 'ssh' && (sel.mode ?? defaultModeRef.current) === 'tui'
      const followSdk = wantTui && !!sel.sessionId && aliveRef.current.has(sel.sessionId)
      const effectiveMode: 'tui' | 'visual' = host === 'ssh' || followSdk ? 'visual' : wantTui ? 'tui' : 'visual'
      // mode 落到 selection 上 → 驱动 currentIsTerminal（显示模式）。
      setSelection({ ...sel, host, mode: effectiveMode })
      // busy 是视图级全局态，切会话必须按目标会话重 derive：上个会话生成中的 busy
      // 不能带过来（来源会话的 idle 事件会因 sid 守卫被丢弃，过来就永远清不掉）；
      // 反之切到生成中的会话要立即亮"停止"。
      const st = sessStateRef.current[sel.sessionId]
      const generating = st === 'running' || st === 'needs-confirm'
      setBusy(generating)
      setErrMsg('')
      setPreparing(null)
      setConnNotice(sel.sessionId ? (connNoticeRef.current[sel.sessionId] ?? null) : null)
      // 打开模式 = effectiveMode。终端：非 SSH 且有 sessionId 的会话，进终端
      // （<Terminal> 挂载时幂等起 pty --resume）。内置：读历史；SSH 会话终端不支持 → 只读内置。
      const wantTerminal = effectiveMode === 'tui'
      if (wantTerminal && host !== 'ssh' && sel.sessionId) {
        setOpenTerminal((prev) => (prev[ptyIdOf(sel)] ? prev : { ...prev, [ptyIdOf(sel)]: sel }))
        // 清掉上一个会话的残留消息/流气泡（终端视图不显示消息区，但别让旧状态漏到任何后续路径）
        setMessages([])
        shownSidRef.current = ''
        setHistLoading(false)
        setStream(null)
        setStatus('running')
        return
      }
      setStatus(generating ? 'running' : 'idle')
      // P2.4：重开的内置会话立即 idle 起进程（priming /model）→ init 回填 settings →
      // 状态栏三切换器/用量环打开即显示（幂等：活着就不重起）。失败给提示（不置 error），
      // 首条 send 仍可走 startSession 兜底。
      // 关键顺序：先起 idle 再 await readHistory。远端（WSL/SSH）冷启动时 startSessionIdle
      // 会触发连接准备（首装几十秒），trackIdle 立起"正在准备"横幅（prepOwnerRef 就位，
      // remote-progress 事件才显示）。若先 await readHistory，冷 SSH 会静默卡住——
      // session:history 没包 withRemoteProgress，横幅立不起来。start() 幂等，两个调用
      // 等的是同一次连接准备，不重复起 daemon。
      if (sel.sessionId) {
        const p = api.startSessionIdle({
          host,
          cwd: sel.cwd,
          resumeId: sel.sessionId,
          extraArgs: sel.extraArgs,
          settingsPath: sel.settingsPath,
          wslUser: sel.wslUser,
          sshHost: sel.sshHost,
          fullPermissions: sel.fullPermissions,
          maxBudgetUsd: sel.maxBudgetUsd
        }) as Promise<string>
        if (host === 'windows') {
          void p.catch(() => {})
        } else {
          void trackIdle(p, false, () => selectionRef.current?.sessionId === sel.sessionId).catch(() => {})
        }
      }
      // 切到了另一个会话（消息区里还是上一个的）：读历史要等（大会话 / 远端），以前上一个会话的
      // 内容一直挂到这个会话读完才换，看着像没切过去。先撤下、显示「正在加载」。
      const shown = shownSidRef.current === sel.sessionId
      if (!shown) {
        setMessages([])
        shownSidRef.current = ''
        setHistLoading(true)
      }
      // 点的就是当前显示着、进程还活着的会话：live 列表已是最新，不重读（见 aliveRef）。
      // 被杀过的会话点开 = 重启进程，仍走重读（jsonl 里有上一条命的"已停止"等尾巴）。
      if (shown && selectionRef.current?.sessionId === sel.sessionId && aliveRef.current.has(sel.sessionId)) {
        setHistLoading(false)
        return
      }
      const seq = beginHist(sel.sessionId)
      let hist: ChatMessage[]
      try {
        hist = await api.readHistory(sel.wsDir, sel.sessionId, host, sel.wslUser, tailOf(sel.sessionId), sel.sshHost)
      } catch {
        hist = [] // 读失败（远端没连上等）：空着，不影响切换
      }
      // 读的期间又切走了：这份是旧会话的，不覆盖
      if (!histCurrent(sel.sessionId, seq)) return
      shownSidRef.current = sel.sessionId
      setHistLoading(false)
      showHist(sel.sessionId, hist, (h) => withPeerBacklog(sel.sessionId, h))
    },
    [beginHist, histCurrent]
  )

  // 实时事件接线（只建一次）
  useEffect(() => {
    const off = api.onEvent((ev: LiveEvent) => {
      // 远端连接准备进度（没有 sessionId：只发给正在等这条连接的 start/startIdle 发起方）。
      // done 之后会话 init 还要一两秒，横幅换成"启动会话"，等 promise 落定才收。
      if (ev.type === 'remote-progress') {
        // 只有当前选中的还是发起这次准备的那条会话才更新横幅（切走了就当没看见）。
        // 注意不传 id：isCurrent(id) 的语义是"这个 id 是不是当前选中的"，把当前选中的 id 传进去恒真。
        const owner = prepOwnerRef.current
        if (!owner || !owner()) return
        const progress = ev.progress
        setPreparing((prev) => {
          if (progress.stage === 'done') return prev ? { ...prev, progress: { stage: 'launch', label: '启动会话' } } : null
          return { since: prev?.since ?? Date.now(), progress }
        })
        return
      }
      // state 事件是"每会话"的（驱动侧边栏圆点），跟"当前选中谁"无关 ——
      // 后台会话也要更新它的圆点（否则"需要确认"的蓝圆在没选中的会话上永远不亮）。
      // 所以 state 先于"是否选中会话"的守卫处理，无条件应用。
      if (ev.type === 'state') {
        sessStateRef.current = { ...sessStateRef.current, [ev.sessionId]: ev.state }
        stateAtRef.current[ev.sessionId] = Date.now() // 状态灯：done 的有效期从这里算
        setSessionState((prev) => ({ ...prev, [ev.sessionId]: ev.state }))
        return
      }
      // 权限卡片（内置模式）：按会话分桶，后台会话也存（切过去卡片还在，E4）。
      // 在"是否选中"守卫之前处理，跟 state 一样无条件应用。
      if (ev.type === 'permission') {
        if (autoAnswerRef.current[ev.sessionId]) {
          if (ev.request.toolName === 'AskUserQuestion') {
            if (autoAnswerAsk(ev.sessionId, ev.request)) return
          } else {
            // 权限类请求（含完全放行模式下仍会拦的安全确认）：当场放行，不弹卡
            void api
              .permRespond({
                sessionId: ev.sessionId,
                toolUseID: ev.request.toolUseID,
                behavior: 'allow',
                updatedInput: ev.request.input as Record<string, unknown>
              })
              .catch(() => {})
            return
          }
        }
        putPendingPerm(ev.sessionId, ev.request)
        return
      }
      if (ev.type === 'permission-resolved') {
        dropPendingPerm(ev.sessionId)
        return
      }
      // P3 后台任务面板：REPLACE 语义，按会话分桶（后台会话也存，切过去面板还在）。
      // 空数组 = 无后台任务（面板收起）。
      if (ev.type === 'background-tasks') {
        setBgTasksMap((prev) => ({ ...prev, [ev.sessionId]: ev.tasks }))
        return
      }
      // 远端连接状态（仅主进程发）：reconnecting → 横幅"连接已断开，正在重连（n/max）…"并禁发；
      // reconnected → 会话已在远端重新拉起（idle），收横幅；failed → 重试耗尽，红条提示（随后 stopped）。
      if (ev.type === 'conn') {
        const cur = selectionRef.current
        const isCur = !!cur && (cur.sessionId ? cur.sessionId === ev.sessionId : false)
        if (ev.state === 'reconnecting') {
          connNoticeRef.current[ev.sessionId] = ev.message
          if (isCur) setConnNotice(ev.message)
        } else {
          delete connNoticeRef.current[ev.sessionId]
          if (isCur) setConnNotice(null)
        }
        if (isCur) {
          if (ev.state === 'reconnected') {
            setBusy(false)
            setStream(null)
          } else if (ev.state === 'failed') {
            setErrMsg(ev.message)
            setBusy(false)
            setStream(null)
          }
        }
        // 承载断了 = daemon 进程没了，挂着的权限卡 / 提问卡的 resolver 跟着没了（CLI 已把那一轮
        // 作废，jsonl 里落了 "rejected + [Request interrupted by user for tool use]"）。
        // 不摘卡就是一张死卡：点"允许/提交"无人应答（2026-11-26 用户实测：两问的提问卡挂了一夜）。
        // 重连成功与否都摘：后台会话也摘（切过去不该再看到它）；当前会话给出原因。
        const dead = pendingPermsRef.current[ev.sessionId]
        if (dead && dropPendingPerm(ev.sessionId) && isCur) {
          setErrMsg(deadPermNotice(dead, ev.state === 'failed' ? '连接断开且重试失败。' : ev.state === 'reconnecting' ? '连接断开。' : '连接中断后已恢复。'))
        }
        // 重连成功：会话在远端是重新拉起的，掉线前那一轮的尾巴（被拒的 tool_result、"已停止"标记）
        // 只在 jsonl 里、没经过事件流 → 重读一次历史，让视图与 jsonl 一致（只对当前选中的会话）。
        if (ev.state === 'reconnected' && isCur) {
          const c = selectionRef.current
          if (c) {
            api
              .readHistory(c.wsDir, ev.sessionId, c.host, c.wslUser, tailOf(ev.sessionId), c.sshHost)
              .then((h: ChatMessage[]) => {
                if (selectionRef.current?.sessionId === ev.sessionId) {
                  shownSidRef.current = ev.sessionId
                  setHistLoading(false)
                  showHist(ev.sessionId, h)
                }
              })
              .catch(() => {})
          }
        }
        // 远端掉线：正在跑的那一轮丢了，重连后会话是重新拉起的 → 排队消息不自动发
        if (ev.state !== 'reconnected') setHold(ev.sessionId, true)
        return
      }
      // ---- 消息排队（每会话，先于"是否选中"守卫：后台会话的队列也要推进）----
      // 被停止的那一轮（result 标 interrupted）/ 出错的 result：不自动发
      if (ev.type === 'event' && ev.event.kind === 'result' && (ev.event.interrupted || ev.event.isError || ev.event.subtype?.startsWith('error'))) {
        setHold(ev.sessionId, true)
      }
      // 出错（query 抛错 / 重连恢复失败等）：队列保留并暂停，不自动发
      if (ev.type === 'error') {
        erroredRef.current.add(ev.sessionId)
        setHold(ev.sessionId, true)
        if (collabTrackedRef.current.has(ev.sessionId)) collabOpenFailRef.current.set(ev.sessionId, ev.message)
      }
      if (ev.type === 'status') {
        if (ev.status === 'stopped') {
          aliveRef.current.delete(ev.sessionId)
          collabOpenOkRef.current.delete(ev.sessionId)
        } else aliveRef.current.add(ev.sessionId)
        if (ev.status === 'idle') {
          erroredRef.current.delete(ev.sessionId)
          const rw = rewindWaitRef.current
          if (rw && rw.sessionId === ev.sessionId) {
            rewindWaitRef.current = null
            if (selectionRef.current?.sessionId === ev.sessionId) setErrMsg((e) => (e === rw.text ? '' : e))
          }
          fireQueue(ev.sessionId)
        } else if (ev.status === 'error') {
          erroredRef.current.add(ev.sessionId)
          setHold(ev.sessionId, true)
        } else if (ev.status === 'stopped') {
          // 进程因出错而退出（error 之后紧跟 stopped）：队列留着并暂停，用户点「发送」重新拉起会话续跑；
          // 用户主动杀会话：队列没意义了，清掉
          if (erroredRef.current.delete(ev.sessionId)) setHold(ev.sessionId, true)
          else {
            updQueue(ev.sessionId, () => [])
            setHold(ev.sessionId, false)
          }
        }
      }
      // P2 settings 事件（模型/权限/思考强度变化）：按会话分桶，后台会话也同步。
      if (ev.type === 'settings') {
        setSettingsMap((prev) => ({ ...prev, [ev.sessionId]: ev.settings }))
        aliveRef.current.add(ev.sessionId)
        collabOpenOkRef.current.add(ev.sessionId)
        // 用量环补拉：settings 事件 = 会话已 live（init 到达、s.q 就绪）。
        // 打开会话时 useEffect 那次 getContextUsage 早于 startSessionIdle 完成 → null；
        // 这里补拉一次（仅当前选中会话，ctxUsage 只存当前会话）。
        const cur = selectionRef.current
        if (cur && cur.sessionId === ev.sessionId && isBuiltinLive(cur)) {
          void api
            .getContextUsage(ev.sessionId)
            .then((u: ContextUsage | null) => setCtxUsage(u))
            .catch(() => {})
        }
        return
      }
      // P2 Side Chat：旁聊会话的事件路由到旁聊自己的状态（不走主视图），前台选中无关。
      // 必须在主视图 partial/subagent 处理之前 —— 否则旁聊的流式增量会漏进主视图气泡。
      const sc = sideChatRef.current
      if (sc && sc.sessionId && ev.sessionId === sc.sessionId) {
        if (ev.type === 'event') {
          setSideMessages((prev) => [...prev, ev.event])
          // 完整消息到达 → 清旁聊流式气泡（真实消息替换，无跳变）
          setSideStream(null)
        } else if (ev.type === 'status') {
          setSideStatus(ev.status)
          if (ev.status === 'idle') {
            setSideBusy(false)
            setSideStream(null)
          } else if (ev.status === 'running') setSideBusy(true)
        } else if (ev.type === 'error') {
          setSideStatus('error')
          setSideBusy(false)
          setSideStream(null)
          setSideErrMsg(ev.message)
        } else if (ev.type === 'partial') {
          setSideStream((prev) => ({
            text: ev.text ?? prev?.text ?? '',
            thinking: ev.thinking ?? prev?.thinking ?? ''
          }))
        }
        // subagent-delta / subagent-end：旁聊不显示子代理运行日志，直接吞掉。
        return
      }
      // P2B③：子代理内流增量 → 运行日志（尾部 ~4KB）。
      // 按 toolUseId 分桶、与选中会话无关：切走再切回日志仍完整，故放在选中守卫之前。
      if (ev.type === 'subagent-delta') {
        setSubagentLog((prev) => {
          const cur = (prev[ev.toolUseId] ?? '') + (ev.text ?? '')
          return { ...prev, [ev.toolUseId]: cur.length > 4096 ? cur.slice(-4096) : cur }
        })
        return
      }
      if (ev.type === 'subagent-end') {
        // 子代理完成：清运行日志（完成态卡用 structuredResult 的最终报告，日志作补充已足够）
        setSubagentLog((prev) => {
          if (!(ev.toolUseId in prev)) return prev
          const n = { ...prev }
          delete n[ev.toolUseId]
          return n
        })
        return
      }
      // 会话被杀（stopped）→ 清它的权限卡片（兜底 deny 已在 main 侧生效，E5）。
      if (ev.type === 'status' && ev.status === 'stopped') {
        // 会话停了，重连提示一并收（重连耗尽路径：先 conn failed 再 stopped）
        delete connNoticeRef.current[ev.sessionId]
        if (selectionRef.current?.sessionId === ev.sessionId) setConnNotice(null)
        setPendingPerms((prev) => {
          if (!(ev.sessionId in prev)) return prev
          const n = { ...prev }
          delete n[ev.sessionId]
          return n
        })
      }
      const sel = selectionRef.current
      if (!sel) return
      // 新会话：sessionId 还没回填（空），采纳第一个带真实 id 的事件
      let curId = sel.sessionId
      if (!curId && ev.sessionId) {
        // 只采纳"从没见过"的事件来源。A 在后台跑时新建 B，空窗期里 A 的事件会先到 ——
        // 认成 B 的 id 后 B 永久串到 A，且 init 回填的 selectionRef===selObj 判断也随之失效。
        if (foreignIdsRef.current.has(ev.sessionId)) {
          return
        }
        curId = ev.sessionId
        selectionRef.current = { ...sel, sessionId: curId }
        setSelection((p) => (p ? { ...p, sessionId: curId } : p))
        // 新会话 id 回填：排队期间挂在 'new:' 键下的消息挪到真 id 名下
        rekeyQueue(queueKeyOf(sel), curId)
      }
      if (ev.sessionId !== curId) {
        // 非选中会话的事件：记下它的 id（它属于"别人"，以后不能被新会话采纳）
        if (ev.sessionId) foreignIdsRef.current.add(ev.sessionId)
        // cc2desk 侧入站气泡（协作组通知 / 中继）：这个会话没选中，事件只能丢；但切过去时
        // 重读的历史可能还没这一行（CLI 写 jsonl 有延迟）→ 先攒着，openSession 读完历史再补（见 peerBacklogRef）
        if (ev.sessionId && ev.type === 'event' && ev.event.kind === 'user' && ev.event.peerFrom) {
          const b = peerBacklogRef.current.get(ev.sessionId) ?? []
          if (b.length < 50) b.push(ev.event)
          peerBacklogRef.current.set(ev.sessionId, b)
        }
        return
      }
      // P2B①：主循环流式增量 → 流式气泡。必须在选中守卫之后：partial 是按会话发的，
      // 不过滤的话后台会话 A 的思考/正文会流进当前显示的 B 的气泡（串台）。
      // partial 是累积快照而非增量，切走期间丢掉的会在切回后的下一帧（~60ms）补全，无损。
      if (ev.type === 'partial') {
        setStream((prev) => ({
          text: ev.text ?? prev?.text ?? '',
          thinking: ev.thinking ?? prev?.thinking ?? ''
        }))
        setRetryHint(null)
        return
      }
      // 模型后端报错、CLI 自动重试中：显示提示（选中守卫之后，同 partial）
      if (ev.type === 'retry') {
        setRetryHint({ attempt: ev.attempt, maxRetries: ev.maxRetries, delayMs: ev.delayMs, status: ev.status, message: ev.message })
        return
      }
      if (ev.type === 'event') {
        setMessages((prev) => [...prev, ev.event])
        // P2B①：完整 assistant 消息到达 → 清流式气泡（真实消息替换，无跳变）
        if (ev.event.kind === 'assistant') setStream(null)
        // 重试成功（有输出了）或本轮收尾 → 提示撤掉
        if (ev.event.kind === 'assistant' || ev.event.kind === 'result') setRetryHint(null)
      } else if (ev.type === 'status') {
        setStatus(ev.status)
        // 不是本视图发起的回合（peer 中继 / 协作组通知把空闲会话叫起来了、或刚点开就有人在跑）：
        // main 报 running 时视图还是 idle → 立刻亮"停止"，否则这一轮在没有停止按钮的"空闲"下跑完
        if (ev.status === 'running' || ev.status === 'waiting-permission') setBusy(true)
        if (ev.status === 'stopped') {
          // 会话被杀（侧栏杀进程等）：不会再有 idle 了，busy 在这里复位
          setBusy(false)
          setStream(null)
          setRetryHint(null)
        }
        if (ev.status === 'idle') {
          setBusy(false)
          setStream(null)
          setRetryHint(null)
          // P2 用量环刷新：每轮结束拉一次（克制 count_tokens 流量；失败保持上次值）
          void api
            .getContextUsage(curId)
            .then((u: ContextUsage | null) => setCtxUsage(u))
            .catch(() => {})
        }
      } else if (ev.type === 'error') {
        setStatus('error')
        setBusy(false)
        setStream(null)
        setRetryHint(null)
        // 会话没建起来（还没有 id）的报错：翻成"原因 + 办法"。引擎的原话可能是
        // SDK 的 "native binary … failed to launch" 这类会把人带偏的说法。
        // stage: 'start' = 点开已有会话时的"即起"进程在 init 之前就退了：id 是真实的，同样要翻。
        setErrMsg(!ev.sessionId || ev.sessionId === 'pending' || ev.stage === 'start' ? startFailMsg(ev.message) : ev.message)
      }
    })
    return off
  }, [])

  // 前台跟踪：选中会话变化时告诉 main（驱动状态机"已读"：切到某会话 → 清它的未读）
  useEffect(() => {
    api.setForeground(selection?.sessionId ?? null)
  }, [selection?.sessionId])

  // P2B①：切会话清流式气泡（避免上个会话的流式文本串到新会话）。
  useEffect(() => {
    setStream(null)
    setRetryHint(null)
    // 刚切走的会话从现在起是"别人"：它的事件不能再被空 id 的新会话采纳
    const prev = prevSelIdRef.current
    if (prev && prev !== selection?.sessionId) foreignIdsRef.current.add(prev)
    prevSelIdRef.current = selection?.sessionId ?? ''
  }, [selection?.sessionId])

  // P2：切会话时拉一次 settings（状态栏三切换器）+ 上下文用量（环）。
  // 内置 live 会话（windows 本地 + wsl/ssh 远端 daemon）有值；TUI/历史/已关返回 null → 状态栏/环隐藏。
  // 用量每轮结束（status→idle）另有刷新，这里只管切换时刻。
  useEffect(() => {
    const sel = selection
    setCtxUsage(null)
    if (!isBuiltinLive(sel)) return
    let cancelled = false
    api
      .getSessionSettings(sel.sessionId)
      .then((s: SessionSettings | null) => {
        if (cancelled || !s) return
        setSettingsMap((prev) => ({ ...prev, [sel.sessionId]: s }))
      })
      .catch(() => {})
    api
      .getContextUsage(sel.sessionId)
      .then((u: ContextUsage | null) => {
        if (!cancelled) setCtxUsage(u)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection?.sessionId])

  // 文件查看器全屏：Esc 退出（宽度不存，退出恢复原宽）
  useEffect(() => {
    if (!viewerFullscreen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setViewerFullscreen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [viewerFullscreen])

  // Ctrl+` 切换当前会话模式（§3.4 / F9）。在输入框/编辑器里打字时不触发（避免误切）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || (e.key !== '`' && e.code !== 'Backquote')) return
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      e.preventDefault()
      toggleMode()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [toggleMode])

  // WSL 回调走文件兜底时弹提示（不静默）
  useEffect(() => {
    const off = api.onFallback((msg: string) => {
      setToast(msg)
      setTimeout(() => setToast(''), 6000)
    })
    return off
  }, [])

  // 点系统通知 → 切到该会话（从 workspaces 里查它的元信息，走 openSession）
  useEffect(() => {
    const off = api.onNotifyClick((sessionId: string) => {
      const ws = workspacesRef.current.find((w) => w.sessions.some((s) => s.sessionId === sessionId))
      const s = ws?.sessions.find((x) => x.sessionId === sessionId)
      if (!ws || !s) return
      openSession({
        wsDir: ws.dir,
        cwd: ws.cwd,
        sessionId: s.sessionId,
        title: s.title,
        host: s.host,
        wslUser: s.wslUser,
        extraArgs: s.extraArgs,
        settingsPath: s.settingsPath,
        fullPermissions: s.fullPermissions,
        maxBudgetUsd: s.maxBudgetUsd,
        mode: s.mode
      })
    })
    return off
  }, [openSession])

  // 新建会话：按应用默认模式开。
  //   终端（默认）：起一个无 resume 的交互 claude，轮询 projects 回填真实 session id。
  //     新会话没有 id，用 tok 当稳定身份（ptyId = tui-new-<tok>），回填后 ptyId 不变。
  //   内置：不起 pty，等首条消息才起进程（send → startSession 回填 id）。
  //   WSL 内置已解禁（远端 daemon）：与 Windows 同路径，仅 idle 启动多一步远端连接。
  const onNewSession = useCallback(
    (cwd: string, host: HostKind, extraArgs?: string[], settingsPath?: string, wslUser?: string, fullPermissions?: boolean, maxBudgetUsd?: number, sshHost?: string, pfWarnings?: string[]) => {
      setShowNew(false)
      setNewInDir(null)
      setStartNotes(null)
      // 新会话不可能在生成：清掉上个视图残留的 busy（别的会话生成中新建会话，busy
      // 不清会带着"停止"按钮和思考气泡过来，且来源会话 idle 事件被 sid 守卫丢弃后卡死）
      setBusy(false)
      // 新会话不显示任何历史：上一个会话的历史若还在读（点了新建），别把「正在加载」带过来
      shownSidRef.current = ''
      setHistLoading(false)
      if (host === 'ssh') {
        // SSH 无终端驱动：固定内置。与 Windows/WSL 可视化新建同构（idle 起进程 →
        // init 回填 id），仅远端连接多一步（主进程 remote.ts 按 sshHost 选主机）。
        const selObj: Selection = { wsDir: '', cwd, sessionId: '', title: '新会话', host, extraArgs, settingsPath, wslUser: wslUser || undefined, sshHost, fullPermissions, maxBudgetUsd, mode: 'visual' }
        setSelection(selObj)
        selectionRef.current = selObj
        setMessages([])
        setStatus('idle')
        setErrMsg('')
        setPreparing({ since: Date.now(), progress: PREPARING0 })
        const p = api.startSessionIdle({ host, cwd, extraArgs, settingsPath, wslUser: wslUser || undefined, sshHost, fullPermissions, maxBudgetUsd }) as Promise<string>
        newIdleRef.current = p
        void p
          .then((id: string) => {
            newIdleRef.current = null
            if (selectionRef.current === selObj && !selObj.sessionId) {
              // wsDir 一并回填：之前恒为空串，之后切模式 / 改会话设置时的 saveMeta 会写到
              // projects 根目录（不存在的位置），sidecar 实际没落盘。
              const upd = { ...selObj, sessionId: id, wsDir: cwd.replace(/[^a-zA-Z0-9]/g, '-') }
              selectionRef.current = upd
              adoptDraft(id)
              setSelection(upd)
            }
            // 与 Windows/WSL 可视化新建对齐：持久化额外参数 / settings / 全权限 / 预算到 sidecar。
            // mode 一并落（见下方可视化新建的说明）。
            {
              api.saveMeta(
                cwd.replace(/[^a-zA-Z0-9]/g, '-'),
                id,
                {
                  mode: 'visual',
                  ...(selObj.extraArgs?.length ? { extraArgs: selObj.extraArgs } : {}),
                  ...(selObj.settingsPath ? { settingsPath: selObj.settingsPath } : {}),
                  ...(selObj.fullPermissions ? { fullPermissions: true } : {}),
                  ...(selObj.maxBudgetUsd ? { maxBudgetUsd: selObj.maxBudgetUsd } : {})
                },
                selObj.host,
                selObj.wslUser,
                selObj.sshHost
              )
            }
          })
          .catch(() => {
            newIdleRef.current = null
          })
        trackIdle(p, true, isNewSel(selObj))
        return
      }
      // 默认可视化：不起 pty。P2.4：Windows / WSL 立即 idle 起进程（priming /model，
      // 零 API 成本、不落 jsonl）→ init 回填 id + settings → 状态栏/用量球打开即显示。
      // （WSL 走远端 daemon，主进程 remote.ts 透明转发。）
      if (defaultModeRef.current === 'visual') {
        const selObj: Selection = { wsDir: '', cwd, sessionId: '', title: '新会话', host, extraArgs, settingsPath, wslUser: wslUser || undefined, fullPermissions, maxBudgetUsd, mode: 'visual' }
        setSelection(selObj)
        selectionRef.current = selObj
        setMessages([])
        setStatus('idle')
        setErrMsg('')
        setPreparing(null)
        if (host === 'windows' || host === 'wsl') {
          const p = api.startSessionIdle({ host, cwd, extraArgs, settingsPath, wslUser: wslUser || undefined, fullPermissions, maxBudgetUsd }) as Promise<string>
          newIdleRef.current = p
          void p
            .then((id: string) => {
              newIdleRef.current = null
              // init 回填真实 id（仅当选中的还是这个新会话时更新）。wsDir 一并回填：
              // 之前恒为空串，之后切模式 / 改会话设置时的 saveMeta 会写到 projects 根目录。
              if (selectionRef.current === selObj && !selObj.sessionId) {
                const upd = { ...selObj, sessionId: id, wsDir: cwd.replace(/[^a-zA-Z0-9]/g, '-') }
                selectionRef.current = upd
                adoptDraft(id)
                setSelection(upd)
              }
              // 持久化 extraArgs + settingsPath + fullPermissions + maxBudgetUsd 到 sidecar（下次开启带上）。
              // 与 TUI 新建路径（ptyAdopt 后 saveMeta）对齐：可视化新建此前漏存，重开会话会丢预算/全权限。
              // mode 也落：内置里建的会话记成"内置"。id 在这里就回填了，首条消息那条兜底（要求还没有 id）
              // 走不到，以前这种会话从来不存 mode —— 应用默认模式之后改成终端时，它们重开就进终端。
              {
                const wsDir = cwd.replace(/[^a-zA-Z0-9]/g, '-')
                api.saveMeta(
                  wsDir,
                  id,
                  {
                    mode: 'visual',
                    ...(selObj.extraArgs?.length ? { extraArgs: selObj.extraArgs } : {}),
                    ...(selObj.settingsPath ? { settingsPath: selObj.settingsPath } : {}),
                    ...(selObj.fullPermissions ? { fullPermissions: true } : {}),
                    ...(selObj.maxBudgetUsd ? { maxBudgetUsd: selObj.maxBudgetUsd } : {})
                  },
                  selObj.host,
                  selObj.wslUser,
                  selObj.sshHost
                )
              }
            })
            .catch(() => {
              newIdleRef.current = null
            })
          if (host === 'wsl') trackIdle(p, true, isNewSel(selObj))
          else
            // Windows 内置：以前失败被整个吞掉（要等到发第一条消息才报错，且是原始报错）。
            // 现在起不来就当场红条 + 置 error。
            void p.catch((e: unknown) => {
              if (!isNewSel(selObj)()) return // 用户已切走：别把错误挂到别的会话上
              setErrMsg(startFailMsg(e))
              setStatus('error')
            })
        }
        return
      }
      const tok = Math.random().toString(36).slice(2, 10)
      const ptyId = `tui-new-${tok}`
      const sel: Selection = {
        wsDir: '',
        cwd,
        sessionId: '',
        title: '新会话',
        host,
        extraArgs,
        settingsPath,
        wslUser: wslUser || undefined,
        fullPermissions,
        maxBudgetUsd,
        ptyId,
        mode: 'tui'
      }
      // 立刻快照该 cwd 下已有 id（同步，趁新会话 jsonl 还没落盘）。回填时找快照外的新 id。
      const ws = workspacesRef.current.find((w) => w.cwd === cwd && w.host === host)
      newSnapshotRef.current = new Set(ws ? ws.sessions.map((s) => s.sessionId) : [])
      setNewTok(tok)
      setSelection(sel)
      setOpenTerminal((prev) => ({ ...prev, [ptyId]: sel }))
      setMessages([])
      setStatus('running')
      setErrMsg('')
      setPreparing(null)
      // 新目录首次起 claude 会问「是否信任此目录」：给一条瞬时提示（用户在终端里确认即可）
      setTrustHint(true)
      if (pfWarnings?.length) setStartNotes({ ptyId, notes: pfWarnings })
    },
    []
  )

  // 右键菜单动作：开启/关闭、复制、重命名、删除
  const onSessionAction = useCallback(
    async (action: SessionAction, sel: SessionSel) => {
      if (action === 'toggle') {
        if (sel.live) {
          // 关闭：真杀可视化进程 + 停 TUI pty（按 sessionId 停，兼容新建会话的 tui-new-<tok>），
          // 移除 TUI 挂载（按 sessionId 匹配，不依赖 ptyId 形态），若删的是当前会话则取消选中
          api.kill(sel.sessionId)
          api.ptyStopBySession(sel.sessionId)
          setOpenTerminal((prev) => {
            const n: Record<string, Selection> = {}
            for (const [k, v] of Object.entries(prev)) if (v.sessionId !== sel.sessionId) n[k] = v
            return n
          })
          if (selectionRef.current?.sessionId === sel.sessionId) {
            setSelection(null)
            setMessages([])
            setStatus('idle')
            setBusy(false)
            setErrMsg('')
          }
          refreshFull()
        } else {
          // 开启：打开该会话（点开即起）
          openSession({
            wsDir: sel.wsDir,
            cwd: sel.cwd,
            sessionId: sel.sessionId,
            title: sel.title,
            host: sel.host,
            wslUser: sel.wslUser,
            extraArgs: sel.extraArgs,
            settingsPath: sel.settingsPath,
            fullPermissions: sel.fullPermissions,
            maxBudgetUsd: sel.maxBudgetUsd,
            mode: sel.mode
          })
        }
        return
      }
      if (action === 'copy') {
        // 复制会话：复制 jsonl 成一份新 sessionId，保留全部上下文（对齐 claude 的 --fork-session）
        api
          .copySession(sel.wsDir, sel.sessionId, sel.host, sel.wslUser, sel.sshHost)
          .then((newId: string) => {
            setToast(`已复制会话 · 新 ID ${newId.slice(0, 8)}…`)
            setTimeout(() => setToast(''), 2500)
            refreshFull()
          })
          .catch((e: any) => {
            setErrMsg(`复制会话失败：${e?.message ?? String(e)}`)
          })
        return
      }
      if (action === 'settings') {
        // 打开「设置」弹窗：名称 + 额外参数 + settings 文件路径 + 完全权限（都从 sidecar 读）。
        // oldSettingsPath / oldExtra 记旧值，保存时判断 settings 是否变了（变了且会话在跑→提示重启）。
        setSettings({
          sel,
          title: sel.title,
          extra: (sel.extraArgs ?? []).join(' '),
          settingsPath: sel.settingsPath ?? '',
          fullPermissions: !!sel.fullPermissions,
          maxBudgetUsd: sel.maxBudgetUsd != null ? String(sel.maxBudgetUsd) : '',
          oldSettingsPath: sel.settingsPath ?? '',
          oldExtra: (sel.extraArgs ?? []).join(' '),
          oldFullPermissions: !!sel.fullPermissions,
          oldMaxBudgetUsd: sel.maxBudgetUsd != null ? String(sel.maxBudgetUsd) : ''
        })
        return
      }
      if (action === 'migrateUser') {
        // WSL 会话迁移用户：弹弹窗选目标用户（监听用户列表去掉当前用户）
        setMigrate({ kind: 'user', sel, toUser: '' })
        return
      }
      if (action === 'delete') {
        if (!(await confirm(`删除会话「${sel.title}」？\n\n这会删掉它的记录（jsonl），不可恢复。`))) return
        if (sel.live) {
          api.kill(sel.sessionId)
          api.ptyStopBySession(sel.sessionId)
          setOpenTerminal((prev) => {
            const n: Record<string, Selection> = {}
            for (const [k, v] of Object.entries(prev)) if (v.sessionId !== sel.sessionId) n[k] = v
            return n
          })
        }
        // 若删的是当前打开的会话，清掉选择
        const cur = selectionRef.current
        if (cur?.sessionId === sel.sessionId) {
          setSelection(null)
          setMessages([])
        }
        api.deleteSession(sel.wsDir, sel.sessionId, sel.host, sel.wslUser, sel.sshHost).then(refreshFull)
      }
    },
    [openSession, refreshFull]
  )

  // 目录右键「迁移目录…」：弹弹窗输入新路径，整工作区挪过去 + 改写 jsonl 里的 cwd。
  const onMigrateDir = useCallback((ws: Workspace) => {
    setMigrate({ kind: 'dir', ws, newCwd: ws.cwd })
  }, [])

  // 批量关闭：停掉选中里所有 live 会话（可视化进程 + TUI pty），清 openTerminal。
  // 非 live 的本来就是关着的，不动。
  const onBatchClose = useCallback(
    (sels: SessionSel[]) => {
      const live = sels.filter((s) => s.live)
      if (live.length === 0) return
      for (const s of live) {
        api.kill(s.sessionId)
        api.ptyStopBySession(s.sessionId)
      }
      const ids = new Set(live.map((s) => s.sessionId))
      setOpenTerminal((prev) => {
        const n: Record<string, Selection> = {}
        for (const [k, v] of Object.entries(prev)) if (!ids.has(v.sessionId)) n[k] = v
        return n
      })
      const cur = selectionRef.current
      if (cur && ids.has(cur.sessionId)) {
        setSelection(null)
        setMessages([])
        setStatus('idle')
        setBusy(false)
        setErrMsg('')
      }
      refreshFull()
    },
    [refreshFull]
  )

  // ---- 协作组：一键打开 / 关闭全组（docs/DESIGN-COLLAB.md §12）----
  // 协作组列表：挂载时读一次；保存 / 删除后由面板回调重读。
  const reloadCollab = useCallback(async () => {
    try {
      const g = await api.collabList()
      setCollabGroups(Array.isArray(g) ? g : [])
    } catch {
      /* 读不到按空处理 */
    }
  }, [])
  useEffect(() => {
    void reloadCollab()
  }, [reloadCollab])

  // 全部打开：把组里没开着的成员在后台按内置模式起起来（只有内置进程收得到协作消息）；
  // 已经开着的不动，也不切换当前选中的会话。并发上限 3（每个成员一个 claude 进程，别一次全拉起来）。
  // 结果等 init（settings 事件）或 error：Windows 上 startSessionIdle(resumeId) 立刻 resolve，
  // 起不起得来要看后面的事件。最后弹一条汇总 toast。
  const collabToast = useCallback((msg: string) => {
    setToast(msg)
    setTimeout(() => setToast(''), 9000)
  }, [])
  const openCollabGroup = useCallback(
    async (g: CollabGroup) => {
      if (collabOpeningRef.current.has(g.id)) return
      collabOpeningRef.current.add(g.id)
      setCollabOpening(new Set(collabOpeningRef.current))
      try {
        await refreshFull() // 先拿最新列表：成员的会话可能刚被删
        const wss = workspacesRef.current
        // 分类：找不到会话 / 内置进程开着 / 终端里开着 / 没开
        type Item = { m: CollabMember; kind: 'missing' } | { m: CollabMember; kind: 'terminal' | 'open'; hit: { ws: Workspace; s: SessionMeta } } | { m: CollabMember; kind: 'closed'; hit: { ws: Workspace; s: SessionMeta } }
        const items: Item[] = await Promise.all(
          g.members.map(async (m): Promise<Item> => {
            const hit = findMemberSession(wss, m)
            if (!hit) return { m, kind: 'missing' }
            if (Object.values(openTerminalRef.current).some((v) => v.sessionId === m.sessionId)) return { m, kind: 'terminal', hit }
            if (await api.isLive(m.sessionId).catch(() => false)) return { m, kind: 'open', hit }
            return { m, kind: 'closed', hit }
          })
        )
        const closed = items.filter((x): x is Extract<Item, { kind: 'closed' }> => x.kind === 'closed')
        const failed = new Map<CollabMember, string>()
        const started: Extract<Item, { kind: 'closed' }>[] = []
        let next = 0
        const worker = async () => {
          while (next < closed.length) {
            const it = closed[next++]
            const { ws, s } = it.hit
            collabOpenOkRef.current.delete(s.sessionId)
            collabOpenFailRef.current.delete(s.sessionId)
            collabTrackedRef.current.add(s.sessionId)
            try {
              await api.startSessionIdle({
                host: s.host,
                cwd: ws.cwd,
                resumeId: s.sessionId,
                extraArgs: s.extraArgs,
                settingsPath: s.settingsPath,
                wslUser: s.wslUser,
                sshHost: s.sshHost,
                fullPermissions: s.fullPermissions,
                maxBudgetUsd: s.maxBudgetUsd
              })
              started.push(it)
            } catch (e) {
              failed.set(it.m, collabOpenFailRef.current.get(s.sessionId) ?? errText(e))
              collabTrackedRef.current.delete(s.sessionId)
            }
          }
        }
        await Promise.all([worker(), worker(), worker()])
        // 等每个起过的会话 init 到达或出错；超时的看进程还在不在
        const deadline = Date.now() + 30000
        for (;;) {
          const pending = started.filter((x) => !collabOpenOkRef.current.has(x.hit.s.sessionId) && !collabOpenFailRef.current.has(x.hit.s.sessionId))
          if (pending.length === 0 || Date.now() > deadline) break
          await new Promise((r) => setTimeout(r, 300))
        }
        for (const x of started) {
          const id = x.hit.s.sessionId
          collabTrackedRef.current.delete(id)
          const err = collabOpenFailRef.current.get(id)
          if (err) failed.set(x.m, err)
          else if (!collabOpenOkRef.current.has(id) && !(await api.isLive(id).catch(() => false))) failed.set(x.m, '启动后没有响应')
          collabOpenOkRef.current.delete(id)
          collabOpenFailRef.current.delete(id)
        }
        refreshFull()
        const opened = items.filter((x) => (x.kind === 'open' ? true : x.kind === 'closed' && !failed.has(x.m))).length
        const parts: string[] = []
        if (opened > 0) parts.push(`已打开 ${opened}/${g.members.length} 个`)
        if (failed.size > 0) parts.push(`失败：${[...failed].map(([m, e]) => `${m.alias}（${e.slice(0, 60)}）`).join('、')}`)
        const term = items.filter((x) => x.kind === 'terminal').map((x) => x.m.alias)
        if (term.length > 0) parts.push(`${term.join('、')} 在终端里开着，收不到协作消息`)
        const missing = items.filter((x) => x.kind === 'missing').length
        if (missing > 0) parts.push(`${missing} 个成员的会话已不在列表里`)
        if (parts.length === 0) parts.push('成员都已打开')
        collabToast(`协作组「${g.name}」：${parts.join('；')}`)
      } finally {
        collabOpeningRef.current.delete(g.id)
        setCollabOpening(new Set(collabOpeningRef.current))
      }
    },
    [refreshFull, collabToast]
  )

  // 全部关闭：停掉组里开着的成员（内置进程 + 终端 pty）；当前看的就是组里的会话 → 取消选中。
  // 有成员正在跑 / 等确认才弹确认框，全都空闲就直接关。
  const closeCollabGroup = useCallback(
    async (g: CollabGroup) => {
      await refreshFull()
      const live: SessionSel[] = []
      for (const m of g.members) {
        const hit = findMemberSession(workspacesRef.current, m)
        if (!hit) continue
        if (!hit.s.live && !(await api.isLive(m.sessionId).catch(() => false))) continue
        live.push({
          wsDir: hit.ws.dir,
          cwd: hit.ws.cwd,
          sessionId: hit.s.sessionId,
          title: hit.s.title,
          live: true,
          host: hit.s.host,
          wslUser: hit.s.wslUser,
          sshHost: hit.s.sshHost
        })
      }
      if (live.length === 0) return
      const running = live.filter((s) => {
        const st = sessStateRef.current[s.sessionId]
        return st === 'running' || st === 'needs-confirm'
      }).length
      if (running > 0 && !(await confirm(`协作组「${g.name}」里有 ${running} 个会话正在运行，关闭会中断它们。继续关闭？`, { okText: '全部关闭' }))) return
      onBatchClose(live)
    },
    [refreshFull, onBatchClose]
  )

  // 批量删除：先停 live 的，再删 jsonl + sidecar（确认在 Sidebar 里做，取消不丢选择）
  const onBatchDelete = useCallback(
    (sels: SessionSel[]) => {
      if (sels.length === 0) return
      const live = sels.filter((s) => s.live)
      for (const s of live) {
        api.kill(s.sessionId)
        api.ptyStopBySession(s.sessionId)
      }
      const ids = new Set(sels.map((s) => s.sessionId))
      setOpenTerminal((prev) => {
        const n: Record<string, Selection> = {}
        for (const [k, v] of Object.entries(prev)) if (!ids.has(v.sessionId)) n[k] = v
        return n
      })
      const cur = selectionRef.current
      if (cur && ids.has(cur.sessionId)) {
        setSelection(null)
        setMessages([])
      }
      Promise.all(sels.map((s) => api.deleteSession(s.wsDir, s.sessionId, s.host, s.wslUser, s.sshHost))).then(refreshFull)
    },
    [refreshFull]
  )

  // 发送消息：进程活着就 send；不活着就 startSession（带第一条消息，新建或 resume 统一走这条）
  // /rewind 弹窗打开着的会话（null = 关着）。收尾见 onRewindDone：恢复了对话 → 原地回退
  // （同一会话杀进程、从回退点续起，历史按主链重读），被撤掉的那条消息放回输入框（与终端一致）；
  // 只恢复代码 → 留在当前会话。
  const [rewindSel, setRewindSel] = useState<RewindSel | null>(null)
  // /rewind 被"正在生成"挡下时记下那句话：会话一空闲就收掉，免得空闲了还挂着"正在生成"
  const rewindWaitRef = useRef<{ sessionId: string; text: string } | null>(null)
  const send = useCallback(async (override?: string) => {
    // override：行评论回传等"程序化发送"直接带文本。不能 setInput 后再调无参 send()——
    // send 读的是 input 闭包，setInput 尚未提交，会读到空而发不出去（文本卡在输入框）。
    const text = (override ?? input).trim()
    const sel = selectionRef.current
    if (!text || !sel) return
    // /rewind（内置模式，照终端的 /rewind）：不发给模型，开回退弹窗。只对已有会话有意义；
    // 正在生成的会话不回退（记录还在写，回退点算不准）。
    if (text === '/rewind' && !override) {
      setInput('') // 命令本身不留在输入框（弹窗关掉后输入框是空的）
      if (!sel.sessionId) {
        setErrMsg('回退要先有一条发出去的消息。')
        return
      }
      const st = sessStateRef.current[sel.sessionId]
      if (st === 'running' || st === 'needs-confirm') {
        const msg = '会话正在生成，等它停下来再回退。'
        rewindWaitRef.current = { sessionId: sel.sessionId, text: msg } // 本轮结束就收掉这句（见 idle 事件）
        setErrMsg(msg)
        return
      }
      setRewindSel({ ...sel })
      return
    }
    // 用户主动发起一轮 → 这个会话的排队队列恢复自动发送
    setHold(queueKeyOf(sel), false)
    setInput('')
    setBusy(true)
    setStatus('running')
    setErrMsg('')
    const localId = `local-${Date.now()}`
    setMessages((prev) => [...prev, { id: localId, kind: 'user', text, timestamp: Date.now() }])
    let dispatched = false // 这条消息有没有真的交给进程（false = 进程没建起来）
    try {
      if (sel.sessionId && (await api.isLive(sel.sessionId))) {
        dispatched = true
        api.send(sel.sessionId, text)
      } else if (!sel.sessionId && newIdleRef.current) {
        // P2.4 竞态守卫：新会话 idle 进程还在 priming（id 未回填）时用户就发了首条消息
        const spawned = await newIdleRef.current
        newIdleRef.current = null
        if (spawned) {
          const upd = { ...sel, sessionId: spawned }
          selectionRef.current = upd
          setSelection((prev) => (prev && !prev.sessionId ? { ...prev, sessionId: spawned } : prev))
          rekeyQueue(queueKeyOf(sel), spawned)
          dispatched = true
          api.send(spawned, text)
          // jsonl 首条消息后落盘 → 稍等片刻刷新侧栏（新会话进列表）
          setTimeout(() => void refreshFull(), 2000)
        } else {
          throw new Error('会话进程启动失败，请重试')
        }
      } else {
        // 新建（sessionId 空）或 resume（sessionId 有但不活着）
        const id = await api.startSession(
          {
            host: sel.host,
            cwd: sel.cwd,
            resumeId: sel.sessionId || undefined,
            extraArgs: sel.extraArgs,
            settingsPath: sel.settingsPath,
            wslUser: sel.wslUser,
            sshHost: sel.sshHost,
            fullPermissions: sel.fullPermissions,
            maxBudgetUsd: sel.maxBudgetUsd
          },
          text
        )
        dispatched = true
        // 回填真实 session_id
        setSelection((prev) => (prev ? { ...prev, sessionId: id } : prev))
        selectionRef.current = { ...sel, sessionId: id }
        rekeyQueue(queueKeyOf(sel), id)
        // 新建会话（非 resume）：把 extraArgs + settingsPath + fullPermissions + maxBudgetUsd 落 sidecar。
        // 这是"首条消息触发 startSession"路径的兜底持久化——覆盖 TUI 建→切内置→首条消息 这类
        // 既不走 ptyAdopt（pty 已被停）也不走 idle 回填 的流程。resume 已有 sidecar，不重复写。
        // mode 也要落：新建时点过"内置"但 id 未回填（switchToBuiltin 里 saveMeta 被空 id 挡掉），
        // 不落的话之后从侧栏重开会按默认模式当终端打开（起 pty、不读聊天历史）。
        const wantVisual = sel.mode === 'visual'
        if (
          !sel.sessionId &&
          (wantVisual || sel.extraArgs?.length || sel.settingsPath || sel.fullPermissions || sel.maxBudgetUsd)
        ) {
          const wsDir = sel.cwd.replace(/[^a-zA-Z0-9]/g, '-')
          api.saveMeta(
            wsDir,
            id,
            {
              ...(wantVisual ? { mode: 'visual' } : {}),
              ...(sel.extraArgs?.length ? { extraArgs: sel.extraArgs } : {}),
              ...(sel.settingsPath ? { settingsPath: sel.settingsPath } : {}),
              ...(sel.fullPermissions ? { fullPermissions: true } : {}),
              ...(sel.maxBudgetUsd ? { maxBudgetUsd: sel.maxBudgetUsd } : {})
            },
            sel.host,
            sel.wslUser,
            sel.sshHost
          )
        }
        refreshFull()
      }
    } catch (e: any) {
      setStatus('error')
      setBusy(false)
      // 进程没建起来（消息压根没交给 claude）：乐观气泡撤掉、文字放回输入框。留着的话看着像
      // "已发出"，其实模型没见过；而且它不在 jsonl 里，切走再切回（重读历史）就凭空消失。
      const undelivered = !dispatched && selectionRef.current === sel
      if (undelivered) {
        setMessages((prev) => prev.filter((m) => m.id !== localId))
        // 放回该会话的草稿（等待期间用户要是打了别的字，排在后面，不覆盖）
        const k = queueKeyOf(sel)
        setDrafts((prev) => ({ ...prev, [k]: prev[k]?.trim() ? text + '\n' + prev[k] : text }))
      }
      // 括号起头：前面的文案有的以句号结尾、有的以文件路径结尾，直接拼接会连在一起
      setErrMsg(startFailMsg(e) + (undelivered ? '（这条消息没有发出去，已放回输入框；处理好之后直接重发即可。）' : ''))
    }
  }, [input, refreshFull, setHold, rekeyQueue, startFailMsg])

  const onRewindDone = useCallback(
    (r: RewindOutcome) => {
      const sel = selectionRef.current
      setRewindSel(null)
      if (r.error) {
        setErrMsg(r.error)
        return
      }
      if (r.warn) setErrMsg(r.warn)
      if (r.resumeAt && sel) {
        // 原地回退（对齐 CLI 的 /rewind）：还是同一个会话。杀进程 → 从回退点续起
        // （startSessionIdle 带 resumeAt → resumeSessionAt）→ 作废历史缓存再重读（主链过滤，
        // 废弃分支不显示）。旧进程写历史是异步的，作废放在稍后 + 续写分支另有检测兜底（extendTail）。
        const sid = sel.sessionId
        api.kill(sid)
        void api
          .startSessionIdle({
            host: sel.host,
            cwd: sel.cwd,
            resumeId: sid,
            resumeAt: r.resumeAt,
            extraArgs: sel.extraArgs,
            settingsPath: sel.settingsPath,
            wslUser: sel.wslUser,
            sshHost: sel.sshHost,
            fullPermissions: sel.fullPermissions,
            maxBudgetUsd: sel.maxBudgetUsd
          })
          .catch(() => {})
        // 被撤掉的那条消息放回输入框（草稿按 sessionId 存，就地生效）
        if (r.draft) setDrafts((prev) => ({ ...prev, [sid]: r.draft as string }))
        // 历史重读要轮询：新进程起来后才往文件尾追加 priming 三件套（父指针 = 回退点），在那之前
        // 文件还长得像完整旧链，扫多少遍都滤不出废弃分支。priming 落盘后续读检测（extendTail）
        // 认出父指针对不上 → 自动清缓存整份重扫（主链过滤）→ 被回退那条消息（skipUuid）从历史里
        // 消失。读到不含它的结果就显示；切走了 / 30 秒还没落盘就显示最后读到的，不再轮询。
        const reload = async () => {
          const skip = r.skipUuid
          try {
            await api.historyReset(sel.wsDir, sid, sel.host, sel.wslUser, sel.sshHost)
          } catch {
            /* 老 daemon 不认这个 op：还有续写分支检测兜底 */
          }
          const deadline = Date.now() + 30000
          for (;;) {
            const seq = beginHist(sid)
            let hist: ChatMessage[] | null = null
            try {
              hist = await api.readHistory(sel.wsDir, sid, sel.host, sel.wslUser, tailOf(sid), sel.sshHost)
            } catch {
              hist = null
            }
            if (!histCurrent(sid, seq)) return // 切走了 / 有别的重读抢先：停
            if (hist && (!skip || !hist.some((m) => m.id === skip) || Date.now() > deadline)) {
              showHist(sid, hist, (h) => withPeerBacklog(sid, h))
              return
            }
            await new Promise((res) => setTimeout(res, 600))
          }
        }
        void setTimeout(() => void reload(), 800)
        setStream(null)
        refreshFull()
        // 重读期间显示「正在加载」（消息区还挂着回退前的旧内容）
        shownSidRef.current = ''
        setHistLoading(true)
        return
      }
      if (r.newId && sel) {
        const old = sel.sessionId
        const next: Selection = { ...sel, sessionId: r.newId, mode: 'visual', ptyId: undefined }
        // 新会话：显示模式等落 sidecar（与 send 的新建路径同一套字段）。名称不写：留给侧栏按原规则推导
        // （与原会话同一条首消息 → 同名；写死的话会把"新会话"这类占位名固化）
        api.saveMeta(
          sel.wsDir,
          r.newId,
          {
            mode: 'visual',
            ...(sel.extraArgs?.length ? { extraArgs: sel.extraArgs } : {}),
            ...(sel.settingsPath ? { settingsPath: sel.settingsPath } : {}),
            ...(sel.fullPermissions ? { fullPermissions: true } : {}),
            ...(sel.maxBudgetUsd ? { maxBudgetUsd: sel.maxBudgetUsd } : {})
          },
          sel.host,
          sel.wslUser,
          sel.sshHost
        )
        if (old !== r.newId) api.kill(old)
        // 被撤掉的那条消息放回输入框：草稿按 sessionId 存，直接记到新会话名下（切过去即生效）
        if (r.draft) setDrafts((prev) => ({ ...prev, [r.newId as string]: r.draft as string }))
        void openSession(next)
        void refreshFull()
      }
    },
    [openSession, refreshFull, beginHist, histCurrent, withPeerBacklog]
  )

  // 排队消息的手动操作（只在选中会话的输入区显示）
  // 删除：直接出队。发送：出队后走正常 send（不忙时才可点；同时解除 hold → 其余排队消息恢复自动发送）。
  const queueRemove = useCallback(
    (id: string) => {
      const sel = selectionRef.current
      if (!sel) return
      updQueue(queueKeyOf(sel), (q) => q.filter((m) => m.id !== id))
    },
    [updQueue]
  )
  const queueClear = useCallback(() => {
    const sel = selectionRef.current
    if (!sel) return
    updQueue(queueKeyOf(sel), () => [])
  }, [updQueue])
  const queueSend = useCallback(
    (id: string) => {
      const sel = selectionRef.current
      if (!sel || busy) return
      const m = (queueRef.current[queueKeyOf(sel)] ?? []).find((x) => x.id === id)
      if (!m) return
      updQueue(queueKeyOf(sel), (q) => q.filter((x) => x.id !== id))
      void send(m.text)
    },
    [busy, updQueue, send]
  )

  // 权限卡片答复（内置模式）：允许 / 拒绝 / 总是允许。
  // 总是允许 = 把 SDK 给的 suggestions 作为 updatedPermissions 回传（同类后续不再弹卡，E3）。
  const onPermRespond = useCallback(
    (
      toolUseID: string,
      behavior: 'allow' | 'deny',
      always: boolean,
      message?: string,
      persist?: boolean,
      updatedInput?: Record<string, unknown>
    ) => {
      const sel = selectionRef.current
      if (!sel?.sessionId) return
      const sid = sel.sessionId
      void api
        .permRespond({
          sessionId: sid,
          toolUseID,
          behavior,
          message,
          cwd: sel.cwd,
          persist,
          updatedInput,
          updatedPermissions: always && behavior === 'allow' ? (pendingPerms[sid]?.suggestions as unknown[]) : undefined
        })
        .then((ok: unknown) => {
          // 没人接（resolver 已不在：会话在等答复时被中断 / 进程退出 / 掉线后重连）：
          // 摘掉死卡并说明，别让按钮"点了没反应"。
          if (ok !== false) return
          const dead = pendingPermsRef.current[sid]
          dropPendingPerm(sid)
          if (selectionRef.current?.sessionId === sid) setErrMsg(dead ? deadPermNotice(dead, '会话已被中断，') : '该请求已失效（会话已被中断），请重新发送消息。')
        })
        .catch(() => {})
    },
    [pendingPerms]
  )

  // ---- P2：状态栏三切换器回调 ----
  // 失败（SDK reject）→ main 发 error 事件 → error-banner；settings 未更新 → 下拉自动回弹。
  // 例外：模型不在 CLI 运行时注册表（网关模型）→ main 回 {restartable:true}，
  // 这里改写 extraArgs 的 --model（sidecar 持久化）后重启会话（同一份 jsonl resume，历史不丢）。
  const onSetModel = useCallback(
    async (model: string) => {
      const sel = selectionRef.current
      if (!sel?.sessionId) return
      const r = await api.setSessionModel(sel.sessionId, model)
      if (r === true || !r || r.restartable !== true) return // 成功，或失败但 main 已弹横幅
      const sid = sel.sessionId
      const st = sessionState[sid]
      if (
        (st === 'running' || st === 'needs-confirm') &&
        !(await confirm('该模型不在 CLI 的运行时列表里，切换需要重启会话（会中断当前回合）。现在重启吗？'))
      ) {
        return
      }
      const args = withModelArg(sel.extraArgs, model)
      try {
        await api.saveMeta(
          sel.wsDir,
          sid,
          { title: sel.title, extraArgs: args, settingsPath: sel.settingsPath, fullPermissions: sel.fullPermissions },
          sel.host,
          sel.wslUser,
          sel.sshHost
        )
        await restartSession(sel, sel.settingsPath, args, sel.fullPermissions, sel.maxBudgetUsd)
      } catch (e) {
        setErrMsg(`切换模型失败：${e instanceof Error ? e.message : String(e)}`)
      }
    },
    [restartSession, sessionState]
  )
  const onSetPermissionMode = useCallback((mode: string) => {
    const sel = selectionRef.current
    if (!sel?.sessionId) return
    void api.setSessionPermissionMode(sel.sessionId, mode)
  }, [])
  const onSetEffort = useCallback((effort: string | null) => {
    const sel = selectionRef.current
    if (!sel?.sessionId) return
    void api.setSessionEffort(sel.sessionId, effort)
  }, [])
  // 自动回答开关（按会话）：记界面状态 + 交给主进程（远端会话由它转给 daemon）。
  // 打开时已经挂着一张卡（主进程答不到已经发出来的）→ 立刻替用户答掉（提问）/ 放行（权限类）。
  const onSetAutoAnswer = useCallback((on: boolean) => {
    const sid = selectionRef.current?.sessionId
    if (!sid) return
    autoAnswerRef.current = { ...autoAnswerRef.current, [sid]: on }
    setAutoAnswer(autoAnswerRef.current)
    void api.setSessionAutoAnswer(sid, on)
    const pend = pendingPermsRef.current[sid]
    if (!on || !pend) return
    if (pend.toolName === 'AskUserQuestion') {
      if (autoAnswerAsk(sid, pend)) dropPendingPerm(sid)
    } else {
      void api
        .permRespond({ sessionId: sid, toolUseID: pend.toolUseID, behavior: 'allow', updatedInput: pend.input as Record<string, unknown> })
        .catch(() => {})
      dropPendingPerm(sid)
    }
  }, [])
  // P3 后台任务面板：停掉某个后台任务。任务被停后 SDK 发 background_tasks_changed
  // （REPLACE）把它从列表移除 → 面板自动收敛，这里不本地改 bgTasksMap。
  const onStopBackgroundTask = useCallback((taskId: string) => {
    const sel = selectionRef.current
    if (!sel?.sessionId) return
    void api.stopBackgroundTask(sel.sessionId, taskId)
  }, [])

  // ---- P2：Side Chat ----
  // 打开（或重开）旁聊：杀旧旁聊进程（若有）、清空抽屉、记快照；懒启动（首条消息才 startSession）。
  const openSideChat = useCallback((mode: SideChatMode) => {
    const sel = selectionRef.current
    if (!isBuiltinLive(sel)) return
    const old = sideChatRef.current
    if (old?.sessionId) api.kill(old.sessionId)
    setSideMessages([])
    setSideErrMsg('')
    setSideBusy(false)
    setSideStatus('idle')
    const sc = { baseSel: { ...sel }, mode, forkPoint: sel.sessionId, sessionId: null }
    sideChatRef.current = sc
    setSideChat(sc)
  }, [])

  // 重新分叉：从主会话【当前最新】重新 fork（丢弃旧旁聊）
  const reforkSideChat = useCallback(() => {
    openSideChat('fork')
  }, [openSideChat])

  // 关闭抽屉 = 杀旁聊进程
  const closeSideChat = useCallback(() => {
    const sc = sideChatRef.current
    if (sc?.sessionId) api.kill(sc.sessionId)
    sideChatRef.current = null
    setSideChat(null)
    setSideMessages([])
  }, [])

  // 旁聊发消息：懒启动（首条 → startSession：fork 形态带 forkFrom / clean 形态全新），
  // 起来后写 sidecar side:true（侧栏过滤）；已有 id → 照常 send。
  const sendSide = useCallback(async (text: string) => {
    const sc = sideChatRef.current
    if (!sc || !text.trim()) return
    setSideBusy(true)
    setSideStatus('running')
    setSideErrMsg('')
    setSideMessages((prev) => [
      ...prev,
      { id: `side-local-${Date.now()}`, kind: 'user', text, timestamp: Date.now() }
    ])
    try {
      if (sc.sessionId && (await api.isLive(sc.sessionId))) {
        api.send(sc.sessionId, text)
        return
      }
      const opts: Record<string, unknown> = {
        host: sc.baseSel.host,
        cwd: sc.baseSel.cwd,
        extraArgs: sc.baseSel.extraArgs,
        settingsPath: sc.baseSel.settingsPath,
        wslUser: sc.baseSel.wslUser,
        sshHost: sc.baseSel.sshHost,
        fullPermissions: sc.baseSel.fullPermissions,
        maxBudgetUsd: sc.baseSel.maxBudgetUsd
      }
      if (!sc.sessionId) {
        // 首条：fork 形态分叉主会话（forkFrom）；clean 形态全新（不带 resumeId/forkFrom）
        if (sc.mode === 'fork') opts.forkFrom = sc.baseSel.sessionId
      } else {
        // 已有旁聊 id 但进程死了（被杀/崩溃）→ 按普通 resume 续上
        opts.resumeId = sc.sessionId
      }
      const id = (await api.startSession(opts, text)) as string
      sideChatRef.current = { ...sc, sessionId: id }
      setSideChat((p) => (p ? { ...p, sessionId: id } : p))
      // sidecar 标记 side → listWorkspaces 过滤，不出现在侧栏
      api.saveMeta(sc.baseSel.wsDir, id, { side: true, title: '旁聊' }, sc.baseSel.host, sc.baseSel.wslUser, sc.baseSel.sshHost)
    } catch (e: any) {
      setSideStatus('error')
      setSideBusy(false)
      setSideErrMsg(e?.message ?? String(e))
    }
  }, [])

  // 旁聊权限卡片答复（与主会话同构，按旁聊 sessionId）
  const onPermRespondSide = useCallback(
    (
      toolUseID: string,
      behavior: 'allow' | 'deny',
      always: boolean,
      message?: string,
      persist?: boolean,
      updatedInput?: Record<string, unknown>
    ) => {
      const sc = sideChatRef.current
      if (!sc?.sessionId) return
      void api.permRespond({
        sessionId: sc.sessionId,
        toolUseID,
        behavior,
        message,
        cwd: sc.baseSel.cwd,
        persist,
        updatedInput,
        updatedPermissions:
          always && behavior === 'allow' ? (pendingPerms[sc.sessionId]?.suggestions as unknown[]) : undefined
      })
    },
    [pendingPerms]
  )

  // 左上角路径：点一下复制完整路径（输入框里的 @ 补全 / 终端里常要用），短暂显示"已复制"
  const [cwdCopied, setCwdCopied] = useState(false)
  const cwdCopiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  return (
    <div className="app">
      <div className="titlebar">
        <span className="logo">
          <Icon name="box" />
          cc2desk
        </span>
        <span
          className={`cwd${selection ? ' copyable' : ''}`}
          title={selection ? `${selection.cwd}\n点击复制完整路径` : undefined}
          data-testid="titlebar-cwd"
          data-copied={cwdCopied ? '1' : undefined}
          onClick={() => {
            if (!selection) return
            void copyText(selection.cwd)
            setCwdCopied(true)
            if (cwdCopiedTimer.current) clearTimeout(cwdCopiedTimer.current)
            cwdCopiedTimer.current = setTimeout(() => setCwdCopied(false), 1500)
          }}
        >
          {selection ? selection.cwd : '未选择会话'}
          {cwdCopied && <span className="cwd-copied">✓ 已复制</span>}
        </span>
        <span className="spacer" />
        {selection && (
          <div className="mode-toggle">
            <button
              className={`mode-btn ${!currentIsTerminal ? 'active' : ''}`}
              onClick={() => currentIsTerminal && switchToBuiltin()}
            >
              内置
            </button>
            <button
              className={`mode-btn ${currentIsTerminal ? 'active' : ''}`}
              onClick={() => !currentIsTerminal && switchToTerminal()}
              disabled={selection.host === 'ssh'}
              title={selection.host === 'ssh' ? '终端模式暂不支持 SSH 会话' : undefined}
            >
              终端
            </button>
          </div>
        )}
        <button className="btn" onClick={() => setShowNew(true)}>
          <Icon name="plus" />
          新建会话
        </button>
        <button className="btn" onClick={() => setShowScheduler(true)} title="定时任务">
          <Icon name="clock" />
          定时
        </button>
        <button className="btn" onClick={() => setShowCollab(true)} title="管理会话协作组" data-testid="collab-entry">
          <Icon name="swap" />
          协作组
        </button>
        {/* 有可用/已就绪的更新：顶栏给个入口（点开设置） */}
        {update?.enabled && (update.phase === 'available' || update.phase === 'ready' || update.phase === 'manual') && (
          <button className="btn upd-badge" onClick={() => setShowSettings(true)} title="有可用的应用更新，点击查看">
            <Icon name="arrow-up" />
            {update.version}
          </button>
        )}
        <button className="btn gear-btn" onClick={() => setShowSettings(true)} title="设置">
          <Icon name="gear" />
        </button>
      </div>
      <div className="body">
        <Sidebar
          workspaces={workspaces}
          selection={selection}
          onSelect={openSession}
          onAction={onSessionAction}
          onNewInDir={(ws) => setNewInDir(ws)}
          onMigrateDir={onMigrateDir}
          onCloseAll={closeAllSessions}
          onRefresh={refreshFull}
          onBatchClose={onBatchClose}
          onBatchDelete={onBatchDelete}
          sessionState={sessionState}
          wslIssue={wslIssue}
          collabGroups={collabGroups}
          collabOpening={collabOpening}
          onCollabOpenAll={openCollabGroup}
          onCollabCloseAll={closeCollabGroup}
          onOpenCollabPanel={() => setShowCollab(true)}
        />
        <div className="main-area">
          {/* 内置视图：当前会话在终端时隐藏（不卸载，保留输入/滚动状态） */}
          <div className={`pane ${currentIsTerminal ? 'hidden' : ''}`}>
            <ChatView
              messages={merged}
              onLoadOlder={loadOlder}
              olderBusy={olderBusy}
              olderFail={olderFail}
              olderMaxed={atHistoryMax}
              status={status}
              busy={busy}
              errMsg={errMsg}
              preparing={preparing}
              connNotice={connNotice}
              input={input}
              setInput={setInput}
              onSend={send}
              onStop={onStop}
              queue={queueMap[queueKeyOf(selection)] ?? []}
              queueHeld={holdRef.current.has(queueKeyOf(selection))}
              onEnqueue={enqueue}
              onQueueRemove={queueRemove}
              onQueueSend={queueSend}
              onQueueClear={queueClear}
              onOpenFile={onOpenFile}
              bottomRef={bottomRef}
              hasSelection={!!selection}
              histLoading={histLoading}
              readOnly={false}
              visible={!currentIsTerminal}
              title={titleOf(selection)}
              cwd={selection?.cwd ?? ''}
              host={selection?.host ?? 'windows'}
              wslUser={selection?.wslUser}
              sshHost={selection?.sshHost}
              sessionId={selection?.sessionId ?? ''}
              pendingPerm={selection ? pendingPerms[selection.sessionId] : undefined}
              onPermRespond={onPermRespond}
              settings={selection?.sessionId ? settingsMap[selection.sessionId] ?? null : null}
              ctxUsage={ctxUsage}
              onSetModel={onSetModel}
              onSetPermissionMode={onSetPermissionMode}
              onSetEffort={onSetEffort}
              autoAnswer={!!selection?.sessionId && !!autoAnswer[selection.sessionId]}
              onSetAutoAnswer={onSetAutoAnswer}
              bgTasks={selection?.sessionId ? bgTasksMap[selection.sessionId] ?? [] : []}
              onStopBackgroundTask={onStopBackgroundTask}
              stream={stream}
              retryHint={retryHint}
              subagentLog={subagentLog}
              sideChatEnabled={
                isBuiltinLive(selection) &&
                !currentIsTerminal &&
                !!settingsMap[selection.sessionId]
              }
              onOpenSideChat={openSideChat}
              onOpenCollab={() => setShowCollab(true)}
              collabRev={collabRev}
            />
          </div>
          {/* P2 Side Chat 抽屉：右侧滑入，同时只一个；关闭 = 杀旁聊进程 */}
          {sideChat && (
            <SideChat
              mode={sideChat.mode}
              baseTitle={sideChat.baseSel.title}
              forkPoint={sideChat.forkPoint}
              messages={sideMessages}
              status={sideStatus}
              busy={sideBusy}
              errMsg={sideErrMsg}
              pendingPerm={sideChat.sessionId ? pendingPerms[sideChat.sessionId] : undefined}
              stream={sideStream}
              onSend={sendSide}
              onPermRespond={onPermRespondSide}
              onRefork={reforkSideChat}
              onClose={closeSideChat}
            />
          )}
          {/* 所有打开的终端会话：切走的隐藏（display:none），进程/pty 继续跑，切回即显示。
              切到内置后【保持挂载】（hidden）以保留 xterm scrollback（§3.4 / F8）。 */}
          {Object.entries(openTerminal).map(([key, sel]) => {
            // 当前显示 = 该终端属于选中会话 且 显示模式是终端（内置模式下所有终端都隐藏）。
            const isCur = !!selection && key === ptyIdOf(selection) && currentIsTerminal
            return (
              <div key={key} className={`pane tui-wrap ${isCur ? '' : 'hidden'}`}>
                <div className="chat-head">
                  <span className="title">{titleOf(sel) || '新会话'}</span>
                </div>
                {trustHint && isCur && (
                  <div className="trust-hint">
                    新目录首次使用：终端里会问「Do you trust the files in this folder?」—— 默认选中的是「No,
                    exit」，直接按 Enter 会退出；请先按 ↓ 选中「Yes, I trust this folder」再按 Enter。
                    <button className="trust-hint-x" onClick={() => setTrustHint(false)}>
                      知道了
                    </button>
                  </div>
                )}
                {startNotes?.ptyId === key && isCur && (
                  <div className="trust-hint" data-testid="start-notes">
                    <span>{startNotes.notes.join('；')}</span>
                    <button className="trust-hint-x" onClick={() => setStartNotes(null)}>
                      知道了
                    </button>
                  </div>
                )}
                {isCur && pausedPty.has(key) && (
                  <div className="mode-switch-banner">已切到内置模式，切回时将重新接续</div>
                )}
                <Terminal
                  ptyId={key}
                  cwd={sel.cwd}
                  resumeId={sel.sessionId || undefined}
                  host={sel.host}
                  visible={isCur}
                  extraArgs={sel.extraArgs}
                  settingsPath={sel.settingsPath}
                  wslUser={sel.wslUser}
                  fullPermissions={sel.fullPermissions}
                  onOpenFile={onOpenFile}
                  onExit={(code, detail) => {
                    // 切到内置时 ptyStop 触发的退出：不卸载（保留 scrollback），只清标记。
                    if (ptyStoppedRef.current.has(key)) {
                      ptyStoppedRef.current.delete(key)
                      return
                    }
                    // 真实退出（用户 Ctrl+D / claude 退出）：移除挂载（视图回落到内置）。
                    // 只有当前会话的退出才重置共享 status（后台会话退出不动当前状态）。
                    setOpenTerminal((prev) => {
                      const n = { ...prev }
                      delete n[key]
                      return n
                    })
                    // 新会话退出（未回填就关掉）：清掉 token + 快照 + 信任提示，避免残留
                    if (sel.ptyId) {
                      setNewTok('')
                      newSnapshotRef.current = null
                      setTrustHint(false)
                    }
                    if (isCur) {
                      setStatus('idle')
                      // 没起来（主进程认出了原因，或新会话没拿到会话 id 就退了）：红条讲清楚。
                      // 以前终端一闪就没了，视图回落成一个空的「新会话」，什么都不说。
                      const neverStarted = !!sel.ptyId && !sel.sessionId
                      if (detail || neverStarted) {
                        setErrMsg(ptyExitText(detail, code, neverStarted))
                        // 终端视图上面已经卸载；终端模式下内置视图是隐藏的——不回落的话中间只剩一块空白，
                        // 红条画在隐藏的视图里，用户什么都看不到。只改这次显示（不写 saveMeta）：
                        // 会话记住的模式仍是终端，下次打开 / 点「终端」照旧。
                        setSelection((p) => (p && p.mode === 'tui' ? { ...p, mode: 'visual' } : p))
                      }
                    }
                  }}
                />
              </div>
            )
          })}
        </div>
        <div
          className="viewer-resizer"
          onMouseDown={startViewerDrag}
          onDoubleClick={() => {
            if (selection && activeTab) setViewerFullscreen((f) => !f)
          }}
          title="拖拽调整宽度 · 双击全屏"
        />
        {selection ? (
          <div
            className={`viewer viewer-split ${viewerFullscreen ? 'viewer-fullscreen' : ''}`}
            style={viewerFullscreen ? undefined : { width: viewerWidth }}
          >
            <FileTree
              cwd={selection.cwd}
              onOpenFile={(rel) => onOpenFile(rel)}
              reveal={treeReveal ?? undefined}
              host={selection.host}
              sshHost={selection.sshHost}
            />
            {tabs.length > 0 && (
              <div className="tabbar">
                {tabs.map((t) => {
                  const nm = t.path.split(/[\\/]/).pop() ?? t.path
                  return (
                    <div
                      key={t.path}
                      className={`tab ${t.path === activeTab ? 'active' : ''}`}
                      onClick={() => setActiveTab(t.path)}
                      title={t.path}
                    >
                      <span className="tab-name">{nm}</span>
                      <button
                        className="tab-x"
                        onClick={(e) => {
                          e.stopPropagation()
                          closeTab(t.path)
                        }}
                        title="关闭"
                      >
                        ✕
                      </button>
                    </div>
                  )
                })}
              </div>
            )}
            {activeTab ? (
              <Suspense
                fallback={
                  <div className="viewer viewer-empty">
                    <div className="viewer-empty-inner">
                      <div className="viewer-empty-icon">⏳</div>
                      <div>加载编辑器…</div>
                    </div>
                  </div>
                }
              >
                <FileViewer
                  cwd={selection.cwd}
                  filePath={activeTab}
                  line={tabs.find((t) => t.path === activeTab)?.line}
                  fullscreen={viewerFullscreen}
                  onToggleFullscreen={() => setViewerFullscreen((f) => !f)}
                  host={selection.host}
                  sshHost={selection.sshHost}
                />
              </Suspense>
            ) : (
              <div className="viewer viewer-empty">
                <div className="viewer-empty-inner">
                  <div className="viewer-empty-icon"><Icon name="file" size={28} /></div>
                  <div>点文件树或对话里的文件路径<br />在此查看</div>
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="viewer viewer-empty" style={{ width: viewerWidth }}>
            <div className="viewer-empty-inner">
              <div className="viewer-empty-icon"><Icon name="file" size={28} /></div>
              <div>先选一个会话<br />再浏览文件</div>
            </div>
          </div>
        )}
      </div>
      {toast && <div className="toast">{toast}</div>}
      {rewindSel && <RewindDialog sel={rewindSel} onClose={() => setRewindSel(null)} onDone={onRewindDone} />}
      {(showNew || newInDir) && (
        <NewSessionModal
          onClose={() => {
            setShowNew(false)
            setNewInDir(null)
          }}
          onCreate={onNewSession}
          mode={defaultMode}
          initialCwd={newInDir?.cwd}
          initialHost={newInDir?.host}
        />
      )}
      {settings && (
        <div className="modal-backdrop" onClick={() => setSettings(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>会话设置</h3>
            <label>名称</label>
            <input
              autoFocus
              value={settings.title}
              onChange={(e) => setSettings((p) => (p ? { ...p, title: e.target.value } : p))}
            />
            <label>额外参数（空格分隔，下次开启带上）</label>
            <input
              value={settings.extra}
              onChange={(e) => setSettings((p) => (p ? { ...p, extra: e.target.value } : p))}
              placeholder="--model opus"
            />
            <label>settings 文件路径（可选，下次开启带上；留空用 cc2desk 默认；只填路径不带 --settings）</label>
            <SettingsFilePicker
              currentPath={settings.settingsPath}
              onPick={(p) => setSettings((prev) => (prev ? { ...prev, settingsPath: p } : prev))}
            />
            <input
              value={settings.settingsPath}
              onChange={(e) => setSettings((p) => (p ? { ...p, settingsPath: e.target.value } : p))}
              placeholder="C:\Users\me\.claude\my-settings.json 或 /root/.claude/settings.json"
            />
            <label className="check-row">
              <input
                type="checkbox"
                checked={settings.fullPermissions}
                onChange={(e) => setSettings((p) => (p ? { ...p, fullPermissions: e.target.checked } : p))}
              />
              完全权限（--dangerously-skip-permissions，跳过所有权限确认）
            </label>
            <label>预算上限（USD，可选，留空不限；仅内置模式生效）</label>
            <input
              value={settings.maxBudgetUsd}
              onChange={(e) => setSettings((p) => (p ? { ...p, maxBudgetUsd: e.target.value } : p))}
              placeholder="如 5.00"
              inputMode="decimal"
            />
            <div className="form-hint">
              内置模式 query 累计花费超过该值即停（返回 error_max_budget_usd）。
            </div>
            <div className="actions">
              <button className="btn" onClick={() => setSettings(null)}>
                取消
              </button>
              <button
                className="btn primary"
                onClick={async () => {
                  const {
                    sel,
                    title,
                    extra,
                    settingsPath,
                    fullPermissions,
                    maxBudgetUsd,
                    oldSettingsPath,
                    oldExtra,
                    oldFullPermissions,
                    oldMaxBudgetUsd
                  } = settings
                  setSettings(null)
                  const args = extra
                    .split(/\s+/)
                    .map((s) => s.trim())
                    .filter(Boolean)
                  const newSettingsPath = settingsPath.trim()
                  const b = parseFloat(maxBudgetUsd)
                  const newBudget = Number.isFinite(b) && b > 0 ? b : undefined
                  // settings 文件 / 额外参数 / 完全权限 / 预算变了，且该会话正在跑 → 活进程不会自动换配置
                  // （--settings / 权限模式 / 预算只在 spawn 时读），需重启才生效。先确认再重启。
                  const changed =
                    newSettingsPath !== oldSettingsPath.trim() ||
                    extra.trim() !== oldExtra.trim() ||
                    fullPermissions !== oldFullPermissions ||
                    maxBudgetUsd.trim() !== oldMaxBudgetUsd.trim()
                  const live = sel.live || (await isSessionLive(sel))
                  if (changed && live) {
                    if (
                      await confirm(
                        'settings 文件 / 额外参数 / 完全权限 / 预算已修改，但该会话正在运行。\n\n新配置需重启会话进程才生效（会中断当前回合）。\n\n现在重启吗？'
                      )
                    ) {
                      await restartSession(sel, newSettingsPath, args, fullPermissions, newBudget)
                    }
                  }
                  await api.saveMeta(
                    sel.wsDir,
                    sel.sessionId,
                    {
                      title,
                      extraArgs: args,
                      settingsPath: newSettingsPath,
                      fullPermissions,
                      // 传 0 = 清除（留空即清除）；不传 = 保留原值。这里总是显式传，保证"清空"能落盘。
                      maxBudgetUsd: newBudget ?? 0
                    },
                    sel.host,
                    sel.wslUser,
                    sel.sshHost
                  )
                  refreshFull()
                }}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}
      {migrate && (
        <div className="modal-backdrop" onClick={() => setMigrate(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            {migrate.kind === 'dir' ? (
              <>
                <h3>迁移目录</h3>
                <div className="form-hint">
                  把整个工作区（{migrate.ws.sessions.length} 个会话）挪到新路径，并改写会话记录里的
                  工作目录。目标已存在同名会话时按"较新者"保留。
                </div>
                <label>新工作目录</label>
                <input
                  autoFocus
                  value={migrate.newCwd}
                  onChange={(e) => setMigrate((p) => (p && p.kind === 'dir' ? { ...p, newCwd: e.target.value } : p))}
                  placeholder={migrate.ws.host === 'wsl' ? '/mnt/d/... 或 WSL 内路径' : 'D:\\... 新路径'}
                />
                <div className="actions">
                  <button className="btn" onClick={() => setMigrate(null)}>
                    取消
                  </button>
                  <button
                    className="btn primary"
                    disabled={!migrate.newCwd.trim()}
                    onClick={() => {
                      const ws = migrate.ws
                      const newCwd = migrate.newCwd.trim()
                      setMigrate(null)
                      api
                        .migrateWorkspace(ws.host, ws.dir, ws.host === 'wsl' ? ws.sessions[0]?.wslUser : undefined, ws.cwd, newCwd)
                        .then((r: { moved: number; conflicts: string[] }) => {
                          setToast(`已迁移 ${r.moved} 个会话${r.conflicts.length ? `（${r.conflicts.join('；')}）` : ''}`)
                          setTimeout(() => setToast(''), 3000)
                          refreshFull()
                        })
                        .catch((e: any) => setErrMsg(`迁移目录失败：${e?.message ?? String(e)}`))
                    }}
                  >
                    迁移
                  </button>
                </div>
              </>
            ) : (
              <>
                <h3>迁移用户</h3>
                <div className="form-hint">
                  把会话「{migrate.sel.title}」挪到目标 WSL 用户的会话存储下（不改工作目录）。
                  目标用户已有同名会话时按"较新者"保留。
                </div>
                <label>目标用户</label>
                <select
                  autoFocus
                  value={migrate.toUser}
                  onChange={(e) => setMigrate((p) => (p && p.kind === 'user' ? { ...p, toUser: e.target.value } : p))}
                >
                  <option value="">选择用户…</option>
                  {/* 默认用户（空串）永远可作目标；监听用户去掉当前所属用户 */}
                  {['', ...wslUsers]
                    .filter((u) => u !== (migrate.sel.wslUser ?? ''))
                    .map((u) => (
                      <option key={u || 'default'} value={u}>
                        {u || '默认用户'}
                      </option>
                    ))}
                </select>
                {['', ...wslUsers].filter((u) => u !== (migrate.sel.wslUser ?? '')).length === 0 && (
                  <div className="form-hint">没有其它监听用户。可在「设置」里添加 WSL 监听用户。</div>
                )}
                <div className="actions">
                  <button className="btn" onClick={() => setMigrate(null)}>
                    取消
                  </button>
                  <button
                    className="btn primary"
                    disabled={!migrate.toUser}
                    onClick={() => {
                      const { sel, toUser } = migrate
                      setMigrate(null)
                      api
                        .migrateSessionUser(sel.wsDir, sel.wslUser ?? '', toUser, sel.sessionId)
                        .then((r: { conflicts: string[] }) => {
                          setToast(`已迁移会话到用户 ${toUser}${r.conflicts.length ? `（${r.conflicts.join('；')}）` : ''}`)
                          setTimeout(() => setToast(''), 3000)
                          refreshFull()
                        })
                        .catch((e: any) => setErrMsg(`迁移用户失败：${e?.message ?? String(e)}`))
                    }}
                  >
                    迁移
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
      {showSettings && (
        <div className="modal-backdrop" onClick={() => setShowSettings(false)}>
          <div className="modal settings-modal" onClick={(e) => e.stopPropagation()}>
            <h3>设置</h3>
            {/* 正文自己滚；取消 / 保存在底下的固定区，滚到哪都看得见 */}
            <div className="set-body">
              <section className="set-group">
                <div className="set-title">会话</div>
              <label>列表轮询间隔（毫秒，最小 1000）</label>
              <input
                type="number"
                min={1000}
                step={500}
                value={refreshMsInput}
                onChange={(e) => setRefreshMsInput(e.target.value)}
              />
              <div className="form-hint">
                自动轮询只重读运行中的会话（死会话吃缓存）；改完立即生效。
              </div>
              <label>默认显示模式（会话没单独设模式时，打开 / 新建按它来）</label>
              <select
                value={defaultModeInput}
                onChange={(e) => setDefaultModeInput(e.target.value as 'tui' | 'visual')}
              >
                <option value="tui">终端</option>
                <option value="visual">内置</option>
              </select>
              <div className="form-hint">
                每个会话可在右上角 终端 / 内置 切换里单独设，切换即记住（下次打开沿用）。
              </div>
              </section>
              <section className="set-group">
                <div className="set-title">WSL</div>
              <label>监听用户（会话列表会读这些用户下的会话；留空 = 只默认用户）</label>
              <div className="wsl-users">
                {wslUsers.map((u) => (
                  <span key={u} className="wsl-user-chip">
                    {u}
                    <button
                      className="wsl-user-x"
                      title="移除"
                      onClick={() => setWslUsers((prev) => prev.filter((x) => x !== u))}
                    >
                      ✕
                    </button>
                  </span>
                ))}
                {wslUsers.length === 0 && <span className="wsl-users-empty">（无，仅默认用户）</span>}
              </div>
              <div className="wsl-user-add">
                <input
                  value={newWslUser}
                  onChange={(e) => setNewWslUser(e.target.value)}
                  placeholder="如 root"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && newWslUser.trim()) {
                      const v = newWslUser.trim()
                      if (!wslUsers.includes(v)) setWslUsers((prev) => [...prev, v])
                      setNewWslUser('')
                    }
                  }}
                />
                <button
                  className="btn"
                  disabled={!newWslUser.trim() || wslUsers.includes(newWslUser.trim())}
                  onClick={() => {
                    const v = newWslUser.trim()
                    if (v && !wslUsers.includes(v)) setWslUsers((prev) => [...prev, v])
                    setNewWslUser('')
                  }}
                >
                  添加
                </button>
              </div>
              </section>
              <section className="set-group">
                <div className="set-title">ClawdMochi 桌面状态灯</div>
              <div className="mochi-row">
                <label className="mochi-on">
                  <input
                    type="checkbox"
                    checked={mochiOnInput}
                    onChange={(e) => {
                      setMochiOnInput(e.target.checked)
                      setMochiTest(null)
                    }}
                  />
                  开启
                </label>
                <input
                  value={mochiUrlInput}
                  onChange={(e) => {
                    setMochiUrlInput(e.target.value)
                    setMochiTest(null)
                  }}
                  placeholder="设备地址，如 http://192.168.1.20/"
                  disabled={!mochiOnInput}
                />
                <button
                  className="btn"
                  disabled={!mochiUrlInput.trim()}
                  onClick={() => {
                    setMochiTest({ ok: true, msg: '连接中…' })
                    api
                      .mochiTest(mochiUrlInput)
                      .then((r: { ok: boolean; error?: string; state?: unknown }) => {
                        setMochiTest(
                          r.ok
                            ? { ok: true, msg: `连接正常（画面 ${String((r.state as { view?: unknown })?.view ?? '?')}）` }
                            : { ok: false, msg: `连不上：${r.error ?? ''}` }
                        )
                      })
                      .catch((e: any) => setMochiTest({ ok: false, msg: String(e?.message ?? e) }))
                  }}
                >
                  测试
                </button>
              </div>
              {mochiTest && (
                <div className={`form-hint mochi-test-msg ${mochiTest.ok ? 'ok' : 'err'}`}>{mochiTest.msg}</div>
              )}
              </section>
              <SettingsFilesPanel />
              <section className="set-group">
                {/* 大标题本身就是开关：勾上 = 开 */}
                <div className="set-title set-title-row">
                  <label className="set-switch">
                    <input
                      type="checkbox"
                      checked={extapiInput}
                      onChange={(e) => setExtapiInput(e.target.checked)}
                      data-testid="settings-extapi"
                    />
                    外部接口
                  </label>
                  <button className="extapi-link" onClick={() => setShowExtapiDoc(true)} data-testid="settings-extapi-doc">
                    详情
                  </button>
                </div>
              <div className="extapi-grid">
                <span>固定端口</span>
                <input
                  data-testid="settings-extapi-port"
                  value={extapiPortInput}
                  onChange={(e) => setExtapiPortInput(e.target.value)}
                  placeholder="留空 = 每次启动随机"
                  inputMode="numeric"
                  spellCheck={false}
                />
                <span>令牌</span>
                <div className="extapi-tok">
                  <input
                    data-testid="settings-extapi-token"
                    type="text"
                    value={extapiTokenInput}
                    onChange={(e) => setExtapiTokenInput(e.target.value)}
                    placeholder="留空 = 每次启动随机"
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <button
                    className="btn"
                    title="生成一个随机令牌填进去（固定下来，重启不变）"
                    onClick={() => setExtapiTokenInput(Array.from(crypto.getRandomValues(new Uint8Array(16))).map((b) => b.toString(16).padStart(2, '0')).join(''))}
                  >
                    生成
                  </button>
                </div>
                <span>局域网</span>
                <label className="set-switch">
                  <input
                    type="checkbox"
                    checked={extapiLanInput}
                    onChange={(e) => setExtapiLanInput(e.target.checked)}
                    data-testid="settings-extapi-lan"
                  />
                  允许局域网连接
                </label>
              </div>
              {extapiInput && extapiLanInput && (
                <div className="form-hint" data-testid="settings-extapi-lan-hint">
                  开了以后监听所有网卡，同一局域网里的设备（手机等）拿令牌就能直连。只在本机 / WSL 里用就别开；开的话建议同时固定令牌。
                </div>
              )}
              {(extapiInput ? !extapiInfo?.enabled : true) && (
                <div className="form-hint" data-testid="settings-extapi-info">
                  {extapiInput ? '保存后启动。' : '关闭：不起服务，外部程序发来的消息一律连不上。'}
                </div>
              )}
              {extapiInput && extapiInfo?.enabled && (
                <div className="extapi-cur">
                  <div>
                    <span>地址</span>
                    <code data-testid="settings-extapi-url">{extapiInfo.urls.join('\n')}</code>
                    <button className="btn" data-testid="settings-extapi-copy-url" onClick={() => extapiCopy('url', extapiInfo.urls[0] || '')}>
                      {extapiCopied === 'url' ? '已复制' : '复制'}
                    </button>
                  </div>
                  {extapiInfo.fallback && <div className="mochi-test-msg err">固定端口 {extapiInfo.fixedPort} 被占用，这次用的是随机端口。</div>}
                  <div>
                    <span>令牌</span>
                    <code data-testid="settings-extapi-token-cur">{extapiInfo.token}</code>
                    <button className="btn" data-testid="settings-extapi-copy-token" onClick={() => extapiCopy('token', extapiInfo.token)}>
                      {extapiCopied === 'token' ? '已复制' : '复制'}
                    </button>
                  </div>
                  {!extapiInfo.fixedToken && <div className="form-hint">这个令牌是本次启动随机生成的，重启 cc2desk 会变；想固定下来就在上面填一个。</div>}
                </div>
              )}
              </section>
              <UpdatePanel state={update} onInstall={() => api.updateInstall()} />
            </div>
            {/* 保存被拦下的原因贴着按钮显示，不会因为正文滚走了而看不见 */}
            {extapiErr && (
              <div className="form-hint mochi-test-msg err set-err" data-testid="settings-extapi-error">
                {extapiErr}
              </div>
            )}
            <div className="actions set-actions">
              <button className="btn" onClick={() => setShowSettings(false)}>
                取消
              </button>
              <button
                className="btn primary"
                onClick={() => {
                  // 外部接口：端口 1–65535（留空随机）；令牌 = 不含空白的可见字符（留空随机）。不合法就不保存，提示在下面
                  const extPort = extapiPortInput.trim()
                  const extTok = extapiTokenInput.trim()
                  if (extPort && (!/^\d{1,5}$/.test(extPort) || Number(extPort) < 1 || Number(extPort) > 65535)) {
                    setExtapiErr('外部接口的固定端口要在 1–65535 之间（留空 = 随机）')
                    return
                  }
                  if (extTok.length > 256 || /^.*[^\x21-\x7e].*$/u.test(extTok)) {
                    setExtapiErr('外部接口的令牌只能是不含空格的可见字符，最长 256 位（留空 = 随机）')
                    return
                  }
                  setExtapiErr('')
                  const ms = Math.max(1000, parseInt(refreshMsInput, 10) || 5000)
                  setRefreshMsInput(String(ms))
                  const mo = { enabled: mochiOnInput, url: mochiUrlInput.trim() }
                  setMochiTest(null)
                  api
                    // 主进程等外部接口起 / 停 / 重启完才回；回来时新端口已经能读了
                    .settingsSet({
                      refreshMs: ms,
                      wslUsers,
                      defaultMode: defaultModeInput,
                      mochi: mo,
                      extapi: extapiInput,
                      extapiPort: extPort ? Number(extPort) : 0,
                      extapiToken: extTok,
                      extapiLan: extapiLanInput
                    })
                    .then((s: { refreshMs: number; defaultMode?: 'tui' | 'visual'; mochi?: MochiCfg; extapi?: boolean }) => {
                      setRefreshMs(s.refreshMs)
                      const dm = s.defaultMode === 'tui' ? 'tui' : 'visual'
                      setDefaultMode(dm)
                      setDefaultModeInput(dm)
                      // 地址不合法会被 main 清空 → 回显清空后的
                      const m = s.mochi ?? mo
                      setMochi(m)
                      setMochiUrlInput(m.url)
                    })
                    loadExtapiInfo()
                  setShowSettings(false)
                }}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}
      {showSettings && showExtapiDoc && <ExtapiDoc info={extapiInfo} onClose={() => setShowExtapiDoc(false)} />}
      {showScheduler && <SchedulerPanel onClose={() => setShowScheduler(false)} />}
      {showCollab && (
        <CollabPanel
          workspaces={workspaces}
          groups={collabGroups}
          opening={collabOpening}
          onChanged={reloadCollab}
          onOpenAll={openCollabGroup}
          onCloseAll={closeCollabGroup}
          onClose={() => {
            setShowCollab(false)
            setCollabRev((r) => r + 1)
          }}
        />
      )}
    </div>
  )
}
