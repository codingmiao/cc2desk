// 流式输入泵 + 流组装器（从 claude.ts 抽出）：纯代码，零运行时依赖
// （SDKUserMessage 是 type-only import，编译期擦除）。本地内置会话与远端 daemon
// （cc2desk-serve）共享同一份源码。见 DESIGN-REMOTE.md §3.3。
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { promises as fsPromises } from 'fs'

// ---- 流式输入泵：统一"首条 + 后续"两条路径 ----
// promise 队列实现 AsyncIterable<SDKUserMessage>：有数据吐数据，无数据挂起等 push。
// query({ prompt: pump }) 让 SDK 把它当输入流读；kill 时 end() 让迭代自然结束。
export class InputPump implements AsyncIterable<SDKUserMessage> {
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
        const m = this.queue.shift()!
        yield m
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
export class StreamAssembler {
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

// ---- 回合结束但 CLI 那边还排着消息：保持 running ----
// 一条消息在一个回合进行中被 push 进泵：SDK 立刻把它转发给 CLI，CLI 自己排队（jsonl 里的
// queue-operation enqueue）。之后它有两种去向，SDK 流上都看不出来（cc2desk E2E 实测）：
//   a) 回合收尾前被 CLI"吸收"：下一次 API 请求里塞一句"The user sent a new message while
//      you were working"，jsonl 记 queue-operation remove reason=absorbed_mid_turn，流上没有任何
//      消息；
//   b) 一直排到本回合结束：result 之后 CLI 拿队首开新回合，流上只出现新回合的输出
//      （CLI 不会回放注入的提示）。
// result 到达时泵队列早已是空的，"还有没有排着的"只能自己数（noteQueued 在 push 时记下正文）。
// b 情况下这时报 idle 是错的：视图亮不出
// "停止"、渲染层以为空闲而下一回合在"空闲"状态下跑（beta 的回执落在 alpha 收尾的瞬间）。
// 做法：result 时若还有记着的 → 保持 running，读一次 jsonl 尾部把 a) 的销掉（经 onAbsorbed 报给
// 调用方）；销空了立刻按 idle 收尾，否则保持到新回合的第一条输出到达（queuedTurnStarted =
// 队首开跑了），最多等 10s（被中断丢掉等，别卡成永久忙）。
// 本地 claude.ts 与远端 daemon 共用这一份。

export interface QueuedHoldHost {
  status: string
  queued: string[] // 回合进行中 push 进泵、去向还没确定的消息正文（旧 → 新）
  queuedTimer?: ReturnType<typeof setTimeout>
  queuedHold?: boolean // 本回合的 result 到了、还排着消息：在等 CLI 拿队首开新回合
}
// 回合进行中（含等权限）
export function turnActive(s: QueuedHoldHost): boolean {
  return s.status === 'running' || s.status === 'waiting-permission'
}
// 往泵里 push 一条消息之前调：回合进行中 → 记一笔"CLI 那边排着一条"
export function noteQueued(s: QueuedHoldHost, text: string): void {
  if (!turnActive(s)) {
    // 空闲时 push：上一个回合已经收尾，记着的都是被中断丢掉之类的陈账
    s.queued = []
    return
  }
  ;(s.queued ??= []).push(text)
}
// SDK user 消息里带 tool_result 块 = 工具结果回灌，不是一条提示
export function isToolResultOnly(msg: { message?: { content?: unknown } }): boolean {
  const c = msg.message?.content
  return Array.isArray(c) && c.some((b: any) => b?.type === 'tool_result')
}
function promptText(msg: { message?: { content?: unknown } }): string {
  const c = msg.message?.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((b: any) => (typeof b?.text === 'string' ? b.text : '')).join('')
  return ''
}
function samePrompt(a: string, b: string): boolean {
  return a === b || (!!a && !!b && a.length > 20 && b.length > 20 && (b.includes(a.slice(0, 80)) || a.includes(b.slice(0, 80))))
}
// SDK user 消息（不是 tool_result）的正文对得上某条记着的 = 那条开了新回合，销掉它。
// 现在的 CLI 不在流上回放注入的提示，这里实际不会被触发；留着是防旧版 / 别的入口回放。
export function onPromptStarted(s: QueuedHoldHost, msg: { message?: { content?: unknown } }): void {
  if (!s.queued || s.queued.length === 0) return
  const text = promptText(msg)
  const i = s.queued.findIndex((q) => samePrompt(q, text))
  if (i >= 0) s.queued.splice(i, 1)
}
interface QueueOp {
  type: 'queue-operation'
  operation?: string
  reason?: string
  content?: string
  timestamp?: string
}
async function absorbedPrompts(jsonl: string, sinceMs: number): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (!jsonl) return out
  let text = ''
  try {
    const fh = await fsPromises.open(jsonl, 'r')
    try {
      const st = await fh.stat()
      const start = Math.max(0, st.size - 512 * 1024)
      const buf = Buffer.alloc(Math.min(512 * 1024, st.size))
      const { bytesRead } = await fh.read(buf, 0, buf.length, start)
      text = buf.toString('utf8', 0, bytesRead)
      if (start > 0) text = text.slice(text.indexOf('\n') + 1)
    } finally {
      await fh.close()
    }
  } catch {
    return out
  }
  for (const line of text.split('\n')) {
    if (!line.includes('queue-operation')) continue
    let e: QueueOp
    try {
      e = JSON.parse(line) as QueueOp
    } catch {
      continue
    }
    if (e.type !== 'queue-operation' || e.operation !== 'remove' || e.reason !== 'absorbed_mid_turn' || typeof e.content !== 'string') continue
    const ts = e.timestamp ? Date.parse(e.timestamp) : 0
    if (ts && ts < sinceMs) continue
    out.set(e.content, (out.get(e.content) ?? 0) + 1)
  }
  return out
}
// result 到达时调。返回 true = 已保持 running（调用方不要再报 idle）。
// jsonl：本会话 jsonl 路径（读 queue-operation 用；没有就只能等超时）。
// onAbsorbed：被 CLI 吸收掉的每条消息的正文（外部接口靠它给对应的请求收尾）。
export function holdIfQueued(
  s: QueuedHoldHost,
  jsonl: string,
  isCurrent: () => boolean,
  finish: () => void,
  onAbsorbed?: (text: string) => void
): boolean {
  if (!s.queued || s.queued.length === 0 || s.status !== 'running') return false
  if (s.queuedTimer) clearTimeout(s.queuedTimer)
  const settle = (): void => {
    if (s.queuedTimer) {
      clearTimeout(s.queuedTimer)
      s.queuedTimer = undefined
    }
    s.queuedHold = false
    if (s.status === 'running' && isCurrent()) {
      s.queued = []
      finish()
    }
  }
  const since = Date.now() - 120000
  s.queuedHold = true
  s.queuedTimer = setTimeout(settle, 10000)
  void absorbedPrompts(jsonl, since).then((absorbed) => {
    // 读 jsonl 可能比新回合开场还慢：那时 timer 已被 queuedTurnStarted 清掉，剩下的照样销，只是不再收尾
    if (!s.queued) return
    for (const [text, n] of absorbed) {
      for (let k = 0; k < n; k++) {
        const i = s.queued.findIndex((q) => samePrompt(q, text))
        if (i < 0) break
        onAbsorbed?.(s.queued[i])
        s.queued.splice(i, 1)
      }
    }
    if (s.queued.length === 0 && s.queuedTimer) settle()
  })
  return true
}
// 保持 running 期间新回合的第一条输出到了 = CLI 拿队首开了新回合：解除保持，队首出队。
// 和 wakeIfIdle 配对着调（它管"显示空闲却被叫起来"，这个管"排队的消息开跑"）。
export function queuedTurnStarted(s: QueuedHoldHost): void {
  if (!s.queuedHold) return
  s.queuedHold = false
  if (s.queuedTimer) {
    clearTimeout(s.queuedTimer)
    s.queuedTimer = undefined
  }
  if (s.queued) s.queued.shift()
}
export function releaseQueuedHold(s: QueuedHoldHost): void {
  s.queuedHold = false
  if (s.queuedTimer) {
    clearTimeout(s.queuedTimer)
    s.queuedTimer = undefined
  }
}
