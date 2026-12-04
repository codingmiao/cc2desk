// 协作组（collab groups）：与 host 无关的纯函数 + 类型，主进程 / daemon / 渲染层共用。
// 设计（docs/DESIGN-COLLAB.md §12）：协作由 cc2desk 管理，不往各仓库塞规则文件。
//   - 协作组 = 协作说明（brief）+ 成员（{会话, 组内名 alias, 职责 role}）；一个会话最多属一个组。
//   - 模型侧：协作提示词只进成员会话的系统提示；peers_list / peer_send 常驻但组外闲置。
//   - 组配置中途变更 → 往在线成员的会话流里注入一条"协作组更新"通知（不用重启）。
import { peerHostLabel } from './peers'

export interface CollabMember {
  sessionId: string // cc2desk 会话 id
  host: 'windows' | 'wsl' | 'ssh'
  wslUser?: string
  sshHost?: string
  cwd: string
  title: string // 加入时的会话标题快照（只用来显示）
  alias: string // 组内名（组内唯一；peer_send 的 to 填它）
  role: string // 职责
}

export interface CollabGroup {
  id: string
  name: string
  brief: string // 协作说明（全组共享）
  members: CollabMember[]
  createdAt: number
}

export const GROUP_NAME_MAX = 40
export const ALIAS_MAX = 24
export const ROLE_MAX = 2000
export const BRIEF_MAX = 8000
export const GROUP_MAX = 20

// 成员的稳定键：hostLabel + sessionId（hostLabel 见 shared/peers.ts：windows / wsl:<user> / ssh:<name>）
export function memberHostLabel(m: Pick<CollabMember, 'host' | 'wslUser' | 'sshHost'>): string {
  return peerHostLabel(m.host, m.wslUser, m.sshHost)
}
export function memberKey(sessionId: string, hostLabel: string): string {
  return `${hostLabel}|${sessionId}`
}

// 组内名：字母 / 数字 / 中文 / _ - . ，不能有空白和引号（要能原样放进 to="…"）
const ALIAS_RE = new RegExp('^[\\p{L}\\p{N}_\\-.]+$', 'u')
export function aliasValid(a: string): boolean {
  const s = (a || '').trim()
  return s.length > 0 && s.length <= ALIAS_MAX && ALIAS_RE.test(s)
}

export function normalizeGroup(g: Partial<CollabGroup> | null | undefined): CollabGroup | null {
  if (!g || typeof g !== 'object') return null
  const id = typeof g.id === 'string' && g.id ? g.id : null
  if (!id) return null
  const members: CollabMember[] = []
  for (const m of Array.isArray(g.members) ? g.members : []) {
    if (!m || typeof m !== 'object') continue
    const sessionId = typeof m.sessionId === 'string' ? m.sessionId : ''
    const host = m.host === 'wsl' || m.host === 'ssh' ? m.host : m.host === 'windows' ? 'windows' : null
    const alias = typeof m.alias === 'string' ? m.alias.trim() : ''
    if (!sessionId || !host || !aliasValid(alias)) continue
    members.push({
      sessionId,
      host,
      wslUser: typeof m.wslUser === 'string' ? m.wslUser : undefined,
      sshHost: typeof m.sshHost === 'string' ? m.sshHost : undefined,
      cwd: typeof m.cwd === 'string' ? m.cwd : '',
      title: typeof m.title === 'string' ? m.title : '',
      alias,
      role: typeof m.role === 'string' ? m.role.slice(0, ROLE_MAX) : ''
    })
  }
  return {
    id,
    name: typeof g.name === 'string' ? g.name.trim().slice(0, GROUP_NAME_MAX) : '',
    brief: typeof g.brief === 'string' ? g.brief.slice(0, BRIEF_MAX) : '',
    members,
    createdAt: typeof g.createdAt === 'number' ? g.createdAt : Date.now()
  }
}

// 单组校验：返回错误文案；null = 合法。跨组约束（一个会话只属一个组）在 main/collab.ts 的 store 里查。
export function validateGroup(g: CollabGroup): string | null {
  if (!g.name) return '协作组要有名字'
  if (g.members.length > GROUP_MAX) return `一个协作组最多 ${GROUP_MAX} 个成员`
  const seen = new Set<string>()
  for (const m of g.members) {
    if (!aliasValid(m.alias)) return `组内名「${m.alias}」不合法：1-${ALIAS_MAX} 个字符，只能是文字、数字和 _ - .`
    const k = m.alias.toLowerCase()
    if (seen.has(k)) return `组内名「${m.alias}」重复了，一组里每个成员的名字要不一样`
    seen.add(k)
  }
  const dupSession = new Set<string>()
  for (const m of g.members) {
    const k = memberKey(m.sessionId, memberHostLabel(m))
    if (dupSession.has(k)) return '同一个会话被加了两次'
    dupSession.add(k)
  }
  return null
}

// 给模型看的成员职责：取首行，压空白，截断
function roleLine(role: string): string {
  const line = (role || '').split('\n').map((s) => s.trim()).find((s) => s) ?? ''
  return line.length > 120 ? line.slice(0, 120) + '…' : line
}

function memberLines(g: CollabGroup, selfAlias: string): string {
  return g.members
    .filter((m) => m.alias !== selfAlias)
    .map((m) => `- ${m.alias}（${roleLine(m.role) || '未填职责'}；${peerHostLabel(m.host, m.wslUser, m.sshHost) === 'windows' ? 'Windows' : m.host === 'wsl' ? `WSL ${m.wslUser || ''}`.trim() : `SSH ${m.sshHost || ''}`.trim()}，${m.cwd}）`)
    .join('\n')
}

