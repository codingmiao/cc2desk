// 内置模式引擎：用 @anthropic-ai/claude-agent-sdk 的 query() 驱动 claude。
// Windows 会话进程内跑（本模块）；WSL/SSH 会话委托 remote.ts 的远端 daemon
// （cc2desk-serve，协议同构 DESIGN-REMOTE.md）——本模块的会话表未命中即转发。
//
// 与旧版（spawn claude --input-format stream-json）的区别：
//   - 权限请求从"CLI 在 stdin 上干等"变成进程内回调 canUseTool → 弹权限卡片；
//   - 多轮输入走流式输入泵 InputPump（AsyncIterable<SDKUserMessage>）；
//   - 状态机由消息流显式驱动（applyStreamEvent），不再靠 HTTP 钩子。
// 公共 API 签名与旧版一致（index.ts 调用点零改动）：
//   startSession / startSessionIdle / sendUserMessage / stopSession /
//   killSession / isLive / liveSessionIds / stopAllSessions
// 新增：pendingResolver（permRespond 用）、isRunning（退出警告用）。
import fs from 'fs'
import { parseEvent, computeTurnMetrics, retryNotice } from './storage'
import { InputPump, StreamAssembler, holdIfQueued as holdIfQueuedPure, isToolResultOnly, noteQueued, onPromptStarted, queuedTurnStarted, releaseQueuedHold } from './pure/stream'
import { extractSettingsArg, applyStreamEvent, runningSessionIds } from './hooks'
import { peerNameFor, surfaceNativeInbound, injectRelay, buildPeerMcp, peerJsonl, type PeerEngineDeps } from './pure/peers'
import { projectMcpStatus, mcpFromInit, sameMcp } from './pure/mcp-status'
import { fetchGatewayModels, gatewayConnFromEnv, type GatewayModel } from './pure/gatewayModels'
import { peerBubble, type PeerInbound } from '../shared/peers'
import { autoAnswerDecision } from '../shared/auto-answer'
import { peerSend as hubPeerSend, peerContext, collabAppendForOpts, registerPeerSink } from './peers'
import {
  remoteStartSession,
  remoteStartSessionIdle,
  remoteSend,
  remoteStop,
  remoteKill,
  remoteStopAll,
  remoteIsLive,
  remoteLiveIds,
  remoteGetSettings,
  remoteSetModel,
  remoteSetPermissionMode,
  remoteSetEffort,
  remoteSetAutoAnswer,
  remoteStopBackgroundTask,
  remoteGetContextUsage,
  remoteRewindFiles
} from './remote'
import type {
  BgTask,
  ContextUsage,
  LiveEvent,
  McpLiveServer,
  SessionSettings,
  SessionStatus,
  StartSessionOpts,
  PermissionRequest,
  RewindFilesResult
} from '../shared/types'
import type {
  Query,
  Options,
  SDKUserMessage,
  PermissionResult,
  CanUseTool,
  ModelInfo,
  SlashCommand
} from '@anthropic-ai/claude-agent-sdk'

// ---- SDK 动态加载（ESM-only，CJS main 里用 import()）----
// SDK 在 dependencies 里 → externalizeDepsPlugin 自动 external，运行时从 node_modules 解析。
// 缓存：整个进程只 import 一次。
let sdk: typeof import('@anthropic-ai/claude-agent-sdk') | null = null
async function loadSdk(): Promise<typeof import('@anthropic-ai/claude-agent-sdk')> {
  if (!sdk) sdk = await import('@anthropic-ai/claude-agent-sdk')
  return sdk
}


// ---- 会话句柄 ----
interface LiveSession {
  id: string // sessionId（system/init 回填后有效；startSessionIdle 用已知 resumeId 预注册）
  status: SessionStatus
  emit: (e: LiveEvent) => void
  q?: Query // query() 返回的异步生成器句柄（创建后赋值）
  pump: InputPump // 流式输入泵（多轮的载体）
  pendingPerms: Map<string, (r: PermissionResult) => void> // toolUseID → resolver
  // ---- P2：状态栏 + 每轮指标 ----
  supportedModels?: ModelInfo[] // 首次 supportedModels() 后缓存（失败/慢 → 状态栏先显示 init 的 model）
  settingsPath?: string // --settings 指向的托管配置文件（拉网关模型列表用，见 fetchGatewayModelsFor）
  gatewayModels?: GatewayModel[] // 网关 /v1/models 拉的额外模型（settings 事件下发，下拉框追加一组）
  gatewayModelsDone?: boolean // 拉过一次就不再拉（成败都算；换网关得重开会话）
  supportedCommands?: SlashCommand[] // P3 斜杠菜单：首次 supportedCommands() 后缓存（失败/慢 → UI 回退内置列表）
  settings?: { model: string; permissionMode: string; effort: string | null } // init 回填，切换后更新
  // 会话实际加载的 MCP / 技能（init 回填；MCP 列表由 refreshMcp 用 mcpServerStatus() 刷新）。
  // 故意不放进 s.settings：init 每次都会整体替换 s.settings。
  mcpServers?: McpLiveServer[]
  skills?: string[]
  mcpRefreshing?: boolean
  prevApiMs?: number // 上一条 result 的累计 duration_api_ms（做差得单轮 API 时间）
  retriesSinceResult: number // 两条 result 之间的 api_retry 次数
  interruptedAt?: number // 点"停止"的时刻：其后第一条 result 标记成"已停止"（发新消息时清）
  // P2.4 priming：idle 起进程后推一条本地 /model 命令（零 API 成本、不落 jsonl）触发 init，
  // 让状态栏三切换器/用量环打开即显示。priming 轮的输出在 runMessageLoop 里整体吞掉。
  priming?: boolean
  primingTimer?: ReturnType<typeof setTimeout>
  // 回合进行中推进泵、去向还没定的消息正文；回合结束时还有 → 保持 running（见 pure/stream.ts）
  queued: string[]
  queuedTimer?: ReturnType<typeof setTimeout>
  // P2B①：流组装器（stream_event → 节流 partial / subagent-delta）
  stream?: StreamAssembler
  // P2B③：进行中的子代理（Agent/Task）toolUseId 集合；其 tool_result 到达 → emit subagent-end
  agentToolUseIds?: Set<string>
  // 多会话协作（pure/peers.ts PeerCapable）：cwd 定位本会话 jsonl（原生入站补读）；
  // seenPeers 去重已补读的入站；bypass 决定中继配对；peerName = 注册表里的会话名
  cwd: string
  seenPeers: Set<string>
  bypass: boolean
  peerName: string
  peerPollAt?: number
  lastResultAt?: number
}

