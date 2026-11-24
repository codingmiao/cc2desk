// 内置模式引擎：用 @anthropic-ai/claude-agent-sdk 的 query() 驱动 claude。
// 只服务 Windows 会话（WSL/SSH 的内置已砍掉，终端模式不经过本模块）。
//
// 与旧版（spawn claude --input-format stream-json）的区别：
//   - 权限请求从"CLI 在 stdin 上干等"变成进程内回调 canUseTool → 弹权限卡片；
//   - 多轮输入走流式输入泵 InputPump（AsyncIterable<SDKUserMessage>）；
//   - 状态机由消息流显式驱动（applyStreamEvent），不再靠 HTTP 钩子。
// 公共 API 签名与旧版一致（index.ts 调用点零改动）：
//   startSession / startSessionIdle / sendUserMessage / stopSession /
//   killSession / isLive / liveSessionIds / stopAllSessions
// 新增：pendingResolver（permRespond 用）、isRunning（退出警告用）。
import { parseEvent, computeTurnMetrics } from './storage'
import { extractSettingsArg, applyStreamEvent } from './hooks'
import type {
  BgTask,
  ContextUsage,
  LiveEvent,
  SessionSettings,
  SessionStatus,
  StartSessionOpts,
  PermissionRequest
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

// ---- 流式输入泵：统一"首条 + 后续"两条路径 ----
// promise 队列实现 AsyncIterable<SDKUserMessage>：有数据吐数据，无数据挂起等 push。
// query({ prompt: pump }) 让 SDK 把它当输入流读；kill 时 end() 让迭代自然结束。
class InputPump implements AsyncIterable<SDKUserMessage> {
  private queue: SDKUserMessage[] = []
  private notify: (() => void) | null = null
  private ended = false
  private err: Error | null = null

  push(msg: SDKUserMessage): void {
    if (this.ended) return
    this.queue.push(msg)
    if (this.notify) {
      const n = this.notify
      this.notify = null
      n()
    }
  }

  end(err?: Error): void {
    if (this.ended) return
    this.ended = true
    this.err = err ?? null
    if (this.notify) {
      const n = this.notify
      this.notify = null
      n()
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    for (;;) {
      while (this.queue.length > 0) {
        yield this.queue.shift()!
      }
      if (this.ended) {
        if (this.err) throw this.err
        return
      }
      await new Promise<void>((resolve) => {
        this.notify = resolve
      })
    }
  }
}

// ---- 流组装器（P2B①）：把 stream_event 的裸 Messages API 流事件攒成节流后的 partial ----
// SDK 开了 includePartialMessages:true，每条 stream_event 带一个 BetaRawMessageStreamEvent：
//   content_block_start / content_block_delta(text_delta|thinking_delta|input_json_delta) /
//   content_block_stop / message_start / message_delta / message_stop。
// 我们只关心 text_delta / thinking_delta（input_json_delta 忽略，工具卡等完整 tool_use 帧）。
// 节流：距上次 emit ≥ 60ms 或缓冲新增 ≥ 64 字符才 emit 一次（IPC 不逐 delta 发）。
// parent_tool_use_id === null → 主循环（emit partial）；非空 → 子代理内流（emit subagent-delta）。
// 完整 assistant 消息到达时 reset()，渲染层用真实消息替换流式气泡。
interface StreamBlock {
  type: 'text' | 'thinking'
  buf: string
}
class StreamAssembler {
  private blocks = new Map<number, StreamBlock>()
  private lastEmit = 0
  private lastLen = 0
  // 处理一条 stream_event 帧；返回要 emit 的增量（null = 本次不 emit）
  onEvent(ev: any, parentToolUseId: string | null): { text?: string; thinking?: string } | null {
    const e = ev?.event
    if (!e) return null
    if (e.type === 'content_block_start') {
      const b = e.content_block
      if (b?.type === 'text' || b?.type === 'thinking') {
        this.blocks.set(e.index, { type: b.type, buf: '' })
      }
      // tool_use 块忽略
      return null
    }
    if (e.type === 'content_block_delta') {
      const blk = this.blocks.get(e.index)
      if (!blk) return null
      if (e.delta?.type === 'text_delta' && typeof e.delta.text === 'string') {
        blk.buf += e.delta.text
      } else if (e.delta?.type === 'thinking_delta' && typeof e.delta.thinking === 'string') {
        blk.buf += e.delta.thinking
      } else {
        return null // input_json_delta 等
      }
      const total = this.totalLen()
      const sinceEmit = total - this.lastLen
      const now = Date.now()
      if (now - this.lastEmit < 60 && sinceEmit < 64) return null
      this.lastEmit = now
      this.lastLen = total
      const out: { text?: string; thinking?: string } = {}
      for (const b of this.blocks.values()) {
        if (b.type === 'text' && b.buf) out.text = b.buf
        if (b.type === 'thinking' && b.buf) out.thinking = b.buf
      }
      return out.text || out.thinking ? out : null
    }
    if (e.type === 'message_stop' || e.type === 'message_delta') {
      // 消息结束：flush 剩余缓冲（避免最后一段被节流吞掉）
      const out: { text?: string; thinking?: string } = {}
      for (const b of this.blocks.values()) {
        if (b.type === 'text' && b.buf) out.text = b.buf
        if (b.type === 'thinking' && b.buf) out.thinking = b.buf
      }
      this.reset()
      return out.text || out.thinking ? out : null
    }
    return null
  }
  private totalLen(): number {
    let n = 0
    for (const b of this.blocks.values()) n += b.buf.length
    return n
  }
  reset(): void {
    this.blocks.clear()
    this.lastEmit = 0
    this.lastLen = 0
  }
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
  supportedCommands?: SlashCommand[] // P3 斜杠菜单：首次 supportedCommands() 后缓存（失败/慢 → UI 回退内置列表）
  settings?: { model: string; permissionMode: string; effort: string | null } // init 回填，切换后更新
  prevApiMs?: number // 上一条 result 的累计 duration_api_ms（做差得单轮 API 时间）
  retriesSinceResult: number // 两条 result 之间的 api_retry 次数
  // P2.4 priming：idle 起进程后推一条本地 /model 命令（零 API 成本、不落 jsonl）触发 init，
  // 让状态栏三切换器/用量环打开即显示。priming 轮的输出在 runMessageLoop 里整体吞掉。
  priming?: boolean
  primingTimer?: ReturnType<typeof setTimeout>
  // P2B①：流组装器（stream_event → 节流 partial / subagent-delta）
  stream?: StreamAssembler
  // P2B③：进行中的子代理（Agent/Task）toolUseId 集合；其 tool_result 到达 → emit subagent-end
  agentToolUseIds?: Set<string>
}

const sessions = new Map<string, LiveSession>()
// init 还没回填 id、尚未注册进 sessions 的会话（新会话 priming 中）——退出时兜底杀
const pendingSessions = new Set<LiveSession>()

export function liveSessionIds(): Set<string> {
  return new Set(sessions.keys())
}

export function isLive(sessionId: string): boolean {
  return sessions.has(sessionId)
}

// 退出警告用：内置会话是否"在跑"（running / 等权限）。
export function isRunning(sessionId: string): boolean {
  const s = sessions.get(sessionId)
  return !!s && (s.status === 'running' || s.status === 'waiting-permission')
}

function setStatus(s: LiveSession, status: SessionStatus): void {
  s.status = status
  s.emit({ type: 'status', sessionId: s.id, status })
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
      supportedCommands: projectCommands(s.supportedCommands)
    }
  })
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
  if (!s || !s.settings) return null
  if (!s.supportedModels) await fetchSupportedModels(s)
  if (!s.supportedCommands) await fetchSupportedCommands(s)
  return {
    ...s.settings,
    supportedModels: projectModels(s.supportedModels),
    supportedCommands: projectCommands(s.supportedCommands)
  }
}

