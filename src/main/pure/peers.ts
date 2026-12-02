// 多会话协作（peers）：主进程与远端 daemon 共用的 node 侧纯逻辑。
//   - 注册表读取（~/.claude/sessions/<pid>.json，只读、带 pid 存活检测，绝不删）
//   - 入站 peer 消息的实时补读（CLI 不把它发到 SDK 流上，只落 jsonl）
//   - 中继注入（往目标会话的 SDK 流式输入写一条带官方包装的 user 消息）
// 见 docs/DESIGN-COLLAB.md。
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import {
  parsePeerInbound,
  buildPeerText,
  buildExternalText,
  peerHostDisplay,
  type PeerInbound,
  type PeerSession,
  type RelayPayload,
  type PeerToolContext
} from '../../shared/peers'
import { projectsRoot } from './projects'
import { noteQueued, type QueuedHoldHost } from './stream'
import { z } from 'zod'

const cwdToDir = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-')

// 本会话在注册表 / 花名册里的名字：目录名（去非法字符），空则 cc2desk。
export function peerNameFor(cwd: string): string {
  const base = path
    .basename(cwd || '')
    .replace(/[^\w一-龥.-]/g, '')
    .replace(/^[._-]+/, '')
  return base || 'cc2desk'
}

export function pidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !(pid > 0)) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

interface RegistryEntry {
  pid?: number
  sessionId?: string
  cwd?: string
  name?: string
  nameSource?: string
  status?: string
  entrypoint?: string
  kind?: string
  version?: string
}

// 读注册表里活着的会话。home 缺省 = 当前 home（daemon 在远端就是远端 home）。
// ours / canRelay 由调用方按自己的会话表补（见 markOurs）。
export async function readPeerRegistry(home: string = process.env['CC2DESK_HOME'] || os.homedir()): Promise<RegistryEntry[]> {
  const dir = path.join(home, '.claude', 'sessions')
  let names: string[]
  try {
    names = await fs.readdir(dir)
  } catch {
    return []
  }
  const out: RegistryEntry[] = []
  for (const f of names) {
    if (!f.endsWith('.json')) continue
    let j: RegistryEntry
    try {
      j = JSON.parse(await fs.readFile(path.join(dir, f), 'utf8')) as RegistryEntry
    } catch {
      continue // 写一半 / 损坏：跳过
    }
    if (!j.sessionId || !pidAlive(j.pid)) continue
    out.push(j)
  }
  return out
}

// 注册表条目 → 花名册项（host 侧信息由调用方给）。
// ours：本进程托管的内置会话（按会话表补 ours / canRelay；名字、忙闲以会话表为准）。
export function toPeerSession(
  j: RegistryEntry,
  host: HostKindLike,
  hostLabel: string,
  ours?: { bypass: boolean; busy?: boolean; name?: string; entrypoint?: string }
): PeerSession {
  return {
    id: j.sessionId!,
    name: ours?.name || j.name || peerNameFor(j.cwd || ''),
    nameSource: j.nameSource,
    cwd: j.cwd || '',
    host,
    hostLabel,
    busy: ours ? !!ours.busy : j.status === 'busy',
    entrypoint: ours?.entrypoint ?? j.entrypoint,
    kind: j.kind,
    version: j.version,
    ours: !!ours,
    canRelay: !!ours && !ours.bypass,
    bypass: ours?.bypass,
    pid: j.pid
  }
}
type HostKindLike = PeerSession['host']

export type { RegistryEntry }

// ---- 入站 peer 消息的实时补读 ----
// CLI 收到别的会话的消息时，SDK 流上只有 command_lifecycle + 第二个 system/init，
// 消息本体只落在本会话 jsonl 里 → init 之后轮询 jsonl 尾部把它找出来。
const TAIL_BYTES = 256 * 1024

