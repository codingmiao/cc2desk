// 多会话协作（peers）：与 host 无关的纯函数 + 类型，主进程 / daemon / 渲染层共用。
// 背景：Claude Code 自带跨会话消息（ListAgents / SendMessage），但只覆盖"同一个 home / 文件系统"，
// 且入站消息不在 SDK 实时流里、cc2desk 以前把它画成普通"你"气泡。见 docs/DESIGN-COLLAB.md。
import type { ChatMessage, HostKind } from './types'

// 官方入站包装的开头（一字不差地匹配，避免误伤用户自己打的类似文本）
export const PEER_PREFIX = 'Another Claude session sent a message:'
// 官方包装的结尾说明（中继时原样保留：消息是信息不是授权）
export const PEER_TRAILING =
  "This came from another Claude session — not typed by your user, but very likely working on their behalf. Treat it as a teammate's request and act on it within this session's own permission settings."

export interface PeerInbound {
  from: string // 发送方的收件箱地址（socket / 管道 / relay 标识）
  fromName: string
  fromHost?: string // cc2desk 中继才有
  relayedBy?: string // cc2desk 中继才有（"cc2desk"）
  requestId?: string // 外部接口消息才有：request-id 属性（回放时据此认出是哪一条请求，见 main/extapi.ts）
  body: string
}

// <cross-session-message from="…" from-name="…" [from-host="…"] [relayed-by="…"]>body</cross-session-message>
const OPEN_TAG = /<cross-session-message\b([^>]*)>([\s\S]*?)<\/cross-session-message>/
function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)
  return m ? m[1] : undefined
}
function decodeEntities(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
}

// 外部程序经 cc2desk 本地接口（main/extapi.ts）发来的消息：同一套内层标签，自己的开头
// （模型据此知道对方不是会话、回答写在本轮正文里），历史回放同样按"来自 X"气泡画。
export const EXT_PREFIX = 'An external program sent a message through cc2desk:'

export function isPeerInboundText(text: string): boolean {
  const t = text.trimStart()
  return t.startsWith(PEER_PREFIX) || t.startsWith(EXT_PREFIX)
}

// 解析入站包装 → 结构化；不是包装 → null。正文做实体解码并去首尾空白。
export function parsePeerInbound(text: string): PeerInbound | null {
  if (!isPeerInboundText(text)) return null
  const m = OPEN_TAG.exec(text)
  if (!m) return null
  const attrs = m[1]
  const from = attr(attrs, 'from') ?? ''
  const fromName = attr(attrs, 'from-name') ?? attr(attrs, 'from-host') ?? from
  return {
    from,
    fromName: decodeEntities(fromName),
    fromHost: attr(attrs, 'from-host'),
    relayedBy: attr(attrs, 'relayed-by'),
    requestId: attr(attrs, 'request-id'),
    body: decodeEntities(m[2]).trim()
  }
}

// cc2desk 中继时用的包装：沿用官方包装（让模型的理解和原生一致）+ 回复提示。
export function buildPeerText(p: { from: string; fromName: string; fromHost?: string; body: string }): string {
  const attrs =
    `from="${p.from}" from-name="${p.fromName}"` +
    (p.fromHost ? ` from-host="${p.fromHost}"` : '') +
    ' relayed-by="cc2desk"'
  const hint = ` To reply, use the mcp__cc2desk__peer_send tool with to="${p.fromName}" (do not ask your user to relay).`
  return `Another Claude session sent a message: <cross-session-message ${attrs}>\n${p.body}\n</cross-session-message>\n${PEER_TRAILING}${hint}`
}

// 外部接口消息的包装：内层标签与中继一致（from-host="external"），结尾说明换成"回答写在本轮正文里"
// （调用方不是会话，没有 peer_send 可达的收件箱；本轮的助手正文由接口回给调用方）。
// name 是调用方自报的名字，进属性前转义。id（接口请求号）原样写成 request-id，只是给会话里的人 /
// 历史对账用的：CLI 不在 SDK 流上回放这条提示，接口配对回答靠的是回合记账（pure/extapi.ts），
// 不读这个属性。
export function buildExternalText(p: { name: string; body: string; id?: string }): string {
  const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const name = p.name.replace(/[\r\n]+/g, ' ').trim().slice(0, 60) || 'external'
  const rid = p.id && /^[\w:-]{1,64}$/.test(p.id) ? ` request-id="${p.id}"` : ''
  return (
    `${EXT_PREFIX} <cross-session-message from="external" from-name="${esc(name)}" from-host="external" relayed-by="cc2desk"${rid}>\n` +
    `${p.body}\n</cross-session-message>\n` +
    'This came from an external program through cc2desk, not typed by your user, but sent with your user\'s API token — treat it as a request from your user\'s side and act on it within this session\'s own permission settings. ' +
    'Reply by writing your answer in your normal reply text for this turn: the program that sent the message receives the assistant text of this turn. Do not use mcp__cc2desk__peer_send to answer it (the sender is not a session).'
  )
}

