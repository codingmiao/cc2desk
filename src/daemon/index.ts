// cc2desk-serve：远端 daemon（DESIGN-REMOTE.md §3）。
//
// 在远端主机（WSL / SSH 服务器）跑的常驻 Node 进程，内嵌 @anthropic-ai/claude-agent-sdk
// 的 query()，把"内置模式会话引擎"整体搬到远端。与 cc2desk 主进程通过 NDJSON 帧通信：
//   stdin  逐行收请求 { id, op, args }
//   stdout 逐行写响应 { id, ok, result?|error? } 与推送 { push:true, ev }
//   stderr 原样输出（排障用；共享纯代码里的 console.log 也被重定向到这里，
//          防止任何杂散输出污染 stdout 协议流——这是 stdio 载体的命门）
//
// 生命周期 = 连接生命周期：stdin EOF / 断开 → 杀全部会话（kill 语义）→ 退出。
// 第一条请求必须是 hello（协议版本握手）；不匹配 → 回错误并退出。
//
// 会话引擎从 src/main/claude.ts 移植（§3.2），行为逐字对齐：
//   runMessageLoop（init 回填 / priming 吞消息 / stream_event 组装 / 子代理增量 /
//   result 指标 / 状态机驱动点）、makeCanUseTool、buildSdkOptions(+env 中继)、
//   stopSession 的"先 deny 再 interrupt"（顺序靠 setTimeout，实测必须）、killSession 四步。
// 纯逻辑（parse/stream/task-state/settings-args/projects/permRules）与主进程 import
// 同一份源码，esbuild 内联进 bundle —— 两端行为永不漂移（§9 风险表）。
//
// 状态机：daemon 只发 {type:'state'} push（不发系统通知——远端弹不了 Windows 通知）；
// 本地主进程收到远端 state push 后用既有逻辑补通知。daemon 里任何 completed /
// needs-confirm 都意味着"后台跑完"（前台由 setForeground 先清成 idle）。
import { promises as fs } from 'fs'
import path from 'path'
import {
  NdjsonReader,
  REMOTE_PROTOCOL_VERSION,
  REVERSE_ID_BASE,
  encodeFrame,
  type RemoteFrame,
  type RemoteOp,
  type RemoteRequest
} from '../shared/remote-protocol'
import { parseEvent, computeTurnMetrics, retryNotice } from '../main/pure/parse'
import {
  peerNameFor,
  readPeerRegistry,
  toPeerSession,
  surfaceNativeInbound,
  injectRelay,
  buildPeerMcp,
  peerJsonl,
  type PeerEngineDeps
} from '../main/pure/peers'
import { peerBubble, type PeerInbound, type PeerSession, type PeerToolContext, type RelayPayload } from '../shared/peers'
import { autoAnswerDecision } from '../shared/auto-answer'
import { InputPump, StreamAssembler, holdIfQueued as holdIfQueuedPure, isToolResultOnly, noteQueued, onPromptStarted, queuedTurnStarted, releaseQueuedHold } from '../main/pure/stream'
import { TaskStateTracker } from '../main/pure/task-state'
import { extractSettingsArg } from '../main/pure/settings-args'
import { readHistory, readHistoryOmitted, resetHistory, readUserInputs, listCommands, listWorkspacesIn, projectsRoot } from '../main/pure/projects'
import { readRewindList } from '../main/pure/rewind'
import {
  readFilePure,
  readImagePure,
  statFilePure,
  isDirPure,
  listDirPure,
  completeFilesPure,
  writeFilePure
} from '../main/pure/files'
import { persistSuggestions } from '../main/permRules'
import { saveMetaPure, renameSessionPure, deleteSessionPure, copySessionPure, type SessionMetaPatch } from '../main/pure/session-meta'
import { listSkills } from '../main/skills'
import { listMcpServers } from '../main/mcp'
import { listAgents } from '../main/agents'
import { projectMcpStatus, mcpFromInit, sameMcp } from '../main/pure/mcp-status'
import type {
  BgTask,
  ContextUsage,
  HostKind,
  LiveEvent,
  McpLiveServer,
  PermissionRequest,
  PermissionRespond,
  SessionSettings,
  SessionStatus,
  StartSessionOpts
} from '../shared/types'
import type {
  Query,
  Options,
  PermissionResult,
  PermissionUpdate,
  CanUseTool,
  ModelInfo,
  SlashCommand
} from '@anthropic-ai/claude-agent-sdk'

// esbuild define 注入（scripts/build-daemon.mjs 读 package.json 版本）
declare const __DAEMON_VERSION__: string

// ---- stdout 是协议通道：所有 console.log（含共享纯代码里的）重定向到 stderr ----
console.log = (...a: unknown[]) => console.error('[daemon]', ...a)

// ---- SDK 动态加载（ESM-only，bundle external，运行时解析）----
// 解析路径：Node ESM 从 bundle 文件位置向上找 node_modules —— 远端装在
// ~/.cc2desk/node_modules；本地测试时 bundle 在 resources/daemon/ 下，向上即项目根
// node_modules。整个进程只 import 一次。
let sdk: typeof import('@anthropic-ai/claude-agent-sdk') | null = null
async function loadSdk(): Promise<typeof import('@anthropic-ai/claude-agent-sdk')> {
  if (!sdk) sdk = await import('@anthropic-ai/claude-agent-sdk')
  return sdk
}

// ---- 帧写出（stdout 逐行 NDJSON；同步写，天然保序）----
function writeFrame(f: RemoteFrame): void {
  process.stdout.write(encodeFrame(f))
}
function push(ev: LiveEvent): void {
  writeFrame({ push: true, ev })
}
function respond(id: number, result: unknown): void {
  writeFrame({ id, ok: true, result })
}
function respondErr(id: number, error: unknown): void {
  writeFrame({ id, ok: false, error: error instanceof Error ? error.message : String(error) })
}

// ---- 状态机（四态；与 hooks.ts 同一份转移表，通知副作用留在本地端）----
const tracker = new TaskStateTracker()
function applyStreamEvent(sessionId: string, event: string, notificationType?: string): void {
  const r = tracker.apply(sessionId, event, Date.now(), notificationType)
  if (!r || !r.changed) return
  push({ type: 'state', sessionId, state: r.next })
}

// ---- 会话句柄（LiveSession 的 daemon 版：emit → push 写 stdout）----
interface RemoteSess {
  id: string // sessionId（init 回填后有效；startSessionIdle 用已知 resumeId 预注册）
  status: SessionStatus
  q?: Query
  pump: InputPump
  pendingPerms: Map<string, (r: PermissionResult) => void> // toolUseID → resolver
  supportedModels?: ModelInfo[]
  supportedCommands?: SlashCommand[]
  settings?: { model: string; permissionMode: string; effort: string | null }
  // 会话实际加载的 MCP / 技能（init 回填；MCP 列表由 refreshMcp 用 mcpServerStatus() 刷新）。
  // 故意不放进 s.settings：init 每次都会整体替换 s.settings。与 claude.ts 同构。
  mcpServers?: McpLiveServer[]
  skills?: string[]
  mcpRefreshing?: boolean
  prevApiMs?: number
  retriesSinceResult: number
  interruptedAt?: number // 点"停止"的时刻：其后第一条 result 标记成"已停止"（发新消息时清）
  priming?: boolean
  primingTimer?: ReturnType<typeof setTimeout>
  queued: string[] // 回合进行中推进泵、去向还没定的消息正文；回合结束时还有 → 保持 running（见 pure/stream.ts）
  queuedTimer?: ReturnType<typeof setTimeout> // 回合结束但还排着 → 保持 running 的兜底计时
  stream?: StreamAssembler
  agentToolUseIds?: Set<string>
  // 多会话协作（pure/peers.ts PeerCapable；字段含义见 claude.ts LiveSession）
  cwd: string
  seenPeers: Set<string>
  bypass: boolean
  peerName: string
  peerPollAt?: number
  lastResultAt?: number
  // 状态栏“自动回答”：开 → AskUserQuestion 在 canUseTool 里直接答掉，不进 waiting-permission
  autoAnswer: boolean
}

