import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { HostKind, SessionMeta, TaskState, Workspace } from '../../shared/types'
import type { CollabGroup, CollabMember } from '../../shared/collab'
import { collabHostDisplay } from '../../shared/collab'
import { collabGroupViews, type CollabGroupView } from './collabView'
import { confirm } from './confirm'
import { Icon } from './icons'

// 右键菜单要传给 App 的会话上下文
export interface SessionSel {
  wsDir: string
  cwd: string
  sessionId: string
  title: string
  live: boolean
  host: HostKind
  wslUser?: string
  sshHost?: string
  extraArgs?: string[]
  settingsPath?: string
  fullPermissions?: boolean
  maxBudgetUsd?: number
  mode?: 'tui' | 'visual'
}

export type SessionAction = 'toggle' | 'copy' | 'settings' | 'delete' | 'migrateUser'

interface Props {
  workspaces: Workspace[]
  selection: { cwd: string; sessionId: string } | null
  onSelect: (sel: {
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
  }) => void
  onAction: (action: SessionAction, sel: SessionSel) => void
  onNewInDir: (ws: Workspace) => void
  // 目录右键「迁移目录…」：整工作区挪到新路径
  onMigrateDir: (ws: Workspace) => void
  onCloseAll: () => void
  // 手动刷新会话列表（全量重读，poll=false）。挪到会话区，让用户看出刷新只作用于列表。
  onRefresh: () => void
  // 批量操作（Shift 多选后）：关闭 / 删除选中会话
  onBatchClose: (sels: SessionSel[]) => void
  onBatchDelete: (sels: SessionSel[]) => void
  // 每会话任务状态（钩子驱动，四态）：sessionId → idle/running/completed/needs-confirm
  sessionState: Record<string, TaskState>
  // WSL 目录读不到时的降级提示（null = 不显示）。见 main/storage.ts getWslIssue。
  wslIssue?: string | null
  // 协作组：「协作组」选项卡按组列会话（成员对回侧栏会话）；组头上的「全部打开 / 全部关闭」。
  collabGroups: CollabGroup[]
  collabOpening: Set<string> // 正在「全部打开」的组 id
  onCollabOpenAll: (g: CollabGroup) => void
  onCollabCloseAll: (g: CollabGroup) => void
  onOpenCollabPanel: () => void // 「协作组」选项卡空状态里的「新建协作组」
}

// 四个选项卡：所有会话 / 打开的会话（有活进程）/ 最近使用（按 mtime 取前 N）/ 协作组（按协作组分组）
type Tab = 'all' | 'open' | 'recent' | 'collab'

// 会话树的一个节点：前三个选项卡是「目录」，协作组选项卡是「协作组」。
// 两层的形状一样（折叠、定位、多选、右键菜单都按节点 + 行处理），只是行的来源不同。
interface Row {
  s: SessionMeta
  ws: Workspace // 行所在的目录（打开 / 右键菜单要用它的 dir / cwd）
  alias: string // 协作组成员的组内名；普通目录的行是 ''
}
interface TreeNode {
  id: string // 目录 = host:dir；协作组 = collab:<组 id>（共用同一份折叠状态，不会撞）
  label: string
  cwd: string
  host: HostKind
  ws?: Workspace
  group?: CollabGroupView
  missing?: CollabMember[] // 会话已不在列表里的成员（只显示，不能点）
  rows: Row[]
}
const RECENT_N = 15
// 当前会话定位后的"跟随意"窗口：列表异步到达期间（其它目录的会话陆续进来）保持它在可视区
const LOCATE_FOLLOW_MS = 15000

