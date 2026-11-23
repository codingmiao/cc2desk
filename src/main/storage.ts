// 读取 ~/.claude/projects/ 下的会话存储（jsonl）。
// 真相源就是 jsonl 文件，这里只负责"列目录"和"解析历史"。
import { promises as fs, type Dirent } from 'fs'
import { randomUUID } from 'crypto'
import os from 'os'
import path from 'path'
import { wslProjectsRoot, effectiveMonitoredUsers, uncToLinux, wslExecAsUser, shQuote } from './wsl'
import { normalizeSettingsPathValue } from './hooks'
import { HISTORY_RENDER_CAP } from '../shared/types'
import type { ChatMessage, HostKind, SessionMeta, TurnMetrics, Workspace } from '../shared/types'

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
function sidecarPath(dir: string, sessionId: string): string {
  return path.join(dir, `${sessionId}.cc2desk.json`)
}

// sidecar 里我们自己的字段（title + extraArgs + settingsPath + fullPermissions + maxBudgetUsd + mode + side）。
type SidecarMeta = {
  title?: string
  extraArgs?: string[]
  settingsPath?: string
  fullPermissions?: boolean
  maxBudgetUsd?: number
  mode?: 'tui' | 'visual'
  side?: boolean
}

// 读整个 sidecar。sidecar 不存在 / 损坏 → 空对象。
async function readSessionMeta(dir: string, sessionId: string): Promise<SidecarMeta> {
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

async function readCustomTitle(dir: string, sessionId: string): Promise<string | undefined> {
  return (await readSessionMeta(dir, sessionId)).title
}

// 保存会话元信息（合并写 sidecar：只更新传入的字段，保留其它）。
// title 传空串 = 清除（回落到 jsonl 推导标题）；extraArgs 传空数组 = 清除；settingsPath 传空串 = 清除；
// fullPermissions 传 false = 清除（不传 = 保留原值）；maxBudgetUsd 传 0/undefined = 清除（不传 = 保留原值）；
// mode 传 'tui'/'visual' = 设，不传 = 保留原值。
export async function saveMeta(
  workspaceDir: string,
  sessionId: string,
  meta: {
    title?: string
    extraArgs?: string[]
    settingsPath?: string
    fullPermissions?: boolean
    maxBudgetUsd?: number
    mode?: 'tui' | 'visual'
    side?: boolean
  }
): Promise<void> {
  const p = sidecarPath(workspaceDir, sessionId)
  const cur = await readSessionMeta(workspaceDir, sessionId)
  const next: SidecarMeta = {}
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
  if (meta.maxBudgetUsd !== undefined) {
    if (meta.maxBudgetUsd > 0) next.maxBudgetUsd = meta.maxBudgetUsd
  } else if (cur.maxBudgetUsd) {
    next.maxBudgetUsd = cur.maxBudgetUsd
  }
  if (meta.mode !== undefined) {
    next.mode = meta.mode
  } else if (cur.mode) {
    next.mode = cur.mode
  }
  if (meta.side !== undefined) {
    if (meta.side) next.side = true
  } else if (cur.side) {
    next.side = true
  }
  // 全空 → 删 sidecar（回落到 jsonl 推导）
  if (!next.title && !next.extraArgs?.length && !next.settingsPath && !next.fullPermissions && !next.maxBudgetUsd && !next.mode && !next.side) {
    try {
      await fs.unlink(p)
    } catch {
      /* 没有 sidecar 就忽略 */
    }
    return
  }
  // 全新 cwd 的 projects 子目录可能还没被 CLI 建出来（jsonl 稍后才落盘）→ 先确保目录存在，
  // 否则 writeFile 会 ENOENT（新建会话首条消息即 saveMeta 的场景）。
  await fs.mkdir(workspaceDir, { recursive: true })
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
// WSL 侧新 jsonl 以目标用户身份在 WSL 内落盘（9P 写会成 root 属主 → claude 写不了 → /compact EACCES）；
// sidecar 仍走 9P（claude 不读写它，属主无所谓）。
export async function copySession(
  workspaceDir: string,
  sessionId: string,
  host: HostKind,
  wslUser?: string
): Promise<string> {
  const src = path.join(workspaceDir, `${sessionId}.jsonl`)
  const text = await fs.readFile(src, 'utf8')
  const newId = randomUUID()
  const out = text.split('\n').map((line) => (line ? line.split(sessionId).join(newId) : line)).join('\n')
  const newJsonl = path.join(workspaceDir, `${newId}.jsonl`)
  if (host === 'wsl') {
    const ok = await wslWriteFileAsUser(newJsonl, out, wslUser ?? '')
    if (!ok) throw new Error('WSL 内写入副本失败（wsl 不可用？）')
  } else {
    await fs.writeFile(newJsonl, out)
  }
  const base = (await readCustomTitle(workspaceDir, sessionId)) ?? (await readHead(src)).title
  await fs.writeFile(sidecarPath(workspaceDir, newId), JSON.stringify({ title: `${base}（副本）` }, null, 2), 'utf8')
  return newId
}

// 迁移结果摘要（给 renderer 弹 toast 用）。
export interface MigrateResult {
  moved: number // 挪过去的会话数
  conflicts: string[] // 冲突处理说明（"sessionId：保留较新/目标侧"）
}

// 编码工作区目录名：对齐 claude 的 cwd.replace(/[^a-zA-Z0-9]/g, '-')（已从 claude 二进制确认）。
// D:\x\y → D--x-y；/mnt/d/x → -mnt-d-x。
export function encodeCwd(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-')
}

// 递归拷贝目录（src 内容并入 tgt，tgt 不存在则建）。
async function copyDirRecursive(src: string, tgt: string): Promise<void> {
  await fs.mkdir(tgt, { recursive: true })
  const entries = await fs.readdir(src, { withFileTypes: true })
  for (const e of entries) {
    const s = path.join(src, e.name)
    const t = path.join(tgt, e.name)
    if (e.isDirectory()) await copyDirRecursive(s, t)
    else await fs.copyFile(s, t)
  }
}

// 递归删目录（幂等）。
async function rmDirRecursive(dir: string): Promise<void> {
  try {
    await fs.rm(dir, { recursive: true, force: true })
  } catch {
    /* 已不存在就忽略 */
  }
}

// 整目录挪走：优先 rename（同父目录、同文件系统，快）；跨文件系统/9P 失败则退化成拷贝+删。
async function moveDir(src: string, tgt: string): Promise<void> {
  try {
    await fs.rename(src, tgt)
  } catch {
    await copyDirRecursive(src, tgt)
    await rmDirRecursive(src)
  }
}

// 文件/目录是否存在。
async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p)
    return true
  } catch {
    return false
  }
}

