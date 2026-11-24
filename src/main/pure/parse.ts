// 事件归一化纯函数（从 storage.ts 抽出）：jsonl 事件 / SDK 实时消息 → ChatMessage[]。
// 纯代码、零依赖（只 import 共享类型）——cc2desk 主进程与远端 daemon（cc2desk-serve）
// 共享同一份源码，保证 live 与历史回放、本地与远端的归一化行为永不漂移。
// 见 DESIGN-REMOTE.md §3.3。
import type { ChatMessage, TurnMetrics } from '../../shared/types'

export function computeTurnMetrics(ev: any, retries: number, prevApiMs?: number): TurnMetrics | undefined {
  const u = ev.usage
  if (!u) return undefined
  const n = (k: string): number => (typeof u[k] === 'number' ? u[k] : 0)
  const inTokens = n('input_tokens')
  const outTokens = n('output_tokens')
  const cacheWrite = n('cache_creation_input_tokens')
  const cacheRead = n('cache_read_input_tokens')
  const denom = inTokens + cacheWrite + cacheRead
  const cacheHitRate = denom > 0 ? cacheRead / denom : null
  const ttftMs =
    typeof ev.ttft_stream_ms === 'number' ? ev.ttft_stream_ms : typeof ev.ttft_ms === 'number' ? ev.ttft_ms : null
  const durationMs = typeof ev.duration_ms === 'number' ? ev.duration_ms : 0
  // 累计 duration_api_ms 与上次做差得单轮 API 时间（首条无上次值时直接取）
  const rawApi = typeof ev.duration_api_ms === 'number' ? ev.duration_api_ms : 0
  const apiMs = prevApiMs != null ? Math.max(0, rawApi - prevApiMs) : rawApi
  // 生成段吞吐：分母 = 单轮 API 时间（累计 duration_api_ms 做差）− TTFT；
  // 差值不可用（≤0，如缺字段）时回落到单轮总耗时 − TTFT
  const genSec = (apiMs - (ttftMs ?? 0)) / 1000
  const genSecFallback = (durationMs - (ttftMs ?? 0)) / 1000
  const tps = genSec > 0 ? outTokens / genSec : genSecFallback > 0 ? outTokens / genSecFallback : null
  return {
    inTokens,
    outTokens,
    cacheWrite,
    cacheRead,
    cacheHitRate,
    durationMs,
    apiMs,
    ttftMs,
    tps,
    numTurns: typeof ev.num_turns === 'number' ? ev.num_turns : 0,
    retries
  }
}

// 本地命令的 user 包装（/model priming、其它本地斜杠命令）：CLI 把命令展开成
// <local-command-caveat>…</local-command-caveat> 与 <command-name>…</command-name> 两条
// user 消息落 jsonl。live 路径在 runMessageLoop 的 priming 分支整体吞掉（不 emit），但
// 历史回放（readHistory）会把它渲染成"你"气泡——用户没打这些字，纯干扰。这里识别并丢弃。
// 真实用户消息不会以这两个标记开头，故按前缀匹配安全。
export function isLocalCommandWrapper(c: unknown): boolean {
  if (typeof c === 'string') return c.startsWith('<local-command-caveat>') || c.startsWith('<command-name>')
  if (Array.isArray(c)) return c.some((b) => typeof b?.text === 'string' && (b.text.startsWith('<local-command-caveat>') || b.text.startsWith('<command-name>')))
  return false
}