const sessions = new Map<string, RemoteSess>()
const pendingSessions = new Set<RemoteSess>()

// pure/peers.ts 的引擎回调（daemon 版：气泡 / 状态走 push）
const peerDeps: PeerEngineDeps<RemoteSess> = {
  emitPeer: (s, p: PeerInbound, key: string, ts: number) => push({ type: 'event', sessionId: s.id, event: peerBubble(p, '', key, ts) }),
  setStatus: (s, status) => setStatus(s, status),
  applyStreamEvent: (sessionId, event) => applyStreamEvent(sessionId, event)
}

// ---- 反向请求（daemon → 主进程）：peers_list / peer_send 要查全局花名册 / 找别的侧的目标 ----
// id 从 REVERSE_ID_BASE 起编号（与主进程发来的请求 id 不撞车），响应帧从 stdin 回来（见下方 reader）。
const reversePending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
let reverseNextId = REVERSE_ID_BASE
function reverseRequest<T>(op: RemoteOp, args: Record<string, unknown>, ms = 15000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = reverseNextId++
    const timer = setTimeout(() => {
      reversePending.delete(id)
      reject(new Error('主进程没有响应（15s 超时）'))
    }, ms)
    reversePending.set(id, {
      resolve: (v) => resolve(v as T),
      reject,
      timer
    })
    writeFrame({ id, op, args })
  })
}
function onReverseResponse(f: RemoteFrame): void {
  const r = f as { id: number; ok: boolean; result?: unknown; error?: string }
  const p = reversePending.get(r.id)
  if (!p) return
  reversePending.delete(r.id)
  clearTimeout(p.timer)
  if (r.ok) p.resolve(r.result)
  else p.reject(new Error(r.error ?? '主进程返回错误'))
}

function liveSessionIds(): Set<string> {
  return new Set(sessions.keys())
}
function isLive(sessionId: string): boolean {
  return sessions.has(sessionId)
}

function setStatus(s: RemoteSess, status: SessionStatus): void {
  s.status = status
  push({ type: 'status', sessionId: s.id, status })
}

// 回合结束但流里还排着消息（peer 中继 / 协作组通知落在收尾瞬间）→ 保持 running（pure/stream.ts，与 claude.ts 同）
function holdIfQueued(s: RemoteSess): boolean {
  return holdIfQueuedPure(
    s,
    peerJsonl(s.cwd, s.id),
    () => sessions.get(s.id) === s,
    () => {
      applyStreamEvent(s.id, 'Stop')
      setStatus(s, 'idle')
    }
  )
}

// 不是从输入框发起的回合：后台任务到期通知（<task-notification>，如 Monitor 超时、后台命令跑完）、
// 定时唤醒、原生入站会把空闲会话直接叫起来，流上没有 UserPromptSubmit 可映射。回合的第一条输出
// （流式增量或完整 assistant 消息）到达时会话还是 idle → 在这里补“新回合开始”。不补的话其后每个
// 工具调用都被状态机的 settled 守卫当成上一轮的陈旧事件丢掉：整轮显示“空闲”、没有停止按钮、
// 后台跑完也不通知。
function wakeIfIdle(s: RemoteSess): void {
  if (s.status !== 'idle' || s.priming || !s.id) return
  applyStreamEvent(s.id, 'UserPromptSubmit')
  setStatus(s, 'running')
}

// permRespond 用：取出并删除某条权限请求的 resolver（取出即删 → 重复提交幂等）。
function pendingResolver(sessionId: string, toolUseID: string): ((r: PermissionResult) => void) | null {
  const s = sessions.get(sessionId)
  if (!s) return null
  const resolve = s.pendingPerms.get(toolUseID)
  if (!resolve) return null
  s.pendingPerms.delete(toolUseID)
  return resolve
}

// ---- 状态栏数据链（投影 + 懒加载 + 切换 API，与 claude.ts 同构）----

function projectModels(list: ModelInfo[] | undefined): SessionSettings['supportedModels'] {
  return list?.map((m) => ({
    value: m.value,
    displayName: m.displayName,
    supportedEffortLevels: m.supportedEffortLevels ? [...m.supportedEffortLevels] : undefined
  }))
}

function projectCommands(list: SlashCommand[] | undefined): SessionSettings['supportedCommands'] {
  return list?.map((c) => ({
    name: c.name,
    description: c.description,
    argumentHint: c.argumentHint || undefined,
    aliases: c.aliases && c.aliases.length ? [...c.aliases] : undefined,
    builtin: c.builtin
  }))
}

function emitSettings(s: RemoteSess): void {
  if (!s.settings) return
  push({
    type: 'settings',
    sessionId: s.id,
    settings: {
      ...s.settings,
      supportedModels: projectModels(s.supportedModels),
      supportedCommands: projectCommands(s.supportedCommands),
      mcpServers: s.mcpServers,
      skills: s.skills
    }
  })
}

// 刷新会话实际加载的 MCP 状态（init 只带 name/status/source；这里补 tools / 失败原因 / 配置）。
// init 后 3 秒 + 每轮 result 后各调一次；内容没变就不重复下发。与 claude.ts 同构。
async function refreshMcp(s: RemoteSess): Promise<void> {
  if (s.mcpRefreshing || !s.q) return
  s.mcpRefreshing = true
  try {
    const list = projectMcpStatus(await s.q.mcpServerStatus())
    if (sessions.get(s.id) !== s) return
    if (sameMcp(s.mcpServers, list)) return
    s.mcpServers = list
    emitSettings(s)
  } catch {
    /* 网关/CLI 不支持：面板沿用 init 的那份 */
  } finally {
    s.mcpRefreshing = false
  }
}

async function fetchSupportedModels(s: RemoteSess): Promise<void> {
  if (s.supportedModels || !s.q) return
  try {
    s.supportedModels = await s.q.supportedModels()
    emitSettings(s)
  } catch {
    /* 网关不支持/超时：状态栏先显示 init 的 model */
  }
}

async function fetchSupportedCommands(s: RemoteSess): Promise<void> {
  if (s.supportedCommands || !s.q) return
  try {
    s.supportedCommands = await s.q.supportedCommands()
    emitSettings(s)
  } catch {
    /* 网关不支持/超时：斜杠菜单回退内置列表 */
  }
}

async function getSessionSettings(sessionId: string): Promise<SessionSettings | null> {
  const s = sessions.get(sessionId)
  if (!s || !s.settings) return null
  if (!s.supportedModels) await fetchSupportedModels(s)
  if (!s.supportedCommands) await fetchSupportedCommands(s)
  return {
    ...s.settings,
    supportedModels: projectModels(s.supportedModels),
    supportedCommands: projectCommands(s.supportedCommands),
    mcpServers: s.mcpServers,
    skills: s.skills
  }
}

