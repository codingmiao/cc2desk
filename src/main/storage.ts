// 读取 ~/.claude/projects/ 下的会话存储（jsonl）。
// 真相源就是 jsonl 文件，这里只负责"列目录"和"解析历史"。
import { promises as fs } from 'fs'
import { randomBytes } from 'crypto'
import path from 'path'
import { wslDistro, wslProjectsRoot, effectiveMonitoredUsers, uncToLinux, wslExecAsUser, shQuote } from './wsl'
import type { HostKind, Workspace } from '../shared/types'
import {
  readHead,
  HEAD_BYTES,
  sidecarPath,
  readSessionMeta,
  listWorkspacesIn,
  projectsRoot,
  planDumpReads,
  listWorkspacesFromDump,
  type DumpEntry
} from './pure/projects'
import { copySessionPure } from './pure/session-meta'

// ↑ 上面 import 的纯函数（readHead/sidecarPath/readSessionMeta/listWorkspacesIn/projectsRoot）
// 都在 pure/projects.ts 里（远端 daemon 共享同源）；这里保留 sidecar 写与 WSL 迁移等有
// host 分支的代码。列表/解析类导出（listCommands/readHistory/readUserInputs）改为
// 从 pure/projects.ts re-export，调用方（index.ts 等）import 路径不变。
// sidecar 的写（saveMeta/rename/delete）与复制的文本变换在 pure/session-meta.ts。

async function readCustomTitle(dir: string, sessionId: string): Promise<string | undefined> {
  return (await readSessionMeta(dir, sessionId)).title
}

// 保存会话元信息（合并写 sidecar：只更新传入的字段，保留其它）。
// title 传空串 = 清除（回落到 jsonl 推导标题）；extraArgs 传空数组 = 清除；settingsPath 传空串 = 清除；
// fullPermissions 传 false = 清除（不传 = 保留原值）；maxBudgetUsd 传 0/undefined = 清除（不传 = 保留原值）；
// mode 传 'tui'/'visual' = 设，不传 = 保留原值。
// saveMeta / renameSession / deleteSession 的实现在 pure/session-meta.ts（远端 daemon 共享同源）。
export { saveMetaPure as saveMeta, renameSessionPure as renameSession, deleteSessionPure as deleteSession } from './pure/session-meta'
export type { SessionMetaPatch } from './pure/session-meta'