// ---- WSL 侧"以目标用户身份写 jsonl" ----
// 9P/UNC 写入的文件属主固定 root（实测），claude 以普通用户跑时写不了 → /compact EACCES。
// 所以 copy/迁移里"写 jsonl"改走 WSL 内 bash（以目标用户身份 cat > 落盘），文件属主 = 该用户。
// 仅 WSL 用；Windows 侧仍走 9P（Windows 无此属主问题）。

// 以目标用户身份在 WSL 内写一个文件（stdin 喂内容）。返回是否成功。
async function wslWriteFileAsUser(uncPath: string, content: string, user: string): Promise<boolean> {
  const r = await wslExecAsUser(user, `cat > ${shQuote(uncToLinux(uncPath))}`, content)
  return r.code === 0
}

// 以目标用户身份在 WSL 内删一个文件（幂等）。
async function wslUnlinkAsUser(uncPath: string, user: string): Promise<void> {
  await wslExecAsUser(user, `rm -f ${shQuote(uncToLinux(uncPath))}`)
}

// 以目标用户身份在 WSL 内建目录（幂等）。
async function wslMkdirAsUser(uncPath: string, user: string): Promise<void> {
  await wslExecAsUser(user, `mkdir -p ${shQuote(uncToLinux(uncPath))}`)
}

