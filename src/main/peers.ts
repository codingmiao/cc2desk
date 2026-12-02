// 多会话协作 hub（仅主进程）：花名册 + 协作组上下文 + 组内消息路由 + 配置变更通知。
//   listPeers()     = Windows 注册表 + 本进程内置会话 + 每条活着的远端连接（WSL / SSH daemon）的花名册
//   peerContext()   = 某会话的协作组上下文（peers_list 的内容）；不在组 → inGroup=false
//   peerSend()      = 模型调 mcp__cc2desk__peer_send：按组内名找成员 → 同侧内置本地注入 / 经连接 relaySend
//   collabNotify*   = 协作组保存 / 删除后，把配置变更注入在线成员（不用重启会话）
// claude.ts 把自己的会话表注册进来（registerPeerSink），避免和它互相 import。
// daemon 侧的 peers_list / peer_send 通过反向请求（remote.ts setReverseHandler）走到这里。
// 见 docs/DESIGN-COLLAB.md §12。
import { readPeerRegistry, toPeerSession, peerNameFor, NOT_IN_GROUP } from './pure/peers'
import { peerHostDisplay, peerHostLabel, type PeerSession, type RelayPayload, type PeerToolContext, type PeerRosterItem } from '../shared/peers'
import {
  collabSystemPrompt,
  collabUpdateNotice,
  collabLeftNotice,
  collabStateHash,
  resolveAlias,
  memberKey,
  memberHostLabel,
  collabHostDisplay,
  type CollabGroup,
  type CollabMember
} from '../shared/collab'
import { getGroups, groupOf } from './collab'
import { remotePeerConns, remotePeerCall, setReverseHandler } from './remote'
import type { StartSessionOpts } from '../shared/types'

export interface PeerLocalSession {
  sessionId: string
  name: string
  cwd: string
  busy: boolean
  bypass: boolean
  entrypoint?: string
}

export interface PeerSink {
  // 本进程托管的内置会话（Windows 侧）
  localSessions(): PeerLocalSession[]
  // 往本进程的某个内置会话注入中继消息；null = 已投递，否则是回执
  injectLocal(sessionId: string, payload: RelayPayload): string | null
}

let sink: PeerSink | null = null
export function registerPeerSink(s: PeerSink | null): void {
  sink = s
}

// ---- 花名册 ----

export async function listPeers(): Promise<PeerSession[]> {
  const out: PeerSession[] = []
  const ours = new Map<string, PeerLocalSession>()
  if (sink) for (const o of sink.localSessions()) ours.set(o.sessionId, o)
  const seen = new Set<string>()
  // Windows 侧：注册表（别的 Claude Code 进程 + 我们自己的）
  for (const j of await readPeerRegistry()) {
    const o = ours.get(j.sessionId!)
    seen.add(j.sessionId!)
    out.push(toPeerSession(j, 'windows', 'windows', o ? { bypass: o.bypass, busy: o.busy, name: o.name, entrypoint: o.entrypoint } : undefined))
  }
  // 注册表里还没有的本进程会话（刚起、注册表写入有延迟）
  for (const o of ours.values()) {
    if (seen.has(o.sessionId)) continue
    out.push({
      id: o.sessionId,
      name: o.name || peerNameFor(o.cwd),
      nameSource: 'user',
      cwd: o.cwd,
      host: 'windows',
      hostLabel: 'windows',
      busy: o.busy,
      entrypoint: o.entrypoint,
      ours: true,
      canRelay: !o.bypass
    })
  }
  // 远端侧：每条活着的连接问一次 daemon（不可达的那侧略过，不触发重连/安装）
  await Promise.all(
    remotePeerConns().map(async (c) => {
      try {
        const list = await c.rpc<PeerSession[]>('listPeers')
        if (!Array.isArray(list)) return
        for (const p of list) if (p && typeof p.id === 'string') out.push({ ...p, host: c.kind, hostLabel: c.hostLabel })
      } catch {
        /* 该侧不可达：花名册里不出它 */
      }
    })
  )
  return out
}

// ---- 协作组 ----

function findLive(peers: PeerSession[], m: CollabMember): PeerSession | undefined {
  const label = memberHostLabel(m)
  return peers.find((p) => p.id === m.sessionId && p.hostLabel === label)
}

export function memberLive(m: CollabMember, peers: PeerSession[]): boolean {
  return !!findLive(peers, m)
}

// 会话的协作组上下文（peers_list 的内容）。daemon 经反向请求拿。
export async function peerContext(sessionId: string, hostLabel: string): Promise<PeerToolContext> {
  const hit = groupOf(sessionId, hostLabel)
  if (!hit) return { inGroup: false, roster: [] }
  const peers = await listPeers()
  const roster: PeerRosterItem[] = hit.others.map((m) => {
    const live = findLive(peers, m)
    return {
      alias: m.alias,
      role: m.role,
      online: !!live,
      builtin: !!live?.ours,
      busy: !!live?.busy,
      hostLabel: memberHostLabel(m),
      cwd: m.cwd
    }
  })
  return {
    inGroup: true,
    groupName: hit.group.name,
    brief: hit.group.brief,
    selfAlias: hit.member.alias,
    selfRole: hit.member.role,
    roster
  }
}

