// 读取 ~/.claude/projects/ 下的会话存储（jsonl）。
// 真相源就是 jsonl 文件，这里只负责"列目录"和"解析历史"。
import { promises as fs } from 'fs'
import { randomUUID } from 'crypto'
import path from 'path'
import { wslProjectsRoot, effectiveMonitoredUsers, uncToLinux, wslExecAsUser, shQuote } from './wsl'
import { normalizeSettingsPathValue } from './hooks'
import type { HostKind, Workspace } from '../shared/types'
import {
  readHead,
  sidecarPath,
  readSessionMeta,
  listWorkspacesIn,
  projectsRoot,
  type SidecarMeta
} from './pure/projects'

// ↑ 上面 import 的纯函数（readHead/sidecarPath/readSessionMeta/listWorkspacesIn/projectsRoot）
// 都在 pure/projects.ts 里（远端 daemon 共享同源）；这里保留 sidecar 写与 WSL 迁移等有
// host 分支的代码。列表/解析类导出（listCommands/readHistory/readUserInputs）改为
// 从 pure/projects.ts re-export，调用方（index.ts 等）import 路径不变。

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

// listWorkspacesIn 已抽到 pure/projects.ts（远端 daemon 共享同源）。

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

// parseEvent / computeTurnMetrics moved to pure/parse.ts; listCommands / readHistory /
// readUserInputs / projectsRoot / listWorkspacesIn moved to pure/projects.ts
// (all shared with remote daemon); re-export here for compat — 调用方 import 路径不变。
export { parseEvent, computeTurnMetrics } from './pure/parse'
export { listCommands, readHistory, readUserInputs, projectsRoot } from './pure/projects'
