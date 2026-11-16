import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChatMessage, HostKind, LiveEvent, SessionStatus, TaskState, Workspace } from '../../shared/types'
import { Sidebar, type SessionAction, type SessionSel } from './Sidebar'
import { ChatView } from './ChatView'
import { NewSessionModal } from './NewSessionModal'
import { Terminal } from './Terminal'
import { FileViewer, disposeFileModel } from './FileViewer'
import { FileTree } from './FileTree'
import { SettingsFilesPanel, SettingsFilePicker } from './SettingsFiles'
import { mergeMessages } from './merge'

// preload 暴露的 API（见 preload/index.ts）
const api = (window as any).cc2desk

interface Selection {
  wsDir: string // 编码后的目录名（如 D--IDEA-me-...）
  cwd: string
  sessionId: string
  title: string
  host: HostKind
  wslUser?: string // WSL 会话的用户（空 = 默认用户）；起 pty / 读历史时带上
  extraArgs?: string[] // 该会话的额外参数（sidecar 持久化，开启时带上）
  settingsPath?: string // 该会话的 settings 文件路径（sidecar 持久化，开启时带上）
  fullPermissions?: boolean // 完全权限（--dangerously-skip-permissions，sidecar 持久化，开启时带上）
  ptyId?: string // 新会话的 ptyId（tui-new-<tok>）；已有会话可省，按 sessionId 推导
}