// ---- 组内消息 ----

// 每个发送会话每小时上限（防两个模型互相催生无限来回）
const RATE_PER_HOUR = 30
const rateBuckets = new Map<string, number[]>()
function overRate(sessionId: string): boolean {
  const now = Date.now()
  const arr = (rateBuckets.get(sessionId) ?? []).filter((t) => now - t < 3600_000)
  if (arr.length >= RATE_PER_HOUR) {
    rateBuckets.set(sessionId, arr)
    return true
  }
  arr.push(now)
  rateBuckets.set(sessionId, arr)
  if (rateBuckets.size > 500) rateBuckets.delete(rateBuckets.keys().next().value as string)
  return false
}

export interface PeerSender {
  sessionId: string
  hostLabel: string // 'windows' | 'wsl:<user>' | 'ssh:<name>' —— 与远端连接的 key 同形
  bypass: boolean
}

function rosterHint(group: CollabGroup, self: CollabMember): string {
  const others = group.members.filter((m) => m !== self)
  if (others.length === 0) return '协作组里暂时只有你一个成员。'
  return '组内其它成员：' + others.map((m) => `${m.alias}（${collabHostDisplay(m)}，${m.cwd}）`).join('、') + '。用 mcp__cc2desk__peers_list 可以看谁在线。'
}

// 给模型看的回执文本。永远不抛（工具结果要回到模型手里）。
export async function peerSend(from: PeerSender, to: string, message: string, summary?: string): Promise<string> {
  const hit = from.sessionId ? groupOf(from.sessionId, from.hostLabel) : null
  if (!hit) return `未发送：${NOT_IN_GROUP}`
  const target = resolveAlias(hit.others, to)
  if (!target) return `未发送：协作组「${hit.group.name}」里没有叫 "${to}" 的成员。` + rosterHint(hit.group, hit.member)
  const peers = await listPeers()
  const live = findLive(peers, target)
  if (!live) {
    return `未送达：${target.alias} 离线（这个会话现在没有在 cc2desk 里打开）。请告诉用户去 cc2desk 打开它（${collabHostDisplay(target)}，${target.cwd}），不要反复重试。`
  }
  if (!live.ours) {
    return `未送达：${target.alias} 开着，但不是 cc2desk 内置模式打开的会话，收不了 cc2desk 的协作消息。请让用户在 cc2desk 里用内置模式打开那个项目（${collabHostDisplay(target)}，${target.cwd}）。`
  }
  if (live.bypass && !from.bypass) {
    return `未发送：${target.alias} 是"完全权限"会话，按官方入站策略会扣住非完全权限来源的消息（cc2desk 中继同样不投）。请让用户把两边设成同样的权限模式。`
  }
  if (overRate(from.sessionId)) return '未发送：本会话一小时内给其它会话发消息已达上限（30 条），稍后再试或让用户协调。'
  const payload: RelayPayload = {
    kind: 'relay',
    fromSessionId: from.sessionId,
    fromName: hit.member.alias,
    fromHost: from.hostLabel,
    toSessionId: target.sessionId,
    toName: target.alias,
    body: message,
    summary
  }
  try {
    const r = await deliver(target, payload)
    if (r) return `未送达：${r}`
    return `已送达 ${target.alias}（${peerHostDisplay(live.hostLabel)}，${live.busy ? '正在忙，会在两次工具调用之间读到' : '空闲，会立即处理'}）。对方回复会出现在本会话里。`
  } catch (e) {
    return `未送达：${collabHostDisplay(target)} 侧连接异常（${e instanceof Error ? e.message : String(e)}）。`
  }
}

// 往成员会话投一条（同侧 Windows → 本地注入；远端 → 经连接 relaySend）。抛 = 连接异常。
function deliver(m: CollabMember, payload: RelayPayload): Promise<string | null> {
  return deliverTo(memberHostLabel(m), m.sessionId, payload)
}

// 按会话 id + 所在侧投一条中继载荷。外部接口（extapi.ts）也走这里：目标不必在协作组里。
export function deliverTo(hostLabel: string, sessionId: string, payload: RelayPayload): Promise<string | null> {
  if (hostLabel === 'windows') {
    return Promise.resolve(sink ? sink.injectLocal(sessionId, payload) : '本进程没有内置会话')
  }
  return remotePeerCall<string | null>(hostLabel, 'relaySend', { payload })
}

// ---- 配置变更通知 ----

// 已经把某份组配置告诉过的会话：key（hostLabel|sessionId）→ { 指纹, 组名 }。
// 启动时进了系统提示的也算；之后保存协作组时指纹变了才注入通知。会话不在线的条目丢掉（下次打开走系统提示）。
const told = new Map<string, { hash: string; group: string }>()

