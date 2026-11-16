// 工具卡片（签名元素）：可折叠行 + 状态机 + 按工具类型专用渲染。
// 抄 DESIGN-UI.md §3 / harness 的 ToolRow.tsx + GenericToolCard.tsx。
import { useState } from 'react'
import type { ChatMessage, ToolInfo, ToolState } from '../../shared/types'
import { resultText } from './merge'

interface Props {
  m: ChatMessage
  onOpenFile?: (path: string, line?: number) => void
}

// 工具 → variant 图标
const VARIANT_ICON: Record<string, string> = {
  Bash: '🔧',
  Read: '📖',
  Write: '✏️',
  Edit: '✏️',
  MultiEdit: '✏️',
  Grep: '🔍',
  Glob: '🔍',
  WebFetch: '🌐',
  WebSearch: '🌐',
  Task: '🧩',
  Agent: '🧩'
}
const iconOf = (name: string): string => VARIANT_ICON[name] ?? '✨'

// 从 Bash 结果里抠退出码（claude 常在输出末尾写 "Exit code: N"）
function exitCode(result: string): number | null {
  const m = /exit code[:\s]+(-?\d+)/i.exec(result)
  return m ? parseInt(m[1], 10) : null
}

// 单行摘要（折叠态显示）
function summaryOf(t: ToolInfo): string {
  const inp = t.input as any
  switch (t.name) {
    case 'Bash':
      return inp?.command ?? ''
    case 'Read':
      return inp?.file_path ?? ''
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
      return inp?.file_path ?? ''
    case 'Grep':
      return inp?.pattern ?? ''
    case 'Glob':
      return inp?.pattern ?? ''
    case 'WebFetch':
      return inp?.url ?? ''
    case 'WebSearch':
      return inp?.query ?? ''
    default: {
      if (typeof inp === 'string') return inp
      const s = JSON.stringify(inp ?? {})
      return s.length > 80 ? s.slice(0, 80) + '…' : s
    }
  }
}

// 摘要里可点击的文件路径（Read/Write/Edit 的 file_path）
function filePathOf(t: ToolInfo): string | null {
  const inp = t.input as any
  if (t.name === 'Read' || t.name === 'Write' || t.name === 'Edit' || t.name === 'MultiEdit') {
    return typeof inp?.file_path === 'string' ? inp.file_path : null
  }
  return null
}

// Edit 的 +N −M 差异计数（按行）
function diffTotals(t: ToolInfo): { add: number; del: number } | null {
  const inp = t.input as any
  if (t.name === 'Edit' && typeof inp?.old_string === 'string' && typeof inp?.new_string === 'string') {
    const del = inp.old_string.split('\n').length
    const add = inp.new_string.split('\n').length
    return { add, del }
  }
  if (t.name === 'Write' && typeof inp?.content === 'string') {
    return { add: inp.content.split('\n').length, del: 0 }
  }
  return null
}

// 状态 → 右侧徽章
function StatusBadge({ state }: { state: ToolState }): JSX.Element {
  switch (state) {
    case 'running':
      return <span className="tc-status running"><span className="spinner" />运行中</span>
    case 'ok':
      return <span className="tc-status ok">✓</span>
    case 'error':
      return <span className="tc-status err">✗</span>
    case 'stopped':
      return <span className="tc-status stopped">⏹</span>
    default:
      return <span className="tc-status preparing">…</span>
  }
}

