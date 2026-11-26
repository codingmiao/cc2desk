// projects 目录（~/.claude/projects）的只读列举/解析（从 storage.ts 抽出）：
// 工作区列表、会话列表（jsonl 头部 + sidecar）、历史解析、输入历史、斜杠命令。
// 纯 fs/path 代码（sidecar 写、迁移、WSL 属主处理仍留在 storage.ts——那些有 host 分支）。
// cc2desk 主进程与远端 daemon（cc2desk-serve）共享同一份源码，保证本地/远端对同一份
// jsonl 的解析行为永不漂移。见 DESIGN-REMOTE.md §3.3。
import { promises as fs, type Dirent } from 'fs'
import os from 'os'
import path from 'path'
import { HISTORY_RENDER_CAP } from '../../shared/types'
import type { ChatMessage, HostKind, SessionMeta, Workspace } from '../../shared/types'
import { parseEvent, computeTurnMetrics, isLocalCommandWrapper, isCompactSummary, typedUserInput } from './parse'

// projects 根：~/.claude/projects（daemon 在远端就是远端 home；主进程在 Windows 是
// Windows home）。支持 CC2DESK_HOME 覆盖（纯 node 测试时绕开 electron）。
export function projectsRoot(override?: string): string {
  if (override) return override
  const home = process.env['CC2DESK_HOME'] || os.homedir()
  return path.join(home, '.claude', 'projects')
}

// 一条 user 消息能不能当标题（能 → 归一化空白后的前 60 字；不能 → null）。
// 内置模式 idle 起进程会先发一条本地 /model 预热命令，CLI 把它落成
// <local-command-caveat>… / <command-name>… 两条 user 消息——此前标题取"第一条 user 消息"，
// 每个内置新建的会话在列表里都叫"<local-command-caveat>The command below was run directly in…"。
// meta（isMeta）、后台任务通知、中断标记同理都不是用户打的话。
function titleText(c: unknown): string | null {
  const raw = typeof c === 'string' ? c : Array.isArray(c) ? String((c.find((b: any) => b?.type === 'text') || {}).text ?? '') : ''
  const s = raw.replace(/\s+/g, ' ').trim()
  if (!s || isLocalCommandWrapper(c)) return null
  if (/^(<task-notification>|<local-command-stdout>|<system-reminder>|\[Request interrupted)/.test(s)) return null
  return s.slice(0, 60)
}

// 从 jsonl 头部一次读出 title + cwd。
// 原来 readTitle / readCwd 各读一遍 64KB 头（两次 IO）；合并成一次读，省一半 IO。
// WSL 走 UNC（9P）时每次读都跨边界，这很关键。
export async function readHead(file: string): Promise<{ title: string; cwd?: string }> {
  const fh = await fs.open(file, 'r')
  try {
    const buf = Buffer.alloc(64 * 1024)
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    const text = buf.toString('utf8', 0, bytesRead)
    let title = '(无标题)'
    let cwd: string | undefined
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let ev: any
      try {
        ev = JSON.parse(line)
      } catch {
        continue
      }
      if (!cwd && typeof ev.cwd === 'string' && ev.cwd) cwd = ev.cwd
      // 压缩续接后的新 jsonl 第一条 user 就是摘要（"This session is being continued…"）→ 跳过，不当标题
      if (title === '(无标题)' && ev.type === 'user' && ev.message?.role === 'user' && !ev.isMeta && !isCompactSummary(ev)) {
        const t = titleText(ev.message.content)
        if (t) title = t
      }
      if (cwd && title !== '(无标题)') break // 两个都拿到，提前停
    }
    return { title, cwd }
  } finally {
    await fh.close()
  }
}

// 死会话缓存：key = jsonl 全路径 → 冻结的 meta（live 每次从内存算，不进缓存）。
// 轮询（poll=true）时死会话直接吃缓存（0 IO），只重读 live 会话（jsonl 在写，mtime/size/title 会变）。
// 手动刷新 / 变更后（poll=false）全量重读并重建缓存。
// 死会话的字段在进程死后就冻结了，所以缓存值一直有效，直到文件被删（readdir 不再列出）或会话重新变 live（重读覆盖）。
const deadCache = new Map<string, Omit<SessionMeta, 'live'>>()

