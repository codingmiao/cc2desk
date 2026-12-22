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
import { parseEvent, computeTurnMetrics, isLocalCommandWrapper, isCompactSummary } from './parse'
import {
  feedEvent,
  scanForward,
  readHistoryTail,
  readHistoryOmitted as tailOmitted,
  scanUserInputs,
  mainChainUuids,
  chainNode,
  resetHistoryTail,
  type MetricsState
} from './jsonl-tail'
import { isPeerInboundText } from '../../shared/peers'
import { collabNoticeBody } from '../../shared/collab'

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
  if (isPeerInboundText(s) || s.startsWith('<cross-session-message')) return null
  // cc2desk 协作组配置通知（改组时注入的 user 消息）同理
  if (collabNoticeBody(s)) return null
  return s.slice(0, 60)
}

// 从 jsonl 头部一次读出 title + cwd。
// 原来 readTitle / readCwd 各读一遍 64KB 头（两次 IO）；合并成一次读，省一半 IO。
// WSL 走 UNC（9P）时每次读都跨边界，这很关键。
export async function readHead(file: string): Promise<{ title: string; cwd?: string }> {
  return parseHead(await readHeadText(file))
}

// 读文件头 64KB（utf8 文本）。降级列举（wsl 命令取头部）与这里取的是同一份数据。
export async function readHeadText(file: string): Promise<string> {
  const fh = await fs.open(file, 'r')
  try {
    const buf = Buffer.alloc(HEAD_BYTES)
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    return buf.toString('utf8', 0, bytesRead)
  } finally {
    await fh.close()
  }
}
export const HEAD_BYTES = 64 * 1024

// 从 jsonl 头部文本算 title + cwd（见上方 readHead 的说明）。
export function parseHead(text: string): { title: string; cwd?: string } {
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
}

// 死会话缓存：key = jsonl 全路径 → 冻结的 meta（live 每次从内存算，不进缓存）。
// 轮询（poll=true）时死会话直接吃缓存（0 IO），只重读 live 会话（jsonl 在写，mtime/size/title 会变）。
// 手动刷新 / 变更后（poll=false）全量重读并重建缓存。
// 死会话的字段在进程死后就冻结了，所以缓存值一直有效，直到文件被删（readdir 不再列出）或会话重新变 live（重读覆盖）。
const deadCache = new Map<string, Omit<SessionMeta, 'live'>>()
// 上次读到的完整 sidecar 原文（key 同 deadCache）。sidecar 读出错 / 内容不完整时回退到它，
// 原因见 settleMeta。
const deadSide = new Map<string, string>()

type DeadMeta = Omit<SessionMeta, 'live'>

// sidecar 文本是否完整：正在写的半个文件、被截断的降级读取都不算。
function sidecarOk(text: string): boolean {
  try {
    const o = JSON.parse(text)
    return !!o && typeof o === 'object'
  } catch {
    return false
  }
}

// 一次全量读之后落缓存。headOk / sideOk = false 表示"该读到却没读到"：jsonl 在但读头失败，
// sidecar 读出错或内容不完整（WSL 的 UNC 9P 共享会偶发出错，降级列举也可能漏文件）。
// 这种降级结果以前照样进缓存：没有 sidecar 被算成"没设过"，显示模式 / 自定义标题 / 预算在列表里
// 凭空消失，而死会话的缓存只会在手动刷新或重新变 live 时才重建 —— 设过"内置"的会话就被按默认
// 模式当终端打开。现在：读全了才覆盖缓存；降级时有旧缓存就沿用旧的（这次确实读到的部分覆盖上去），
// 没有就返回降级结果但不缓存，下轮轮询重试。
function settleMeta(full: string, meta: DeadMeta, headOk: boolean, sideOk: boolean, side: string | null): DeadMeta {
  if (headOk && sideOk) {
    deadCache.set(full, meta)
    if (side === null) deadSide.delete(full)
    else deadSide.set(full, side)
    return meta
  }
  const prev = deadCache.get(full)
  if (!prev) return meta
  const merged: DeadMeta = { ...prev, mtime: meta.mtime || prev.mtime, size: meta.size || prev.size }
  // sidecar：这次读全了就按这次的（含"确实没有 sidecar"）；读失败就按上次读到的完整原文；都没有就不动
  if (sideOk || side !== null) {
    const c = side === null ? {} : parseSidecar(side)
    merged.title = c.title ?? (headOk ? meta.title : prev.title)
    merged.extraArgs = c.extraArgs
    merged.settingsPath = c.settingsPath
    merged.fullPermissions = c.fullPermissions
    merged.maxBudgetUsd = c.maxBudgetUsd
    merged.mode = c.mode
    merged.side = c.side
  }
  return merged
}

