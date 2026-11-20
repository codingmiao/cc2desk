// P2C diff 卡：把 tool.structuredResult（Edit/Write 的结构化输出）投影成 DiffInfo。
// 数据源是 SDK 的 structuredPatch（带新旧行号的统一 diff 行），无需自己 diff 文件。
// live 与历史同构（structuredResult 由 parseEvent 透传，见 storage.ts）。
import type { DiffHunk, DiffInfo, ToolInfo } from '../../shared/types'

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