export async function tailPeerInbound(jsonl: string, sinceMs: number): Promise<Array<{ uuid: string; ts: number; raw: string }>> {
  let text: string
  try {
    const fh = await fs.open(jsonl, 'r')
    try {
      const st = await fh.stat()
      const start = Math.max(0, st.size - TAIL_BYTES)
      const buf = Buffer.alloc(Math.min(TAIL_BYTES, st.size))
      const { bytesRead } = await fh.read(buf, 0, buf.length, start)
      text = buf.toString('utf8', 0, bytesRead)
      if (start > 0) text = text.slice(text.indexOf('\n') + 1) // 砍掉被截断的半行
    } finally {
      await fh.close()
    }
  } catch {
    return []
  }
  const out: Array<{ uuid: string; ts: number; raw: string }> = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let ev: any
    try {
      ev = JSON.parse(line)
    } catch {
      continue
    }
    if (ev.type !== 'user' || ev.turnOrigin !== 'peer' || !ev.message) continue
    const c = ev.message.content
    const raw = typeof c === 'string' ? c : Array.isArray(c) ? String((c.find((b: any) => b?.type === 'text') || {}).text ?? '') : ''
    if (!parsePeerInbound(raw)) continue
    const ts = ev.timestamp ? Date.parse(ev.timestamp) : 0
    if (ts && ts < sinceMs) continue
    out.push({ uuid: String(ev.uuid ?? ''), ts, raw })
  }
  return out
}

// 在 s 上补出入站气泡：最多 attempts 次轮询（interval ms）。回调 onInbound(parsed, uuid, ts) 返回 false = 已见过。
// 由 runMessageLoop 在"第二个 init"时调用；异步自跑，不阻塞消息循环。
export function surfacePeerInbound(
  jsonl: string,
  seen: Set<string>,
  onInbound: (p: PeerInbound, uuid: string, ts: number) => void,
  attempts = 6,
  interval = 400
): void {
  const since = Date.now() - 15000
  let n = 0
  const tick = async (): Promise<void> => {
    n++
    let got = false
    for (const m of await tailPeerInbound(jsonl, since)) {
      if (!m.uuid || seen.has(m.uuid)) continue
      seen.add(m.uuid)
      const p = parsePeerInbound(m.raw)
      if (p) {
        got = true
        onInbound(p, m.uuid, m.ts)
      }
    }
    if (!got && n < attempts) setTimeout(tick, interval)
  }
  void tick()
}

export const PEER_BODY_MAX = 20000

export function truncatePeerBody(body: string): string {
  return body.length > PEER_BODY_MAX ? `${body.slice(0, PEER_BODY_MAX)}\n…[cc2desk: 消息过长，已截断，原文 ${body.length} 字符]` : body
}

// 外部接口的单条上限比中继宽（中继的 2 万是防两个模型互相刷屏；这里是用户自己的程序发的）
export const EXT_BODY_MAX = 200000

export function truncateExtBody(body: string): string {
  return body.length > EXT_BODY_MAX ? `${body.slice(0, EXT_BODY_MAX)}\n…[cc2desk: message too long, truncated at ${EXT_BODY_MAX} chars]` : body
}

export function relayText(p: RelayPayload): string {
  return buildPeerText({ from: p.fromSessionId, fromName: p.fromName, fromHost: p.fromHost, body: truncatePeerBody(p.body) })
}

// ---- 会话引擎侧（claude.ts 的 LiveSession / daemon 的 RemoteSess 共用）----
// 可被中继 / 会收到原生入站的会话句柄：两边句柄结构同构，这里只约束用到的字段。
export interface PeerCapable extends QueuedHoldHost {
  id: string
  pump: { push(m: unknown): void }
  priming?: boolean
  cwd: string
  bypass: boolean // 会话是否 bypassPermissions（决定入站配对）
  seenPeers: Set<string> // 已补读过的入站 jsonl uuid
  peerPollAt?: number // 最近一次"第二个 init"的时刻（判断其后有没有 result）
  lastResultAt?: number // 最近一条 result 的时刻
}