async function setSessionModel(sessionId: string, model: string): Promise<void> {
  const s = sessions.get(sessionId)
  if (!s?.q || !s.settings) throw new Error('会话不在线')
  await s.q.setModel(model)
  s.settings.model = model
  emitSettings(s)
}

async function setSessionPermissionMode(sessionId: string, mode: string): Promise<void> {
  const s = sessions.get(sessionId)
  if (!s?.q || !s.settings) throw new Error('会话不在线')
  // SDK ≥ 0.3.329 回传实际生效的模式（同 main/claude.ts）；旧 SDK 返回 undefined → 按请求值记
  const r = await s.q.setPermissionMode(mode as Parameters<Query['setPermissionMode']>[0])
  s.settings.permissionMode = r?.mode ?? mode
  emitSettings(s)
}

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

async function setSessionEffort(sessionId: string, effort: string | null): Promise<void> {
  const s = sessions.get(sessionId)
  if (!s?.q || !s.settings) throw new Error('会话不在线')
  if (effort !== null && !(EFFORT_LEVELS as readonly string[]).includes(effort)) {
    throw new Error(`非法思考强度：${effort}`)
  }
  await s.q.applyFlagSettings({ effortLevel: effort as (typeof EFFORT_LEVELS)[number] | null })
  s.settings.effort = effort
  emitSettings(s)
}

async function stopBackgroundTask(sessionId: string, taskId: string): Promise<void> {
  const s = sessions.get(sessionId)
  if (!s?.q) throw new Error('会话不在线')
  await s.q.stopTask(taskId)
}

// getContextUsage full detail 的渲染投影（与 claude.ts 同构）
function projectContextUsage(r: any): ContextUsage {
  const num = (v: unknown): number => (typeof v === 'number' ? v : 0)
  const arr = <T>(v: unknown, f: (x: any) => T): T[] | undefined =>
    Array.isArray(v) && v.length ? v.map(f) : undefined
  return {
    totalTokens: num(r.totalTokens),
    maxTokens: num(r.maxTokens),
    percentage: num(r.percentage),
    autoCompactThreshold: typeof r.autoCompactThreshold === 'number' ? r.autoCompactThreshold : null,
    overLimitTokens: num(r?.over_limit?.tokens_over) || null,
    categories: Array.isArray(r.categories)
      ? r.categories.map((c: any) => ({
          id: typeof c.id === 'string' ? c.id : undefined,
          name: String(c.name ?? ''),
          tokens: num(c.tokens),
          color: typeof c.color === 'string' && c.color ? c.color : undefined,
          kind: String(c.kind ?? 'used')
        }))
      : [],
    systemPromptSections: arr(r.systemPromptSections, (x) => ({ name: String(x.name ?? ''), tokens: num(x.tokens) })),
    systemTools: arr(r.systemTools, (x) => ({ name: String(x.name ?? ''), tokens: num(x.tokens) })),
    mcpTools: arr(r.mcpTools, (x) => ({
      name: String(x.name ?? ''),
      serverName: String(x.serverName ?? ''),
      tokens: num(x.tokens)
    })),
    mcpInstructions: arr(r.mcpInstructions, (x) => ({ serverName: String(x.serverName ?? ''), tokens: num(x.tokens) })),
    memoryFiles: arr(r.memoryFiles, (x) => ({ path: String(x.path ?? ''), type: String(x.type ?? ''), tokens: num(x.tokens) })),
    skills: arr(r.skills, (x) => ({ name: String(x.name ?? ''), tokens: num(x.tokens) })),
    agents: arr(r.agents, (x) => ({ agentType: String(x.agentType ?? ''), tokens: num(x.tokens) })),
    messageBreakdown:
      r.messageBreakdown && typeof r.messageBreakdown === 'object'
        ? {
            toolCallTokens: num(r.messageBreakdown.toolCallTokens),
            toolResultTokens: num(r.messageBreakdown.toolResultTokens),
            attachmentTokens: num(r.messageBreakdown.attachmentTokens),
            assistantMessageTokens: num(r.messageBreakdown.assistantMessageTokens),
            userMessageTokens: num(r.messageBreakdown.userMessageTokens),
            toolCallsByType: Array.isArray(r.messageBreakdown.toolCallsByType)
              ? r.messageBreakdown.toolCallsByType.map((x: any) => ({
                  name: String(x.name ?? ''),
                  callTokens: num(x.callTokens),
                  resultTokens: num(x.resultTokens)
                }))
              : [],
            attachmentsByType: Array.isArray(r.messageBreakdown.attachmentsByType)
              ? r.messageBreakdown.attachmentsByType.map((x: any) => ({
                  name: String(x.name ?? ''),
                  tokens: num(x.tokens)
                }))
              : []
          }
        : undefined
  }
}

async function getContextUsage(sessionId: string): Promise<ContextUsage | null> {
  const s = sessions.get(sessionId)
  if (!s?.q) return null
  try {
    return projectContextUsage(await s.q.getContextUsage({ detail: 'full' }))
  } catch {
    try {
      return projectContextUsage(await s.q.getContextUsage({ detail: 'summary' }))
    } catch {
      return null
    }
  }
}

// ---- opts → SDK Options（claude.ts 同构 + env 中继）----
// env 中继（§2.4）：远端 shell 没有网关变量，client 把本地 ANTHROPIC_* 随 start 传来，
// daemon 合并注入 CLI 子进程（用户的值覆盖 process.env）。
interface StartEnv {
  env?: Record<string, string>
}

