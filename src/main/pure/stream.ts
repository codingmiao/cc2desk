// 流式输入泵 + 流组装器（从 claude.ts 抽出）：纯代码，零运行时依赖
// （SDKUserMessage 是 type-only import，编译期擦除）。本地内置会话与远端 daemon
// （cc2desk-serve）共享同一份源码。见 DESIGN-REMOTE.md §3.3。
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'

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