export interface PeerEngineDeps<S extends PeerCapable> {
  emitPeer(s: S, p: PeerInbound, key: string, ts: number): void // 入站 / 中继气泡下发
  setStatus(s: S, status: 'running' | 'idle'): void
  applyStreamEvent(sessionId: string, event: string): void
}

export function peerJsonl(cwd: string, sessionId: string): string {
  return path.join(projectsRoot(), cwdToDir(cwd), `${sessionId}.jsonl`)
}

// 原生入站补读：CLI 收到别的会话的消息时 SDK 流上只有 command_lifecycle + 第二个 init，
// 本体只在 jsonl → 轮询尾部找出来，画成气泡；若当时空闲，这条消息会开新回合 → 置 running。
export function surfaceNativeInbound<S extends PeerCapable>(s: S, deps: PeerEngineDeps<S>): void {
  const triggerAt = Date.now()
  s.peerPollAt = triggerAt
  if (!s.seenPeers) s.seenPeers = new Set()
  surfacePeerInbound(peerJsonl(s.cwd, s.id), s.seenPeers, (p, uuid, ts) => {
    deps.emitPeer(s, p, `peer:${uuid}`, ts)
    // 入站已落盘 = CLI 接受了这条消息；空闲会话会直接开新回合。（其后没 result 才置 running，
    // 防轮询比 result 慢时把状态卡在 running）
    if ((s.lastResultAt ?? 0) < triggerAt) {
      deps.applyStreamEvent(s.id, 'UserPromptSubmit')
      deps.setStatus(s, 'running')
    }
  })
}

// 中继注入：往目标会话的流式输入写一条带官方包装的 user 消息。CLI 回合进行中会在两次工具调用之间读到；
// 空闲则直接开新回合。返回 null = 已投递（或已在等预热）；否则是给发送方看的中文回执。
export function injectRelay<S extends PeerCapable>(s: S, payload: RelayPayload, deps: PeerEngineDeps<S>): string | null {
  if (!s.id) return '未送达：目标会话还没初始化完'
  if (s.priming) {
    // 还在 /model 预热（刚点开）：等预热结束再投，最多等 10s
    const waitStart = Date.now()
    const retry = (): void => {
      if (!s.priming) return void injectRelay(s, payload, deps)
      if (Date.now() - waitStart > 10000) {
        s.priming = false
        return void injectRelay(s, payload, deps)
      }
      setTimeout(retry, 300)
    }
    setTimeout(retry, 300)
    return null
  }
  // notice = cc2desk 自己发的协作组配置通知（不是别的会话发来的消息）：正文原样进流，气泡显示"来自 cc2desk"
  const notice = payload.kind === 'notice'
  const external = payload.kind === 'external'
  const text = notice
    ? truncatePeerBody(payload.body)
    : external
      ? buildExternalText({ name: payload.fromName, body: truncateExtBody(payload.body), id: payload.requestId })
      : relayText(payload)
  const p: PeerInbound = notice
    ? { from: 'cc2desk', fromName: 'cc2desk', body: payload.body }
    : { from: payload.fromSessionId, fromName: payload.fromName, fromHost: payload.fromHost, relayedBy: 'cc2desk', body: payload.body }
  noteQueued(s, text) // 先记再判状态：回合进行中 → 这条在 CLI 那边排队，回合结束时不报 idle（pure/stream.ts）
  s.pump.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null })
  deps.emitPeer(s, p, `${notice ? 'notice' : 'relay'}:${payload.fromSessionId}:${Date.now()}`, Date.now())
  if (s.status === 'idle') {
    deps.applyStreamEvent(s.id, 'UserPromptSubmit')
    deps.setStatus(s, 'running')
  }
  return null
}