// sidecar 被改写 / 删除之后调用（saveMetaPure / deleteSessionPure）：丢掉这条会话的缓存，
// 下一次列举（哪怕是轮询）重新读盘。否则没在运行的会话会一直按旧 sidecar 显示，
// 直到它重新变 live 或手动刷新。
export function forgetSession(workspaceDir: string, sessionId: string): void {
  const full = path.join(workspaceDir, sessionId + '.jsonl')
  deadCache.delete(full)
  deadSide.delete(full)
}

// 一条会话的 meta（live 由调用方补）。head / side 是 jsonl 头部与 sidecar 的文本，
// null = 没读到（文件没了 / 无权限）——能算多少算多少，与"stat 成功、读头失败"的老行为一致。
function buildMeta(
  sessionId: string,
  mtime: number,
  size: number,
  host: HostKind,
  wslUser: string | undefined,
  head: string | null,
  side: string | null
): Omit<SessionMeta, 'live'> {
  let title = sessionId.slice(0, 8)
  let cwd: string | undefined
  if (head !== null) {
    const h = parseHead(head)
    title = h.title
    cwd = h.cwd
  }
  // sidecar 覆盖：用户自定义标题 + 额外参数 + settings 文件路径 + 完全权限 + 预算上限 + 显示模式 + 旁聊隐藏
  const custom = side === null ? {} : parseSidecar(side)
  if (custom.title) title = custom.title
  return {
    sessionId,
    title,
    mtime,
    size,
    cwd,
    host,
    wslUser,
    extraArgs: custom.extraArgs,
    settingsPath: custom.settingsPath,
    fullPermissions: custom.fullPermissions,
    maxBudgetUsd: custom.maxBudgetUsd,
    mode: custom.mode,
    side: custom.side
  }
}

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
    const prevSide = deadSide.get(full) ?? null
    let mtime = 0
    let size = 0
    let head: string | null = null
    let side: string | null = null
    try {
      const st = await fs.stat(full)
      mtime = st.mtimeMs
      size = st.size
    } catch {
      /* 文件在但 stat 不到（被删 / 无权限）：按老行为留着，标题回落到 id 前 8 位 */
    }
    try {
      head = await readHeadText(full)
    } catch {
      /* ignore */
    }
    // sidecar：不存在 = 真没有；读出错 / 内容不完整 = 这次没读到，回退到上次读到的完整原文
    let sideOk = true
    try {
      const text = await fs.readFile(sidecarPath(dir, sessionId), 'utf8')
      if (sidecarOk(text)) side = text
      else {
        sideOk = false
        side = prevSide
      }
    } catch (e: any) {
      if (e?.code === 'ENOENT') side = null
      else {
        sideOk = false
        side = prevSide
      }
    }
    // jsonl 在（stat 到了）却读不了头 = 这次没读到
    const headOk = head !== null || mtime === 0
    const meta = settleMeta(full, buildMeta(sessionId, mtime, size, host, wslUser, head, side), headOk, sideOk, side)
    out.push({ ...meta, live })
  }
  out.sort((a, b) => b.mtime - a.mtime)
  return out
}

// ---- 降级列举（WSL 的 UNC 共享 \\wsl.localhost 读不到时）----
// 调用方用 wsl 命令把 projects 根下的"文件清单 + 各文件头部"取回来，这里按同一套规则算 meta。
// deadCache 与正常路径共用（key 同为 UNC 全路径），所以 UNC 恢复前后、降级期间多次轮询都不会重复读。

