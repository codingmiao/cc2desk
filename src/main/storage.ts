// 读取 ~/.claude/projects/ 下的会话存储（jsonl）。
// 真相源就是 jsonl 文件，这里只负责"列目录"和"解析历史"。
import { promises as fs, type Dirent } from 'fs'
import { randomUUID } from 'crypto'
import os from 'os'
import path from 'path'
import { wslProjectsRoot, effectiveMonitoredUsers } from './wsl'
import { normalizeSettingsPathValue } from './hooks'
import type { ChatMessage, HostKind, SessionMeta, Workspace } from '../shared/types'

// Windows 侧存储根：C:\Users\<user>\.claude\projects
// 支持 CC2DESK_HOME 覆盖（纯 node 测试时绕开 electron）
export function projectsRoot(override?: string): string {
  if (override) return override
  const home = process.env['CC2DESK_HOME'] || os.homedir()
  return path.join(home, '.claude', 'projects')
}

// 从 jsonl 头部一次读出 title + cwd。
// 原来 readTitle / readCwd 各读一遍 64KB 头（两次 IO）；合并成一次读，省一半 IO。
// WSL 走 UNC（9P）时每次读都跨边界，这很关键。
async function readHead(file: string): Promise<{ title: string; cwd?: string }> {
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
      if (title === '(无标题)' && ev.type === 'user' && ev.message?.role === 'user') {
        const c = ev.message.content
        if (typeof c === 'string' && c) {
          title = c.slice(0, 60)
        } else if (Array.isArray(c)) {
          const t = c.find((b: any) => b?.type === 'text')
          if (t?.text) title = String(t.text).slice(0, 60)
        }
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

async function listSessionsIn(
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
    try {
      const st = await fs.stat(full)
      mtime = st.mtimeMs
      size = st.size
      const head = await readHead(full)
      title = head.title
      cwd = head.cwd
      // sidecar 覆盖：用户自定义标题 + 额外参数 + settings 文件路径 + 完全权限
      const custom = await readSessionMeta(dir, sessionId)
      if (custom.title) title = custom.title
      extraArgs = custom.extraArgs
      settingsPath = custom.settingsPath
      fullPermissions = custom.fullPermissions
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
      fullPermissions
    }
    deadCache.set(full, meta)
    out.push({ ...meta, live })
  }
  out.sort((a, b) => b.mtime - a.mtime)
  return out
}

// 用户自定义标题的 sidecar：<dir>/<sessionId>.cc2desk.json。
// 绝不写 claude 的 jsonl（那是 claude 的真相源），重命名只存我们自己的旁路文件。
function sidecarPath(dir: string, sessionId: string): string {
  return path.join(dir, `${sessionId}.cc2desk.json`)
}

// 读整个 sidecar（title + extraArgs + settingsPath + fullPermissions）。sidecar 不存在 / 损坏 → 空对象。
async function readSessionMeta(
  dir: string,
  sessionId: string
): Promise<{ title?: string; extraArgs?: string[]; settingsPath?: string; fullPermissions?: boolean }> {
  try {
    const text = await fs.readFile(sidecarPath(dir, sessionId), 'utf8')
    const obj = JSON.parse(text)
    const out: { title?: string; extraArgs?: string[]; settingsPath?: string; fullPermissions?: boolean } = {}
    if (typeof obj.title === 'string' && obj.title) out.title = obj.title
    if (Array.isArray(obj.extraArgs)) out.extraArgs = obj.extraArgs.filter((x: unknown) => typeof x === 'string')
    if (typeof obj.settingsPath === 'string' && obj.settingsPath) out.settingsPath = obj.settingsPath
    if (obj.fullPermissions === true) out.fullPermissions = true
    return out
  } catch {
    return {}
  }
}

async function readCustomTitle(dir: string, sessionId: string): Promise<string | undefined> {
  return (await readSessionMeta(dir, sessionId)).title
}

// 保存会话元信息（合并写 sidecar：只更新传入的字段，保留其它）。
// title 传空串 = 清除（回落到 jsonl 推导标题）；extraArgs 传空数组 = 清除；settingsPath 传空串 = 清除；
// fullPermissions 传 false = 清除（不传 = 保留原值）。
export async function saveMeta(
  workspaceDir: string,
  sessionId: string,
  meta: { title?: string; extraArgs?: string[]; settingsPath?: string; fullPermissions?: boolean }
): Promise<void> {
  const p = sidecarPath(workspaceDir, sessionId)
  const cur = await readSessionMeta(workspaceDir, sessionId)
  const next: { title?: string; extraArgs?: string[]; settingsPath?: string; fullPermissions?: boolean } = {}
  if (meta.title !== undefined) {
    if (meta.title.trim()) next.title = meta.title.trim()
  } else if (cur.title) {
    next.title = cur.title
  }
  if (meta.extraArgs !== undefined) {
    if (meta.extraArgs.length) next.extraArgs = meta.extraArgs
  } else if (cur.extraArgs?.length) {
    next.extraArgs = cur.extraArgs
  }
  if (meta.settingsPath !== undefined) {
    // 存的时候就剥掉 "--settings " 前缀（用户常把整个 flag 粘进来），sidecar 里留纯路径
    const p = normalizeSettingsPathValue(meta.settingsPath)
    if (p) next.settingsPath = p
  } else if (cur.settingsPath) {
    next.settingsPath = cur.settingsPath
  }
  if (meta.fullPermissions !== undefined) {
    if (meta.fullPermissions) next.fullPermissions = true
  } else if (cur.fullPermissions) {
    next.fullPermissions = true
  }
  // 全空 → 删 sidecar（回落到 jsonl 推导）
  if (!next.title && !next.extraArgs?.length && !next.settingsPath && !next.fullPermissions) {
    try {
      await fs.unlink(p)
    } catch {
      /* 没有 sidecar 就忽略 */
    }
    return
  }
  await fs.writeFile(p, JSON.stringify(next, null, 2), 'utf8')
}

// 重命名会话：写 sidecar（空串 = 清除，回落到 jsonl 推导标题）
export async function renameSession(workspaceDir: string, sessionId: string, title: string): Promise<void> {
  const p = sidecarPath(workspaceDir, sessionId)
  if (!title.trim()) {
    try {
      await fs.unlink(p)
    } catch {
      /* 没有 sidecar 就忽略 */
    }
    return
  }
  await fs.writeFile(p, JSON.stringify({ title: title.trim() }, null, 2), 'utf8')
}

// 删除会话：删 jsonl + sidecar（都删，幂等）
export async function deleteSession(workspaceDir: string, sessionId: string): Promise<void> {
  for (const p of [path.join(workspaceDir, `${sessionId}.jsonl`), sidecarPath(workspaceDir, sessionId)]) {
    try {
      await fs.unlink(p)
    } catch {
      /* 已不存在就忽略 */
    }
  }
}

// 复制会话：把 jsonl 复制成一份新 sessionId 的文件，保留全部上下文。
// 做法对齐 claude 自己的 --fork-session：只把每条 entry 里的 sessionId 改写成新 id，
// uuid / parentUuid / cwd 等原样保留（实测 claude 的 fork 也是这么做的，uuid 链不动）。
// 副本标题 = 原会话显示标题 + "（副本）"（写 sidecar，否则会从 jsonl 推导出和原会话一样的标题）。
// 返回新 sessionId。
export async function copySession(workspaceDir: string, sessionId: string): Promise<string> {
  const src = path.join(workspaceDir, `${sessionId}.jsonl`)
  const text = await fs.readFile(src, 'utf8')
  const newId = randomUUID()
  const out = text.split('\n').map((line) => (line ? line.split(sessionId).join(newId) : line)).join('\n')
  await fs.writeFile(path.join(workspaceDir, `${newId}.jsonl`), out)
  const base = (await readCustomTitle(workspaceDir, sessionId)) ?? (await readHead(src)).title
  await fs.writeFile(sidecarPath(workspaceDir, newId), JSON.stringify({ title: `${base}（副本）` }, null, 2), 'utf8')
  return newId
}

// 列某 projects 根下的工作区。root 可以是 Windows 的 ~/.claude/projects，
// 也可以是 WSL 某用户的 UNC 路径（//wsl.localhost/<distro>/<home>/...），host 决定 id 前缀和会话 host。
// wslUser 仅 WSL 用：标记这批会话属于哪个监听用户（会话级，起 claude / 定位文件都按它）。
async function listWorkspacesIn(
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

export async function listWorkspaces(liveIds: Set<string>, poll: boolean): Promise<Workspace[]> {
  return listWorkspacesIn(projectsRoot(), liveIds, 'windows', poll)
}

// WSL 工作区：遍历每个监听用户，读各自的 projects 根（UNC），合并。
// 监听用户列表为空 → 只读默认用户。无 WSL/发行版时对应 root 为 undefined，跳过。
export async function listWorkspacesWsl(liveIds: Set<string>, poll: boolean): Promise<Workspace[]> {
  const all: Workspace[] = []
  for (const u of effectiveMonitoredUsers()) {
    const root = await wslProjectsRoot(u)
    if (!root) continue
    all.push(...(await listWorkspacesIn(root, liveIds, 'wsl', poll, u)))
  }
  // 跨用户按最近活动排序
  all.sort((a, b) => (b.sessions[0]?.mtime ?? 0) - (a.sessions[0]?.mtime ?? 0))
  return all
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

// 解析整个 jsonl 为渲染用消息
export async function readHistory(sessionId: string, workspaceDir: string): Promise<ChatMessage[]> {
  const file = path.join(workspaceDir, `${sessionId}.jsonl`)
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  } catch {
    return []
  }
  const msgs: ChatMessage[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let ev: any
    try {
      ev = JSON.parse(line)
    } catch {
      continue
    }
    msgs.push(...parseEvent(ev))
  }
  return msgs
}

// 把一条 jsonl 事件归一化成 0..n 条 ChatMessage（实时事件也复用这个）
export function parseEvent(ev: any): ChatMessage[] {
  if (!ev || typeof ev !== 'object') return []
  const ts = ev.timestamp ? Date.parse(ev.timestamp) : undefined
  const uid = ev.uuid ?? `x${Math.random().toString(36).slice(2)}`
  switch (ev.type) {
    case 'user': {
      const c = ev.message?.content
      if (typeof c === 'string') {
        return [{ id: uid, kind: 'user', text: c, timestamp: ts }]
      }
      if (Array.isArray(c)) {
        const out: ChatMessage[] = []
        for (const b of c) {
          if (b?.type === 'tool_result') {
            out.push({
              id: `${uid}-tr`,
              kind: 'tool',
              tool: {
                name: 'tool_result',
                input: undefined,
                result: b.content,
                isError: b.is_error,
                toolUseId: b.tool_use_id
              },
              timestamp: ts
            })
          } else if (b?.type === 'text' && b.text) {
            out.push({ id: `${uid}-t`, kind: 'user', text: String(b.text), timestamp: ts })
          }
        }
        return out
      }
      return []
    }
    case 'assistant': {
      const c = ev.message?.content
      if (!Array.isArray(c)) return []
      const out: ChatMessage[] = []
      for (const b of c) {
        if (b?.type === 'text' && b.text) {
          out.push({ id: `${uid}-t`, kind: 'assistant', text: b.text, timestamp: ts })
        } else if (b?.type === 'tool_use') {
          out.push({
            id: `${uid}-${b.id}`,
            kind: 'tool',
            tool: { name: b.name, input: b.input, toolUseId: b.id },
            timestamp: ts
          })
        }
        // thinking 块：Phase 1 先忽略（Phase 3 做可折叠思考）
      }
      return out
    }
    case 'result': {
      return [
        {
          id: `r${Math.random().toString(36).slice(2)}`,
          kind: 'result',
          subtype: ev.subtype,
          cost: ev.total_cost_usd,
          usage: ev.usage,
          timestamp: ts
        }
      ]
    }
    default:
      return []
  }
}
