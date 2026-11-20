// P2C diff 卡：把 tool.structuredResult（Edit/Write 的结构化输出）投影成 DiffInfo。
// 数据源是 SDK 的 structuredPatch（带新旧行号的统一 diff 行），无需自己 diff 文件。
// live 与历史同构（structuredResult 由 parseEvent 透传，见 storage.ts）。
import type { DiffHunk, DiffInfo, RoundChange, SessionSummary, ToolInfo } from '../../shared/types'

// "查看全文" 的全文上限：超过就丢弃（防超大文件撑爆视图）
const MAX_FULL_TEXT = 256 * 1024

// 统计 '+' / '-' 行数（自算，不依赖 gitDiff）
function countLines(hunks: DiffHunk[]): { add: number; del: number } {
  let add = 0
  let del = 0
  for (const h of hunks) {
    for (const ln of h.lines) {
      if (ln.startsWith('+')) add++
      else if (ln.startsWith('-')) del++
    }
  }
  return { add, del }
}

// 从 tool.structuredResult 投影出 DiffInfo。
// 仅 Edit / Write 有；无 structuredResult（运行中/无结果）或无 patch → 返回 null 或空 hunks。
export function projectDiff(t: ToolInfo): DiffInfo | null {
  const sr = t.structuredResult as
    | { filePath?: string; type?: string; content?: string; structuredPatch?: unknown }
    | undefined
  if (!sr || typeof sr !== 'object') return null
  const filePath = typeof sr.filePath === 'string' ? sr.filePath : ''
  const raw = Array.isArray(sr.structuredPatch) ? sr.structuredPatch : []
  const hunks: DiffHunk[] = raw
    .filter((h): h is { oldStart?: number; oldLines?: number; newStart?: number; newLines?: number; lines: string[] } =>
      !!h && Array.isArray((h as { lines?: unknown }).lines)
    )
    .map((h) => ({
      oldStart: h.oldStart ?? 0,
      oldLines: h.oldLines ?? 0,
      newStart: h.newStart ?? 0,
      newLines: h.newLines ?? 0,
      lines: h.lines
    }))
  const { add, del } = countLines(hunks)

  if (t.name === 'Edit') {
    const inp = t.input as { new_string?: string } | undefined
    const fullNewText =
      typeof inp?.new_string === 'string' && inp.new_string.length <= MAX_FULL_TEXT ? inp.new_string : undefined
    return { kind: 'edit', filePath, hunks, additions: add, deletions: del, fullNewText }
  }
  if (t.name === 'Write') {
    const kind = sr.type === 'create' ? 'write-create' : 'write-update'
    const fullNewText = typeof sr.content === 'string' && sr.content.length <= MAX_FULL_TEXT ? sr.content : undefined
    // 新建文件：SDK 的 structuredPatch 为空（整文件都是新增，无"旧"侧可比），
    // 此时 +N 行 从 content 行数算（否则徽标会误显示 ＋0 行）。
    const additions =
      kind === 'write-create' && add === 0 && fullNewText ? fullNewText.split('\n').length : add
    return { kind, filePath, hunks, additions, deletions: del, fullNewText }
  }
  return null
}

// P3 变更摘要卡：聚合一轮内所有 Edit/Write 的 diff（按文件去重，保留最后一次改动）。
// 入参是"该轮"的 tool 消息（user→…→result 之间）；无 Edit/Write → 返回 null（不渲染卡）。
// 同文件多次编辑：以最后一次为准（structuredPatch 反映的是那次编辑，累计 +N −N 会重复计）。
export function aggregateRoundChanges(tools: ToolInfo[]): RoundChange | null {
  const byFile = new Map<string, DiffInfo>()
  let totalAdd = 0
  let totalDel = 0
  for (const t of tools) {
    if (t.name !== 'Edit' && t.name !== 'Write') continue
    const d = projectDiff(t)
    if (!d) continue
    // 同文件覆盖：先扣掉旧计数再加新的（保留最后一次）
    const prev = byFile.get(d.filePath)
    if (prev) {
      totalAdd -= prev.additions
      totalDel -= prev.deletions
    }
    byFile.set(d.filePath, d)
    totalAdd += d.additions
    totalDel += d.deletions
  }
  if (byFile.size === 0) return null
  return {
    files: [...byFile.entries()].map(([filePath, diff]) => ({ filePath, additions: diff.additions, deletions: diff.deletions, diff })),
    totalAdd,
    totalDel
  }
}

// P3 会话摘要面板：整个会话的文件操作聚合（会话级，非单轮）。
// 产出物 = Edit/Write（按文件去重，保留最后一次改动，同 aggregateRoundChanges 的去重语义）；
// 引用 = Read（按首次出现顺序去重）。两者皆空 → 返回 null（面板不渲染）。
// 入参是"整个会话"的 tool 消息（live 与历史同构，都从 ChatMessage.tool 取）。
export function aggregateSessionSummary(tools: ToolInfo[]): SessionSummary | null {
  const byFile = new Map<string, DiffInfo>()
  let totalAdd = 0
  let totalDel = 0
  const inputs: string[] = []
  const seenInput = new Set<string>()
  for (const t of tools) {
    if (t.name === 'Edit' || t.name === 'Write') {
      const d = projectDiff(t)
      if (!d) continue
      const prev = byFile.get(d.filePath)
      if (prev) {
        totalAdd -= prev.additions
        totalDel -= prev.deletions
      }
      byFile.set(d.filePath, d)
      totalAdd += d.additions
      totalDel += d.deletions
    } else if (t.name === 'Read') {
      const p = (t.input as { file_path?: string } | undefined)?.file_path
      if (typeof p === 'string' && p && !seenInput.has(p)) {
        seenInput.add(p)
        inputs.push(p)
      }
    }
  }
  if (byFile.size === 0 && inputs.length === 0) return null
  return {
    outputs: [...byFile.entries()].map(([filePath, diff]) => ({ filePath, additions: diff.additions, deletions: diff.deletions })),
    inputs,
    totalAdd,
    totalDel
  }
}