export interface DumpEntry {
  dir: string // projects 根下的目录名
  file: string // 目录下的文件名（*.jsonl / *.cc2desk.json）
  mtime: number // ms
  size: number
}

// 降级列举里哪些文件要取头部：live 会话 / 没缓存 / mtime 或 size 变了的 jsonl；sidecar 很小且
// 改名只动它，一律重取。返回相对 projects 根的路径（dir/file）。
export function planDumpReads(root: string, entries: DumpEntry[], liveIds: Set<string>, poll: boolean): string[] {
  const need: string[] = []
  for (const e of entries) {
    if (!e.file.endsWith('.cc2desk.json')) {
      if (poll) {
        const sessionId = e.file.replace(/\.jsonl$/, '')
        const cached = deadCache.get(path.join(root, e.dir, e.file))
        // mtime 容差 2ms：UNC 路径（fs.stat）与降级路径（find %T@）的小数位可能差一点
        if (!liveIds.has(sessionId) && cached && Math.abs(cached.mtime - e.mtime) < 2 && cached.size === e.size) continue
      }
    }
    need.push(`${e.dir}/${e.file}`)
  }
  return need
}

export function listWorkspacesFromDump(
  root: string,
  liveIds: Set<string>,
  host: HostKind,
  poll: boolean,
  wslUser: string | undefined,
  entries: DumpEntry[],
  texts: Map<string, string> // 相对路径 → 文件文本（jsonl = 头 64KB，sidecar = 全文）
): Workspace[] {
  const byDir = new Map<string, SessionMeta[]>()
  for (const e of entries) {
    if (!e.file.endsWith('.jsonl')) continue // sidecar 只是 meta 来源，不是会话
    const sessionId = e.file.replace(/\.jsonl$/, '')
    const full = path.join(root, e.dir, e.file)
    const rel = `${e.dir}/${e.file}`
    const live = liveIds.has(sessionId)
    if (poll && !live && deadCache.has(full)) {
      const list = byDir.get(e.dir) ?? []
      list.push({ ...deadCache.get(full)!, live: false, host, wslUser })
      byDir.set(e.dir, list)
      continue
    }
    const sideRel = `${e.dir}/${sessionId}.cc2desk.json`
    // 清单里有这个 sidecar 却没取回文本（或取回的不完整）= 这次没读到，回退到上次的完整原文
    const sideListed = entries.some((x) => x.dir === e.dir && x.file === `${sessionId}.cc2desk.json`)
    const sideText = sideListed ? texts.get(sideRel) : undefined
    let side = sideText ?? null
    let sideOk = true
    if (sideListed && (sideText === undefined || !sidecarOk(sideText))) {
      sideOk = false
      side = deadSide.get(full) ?? null
    }
    const headText = texts.get(rel) ?? null
    const meta = settleMeta(
      full,
      buildMeta(sessionId, e.mtime, e.size, host, wslUser, headText, side),
      headText !== null || e.mtime === 0,
      sideOk,
      side
    )
    const list = byDir.get(e.dir) ?? []
    list.push({ ...meta, live })
    byDir.set(e.dir, list)
  }
  return assembleWorkspaces(
    host,
    wslUser,
    [...byDir].map(([name, sessions]) => ({ name, sessions: sessions.sort((a, b) => b.mtime - a.mtime) }))
  )
}