// P2B⑤：状态过滤条（会话树上方）。映射 TaskState：
//   进行中=running / 需确认=needs-confirm / 已完成=completed / 全部=其余（idle+未知）
type StatusFilter = 'all' | 'running' | 'needs-confirm' | 'completed'
const STATUS_FILTERS: { key: StatusFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'running', label: '进行中' },
  { key: 'needs-confirm', label: '需确认' },
  { key: 'completed', label: '已完成' }
]
const STATUS_FILTER_KEY = 'cc2desk.sidebar.statusFilter'
// 侧栏目录折叠状态：记"折叠了哪些目录"（目录 id = 项目目录名）。只增不减地持久化，
// 目录被删掉后残留的 id 不碍事（查不到就当没折叠）。
const COLLAPSED_KEY = 'cc2desk.sidebar.collapsed'
// 侧栏宽度：右缘可拖（拖完记到 localStorage），双击手柄恢复默认
const WIDTH_KEY = 'cc2desk.sidebar.width'
const SB_DEFAULT = 280
const SB_MIN = 260
const SB_MAX = 480
// 夹到 [最小, 最大]，并且至少给右边留 400px（窗口很窄时不让侧栏把对话区挤没）
function clampWidth(w: number): number {
  const max = Math.max(SB_MIN, Math.min(SB_MAX, window.innerWidth - 400))
  return Math.round(Math.min(max, Math.max(SB_MIN, w)))
}
function readWidth(): number {
  try {
    const v = Number(localStorage.getItem(WIDTH_KEY))
    if (Number.isFinite(v) && v > 0) return clampWidth(v)
  } catch {
    /* localStorage 不可用 → 默认宽度 */
  }
  return SB_DEFAULT
}
function readCollapsed(): Set<string> {
  try {
    const a: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '[]')
    return new Set(Array.isArray(a) ? a.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

function readStatusFilter(): StatusFilter {
  try {
    const v = localStorage.getItem(STATUS_FILTER_KEY)
    if (v === 'running' || v === 'needs-confirm' || v === 'completed' || v === 'all') return v
  } catch {
    /* localStorage 不可用（隐私模式等）→ 默认全部 */
  }
  return 'all'
}
// 按状态过滤会话（纯前端）：非"全部"时只留该状态的会话，空目录剔除
function filterByStatus(
  workspaces: Workspace[],
  f: StatusFilter,
  sessionState: Record<string, TaskState>
): Workspace[] {
  if (f === 'all') return workspaces
  return workspaces
    .map((ws) => ({ ...ws, sessions: ws.sessions.filter((s) => sessionState[s.sessionId] === f) }))
    .filter((ws) => ws.sessions.length > 0)
}

// "所有会话" 搜索：命中目录（label/cwd）→ 该目录全部会话；命中会话（title）→ 只显示命中的会话
function filterAll(workspaces: Workspace[], query: string): Workspace[] {
  const q = query.trim().toLowerCase()
  if (!q) return workspaces
  return workspaces
    .map((ws) => {
      const dirHit = ws.label.toLowerCase().includes(q) || ws.cwd.toLowerCase().includes(q)
      if (dirHit) return ws // 命中目录 → 保留全部会话
      const sessions = ws.sessions.filter((s) => s.title.toLowerCase().includes(q))
      return { ...ws, sessions }
    })
    .filter((ws) => ws.sessions.length > 0)
}

// 按选项卡变换数据源（都保留「目录 → 会话」层级，只换会话集合）
// 稳定排序（"所有会话" / "打开的会话"）：host 本机→WSL→SSH，再按文件夹名、会话名。
// 不用 mtime 排——活动一变顺序就跳，用户看着乱。
const HOST_ORDER: Record<HostKind, number> = { windows: 0, wsl: 1, ssh: 2 }
function sortStable(workspaces: Workspace[]): Workspace[] {
  return [...workspaces]
    .sort((a, b) => HOST_ORDER[a.host] - HOST_ORDER[b.host] || a.label.localeCompare(b.label, 'zh'))
    .map((ws) => ({ ...ws, sessions: [...ws.sessions].sort((a, b) => a.title.localeCompare(b.title, 'zh')) }))
}

function viewWorkspaces(workspaces: Workspace[], tab: Tab, query: string): Workspace[] {
  if (tab === 'collab') return workspaces
  if (tab === 'all') return sortStable(filterAll(workspaces, query))
  if (tab === 'open') {
    return sortStable(
      workspaces
        .map((ws) => ({ ...ws, sessions: ws.sessions.filter((s) => s.live) }))
        .filter((ws) => ws.sessions.length > 0)
    )
  }
  // recent：全局按 mtime 取前 N，再按所属目录分组
  const all = workspaces.flatMap((ws) => ws.sessions.map((s) => ({ ws, s })))
  const top = all.sort((a, b) => b.s.mtime - a.s.mtime).slice(0, RECENT_N)
  const byWs = new Map<string, SessionMeta[]>()
  for (const { ws, s } of top) {
    if (!byWs.has(ws.id)) byWs.set(ws.id, [])
    byWs.get(ws.id)!.push(s)
  }
  return workspaces
    .filter((ws) => byWs.has(ws.id))
    .map((ws) => ({ ...ws, sessions: byWs.get(ws.id)!.sort((a, b) => b.mtime - a.mtime) }))
}

// 按 host 标徽标：wsl→WSL、ssh→SSH、windows→不显示（避免和以后的 SSH 远程混淆）
function hostBadge(host: HostKind): string | null {
  if (host === 'wsl') return 'WSL'
  if (host === 'ssh') return 'SSH'
  return null
}

// 圆点状态类：非活=灰（默认 .dot）；活会话按任务状态上色
//   running=绿脉冲、completed=橙、needs-confirm=黄、idle=绿（默认 live）
function dotClass(live: boolean, state: TaskState | undefined): string {
  if (!live) return 'dot'
  if (state === 'running') return 'dot running'
  if (state === 'completed') return 'dot done'
  if (state === 'needs-confirm') return 'dot confirm'
  return 'dot' // idle 或未知 → 绿（live 默认）
}

function fmtTime(ms: number): string {
  if (!ms) return ''
  const d = new Date(ms)
  const now = new Date()
  const sameDay = d.toDateString() === now.toDateString()
  if (sameDay) return d.toTimeString().slice(0, 5)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

const TABS: { key: Tab; label: string }[] = [
  { key: 'all', label: '所有会话' },
  { key: 'open', label: '打开的会话' },
  { key: 'recent', label: '最近使用' },
  { key: 'collab', label: '协作组' }
]

export function Sidebar({
  workspaces,
  selection,
  onSelect,
  onAction,
  onNewInDir,
  onMigrateDir,
  onCloseAll,
  onRefresh,
  onBatchClose,
  onBatchDelete,
  sessionState,
  wslIssue = null,
  collabGroups,
  collabOpening,
  onCollabOpenAll,
  onCollabCloseAll,
  onOpenCollabPanel
}: Props): JSX.Element {
  // 降级横幅可关；记"关掉的是哪条"，提示内容变了（比如从"已降级"变成"彻底失败"）会重新出现。
  const [dismissedIssue, setDismissedIssue] = useState<string | null>(null)
  const [tab, setTab] = useState<Tab>('all')
  const [query, setQuery] = useState('')
  // P2B⑤：状态过滤（持久化到 localStorage，默认"全部"）
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(readStatusFilter)
  const setFilter = (f: StatusFilter) => {
    setStatusFilter(f)
    try {
      localStorage.setItem(STATUS_FILTER_KEY, f)
    } catch {
      /* localStorage 不可用 → 仅本次会话生效 */
    }
  }
  // 目录折叠状态记"用户折叠了哪些"（持久化到 localStorage），没记的一律展开。
  // 以前是挂载时把当时已有的目录全塞进"展开集合"：列表是异步来的，本机目录先到、
  // WSL 目录后到，后到的永远不在集合里 —— 重启后 WSL 目录组总是折叠着，刚建的会话
  // 在侧栏里像是丢了。现在新目录默认展开，用户手动折叠过的跨重启保留。
  const [collapsed, setCollapsed] = useState<Set<string>>(readCollapsed)
  // 侧栏宽度：拖右缘手柄改，松手时才落盘（拖动过程中不写 localStorage）
  const [width, setWidth] = useState(readWidth)
  const [resizing, setResizing] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const onResizeDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    setResizing(true)
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const onResizeMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!resizing || !rootRef.current) return
    setWidth(clampWidth(e.clientX - rootRef.current.getBoundingClientRect().left))
  }
  const onResizeUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!resizing) return
    setResizing(false)
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    try {
      localStorage.setItem(WIDTH_KEY, String(width))
    } catch {
      /* localStorage 不可用 → 仅本次会话生效 */
    }
  }
  const onResizeDoubleClick = () => {
    setWidth(SB_DEFAULT)
    try {
      localStorage.setItem(WIDTH_KEY, String(SB_DEFAULT))
    } catch {
      /* localStorage 不可用 → 仅本次会话生效 */
    }
  }
  useEffect(() => {
    // 拖动中：整个窗口统一 col-resize 光标、禁止选中文字（见 styles.css .sb-resizing）
    document.body.classList.toggle('sb-resizing', resizing)
    if (!resizing) return
    const done = () => setResizing(false)
    window.addEventListener('pointerup', done)
    window.addEventListener('pointercancel', done)
    return () => {
      window.removeEventListener('pointerup', done)
      window.removeEventListener('pointercancel', done)
      document.body.classList.remove('sb-resizing')
    }
  }, [resizing])
  // 右键菜单：multi = 打开菜单时是否处于多选态（决定菜单操作"这一个"还是"选中的 N 个"）
  const [menu, setMenu] = useState<{ x: number; y: number; sel: SessionSel; multi: boolean } | null>(null)
  const [dirMenu, setDirMenu] = useState<{ x: number; y: number; ws: Workspace } | null>(null)
  // Shift 多选：sessionId → 该会话上下文（批量关闭/删除用）。
  // 用 ref 存"上一次点过的会话"，Shift+点 在两点之间做范围选（跨目录按显示顺序）。
  const [multiSel, setMultiSel] = useState<Map<string, SessionSel>>(() => new Map())
  const lastClickedRef = useRef<string | null>(null)

  const collabViews = useMemo(() => collabGroupViews(collabGroups, workspaces), [collabGroups, workspaces])
  const shown = useMemo<TreeNode[]>(() => {
    // 协作组选项卡：一组一个节点，成员按保存顺序列（成员对不上会话的留在 missing 里灰显）。
    // 状态过滤照常生效：组里没有该状态的成员 → 整组不显示。
    if (tab === 'collab') {
      const f = statusFilter
      return collabViews
        .map((v): TreeNode => {
          const hit = v.members.filter((x) => !!x.s)
          return {
            id: `collab:${v.g.id}`,
            label: v.g.name,
            cwd: '',
            host: 'windows',
            group: v,
            missing: v.members.filter((x) => !x.s).map((x) => x.m),
            rows: hit.filter((x) => f === 'all' || sessionState[x.s!.sessionId] === f).map((x) => ({ s: x.s!, ws: x.ws!, alias: x.m.alias }))
          }
        })
        .filter((n) => f === 'all' || n.rows.length > 0)
    }
    return filterByStatus(viewWorkspaces(workspaces, tab, query), statusFilter, sessionState).map(
      (ws): TreeNode => ({ id: ws.id, label: ws.label, cwd: ws.cwd, host: ws.host, ws, rows: ws.sessions.map((s) => ({ s, ws, alias: '' })) })
    )
  }, [workspaces, tab, query, statusFilter, sessionState, collabViews])
  // "打开的会话" 数量（决定「关闭全部」是否可用）
  const openCount = useMemo(
    () => workspaces.reduce((n, ws) => n + ws.sessions.filter((s) => s.live).length, 0),
    [workspaces]
  )

  // 底部状态条的计数：开着且在跑 / 等确认的会话数（按会话 id 去重）
  const liveCounts = useMemo(() => {
    const run = new Set<string>()
    const confirm_ = new Set<string>()
    for (const ws of workspaces)
      for (const s of ws.sessions) {
        if (!s.live) continue
        const st = sessionState[s.sessionId]
        if (st === 'running') run.add(s.sessionId)
        else if (st === 'needs-confirm') confirm_.add(s.sessionId)
      }
    return { running: run.size, confirm: confirm_.size }
  }, [workspaces, sessionState])

  const toggle = (id: string) => {
    setCollapsed((prev) => {
      const n = new Set(prev)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  }
  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed]))
    } catch {
      /* localStorage 不可用 → 仅本次会话生效 */
    }
  }, [collapsed])

  // 当前视图里所有可见会话（按显示顺序，跨目录展平）——Shift 范围选要用。
  const flatSessions = useMemo(() => {
    const out: { ws: Workspace; s: SessionMeta }[] = []
    for (const n of shown) for (const r of n.rows) out.push({ ws: r.ws, s: r.s })
    return out
  }, [shown])

  // 当前会话自动定位：选中会话变化（新建 / 点开 / 通知跳转）时，确保它所在目录是展开的，
  // 并把它滚进可视区。以前新建的 WSL 会话排在几十个本机目录下面，不展开也不滚，
  // 新建完在侧栏里找不到 —— 像是会话丢了。
  // 新会话要等首条消息落盘、列表刷新后才出现：没找到就等下次 shown 变化再找（locatedRef
  // 只在成功定位后记下，同一个会话只定位一次，用户手动折叠/滚动不会被拽回去）。
  const treeRef = useRef<HTMLDivElement>(null)
  const locatedRef = useRef('')
  // 定位成功后的"跟随意"窗口（ms）：这段时间里列表再变（其它目录的会话陆续加载进来、把刚定位的
  // 会话挤出可视区）就再滚一次。用户自己滚过 / 点过侧栏就停手，不跟他抢。
  const locateUntilRef = useRef(0)
  const selId = selection?.sessionId ?? ''
  useEffect(() => {
    if (!selId) return
    const hit = shown.find((n) => n.rows.some((r) => r.s.sessionId === selId))
    if (!hit) return
    if (locatedRef.current === selId) {
      // 已定位过：只在跟随意窗口内补滚
      if (Date.now() > locateUntilRef.current) return
    } else {
      locatedRef.current = selId
      locateUntilRef.current = Date.now() + LOCATE_FOLLOW_MS
      setCollapsed((prev) => (prev.has(hit.id) ? new Set([...prev].filter((x) => x !== hit.id)) : prev))
    }
    const scroll = () => treeRef.current?.querySelector(`.sess[data-sid="${CSS.escape(selId)}"]`)?.scrollIntoView({ block: 'nearest' })
    requestAnimationFrame(scroll) // 目录原本是折叠的：等展开后的提交
    setTimeout(scroll, 300)
  }, [selId, shown])
  // 用户主动滚动 / 点击侧栏树 → 结束跟随意（否则刚滚上去又被拽回来）
  const onUserTreeAction = () => {
    locateUntilRef.current = 0
  }

  // 点会话（对齐常规文件管理器手感）：
  //   Ctrl/⌘+点 = 切换单个（选中加、已选减），并设为锚点
  //   Shift+点   = 从锚点到当前做范围选（首末选）
  //   普通点    = 打开会话（多选保留，方便继续 Ctrl/Shift 选）
  const onSessionClick = (e: React.MouseEvent, ws: Workspace, s: SessionMeta) => {
    const sel: SessionSel = {
      wsDir: ws.dir,
      cwd: ws.cwd,
      sessionId: s.sessionId,
      title: s.title,
      live: s.live,
      host: s.host,
      wslUser: s.wslUser,
      sshHost: s.sshHost,
      extraArgs: s.extraArgs,
      settingsPath: s.settingsPath,
      fullPermissions: s.fullPermissions,
      maxBudgetUsd: s.maxBudgetUsd
    }
    // Ctrl/⌘+点：切换单个
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault()
      const n = new Map(multiSel)
      if (n.has(s.sessionId)) n.delete(s.sessionId)
      else n.set(s.sessionId, sel)
      lastClickedRef.current = s.sessionId
      setMultiSel(n)
      return
    }
    // Shift+点：范围选（锚点 → 当前）
    if (e.shiftKey) {
      e.preventDefault()
      const idx = flatSessions.findIndex((f) => f.s.sessionId === s.sessionId)
      const last = lastClickedRef.current
      const lastIdx = last ? flatSessions.findIndex((f) => f.s.sessionId === last) : -1
      const n = new Map(multiSel)
      if (last && lastIdx >= 0 && idx >= 0) {
        // 把 [min,max] 之间的会话都加进来
        const [a, b] = lastIdx <= idx ? [lastIdx, idx] : [idx, lastIdx]
        for (let i = a; i <= b; i++) {
          const f = flatSessions[i]
          n.set(f.s.sessionId, {
            wsDir: f.ws.dir,
            cwd: f.ws.cwd,
            sessionId: f.s.sessionId,
            title: f.s.title,
            live: f.s.live,
            host: f.s.host,
            wslUser: f.s.wslUser,
            sshHost: f.s.sshHost,
            extraArgs: f.s.extraArgs,
            settingsPath: f.s.settingsPath,
            fullPermissions: f.s.fullPermissions,
            maxBudgetUsd: f.s.maxBudgetUsd
          })
        }
      } else {
        // 无锚点：单独加这一个
        n.set(s.sessionId, sel)
      }
      lastClickedRef.current = s.sessionId
      setMultiSel(n)
      return
    }
    // 普通点击：打开会话（多选保留，方便继续 Ctrl/Shift 选）
    lastClickedRef.current = s.sessionId
    onSelect({
      wsDir: ws.dir,
      cwd: ws.cwd,
      sessionId: s.sessionId,
      title: s.title,
      host: s.host,
      wslUser: s.wslUser,
      sshHost: s.sshHost,
      extraArgs: s.extraArgs,
      settingsPath: s.settingsPath,
      fullPermissions: s.fullPermissions,
      maxBudgetUsd: s.maxBudgetUsd,
      mode: s.mode
    })
  }

  // 批量操作后清选择（删除/关闭都清；取消也清）
  const clearMultiSel = () => {
    setMultiSel(new Map())
    lastClickedRef.current = null
  }

  // 全选：把当前视图里所有可见会话都选上
  const selectAll = useCallback(() => {
    const n = new Map<string, SessionSel>()
    for (const { ws, s } of flatSessions) {
      n.set(s.sessionId, {
        wsDir: ws.dir,
        cwd: ws.cwd,
        sessionId: s.sessionId,
        title: s.title,
        live: s.live,
        host: s.host,
        wslUser: s.wslUser,
        sshHost: s.sshHost,
        extraArgs: s.extraArgs,
        settingsPath: s.settingsPath,
        fullPermissions: s.fullPermissions,
        maxBudgetUsd: s.maxBudgetUsd
      })
    }
    setMultiSel(n)
  }, [flatSessions])

  // Ctrl/⌘+A 全选（焦点在输入框/可编辑区时不抢，避免打断输入——与 App.tsx 的守卫对齐）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        const t = e.target as HTMLElement | null
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
        e.preventDefault()
        selectAll()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selectAll])

  // 右键菜单定位（夹在视口内，避免溢出）
  const menuX = menu ? Math.min(menu.x, window.innerWidth - 170) : 0
  const menuY = menu ? Math.min(menu.y, window.innerHeight - 170) : 0
  const dirMenuX = dirMenu ? Math.min(dirMenu.x, window.innerWidth - 170) : 0
  const dirMenuY = dirMenu ? Math.min(dirMenu.y, window.innerHeight - 120) : 0
  // 菜单里的会话是否正在运行（决定显示"开启"还是"关闭"）
  const menuOpen = !!menu && menu.sel.live

  return (
    <div className="sidebar" ref={rootRef} style={{ width }}>
      {/* 顶部工具区：页签 + 状态筛选 + 搜索 / 关闭全部 + 批量条。目录数挪到底部状态条 */}
      <div className="sb-top">
        <div className="tabs">
          {TABS.map((t) => (
            <button key={t.key} className={`tab ${tab === t.key ? 'active' : ''}`} onClick={() => setTab(t.key)}>
              {t.label}
            </button>
          ))}
        </div>
        {wslIssue && wslIssue !== dismissedIssue && (
          <div className="wsl-issue" role="alert">
            <Icon name="info" style={{ flex: 'none', marginTop: 2 }} />
            <span className="wsl-issue-text">{wslIssue}</span>
            <button className="wsl-issue-close" title="不再提示（WSL 状态变化后会重新出现）" onClick={() => setDismissedIssue(wslIssue)}>
              ×
            </button>
          </div>
        )}
        {/* P2B⑤：状态过滤条（全部 / 进行中 / 需确认 / 已完成），行尾带刷新 */}
        <div className="status-filter">
          {STATUS_FILTERS.map((f) => (
            <button
              key={f.key}
              className={`sf-btn ${statusFilter === f.key ? 'active' : ''}`}
              onClick={() => setFilter(f.key)}
            >
              {f.label}
            </button>
          ))}
          <button className="refresh-btn" onClick={onRefresh} title="刷新会话列表（仅重读列表，不影响运行中的会话）">
            <Icon name="refresh" />
          </button>
        </div>
      {tab === 'all' && (
        <div className="search-row">
          <input
            className="search-input"
            placeholder="搜索目录 / 会话…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      )}
      {tab === 'open' && (
        <div className="open-actions">
          <button className="close-all-btn" disabled={openCount === 0} onClick={onCloseAll}>
            关闭全部{openCount > 0 ? `（${openCount}）` : ''}
          </button>
        </div>
      )}
      {multiSel.size > 0 && (
        <div className="batch-bar">
          <span className="batch-count">已选 {multiSel.size}</span>
          <button className="batch-btn" onClick={selectAll} title="Ctrl+A">
            全选
          </button>
          <button
            className="batch-btn"
            onClick={() => {
              onBatchClose([...multiSel.values()])
              clearMultiSel()
            }}
          >
            关闭
          </button>
          <button
            className="batch-btn danger"
            onClick={async () => {
              const n = multiSel.size
              if (await confirm(`删除选中的 ${n} 个会话？\n\n这会删掉它们的记录（jsonl），不可恢复。`)) {
                onBatchDelete([...multiSel.values()])
                clearMultiSel()
              }
            }}
          >
            删除
          </button>
          <button className="batch-btn" onClick={clearMultiSel}>
            取消
          </button>
        </div>
      )}
      </div>
      <div className="tree" ref={treeRef} onWheel={onUserTreeAction} onPointerDown={onUserTreeAction}>
        {shown.length === 0 && tab === 'collab' && (
          <div className="collab-empty" data-testid="collab-empty">
            {collabViews.length === 0 ? (
              <>
                <div>还没有协作组。把要一起干活的会话编成一组，就能一键全开 / 全关。</div>
                <button className="btn small" onClick={onOpenCollabPanel} data-testid="collab-open-panel">
                  新建协作组
                </button>
              </>
            ) : statusFilter !== 'all' ? (
              `没有「${STATUS_FILTERS.find((f) => f.key === statusFilter)?.label}」的会话。`
            ) : (
              '协作组里还没有能打开的会话。'
            )}
          </div>
        )}
        {shown.length === 0 && tab !== 'collab' && (
          <div style={{ padding: 16, color: 'var(--text-faint)', fontSize: 13 }}>
            {statusFilter !== 'all'
              ? `没有「${STATUS_FILTERS.find((f) => f.key === statusFilter)?.label}」的会话。`
              : tab === 'open'
                ? '没有打开的会话。'
                : tab === 'recent'
                  ? '还没有会话。'
                  : '还没有会话。点“新建会话”开始。'}
          </div>
        )}
        {shown.map((n) => {
          const isOpen = !collapsed.has(n.id)
          const ws = n.ws
          const v = n.group
          const busy = !!v && collabOpening.has(v.g.id)
          return (
            <div key={n.id} className={`ws ${isOpen ? 'open' : ''} ${v ? 'collab-node' : ''}`} data-group={v?.g.name}>
              <div
                className="ws-head"
                // 悬停标题：协作组看协作说明；目录看完整路径（路径不单独占一行）
                title={v ? (v.g.brief.trim() || undefined) : n.cwd}
                data-cwd={v ? undefined : n.cwd}
                onClick={() => toggle(n.id)}
                onContextMenu={
                  ws
                    ? (e) => {
                        e.preventDefault()
                        setDirMenu({ x: e.clientX, y: e.clientY, ws })
                      }
                    : undefined // 协作组节点没有目录菜单（新建会话 / 迁移目录对它没意义）
                }
              >
                <span className="caret">
                  <Icon name={v ? 'swap' : 'chev-r'} size={14} />
                </span>
                <span className="ws-name">
                  <Icon name="folder" />
                  <span className="ws-label">{n.label}</span>
                </span>
                {hostBadge(n.host) && <span className="remote-badge">{hostBadge(n.host)}</span>}
                {v && (
                  <>
                    <span className="collab-count" title="开着的成员数 / 成员总数">
                      {v.live}/{v.total} 已开
                    </span>
                    <button
                      className="collab-node-btn"
                      disabled={busy || v.present === 0}
                      onClick={(e) => {
                        e.stopPropagation() // 别顺手把组折叠了
                        if (v.allOpen) onCollabCloseAll(v.g)
                        else onCollabOpenAll(v.g)
                      }}
                      title={v.allOpen ? '关闭组里所有开着的会话' : '在后台把组里没开着的会话按内置模式打开（已经开着的不动）'}
                      data-testid="collab-node-toggle"
                      data-mode={v.allOpen ? 'close' : 'open'}
                    >
                      {busy ? '打开中…' : v.allOpen ? '全部关闭' : '全部打开'}
                    </button>
                  </>
                )}
              </div>
              {isOpen && (
                <div className="sessions">
                  {n.rows.map((r) => {
                    const s = r.s
                    const cwd = r.ws.cwd
                    // "选中"= 当前打开的会话（高亮）；"live"= 有活进程（绿点），两者独立
                    const open = !!selection && selection.sessionId === s.sessionId && selection.cwd === cwd
                    const multi = multiSel.has(s.sessionId)
                    const sel: SessionSel = {
                      wsDir: r.ws.dir,
                      cwd,
                      sessionId: s.sessionId,
                      title: s.title,
                      live: s.live,
                      host: s.host,
                      wslUser: s.wslUser,
                      sshHost: s.sshHost,
                      extraArgs: s.extraArgs,
                      settingsPath: s.settingsPath,
                      fullPermissions: s.fullPermissions,
                      maxBudgetUsd: s.maxBudgetUsd
                    }
                    return (
                      <div
                        key={s.sessionId}
                        data-sid={s.sessionId}
                        className={`sess ${open ? 'active' : ''} ${s.live ? 'live' : ''} ${multi ? 'multi' : ''}`}
                        onClick={(e) => onSessionClick(e, r.ws, s)}
                        onContextMenu={(e) => {
                          e.preventDefault()
                          setMenu({ x: e.clientX, y: e.clientY, sel, multi: multiSel.size > 0 })
                        }}
                      >
                        <span className={dotClass(s.live, sessionState[s.sessionId])} />
                        {v ? (
                          // 协作组成员行：组内名（粗）+ 会话标题（淡）+ 主机徽标（本机 / WSL / SSH 都标，组里常混着）
                          <>
                            <span className="sess-alias" title={`组内名：${r.alias}　职责：${v.g.members.find((m) => m.alias === r.alias)?.role || '—'}`}>
                              {r.alias}
                            </span>
                            <span className="title">{s.title}</span>
                            <span className="remote-badge collab-host" title={collabHostDisplay({ host: s.host, wslUser: s.wslUser, sshHost: s.sshHost })}>
                              {collabHostDisplay({ host: s.host, wslUser: s.wslUser, sshHost: s.sshHost })}
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="title">{s.title}</span>
                            {s.wslUser && <span className="user-tag" title={`WSL 用户：${s.wslUser}`}>{s.wslUser}</span>}
                          </>
                        )}
                        <span className="time">{fmtTime(s.mtime)}</span>
                      </div>
                    )
                  })}
                  {v &&
                    n.missing!.map((m) => (
                      <div key={`missing:${m.sessionId}`} className="sess collab-missing" title={`会话 ${m.sessionId.slice(-8)} 已不在列表里（被删了？）。编辑协作组可以把它移出。`}>
                        <span className="dot" />
                        <span className="sess-alias">{m.alias}</span>
                        <span className="title">找不到会话</span>
                      </div>
                    ))}
                </div>
              )}
            </div>
          )
        })}
      </div>

      {/* 会话右键菜单：多选态下操作"选中的 N 个"，否则操作"这一个" */}
      {menu &&
        (() => {
          const multi = menu.multi
          const n = multiSel.size
          const sels = [...multiSel.values()]
          const close = () => setMenu(null)
          return (
            <>
              <div className="ctx-backdrop" onClick={close} />
              <div className="ctx-menu" style={{ left: menuX, top: menuY }}>
                {multi ? (
                  <>
                    <div className="ctx-item" onClick={() => { onBatchClose(sels); clearMultiSel(); close() }}>
                      关闭选中（{n}）
                    </div>
                    <div
                      className="ctx-item danger"
                      onClick={async () => {
                        if (await confirm(`删除选中的 ${n} 个会话？\n\n这会删掉它们的记录（jsonl），不可恢复。`)) {
                          onBatchDelete(sels)
                          clearMultiSel()
                        }
                        close()
                      }}
                    >
                      删除选中（{n}）
                    </div>
                    <div className="ctx-item" onClick={() => { clearMultiSel(); close() }}>
                      取消选择
                    </div>
                  </>
                ) : (
                  <>
                    <div className="ctx-item" onClick={() => { onAction('toggle', menu.sel); close() }}>
                      {menuOpen ? '关闭' : '开启'}
                    </div>
                    <div className="ctx-item" onClick={() => { onAction('copy', menu.sel); close() }}>
                      复制会话
                    </div>
                    <div className="ctx-item" onClick={() => { onAction('settings', menu.sel); close() }}>
                      设置
                    </div>
                    {menu.sel.host === 'wsl' && (
                      <div className="ctx-item" onClick={() => { onAction('migrateUser', menu.sel); close() }}>
                        迁移用户…
                      </div>
                    )}
                    <div className="ctx-item danger" onClick={() => { onAction('delete', menu.sel); close() }}>
                      删除
                    </div>
                  </>
                )}
              </div>
            </>
          )
        })()}

      {/* 目录右键菜单 */}
      {dirMenu && (
        <>
          <div className="ctx-backdrop" onClick={() => setDirMenu(null)} />
          <div className="ctx-menu" style={{ left: dirMenuX, top: dirMenuY }}>
            <div
              className="ctx-item"
              onClick={() => {
                onNewInDir(dirMenu.ws)
                setDirMenu(null)
              }}
            >
              新建会话
            </div>
            <div
              className="ctx-item"
              onClick={() => {
                onMigrateDir(dirMenu.ws)
                setDirMenu(null)
              }}
            >
              迁移目录…
            </div>
          </div>
        </>
      )}

      {/* 底部状态条：目录 / 协作组数量，右侧是全部目录里进行中、等确认的会话数（都是 0 就不占位） */}
      <div className="sb-foot">
        <span className="sb-count">{tab === 'collab' ? `${collabViews.length} 个协作组` : `${workspaces.length} 个目录`}</span>
        {tab !== 'collab' && liveCounts.running > 0 && (
          <span className="sb-live run">
            <i />
            {liveCounts.running} 进行中
          </span>
        )}
        {tab !== 'collab' && liveCounts.confirm > 0 && (
          <span className="sb-live confirm">
            <i />
            {liveCounts.confirm} 需确认
          </span>
        )}
      </div>
      <div
        className="sb-resize"
        title="拖动调整侧栏宽度，双击恢复默认"
        onPointerDown={onResizeDown}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
        onDoubleClick={onResizeDoubleClick}
      />
    </div>
  )
}