function buildSdkOptions(
  opts: StartSessionOpts,
  canUseTool: CanUseTool,
  relayEnv: Record<string, string> | undefined,
  sdkMod: typeof import('@anthropic-ai/claude-agent-sdk'),
  s: RemoteSess
): Options {
  const { rest: extraArgs, settingsPath: settingsFromArgs } = extractSettingsArg(opts.extraArgs)
  const extra: Record<string, string | null> = {}
  for (let i = 0; i < extraArgs.length; i++) {
    const a = extraArgs[i]
    if (a.startsWith('--') && i + 1 < extraArgs.length && !extraArgs[i + 1].startsWith('--')) {
      extra[a.slice(2)] = extraArgs[i + 1]
      i++
    } else if (a.startsWith('--')) {
      extra[a.slice(2)] = null
    }
  }
  const settingsPath = opts.settingsPath || settingsFromArgs
  if (settingsPath) extra['settings'] = settingsPath
  // 多会话协作（与 claude.ts 同构）：按目录起名 + 协作组提示（主进程算好放在 opts.collabAppend；非成员没有）
  // + 进程内 cc2desk MCP server。协作组数据与路由都在主进程 hub → 这里的工具走反向请求。
  s.peerName = typeof extra['name'] === 'string' && extra['name'] ? extra['name'] : peerNameFor(opts.cwd)
  if (extra['name'] === undefined) extra['name'] = s.peerName
  s.bypass = !!opts.fullPermissions

  const o: Options = {
    cwd: opts.cwd,
    includePartialMessages: true,
    canUseTool,
    extraArgs: extra,
    env: { ...process.env, ...relayEnv },
    // /rewind 恢复代码要用（与 claude.ts 同构）
    enableFileCheckpointing: true,
    systemPrompt:
      typeof opts.collabAppend === 'string' && opts.collabAppend
        ? { type: 'preset', preset: 'claude_code', append: opts.collabAppend }
        : { type: 'preset', preset: 'claude_code' },
    mcpServers: {
      cc2desk: buildPeerMcp(sdkMod, {
        context: async () => {
          try {
            const r = await reverseRequest<PeerToolContext>('peerContext', { sessionId: s.id })
            return r && typeof r === 'object' ? r : { inGroup: false, roster: [] }
          } catch {
            return { inGroup: false, roster: [] }
          }
        },
        send: async (to, message, summary) => {
          try {
            const r = await reverseRequest<string>('peerSend', { sessionId: s.id, bypass: s.bypass, to, message, summary })
            return typeof r === 'string' ? r : '未送达：主进程返回异常'
          } catch (e) {
            return `未送达：联系主进程失败（${e instanceof Error ? e.message : String(e)}）`
          }
        }
      })
    }
  }
  if (opts.resumeId) o.resume = opts.resumeId
  // /rewind 原地回退（claude.ts buildSdkOptions 同款）：同 id 从回退点继续，不 fork
  if (opts.resumeAt && !opts.forkFrom) o.resumeSessionAt = opts.resumeAt
  if (opts.forkFrom) {
    o.resume = opts.forkFrom
    o.forkSession = true
    if (opts.forkAt) o.resumeSessionAt = opts.forkAt
  }
  if (opts.fullPermissions) {
    o.permissionMode = 'bypassPermissions'
    o.allowDangerouslySkipPermissions = true
  }
  if (typeof opts.maxBudgetUsd === 'number' && opts.maxBudgetUsd > 0) {
    o.maxBudgetUsd = opts.maxBudgetUsd
  }
  return o
}

// ---- 消息循环（claude.ts runMessageLoop 逐字移植，emit → push）----
async function runMessageLoop(
  s: RemoteSess,
  resolveId: (id: string) => void,
  rejectId: (e: Error) => void
): Promise<void> {
  const q = s.q!
  let settled = false
  const timeout = s.id
    ? null
    : setTimeout(() => {
        if (!settled) {
          settled = true
          s.pump.end()
          void q.return().catch(() => {})
          rejectId(new Error('claude 未返回 session_id（15s 超时）'))
        }
      }, 15000)
  try {
    for await (const msg of q) {
      if (msg.type === 'system' && msg.subtype === 'init') {
        const sid = (msg as { session_id?: string }).session_id
        // 第二个 init（且不在 priming）= CLI 刚收下别的会话的消息，本体只在 jsonl → 补读（同 claude.ts）
        const secondInit = settled && !s.priming
        if (sid && !s.id) {
          s.id = sid
          sessions.set(s.id, s)
          pendingSessions.delete(s)
        }
        if (secondInit) surfaceNativeInbound(s, peerDeps)
        if (!settled) {
          settled = true
          if (timeout) clearTimeout(timeout)
          resolveId(s.id)
        }
        const im = msg as { model?: unknown; permissionMode?: unknown; effort?: unknown }
        s.settings = {
          model: typeof im.model === 'string' ? im.model : '',
          permissionMode: typeof im.permissionMode === 'string' ? im.permissionMode : 'default',
          effort: typeof im.effort === 'string' ? im.effort : null
        }
        s.bypass = s.settings.permissionMode === 'bypassPermissions'
        // 会话实际加载的 MCP / 技能（面板数据源；MCP 稍后用 mcpServerStatus() 补全）
        const initLive = mcpFromInit(msg)
        s.skills = initLive.skills
        s.mcpServers = initLive.servers
        emitSettings(s)
        void fetchSupportedModels(s)
        void fetchSupportedCommands(s)
        setTimeout(() => void refreshMcp(s), 3000)
        continue
      }
      // CLI 拿排队的消息开了新回合（回放一条 user 提示，不是 tool_result）→ 销账（pure/stream.ts）
      if (msg.type === 'user' && !isToolResultOnly(msg)) onPromptStarted(s, msg)
      // priming 轮（/model 本地命令）：init 外的消息整体吞掉
      if (s.priming) {
        if (msg.type === 'result') {
          s.priming = false
          if (s.primingTimer) clearTimeout(s.primingTimer)
          if (typeof (msg as { duration_api_ms?: unknown }).duration_api_ms === 'number') {
            s.prevApiMs = (msg as { duration_api_ms: number }).duration_api_ms
          }
        }
        continue
      }
      if (msg.type === 'system' && msg.subtype === 'status') {
        const pm = (msg as { permissionMode?: unknown }).permissionMode
        if (typeof pm === 'string' && s.settings && s.settings.permissionMode !== pm) {
          s.settings.permissionMode = pm
          s.bypass = pm === 'bypassPermissions'
          emitSettings(s)
        }
      }
      if (msg.type === 'system' && msg.subtype === 'background_tasks_changed') {
        const raw = (msg as { tasks?: unknown[] }).tasks ?? []
        const tasks: BgTask[] = raw.map((t) => {
          const x = t as Record<string, unknown>
          return {
            id: String(x.task_id ?? ''),
            type: String(x.task_type ?? ''),
            subagentType: typeof x.subagent_type === 'string' ? x.subagent_type : undefined,
            description: String(x.description ?? ''),
            parentTaskId: typeof x.parent_task_id === 'string' ? x.parent_task_id : undefined,
            ambient: typeof x.ambient === 'boolean' ? x.ambient : undefined
          }
        })
        push({ type: 'background-tasks', sessionId: s.id, tasks })
      }
      if (msg.type === 'stream_event') {
        if (!s.stream) s.stream = new StreamAssembler()
        const parent = (msg as { parent_tool_use_id?: string | null }).parent_tool_use_id ?? null
        const inc = s.stream.onEvent(msg, parent)
        if (inc) {
          if (parent) {
            push({ type: 'subagent-delta', sessionId: s.id, toolUseId: parent, ...inc })
          } else {
            wakeIfIdle(s)
            queuedTurnStarted(s)
            push({ type: 'partial', sessionId: s.id, ...inc })
          }
        }
        continue
      }
      const parentToolUseId = (msg as { parent_tool_use_id?: string | null }).parent_tool_use_id ?? null
      if (parentToolUseId) {
        if (msg.type === 'assistant') {
          s.stream?.reset()
          const c = (msg as { message?: { content?: unknown[] } }).message?.content
          let text = ''
          if (Array.isArray(c)) {
            for (const b of c) if ((b as { type?: string })?.type === 'text' && (b as { text?: string }).text) text += (b as { text: string }).text
          }
          if (text) push({ type: 'subagent-delta', sessionId: s.id, toolUseId: parentToolUseId, text })
        }
        continue
      }
      if (msg.type === 'assistant') s.stream?.reset()
      const msgs = parseEvent(msg)
      if (!s.agentToolUseIds) s.agentToolUseIds = new Set()
      for (const m of msgs) {
        if (m.kind !== 'tool' || !m.tool) continue
        if (m.tool.name === 'Agent' || m.tool.name === 'Task') {
          if (m.tool.toolUseId) s.agentToolUseIds.add(m.tool.toolUseId)
        } else if (m.tool.name === 'tool_result' && m.tool.toolUseId) {
          if (s.agentToolUseIds.delete(m.tool.toolUseId)) {
            push({ type: 'subagent-end', sessionId: s.id, toolUseId: m.tool.toolUseId })
          }
        }
      }
      if (msg.type === 'result') {
        s.lastResultAt = Date.now()
        // 用户点"停止"之后的第一条 result = 被中止的那一轮：标成"已停止"（与 claude.ts 相同）
        const interrupted = !!s.interruptedAt && Date.now() - s.interruptedAt < 60000
        s.interruptedAt = 0
        const metrics = computeTurnMetrics(msg, s.retriesSinceResult, s.prevApiMs)
        if (metrics || interrupted) {
          for (let i = msgs.length - 1; i >= 0; i--) {
            if (msgs[i].kind === 'result') {
              if (metrics) msgs[i].metrics = metrics
              if (interrupted) msgs[i].interrupted = true
              break
            }
          }
        }
        if (typeof (msg as { duration_api_ms?: unknown }).duration_api_ms === 'number') {
          s.prevApiMs = (msg as { duration_api_ms: number }).duration_api_ms
        }
        s.retriesSinceResult = 0
        void refreshMcp(s)
      } else if (msg.type === 'system' && (msg as { subtype?: unknown }).subtype === 'api_retry') {
        s.retriesSinceResult++
        const rn = retryNotice(msg)
        if (rn) push({ type: 'retry', sessionId: s.id, ...rn })
      }
      for (const m of msgs) push({ type: 'event', sessionId: s.id, event: m })
      // 状态机驱动点（与 claude.ts 相同）
      if (msg.type === 'assistant') {
        wakeIfIdle(s)
        queuedTurnStarted(s)
        const c = (msg as { message?: { content?: unknown[] } }).message?.content
        if (Array.isArray(c) && c.some((b) => (b as { type?: string })?.type === 'tool_use')) {
          applyStreamEvent(s.id, 'PreToolUse')
        }
      } else if (msg.type === 'result') {
        if (!holdIfQueued(s)) {
          applyStreamEvent(s.id, 'Stop')
          setStatus(s, 'idle')
        }
      }
    }
  } catch (e) {
    if (!settled) {
      settled = true
      if (timeout) clearTimeout(timeout)
      rejectId(e instanceof Error ? e : new Error(String(e)))
    } else {
      push({ type: 'error', sessionId: s.id, message: e instanceof Error ? e.message : String(e) })
      setStatus(s, 'error')
    }
  } finally {
    if (timeout) clearTimeout(timeout)
    if (!settled) {
      settled = true
      rejectId(new Error('会话进程已退出'))
    }
    if (s.primingTimer) clearTimeout(s.primingTimer)
    releaseQueuedHold(s)
    pendingSessions.delete(s)
    if (sessions.get(s.id) === s) {
      sessions.delete(s.id)
      if (s.status !== 'stopped') setStatus(s, 'stopped')
    }
  }
}

