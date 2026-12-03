// 事件归一化纯函数（从 storage.ts 抽出）：jsonl 事件 / SDK 实时消息 → ChatMessage[]。
// 纯代码、零依赖（只 import 共享类型）——cc2desk 主进程与远端 daemon（cc2desk-serve）
// 共享同一份源码，保证 live 与历史回放、本地与远端的归一化行为永不漂移。
// 见 DESIGN-REMOTE.md §3.3。
import type { ChatMessage, TurnMetrics } from '../../shared/types'
import { isPeerInboundText, parsePeerInbound, peerBubble } from '../../shared/peers'
import { collabNoticeBody } from '../../shared/collab'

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

// 压缩/续接后 CLI 自己写进 jsonl 的 user 条目（"This session is being continued from a previous…"）：
// role 是 user，但不是人打的。渲染成"上下文续接摘要"折叠块（不是"你"气泡），也不进 ↑ 历史、不当标题。
export function isCompactSummary(ev: any): boolean {
  return !!ev && ev.isCompactSummary === true
}

// 程序写进 user 角色里的文本前缀：系统提醒、后台任务通知、队友消息、本地命令回显。
// 实测本地 180 个会话文件：isMeta 的占大头（系统提醒 / 本地命令输出），非 meta 的有
// <command-name> 包装、<task-notification>（带 origin.kind = task-notification）、[Request interrupted…]。
const INJECTED_USER_TEXT = /^\s*<(system-reminder|task-notification|teammate-message|local-command-)/

// user 文本块里包着的跨会话消息（<cross-session-message> 或整条官方包装）→ 解析；
// 不是 → null。多块时逐块看（包装文本通常独占一块）。
export function peerFromContent(c: unknown): { p: ReturnType<typeof parsePeerInbound>; text: string } | null {
  const texts: unknown[] = typeof c === 'string' ? [c] : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text) : []
  for (const t of texts) {
    if (typeof t !== 'string') continue
    if (isPeerInboundText(t)) return { p: parsePeerInbound(t), text: t }
  }
  return null
}

// 从一条 user 事件取"用户亲手敲的输入"，用于 ↑ 历史。不是人敲的 → undefined：
//   - isMeta / isCompactSummary / origin.kind ≠ human / 跨会话消息（turnOrigin peer 或官方包装）
//   - 文本以程序注入的标记开头（多块时取第一块人写的，其余通常是附带的 <system-reminder>）
//   - 中断标记
//   - 内置斜杠命令被展开成 <command-name>…</command-name> 包装 → 还原成他敲的那一行（"/model opus"）
export function typedUserInput(ev: any): string | undefined {
  if (!ev || ev.type !== 'user') return undefined
  if (ev.isMeta || isCompactSummary(ev) || ev.turnOrigin === 'peer') return undefined
  if (ev.origin && ev.origin.kind !== 'human') return undefined
  const c = ev.message?.content
  let text: string | undefined
  if (typeof c === 'string') {
    text = c
  } else if (Array.isArray(c)) {
    for (const b of c) {
      if (b?.type !== 'text' || typeof b.text !== 'string') continue
      if (INJECTED_USER_TEXT.test(b.text) || isInterruptMarker(b.text)) continue
      text = b.text
      break
    }
  }
  if (text === undefined || isInterruptMarker(text)) return undefined
  if (isPeerInboundText(text)) return undefined
  if (collabNoticeBody(text)) return undefined
  const cmd = text.match(/^\s*<command-name>([\s\S]*?)<\/command-name>/)
  if (cmd) {
    const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/)
    const name = cmd[1].trim()
    const rest = args ? args[1].trim() : ''
    return rest ? `${name} ${rest}` : name || undefined
  }
  if (INJECTED_USER_TEXT.test(text)) return undefined
  return text.trim() || undefined
}

