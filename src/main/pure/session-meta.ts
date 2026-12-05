// 会话 sidecar（<sessionId>.cc2desk.json）的写操作：保存元信息 / 重命名 / 删除 / 复制。
// 从 storage.ts 抽出，纯 fs/path 代码——主进程（Windows/WSL-UNC）与远端 daemon（SSH）共享
// 同一份实现，保证本地与远端对同一份 jsonl 的改写行为不漂移（见 DESIGN-REMOTE.md §3.3）。
// WSL 的"以目标用户身份落盘"（9P 属主问题）留在 storage.ts 的 copySession 里，不在这里。
import { promises as fs } from 'fs'
import { randomUUID } from 'crypto'
import path from 'path'
import { normalizeSettingsPathValue } from './settings-args'
import { readHead, sidecarPath, readSessionMeta, forgetSession, type SidecarMeta } from './projects'

export interface SessionMetaPatch {
  title?: string
  extraArgs?: string[]
  settingsPath?: string
  fullPermissions?: boolean
  maxBudgetUsd?: number
  mode?: 'tui' | 'visual'
  side?: boolean
}

// 保存会话元信息（合并写 sidecar：只更新传入的字段，保留其它）。
// title 传空串 = 清除（回落到 jsonl 推导标题）；extraArgs 传空数组 = 清除；settingsPath 传空串 = 清除；
// fullPermissions 传 false = 清除（不传 = 保留原值）；maxBudgetUsd 传 0/undefined = 清除（不传 = 保留原值）；
// mode 传 'tui'/'visual' = 设，不传 = 保留原值。
export async function saveMetaPure(workspaceDir: string, sessionId: string, meta: SessionMetaPatch): Promise<void> {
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
    const sp = normalizeSettingsPathValue(meta.settingsPath)
    if (sp) next.settingsPath = sp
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
  if (
    !next.title &&
    !next.extraArgs?.length &&
    !next.settingsPath &&
    !next.fullPermissions &&
    !next.maxBudgetUsd &&
    !next.mode &&
    !next.side
  ) {
    try {
      await fs.unlink(p)
    } catch {
      /* 没有 sidecar 就忽略 */
    }
    forgetSession(workspaceDir, sessionId)
    return
  }
  // 全新 cwd 的 projects 子目录可能还没被 CLI 建出来（jsonl 稍后才落盘）→ 先确保目录存在，
  // 否则 writeFile 会 ENOENT（新建会话首条消息即 saveMeta 的场景）。
  await fs.mkdir(workspaceDir, { recursive: true })
  await fs.writeFile(p, JSON.stringify(next, null, 2), 'utf8')
  // 列举缓存里这条会话的 meta 是按旧 sidecar 算的：丢掉，下一轮轮询重读（否则没在运行的会话
  // 一直显示旧值，直到手动刷新或重新变 live）。
  forgetSession(workspaceDir, sessionId)
}

// 重命名会话（空串 = 清除，回落到 jsonl 推导标题）。
// 只改 title、保留 sidecar 里的其它元信息——以前这里是整文件覆盖成 {title}，
// 一次重命名就把 extraArgs / fullPermissions / 预算 / mode / side 全抹掉。
export async function renameSessionPure(workspaceDir: string, sessionId: string, title: string): Promise<void> {
  await saveMetaPure(workspaceDir, sessionId, { title })
}

// 删除会话：删 jsonl + sidecar（都删，幂等）
export async function deleteSessionPure(workspaceDir: string, sessionId: string): Promise<void> {
  for (const p of [path.join(workspaceDir, `${sessionId}.jsonl`), sidecarPath(workspaceDir, sessionId)]) {
    try {
      await fs.unlink(p)
    } catch {
      /* 已不存在就忽略 */
    }
  }
}

// 复制会话的纯文本变换：把 jsonl 全文里的 sessionId 改写成新 id。
// 做法对齐 claude 自己的 --fork-session：只把每条 entry 里的 sessionId 改写成新 id，
// uuid / parentUuid / cwd 等原样保留（实测 claude 的 fork 也是这么做的，uuid 链不动）。
export function forkSessionText(sessionId: string, text: string): { newId: string; out: string } {
  const newId = randomUUID()
  const out = text.split('\n').map((line) => (line ? line.split(sessionId).join(newId) : line)).join('\n')
  return { newId, out }
}

// 复制会话：jsonl 复制成一份新 sessionId 的文件，保留全部上下文。
// 副本标题 = 原会话显示标题 + "（副本）"（写 sidecar，否则会从 jsonl 推导出和原会话一样的标题）。
// 副本继承原会话的启动元信息（extraArgs/settingsPath/fullPermissions/预算/mode/side）——
// 副本是同一个 cwd 下的同一种会话，不继承的话打开副本会悄悄丢掉权限模式等设置。
// writeJsonl 可替换落盘方式（WSL 要以目标用户身份在 WSL 内写，见 storage.ts copySession）。
// 返回新 sessionId。
export async function copySessionPure(
  workspaceDir: string,
  sessionId: string,
  writeJsonl: (p: string, text: string) => Promise<void> = (p, text) => fs.writeFile(p, text)
): Promise<string> {
  const src = path.join(workspaceDir, `${sessionId}.jsonl`)
  const text = await fs.readFile(src, 'utf8')
  const { newId, out } = forkSessionText(sessionId, text)
  await writeJsonl(path.join(workspaceDir, `${newId}.jsonl`), out)
  const cur = await readSessionMeta(workspaceDir, sessionId)
  const base = cur.title ?? (await readHead(src)).title
  const { title: _drop, ...inherit } = cur
  void _drop
  await fs.writeFile(sidecarPath(workspaceDir, newId), JSON.stringify({ ...inherit, title: `${base}（副本）` }, null, 2), 'utf8')
  forgetSession(workspaceDir, newId)
  return newId
}