// 三个切换 API：SDK 调用成功后才更新本地 settings 并下发；
// reject（如 applyFlagSettings 拒绝非法值）→ 向上抛，settings 不更新（UI 下拉回弹）。
export async function setSessionModel(sessionId: string, model: string): Promise<void> {
  const s = sessions.get(sessionId)
  if (!s?.q || !s.settings) throw new Error('会话不在线')
  await s.q.setModel(model)
  s.settings.model = model
  emitSettings(s)
}

export async function setSessionPermissionMode(sessionId: string, mode: string): Promise<void> {
  const s = sessions.get(sessionId)
  if (!s?.q || !s.settings) throw new Error('会话不在线')
  await s.q.setPermissionMode(mode as Parameters<Query['setPermissionMode']>[0])
  s.settings.permissionMode = mode
  emitSettings(s)
}

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

export async function setSessionEffort(sessionId: string, effort: string | null): Promise<void> {
  const s = sessions.get(sessionId)
  if (!s?.q || !s.settings) throw new Error('会话不在线')
  if (effort !== null && !(EFFORT_LEVELS as readonly string[]).includes(effort)) {
    throw new Error(`非法思考强度：${effort}`)
  }
  // applyFlagSettings 浅合并；effortLevel: null = 恢复默认
  await s.q.applyFlagSettings({ effortLevel: effort as (typeof EFFORT_LEVELS)[number] | null })
  s.settings.effort = effort
  emitSettings(s)
}