// ---- canUseTool（权限中介，claude.ts 逐字移植）----
function makeCanUseTool(s: RemoteSess): CanUseTool {
  return async (toolName, input, o) => {
    if (toolName.startsWith('mcp__cc2desk__')) return { behavior: 'allow', updatedInput: input }
    // 自动回答开着：提问不等用户，直接答固定话术；权限类请求也直接放行（赶在置 waiting-permission 之前）
    if (s.autoAnswer) {
      if (toolName === 'AskUserQuestion') {
        const auto = autoAnswerDecision(input)
        if (auto) return auto
      } else return { behavior: 'allow', updatedInput: input }
    }
    s.status = 'waiting-permission'
    applyStreamEvent(s.id, 'Notification', 'permission_prompt')
    push({ type: 'status', sessionId: s.id, status: 'waiting-permission' })
    const request: PermissionRequest = {
      sessionId: s.id,
      toolUseID: o.toolUseID,
      toolName,
      input,
      title: o.title,
      description: o.description,
      suggestions: o.suggestions
    }
    push({ type: 'permission', sessionId: s.id, request })
    const decision = await new Promise<PermissionResult>((resolve) => {
      const settle = (r: PermissionResult) => {
        if (s.pendingPerms.get(o.toolUseID) === settle) s.pendingPerms.delete(o.toolUseID)
        resolve(r)
      }
      s.pendingPerms.set(o.toolUseID, settle)
      const onAbort = () => {
        settle({ behavior: 'deny', message: '权限请求已被取消' })
        push({ type: 'permission-resolved', sessionId: s.id, toolUseID: o.toolUseID })
      }
      if (o.signal) {
        if (o.signal.aborted) onAbort()
        else o.signal.addEventListener('abort', onAbort, { once: true })
      }
    })
    return decision
  }
}

// ---- 启动会话（发首条消息，等 init 回填真实 sessionId）----
// cwd 不存在时 SDK 只会报 "native binary ... exists but failed to launch（libc 不匹配）"——
// 实为 spawn ENOENT，用户会以为预编译包坏了。起进程前先查一句，给人话。
async function checkCwd(cwd: string): Promise<void> {
  // 相对/空 cwd 会让 CLI 以 daemon 的进程 cwd（远端 home）起会话，项目文件全找不到 → 明确拒绝
  if (typeof cwd !== 'string' || !cwd.trim()) throw new Error('缺少工作目录（opts.cwd 为空）')
  if (!cwd.startsWith('/')) throw new Error(`工作目录必须是绝对路径：${cwd}`)
  try {
    if (!(await fs.stat(cwd)).isDirectory()) throw new Error('not a directory')
  } catch {
    throw new Error(`工作目录不存在：${cwd}`)
  }
}

function startSession(opts: StartSessionOpts, firstMessage: string, relayEnv?: Record<string, string>): Promise<string> {
  return new Promise<string>(async (resolve, reject) => {
    let sdkMod: typeof import('@anthropic-ai/claude-agent-sdk')
    try {
      sdkMod = await loadSdk()
      await checkCwd(opts.cwd)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      push({ type: 'error', sessionId: 'pending', message: msg.startsWith('工作目录') ? msg : `SDK 加载失败：${msg}` })
      reject(e instanceof Error ? e : new Error(String(e)))
      return
    }
    const pump = new InputPump()
    const s: RemoteSess = {
      id: '',
      status: 'running',
      queued: [],
      pump,
      pendingPerms: new Map(),
      retriesSinceResult: 0,
      cwd: opts.cwd,
      seenPeers: new Set(),
      bypass: !!opts.fullPermissions,
      peerName: '',
      autoAnswer: false
    }
    const canUseTool = makeCanUseTool(s)
    const options = buildSdkOptions(opts, canUseTool, relayEnv, sdkMod, s)
    pump.push({ type: 'user', message: { role: 'user', content: firstMessage }, parent_tool_use_id: null })
    pendingSessions.add(s)
    try {
      s.q = sdkMod.query({ prompt: pump, options })
    } catch (e) {
      pendingSessions.delete(s)
      push({ type: 'error', sessionId: 'pending', message: e instanceof Error ? e.message : String(e) })
      reject(e instanceof Error ? e : new Error(String(e)))
      return
    }
    void runMessageLoop(s, resolve, reject)
  })
}