// 目录 → 会话 的列表收成工作区（side 隐藏 / 孤儿过滤 / 最近活动排序），fs 路径与降级路径共用。
function assembleWorkspaces(host: HostKind, wslUser: string | undefined, dirs: { name: string; sessions: SessionMeta[] }[]): Workspace[] {
  const workspaces: Workspace[] = []
  for (const { name, sessions: raw } of dirs) {
    // Side Chat 隐藏会话（sidecar side:true）不进侧栏（jsonl 留在磁盘但永不显示）
    let sessions = raw.filter((s) => !s.side)
    // Windows 根里出现 Linux cwd 的会话是"存错根"的孤儿（真正归属 WSL 根，
    // 常见于早期 SSH 实验留下的 ssh-<id> 目录）。从 Windows 列表去掉：
    // 既避免和 WSL 列表重复，也避免被当成 Windows 会话去驱动（Linux cwd 会让 cmd.exe ENOENT）。
    if (host === 'windows') {
      sessions = sessions.filter((s) => !s.cwd || /^[A-Za-z]:[\\/]/.test(s.cwd))
    }
    if (sessions.length === 0) continue
    // CLI 给项目目录命名时把路径里的非字母数字字符（含汉字）全折叠成 '-'：
    // 同长度的不同中文路径会撞进同一个目录（/mnt/e/_work/广西数据链路排查 和
    // /mnt/e/_work/外网智瞰通道分析 都是 8 个汉字 → 同为 -mnt-e--work---------）。
    // 文件 IO 仍按物理目录（dir）走，但侧栏按各会话自己的 cwd 拆开显示，各挂各的名。
    // 没读到 cwd 的会话归进无名组，沿用目录名。
    const groups = new Map<string, SessionMeta[]>()
    for (const s of sessions) {
      const key = (s.cwd ?? '').replace(/[\\/]+$/, '')
      const list = groups.get(key) ?? []
      list.push(s)
      groups.set(key, list)
    }
    // wsl 的 id 带用户（wsl:<user>:<dir>，user 空 = 默认用户），同一目录在不同用户下不冲突。
    // 一个物理目录拆出多个工作区时，id 追加 #<cwd> 保证唯一（id 只在侧栏当键用）。
    const base = host === 'wsl' ? `wsl:${wslUser ?? ''}:${name}` : `${host}:${name}`
    for (const [key, list] of groups) {
      const cwd = key || name
      workspaces.push({
        id: key ? `${base}#${key}` : base,
        host,
        dir: name,
        cwd,
        label: path.basename(cwd) || name,
        sessions: list
      })
    }
  }
  // 按最近活动排序
  workspaces.sort((a, b) => {
    const am = a.sessions[0]?.mtime ?? 0
    const bm = b.sessions[0]?.mtime ?? 0
    return bm - am
  })
  return workspaces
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
    return parseSidecar(await fs.readFile(sidecarPath(dir, sessionId), 'utf8'))
  } catch {
    return {}
  }
}