// 用户点"停止"后 CLI 落的标记消息（render 成"已停止"细线，不是"你"气泡）
export function isInterruptMarker(c: unknown): boolean {
  return typeof c === 'string' && /^\[Request interrupted by user/.test(c)
}

// 把一条 jsonl 事件归一化成 0..n 条 ChatMessage（实时事件也复用这个）
export function parseEvent(ev: any): ChatMessage[] {
  if (!ev || typeof ev !== 'object') return []
  const ts = ev.timestamp ? Date.parse(ev.timestamp) : undefined
  const uid = ev.uuid ?? `x${Math.random().toString(36).slice(2)}`
  switch (ev.type) {
    case 'user': {
      const c = ev.message?.content
      // 本地命令包装（/model priming 等）：不渲染成"你"气泡
      if (isLocalCommandWrapper(c)) return []
      if (typeof c === 'string') {
        return [{ id: uid, kind: 'user', text: c, timestamp: ts, interrupted: isInterruptMarker(c) ? true : undefined }]
      }
      if (Array.isArray(c)) {
        const out: ChatMessage[] = []
        // 结构化输出（TodoWrite/Agent/Edit/Write 等）在 user 消息**顶层** tool_use_result
        // （SDKUserMessage 的顶层字段，与 message 平级），挂到 tool_result 块上，merge 时并进
        // 配对的 tool_use 卡（structuredResult）。三处兜底：
        //   - live SDK 消息：ev.tool_use_result（顶层，snake_case）
        //   - 历史 jsonl：ev.toolUseResult（顶层，camelCase —— CLI 落盘时转了驼峰）
        //   - 个别路径可能塞进 message 内：ev.message.tool_use_result
        const structured =
          ev.tool_use_result ??
          ev.toolUseResult ??
          (ev.message as { tool_use_result?: unknown } | undefined)?.tool_use_result
        for (const b of c) {
          if (b?.type === 'tool_result') {
            out.push({
              id: `${uid}-tr`,
              kind: 'tool',
              tool: {
                name: 'tool_result',
                input: undefined,
                result: b.content,
                isError: b.is_error,
                toolUseId: b.tool_use_id,
                structuredResult: structured
              },
              timestamp: ts
            })
          } else if (b?.type === 'text' && b.text) {
            out.push({
              id: `${uid}-t`,
              kind: 'user',
              text: String(b.text),
              timestamp: ts,
              interrupted: isInterruptMarker(b.text) ? true : undefined
            })
          }
        }
        return out
      }
      return []
    }
    case 'assistant': {
      const c = ev.message?.content
      if (!Array.isArray(c)) return []
      const out: ChatMessage[] = []
      for (const b of c) {
        if (b?.type === 'text' && b.text) {
          out.push({ id: `${uid}-t`, kind: 'assistant', text: b.text, timestamp: ts })
        } else if (b?.type === 'thinking') {
          // 思考块：redacted_thinking 无明文 → 占位；否则取 thinking 文本（折叠渲染）
          const t = typeof b.thinking === 'string' ? b.thinking : '[加密思考块]'
          out.push({ id: `${uid}-think`, kind: 'assistant', thinking: t, timestamp: ts })
        } else if (b?.type === 'tool_use') {
          // TodoWrite：input.todos 直接挂卡（历史/live 同构，卡渲染用）
          const todoList =
            b.name === 'TodoWrite' && Array.isArray((b.input as { todos?: unknown[] })?.todos)
              ? ((b.input as { todos: { content: string; status: string; activeForm?: string }[] }).todos.map(
                  (t) => ({
                    content: String(t.content ?? ''),
                    status: (t.status === 'in_progress' || t.status === 'completed' ? t.status : 'pending') as
                      | 'pending'
                      | 'in_progress'
                      | 'completed',
                    activeForm: t.activeForm
                  })
                ))
              : undefined
          out.push({
            id: `${uid}-${b.id}`,
            kind: 'tool',
            tool: { name: b.name, input: b.input, toolUseId: b.id },
            todoList,
            timestamp: ts
          })
        }
      }
      return out
    }
    case 'result': {
      return [
        {
          id: `r${Math.random().toString(36).slice(2)}`,
          kind: 'result',
          subtype: ev.subtype,
          interrupted: ev.interrupted === true ? true : undefined,
          cost: ev.total_cost_usd,
          usage: ev.usage,
          timestamp: ts
        }
      ]
    }
    default:
      return []
  }
}