// 复制会话：把 jsonl 复制成一份新 sessionId 的文件，保留全部上下文。
// 做法对齐 claude 自己的 --fork-session：只把每条 entry 里的 sessionId 改写成新 id，
// uuid / parentUuid / cwd 等原样保留（实测 claude 的 fork 也是这么做的，uuid 链不动）。
// 副本标题 = 原会话显示标题 + "（副本）"（写 sidecar，否则会从 jsonl 推导出和原会话一样的标题）。
// 返回新 sessionId。
// WSL 侧新 jsonl 以目标用户身份在 WSL 内落盘（9P 写会成 root 属主 → claude 写不了 → /compact EACCES）；
// sidecar 仍走 9P（claude 不读写它，属主无所谓）。SSH 走远端 daemon（remoteCopySession）。
// 改写/继承元信息的实现在 pure/session-meta.ts（Windows/SSH daemon 同源）；这里只负责"谁来落盘"。
export async function copySession(workspaceDir: string, sessionId: string, host: HostKind, wslUser?: string): Promise<string> {
  const writeJsonl =
    host === 'wsl'
      ? async (p: string, text: string) => {
          const ok = await wslWriteFileAsUser(p, text, wslUser ?? '')
          if (!ok) throw new Error('WSL 内写入副本失败（wsl 不可用？）')
        }
      : (p: string, text: string) => fs.writeFile(p, text)
  return copySessionPure(workspaceDir, sessionId, writeJsonl)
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
// 路径必须是绝对 Linux 路径：认不出就抛，绝不把相对路径交给 bash（相对路径 = 写到进程 cwd）。
function toLinuxAbs(uncPath: string): string {
  const p = uncToLinux(uncPath)
  if (!p || !p.startsWith('/')) throw new Error(`不是 WSL 的 UNC 路径：${uncPath}`)
  return p
}

async function wslWriteFileAsUser(uncPath: string, content: string, user: string): Promise<boolean> {
  const r = await wslExecAsUser(user, `cat > ${shQuote(toLinuxAbs(uncPath))}`, content)
  return r.code === 0
}

// 以目标用户身份在 WSL 内删一个文件（幂等）。
async function wslUnlinkAsUser(uncPath: string, user: string): Promise<void> {
  await wslExecAsUser(user, `rm -f ${shQuote(toLinuxAbs(uncPath))}`)
}

// 以目标用户身份在 WSL 内建目录（幂等）。
async function wslMkdirAsUser(uncPath: string, user: string): Promise<void> {
  await wslExecAsUser(user, `mkdir -p ${shQuote(toLinuxAbs(uncPath))}`)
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
// UNC 读不到（9P 共享 \\wsl.localhost 坏掉时所有路径都报 UNKNOWN，实测 VM 跑了几天后会出现，
// wsl --shutdown 后恢复）→ 不再静默返回空：改用 wsl 命令在 WSL 内列目录（listWslViaExec），
// 让 WSL 会话仍然能列出来；并在 getWslIssue() 留一条提示给侧栏。
export async function listWorkspacesWsl(liveIds: Set<string>, poll: boolean): Promise<Workspace[]> {
  const all: Workspace[] = []
  let issue: string | null = null
  const hasDistro = !!(await wslDistro())
  for (const u of effectiveMonitoredUsers()) {
    const root = await wslProjectsRoot(u)
    if (!root) {
      // 有发行版却取不到 $HOME：WSL 卡住 / 正在冷启动，下轮再试
      if (hasDistro && !issue) issue = ISSUE_WSL_HUNG
      continue
    }
    // 测试钩子：UNC 明明是好的也要走降级路径（E2E 验证降级列举和侧栏提示；平时不设）。
    if (!FORCE_WSL_FALLBACK && (await uncDirReadable(root))) {
      all.push(...(await listWorkspacesIn(root, liveIds, 'wsl', poll, u)))
      continue
    }
    const r = await listWslViaExec(u, root, liveIds, poll)
    if (!issue) issue = r.ok ? ISSUE_FALLBACK_OK : ISSUE_FALLBACK_FAIL
    all.push(...r.workspaces)
  }
  wslIssue = issue
  // 跨用户按最近活动排序
  all.sort((a, b) => (b.sessions[0]?.mtime ?? 0) - (a.sessions[0]?.mtime ?? 0))
  return all
}

// ---- WSL 降级列举 + 侧栏提示 ----

const FORCE_WSL_FALLBACK = process.env.CC2DESK_WSL_FORCE_FALLBACK === '1'

let wslIssue: string | null = null
// 最近一轮列举里 WSL 侧的异常（侧栏横幅用）。null = 一切正常 / 本机没有 WSL。
export function getWslIssue(): string | null {
  return wslIssue
}

// 最近一轮降级读取的统计（按用户；排障用：要读几个 / 读回几个 / 输出大小 / 两条命令各花多久）
export const dumpStats = new Map<string, { entries: number; need: number; got: number; outBytes: number; code: number; missing: string[]; msList: number; msRead: number }>()

const ISSUE_FALLBACK_OK =
  'WSL 会话目录通过 \\\\wsl.localhost 读不到，已改用 wsl 命令列出。会话可以打开和使用，但文件树、改名、迁移等依赖该共享的功能会受影响。重启 WSL 可恢复：wsl --shutdown'
const ISSUE_FALLBACK_FAIL = 'WSL 会话目录读不到（\\\\wsl.localhost 和 wsl 命令都失败），WSL 会话暂时列不出来。重启 WSL 可恢复：wsl --shutdown'
const ISSUE_WSL_HUNG = 'WSL 没有响应（取不到 $HOME），WSL 会话暂时列不出来。重启 WSL 可恢复：wsl --shutdown'

// UNC 探测超时：共享"卡住"而不是"报错"时 stat 会挂住，不能让 5s 轮询跟着挂死。
const UNC_PROBE_MS = 8000
// 降级命令超时：find 只列两层，正常 1s 内返回；给到 20s 留冷启动余量。
const DUMP_TIMEOUT_MS = 20000
// 降级命令失败后（超时 / 非 0 退出）的重试间隔：WSL 卡死时每次轮询都 spawn 一个要等满超时的
// wsl.exe，会堆积。间隔内直接用上一次成功的结果。
const DUMP_BACKOFF_MS = 30000

// 清单：projects 根下两层的 jsonl + sidecar，tab 分隔 相对路径(目录/文件) / mtime(s) / size。
// exit 3 = 该用户没有 projects 目录。
const DUMP_LIST_CMD =
  'cd "$HOME/.claude/projects" 2>/dev/null || exit 3\n' +
  "find . -mindepth 2 -maxdepth 2 \\( -name '*.jsonl' -o -name '*.cc2desk.json' \\) -printf '%P\\t%T@\\t%s\\n'"

// 取各文件头部：stdin = 相对路径列表（每行一个），每个文件前打一行带随机 token 的标记，调用方按标记切分。
// token 每次随机：jsonl 内容里不可能碰巧出现"换行 + 标记 + 本次 token"，切分不会被正文干扰。
const dumpReadCmd = (token: string): string =>
  'cd "$HOME/.claude/projects" 2>/dev/null || exit 3\n' +
  'while IFS= read -r f; do\n' +
  '  [ -n "$f" ] || continue\n' +
  `  printf '\\n%s\\n' '@@@MARK:${token}:'"$f"\n` +
  `  head -c ${HEAD_BYTES} -- "$f" 2>/dev/null || true\n` +
  'done'

const lastDump = new Map<string, Workspace[]>() // 用户 → 上一次成功的降级结果（失败/退避期间沿用）
const backoffUntil = new Map<string, number>()
const inflight = new Map<string, Promise<{ ok: boolean; workspaces: Workspace[] }>>()

// 同一 root 同时只留一个探测在飞：共享"卡住"时 stat 要等满超时，5s 轮询叠上来会让挂起的 stat
// 在 libuv 线程池里堆积、饿死别的 fs 操作。后来的调用共用同一个探测结果。
const probeInflight = new Map<string, Promise<boolean>>()

function uncDirReadable(root: string): Promise<boolean> {
  const running = probeInflight.get(root)
  if (running) return running
  const p = (async () => {
    let timer: NodeJS.Timeout | undefined
    try {
      const st = await Promise.race([
        fs.stat(root),
        new Promise<null>((r) => {
          timer = setTimeout(() => r(null), UNC_PROBE_MS)
        })
      ])
      return !!st && st.isDirectory()
    } catch {
      return false
    } finally {
      if (timer) clearTimeout(timer)
      probeInflight.delete(root)
    }
  })()
  probeInflight.set(root, p)
  return p
}

function parseDumpListing(stdout: string): DumpEntry[] {
  const out: DumpEntry[] = []
  for (const line of stdout.split('\n')) {
    const t = line.trim()
    if (!t) continue
    const parts = t.split('\t')
    if (parts.length < 3) continue // wsl.exe 自己的提示行等
    const [rel, mt, size] = parts
    const slash = rel.indexOf('/')
    if (slash <= 0 || slash === rel.length - 1) continue // 不是 目录/文件
    const dir = rel.slice(0, slash)
    const file = rel.slice(slash + 1)
    if (dir.split('/').includes('..') || file.split('/').includes('..')) continue
    // 与 fs.stat().mtimeMs 同口径（毫秒，带小数）；deadCache 的比对容差见 planDumpReads
    const mtime = parseFloat(mt) * 1000
    if (!Number.isFinite(mtime)) continue
    out.push({ dir, file, mtime, size: Number.parseInt(size, 10) || 0 })
  }
  return out
}

// 按标记切分取回的头部文本：相对路径 → 文本（jsonl = 头 64KB，sidecar = 全文）。
export function parseDumpTexts(stdout: string, token: string): Map<string, string> {
  const texts = new Map<string, string>()
  const sep = `\n@@@MARK:${token}:`
  const pieces = stdout.split(sep)
  for (let i = 1; i < pieces.length; i++) {
    const p = pieces[i]
    const nl = p.indexOf('\n')
    if (nl < 0) continue
    texts.set(p.slice(0, nl), p.slice(nl + 1))
  }
  return texts
}

// live 标记按当前 liveIds 重算（沿用的旧结果里 live 可能过期）
function relive(ws: Workspace[], liveIds: Set<string>): Workspace[] {
  return ws.map((w) => ({ ...w, sessions: w.sessions.map((s) => ({ ...s, live: liveIds.has(s.sessionId) })) }))
}

async function listWslViaExec(
  u: string,
  root: string,
  liveIds: Set<string>,
  poll: boolean
): Promise<{ ok: boolean; workspaces: Workspace[] }> {
  const running = inflight.get(u)
  if (running) return running
  const p = (async () => {
    if (Date.now() < (backoffUntil.get(u) ?? 0)) return { ok: false, workspaces: relive(lastDump.get(u) ?? [], liveIds) }
    const cached = () => ({ ok: false, workspaces: relive(lastDump.get(u) ?? [], liveIds) })
    const t0 = Date.now()
    const listing = await wslExecAsUser(u, DUMP_LIST_CMD, undefined, DUMP_TIMEOUT_MS)
    const msList = Date.now() - t0
    if (listing.code === 3) {
      // 该用户没有 projects 目录：真的没有会话，不算异常
      lastDump.delete(u)
      return { ok: true, workspaces: [] }
    }
    if (listing.code !== 0) {
      backoffUntil.set(u, Date.now() + DUMP_BACKOFF_MS)
      return cached()
    }
    const entries = parseDumpListing(listing.stdout)
    const need = planDumpReads(root, entries, liveIds, poll)
    const texts = new Map<string, string>()
    if (need.length > 0) {
      const token = randomBytes(8).toString('hex')
      // 末尾必须补换行：read 读到没有换行结尾的最后一行时返回非 0，while 循环体不执行，最后一个文件会被漏掉。
      const t1 = Date.now()
      const r = await wslExecAsUser(u, dumpReadCmd(token), need.join('\n') + '\n', DUMP_TIMEOUT_MS)
      const msRead = Date.now() - t1
      for (const [k, v] of parseDumpTexts(r.stdout, token)) texts.set(k, v)
      dumpStats.set(u, {
        entries: entries.length,
        need: need.length,
        got: texts.size,
        outBytes: r.stdout.length,
        code: r.code,
        missing: need.filter((k) => !texts.has(k)).slice(0, 5),
        msList,
        msRead
      })
      if (r.code !== 0) {
        backoffUntil.set(u, Date.now() + DUMP_BACKOFF_MS)
        return cached()
      }
    }
    const workspaces = listWorkspacesFromDump(root, liveIds, 'wsl', poll, u, entries, texts)
    lastDump.set(u, workspaces)
    return { ok: true, workspaces }
  })()
  inflight.set(u, p)
  try {
    return await p
  } finally {
    inflight.delete(u)
  }
}

// parseEvent / computeTurnMetrics moved to pure/parse.ts; listCommands / readHistory /
// readUserInputs / projectsRoot / listWorkspacesIn moved to pure/projects.ts
// (all shared with remote daemon); re-export here for compat — 调用方 import 路径不变。
export { parseEvent, computeTurnMetrics, retryNotice } from './pure/parse'
export { listCommands, readHistory, readUserInputs, projectsRoot } from './pure/projects'