// 冲突判定：目标已有同名文件时，size+mtime 相同 = 同一份（留目标、删源）；
// 不同 = 按 mtime 留新者。返回 'keep-tgt'（删源）或 'keep-src'（源覆盖目标）。
async function conflictKeep(srcFile: string, tgtFile: string): Promise<'keep-src' | 'keep-tgt'> {
  const [s, t] = await Promise.all([fs.stat(srcFile), fs.stat(tgtFile)])
  if (s.size === t.size && Math.round(s.mtimeMs) === Math.round(t.mtimeMs)) return 'keep-tgt'
  return s.mtimeMs >= t.mtimeMs ? 'keep-src' : 'keep-tgt'
}

// 迁移目录（Windows + WSL）：把整个工作区从旧编码目录挪到新路径对应的编码目录，
// 并把 jsonl 里的 cwd 字段全文改写成新路径（resume 时 spawn 用的 cwd 从 jsonl 头部读）。
// 工作区目录里除 jsonl 外还有 <sessionId>/（tool-results）和 memory/，所以整目录挪，不只 jsonl。
export async function migrateWorkspace(opts: {
  host: HostKind
  dir: string
  wslUser?: string
  oldCwd: string
  newCwd: string
  liveIds: Set<string>
}): Promise<MigrateResult> {
  const { host, dir, wslUser, oldCwd, newCwd, liveIds } = opts
  const root = host === 'wsl' ? (await wslProjectsRoot(wslUser)) ?? projectsRoot() : projectsRoot()
  const oldDir = path.join(root, dir)
  const newDir = path.join(root, encodeCwd(newCwd))
  if (oldDir === newDir) throw new Error('新路径与当前路径相同')

  // live 守卫：工作区里有活会话 → 拒绝（进程正在写 jsonl，挪文件会写丢）。
  const entries = await fs.readdir(oldDir)
  for (const f of entries) {
    if (f.endsWith('.jsonl') && liveIds.has(f.replace(/\.jsonl$/, ''))) {
      throw new Error('该工作区有正在运行的会话，请先关闭再迁移')
    }
  }

  const result: MigrateResult = { moved: 0, conflicts: [] }
  // jsonl 里 cwd 是 JSON 字符串，反斜杠被转义（D:\x → D:\\x），按转义后的形式替换才匹配得到。
  // Linux 路径无反斜杠，转义是 no-op，行为不变。
  const esc = (s: string) => s.replace(/\\/g, '\\\\')
  const rewrite = (text: string) => (oldCwd ? text.split(esc(oldCwd)).join(esc(newCwd)) : text)
  // jsonl 的写/删：WSL 侧走"以目标用户身份在 WSL 内落盘"（9P 写会成 root 属主 → claude 写不了 → /compact EACCES）。
  // 源/目标同属一个用户的 projects 根，目录属主 = 该用户，rm 以该用户身份即可删（删文件看目录写权限）。
  const isWsl = host === 'wsl'
  const u = wslUser ?? ''
  const writeJsonl = async (p: string, content: string) => {
    if (isWsl) {
      const ok = await wslWriteFileAsUser(p, content, u)
      if (!ok) throw new Error('WSL 内写入失败（wsl 不可用？）')
    } else {
      await fs.writeFile(p, content, 'utf8')
    }
  }
  const unlinkJsonl = (p: string) => (isWsl ? wslUnlinkAsUser(p, u) : fs.unlink(p).catch(() => {}))

  if (await exists(newDir)) {
    // 目标已存在 → 逐条目合并（jsonl 改写 cwd + 冲突处理；子目录并入；sidecar 挪走）。
    for (const e of await fs.readdir(oldDir, { withFileTypes: true })) {
      const s = path.join(oldDir, e.name)
      const t = path.join(newDir, e.name)
      if (e.isDirectory()) {
        await copyDirRecursive(s, t)
        await rmDirRecursive(s)
        continue
      }
      if (e.name.endsWith('.jsonl')) {
        const id = e.name.replace(/\.jsonl$/, '')
        const out = rewrite(await fs.readFile(s, 'utf8'))
        if (await exists(t)) {
          const keep = await conflictKeep(s, t)
          if (keep === 'keep-tgt') {
            await unlinkJsonl(s)
            result.conflicts.push(`${id}：保留目标侧`)
          } else {
            await writeJsonl(t, out)
            await unlinkJsonl(s)
            result.conflicts.push(`${id}：保留较新（源侧）`)
          }
        } else {
          await writeJsonl(t, out)
          await unlinkJsonl(s)
        }
        result.moved++
      } else {
        // sidecar 等小文件：挪走，冲突时留目标侧（用户自定义以目标为准）。
        if (await exists(t)) {
          await fs.unlink(s).catch(() => {})
        } else {
          await fs.copyFile(s, t)
          await fs.unlink(s).catch(() => {})
        }
      }
    }
    // 合并后 oldDir 应已空；rmdir 只在空时删，留了残留也不会误删。
    await fs.rmdir(oldDir).catch(() => {})
  } else {
    // 目标不存在 → 整目录 rename（快），再改写 jsonl 里的 cwd。
    // rename 是 9P 元数据操作（不重写内容），属主不变；只有"改写 cwd"才真正写 jsonl，
    // 那一步走 WSL 内以目标用户身份落盘（见 writeJsonl）。
    await moveDir(oldDir, newDir)
    for (const f of await fs.readdir(newDir)) {
      if (!f.endsWith('.jsonl')) continue
      const p = path.join(newDir, f)
      const text = await fs.readFile(p, 'utf8')
      const out = rewrite(text)
      if (out !== text) await writeJsonl(p, out)
      result.moved++
    }
  }
  return result
}