// 会话启动时：是协作组成员 → 追加进系统提示的"协作组"一节；不是 → undefined（提示词干净）。
// 只有续接的会话（resumeId）启动时才知道 id；新建会话 / 旁聊分叉拿到的是新 id，不属任何组。
export function collabAppendForOpts(opts: StartSessionOpts): string | undefined {
  if (!opts.resumeId || opts.forkFrom) return undefined
  const label = peerHostLabel(opts.host, opts.wslUser, opts.sshHost)
  const hit = groupOf(opts.resumeId, label)
  if (!hit) return undefined
  told.set(memberKey(hit.member.sessionId, label), { hash: collabStateHash(hit.group, hit.member), group: hit.group.name })
  return collabSystemPrompt(hit.group, hit.member)
}

let notifyTimer: ReturnType<typeof setTimeout> | null = null
// 协作组保存 / 删除后调用：防抖后把变更通知在线成员（异步自跑，不阻塞 IPC）。
export function collabNotifySoon(): void {
  if (notifyTimer) clearTimeout(notifyTimer)
  notifyTimer = setTimeout(() => {
    notifyTimer = null
    void collabNotifyNow()
  }, 400)
}

export async function collabNotifyNow(): Promise<void> {
  const groups = getGroups()
  const peers = await listPeers()
  const inGroup = new Set<string>()
  for (const g of groups) {
    for (const m of g.members) {
      const label = memberHostLabel(m)
      const key = memberKey(m.sessionId, label)
      inGroup.add(key)
      const live = findLive(peers, m)
      if (!live?.ours) {
        told.delete(key)
        continue
      }
      const h = collabStateHash(g, m)
      if (told.get(key)?.hash === h) continue
      const prev = told.get(key)
      told.set(key, { hash: h, group: g.name })
      const payload: RelayPayload = {
        kind: 'notice',
        fromSessionId: 'cc2desk',
        fromName: 'cc2desk',
        fromHost: 'windows',
        toSessionId: m.sessionId,
        toName: m.alias,
        body: collabUpdateNotice(g, m)
      }
      try {
        const r = await deliver(m, payload)
        if (r) {
          // 没投进去（回执非空）：指纹退回去，下次保存协作组时还会补发这份配置
          if (prev) told.set(key, prev)
          else told.delete(key)
        }
      } catch {
        if (prev) told.set(key, prev)
        else told.delete(key)
        /* 该侧连接异常：下次保存时再试 */
      }
    }
  }
  // 被移出组（或组被删）的会话：告知一声，之后工具对它不可用
  for (const [key, t] of [...told]) {
    if (inGroup.has(key)) continue
    told.delete(key)
    const i = key.indexOf('|')
    const label = key.slice(0, i)
    const m: CollabMember = {
      sessionId: key.slice(i + 1),
      host: label === 'windows' ? 'windows' : label.startsWith('wsl:') ? 'wsl' : 'ssh',
      wslUser: label.startsWith('wsl:') ? label.slice(4) || undefined : undefined,
      sshHost: label.startsWith('ssh:') ? label.slice(4) || undefined : undefined,
      cwd: '',
      title: '',
      alias: '',
      role: ''
    }
    const live = findLive(peers, m)
    if (!live?.ours) continue
    const payload: RelayPayload = {
      kind: 'notice',
      fromSessionId: 'cc2desk',
      fromName: 'cc2desk',
      fromHost: 'windows',
      toSessionId: m.sessionId,
      toName: m.alias,
      body: collabLeftNotice(t.group)
    }
    try {
      await deliver(m, payload)
    } catch {
      /* 该侧连接异常 */
    }
  }
}

// ---- 反向请求（daemon → 主进程）----

type ReverseHandler = (op: string, args: Record<string, unknown>, hostLabel: string) => Promise<unknown>

setReverseHandler((async (op: string, args: Record<string, unknown>, hostLabel: string): Promise<unknown> => {
  // 发送方 / 调用方所在侧 = 这条反向请求进来的连接键（daemon 不知道自己的标签，它给的不作数）
  if (op === 'listPeers') return listPeers()
  if (op === 'peerContext') {
    const a = args as { sessionId?: unknown }
    return peerContext(typeof a.sessionId === 'string' ? a.sessionId : '', hostLabel)
  }
  if (op === 'peerSend') {
    const a = args as { sessionId?: unknown; bypass?: unknown; to?: unknown; message?: unknown; summary?: unknown }
    if (typeof a.to !== 'string' || typeof a.message !== 'string') return '未发送：参数不完整'
    const f: PeerSender = {
      sessionId: typeof a.sessionId === 'string' ? a.sessionId : '',
      hostLabel,
      bypass: a.bypass === true
    }
    return peerSend(f, a.to, a.message, typeof a.summary === 'string' ? a.summary : undefined)
  }
  throw new Error(`未知反向 op：${op}`)
}) as ReverseHandler)