// P3 后台任务面板：停掉某个后台任务。SDK 的 stopTask(taskId) 是进程内控制，
// 不杀会话进程（绿点不闪）。任务被停后 SDK 会发 background_tasks_changed（REPLACE）
// 把它从列表移除 → 面板自动更新，无需本地维护任务态。
export async function stopBackgroundTask(sessionId: string, taskId: string): Promise<void> {
  const s = sessions.get(sessionId)
  if (!s?.q) throw new Error('会话不在线')
  await s.q.stopTask(taskId)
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

// ---- opts → SDK Options ----
// 映射（见 DESIGN-DETAIL §2.2）：
//   cwd → cwd；resumeId → resume；settingsPath → extraArgs['settings']（用户文件原样，
//   不合并 cc2desk 钩子——内置会话状态机由消息流驱动，注入钩子会双驱动）；
//   extraArgs string[] → Record（'--foo'→'foo'，值跟在后）；
//   fullPermissions → permissionMode:'bypassPermissions' + allowDangerouslySkipPermissions
//   （此时 canUseTool 不会被调）；固定 includePartialMessages:true + canUseTool。
// 注意：prompt 不在 Options 里，是 query() 的顶层参数（见 startSession）。
function buildSdkOptions(opts: StartSessionOpts, canUseTool: CanUseTool): Options {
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
  if (settingsPath) extra['settings'] = settingsPath

  const o: Options = {
    cwd: opts.cwd,
    includePartialMessages: true,
    canUseTool,
    extraArgs: extra
  }
  if (opts.resumeId) o.resume = opts.resumeId
  // Side Chat 带上下文分叉：resume = forkFrom 且 forkSession → 新 sessionId，原会话不动
  if (opts.forkFrom) {
    o.resume = opts.forkFrom
    o.forkSession = true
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
        if (sid && !s.id) {
          // 新会话：init 带回真实 session_id，回填 + 注册
          s.id = sid
          sessions.set(s.id, s)
          pendingSessions.delete(s)
        }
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
        emitSettings(s)
        void fetchSupportedModels(s)
        void fetchSupportedCommands(s)
        continue
      }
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
        const metrics = computeTurnMetrics(msg, s.retriesSinceResult, s.prevApiMs)
        if (metrics) {
          for (let i = msgs.length - 1; i >= 0; i--) {
            if (msgs[i].kind === 'result') {
              msgs[i].metrics = metrics
              break
            }
          }
        }
        if (typeof (msg as { duration_api_ms?: unknown }).duration_api_ms === 'number') {
          s.prevApiMs = (msg as { duration_api_ms: number }).duration_api_ms
        }
        s.retriesSinceResult = 0
      } else if (msg.type === 'system' && (msg as { subtype?: unknown }).subtype === 'api_retry') {
        s.retriesSinceResult++
      }
      for (const m of msgs) s.emit({ type: 'event', sessionId: s.id, event: m })
      // 状态机驱动点（§3.3）
      if (msg.type === 'assistant') {
        const c = (msg as { message?: { content?: unknown[] } }).message?.content
        if (Array.isArray(c) && c.some((b) => (b as { type?: string })?.type === 'tool_use')) {
          applyStreamEvent(s.id, 'PreToolUse')
        }
      } else if (msg.type === 'result') {
        applyStreamEvent(s.id, 'Stop')
        setStatus(s, 'idle')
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

// ---- 启动会话并发出第一条消息，等 system/init 拿到真实 session_id 后 resolve ----
// host 兜底：非 windows → 立即 emit error + reject（UI 已挡，这是双保险）。
export function startSession(
  opts: StartSessionOpts,
  firstMessage: string,
  emit: (e: LiveEvent) => void
): Promise<string> {
  return new Promise<string>(async (resolve, reject) => {
    if (opts.host !== 'windows') {
      emit({ type: 'error', sessionId: opts.resumeId ?? 'pending', message: 'WSL/SSH 会话只提供终端模式' })
      reject(new Error('WSL/SSH 会话只提供终端模式'))
      return
    }
    let sdkMod: typeof import('@anthropic-ai/claude-agent-sdk')
    try {
      sdkMod = await loadSdk()
    } catch (e) {
      emit({ type: 'error', sessionId: 'pending', message: `SDK 加载失败：${e instanceof Error ? e.message : String(e)}` })
      reject(e instanceof Error ? e : new Error(String(e)))
      return
    }
    const pump = new InputPump()
    const s: LiveSession = {
      id: '',
      status: 'running',
      emit,
      pump,
      pendingPerms: new Map(),
      retriesSinceResult: 0
    }
    const canUseTool = makeCanUseTool(s)
    const options = buildSdkOptions(opts, canUseTool)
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
    emit({ type: 'error', sessionId: opts.resumeId ?? 'pending', message: 'WSL/SSH 会话只提供终端模式' })
    return Promise.reject(new Error('WSL/SSH 会话只提供终端模式'))
  }
  return new Promise<string>((resolve, reject) => {
    void (async () => {
      let sdkMod: typeof import('@anthropic-ai/claude-agent-sdk')
      try {
        sdkMod = await loadSdk()
      } catch (e) {
        emit({ type: 'error', sessionId: opts.resumeId ?? 'pending', message: `SDK 加载失败：${e instanceof Error ? e.message : String(e)}` })
        reject(e instanceof Error ? e : new Error(String(e)))
        return
      }
      const pump = new InputPump()
      const s: LiveSession = {
        id: opts.resumeId ?? '',
        status: 'idle',
        emit,
        pump,
        pendingPerms: new Map(),
        retriesSinceResult: 0,
        priming: true
      }
      // 兜底：priming result 10s 内没来（CLI 异常）就解除吞消息状态，后续消息照常下发
      s.primingTimer = setTimeout(() => {
        s.priming = false
      }, 10000)
      const canUseTool = makeCanUseTool(s)
      const options = buildSdkOptions(opts, canUseTool)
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
      // priming：本地 /model 命令（CLI 本地回复，不产生 API 调用）→ 触发 init
      pump.push({ type: 'user', message: { role: 'user', content: '/model' }, parent_tool_use_id: null })
      // resume：id 已知，立即 resolve（不等 priming；priming init 只是补 settings）
      if (opts.resumeId) resolve(opts.resumeId)
      // 新会话：init 回填真实 id 后 resolve（runMessageLoop 的 resolveId）
      void runMessageLoop(s, resolve, reject)
    })()
  })
}

// ---- 发送一条 user 消息 ----
export function sendUserMessage(sessionId: string, text: string): void {
  const s = sessions.get(sessionId)
  if (!s) return
  if (s.status === 'idle' || s.status === 'running') setStatus(s, 'running')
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
  if (!s) return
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
  if (!s) return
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
}