// 迁移用户（仅 WSL，会话级）：把某会话的 jsonl + sidecar + <sessionId>/ 子目录
// 从当前用户的 projects 根挪到目标用户的根。不改 cwd（/mnt/... 两个用户看到的一样，只是存储位置不同）。
// 挪完 wslUser 自动生效：listSessionsIn 按"文件在哪个用户的根下"打标，resume 按它起 claude。
export async function migrateSessionUser(opts: {
  dir: string
  fromUser: string
  toUser: string
  sessionId: string
  liveIds: Set<string>
}): Promise<MigrateResult> {
  const { dir, fromUser, toUser, sessionId, liveIds } = opts
  if (liveIds.has(sessionId)) throw new Error('该会话正在运行，请先关闭再迁移')
  const srcRoot = (await wslProjectsRoot(fromUser)) ?? projectsRoot()
  const tgtRoot = (await wslProjectsRoot(toUser)) ?? projectsRoot()
  const srcDir = path.join(srcRoot, dir)
  const tgtDir = path.join(tgtRoot, dir)
  // 目标目录以 toUser 身份建（claude 以 toUser 跑，要能在里面建/写文件）。
  await wslMkdirAsUser(tgtDir, toUser)

  const result: MigrateResult = { moved: 1, conflicts: [] }
  // jsonl：以 toUser 身份在 WSL 内落盘（属主 = toUser，claude 之后能原地重写 → /compact 不 EACCES）。
  // 源侧删除以 fromUser 身份（删文件看源目录写权限，源目录属主 = fromUser）。
  const jsonlS = path.join(srcDir, `${sessionId}.jsonl`)
  const jsonlT = path.join(tgtDir, `${sessionId}.jsonl`)
  if (await exists(jsonlS)) {
    const text = await fs.readFile(jsonlS, 'utf8')
    if (await exists(jsonlT)) {
      const keep = await conflictKeep(jsonlS, jsonlT)
      if (keep === 'keep-tgt') {
        await wslUnlinkAsUser(jsonlS, fromUser)
        result.conflicts.push(`${sessionId}：保留目标侧`)
      } else {
        const ok = await wslWriteFileAsUser(jsonlT, text, toUser)
        if (!ok) throw new Error('WSL 内写入失败（wsl 不可用？）')
        await wslUnlinkAsUser(jsonlS, fromUser)
        result.conflicts.push(`${sessionId}：保留较新（源侧）`)
      }
    } else {
      const ok = await wslWriteFileAsUser(jsonlT, text, toUser)
      if (!ok) throw new Error('WSL 内写入失败（wsl 不可用？）')
      await wslUnlinkAsUser(jsonlS, fromUser)
    }
  }
  // sidecar：claude 不读写它，属主无所谓，走 9P。
  const sideS = path.join(srcDir, `${sessionId}.cc2desk.json`)
  const sideT = path.join(tgtDir, `${sessionId}.cc2desk.json`)
  if (await exists(sideS)) {
    if (await exists(sideT)) {
      const keep = await conflictKeep(sideS, sideT)
      if (keep === 'keep-tgt') {
        await fs.unlink(sideS).catch(() => {})
        result.conflicts.push(`${sessionId}：sidecar 保留目标侧`)
      } else {
        await fs.copyFile(sideS, sideT)
        await fs.unlink(sideS).catch(() => {})
        result.conflicts.push(`${sessionId}：sidecar 保留较新（源侧）`)
      }
    } else {
      await fs.copyFile(sideS, sideT)
      await fs.unlink(sideS).catch(() => {})
    }
  }
  // <sessionId>/ 子目录（tool-results 等）：claude 只读，属主无所谓，走 9P 并入目标、删源。
  const srcSub = path.join(srcDir, sessionId)
  if (await exists(srcSub)) {
    await copyDirRecursive(srcSub, path.join(tgtDir, sessionId))
    await rmDirRecursive(srcSub)
  }
  return result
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
// 换个会话也能翻到之前问过的。按 jsonl mtime 只读最近 maxFiles 个；每文件复用
// parseEvent 抽 kind:'user' 文本（本地命令包装已被过滤），总量截到 maxInputs，去重。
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
      if (ev.type !== 'user') continue
      for (const m of parseEvent(ev)) {
        if (m.kind === 'user' && typeof m.text === 'string' && m.text.trim() && !seen.has(m.text)) {
          seen.add(m.text)
          out.push(m.text)
        }
      }
    }
  }
  out.reverse()
  return out
}