export async function listSessionsIn(
  dir: string,
  liveIds: Set<string>,
  host: HostKind,
  poll: boolean,
  wslUser?: string
): Promise<SessionMeta[]> {
  const out: SessionMeta[] = []
  let entries: string[]
  try {
    entries = await fs.readdir(dir)
  } catch {
    return out
  }
  for (const f of entries) {
    if (!f.endsWith('.jsonl')) continue
    const full = path.join(dir, f)
    const sessionId = f.replace(/\.jsonl$/, '')
    const live = liveIds.has(sessionId)
    // 轮询 + 死会话 + 有缓存 → 直接吃缓存（0 IO）。live 会话 / 新会话 / 手动刷新 → 全量读。
    if (poll && !live && deadCache.has(full)) {
      out.push({ ...deadCache.get(full)!, live: false, host, wslUser })
      continue
    }
    let mtime = 0
    let size = 0
    let title = sessionId.slice(0, 8)
    let cwd: string | undefined
    let extraArgs: string[] | undefined
    let settingsPath: string | undefined
    let fullPermissions: boolean | undefined
    let maxBudgetUsd: number | undefined
    let mode: 'tui' | 'visual' | undefined
    let side: boolean | undefined
    try {
      const st = await fs.stat(full)
      mtime = st.mtimeMs
      size = st.size
      const head = await readHead(full)
      title = head.title
      cwd = head.cwd
      // sidecar 覆盖：用户自定义标题 + 额外参数 + settings 文件路径 + 完全权限 + 预算上限 + 显示模式 + 旁聊隐藏
      const custom = await readSessionMeta(dir, sessionId)
      if (custom.title) title = custom.title
      extraArgs = custom.extraArgs
      settingsPath = custom.settingsPath
      fullPermissions = custom.fullPermissions
      maxBudgetUsd = custom.maxBudgetUsd
      mode = custom.mode
      side = custom.side
    } catch {
      /* ignore */
    }
    const meta: Omit<SessionMeta, 'live'> = {
      sessionId,
      title,
      mtime,
      size,
      cwd,
      host,
      wslUser,
      extraArgs,
      settingsPath,
      fullPermissions,
      maxBudgetUsd,
      mode,
      side
    }
    deadCache.set(full, meta)
    out.push({ ...meta, live })
  }
  out.sort((a, b) => b.mtime - a.mtime)
  return out
}

// 用户自定义标题的 sidecar：<dir>/<sessionId>.cc2desk.json。
// 绝不写 claude 的 jsonl（那是 claude 的真相源），重命名只存我们自己的旁路文件。
export function sidecarPath(dir: string, sessionId: string): string {
  return path.join(dir, `${sessionId}.cc2desk.json`)
}

// sidecar 里我们自己的字段（title + extraArgs + settingsPath + fullPermissions + maxBudgetUsd + mode + side）。
export type SidecarMeta = {
  title?: string
  extraArgs?: string[]
  settingsPath?: string
  fullPermissions?: boolean
  maxBudgetUsd?: number
  mode?: 'tui' | 'visual'
  side?: boolean
}

// 读整个 sidecar。sidecar 不存在 / 损坏 → 空对象。
export async function readSessionMeta(dir: string, sessionId: string): Promise<SidecarMeta> {
  try {
    const text = await fs.readFile(sidecarPath(dir, sessionId), 'utf8')
    const obj = JSON.parse(text)
    const out: SidecarMeta = {}
    if (typeof obj.title === 'string' && obj.title) out.title = obj.title
    if (Array.isArray(obj.extraArgs)) out.extraArgs = obj.extraArgs.filter((x: unknown) => typeof x === 'string')
    if (typeof obj.settingsPath === 'string' && obj.settingsPath) out.settingsPath = obj.settingsPath
    if (obj.fullPermissions === true) out.fullPermissions = true
    if (typeof obj.maxBudgetUsd === 'number' && obj.maxBudgetUsd > 0) out.maxBudgetUsd = obj.maxBudgetUsd
    if (obj.mode === 'tui' || obj.mode === 'visual') out.mode = obj.mode
    if (obj.side === true) out.side = true
    return out
  } catch {
    return {}
  }
}

// 列某 projects 根下的工作区。root 可以是 Windows 的 ~/.claude/projects，
// 也可以是 WSL 某用户的 UNC 路径（//wsl.localhost/<distro>/<home>/...）或远端 daemon 的
// Linux home，host 决定 id 前缀和会话 host。
// wslUser 仅 WSL 用：标记这批会话属于哪个监听用户（会话级，起 claude / 定位文件都按它）。
export async function listWorkspacesIn(
  root: string,
  liveIds: Set<string>,
  host: HostKind,
  poll: boolean,
  wslUser?: string
): Promise<Workspace[]> {
  let dirs: Dirent[]
  try {
    dirs = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const workspaces: Workspace[] = []
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    const dirPath = path.join(root, d.name)
    let sessions = await listSessionsIn(dirPath, liveIds, host, poll, wslUser)
    // Side Chat 隐藏会话（sidecar side:true）不进侧栏（jsonl 留在磁盘但永不显示）
    sessions = sessions.filter((s) => !s.side)
    // Windows 根里出现 Linux cwd 的会话是"存错根"的孤儿（真正归属 WSL 根，
    // 常见于早期 SSH 实验留下的 ssh-<id> 目录）。从 Windows 列表去掉：
    // 既避免和 WSL 列表重复，也避免被当成 Windows 会话去驱动（Linux cwd 会让 cmd.exe ENOENT）。
    if (host === 'windows') {
      sessions = sessions.filter((s) => !s.cwd || /^[A-Za-z]:[\\/]/.test(s.cwd))
    }
    if (sessions.length === 0) continue
    // 真实 cwd 取最近一条会话里读到的（sessions 已按 mtime 倒序）
    const cwd = sessions.find((s) => s.cwd)?.cwd ?? d.name
    workspaces.push({
      // wsl 的 id 带用户（wsl:<user>:<dir>，user 空 = 默认用户），同一目录在不同用户下不冲突。
      id: host === 'wsl' ? `wsl:${wslUser ?? ''}:${d.name}` : `${host}:${d.name}`,
      host,
      dir: d.name,
      cwd,
      label: path.basename(cwd) || d.name,
      sessions
    })
  }
  // 按最近活动排序
  workspaces.sort((a, b) => {
    const am = a.sessions[0]?.mtime ?? 0
    const bm = b.sessions[0]?.mtime ?? 0
    return bm - am
  })
  return workspaces
}