// 从 sidecar 文本解析我们自己的字段（降级列举从 WSL 内取到的是同一份文本）。
// 损坏 → 空对象。
export function parseSidecar(text: string): SidecarMeta {
  try {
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
  let listing: Dirent[]
  try {
    listing = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const dirs: { name: string; sessions: SessionMeta[] }[] = []
  for (const d of listing) {
    if (!d.isDirectory()) continue
    dirs.push({ name: d.name, sessions: await listSessionsIn(path.join(root, d.name), liveIds, host, poll, wslUser) })
  }
  return assembleWorkspaces(host, wslUser, dirs)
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
// tail = 只取最近 N 条（渲染用）：从文件尾往回读到够数为止（readHistoryTail，见 jsonl-tail.ts），
// 再打开同一个会话直接用缓存、只续读新增的字节。undefined = 全量（外部接口等内部用途）。
// lazyTotal：更早部分的条数还没数出来时先返回（横幅不带数字，随后用 readHistoryOmitted 取）。
export async function readHistory(
  sessionId: string,
  workspaceDir: string,
  tail?: number,
  opts?: { lazyTotal?: boolean }
): Promise<ChatMessage[]> {
  const file = path.join(workspaceDir, `${sessionId}.jsonl`)
  if (tail && tail > 0) return readHistoryTail(file, tail, !!opts?.lazyTotal)
  let end: number
  try {
    end = (await fs.stat(file)).size
  } catch {
    return []
  }
  // 主链过滤（与 readHistoryTail 同一语义，见 jsonl-tail.ts）：先反向算出主链 uuid 集合，
  // 正向喂的时候跳过废弃分支（/rewind 旧尾巴、重试死端）。全量路径只有外部接口等内部用途，
  // 多一遍轻量扫描（只挑带 uuid 的行）可以接受。
  const keep = await mainChainUuids(file, end)
  const msgs: ChatMessage[] = []
  const st: MetricsState = { retryCount: 0 }
  await scanForward(file, 0, end, (line) => {
    let ev: any
    try {
      ev = JSON.parse(line)
    } catch {
      return
    }
    if (chainNode(ev) && !keep.has(ev.uuid)) return
    feedEvent(msgs, ev, st)
  })
  return msgs
}

// readHistory(tail) 顶部横幅上的数字还没数出来时用它取（数完才返回；没有更早的消息 → null）。
export async function readHistoryOmitted(sessionId: string, workspaceDir: string): Promise<number | null> {
  return tailOmitted(path.join(workspaceDir, `${sessionId}.jsonl`))
}

// 丢掉某会话的尾读缓存（下次 readHistory(tail) 整份重扫，重扫会做主链过滤）。
// 原地 /rewind（同 id resume + resumeSessionAt）之后调用：新进程从回退点续写的分支
// 可能还没落盘，extendTail 的分支检测兜不住这种情况。
export function resetHistory(sessionId: string, workspaceDir: string): void {
  resetHistoryTail(path.join(workspaceDir, `${sessionId}.jsonl`))
}

// ↑ 输入历史。当前会话（sessionId）自己收到的输入排最前、新的在前；其后才是本工作区其它
// 会话的输入，按消息时间新的在前（以前按文件修改时间整文件分组，A 会话里按 ↑ 会先翻出
// B 会话的内容，看起来像串台）。按 mtime 只看最近 maxFiles 个文件，当前会话的文件总包含。
// 每条 user 事件经 typedUserInput 取"用户亲手敲的"（压缩摘要/系统提醒/任务通知/中断标记都
// 排除），按文本去重（同一条输入在多个会话里出现过就归最新的那个），总量截到 maxInputs。
// 每个文件解析过的部分有缓存（jsonl-tail.ts），切会话重取只读新增的字节。
export async function readUserInputs(
  workspaceDir: string,
  maxFiles = 8,
  maxInputs = 200,
  sessionId?: string
): Promise<string[]> {
  let names: string[]
  let recent: string[]
  try {
    names = await fs.readdir(workspaceDir)
    const sized: { file: string; mtime: number }[] = []
    for (const f of names) {
      if (!f.endsWith('.jsonl')) continue
      try {
        sized.push({ file: f, mtime: (await fs.stat(path.join(workspaceDir, f))).mtimeMs })
      } catch {
        continue
      }
    }
    // 只看最近修改的 maxFiles 个会话文件；当前会话的不在里面也带上
    sized.sort((x, y) => x.mtime - y.mtime)
    recent = sized.slice(-maxFiles).map((e) => e.file)
  } catch {
    return []
  }
  const ownFile = sessionId ? `${sessionId}.jsonl` : ''
  if (ownFile && !recent.includes(ownFile) && names.includes(ownFile)) recent.push(ownFile)
  // 按消息时间新的在前。sort 稳定：同一文件里的条目本来是旧 → 新，时间相同/缺失的保持文件顺序
  const byTime = (x: { ts: number; text: string }, y: { ts: number; text: string }) => y.ts - x.ts
  const seen = new Set<string>()
  const out: string[] = []
  const take = (items: { ts: number; text: string }[]) => {
    for (const it of [...items].sort(byTime)) {
      if (out.length >= maxInputs) return
      if (seen.has(it.text)) continue
      seen.add(it.text)
      out.push(it.text)
    }
  }
  const others: { ts: number; text: string }[][] = []
  for (const f of recent) {
    const items = await scanUserInputs(path.join(workspaceDir, f))
    if (f === ownFile) take(items)
    else others.push(items)
  }
  for (const items of others) take(items)
  return out
}

export { HISTORY_RENDER_CAP }
