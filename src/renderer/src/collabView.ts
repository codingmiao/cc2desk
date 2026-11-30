// 协作组的"视图模型"（纯函数）：把协作组成员对回侧栏的会话列表，算出每个组哪些成员开着。
// 协作组面板（CollabPanel）和侧栏「协作组」选项卡（Sidebar）共用，两边显示的"已开 n/m"必须一致。
// 见 docs/DESIGN-COLLAB.md §12。
import type { SessionMeta, Workspace } from '../../shared/types'
import type { CollabGroup, CollabMember } from '../../shared/collab'

export interface CollabMemberView {
  m: CollabMember
  ws: Workspace | null // 会话所在的目录；null = 会话已不在列表里（被删了）
  s: SessionMeta | null
}
export interface CollabGroupView {
  g: CollabGroup
  members: CollabMemberView[] // 保存时的顺序
  total: number // 成员数
  present: number // 还能在列表里找到的成员数
  live: number // 开着的成员数（内置进程或终端 pty）
  allOpen: boolean // 找得到的成员全都开着（没有可打开的）
}

// 成员对回会话：sessionId + host + WSL 用户 + SSH 主机都相同才算同一个
// （同一 hostLabel|sessionId 是一个成员；wslUser / sshHost 是 hostLabel 的一部分）。
export function findMemberSession(
  workspaces: Workspace[],
  m: Pick<CollabMember, 'sessionId' | 'host' | 'wslUser' | 'sshHost'>
): { ws: Workspace; s: SessionMeta } | null {
  for (const ws of workspaces) {
    for (const s of ws.sessions ?? []) {
      if (s.side) continue // 旁聊不进协作组
      if (s.sessionId !== m.sessionId || s.host !== m.host) continue
      if ((s.wslUser ?? '') !== (m.wslUser ?? '') || (s.sshHost ?? '') !== (m.sshHost ?? '')) continue
      return { ws, s }
    }
  }
  return null
}

// 按创建顺序排列；每组带上成员对回结果和开/关统计
export function collabGroupViews(groups: CollabGroup[] | null | undefined, workspaces: Workspace[]): CollabGroupView[] {
  return [...(Array.isArray(groups) ? groups : [])]
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((g) => {
      const members: CollabMemberView[] = g.members.map((m) => {
        const hit = findMemberSession(workspaces, m)
        return { m, ws: hit?.ws ?? null, s: hit?.s ?? null }
      })
      const present = members.filter((x) => !!x.s)
      const live = present.filter((x) => !!x.s!.live)
      return {
        g,
        members,
        total: members.length,
        present: present.length,
        live: live.length,
        allOpen: present.length > 0 && live.length === present.length
      }
    })
}
