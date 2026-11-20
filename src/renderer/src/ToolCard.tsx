// 工具卡片（签名元素）：可折叠行 + 状态机 + 按工具类型专用渲染。
// 抄 DESIGN-UI.md §3 / harness 的 ToolRow.tsx + GenericToolCard.tsx。
// P2B：TodoWrite → 任务清单卡；Agent/Task → 子代理卡（运行日志 + 完成报告）。
import { useEffect, useState } from 'react'
import type { ChatMessage, ToolInfo, ToolState, TodoItem } from '../../shared/types'
import { resultText } from './merge'
import { Markdown } from './Markdown'

interface Props {
  m: ChatMessage
  onOpenFile?: (path: string, line?: number) => void
  // P2B③：子代理运行日志（toolUseId → 累积文本 tail）
  subagentLog?: Record<string, string>
  // P2B②：是否最新一条 TodoWrite（最新展开，历史折叠成一行）
  latestTodo?: boolean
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

// ---- P2B②：TodoWrite 任务清单卡 ----
// 三态圆点：pending ○ / in_progress ◐（旋转）/ completed ✓（划线）。
// 最新一条 TodoWrite 展开；历史 TodoWrite 折叠成一行"✓ 更新了任务列表"。
function TodoCard({ m, latest }: { m: ChatMessage; latest: boolean }): JSX.Element {
  const [open, setOpen] = useState(latest)
  // 新 TodoWrite 到达时（本卡成为最新）自动展开
  useEffect(() => {
    if (latest) setOpen(true)
  }, [latest])
  const todos: TodoItem[] = m.todoList ?? []
  const done = todos.filter((t) => t.status === 'completed').length
  if (!latest) {
    return (
      <div className="toolcard todo-card collapsed">
        <div className="tc-head" onClick={() => setOpen((o) => !o)}>
          <span className="tc-caret">{open ? '▾' : '▸'}</span>
          <span className="tc-icon">☑</span>
          <span className="tc-name">任务列表</span>
          <span className="tc-summary">✓ 更新了任务列表</span>
        </div>
        {open && <TodoList todos={todos} />}
      </div>
    )
  }
  return (
    <div className="toolcard todo-card">
      <div className="tc-head" onClick={() => setOpen((o) => !o)}>
        <span className="tc-caret">{open ? '▾' : '▸'}</span>
        <span className="tc-icon">☑</span>
        <span className="tc-name">任务列表</span>
        <span className="tc-summary">
          {done}/{todos.length} 完成
        </span>
      </div>
      {open && <TodoList todos={todos} />}
    </div>
  )
}

function TodoList({ todos }: { todos: TodoItem[] }): JSX.Element {
  return (
    <div className="tc-body">
      <ul className="todo-list">
        {todos.map((t, i) => (
          <li key={i} className={`todo-item ${t.status}`}>
            <span className="todo-dot">
              {t.status === 'completed' ? '✓' : t.status === 'in_progress' ? <span className="spinner" /> : '○'}
            </span>
            <span className="todo-text">{t.status === 'completed' ? t.content : t.activeForm || t.content}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

// ---- P2B③：子代理卡（Agent / Task）----
// 头部：description + subagent_type 徽章 + 状态（运行中旋转 / 完成 ✓ / 后台 ⇗）。
// 展开：prompt 摘要 + 运行日志（subagentLog tail）+ 完成报告（structuredResult.content，markdown）+ 指标行。
function SubagentCard({ m, subagentLog }: { m: ChatMessage; subagentLog?: Record<string, string> }): JSX.Element {
  // 默认展开：子代理卡的核心内容就是运行日志 + 完成报告，折叠起来还得点一下才能看，体验差。
  // 运行日志尾部限 4KB（main 侧已截断），不会撑爆视图。
  const [open, setOpen] = useState(true)
  const t = m.tool!
  const state: ToolState = t.state ?? 'running'
  const inp = t.input as { description?: string; prompt?: string; subagent_type?: string } | undefined
  const running = state === 'running'
  const log = t.toolUseId ? subagentLog?.[t.toolUseId] : undefined
  // 完成报告：structuredResult（AgentOutput）的 content 文本块拼接
  const sr = t.structuredResult as
    | { status?: string; content?: { type?: string; text?: string }[]; totalDurationMs?: number; totalTokens?: number; totalToolUseCount?: number; toolStats?: { linesAdded?: number; linesRemoved?: number } }
    | undefined
  const report =
    sr?.content?.filter((b) => b.type === 'text' && b.text).map((b) => b.text).join('\n\n') || ''
  const asyncLaunched = sr?.status === 'async_launched'
  const statusBadge = asyncLaunched ? (
    <span className="tc-status running">⇗ 后台</span>
  ) : (
    <StatusBadge state={state} />
  )
  return (
    <div className={`toolcard subagent-card ${state}`}>
      <div className="tc-head" onClick={() => setOpen((o) => !o)}>
        <span className="tc-caret">{open ? '▾' : '▸'}</span>
        <span className="tc-icon">🧩</span>
        <span className="tc-name">子代理</span>
        {inp?.subagent_type && <span className="tc-badge">{inp.subagent_type}</span>}
        <span className={`tc-summary ${running ? 'shimmer' : ''}`}>{inp?.description ?? ''}</span>
        {statusBadge}
      </div>
      {open && (
        <div className="tc-body">
          {inp?.prompt && (
            <div className="tc-section">
              <div className="tc-label">任务</div>
              <pre className="tc-term">{inp.prompt}</pre>
            </div>
          )}
          {log && (
            <div className="tc-section">
              <div className="tc-label">运行日志</div>
              <pre className="tc-term subagent-log">{log}</pre>
            </div>
          )}
          {report && (
            <div className="tc-section">
              <div className="tc-label">最终报告</div>
              <div className="md">
                <Markdown text={report} />
              </div>
            </div>
          )}
          {sr && (sr.totalDurationMs != null || sr.totalTokens != null || sr.totalToolUseCount != null) && (
            <div className="tc-section subagent-metrics">
              {sr.totalDurationMs != null && <span>⏱ {Math.round(sr.totalDurationMs / 1000)}s</span>}
              {sr.totalTokens != null && <span>◷ {sr.totalTokens} tok</span>}
              {sr.totalToolUseCount != null && <span>🔧 {sr.totalToolUseCount} 工具</span>}
              {sr.toolStats?.linesAdded != null && <span className="add">+{sr.toolStats.linesAdded}</span>}
              {sr.toolStats?.linesRemoved != null && <span className="del">−{sr.toolStats.linesRemoved}</span>}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export function ToolCard({ m, onOpenFile, subagentLog, latestTodo }: Props): JSX.Element {
  const [open, setOpen] = useState(false)
  const t = m.tool!
  const state: ToolState = t.state ?? 'running'
  const summary = summaryOf(t)
  const fp = filePathOf(t)
  const totals = diffTotals(t)
  const running = state === 'running'
  // P2B：专用卡（TodoWrite / 子代理）优先于通用工具卡
  if (t.name === 'TodoWrite' && m.todoList) {
    return <TodoCard m={m} latest={!!latestTodo} />
  }
  if (t.name === 'Agent' || t.name === 'Task') {
    return <SubagentCard m={m} subagentLog={subagentLog} />
  }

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