// ---- 点开即起（resume/全新，不发首条真实消息，/model priming）----
function startSessionIdle(opts: StartSessionOpts, relayEnv?: Record<string, string>): Promise<string> {
  if (opts.resumeId && sessions.has(opts.resumeId)) return Promise.resolve(opts.resumeId)
  return new Promise<string>((resolve, reject) => {
    void (async () => {
      let sdkMod: typeof import('@anthropic-ai/claude-agent-sdk')
      try {
        sdkMod = await loadSdk()
        await checkCwd(opts.cwd)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        push({ type: 'error', sessionId: opts.resumeId ?? 'pending', message: msg.startsWith('工作目录') ? msg : `SDK 加载失败：${msg}` })
        reject(e instanceof Error ? e : new Error(String(e)))
        return
      }
      const pump = new InputPump()
      const s: RemoteSess = {
        id: opts.resumeId ?? '',
        status: 'idle',
        queued: [],
        pump,
        pendingPerms: new Map(),
        retriesSinceResult: 0,
        priming: true,
        cwd: opts.cwd,
        seenPeers: new Set(),
        bypass: !!opts.fullPermissions,
        peerName: '',
        autoAnswer: false
      }
      s.primingTimer = setTimeout(() => {
        s.priming = false
      }, 10000)
      const canUseTool = makeCanUseTool(s)
      const options = buildSdkOptions(opts, canUseTool, relayEnv, sdkMod, s)
      if (opts.resumeId) sessions.set(s.id, s)
      else pendingSessions.add(s)
      try {
        s.q = sdkMod.query({ prompt: pump, options })
      } catch (e) {
        if (s.primingTimer) clearTimeout(s.primingTimer)
        if (opts.resumeId) sessions.delete(s.id)
        pendingSessions.delete(s)
        push({ type: 'error', sessionId: s.id || 'pending', message: e instanceof Error ? e.message : String(e) })
        reject(e instanceof Error ? e : new Error(String(e)))
        return
      }
      pump.push({ type: 'user', message: { role: 'user', content: '/model' }, parent_tool_use_id: null })
      if (opts.resumeId) resolve(opts.resumeId)
      void runMessageLoop(s, resolve, reject)
    })()
  })
}

function sendUserMessage(sessionId: string, text: string): void {
  const s = sessions.get(sessionId)
  if (!s) return
  noteQueued(s, text) // 先记再置 running：本回合还在跑 → 这条在 CLI 那边排队
  if (s.status === 'idle' || s.status === 'running') setStatus(s, 'running')
  s.interruptedAt = 0 // 新回合开始：上一轮没等到 result 的"停止"不再算数
  s.pump.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null })
  applyStreamEvent(s.id, 'UserPromptSubmit')
}

// 停止 = 中止当前回合（不杀进程）。权限挂起时"先 deny 再 interrupt"（setTimeout 保序）。
function stopSession(sessionId: string): void {
  const s = sessions.get(sessionId)
  if (!s) return
  s.interruptedAt = Date.now()
  const pending = s.pendingPerms
  if (pending.size) {
    for (const resolve of pending.values()) {
      resolve({ behavior: 'deny', message: '用户中止了当前回合' })
    }
    pending.clear()
    push({ type: 'permission-resolved', sessionId: s.id, toolUseID: '' })
    setTimeout(() => {
      void s.q?.interrupt().catch(() => {})
    }, 0)
  } else {
    void s.q?.interrupt().catch(() => {})
  }
}

// 关闭 = 真杀进程（deny 兜底 → pump.end → q.return → 移除）
function killSession(sessionId: string): void {
  const s = sessions.get(sessionId)
  if (!s) return
  for (const resolve of s.pendingPerms.values()) {
    resolve({ behavior: 'deny', message: '会话已关闭' })
  }
  s.pendingPerms.clear()
  s.pump.end()
  try {
    void s.q?.return().catch(() => {})
  } catch {
    /* ignore */
  }
  s.status = 'stopped'
  push({ type: 'status', sessionId: s.id, status: 'stopped' })
  sessions.delete(sessionId)
}

function stopAllSessions(): void {
  for (const id of [...sessions.keys()]) killSession(id)
  for (const s of [...pendingSessions]) {
    if (s.primingTimer) clearTimeout(s.primingTimer)
    s.pendingPerms.clear()
    s.pump.end()
    try {
      void s.q?.return().catch(() => {})
    } catch {
      /* ignore */
    }
    pendingSessions.delete(s)
  }
}

// ---- RPC 分发（§2.4 op 一览）----
// readHistory / readUserInputs 的 args 用 dir（listWorkspaces 返回的编码目录名），
// daemon 自己拼 projectsRoot/<dir> —— client 无需知道远端绝对路径。
let helloDone = false

