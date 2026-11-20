// 把 parseEvent 产出的扁平消息流合并成"工具卡片"：
// 一条 assistant 的 tool_use 和它后面那条 user 的 tool_result（靠 tool_use_id 配对）
// 合成一张卡片。历史（readHistory）和实时流（App 的 onEvent）都走这里，保证一致。
import type { ChatMessage, ToolState } from '../../shared/types'

// 从 tool_result 的 content 里抽出纯文本（content 可能是 string，也可能是 block 数组）
export function resultText(result: unknown): string {
  if (result == null) return ''
  if (typeof result === 'string') return result
  if (Array.isArray(result)) {
    return result
      .map((b: any) => (typeof b === 'string' ? b : b?.text ?? ''))
      .join('')
  }
  return JSON.stringify(result)
}

// 由 isError 推导终态
function terminalState(isError: boolean | undefined): ToolState {
  return isError ? 'error' : 'ok'
}

// 合并：tool_use 卡片 + 后续 tool_result 卡片 → 一张带 state 的卡片
export function mergeMessages(msgs: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = []
  const byToolUseId = new Map<string, number>() // toolUseId → out 里的下标
  for (const m of msgs) {
    if (m.kind === 'tool' && m.tool?.name === 'tool_result') {
      // 这是 tool_result：找它配对的 tool_use 卡片
      const id = (m.tool as any).toolUseId as string | undefined
      const idx = id ? byToolUseId.get(id) : undefined
      if (idx != null) {
        const card = out[idx]
        card.tool = {
          ...card.tool!,
          result: m.tool!.result,
          isError: m.tool!.isError,
          state: terminalState(m.tool!.isError),
          // P2B③：结构化输出（Agent 的 AgentOutput / TodoWrite 等）在 tool_result 顶层，
          // 并进配对卡（子代理卡用它渲染完成报告 + 指标行）。
          structuredResult: m.tool!.structuredResult ?? card.tool!.structuredResult
        }
        continue // 不单独渲染 tool_result
      }
      // 没配对上（异常）：降级成一张独立卡片
      out.push({
        ...m,
        tool: {
          name: '工具结果',
          input: undefined,
          result: m.tool!.result,
          isError: m.tool!.isError,
          state: terminalState(m.tool!.isError)
        }
      })
      continue
    }
    if (m.kind === 'tool' && m.tool) {
      // tool_use：建卡片，state 先 running（结果还没到）
      const card: ChatMessage = {
        ...m,
        tool: { ...m.tool, state: m.tool.state ?? 'running' }
      }
      out.push(card)
      const id = m.tool.toolUseId
      if (id) byToolUseId.set(id, out.length - 1)
      continue
    }
    out.push(m)
  }
  return out
}