// pure/peers.ts 的引擎回调：气泡 / 状态 / 状态机（与 claude.ts 同一套出口）
const peerDeps: PeerEngineDeps<LiveSession> = {
  emitPeer: (s, p: PeerInbound, key: string, ts: number) => s.emit({ type: 'event', sessionId: s.id, event: peerBubble(p, 'windows', key, ts) }),
  setStatus: (s, status) => setStatus(s, status),
  applyStreamEvent: (sessionId, event) => applyStreamEvent(sessionId, event)
}

const sessions = new Map<string, LiveSession>()
// 状态栏“自动回答”开着的会话（sessionId）。按 sessionId 记而不是挂在 LiveSession 上：
// 会话进程重启 / 远端重连后同一 sessionId 恢复时开关仍然有效（界面那边也是按 sessionId 记的）。
const autoAnswerSessions = new Set<string>()
// init 还没回填 id、尚未注册进 sessions 的会话（新会话 priming 中）——退出时兜底杀
const pendingSessions = new Set<LiveSession>()

export function liveSessionIds(): Set<string> {
  const ids = new Set(sessions.keys())
  for (const id of remoteLiveIds()) ids.add(id) // 远端（daemon）会话
  return ids
}

export function isLive(sessionId: string): boolean {
  return sessions.has(sessionId) || remoteIsLive(sessionId)
}

// 退出警告用：内置会话是否"在跑"（running / 等权限）。
// 远端会话本地无句柄 → 查共享状态机（applyRemoteState 也在里面）。
export function isRunning(sessionId: string): boolean {
  const s = sessions.get(sessionId)
  if (s) return s.status === 'running' || s.status === 'waiting-permission'
  return remoteIsLive(sessionId) && runningSessionIds().has(sessionId)
}

function setStatus(s: LiveSession, status: SessionStatus): void {
  s.status = status
  s.emit({ type: 'status', sessionId: s.id, status })
}