// 列斜杠命令：项目级 <cwd>/.claude/commands/*.md + 用户级 ~/.claude/commands/*.md（对齐 TUI）。
// 两级合并去重（同名以项目级优先），返回命令名（去 .md）。
export async function listCommands(cwd: string): Promise<string[]> {
  const dirs = [path.join(cwd, '.claude', 'commands'), path.join(os.homedir(), '.claude', 'commands')]
  const names = new Set<string>()
  for (const dir of dirs) {
    let entries: string[]
    try {
      entries = await fs.readdir(dir)
    } catch {
      continue
    }
    for (const f of entries) if (f.endsWith('.md')) names.add(f.replace(/\.md$/, ''))
  }
  return [...names].sort()
}

// 解析 jsonl 为渲染用消息。
// tail = 只取最近 N 条（渲染用，防大会话卡死）；undefined = 全量（输入历史等内部用途）。
export async function readHistory(
  sessionId: string,
  workspaceDir: string,
  tail?: number
): Promise<ChatMessage[]> {
  const file = path.join(workspaceDir, `${sessionId}.jsonl`)
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  } catch {
    return []
  }
  const msgs: ChatMessage[] = []
  // 每轮指标后处理状态：usage 单轮直用；duration_api_ms 跨轮累计 → 记上次值做差
  let prevApiMs: number | undefined
  let retryCount = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let ev: any
    try {
      ev = JSON.parse(line)
    } catch {
      continue
    }
    const before = msgs.length
    msgs.push(...parseEvent(ev))
    if (ev.type === 'system' && ev.subtype === 'api_retry') retryCount++
    if (ev.type === 'result' && ev.usage) {
      const m = computeTurnMetrics(ev, retryCount, prevApiMs)
      // parseEvent 对 result 恒返回 1 条，metrics 挂到它上面
      if (m && msgs.length > before) msgs[msgs.length - 1].metrics = m
      if (typeof ev.duration_api_ms === 'number') prevApiMs = ev.duration_api_ms
      retryCount = 0
    }
  }
  if (tail && msgs.length > tail) {
    const omitted = msgs.length - tail
    // 顶部横幅：告知用户更早的消息未渲染（kind:'system' 是 parseEvent 从不产出的
    // 保留 kind，Message 组件据此渲染成一条居中提示，不与真实消息混淆）。
    return [{ id: '__history-omitted__', kind: 'system', text: String(omitted) }, ...msgs.slice(-tail)]
  }
  return msgs
}

// ↑ 输入历史：本工作区所有会话的用户输入（跨会话聚合，最近在前）。
// 换个会话也能翻到之前问过的。按 jsonl mtime 只读最近 maxFiles 个；每条 user 事件经
// typedUserInput 取"用户亲手敲的"（压缩摘要/系统提醒/任务通知/中断标记都排除），总量截到 maxInputs，去重。
export async function readUserInputs(
  workspaceDir: string,
  maxFiles = 8,
  maxInputs = 200
): Promise<string[]> {
  let entries: { file: string; mtime: number }[]
  try {
    const names = await fs.readdir(workspaceDir)
    entries = []
    for (const f of names) {
      if (!f.endsWith('.jsonl')) continue
      try {
        const st = await fs.stat(path.join(workspaceDir, f))
        entries.push({ file: f, mtime: st.mtimeMs })
      } catch {
        continue
      }
    }
  } catch {
    return []
  }
  // mtime 正序（老→新）读，末尾 reverse 一次即"最近在前"
  entries.sort((a, b) => a.mtime - b.mtime)
  const out: string[] = []
  const seen = new Set<string>()
  for (const e of entries.slice(-maxFiles)) {
    let text: string
    try {
      text = await fs.readFile(path.join(workspaceDir, e.file), 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      if (out.length >= maxInputs) break
      if (!line.trim()) continue
      let ev: any
      try {
        ev = JSON.parse(line)
      } catch {
        continue
      }
      // 只收用户亲手敲的（typedUserInput）：压缩续接摘要、系统提醒、后台任务通知、中断标记、
      // 本地命令回显都不是人输入的，进了 ↑ 历史纯干扰。
      const typed = typedUserInput(ev)
      if (typed && !seen.has(typed)) {
        seen.add(typed)
        out.push(typed)
      }
    }
  }
  out.reverse()
  return out
}

export { HISTORY_RENDER_CAP }