// ---- 进程内 MCP server：peers_list / peer_send（主进程与 daemon 同一份）----
// 工具常驻每个内置会话（SDK MCP 工具是 deferred：上下文里只多两行工具名），但只在会话属于协作组时才有内容：
// 组外会话调它得到"本会话不在协作组里"，看不到任何别的会话（docs/DESIGN-COLLAB.md §12）。
export interface PeerToolDeps {
  context(): Promise<PeerToolContext> // 调用方会话的协作组上下文（hub 按会话算；daemon 经反向请求拿）
  // 返回给模型的回执文本
  send(to: string, message: string, summary?: string): Promise<string>
}

export const NOT_IN_GROUP =
  '本会话不在任何协作组里，没有可联系的会话。cc2desk 的协作工具只在用户把本会话加入协作组后可用；' +
  '如果用户确实需要本会话和别的项目协作，请让用户在 cc2desk 顶栏的「协作组」里把相关会话加进同一个组。'

export function buildPeerMcp(sdkMod: typeof import('@anthropic-ai/claude-agent-sdk'), deps: PeerToolDeps) {
  return sdkMod.createSdkMcpServer({
    name: 'cc2desk',
    version: '1.0.0',
    instructions: 'cc2desk 协作组：peers_list 查组内成员和在线状态，peer_send 给组内成员发消息（可跨 Windows / WSL / SSH）。',
    tools: [
      sdkMod.tool(
        'peers_list',
        '列出本会话所在 cc2desk 协作组的成员（组内名、职责、在线 / 离线、所在侧、目录）。要联系组内别的会话先调它；本会话不在协作组里时它会直接说明。',
        {},
        async () => {
          try {
            const ctx = await deps.context()
            if (!ctx.inGroup) return { content: [{ type: 'text', text: NOT_IN_GROUP }] }
            const lines = ctx.roster.map((r) =>
              `- to="${r.alias}" status=${!r.online ? 'offline' : r.builtin ? (r.busy ? 'busy' : 'idle') : 'open-non-builtin'} side=${peerHostDisplay(r.hostLabel)} cwd=${r.cwd} role=${r.role || '（未填）'}`
            )
            const roleLine = (ctx.selfRole ?? '').split('\n')[0].trim().slice(0, 120)
            const head =
              `协作组「${ctx.groupName ?? ''}」：你是 ${ctx.selfAlias ?? ''}${roleLine ? `（${roleLine}）` : ''}\n` +
              `协作说明：\n${(ctx.brief ?? '').trim() || '（用户没有填写）'}\n` +
              `组内其它成员（${ctx.roster.length} 人，${ctx.roster.filter((r) => r.online).length} 人在线）：\n`
            return {
              content: [
                {
                  type: 'text',
                  text:
                    head +
                    (lines.join('\n') || '（暂时只有你一个）') +
                    '\n（offline = 那个会话现在没在 cc2desk 里打开：发给它会得到"未送达"回执，请告诉用户去打开它，不要反复重试；open-non-builtin = 开着但不是内置模式，收不了 cc2desk 中继）'
                }
              ]
            }
          } catch (e) {
            return { content: [{ type: 'text', text: `读取协作组失败：${e instanceof Error ? e.message : String(e)}` }] }
          }
        }
      ),
      sdkMod.tool(
        'peer_send',
        '给本会话所在 cc2desk 协作组里的另一个成员发消息（同侧或跨 Windows / WSL / SSH 都可以）。to 填成员的组内名（peers_list 的 to 值）；message 是给对方看的正文（变更请求请写清：需要什么 / 我这边的现状 / 我怎么验证）；summary 一句话摘要。只能联系组内成员。',
        {
          to: z.string().describe('目标成员的组内名'),
          message: z.string().describe('消息正文'),
          summary: z.string().optional().describe('一句话摘要')
        },
        async (args) => {
          if (!args.message?.trim()) return { content: [{ type: 'text', text: '未发送：message 为空' }] }
          const ctx = await deps.context()
          if (!ctx.inGroup) return { content: [{ type: 'text', text: `未发送：${NOT_IN_GROUP}` }] }
          const r = await deps.send(args.to, args.message, args.summary)
          return { content: [{ type: 'text', text: r }] }
        }
      )
    ]
  })
}