// 每轮指标（live 的 claude.ts 消息循环与这里的 readHistory 后处理共用）。
// SDK 0.3.328 实测（2026-11-20 网关实测两轮）：result.usage 是**单轮值**（与
// model_usage_since_last_result 一致），直接用，不做累计差值；
// duration_api_ms 是**跨轮累计值**（71834→73196），单轮 API 时间须与上次做差；
// ttft_ms 不可靠（首轮 68.8s），真 TTFT 是 ttft_stream_ms，回落才用 ttft_ms。
// prevApiMs = 上一条 result 的累计 duration_api_ms（无 = 本会话首条）；
// retries = 两条 result 之间的 api_retry 次数。
export function computeTurnMetrics(ev: any, retries: number, prevApiMs?: number): TurnMetrics | undefined {
  const u = ev.usage
  if (!u) return undefined
  const n = (k: string): number => (typeof u[k] === 'number' ? u[k] : 0)
  const inTokens = n('input_tokens')
  const outTokens = n('output_tokens')
  const cacheWrite = n('cache_creation_input_tokens')
  const cacheRead = n('cache_read_input_tokens')
  const denom = inTokens + cacheWrite + cacheRead
  const cacheHitRate = denom > 0 ? cacheRead / denom : null
  const ttftMs =
    typeof ev.ttft_stream_ms === 'number' ? ev.ttft_stream_ms : typeof ev.ttft_ms === 'number' ? ev.ttft_ms : null
  const durationMs = typeof ev.duration_ms === 'number' ? ev.duration_ms : 0
  // 累计 duration_api_ms 与上次做差得单轮 API 时间（首条无上次值时直接取）
  const rawApi = typeof ev.duration_api_ms === 'number' ? ev.duration_api_ms : 0
  const apiMs = prevApiMs != null ? Math.max(0, rawApi - prevApiMs) : rawApi
  // 生成段吞吐：分母 = 单轮 API 时间（累计 duration_api_ms 做差）− TTFT；
  // 差值不可用（≤0，如缺字段）时回落到单轮总耗时 − TTFT
  const genSec = (apiMs - (ttftMs ?? 0)) / 1000
  const genSecFallback = (durationMs - (ttftMs ?? 0)) / 1000
  const tps = genSec > 0 ? outTokens / genSec : genSecFallback > 0 ? outTokens / genSecFallback : null
  return {
    inTokens,
    outTokens,
    cacheWrite,
    cacheRead,
    cacheHitRate,
    durationMs,
    apiMs,
    ttftMs,
    tps,
    numTurns: typeof ev.num_turns === 'number' ? ev.num_turns : 0,
    retries
  }
}