// 回合结束但流里还排着消息（peer 中继 / 协作组通知落在收尾瞬间）→ 保持 running（pure/stream.ts）
function holdIfQueued(s: LiveSession): boolean {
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
// 后台跑完也不通知。（daemon/index.ts 有同名同构函数）
function wakeIfIdle(s: LiveSession): void {
  if (s.status !== 'idle' || s.priming || !s.id) return
  applyStreamEvent(s.id, 'UserPromptSubmit')
  setStatus(s, 'running')
}

// permRespond 用：取出并删除某条权限请求的 resolver（取出即删 → 双击/重复提交幂等）。
// 返回 null = 已被兜底 resolve（会话关闭）或从未存在。
export function pendingResolver(
  sessionId: string,
  toolUseID: string
): ((r: PermissionResult) => void) | null {
  const s = sessions.get(sessionId)
  if (!s) return null
  const resolve = s.pendingPerms.get(toolUseID)
  if (!resolve) return null
  s.pendingPerms.delete(toolUseID)
  return resolve
}

// ---- P2：状态栏数据链（settings 事件 + supportedModels 缓存 + 切换 API）----

// ModelInfo → renderer 投影（只留 UI 要的）
function projectModels(list: ModelInfo[] | undefined): SessionSettings['supportedModels'] {
  return list?.map((m) => ({
    value: m.value,
    displayName: m.displayName,
    supportedEffortLevels: m.supportedEffortLevels ? [...m.supportedEffortLevels] : undefined
  }))
}

// SlashCommand → renderer 投影（只留 UI 要的；空 description 省掉）
function projectCommands(list: SlashCommand[] | undefined): SessionSettings['supportedCommands'] {
  return list?.map((c) => ({
    name: c.name,
    description: c.description,
    argumentHint: c.argumentHint || undefined,
    aliases: c.aliases && c.aliases.length ? [...c.aliases] : undefined,
    builtin: c.builtin
  }))
}

// settings 状态 → 下发同步事件（列表没拉到就不带，拉到后再补发）
function emitSettings(s: LiveSession): void {
  if (!s.settings) return
  s.emit({
    type: 'settings',
    sessionId: s.id,
    settings: {
      ...s.settings,
      supportedModels: projectModels(s.supportedModels),
      gatewayModels: s.gatewayModels,
      supportedCommands: projectCommands(s.supportedCommands),
      mcpServers: s.mcpServers,
      skills: s.skills
    }
  })
}

// 刷新会话实际加载的 MCP 状态（init 只带 name/status/source；这里补 tools / 失败原因 / 配置）。
// init 后 3 秒 + 每轮 result 后各调一次（server 可能是异步连上的）；内容没变就不重复下发。
async function refreshMcp(s: LiveSession): Promise<void> {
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

// 懒加载模型列表（init 后触发一次；失败静默——状态栏先显示 init 的 model 字符串）
async function fetchSupportedModels(s: LiveSession): Promise<void> {
  if (s.supportedModels || !s.q) return
  try {
    s.supportedModels = await s.q.supportedModels()
    emitSettings(s)
  } catch {
    /* 网关不支持/超时：不影响三切换器，列表空着 */
  }
}

// 网关模型列表缓存：baseUrl → 列表。成功才缓存（失败下个会话再试一次，次数有界）。
const gatewayCache = new Map<string, GatewayModel[]>()

// 拉本会话网关（ANTHROPIC_BASE_URL）的 /v1/models，追加进下拉框。init 后触发一次，
// 失败静默（下拉只是少一组）。地址来源：settings 文件的 env 段 → 进程环境变量
// （CLI 子进程继承的就是 main 的环境，两边一致）。没配网关 = 官方 API，直接跳过。
async function fetchGatewayModelsFor(s: LiveSession): Promise<void> {
  if (s.gatewayModelsDone) return
  s.gatewayModelsDone = true
  let env: Record<string, unknown> | undefined
  if (s.settingsPath) {
    try {
      const raw = await fs.promises.readFile(s.settingsPath, 'utf8')
      const e = (JSON.parse(raw) as { env?: unknown }).env
      if (e && typeof e === 'object' && !Array.isArray(e)) env = e as Record<string, unknown>
    } catch {
      /* 文件没了/坏了：落进程环境变量 */
    }
  }
  const merged: Record<string, unknown> = { ...(process.env as Record<string, unknown>), ...env }
  const conn = gatewayConnFromEnv(merged)
  if (!conn) return
  let list = gatewayCache.get(conn.baseUrl)
  if (!list) {
    list = await fetchGatewayModels(conn.baseUrl, { token: conn.token, apiKey: conn.apiKey })
    if (list.length) gatewayCache.set(conn.baseUrl, list)
  }
  if (!list.length || sessions.get(s.id) !== s) return
  s.gatewayModels = list
  emitSettings(s)
}

// 懒加载斜杠命令列表（init 后触发一次；失败静默——UI 回退到内置硬编码列表）
async function fetchSupportedCommands(s: LiveSession): Promise<void> {
  if (s.supportedCommands || !s.q) return
  try {
    s.supportedCommands = await s.q.supportedCommands()
    emitSettings(s)
  } catch {
    /* 网关不支持/超时：斜杠菜单回退内置列表 */
  }
}

// 查询当前设置（含模型列表 + 斜杠命令；还没缓存就现场拉一次）
export async function getSessionSettings(sessionId: string): Promise<SessionSettings | null> {
  const s = sessions.get(sessionId)
  if (!s) return remoteGetSettings(sessionId) // 远端会话（daemon 已投影好）
  if (!s.settings) return null
  if (!s.supportedModels) await fetchSupportedModels(s)
  if (!s.supportedCommands) await fetchSupportedCommands(s)
  return {
    ...s.settings,
    supportedModels: projectModels(s.supportedModels),
    gatewayModels: s.gatewayModels,
    supportedCommands: projectCommands(s.supportedCommands),
    mcpServers: s.mcpServers,
    skills: s.skills
  }
}

// 三个切换 API：SDK 调用成功后才更新本地 settings 并下发；
// reject（如 applyFlagSettings 拒绝非法值）→ 向上抛，settings 不更新（UI 下拉回弹）。
export async function setSessionModel(sessionId: string, model: string): Promise<void> {
  const s = sessions.get(sessionId)
  if (!s) return remoteSetModel(sessionId, model) // 远端：daemon 切完自己推 settings
  if (!s.q || !s.settings) throw new Error('会话不在线')
  await s.q.setModel(model)
  s.settings.model = model
  emitSettings(s)
}

export async function setSessionPermissionMode(sessionId: string, mode: string): Promise<void> {
  const s = sessions.get(sessionId)
  if (!s) return remoteSetPermissionMode(sessionId, mode)
  if (!s.q || !s.settings) throw new Error('会话不在线')
  // SDK ≥ 0.3.329 回传实际生效的模式（被拒绝则 reject → 走 error-banner，settings 不动）；旧 SDK 返回 undefined → 按请求值记
  const r = await s.q.setPermissionMode(mode as Parameters<Query['setPermissionMode']>[0])
  s.settings.permissionMode = r?.mode ?? mode
  s.bypass = mode === 'bypassPermissions'
  emitSettings(s)
}

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

export async function setSessionEffort(sessionId: string, effort: string | null): Promise<void> {
  const s = sessions.get(sessionId)
  if (!s) return remoteSetEffort(sessionId, effort)
  if (!s.q || !s.settings) throw new Error('会话不在线')
  if (effort !== null && !(EFFORT_LEVELS as readonly string[]).includes(effort)) {
    throw new Error(`非法思考强度：${effort}`)
  }
  // applyFlagSettings 浅合并；effortLevel: null = 恢复默认
  await s.q.applyFlagSettings({ effortLevel: effort as (typeof EFFORT_LEVELS)[number] | null })
  s.settings.effort = effort
  emitSettings(s)
}

// 状态栏“自动回答”开关：只改主进程内存里的标志位，不进 SDK、不发消息。
// 远端会话 → 转给 daemon（同一份逻辑在那边的 canUseTool 里）；重连恢复会话后由 RemoteConn 重新下发。
export async function setSessionAutoAnswer(sessionId: string, on: boolean): Promise<void> {
  const s = sessions.get(sessionId)
  if (on) autoAnswerSessions.add(sessionId)
  else autoAnswerSessions.delete(sessionId)
  if (!s) return remoteSetAutoAnswer(sessionId, on)
}

// P3 后台任务面板：停掉某个后台任务。SDK 的 stopTask(taskId) 是进程内控制，
// 不杀会话进程（绿点不闪）。任务被停后 SDK 会发 background_tasks_changed（REPLACE）
// 把它从列表移除 → 面板自动更新，无需本地维护任务态。
export async function stopBackgroundTask(sessionId: string, taskId: string): Promise<void> {
  const s = sessions.get(sessionId)
  if (!s) return remoteStopBackgroundTask(sessionId, taskId)
  if (!s.q) throw new Error('会话不在线')
  await s.q.stopTask(taskId)
}

// /rewind 恢复代码：把文件还原到发某条消息之前的状态（SDK 的文件快照；没开 checkpointing 的
// 旧会话 → canRewind=false）。dryRun 只试算不落盘（确认页的数字用它）。要求会话在线（快照在 CLI 进程里）。
export async function rewindFiles(sessionId: string, uuid: string, dryRun: boolean): Promise<RewindFilesResult> {
  const s = sessions.get(sessionId)
  if (!s) return remoteRewindFiles(sessionId, uuid, dryRun)
  if (!s.q) throw new Error('会话不在线')
  return s.q.rewindFiles(uuid, { dryRun })
}

// getContextUsage full detail 的渲染投影（只留 UI 要的；summary 降级时下钻字段缺省 → UI 隐藏）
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
          // CLI 的 color 是语义 token 名（promptBorder/inactive…）不是 hex → 原样透传，
          // renderer 只认 hex、其余按 id 配自己的色板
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

// 上下文用量：full 失败 → 降级 summary（总数/百分比仍准，下钻字段空）→ 再失败 null（环显示 —）
export async function getContextUsage(sessionId: string): Promise<ContextUsage | null> {
  const s = sessions.get(sessionId)
  if (!s) return remoteGetContextUsage(sessionId) // 远端会话（daemon 已投影好）
  if (!s.q) return null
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

// ---- opts → SDK Options ----
// 映射（见 DESIGN-DETAIL §2.2）：
//   cwd → cwd；resumeId → resume；settingsPath → extraArgs['settings']（用户文件原样，
//   不合并 cc2desk 钩子——内置会话状态机由消息流驱动，注入钩子会双驱动）；
//   extraArgs string[] → Record（'--foo'→'foo'，值跟在后）；
//   fullPermissions → permissionMode:'bypassPermissions' + allowDangerouslySkipPermissions
//   （此时 canUseTool 不会被调）；固定 includePartialMessages:true + canUseTool。
// 注意：prompt 不在 Options 里，是 query() 的顶层参数（见 startSession）。
function buildSdkOptions(
  opts: StartSessionOpts,
  canUseTool: CanUseTool,
  sdkMod: typeof import('@anthropic-ai/claude-agent-sdk'),
  s: LiveSession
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
  // settings 路径：字段优先（与旧版一致），额外参数里那份已被 extractSettingsArg 抽走。
  const settingsPath = opts.settingsPath || settingsFromArgs
  if (settingsPath) {
    extra['settings'] = settingsPath
    s.settingsPath = settingsPath // 网关模型列表要从这份文件的 env 段拿地址（fetchGatewayModelsFor）
  }
  // 多会话协作：按项目目录起名（注册表 nameSource "user"），别的会话 ListAgents 时按名字找到本项目；
  // 用户自己传了 --name 就用他的。同目录开多个会话会重名 → CLI 自动加后缀（name-word-word）。
  s.peerName = typeof extra['name'] === 'string' && extra['name'] ? extra['name'] : peerNameFor(opts.cwd)
  if (extra['name'] === undefined) extra['name'] = s.peerName

  // 协作组：是成员 → 系统提示追加"协作组"一节；不是 → 不追加（提示词干净）。见 peers.ts collabAppendForOpts。
  const collabAppend = collabAppendForOpts(opts)
  const o: Options = {
    cwd: opts.cwd,
    includePartialMessages: true,
    canUseTool,
    extraArgs: extra,
    // /rewind 恢复代码要用：CLI 在每次改文件前留快照（终端模式默认也开着）
    enableFileCheckpointing: true,
    systemPrompt: collabAppend ? { type: 'preset', preset: 'claude_code', append: collabAppend } : { type: 'preset', preset: 'claude_code' },
    // 进程内 MCP server：peers_list / peer_send（常驻，组外会话里闲置，见 pure/peers.ts）
    mcpServers: {
      cc2desk: buildPeerMcp(sdkMod, {
        context: () => peerContext(s.id, 'windows'),
        send: (to, message, summary) => hubPeerSend({ sessionId: s.id, hostLabel: 'windows', bypass: s.bypass }, to, message, summary)
      })
    }
  }
  s.bypass = !!opts.fullPermissions
  if (opts.resumeId) o.resume = opts.resumeId
  // /rewind 原地回退：同一个会话 id 从回退点继续（不 fork，对齐 CLI 的 /rewind）。
  // 前提：进程已被调用方杀掉（restartSession 模式），否则 resume 会和活着的进程撞同一份 jsonl。
  if (opts.resumeAt && !opts.forkFrom) o.resumeSessionAt = opts.resumeAt
  // Side Chat 带上下文分叉：resume = forkFrom 且 forkSession → 新 sessionId，原会话不动
  if (opts.forkFrom) {
    o.resume = opts.forkFrom
    o.forkSession = true
    if (opts.forkAt) o.resumeSessionAt = opts.forkAt
  }
  if (opts.fullPermissions) {
    o.permissionMode = 'bypassPermissions'
    o.allowDangerouslySkipPermissions = true
  }
  // 预算上限：query 累计花费超过即停（返回 error_max_budget_usd）。仅内置 SDK 路径生效。
  if (typeof opts.maxBudgetUsd === 'number' && opts.maxBudgetUsd > 0) {
    o.maxBudgetUsd = opts.maxBudgetUsd
  }
  return o
}

// ---- 消息循环（唯一的分发中枢）----
// for-await 遍历 query() 的异步生成器：
//   system/init → 回填 session_id、注册、resolve startPromise
//   其余 → parseEvent 归一化 → emit；并按消息流驱动状态机（§3.3）
// 循环自然退出（query 结束 / 进程退出）→ 从 sessions 移除 + status 事件。
async function runMessageLoop(
  s: LiveSession,
  resolveId: (id: string) => void,
  rejectId: (e: Error) => void
): Promise<void> {
  const q = s.q!
  let settled = false
  // 只有"等 init 回填 id"的新会话（s.id 为空）才需要超时。
  // startSessionIdle 的 s.id 已预置为 resumeId：init 不来（或迟迟不来）也不该杀它，
  // 否则点开已有会话 15s 后进程被误杀（B5 回归）。
  const timeout = s.id
    ? null
    : setTimeout(() => {
        if (!settled) {
          settled = true
          // 超时：init 没来 → 清理 + reject
          s.pump.end()
          void q.return().catch(() => {})
          rejectId(new Error('claude 未返回 session_id（15s 超时）'))
        }
      }, 15000)
  try {
    for await (const msg of q) {
      if (msg.type === 'system' && msg.subtype === 'init') {
        const sid = (msg as { session_id?: string }).session_id
        // 第二个 init（且不在 priming）= CLI 刚收下一条别的会话发来的跨会话消息：
        // 消息本体不在 SDK 流上，只在 jsonl → 补读出来画气泡（pure/peers.ts surfaceNativeInbound）
        const secondInit = settled && !s.priming
        if (sid && !s.id) {
          // 新会话：init 带回真实 session_id，回填 + 注册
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
        // P2：init 带 model / permissionMode / effort → 回填 settings 并下发（不带模型列表，
        // supportedModels 拉到后再补发一次）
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
        void fetchGatewayModelsFor(s)
        setTimeout(() => void refreshMcp(s), 3000)
        continue
      }
      // CLI 拿排队的消息开了新回合（回放一条 user 提示，不是 tool_result）→ 销账（pure/stream.ts）
      if (msg.type === 'user' && !isToolResultOnly(msg)) onPromptStarted(s, msg)
      // P2.4 priming 轮（/model 本地命令）：init 已在上面处理过，其余消息整体吞掉 ——
      // 不 emit（/model 的本地回复不进聊天流）、不驱动状态机、不算指标。
      // 收到 priming 的 result 即结束吞消息；后续真实消息走正常路径。
      if (s.priming) {
        if (msg.type === 'result') {
          s.priming = false
          if (s.primingTimer) clearTimeout(s.primingTimer)
          // 累计 duration_api_ms 也要记账，否则下一条真实消息的 apiMs 差值会多算 priming 的时间
          if (typeof (msg as { duration_api_ms?: unknown }).duration_api_ms === 'number') {
            s.prevApiMs = (msg as { duration_api_ms: number }).duration_api_ms
          }
        }
        continue
      }
      // P2：system/status 带 permissionMode → 跟踪（如模型自己切了 plan 模式）
      if (msg.type === 'system' && msg.subtype === 'status') {
        const pm = (msg as { permissionMode?: unknown }).permissionMode
        if (typeof pm === 'string' && s.settings && s.settings.permissionMode !== pm) {
          s.settings.permissionMode = pm
          s.bypass = pm === 'bypassPermissions'
          emitSettings(s)
        }
      }
      // P3：后台任务变更（REPLACE 语义）→ 投影成 BgTask[] 下发。任务完成即从列表移除，
      // 故空数组 = 无后台任务（面板收起）。ambient（watcher 等非活动任务）保留但 UI 降权。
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
        s.emit({ type: 'background-tasks', sessionId: s.id, tasks })
      }
      // P2B①：stream_event 帧 → 流组装器 → 节流 emit partial / subagent-delta。
      // 不进 parseEvent（stream_event 不在其 switch 里，天然返回 []），单独处理。
      if (msg.type === 'stream_event') {
        if (!s.stream) s.stream = new StreamAssembler()
        const parent = (msg as { parent_tool_use_id?: string | null }).parent_tool_use_id ?? null
        const inc = s.stream.onEvent(msg, parent)
        if (inc) {
          if (parent) {
            s.emit({ type: 'subagent-delta', sessionId: s.id, toolUseId: parent, ...inc })
          } else {
            wakeIfIdle(s)
            queuedTurnStarted(s)
            s.emit({ type: 'partial', sessionId: s.id, ...inc })
          }
        }
        continue
      }
      // 子代理内流（parent_tool_use_id 非空）不进主消息流（防刷屏）：
      //   - assistant → 文本 tail 走 subagent-delta（③卡用）
      //   - user（子代理内部 tool_result）→ 整体跳过
      // 主循环消息（parent 空）照常走 parseEvent。
      const parentToolUseId = (msg as { parent_tool_use_id?: string | null }).parent_tool_use_id ?? null
      if (parentToolUseId) {
        if (msg.type === 'assistant') {
          s.stream?.reset()
          const c = (msg as { message?: { content?: unknown[] } }).message?.content
          let text = ''
          if (Array.isArray(c)) {
            for (const b of c) if ((b as { type?: string })?.type === 'text' && (b as { text?: string }).text) text += (b as { text: string }).text
          }
          if (text) s.emit({ type: 'subagent-delta', sessionId: s.id, toolUseId: parentToolUseId, text })
        }
        continue
      }
      // 主循环完整 assistant 消息 → 清组装器（渲染层用真实消息替换流式气泡，无跳变）
      if (msg.type === 'assistant') s.stream?.reset()
      // 其余消息：归一化 + 下发
      const msgs = parseEvent(msg)
      // P2B③：子代理生命周期。Agent/Task 的 tool_use 记下 toolUseId；其 tool_result 到达
      // → emit subagent-end（③卡切完成态）。
      if (!s.agentToolUseIds) s.agentToolUseIds = new Set()
      for (const m of msgs) {
        if (m.kind !== 'tool' || !m.tool) continue
        if (m.tool.name === 'Agent' || m.tool.name === 'Task') {
          if (m.tool.toolUseId) s.agentToolUseIds.add(m.tool.toolUseId)
        } else if (m.tool.name === 'tool_result' && m.tool.toolUseId) {
          if (s.agentToolUseIds.delete(m.tool.toolUseId)) {
            s.emit({ type: 'subagent-end', sessionId: s.id, toolUseId: m.tool.toolUseId })
          }
        }
      }
      // P2：result → 每轮指标（usage 单轮直用，duration_api_ms 累计做差）；api_retry 计数
      if (msg.type === 'result') {
        s.lastResultAt = Date.now()
        // 用户点"停止"之后的第一条 result = 被中止的那一轮：标成"已停止"（SDK 照常给
        // result + usage，不标的话 UI 显示"✓ 完成 · ↑0 ↓0"，像正常跑完）。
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
        if (rn) s.emit({ type: 'retry', sessionId: s.id, ...rn })
      }
      for (const m of msgs) s.emit({ type: 'event', sessionId: s.id, event: m })
      // 状态机驱动点（§3.3）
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
    // query 抛错（子进程崩溃 / 协议错误）
    if (!settled) {
      settled = true
      if (timeout) clearTimeout(timeout)
      rejectId(e instanceof Error ? e : new Error(String(e)))
    } else {
      s.emit({ type: 'error', sessionId: s.id, message: e instanceof Error ? e.message : String(e) })
      setStatus(s, 'error')
    }
  } finally {
    if (timeout) clearTimeout(timeout)
    // 循环自然退出（kill / 进程结束）但 promise 未结算（init 没来过）→ 拒绝，防 renderer 悬等
    if (!settled) {
      settled = true
      rejectId(new Error('会话进程已退出'))
    }
    // priming 兜底计时器清理 + 未注册会话出队
    if (s.primingTimer) clearTimeout(s.primingTimer)
    releaseQueuedHold(s)
    pendingSessions.delete(s)
    // 循环退出 = 进程结束。若该句柄仍是当前会话（没被 kill 换掉）→ 移除 + 通知。
    if (sessions.get(s.id) === s) {
      sessions.delete(s.id)
      if (s.status !== 'stopped') setStatus(s, 'stopped')
    }
  }
}

// ---- canUseTool（权限中介，P1 灵魂）----
// SDK 在工具需要授权时回调这里。我们：置 waiting-permission → 驱动状态机（蓝 needs-confirm
// + 系统通知）→ emit 权限卡片 → 挂起等 renderer 答复（permRespond 解）。
// 始终显式返回 allow / deny（绝不返回 null）——我们要弹卡片，不交给 SDK 默认。
function makeCanUseTool(s: LiveSession): CanUseTool {
  return async (toolName, input, o) => {
    // cc2desk 自己的协作工具（peers_list / peer_send）：只读花名册 / 投递消息，不弹权限卡
    if (toolName.startsWith('mcp__cc2desk__')) return { behavior: 'allow', updatedInput: input }
    // 自动回答开着：提问不等用户，直接答固定话术；权限类请求（含完全放行模式下仍会拦的
    // 安全确认）也直接放行。赶在置 waiting-permission 之前，所以不闪“需要确认”、不弹系统通知、不弹卡。
    if (autoAnswerSessions.has(s.id)) {
      if (toolName === 'AskUserQuestion') {
        const auto = autoAnswerDecision(input)
        if (auto) return auto
      } else return { behavior: 'allow', updatedInput: input }
    }
    s.status = 'waiting-permission'
    applyStreamEvent(s.id, 'Notification', 'permission_prompt')
    s.emit({ type: 'status', sessionId: s.id, status: 'waiting-permission' })
    const request: PermissionRequest = {
      sessionId: s.id,
      toolUseID: o.toolUseID,
      toolName,
      input,
      title: o.title,
      description: o.description,
      suggestions: o.suggestions
    }
    s.emit({ type: 'permission', sessionId: s.id, request })
    const decision = await new Promise<PermissionResult>((resolve) => {
      // settle：取出即删（identity 守卫），重复 settle（abort + 用户点卡）第二次 no-op。
      const settle = (r: PermissionResult) => {
        if (s.pendingPerms.get(o.toolUseID) === settle) s.pendingPerms.delete(o.toolUseID)
        resolve(r)
      }
      s.pendingPerms.set(o.toolUseID, settle)
      // CLI 自行取消该权限请求（control_cancel_request → o.signal abort，如回合被别处中断）
      // → 兜底 deny + 收起卡片，防 promise 悬挂、卡片永远挂着。
      // 与 stopSession 的显式 deny 不冲突：先 settle 的生效，后到的 no-op。
      const onAbort = () => {
        settle({ behavior: 'deny', message: '权限请求已被取消' })
        s.emit({ type: 'permission-resolved', sessionId: s.id, toolUseID: o.toolUseID })
      }
      if (o.signal) {
        if (o.signal.aborted) onAbort()
        else o.signal.addEventListener('abort', onAbort, { once: true })
      }
    })
    // 解开后：状态由后续 PreToolUse（assistant tool_use）拉回 running
    return decision
  }
}

// 起进程前先查工作目录（同 daemon 的 checkCwd）：cwd 不存在时 SDK 只报
// "Claude Code native binary … exists but failed to launch（libc 不匹配）"，用户会以为安装包坏了，
// 实为 spawn 起不来。预检拦不住的情况（「仍然启动」/ 直接打开历史会话）靠这里给人话。
function checkCwd(cwd: string): void {
  if (typeof cwd !== 'string' || !cwd.trim()) throw new Error('缺少工作目录（cwd 为空）')
  try {
    if (!fs.statSync(cwd).isDirectory()) throw new Error('not a directory')
  } catch {
    throw new Error(`工作目录不存在：${cwd}`)
  }
}

// ---- 启动会话并发出第一条消息，等 system/init 拿到真实 session_id 后 resolve ----
// host 路由：非 windows（wsl，ssh 由 remote.ts 判断是否可达）→ 委托远端 daemon。
export function startSession(
  opts: StartSessionOpts,
  firstMessage: string,
  emit: (e: LiveEvent) => void
): Promise<string> {
  if (opts.host !== 'windows') {
    return remoteStartSession(opts, firstMessage, emit).catch((e) => {
      emit({ type: 'error', sessionId: opts.resumeId ?? 'pending', message: e instanceof Error ? e.message : String(e) })
      throw e
    })
  }
  return new Promise<string>(async (resolve, reject) => {
    let sdkMod: typeof import('@anthropic-ai/claude-agent-sdk')
    try {
      sdkMod = await loadSdk()
      checkCwd(opts.cwd)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      emit({ type: 'error', sessionId: 'pending', message: msg.startsWith('工作目录') ? msg : `SDK 加载失败：${msg}` })
      reject(e instanceof Error ? e : new Error(String(e)))
      return
    }
    const pump = new InputPump()
    const s: LiveSession = {
      id: '',
      status: 'running',
      queued: [],
      emit,
      pump,
      pendingPerms: new Map(),
      retriesSinceResult: 0,
      cwd: opts.cwd,
      seenPeers: new Set(),
      bypass: !!opts.fullPermissions,
      peerName: ''
    }
    const canUseTool = makeCanUseTool(s)
    const options = buildSdkOptions(opts, canUseTool, sdkMod, s)
    // 首条消息先入泵，query() 起进程后 SDK 会读到它 → 触发 init
    pump.push({ type: 'user', message: { role: 'user', content: firstMessage }, parent_tool_use_id: null })
    pendingSessions.add(s) // id 未回填前不在 sessions 里，退出时由 stopAllSessions 兜底杀
    try {
      s.q = sdkMod.query({ prompt: pump, options })
    } catch (e) {
      pendingSessions.delete(s)
      emit({ type: 'error', sessionId: 'pending', message: e instanceof Error ? e.message : String(e) })
      reject(e instanceof Error ? e : new Error(String(e)))
      return
    }
    void runMessageLoop(s, resolve, reject)
  })
}

// ---- 点开即起：resume 已有会话或起全新会话，不发首条真实消息 ----
// 与 startSession 的区别：真实消息由 sendUserMessage 后续 push。起进程后立刻推一条
// 本地斜杠命令 /model 做 priming（CLI 本地处理，零 API 成本、不落 jsonl）触发 init：
// 回填 session_id + settings（model/permissionMode/effort）+ supportedModels，
// 状态栏三切换器与上下文用量环因此"打开即显示"（P2.4）。
// priming 的 assistant/result 输出在 runMessageLoop 里整体吞掉（不 emit、不驱动状态机）。
// 幂等：该 id 已活着就返回，不重复起。
// 返回：session id —— resume 立即 resolve（id 已知）；全新会话在 init 回填后 resolve。
export function startSessionIdle(opts: StartSessionOpts, emit: (e: LiveEvent) => void): Promise<string> {
  if (opts.resumeId && sessions.has(opts.resumeId)) return Promise.resolve(opts.resumeId)
  if (opts.host !== 'windows') {
    return remoteStartSessionIdle(opts, emit).catch((e) => {
      emit({ type: 'error', sessionId: opts.resumeId ?? 'pending', message: e instanceof Error ? e.message : String(e), stage: 'start' })
      throw e
    })
  }
  return new Promise<string>((resolve, reject) => {
    void (async () => {
      let sdkMod: typeof import('@anthropic-ai/claude-agent-sdk')
      try {
        sdkMod = await loadSdk()
        checkCwd(opts.cwd)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        emit({ type: 'error', sessionId: opts.resumeId ?? 'pending', message: msg.startsWith('工作目录') ? msg : `SDK 加载失败：${msg}` })
        reject(e instanceof Error ? e : new Error(String(e)))
        return
      }
      const pump = new InputPump()
      const s: LiveSession = {
        id: opts.resumeId ?? '',
        status: 'idle',
        queued: [],
        emit,
        pump,
        pendingPerms: new Map(),
        retriesSinceResult: 0,
        priming: true,
        cwd: opts.cwd,
        seenPeers: new Set(),
        bypass: !!opts.fullPermissions,
        peerName: ''
      }
      // 兜底：priming result 10s 内没来（CLI 异常）就解除吞消息状态，后续消息照常下发
      s.primingTimer = setTimeout(() => {
        s.priming = false
      }, 10000)
      const canUseTool = makeCanUseTool(s)
      const options = buildSdkOptions(opts, canUseTool, sdkMod, s)
      if (opts.resumeId) sessions.set(s.id, s)
      else pendingSessions.add(s) // 未注册（id 空），退出时由 stopAllSessions 兜底杀
      try {
        s.q = sdkMod.query({ prompt: pump, options })
      } catch (e) {
        if (s.primingTimer) clearTimeout(s.primingTimer)
        if (opts.resumeId) sessions.delete(s.id)
        pendingSessions.delete(s)
        emit({ type: 'error', sessionId: s.id || 'pending', message: e instanceof Error ? e.message : String(e) })
        reject(e instanceof Error ? e : new Error(String(e)))
        return
      }
      // priming：本地 /model 命令（CLI 本地回复，不产生 API 调用）→ 触发 init。
      // 注意：它会落 jsonl（<local-command-caveat> + <command-name>/model</command-name> + system 三条，
      // 也进 API 上下文），每次打开/重连恢复会话都会追加一组；历史回放由 isLocalCommandWrapper 丢弃不显示。
      pump.push({ type: 'user', message: { role: 'user', content: '/model' }, parent_tool_use_id: null })
      // resume：id 已知，立即 resolve（不等 priming；priming init 只是补 settings）
      if (opts.resumeId) resolve(opts.resumeId)
      // 新会话：init 回填真实 id 后 resolve（runMessageLoop 的 resolveId）
      void runMessageLoop(
        s,
        resolve,
        opts.resumeId
          ? (e) => {
              // 续接：promise 上面已经 resolve 了，这里的 reject 没人接。进程在 init 之前就没了
              // （settings 文件没了 / 记录坏了 / exe 起不来）如果不发事件，界面毫无提示——
              // 点开只是没有绿点，要到发消息才报错。按「启动失败」发 error（stage 标记：渲染层翻成人话）。
              // 用户自己杀的不算（killSession 先把 status 置 stopped，进程随后才退）。
              if (s.status === 'stopped') return
              const msg = e instanceof Error ? e.message : String(e)
              s.emit({ type: 'error', sessionId: s.id, message: msg, stage: 'start' })
            }
          : reject
      )
    })()
  })
}

// ---- 发送一条 user 消息 ----
export function sendUserMessage(sessionId: string, text: string): void {
  const s = sessions.get(sessionId)
  if (!s) {
    remoteSend(sessionId, text) // 远端会话（状态机由 daemon 的 state push 驱动）
    return
  }
  noteQueued(s, text) // 先记再置 running：本回合还在跑 → 这条在 CLI 那边排队
  if (s.status === 'idle' || s.status === 'running') setStatus(s, 'running')
  s.interruptedAt = 0 // 新回合开始：上一轮没等到 result 的"停止"不再算数
  s.pump.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null })
  applyStreamEvent(s.id, 'UserPromptSubmit')
}

// ---- 停止会话 = 中止当前回合（不杀进程）----
// q.interrupt()：进程内中止当前回合，进程留活 → 会话仍 live（绿点不闪），可继续发新消息。
// 与旧版 control_request{interrupt} 语义一致（TUI Ctrl+C）。
//
// 权限挂起时"先 deny 再 interrupt"（顺序关键，实测 _pw/perm_probe*.mjs）：
//   裸 interrupt 会在 CLI"等许可"态被中断 → CLI 以 error 退出、迭代器抛错、进程被杀（会话炸）。
//   先 deny 让 CLI 拿到拒绝继续回合，interrupt 再正常中止 → 进程存活、可续聊。
//   顺序靠 setTimeout 保证：deny 的 control_response 在微任务里写（resolve 后），
//   interrupt 的 control_request 同步写 → 不延后就会先于 deny 到达 CLI，复现上面的崩溃。
export function stopSession(sessionId: string): void {
  const s = sessions.get(sessionId)
  if (!s) {
    remoteStop(sessionId) // 远端会话：daemon 侧同样先 deny 再 interrupt
    return
  }
  s.interruptedAt = Date.now()
  const pending = s.pendingPerms
  if (pending.size) {
    for (const resolve of pending.values()) {
      resolve({ behavior: 'deny', message: '用户中止了当前回合' })
    }
    pending.clear()
    // 收起权限卡片（与 permRespond 的 permission-resolved 同语义，按会话清）
    s.emit({ type: 'permission-resolved', sessionId: s.id, toolUseID: '' })
    // 有挂起权限：deny 的 control_response 在微任务里写，interrupt 的 control_request 同步写
    // → 延后 interrupt 保证 deny 先落盘（否则 CLI 在"等许可"态被中断 → 进程炸）。
    setTimeout(() => {
      void s.q?.interrupt().catch(() => {
        /* 进程已退出竞态，忽略 */
      })
    }, 0)
  } else {
    void s.q?.interrupt().catch(() => {
      /* 进程已退出竞态，忽略 */
    })
  }
}

// ---- 关闭会话 = 真杀进程 ----
// 序列（§3.1）：① pendingPerms 全部 deny 兜底（防 promise 悬挂卡死 query）
//   ② pump.end() ③ q.return()（触发 SDK cleanup → 杀子进程）④ sessions.delete → 绿点灭。
export function killSession(sessionId: string): void {
  const s = sessions.get(sessionId)
  if (!s) {
    remoteKill(sessionId) // 远端会话：daemon 侧 kill + stopped push
    return
  }
  // ① 兜底 deny 所有挂起的权限请求
  for (const resolve of s.pendingPerms.values()) {
    resolve({ behavior: 'deny', message: '会话已关闭' })
  }
  s.pendingPerms.clear()
  // ② 结束输入泵
  s.pump.end()
  // ③ 关闭 query（杀子进程）
  try {
    void s.q?.return().catch(() => {})
  } catch {
    /* ignore */
  }
  // ④ 移除 + 通知
  s.status = 'stopped'
  s.emit({ type: 'status', sessionId: s.id, status: 'stopped' })
  sessions.delete(sessionId)
}

// ---- 停掉所有活着的内置会话（app 退出前调）----
export function stopAllSessions(): void {
  for (const id of [...sessions.keys()]) killSession(id)
  // 还没等到 init、不在 sessions 里的 priming 新会话（startSession/startSessionIdle
  // id 未回填阶段）——同样杀掉，否则退出时 CLI 子进程漏网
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
  remoteStopAll() // 远端 daemon 连接全拆（daemon 自杀清理会话）
}

// ---- 多会话协作：把本模块的会话表借给 peers.ts（hub）----
// peers.ts 被 buildSdkOptions 里的 MCP 工具调用；它要回头读本模块的 sessions 并往里注入 →
// 用注册回调而不是互相 import（避免循环依赖）。
registerPeerSink({
  localSessions: () =>
    [...sessions.values()].filter((s) => s.id).map((s) => ({
      sessionId: s.id,
      name: s.peerName || peerNameFor(s.cwd),
      cwd: s.cwd,
      busy: s.status === 'running' || s.status === 'waiting-permission',
      bypass: s.bypass,
      entrypoint: 'sdk-ts'
    })),
  injectLocal: (sessionId, payload) => {
    const s = sessions.get(sessionId)
    if (!s) return '未送达：目标会话已关闭'
    return injectRelay(s, payload, peerDeps)
  }
})