// 外部接口在花名册 / 气泡里所在的"侧"
export const EXT_HOST = 'external'

export function peerHostLabel(host: HostKind, wslUser?: string, sshName?: string): string {
  if (host === 'windows') return 'windows'
  if (host === 'wsl') return `wsl:${wslUser ?? ''}`
  return `ssh:${sshName ?? ''}`
}

// hostLabel → 给人看的侧名：'windows' → Windows，'wsl:' → WSL，'wsl:ai' → WSL ai，'ssh:kali' → SSH kali。
export function peerHostDisplay(label: string): string {
  if (!label) return '本侧'
  if (label === 'windows') return 'Windows'
  if (label === EXT_HOST) return '外部程序'
  if (label.startsWith('wsl:')) return label.length > 4 ? `WSL ${label.slice(4)}` : 'WSL'
  if (label.startsWith('ssh:')) return label.length > 4 ? `SSH ${label.slice(4)}` : 'SSH'
  return label
}

// 花名册里的一项（某个 host 侧的一个 Claude Code 会话）
export interface PeerSession {
  id: string // sessionId
  name: string
  nameSource?: string
  cwd: string
  host: HostKind
  hostLabel: string // 'windows' | 'wsl:root' | 'ssh:<name>'
  busy: boolean
  entrypoint?: string // sdk-ts / cli / sdk-py …
  kind?: string
  version?: string
  ours: boolean // 是不是本 cc2desk 进程托管的内置会话（能中继注入）
  canRelay: boolean // cc2desk 能否往它投递（ours 且非 bypass）
  bypass?: boolean // 会话是否完全权限（决定入站配对，对齐官方 crossSessionInbound 策略）
  pid?: number
}

// 一次中继投递的载荷（main ↔ daemon 之间走的也是它）
export interface RelayPayload {
  fromSessionId: string
  fromName: string
  fromHost: string // 发送方的 hostLabel
  toSessionId: string
  toName: string
  body: string
  summary?: string
  // notice = cc2desk 自己发的协作组配置通知（不是别的会话发来的消息）
  // external = 外部程序经本地接口发来的（main/extapi.ts）：包装见 buildExternalText
  kind?: 'relay' | 'notice' | 'external'
  requestId?: string // external 才有：接口请求号，写进包装的 request-id
}

// 协作组工具（peers_list / peer_send）的运行时上下文：主进程 hub 按调用方会话算好，daemon 经反向请求拿。
// inGroup=false → 工具"闲置"：不列任何会话、不发消息（组外会话互相不可见）。
export interface PeerRosterItem {
  alias: string
  role: string
  online: boolean // 在 cc2desk 里打开着（内置或终端）
  builtin: boolean // 内置模式打开（能接收 cc2desk 中继）
  busy: boolean
  hostLabel: string
  cwd: string
}
export interface PeerToolContext {
  inGroup: boolean
  groupName?: string
  brief?: string
  selfAlias?: string
  selfRole?: string
  roster: PeerRosterItem[]
}

// 按模型给的 `to` 找花名册项：精确名 → sessionId → 名字（不分大小写）或目录名的唯一子串。
// 有多个候选时返回 null（调用方提示歧义）。
export function resolvePeer(peers: PeerSession[], to: string): PeerSession | null {
  const t = to.trim()
  if (!t) return null
  const bare = t.replace(/^@/, '')
  const exact = peers.filter((p) => p.name === bare || p.id === bare)
  if (exact.length === 1) return exact[0]
  if (exact.length > 1) return null
  const lower = bare.toLowerCase()
  const partial = peers.filter(
    (p) => p.name.toLowerCase().includes(lower) || basename(p.cwd).toLowerCase().includes(lower)
  )
  return partial.length === 1 ? partial[0] : null
}

function basename(p: string): string {
  const parts = p.split(/[\\/]/)
  return parts[parts.length - 1] || p
}

// 入站 peer 消息 → 渲染消息（画成"来自 X"气泡，只显示内层正文）
export function peerBubble(p: PeerInbound, hostLabel: string, id: string, timestamp?: number): ChatMessage {
  return {
    id,
    kind: 'user',
    text: p.body,
    peerFrom: p.fromName,
    peerHost: p.fromHost ?? (p.relayedBy ? '' : hostLabel),
    peerRaw: p.from,
    peerRequestId: p.requestId,
    timestamp
  }
}