// 展开体：按工具类型专用渲染
function ToolBody({ t, onOpenFile }: { t: ToolInfo; onOpenFile?: (p: string, l?: number) => void }): JSX.Element {
  const inp = t.input as any
  const result = resultText(t.result)

  // Bash：终端块 + 退出码徽章
  if (t.name === 'Bash') {
    const code = exitCode(result)
    return (
      <div className="tc-body">
        <div className="tc-section">
          <div className="tc-label">命令</div>
          <pre className="tc-term">$ {inp?.command ?? ''}</pre>
        </div>
        {result && (
          <div className="tc-section">
            <div className="tc-label">
              输出
              {code != null && (
                <span className={`exit-badge ${code === 0 ? 'ok' : 'err'}`}>exit {code}</span>
              )}
            </div>
            <pre className="tc-term">{result}</pre>
          </div>
        )}
      </div>
    )
  }

  // Read：文件内容
  if (t.name === 'Read') {
    return (
      <div className="tc-body">
        <div className="tc-section">
          <div className="tc-label">
            文件
            {typeof inp?.file_path === 'string' && (
              <a className="tc-filelink" onClick={() => onOpenFile?.(inp.file_path)}>
                {inp.file_path}
              </a>
            )}
          </div>
          {result && <pre className="tc-term">{result}</pre>}
        </div>
      </div>
    )
  }

  // Edit / Write：diff 块
  if (t.name === 'Edit' || t.name === 'MultiEdit' || t.name === 'Write') {
    const inp2 = t.input as any
    return (
      <div className="tc-body">
        <div className="tc-section">
          <div className="tc-label">
            文件
            {typeof inp2?.file_path === 'string' && (
              <a className="tc-filelink" onClick={() => onOpenFile?.(inp2.file_path)}>
                {inp2.file_path}
              </a>
            )}
          </div>
          {t.name === 'Edit' && (
            <>
              <div className="diff">
                <div className="diff-del">
                  <pre>{inp2?.old_string ?? ''}</pre>
                </div>
                <div className="diff-add">
                  <pre>{inp2?.new_string ?? ''}</pre>
                </div>
              </div>
            </>
          )}
          {t.name === 'Write' && <pre className="tc-term">{inp2?.content ?? ''}</pre>}
          {t.name === 'MultiEdit' && (
            <pre className="tc-term">{JSON.stringify(inp2?.edits ?? inp2, null, 2)}</pre>
          )}
        </div>
        {result && (
          <div className="tc-section">
            <div className="tc-label">结果</div>
            <pre className="tc-term">{result}</pre>
          </div>
        )}
      </div>
    )
  }

  // Grep / Glob：命中列表
  if (t.name === 'Grep' || t.name === 'Glob') {
    return (
      <div className="tc-body">
        <div className="tc-section">
          <div className="tc-label">
            {t.name === 'Grep' ? 'pattern' : 'glob'}：
            <code>{inp?.pattern ?? ''}</code>
            {inp?.path && <span className="tc-dim"> · {inp.path}</span>}
          </div>
          {result && <pre className="tc-term">{result}</pre>}
        </div>
      </div>
    )
  }

  // 其它：格式化 args + 输出
  return (
    <div className="tc-body">
      <div className="tc-section">
        <div className="tc-label">输入</div>
        <pre className="tc-term">{JSON.stringify(t.input ?? {}, null, 2)}</pre>
      </div>
      {result && (
        <div className="tc-section">
          <div className="tc-label">输出</div>
          <pre className="tc-term">{result}</pre>
        </div>
      )}
    </div>
  )
}

export function ToolCard({ m, onOpenFile }: Props): JSX.Element {
  const [open, setOpen] = useState(false)
  const t = m.tool!
  const state: ToolState = t.state ?? 'running'
  const summary = summaryOf(t)
  const fp = filePathOf(t)
  const totals = diffTotals(t)
  const running = state === 'running'

  return (
    <div className={`toolcard ${state}`}>
      <div className="tc-head" onClick={() => setOpen((o) => !o)}>
        <span className="tc-caret">{open ? '▾' : '▸'}</span>
        <span className="tc-icon">{iconOf(t.name)}</span>
        <span className="tc-name">{t.name}</span>
        <span className={`tc-summary ${running ? 'shimmer' : ''}`}>
          {fp ? (
            <a
              className="tc-filelink"
              title={fp}
              onClick={(e) => {
                e.stopPropagation()
                onOpenFile?.(fp)
              }}
            >
              {summary}
            </a>
          ) : (
            summary
          )}
        </span>
        {totals && (
          <span className="tc-diff">
            <span className="add">+{totals.add}</span>
            <span className="del">−{totals.del}</span>
          </span>
        )}
        <StatusBadge state={state} />
      </div>
      {open && <ToolBody t={t} onOpenFile={onOpenFile} />}
    </div>
  )
}