// 一个会话对应的 ptyId：新会话用创建时定的 ptyId（tui-new-<tok>，回填后不变），
// 已有会话按 sessionId 推导（tui-<sessionId>）。ptyId 是"活进程"的稳定身份，
// openTui 以它为键，回填 sessionId 时 ptyId 不变，<Terminal> 不会重挂。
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
  const [status, setStatus] = useState<SessionStatus>('idle')
  // 每会话任务状态（钩子驱动，四态）：sessionId → idle/running/completed/needs-confirm
  const [sessionState, setSessionState] = useState<Record<string, TaskState>>({})
  const [input, setInput] = useState('')
  const [showNew, setShowNew] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errMsg, setErrMsg] = useState('')
  const [toast, setToast] = useState('')
  // 打开着的 TUI 会话（key = ptyId → 该会话的 Selection）。模式是"每会话"的：
  // 一个会话在 TUI 里就在这个 map 里，切走只是隐藏视图，进程/pty 继续跑。
  const [openTui, setOpenTui] = useState<Record<string, Selection>>({})
  // 当前新会话的 token（ptyId = tui-new-<tok>）。新会话没有 sessionId，用 tok 当稳定身份，
  // 回填真实 id 后 ptyId 不变（避免 <Terminal> 重挂）。
  const [newTok, setNewTok] = useState('')
  const newTokRef = useRef('')
  useEffect(() => {
    newTokRef.current = newTok
  }, [newTok])
  // 新会话「信任目录」瞬时提示（新目录首次起 claude 会问是否信任，提示用户在终端确认）
  const [trustHint, setTrustHint] = useState(false)
  // 会话「设置」弹窗：名称 + 额外参数 + settings 文件路径（合并写 sidecar，下次开启带上）
  const [settings, setSettings] = useState<
    { sel: SessionSel; title: string; extra: string; settingsPath: string; fullPermissions: boolean } | null
  >(null)
  // 目录右键「新建会话」：预填该目录的 cwd + host
  const [newInDir, setNewInDir] = useState<Workspace | null>(null)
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
  const openTuiRef = useRef<Record<string, Selection>>({})
  const workspacesRef = useRef<Workspace[]>([])
  useEffect(() => {
    selectionRef.current = selection
  }, [selection])
  useEffect(() => {
    openTuiRef.current = openTui
  }, [openTui])
  useEffect(() => {
    workspacesRef.current = workspaces
  }, [workspaces])

  // 当前选中会话是否处于 TUI 模式
  const curKey = selection ? ptyIdOf(selection) : ''
  const currentIsTui = !!selection && !!openTui[curKey]

  // 切到 TUI：停掉该会话的可视化进程（同一会话 visual/TUI 互斥），
  // 把会话加入 openTui —— 对应 <Terminal> 挂载时幂等起 pty（resume 续接同一会话）。
  const switchToTui = useCallback(() => {
    const sel = selectionRef.current
    if (!sel) return
    if (sel.host === 'ssh') {
      setErrMsg('该会话在 SSH 远程上，TUI 模式暂不支持。')
      return
    }
    if (!ptyIdOf(sel)) {
      setErrMsg('该会话无法进入 TUI。')
      return
    }
    api.kill(sel.sessionId) // 切到 TUI 前真杀可视化进程（同一会话 visual/TUI 互斥）
    setOpenTui((prev) => ({ ...prev, [ptyIdOf(sel)]: sel }))
    setBusy(false)
    setStatus('running')
  }, [])

  // 切回可视化：停该会话的 pty，从 openTui 移除（对应 <Terminal> 卸载，但 pty 已停），
  // 起可视化 idle 进程（后台待命，幂等），重读 jsonl。
  const switchToVisual = useCallback(async () => {
    const sel = selectionRef.current
    if (!sel) return
    api.ptyStop(ptyIdOf(sel))
    setOpenTui((prev) => {
      const n = { ...prev }
      delete n[ptyIdOf(sel)]
      return n
    })
    setErrMsg('')
    // 起可视化 idle 进程（同一会话 visual/TUI 互斥，pty 已停）
    if (sel.host !== 'ssh' && sel.sessionId) {
      api.startSessionIdle({
        host: sel.host,
        cwd: sel.cwd,
        resumeId: sel.sessionId,
        extraArgs: sel.extraArgs,
        settingsPath: sel.settingsPath,
        wslUser: sel.wslUser,
        fullPermissions: sel.fullPermissions
      })
    }
    if (sel.sessionId) {
      setMessages(await api.readHistory(sel.wsDir, sel.sessionId, sel.host, sel.wslUser))
    } else {
      setMessages([])
    }
  }, [])

  // 把 tool_use + tool_result 合并成工具卡片（历史与实时流都走这里）
  const merged = useMemo(() => mergeMessages(messages), [messages])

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
        dir = await api.isDir(sel.cwd, path)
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
    setBusy(false)
    setStatus('stopped')
  }, [])

  // 应用设置：轮询间隔（毫秒）+ WSL 监听用户。改设置后动态生效（重设 interval / 下次轮询按新用户读）。
  const [refreshMs, setRefreshMs] = useState(5000)
  const [showSettings, setShowSettings] = useState(false)
  const [wslUsers, setWslUsers] = useState<string[]>([])
  const [newWslUser, setNewWslUser] = useState('')
  const [refreshMsInput, setRefreshMsInput] = useState('5000')

  // 自动轮询：poll=true，死会话吃缓存（0 IO），只重读 live（jsonl 在写，会变）。
  const refresh = useCallback(async () => {
    setWorkspaces(await api.listWorkspaces(true))
  }, [])
  // 手动刷新 / 变更后：poll=false，全量重读并重建死会话缓存（rename/saveMeta 改了死会话的
  // sidecar，poll=true 会吃旧缓存，所以变更后的刷新必须走全量）。
  const refreshFull = useCallback(async () => {
    setWorkspaces(await api.listWorkspaces(false))
  }, [])

  // 关闭全部：批量停掉所有 live 会话（可视化进程 + TUI pty），清空 openTui 与选中
  const closeAllSessions = useCallback(() => {
    const live = workspacesRef.current.flatMap((ws) =>
      ws.sessions.filter((s) => s.live).map((s) => s.sessionId)
    )
    if (live.length === 0) return
    if (!window.confirm(`关闭全部 ${live.length} 个打开的会话？`)) return
    for (const id of live) {
      api.kill(id)
      api.ptyStopBySession(id)
    }
    setOpenTui({})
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

  // 启动时读应用设置：轮询间隔 + WSL 监听用户（回显到设置弹窗）。
  useEffect(() => {
    api.settingsGet().then((s: { refreshMs: number; wslUsers: string[] }) => {
      setRefreshMs(s.refreshMs)
      setRefreshMsInput(String(s.refreshMs))
      setWslUsers(s.wslUsers)
    })
  }, [])

  // 新会话 TUI 回填：onNewSession 已同步快照该 cwd 下已有 session id；之后每次 workspaces 更新，
  // 若该 cwd 出现快照外的新 id → 采纳（回填 selection + openTui 的 sessionId，ptyAdopt 点亮绿圆，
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
    setOpenTui((prev) => {
      const cur = prev[`tui-new-${tok}`]
      if (!cur) return prev
      return { ...prev, [`tui-new-${tok}`]: { ...cur, sessionId: realId, wsDir } }
    })
    // 存 extraArgs + settingsPath + fullPermissions 到 sidecar（下次开启带上）
    if (sel.extraArgs?.length || sel.settingsPath || sel.fullPermissions) {
      api.saveMeta(
        wsDir,
        realId,
        {
          ...(sel.extraArgs?.length ? { extraArgs: sel.extraArgs } : {}),
          ...(sel.settingsPath ? { settingsPath: sel.settingsPath } : {}),
          ...(sel.fullPermissions ? { fullPermissions: true } : {})
        },
        sel.host,
        sel.wslUser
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
      extraArgs?: string[]
      settingsPath?: string
      fullPermissions?: boolean
    }) => {
      // 多会话并发：切走不停上一个会话的进程。不同会话各写各的 jsonl，互不冲突。
      const host = sel.host
      setSelection({ ...sel, host })
      setBusy(false)
      setErrMsg('')
      // 默认 TUI：非 SSH 且有 sessionId 的会话，点开即进 TUI（<Terminal> 挂载时幂等起 pty --resume）。
      // 不再在打开时起可视化 idle 进程 —— 切到可视化时才起（见 switchToVisual）。
      // SSH 会话 TUI 不支持 → 只读可视化（读历史）。
      if (host !== 'ssh' && sel.sessionId) {
        setOpenTui((prev) => (prev[ptyIdOf(sel)] ? prev : { ...prev, [ptyIdOf(sel)]: sel }))
        setStatus('running')
        return
      }
      setStatus('idle')
      setMessages(await api.readHistory(sel.wsDir, sel.sessionId, host, sel.wslUser))
    },
    []
  )

  // 实时事件接线（只建一次）
  useEffect(() => {
    const off = api.onEvent((ev: LiveEvent) => {
      // state 事件是"每会话"的（驱动侧边栏圆点），跟"当前选中谁"无关 ——
      // 后台会话也要更新它的圆点（否则"需要确认"的蓝圆在没选中的会话上永远不亮）。
      // 所以 state 先于"是否选中会话"的守卫处理，无条件应用。
      if (ev.type === 'state') {
        setSessionState((prev) => ({ ...prev, [ev.sessionId]: ev.state }))
        return
      }
      const sel = selectionRef.current
      if (!sel) return
      // 新会话：sessionId 还没回填（空），采纳第一个带真实 id 的事件
      let curId = sel.sessionId
      if (!curId && ev.sessionId) {
        curId = ev.sessionId
        selectionRef.current = { ...sel, sessionId: curId }
        setSelection((p) => (p ? { ...p, sessionId: curId } : p))
      }
      if (ev.sessionId !== curId) return
      if (ev.type === 'event') {
        setMessages((prev) => [...prev, ev.event])
      } else if (ev.type === 'status') {
        setStatus(ev.status)
        if (ev.status === 'idle') setBusy(false)
      } else if (ev.type === 'error') {
        setStatus('error')
        setBusy(false)
        setErrMsg(ev.message)
      }
    })
    return off
  }, [])

  // 前台跟踪：选中会话变化时告诉 main（驱动状态机"已读"：切到某会话 → 清它的未读）
  useEffect(() => {
    api.setForeground(selection?.sessionId ?? null)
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
        fullPermissions: s.fullPermissions
      })
    })
    return off
  }, [openSession])

  // 新建会话：直接进 TUI（起一个无 resume 的交互 claude），轮询 projects 回填真实 session id。
  // 新会话没有 id，用 tok 当稳定身份（ptyId = tui-new-<tok>），回填后 ptyId 不变。
  const onNewSession = useCallback(
    (cwd: string, host: HostKind, extraArgs?: string[], settingsPath?: string, wslUser?: string, fullPermissions?: boolean) => {
      setShowNew(false)
      setNewInDir(null)
      if (host === 'ssh') {
        // SSH 暂不支持 TUI 驱动：回落到可视化（等首条消息才起进程）
        setSelection({ wsDir: '', cwd, sessionId: '', title: '新会话', host, extraArgs, settingsPath, fullPermissions })
        setMessages([])
        setStatus('idle')
        setErrMsg('')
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
        ptyId
      }
      // 立刻快照该 cwd 下已有 id（同步，趁新会话 jsonl 还没落盘）。回填时找快照外的新 id。
      const ws = workspacesRef.current.find((w) => w.cwd === cwd && w.host === host)
      newSnapshotRef.current = new Set(ws ? ws.sessions.map((s) => s.sessionId) : [])
      setNewTok(tok)
      setSelection(sel)
      setOpenTui((prev) => ({ ...prev, [ptyId]: sel }))
      setMessages([])
      setStatus('running')
      setErrMsg('')
      // 新目录首次起 claude 会问「是否信任此目录」：给一条瞬时提示（用户在终端里确认即可）
      setTrustHint(true)
    },
    []
  )

  // 右键菜单动作：开启/关闭、复制、重命名、删除
  const onSessionAction = useCallback(
    (action: SessionAction, sel: SessionSel) => {
      if (action === 'toggle') {
        if (sel.live) {
          // 关闭：真杀可视化进程 + 停 TUI pty（按 sessionId 停，兼容新建会话的 tui-new-<tok>），
          // 移除 TUI 挂载（按 sessionId 匹配，不依赖 ptyId 形态），若删的是当前会话则取消选中
          api.kill(sel.sessionId)
          api.ptyStopBySession(sel.sessionId)
          setOpenTui((prev) => {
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
            fullPermissions: sel.fullPermissions
          })
        }
        return
      }
      if (action === 'copy') {
        // 复制会话：复制 jsonl 成一份新 sessionId，保留全部上下文（对齐 claude 的 --fork-session）
        api
          .copySession(sel.wsDir, sel.sessionId, sel.host, sel.wslUser)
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
        // 打开「设置」弹窗：名称 + 额外参数 + settings 文件路径 + 完全权限（都从 sidecar 读）
        setSettings({
          sel,
          title: sel.title,
          extra: (sel.extraArgs ?? []).join(' '),
          settingsPath: sel.settingsPath ?? '',
          fullPermissions: !!sel.fullPermissions
        })
        return
      }
      if (action === 'delete') {
        if (!window.confirm(`删除会话「${sel.title}」？\n\n这会删掉它的记录（jsonl），不可恢复。`)) return
        if (sel.live) {
          api.kill(sel.sessionId)
          api.ptyStopBySession(sel.sessionId)
          setOpenTui((prev) => {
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
        api.deleteSession(sel.wsDir, sel.sessionId, sel.host, sel.wslUser).then(refreshFull)
      }
    },
    [openSession, refreshFull]
  )

  // 批量关闭：停掉选中里所有 live 会话（可视化进程 + TUI pty），清 openTui。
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
      setOpenTui((prev) => {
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
      setOpenTui((prev) => {
        const n: Record<string, Selection> = {}
        for (const [k, v] of Object.entries(prev)) if (!ids.has(v.sessionId)) n[k] = v
        return n
      })
      const cur = selectionRef.current
      if (cur && ids.has(cur.sessionId)) {
        setSelection(null)
        setMessages([])
      }
      Promise.all(sels.map((s) => api.deleteSession(s.wsDir, s.sessionId, s.host, s.wslUser))).then(refreshFull)
    },
    [refreshFull]
  )

  // 发送消息：进程活着就 send；不活着就 startSession（带第一条消息，新建或 resume 统一走这条）
  const send = useCallback(async () => {
    const text = input.trim()
    const sel = selectionRef.current
    if (!text || !sel) return
    // SSH 暂不支持驱动（WSL 已支持）
    if (sel.host === 'ssh') {
      setErrMsg('该会话在 SSH 远程上，暂不支持继续对话，仅可查看历史。')
      return
    }
    setInput('')
    setBusy(true)
    setStatus('running')
    setErrMsg('')
    setMessages((prev) => [
      ...prev,
      { id: `local-${Date.now()}`, kind: 'user', text, timestamp: Date.now() }
    ])
    try {
      if (sel.sessionId && (await api.isLive(sel.sessionId))) {
        api.send(sel.sessionId, text)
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
            fullPermissions: sel.fullPermissions
          },
          text
        )
        // 回填真实 session_id
        setSelection((prev) => (prev ? { ...prev, sessionId: id } : prev))
        selectionRef.current = { ...sel, sessionId: id }
        refreshFull()
      }
    } catch (e: any) {
      setStatus('error')
      setBusy(false)
      setErrMsg(e?.message ?? String(e))
    }
  }, [input, refreshFull])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  return (
    <div className="app">
      <div className="titlebar">
        <span className="logo">◆ cc2desk</span>
        <span className="cwd">{selection ? selection.cwd : '未选择会话'}</span>
        <span className="spacer" />
        {selection && (
          <div className="mode-toggle">
            <button
              className={`mode-btn ${!currentIsTui ? 'active' : ''}`}
              onClick={() => currentIsTui && switchToVisual()}
            >
              可视化
            </button>
            <button
              className={`mode-btn ${currentIsTui ? 'active' : ''}`}
              onClick={() => !currentIsTui && switchToTui()}
              disabled={selection.host === 'ssh'}
              title={selection.host === 'ssh' ? 'TUI 暂不支持 SSH 会话' : undefined}
            >
              TUI
            </button>
          </div>
        )}
        <button className="btn" onClick={() => setShowNew(true)}>
          + 新建会话
        </button>
        <button className="btn gear-btn" onClick={() => setShowSettings(true)} title="设置">
          ⚙
        </button>
      </div>
      <div className="body">
        <Sidebar
          workspaces={workspaces}
          selection={selection}
          onSelect={openSession}
          onAction={onSessionAction}
          onNewInDir={(ws) => setNewInDir(ws)}
          onCloseAll={closeAllSessions}
          onRefresh={refreshFull}
          onBatchClose={onBatchClose}
          onBatchDelete={onBatchDelete}
          sessionState={sessionState}
        />
        <div className="main-area">
          {/* 可视化视图：当前会话在 TUI 时隐藏（不卸载，保留输入/滚动状态） */}
          <div className={`pane ${currentIsTui ? 'hidden' : ''}`}>
            <ChatView
              messages={merged}
              status={status}
              busy={busy}
              errMsg={errMsg}
              input={input}
              setInput={setInput}
              onSend={send}
              onStop={onStop}
              onOpenFile={onOpenFile}
              bottomRef={bottomRef}
              hasSelection={!!selection}
              readOnly={selection ? selection.host === 'ssh' : false}
              title={selection?.title ?? ''}
              cwd={selection?.cwd ?? ''}
              host={selection?.host ?? 'windows'}
            />
          </div>
          {/* 所有打开的 TUI 会话：切走的隐藏（display:none），进程/pty 继续跑，切回即显示 */}
          {Object.entries(openTui).map(([key, sel]) => {
            const isCur = !!selection && key === ptyIdOf(selection)
            return (
              <div key={key} className={`pane tui-wrap ${isCur ? '' : 'hidden'}`}>
                <div className="chat-head">
                  <span className="title">{sel.title || '新会话'}</span>
                </div>
                {trustHint && isCur && (
                  <div className="trust-hint">
                    新目录首次使用：若终端提示「是否信任此目录」，请在终端里按 1 / Enter 确认。
                    <button className="trust-hint-x" onClick={() => setTrustHint(false)}>
                      知道了
                    </button>
                  </div>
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
                  onExit={() => {
                    // 该 TUI 退出：移除挂载（视图回落到可视化），pty 已自行结束。
                    // 只有当前会话的退出才重置共享 status（后台会话退出不动当前状态）。
                    setOpenTui((prev) => {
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
                    if (isCur) setStatus('idle')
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
            <FileTree cwd={selection.cwd} onOpenFile={(rel) => onOpenFile(rel)} reveal={treeReveal ?? undefined} />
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
              <FileViewer
                cwd={selection.cwd}
                filePath={activeTab}
                line={tabs.find((t) => t.path === activeTab)?.line}
                fullscreen={viewerFullscreen}
                onToggleFullscreen={() => setViewerFullscreen((f) => !f)}
              />
            ) : (
              <div className="viewer viewer-empty">
                <div className="viewer-empty-inner">
                  <div className="viewer-empty-icon">📄</div>
                  <div>点文件树或对话里的文件路径<br />在此查看</div>
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="viewer viewer-empty" style={{ width: viewerWidth }}>
            <div className="viewer-empty-inner">
              <div className="viewer-empty-icon">📄</div>
              <div>先选一个会话<br />再浏览文件</div>
            </div>
          </div>
        )}
      </div>
      {toast && <div className="toast">{toast}</div>}
      {(showNew || newInDir) && (
        <NewSessionModal
          onClose={() => {
            setShowNew(false)
            setNewInDir(null)
          }}
          onCreate={onNewSession}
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
            <div className="actions">
              <button className="btn" onClick={() => setSettings(null)}>
                取消
              </button>
              <button
                className="btn primary"
                onClick={() => {
                  const { sel, title, extra, settingsPath, fullPermissions } = settings
                  setSettings(null)
                  const args = extra
                    .split(/\s+/)
                    .map((s) => s.trim())
                    .filter(Boolean)
                  api
                    .saveMeta(
                      sel.wsDir,
                      sel.sessionId,
                      { title, extraArgs: args, settingsPath: settingsPath.trim(), fullPermissions },
                      sel.host,
                      sel.wslUser
                    )
                    .then(refreshFull)
                }}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}
      {showSettings && (
        <div className="modal-backdrop" onClick={() => setShowSettings(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>设置</h3>
            <label>会话列表轮询间隔（毫秒，最小 1000）</label>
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
            <label>WSL 监听用户（会话列表会读这些用户下的会话；留空 = 只默认用户）</label>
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
            <SettingsFilesPanel />
            <div className="actions">
              <button className="btn" onClick={() => setShowSettings(false)}>
                取消
              </button>
              <button
                className="btn primary"
                onClick={() => {
                  const ms = Math.max(1000, parseInt(refreshMsInput, 10) || 5000)
                  setRefreshMsInput(String(ms))
                  api.settingsSet({ refreshMs: ms, wslUsers }).then((s: { refreshMs: number }) => {
                    setRefreshMs(s.refreshMs)
                  })
                  setShowSettings(false)
                }}
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