// system/api_retry → 界面的"后端报错，正在重试"提示（两条引擎共用）。不是 api_retry → null。
export function retryNotice(ev: any): {
  attempt: number
  maxRetries: number
  delayMs: number
  status?: number
  message: string
} | null {
  if (ev?.type !== 'system' || ev.subtype !== 'api_retry') return null
  let message = typeof ev.error === 'string' ? ev.error : ''
  if (!message && ev.error && typeof ev.error === 'object') {
    try {
      message = String((ev.error as { message?: unknown }).message ?? JSON.stringify(ev.error))
    } catch {
      message = ''
    }
  }
  return {
    attempt: Number(ev.attempt) || 0,
    maxRetries: Number(ev.max_retries) || 0,
    delayMs: Number(ev.retry_delay_ms) || 0,
    status: typeof ev.error_status === 'number' ? ev.error_status : undefined,
    message: message.replace(/\s+/g, ' ').trim().slice(0, 300)
  }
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
      const compact = isCompactSummary(ev) ? true : undefined
      const notice = (t: unknown) => (typeof t === 'string' && /^\s*<task-notification>/.test(t) ? true : undefined)
      // 别的会话发来的跨会话消息（原生入站 turnOrigin:peer / cc2desk 中继）：画成"来自 X"气泡，
      // 只显示内层正文。hostLabel 在历史里不可知 → 空（渲染层显示"本机"）。
      // 中继消息 turnOrigin 是 "sdk"（CLI 忽略 isMeta），靠官方包装前缀识别。
      const peer = peerFromContent(c)
      if (peer && peer.p) return [peerBubble(peer.p, '', `peer:${uid}`, ts)]
      // cc2desk 自己发的协作组配置通知（纯文本、带前缀；见 shared/collab.ts）：画成"来自 cc2desk"气泡
      const noticeText = typeof c === 'string' ? c : Array.isArray(c) ? String((c.find((b: any) => b?.type === 'text') || {}).text ?? '') : ''
      const noticeBody = collabNoticeBody(noticeText)
      if (noticeBody) return [peerBubble({ from: 'cc2desk', fromName: 'cc2desk', body: noticeBody }, '', `notice:${uid}`, ts)]
      if (typeof c === 'string') {
        return [{ id: uid, kind: 'user', text: c, timestamp: ts, interrupted: isInterruptMarker(c) ? true : undefined, compactSummary: compact, taskNotice: notice(c) }]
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
              interrupted: isInterruptMarker(b.text) ? true : undefined,
              compactSummary: compact,
              taskNotice: notice(b.text)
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
      // CLI 自己合成的消息（model = "<synthetic>"）分两类：
      //   1) API 报错（isApiErrorMessage / "API Error: …" / "Not logged in …"）：模型后端 500、
      //      连接被拒、并发上限、未登录等。以前和占位一起被丢掉 → 界面上什么都看不到，
      //      用户只觉得"没反应"。保留成 apiError 卡（红色，不画成 Claude 气泡）。
      //   2) 占位（"No response requested."）：那一轮被中断（点停止 / 权限挂起时掉线）后补的，
      //      不是模型说的话 → 丢弃。"已停止"细线已由 [Request interrupted…] 标记表达。
      // 报错标记的字段名两条路径不一样：SDK 实时流是下划线（is_api_error_message，实测 2026-12-03），
      // CLI 落盘 jsonl 时才转成驼峰（isApiErrorMessage）。只认驼峰 → 历史能显示、实时那一条被当成占位丢掉。
      const flagged = ev.isApiErrorMessage === true || ev.is_api_error_message === true
      if (ev.message?.model === '<synthetic>' || flagged) {
        const texts = c.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => String(b.text))
        const apiErr = texts.find((t) => flagged || /^API Error:/.test(t) || /^Not logged in/.test(t))
        if (!apiErr) return []
        return [{ id: `${uid}-apierr`, kind: 'assistant', text: apiErr, timestamp: ts, apiError: true }]
      }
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
          // 后端报错时 SDK 给的 result 是 subtype "success" + is_error true（实测）：
          // 不标的话这一轮画成"✓ 完成"。
          isError: ev.is_error === true ? true : undefined,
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