// 本地命令的 user 包装（/model priming、其它本地斜杠命令）：CLI 把命令展开成
// <local-command-caveat>…</local-command-caveat> 与 <command-name>…</command-name> 两条
// user 消息落 jsonl。live 路径在 runMessageLoop 的 priming 分支整体吞掉（不 emit），但
// 历史回放（readHistory）会把它渲染成"你"气泡——用户没打这些字，纯干扰。这里识别并丢弃。
// 真实用户消息不会以这两个标记开头，故按前缀匹配安全。
function isLocalCommandWrapper(c: unknown): boolean {
  if (typeof c === 'string') return c.startsWith('<local-command-caveat>') || c.startsWith('<command-name>')
  if (Array.isArray(c)) return c.some((b) => typeof b?.text === 'string' && (b.text.startsWith('<local-command-caveat>') || b.text.startsWith('<command-name>')))
  return false
}

// 把一条 jsonl 事件归一化成 0..n 条 ChatMessage（实时事件也复用这个）
export function parseEvent(ev: any): ChatMessage[] {
  if (!ev || typeof ev !== 'object') return []
  const ts = ev.timestamp ? Date.parse(ev.timestamp) : undefined
  const uid = ev.uuid ?? `x${Math.random().toString(36).slice(2)}`
  switch (ev.type) {
    case 'user': {
      const c = ev.message?.content
      // 本地命令包装（/model priming 等）：不渲染成"你"气泡
      if (isLocalCommandWrapper(c)) return []
      if (typeof c === 'string') {
        return [{ id: uid, kind: 'user', text: c, timestamp: ts }]
      }
      if (Array.isArray(c)) {
        const out: ChatMessage[] = []
        // 结构化输出（TodoWrite/Agent/Edit/Write 等）在 user 消息**顶层** tool_use_result
        // （SDKUserMessage 的顶层字段，与 message 平级），挂到 tool_result 块上，merge 时并进
        // 配对的 tool_use 卡（structuredResult）。三处兜底：
        //   - live SDK 消息：ev.tool_use_result（顶层，snake_case）
        //   - 历史 jsonl：ev.toolUseResult（顶层，camelCase —— CLI 落盘时转了驼峰）
        //   - 个别路径可能塞进 message 内：ev.message.tool_use_result
        const structured =
          ev.tool_use_result ??
          ev.toolUseResult ??
          (ev.message as { tool_use_result?: unknown } | undefined)?.tool_use_result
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
                toolUseId: b.tool_use_id,
                structuredResult: structured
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
        } else if (b?.type === 'thinking') {
          // 思考块：redacted_thinking 无明文 → 占位；否则取 thinking 文本（折叠渲染）
          const t = typeof b.thinking === 'string' ? b.thinking : '[加密思考块]'
          out.push({ id: `${uid}-think`, kind: 'assistant', thinking: t, timestamp: ts })
        } else if (b?.type === 'tool_use') {
          // TodoWrite：input.todos 直接挂卡（历史/live 同构，卡渲染用）
          const todoList =
            b.name === 'TodoWrite' && Array.isArray((b.input as { todos?: unknown[] })?.todos)
              ? ((b.input as { todos: { content: string; status: string; activeForm?: string }[] }).todos.map(
                  (t) => ({
                    content: String(t.content ?? ''),
                    status: (t.status === 'in_progress' || t.status === 'completed' ? t.status : 'pending') as
                      | 'pending'
                      | 'in_progress'
                      | 'completed',
                    activeForm: t.activeForm
                  })
                ))
              : undefined
          out.push({
            id: `${uid}-${b.id}`,
            kind: 'tool',
            tool: { name: b.name, input: b.input, toolUseId: b.id },
            todoList,
            timestamp: ts
          })
        }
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
