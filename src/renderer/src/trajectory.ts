// P3 轨迹视图：把整个会话的 messages 投影成"按轮分组的时间线"。
// 一轮 = user → [assistant/tool]* → result（与 roundChanges 的轮边界一致）。
// 数据源是 ChatMessage（live 与历史同构），零新增 IPC。
import type { ChatMessage, ToolInfo, TrajRound, TrajTool, Trajectory } from '../../shared/types'
import { resultText } from './merge'

// 单行摘要（折叠态显示）：取最可能有信息量的字段，都没有就 JSON 截断。
function summaryOf(t: ToolInfo): string {
  const inp = t.input as Record<string, unknown> | undefined
  const pick = (k: string): string | undefined => {
    const v = inp?.[k]
    return typeof v === 'string' && v ? v : undefined
  }
  const line =
    pick('command') ??
    pick('file_path') ??
    pick('path') ??
    pick('url') ??
    pick('pattern') ??
    pick('query') ??
    pick('description') ??
    pick('prompt')
  if (line) return line
  try {
    const s = JSON.stringify(t.input ?? {})
    return s.length > 80 ? s.slice(0, 80) + '…' : s
  } catch {
    return ''
  }
}

// 结果首行截断（折叠态）：取前 120 字符，多行压成一行。
function snippetOf(result: unknown): string {
  const full = resultText(result)
  if (!full) return ''
  const oneLine = full.replace(/\s+/g, ' ').trim()
  return oneLine.length > 120 ? oneLine.slice(0, 120) + '…' : oneLine
}

function toTrajTool(t: ToolInfo): TrajTool {
  const full = resultText(t.result)
  return {
    name: t.name,
    summary: summaryOf(t),
    state: t.state ?? 'running',
    isError: !!t.isError,
    resultSnippet: snippetOf(t.result),
    resultFull: full
  }
}

// 把 messages 投影成按轮分组的轨迹。无 user 消息（空会话）→ 空 rounds。
export function buildTrajectory(messages: ChatMessage[]): Trajectory {
  const rounds: TrajRound[] = []
  let cur: TrajRound | null = null
  let totalTools = 0
  let totalDurationMs = 0
  for (const m of messages) {
    if (m.kind === 'user') {
      cur = { index: rounds.length + 1, userText: m.text ?? '', tools: [], metrics: undefined }
      rounds.push(cur)
    } else if (m.kind === 'tool' && m.tool && cur) {
      cur.tools.push(toTrajTool(m.tool))
      totalTools++
    } else if (m.kind === 'result' && cur) {
      cur.metrics = m.metrics
      if (m.metrics) totalDurationMs += m.metrics.durationMs
    }
  }
  return { rounds, totalTools, totalDurationMs }
}