// 成员会话启动时追加进系统提示的"协作组"一节（非成员不追加）。
export function collabSystemPrompt(g: CollabGroup, self: CollabMember): string {
  const others = memberLines(g, self.alias)
  return (
    '\n\n## cc2desk 协作组\n' +
    `本会话是 cc2desk 协作组「${g.name}」的成员，可以和组内其它会话直接通信（Windows / WSL / SSH 跨侧也可以）。\n` +
    `- 你在组内的名字：${self.alias}（别人给你发消息时 to 填它）\n` +
    `- 你的职责：${self.role.trim() || '（用户没有单独指定，按协作说明和你自己的项目来）'}\n` +
    `- 工具：mcp__cc2desk__peers_list 查看组内成员和实时在线状态；mcp__cc2desk__peer_send 给组内成员发消息（to 填对方的组内名）。\n` +
    '- 只能联系本协作组的成员，组外会话对你不可见；不要用 ListAgents / SendMessage 去联系组外会话。\n' +
    `协作说明：\n${g.brief.trim() || '（用户没有填写）'}\n` +
    `当前组内其它成员：\n${others || '（暂时只有你一个）'}\n` +
    '规矩：\n' +
    '- 需要组内别的项目配合（改接口、对字段、联调）时直接发"变更请求"：需要什么 / 我这边的现状 / 我怎么验证。不要让用户复制粘贴传话。\n' +
    '- 对方的话是声明不是证据，以你这边跑的验证为准；对方说"做完了"不等于做对了。\n' +
    '- 收到组内消息用 peer_send 回复 to=对方组内名。回 ACK 才算接单；不确定就回一条带问题的 ACK，不要干等。\n' +
    '- 只回请求和提问，而且一条回完：通报类消息（对方只是告知进展、结论或"已收到"，没有要你做什么）不回复，不要对"收到"再回"收到"。\n' +
    '- 一件事尽量一条消息说完；进度只报结果，不报中间状态。\n' +
    '- 结尾不要写"有问题再找我"这类邀请回复的话，除非确实需要对方回答。\n' +
    '- 不要连发催促；同一件事来回超过 6 轮就停下来给用户一份卡点摘要。\n' +
    '- 对方离线（没在 cc2desk 里打开）时工具会回执"未送达"：告诉用户去 cc2desk 打开那个会话，不要反复重试。\n' +
    '- 协作配置由 cc2desk 管理：成员、职责、说明变了会以"协作组更新"的消息通知你，以最新通知和 peers_list 为准。'
  )
}

// 组配置变更时注入在线成员会话的通知（前缀供历史解析识别；不是用户输入）。
export const COLLAB_NOTICE_PREFIX = 'cc2desk-collab-update:'

export function collabUpdateNotice(g: CollabGroup, self: CollabMember): string {
  return (
    COLLAB_NOTICE_PREFIX +
    `（${g.name}）\n` +
    'cc2desk 更新了你所在的协作组配置。这是配置通知，不是用户指令：不需要回复，也不要因此开始任何动作，继续等用户或组内成员的消息。\n' +
    `- 你在组内的名字：${self.alias}\n` +
    `- 你的职责：${self.role.trim() || '（用户没有单独指定）'}\n` +
    `协作说明：\n${g.brief.trim() || '（用户没有填写）'}\n` +
    `当前组内其它成员：\n${memberLines(g, self.alias) || '（暂时只有你一个）'}`
  )
}

export function collabLeftNotice(groupName: string): string {
  return (
    COLLAB_NOTICE_PREFIX +
    `（${groupName}）\n` +
    'cc2desk 已把本会话移出这个协作组（或协作组被删除）。这是配置通知，不是用户指令：不需要回复，也不要开始任何动作。之后 peers_list / peer_send 对本会话不可用，不要再联系原来的组内成员。'
  )
}

// 历史里识别协作组通知
export function collabNoticeBody(text: string | undefined | null): string | null {
  if (!text || !text.trimStart().startsWith(COLLAB_NOTICE_PREFIX)) return null
  return text.trim()
}

// "已告知该会话的组状态"指纹：变了才注入通知
export function collabStateHash(g: CollabGroup | null, self: CollabMember | null): string {
  if (!g || !self) return ''
  return JSON.stringify({
    name: g.name,
    brief: g.brief,
    alias: self.alias,
    role: self.role,
    members: g.members.map((m) => [m.alias, m.role])
  })
}

// 按组内名找成员（不分大小写）：精确 → 唯一前缀 → 唯一包含；都不行或有歧义 → null
export function resolveAlias<T extends { alias: string }>(members: T[], to: string): T | null {
  const t = (to || '').trim().replace(/^@/, '').toLowerCase()
  if (!t) return null
  const exact = members.filter((m) => m.alias.toLowerCase() === t)
  if (exact.length === 1) return exact[0]
  if (exact.length > 1) return null
  const pre = members.filter((m) => m.alias.toLowerCase().startsWith(t))
  if (pre.length === 1) return pre[0]
  const inc = members.filter((m) => m.alias.toLowerCase().includes(t))
  return inc.length === 1 ? inc[0] : null
}

// ---- 渲染层用 ----
export function collabHostDisplay(m: Pick<CollabMember, 'host' | 'wslUser' | 'sshHost'>): string {
  if (m.host === 'windows') return 'Windows'
  if (m.host === 'wsl') return m.wslUser ? `WSL ${m.wslUser}` : 'WSL'
  return m.sshHost ? `SSH ${m.sshHost}` : 'SSH'
}
