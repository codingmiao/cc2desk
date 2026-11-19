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
import { parseEvent } from './storage'
import { extractSettingsArg, applyStreamEvent } from './hooks'
import type {
  LiveEvent,
  SessionStatus,
  StartSessionOpts,
  PermissionRequest
} from '../shared/types'
import type {
  Query,
  Options,
  SDKUserMessage,
  PermissionResult,
  CanUseTool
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

// ---- 会话句柄 ----
interface LiveSession {
  id: string // sessionId（system/init 回填后有效；startSessionIdle 用已知 resumeId 预注册）
  status: SessionStatus
  emit: (e: LiveEvent) => void
  q?: Query // query() 返回的异步生成器句柄（创建后赋值）
  pump: InputPump // 流式输入泵（多轮的载体）
  pendingPerms: Map<string, (r: PermissionResult) => void> // toolUseID → resolver
  models?: string[] // P2：supportedModels() 懒加载缓存
}

const sessions = new Map<string, LiveSession>()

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
  if (opts.fullPermissions) {
    o.permissionMode = 'bypassPermissions'
    o.allowDangerouslySkipPermissions = true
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
        }
        if (!settled) {
          settled = true
          if (timeout) clearTimeout(timeout)
          resolveId(s.id)
        }
        continue
      }
      // 其余消息：归一化 + 下发
      const msgs = parseEvent(msg)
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
      s.pendingPerms.set(o.toolUseID, resolve)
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
      pendingPerms: new Map()
    }
    const canUseTool = makeCanUseTool(s)
    const options = buildSdkOptions(opts, canUseTool)
    // 首条消息先入泵，query() 起进程后 SDK 会读到它 → 触发 init
    pump.push({ type: 'user', message: { role: 'user', content: firstMessage }, parent_tool_use_id: null })
    try {
      s.q = sdkMod.query({ prompt: pump, options })
    } catch (e) {
      emit({ type: 'error', sessionId: 'pending', message: e instanceof Error ? e.message : String(e) })
      reject(e instanceof Error ? e : new Error(String(e)))
      return
    }
    void runMessageLoop(s, resolve, reject)
  })
}

// ---- 点开即起：resume 已有会话但不发首条消息，让进程在后台待命 ----
// 与 startSession 的区别：pump 不 push（空泵挂着等首条），按已知 resumeId 预注册。
// 幂等：该 id 已活着就返回，不重复起。
export function startSessionIdle(opts: StartSessionOpts, emit: (e: LiveEvent) => void): void {
  if (!opts.resumeId) return
  if (sessions.has(opts.resumeId)) return
  if (opts.host !== 'windows') {
    emit({ type: 'error', sessionId: opts.resumeId, message: 'WSL/SSH 会话只提供终端模式' })
    return
  }
  void (async () => {
    let sdkMod: typeof import('@anthropic-ai/claude-agent-sdk')
    try {
      sdkMod = await loadSdk()
    } catch (e) {
      emit({ type: 'error', sessionId: opts.resumeId!, message: `SDK 加载失败：${e instanceof Error ? e.message : String(e)}` })
      return
    }
    const pump = new InputPump()
    const s: LiveSession = {
      id: opts.resumeId!,
      status: 'idle',
      emit,
      pump,
      pendingPerms: new Map()
    }
    const canUseTool = makeCanUseTool(s)
    const options = buildSdkOptions(opts, canUseTool)
    sessions.set(s.id, s)
    try {
      s.q = sdkMod.query({ prompt: pump, options })
    } catch (e) {
      sessions.delete(s.id)
      emit({ type: 'error', sessionId: s.id, message: e instanceof Error ? e.message : String(e) })
      return
    }
    // idle 不等 init resolve（没有首条消息）；init 来了 runMessageLoop 会确认 id。
    void runMessageLoop(s, () => {}, () => {})
  })()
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
export function stopSession(sessionId: string): void {
  const s = sessions.get(sessionId)
  if (!s) return
  void s.q?.interrupt().catch(() => {
    /* 进程已退出竞态，忽略 */
  })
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
}