// 以 projectsRoot 下工作区目录为目标的 op 的公共参数校验：dir 是编码后的目录名（相对
// projectsRoot），sessionId 是 uuid。缺失/畸形（绝对路径、带 ..）即报清楚，不让它逃出 projects 根。
function dirArgs(op: string, args: Record<string, unknown>): { dir: string; sessionId: string } {
  const dir = String(args['dir'] ?? '')
  const sessionId = String(args['sessionId'] ?? '')
  if (!dir) throw new Error(`${op} 缺少 dir`)
  if (path.isAbsolute(dir) || dir.split(/[\\/]/).includes('..')) throw new Error(`${op} 的 dir 非法（必须是 projects 下的目录名）：${dir}`)
  // sessionId 为空会落到 <dir>/.meta.json 这类非会话文件上 → 直接拒
  if (dirArgsNeedsSid.has(op) && !/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error(`${op} 缺少或非法 sessionId`)
  return { dir, sessionId }
}
const dirArgsNeedsSid = new Set(['readHistory', 'saveMeta', 'renameSession', 'deleteSession', 'copySession', 'rewindList'])
// readUserInputs 只要 dir。以 cwd 为目标的只读列表 op：空/相对 cwd 会相对 daemon 的 home 去读 → 拒。
function cwdArg(op: string, args: Record<string, unknown>): string {
  const cwd = String(args['cwd'] ?? '')
  if (!cwd.startsWith('/')) throw new Error(`${op} 缺少 cwd 或不是绝对路径：${cwd || '(空)'}`)
  return cwd
}

// 大 payload 上限：base64 图片 64MB（client 单帧 96MB 之内再拦一道，daemon 不全文驻留超大对象）；
// 查看器保存的文本 32MB。
const MAX_WRITE_B64 = 64 * 1024 * 1024
const MAX_WRITE_TEXT = 32 * 1024 * 1024

async function handleRequest(req: RemoteRequest): Promise<void> {
  const { id, op, args = {} } = req

  if (op === 'hello') {
    const v = args['protocolVersion']
    if (v !== REMOTE_PROTOCOL_VERSION) {
      respondErr(id, `协议版本不匹配：client=${String(v)} daemon=${REMOTE_PROTOCOL_VERSION}`)
      shutdown(1)
      return
    }
    helloDone = true
    respond(id, {
      version: __DAEMON_VERSION__,
      nodeVersion: process.version,
      pid: process.pid
    })
    return
  }
  if (!helloDone) {
    respondErr(id, '第一条请求必须是 hello')
    return
  }

  switch (op) {
    case 'start': {
      const opts = args['opts'] as StartSessionOpts
      const firstMessage = String(args['firstMessage'] ?? '')
      const env = (args as StartEnv).env
      if (!opts || typeof opts.cwd !== 'string') throw new Error('start 缺少 opts.cwd')
      const sid = await startSession(opts, firstMessage, env)
      respond(id, sid)
      return
    }
    case 'startIdle': {
      const opts = args['opts'] as StartSessionOpts
      const env = (args as StartEnv).env
      if (!opts || typeof opts.cwd !== 'string') throw new Error('startIdle 缺少 opts.cwd')
      const sid = await startSessionIdle(opts, env)
      respond(id, sid)
      return
    }
    case 'send':
      sendUserMessage(String(args['sessionId'] ?? ''), String(args['text'] ?? ''))
      respond(id, null)
      return
    case 'stop':
      stopSession(String(args['sessionId'] ?? ''))
      respond(id, null)
      return
    case 'kill':
      killSession(String(args['sessionId'] ?? ''))
      respond(id, null)
      return
    case 'permRespond': {
      // 与本地 session:permRespond 同语义（含"记住"落盘——cwd 是远端路径，正好 daemon 写）
      const r = args as unknown as PermissionRespond
      const resolve = pendingResolver(r.sessionId, r.toolUseID)
      if (!resolve) {
        respond(id, false)
        return
      }
      resolve(
        r.behavior === 'allow'
          ? {
              behavior: 'allow',
              updatedPermissions: r.updatedPermissions as PermissionUpdate[] | undefined,
              // AskUserQuestion：把用户答案并进工具入参（{ ...input, answers }），CLI 据此执行、不再弹卡
              updatedInput: r.updatedInput
            }
          : { behavior: 'deny', message: r.message ?? '用户在 cc2desk 中拒绝了此操作' }
      )
      if (r.persist && r.behavior === 'allow' && r.cwd && r.updatedPermissions?.length) {
        void persistSuggestions(r.cwd, r.updatedPermissions).catch(() => {})
      }
      push({ type: 'permission-resolved', sessionId: r.sessionId, toolUseID: r.toolUseID })
      respond(id, true)
      return
    }
    case 'setModel':
      await setSessionModel(String(args['sessionId'] ?? ''), String(args['value'] ?? ''))
      respond(id, null)
      return
    case 'setPermissionMode':
      await setSessionPermissionMode(String(args['sessionId'] ?? ''), String(args['value'] ?? ''))
      respond(id, null)
      return
    case 'setEffort': {
      const v = args['value']
      await setSessionEffort(String(args['sessionId'] ?? ''), v === null || v === undefined ? null : String(v))
      respond(id, null)
      return
    }
    case 'setAutoAnswer': {
      const sess = sessions.get(String(args['sessionId'] ?? ''))
      if (!sess) throw new Error('会话不在线')
      sess.autoAnswer = args['value'] === true
      respond(id, null)
      return
    }
    case 'getSettings':
      respond(id, await getSessionSettings(String(args['sessionId'] ?? '')))
      return
    case 'getContextUsage':
      respond(id, await getContextUsage(String(args['sessionId'] ?? '')))
      return
    case 'stopBackgroundTask':
      await stopBackgroundTask(String(args['sessionId'] ?? ''), String(args['taskId'] ?? ''))
      respond(id, null)
      return
    // /rewind：列表读会话文件（与主进程同一份 pure/rewind.ts）；恢复代码走该会话的 SDK 句柄
    case 'rewindList': {
      const d = dirArgs('rewindList', args)
      respond(id, await readRewindList(path.join(projectsRoot(), d.dir, d.sessionId + '.jsonl')))
      return
    }
    case 'rewindDryRun':
    case 'rewindFiles': {
      const sid = String(args['sessionId'] ?? '')
      const uuid = String(args['uuid'] ?? '')
      const t = sessions.get(sid)
      if (!t) throw new Error('会话不在线')
      if (!t.q) throw new Error('会话未就绪')
      respond(id, await t.q.rewindFiles(uuid, { dryRun: op === 'rewindDryRun' }))
      return
    }
    case 'setForeground': {
      // 前台切换：清未读（completed/needs-confirm → idle）+ 通知本地端不再弹
      const sid = args['sessionId']
      for (const cleared of tracker.setForeground(typeof sid === 'string' ? sid : null)) {
        push({ type: 'state', sessionId: cleared, state: 'idle' })
      }
      respond(id, null)
      return
    }
    case 'listWorkspaces': {
      const liveIds = new Set(Array.isArray(args['liveIds']) ? (args['liveIds'] as string[]) : [])
      // host 由 client 按"这条连接是什么载体"传入（daemon 自己不知道 wsl 还是 ssh），
      // 决定 workspace id 前缀与 cwd 过滤（windows 过滤分支在远端不会出现，传了也无害）
      const host = (typeof args['host'] === 'string' ? args['host'] : 'ssh') as HostKind
      const poll = args['poll'] === true
      respond(id, await listWorkspacesIn(projectsRoot(), liveIds, host, poll))
      return
    }
    case 'readHistory': {
      const opts = dirArgs('readHistory', args)
      const tail = typeof args['tail'] === 'number' ? args['tail'] : undefined
      // lazyTotal：横幅数字没数出来先返回（旧客户端不传 → 数完再返回）
      const lazy = args['lazyTotal'] === true
      respond(id, await readHistory(opts.sessionId, path.join(projectsRoot(), opts.dir), tail, { lazyTotal: lazy }))
      return
    }
    // readHistory(tail) 的横幅数字（客户端先拿到不带数字的横幅，随后用它在后台数完再取）
    case 'historyOmitted':
      respond(id, await readHistoryOmitted(dirArgs('historyOmitted', args).sessionId, path.join(projectsRoot(), dirArgs('historyOmitted', args).dir)))
      return
    // 原地 /rewind 后作废尾读缓存（与本地 session:historyReset 同语义）
    case 'historyReset': {
      const ra = dirArgs('historyReset', args)
      resetHistory(ra.sessionId, path.join(projectsRoot(), ra.dir))
      respond(id, true)
      return
    }
    case 'readUserInputs': {
      // sessionId 可选：传了必须合法，这个会话自己的输入排到最前
      const sid = args['sessionId']
      if (sid !== undefined && !/^[A-Za-z0-9_-]+$/.test(String(sid))) throw new Error('readUserInputs 的 sessionId 非法')
      respond(id, await readUserInputs(path.join(projectsRoot(), dirArgs('readUserInputs', args).dir), undefined, undefined, sid === undefined ? undefined : String(sid)))
      return
    }
    case 'listCommands':
      respond(id, await listCommands(cwdArg(op, args)))
      return
    case 'isLive':
      respond(id, isLive(String(args['sessionId'] ?? '')))
      return
    case 'writeFile': {
      // 粘贴图片上传：base64 → 远端文件。先建父目录（<cwd>/.cc2desk-paste/ 首贴时不存在）。
      const p = String(args['path'] ?? '')
      if (!p) throw new Error('writeFile 缺少 path')
      const b64 = String(args['base64'] ?? '')
      if (b64.length > MAX_WRITE_B64) throw new Error(`图片过大（${Math.round((b64.length * 3) / 4 / 1048576)}MB），超过 ${MAX_WRITE_B64 / 1048576}MB 上限`)
      await fs.mkdir(path.dirname(p), { recursive: true })
      await fs.writeFile(p, Buffer.from(b64, 'base64'))
      respond(id, null)
      return
    }
    // 文件树四件套 + isDir（SSH 无 UNC 桥，走远端 daemon；纯 linux 路径解析）
    case 'listDir':
      respond(id, await listDirPure(String(args['cwd'] ?? ''), String(args['subpath'] ?? '')))
      return
    case 'readFile':
      respond(id, await readFilePure(String(args['cwd'] ?? ''), String(args['filePath'] ?? '')))
      return
    case 'statFile':
      respond(id, await statFilePure(String(args['cwd'] ?? ''), String(args['filePath'] ?? '')))
      return
    case 'completeFiles':
      respond(id, await completeFilesPure(String(args['cwd'] ?? ''), String(args['query'] ?? '')))
      return
    case 'isDir':
      respond(id, await isDirPure(String(args['cwd'] ?? ''), String(args['filePath'] ?? '')))
      return
    case 'readImage': {
      // 图片 → data URL（查看器显示）。上限 20MB（base64 后 ~27MB，单帧装得下）
      const r = await readImagePure(String(args['cwd'] ?? ''), String(args['filePath'] ?? ''))
      respond(id, { dataUrl: r.dataUrl, mtime: r.mtime, size: r.size })
      return
    }
    case 'writeText': {
      const content = String(args['content'] ?? '')
      // 单帧上限内的再加一道：几十 MB 的文本经 JSON 一行传输 + daemon 全文驻留内存，不接
      if (content.length > MAX_WRITE_TEXT) throw new Error(`文件过大（${Math.round(content.length / 1048576)}MB），超过 ${MAX_WRITE_TEXT / 1048576}MB 上限，请在编辑器里改`)
      await writeFilePure(String(args['cwd'] ?? ''), String(args['filePath'] ?? ''), content)
      respond(id, null)
      return
    }
    // ---- 会话元信息写：与主进程 storage.ts 同源（pure/session-meta.ts）----
    case 'saveMeta': {
      const opts = dirArgs(op, args)
      await saveMetaPure(path.join(projectsRoot(), opts.dir), opts.sessionId, (args['meta'] ?? {}) as SessionMetaPatch)
      respond(id, null)
      return
    }
    case 'renameSession': {
      const opts = dirArgs(op, args)
      await renameSessionPure(path.join(projectsRoot(), opts.dir), opts.sessionId, String(args['title'] ?? ''))
      respond(id, null)
      return
    }
    case 'deleteSession': {
      const opts = dirArgs(op, args)
      await deleteSessionPure(path.join(projectsRoot(), opts.dir), opts.sessionId)
      respond(id, null)
      return
    }
    case 'copySession': {
      const opts = dirArgs(op, args)
      respond(id, await copySessionPure(path.join(projectsRoot(), opts.dir), opts.sessionId))
      return
    }
    // ---- 技能 / MCP / agents 列表：与主进程同源 ----
    case 'listSkills':
      respond(id, await listSkills(cwdArg(op, args)))
      return
    case 'listMcpServers':
      respond(id, await listMcpServers(cwdArg(op, args)))
      return
    case 'listAgents':
      respond(id, await listAgents(cwdArg(op, args)))
      return
    // ---- 多会话协作（docs/DESIGN-COLLAB.md）----
    // listPeers：本侧注册表（远端 home）+ 本 daemon 托管的会话标 ours / canRelay。
    // hostLabel 由主进程按连接补。
    case 'listPeers': {
      const out: PeerSession[] = []
      const seen = new Set<string>()
      for (const j of await readPeerRegistry()) {
        const s = sessions.get(j.sessionId!)
        seen.add(j.sessionId!)
        out.push(toPeerSession(j, 'wsl', '', s ? { bypass: s.bypass, busy: s.status === 'running' || s.status === 'waiting-permission', name: s.peerName, entrypoint: 'sdk-ts' } : undefined))
      }
      for (const s of sessions.values()) {
        if (!s.id || seen.has(s.id)) continue
        out.push({
          id: s.id,
          name: s.peerName || peerNameFor(s.cwd),
          nameSource: 'user',
          cwd: s.cwd,
          host: 'wsl',
          hostLabel: '',
          busy: s.status === 'running' || s.status === 'waiting-permission',
          entrypoint: 'sdk-ts',
          ours: true,
          canRelay: !s.bypass
        })
      }
      respond(id, out)
      return
    }
    // relaySend：主进程把别的侧的会话发来的消息注进本 daemon 的某个会话。result：null = 已投递，否则是回执。
    case 'relaySend': {
      const payload = args['payload'] as RelayPayload | undefined
      if (!payload || typeof payload.fromSessionId !== 'string' || typeof payload.body !== 'string') throw new Error('relaySend 缺少 payload')
      const s = sessions.get(String(payload.toSessionId ?? ''))
      if (!s) {
        respond(id, '未送达：目标会话已关闭')
        return
      }
      respond(id, injectRelay(s, payload, peerDeps))
      return
    }
    case 'shutdown':
      stopAllSessions()
      respond(id, null)
      shutdown(0)
      return
    default:
      respondErr(id, `未知 op：${op}`)
  }
}

// ---- 退出（stdin EOF / shutdown / hello 版本不匹配）----
let exiting = false
function shutdown(code: number): void {
  if (exiting) return
  exiting = true
  try {
    stopAllSessions()
  } catch (e) {
    console.error('[daemon] stopAllSessions failed', e)
  }
  // 给 finally 里的 q.return()/SDK 清理 + 最后一帧写出留一个窗口再退
  //（不 unref：stdout 管道写是异步的，立刻 exit 可能截断最后的响应帧）
  setTimeout(() => process.exit(code), 200)
  console.error('[daemon] shutting down')
}

// ---- stdio 主循环 ----
const reader = new NdjsonReader((f) => {
  const raw = f as unknown as Record<string, unknown>
  // 反向请求的响应（主进程 → daemon）：{ id, ok, result|error }，id ≥ REVERSE_ID_BASE
  if (typeof raw['id'] === 'number' && raw['id'] >= REVERSE_ID_BASE && typeof raw['ok'] === 'boolean' && !('op' in raw)) {
    onReverseResponse(f)
    return
  }
  // 只处理请求帧（推送不会出现在 stdin）。id 非数字 / op 非字符串的畸形帧无处回包，丢弃并记 stderr。
  if (typeof raw['id'] !== 'number' || typeof raw['op'] !== 'string') {
    if ('id' in f || 'op' in f) console.error('[daemon] malformed request frame dropped:', JSON.stringify(f).slice(0, 200))
    return
  }
  const req = f as RemoteRequest
  void handleRequest(req).catch((e) => {
    respondErr(req.id, e)
  })
})

process.stdin.setEncoding('utf8')
process.stdin.on('data', (c: string) => reader.feed(c))
process.stdin.on('end', () => {
  // 连接断开（cc2desk 退出 / 管道关闭）→ 杀全部会话再退
  shutdown(0)
})
process.stdin.resume()

// 未捕获异常：写一条 stderr 排障信息再退（避免裸炸留下孤儿 CLI 子进程）
process.on('uncaughtException', (e) => {
  console.error('[daemon] uncaughtException', e)
  shutdown(1)
})
process.on('unhandledRejection', (e) => {
  console.error('[daemon] unhandledRejection', e)
})

console.error(`[daemon] cc2desk-serve started (pid=${process.pid}, node=${process.version}, protocol=${REMOTE_PROTOCOL_VERSION})`)
