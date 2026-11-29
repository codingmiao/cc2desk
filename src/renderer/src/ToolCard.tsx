// 工具卡片（签名元素）：可折叠行 + 状态机 + 按工具类型专用渲染。
// 抄 DESIGN-UI.md §3 / harness 的 ToolRow.tsx + GenericToolCard.tsx。
// P2B：TodoWrite → 任务清单卡；Agent/Task → 子代理卡（运行日志 + 完成报告）。
import { useEffect, useState } from 'react'
import type { ChatMessage, DiffInfo, ToolInfo, ToolState, TodoItem } from '../../shared/types'
import { resultText } from './merge'
import { Markdown } from './Markdown'
import { projectDiff } from './diff'
import { useReview } from './review'

interface Props {
  m: ChatMessage
  onOpenFile?: (path: string, line?: number) => void
  // P2B③：子代理运行日志（该卡自己 toolUseId 对应的累积文本 tail）。只传本条字符串
  // （原始值），不传整张 map——否则别的子代理流式时 map 每次 delta 变引用，会让所有
  // Message 的 memo 失效、整列历史重渲染。
  subagentLog?: string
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
  Agent: '🧩',
  AskUserQuestion: '❓'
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
    // 多会话协作：原生 SendMessage / ListAgents + cc2desk 的 peer_send / peers_list
    case 'SendMessage':
    case 'mcp__cc2desk__peer_send': {
      const to = inp?.to ?? ''
      const body = inp?.message ?? inp?.content ?? ''
      return to ? `→ ${to}：${String(body).slice(0, 80)}` : String(body).slice(0, 80)
    }
    case 'ListAgents':
    case 'mcp__cc2desk__peers_list':
      return ''
    case 'AskUserQuestion': {
      // 折叠行：问题 → 答案（答完后一眼看到选了什么）；没答完只显示第一问
      const pairs = askAnswers(t)
      const qs = askQuestions(t)
      const first = qs[0]?.question ?? ''
      // 没答（跳过 / 未作答 / 被拒）→ 显示原因
      const a = pairs[first] ?? askNoAnswer(t)
      if (a == null) return first
      return qs.length > 1 ? `${first} → ${a} 等 ${qs.length} 项` : `${first} → ${a}`
    }
    default: {
      if (typeof inp === 'string') return inp
      const s = JSON.stringify(inp ?? {})
      return s.length > 80 ? s.slice(0, 80) + '…' : s
    }
  }
}

// AskUserQuestion：入参里的问题列表
function askQuestions(t: ToolInfo): { question: string; header?: string }[] {
  const qs = (t.input as any)?.questions
  return Array.isArray(qs) ? qs : []
}
// AskUserQuestion：从 tool_result 文本解析 "问题文本"="答案" 对。
// CLI 实际回的是：Your questions have been answered: "Q1"="A1", "Q2"="A2". You can now ...
const ANSWER_RE = /"([^"]*)"="([^"]*)"/g
function askAnswers(t: ToolInfo): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of resultText(t.result).matchAll(ANSWER_RE)) out[m[1]] = m[2]
  return out
}
// AskUserQuestion：没拿到答案时的原因（跳过 / 未作答 / 被拒）
function askNoAnswer(t: ToolInfo): string | null {
  if (t.state === 'running') return null
  const r = resultText(t.result)
  if (/跳过/.test(r)) return '已跳过'
  if (/did not answer/i.test(r)) return '未作答'
  if (!r.trim()) return null
  return r.trim().length > 120 ? r.trim().slice(0, 120) + '…' : r.trim()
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

  // AskUserQuestion：问题 → 答案 一行一条（展开体）
  if (t.name === 'AskUserQuestion') {
    const pairs = askAnswers(t)
    const qs = askQuestions(t)
    const noAns = askNoAnswer(t)
    if (qs.length === 0) {
      return (
        <div className="tc-body">
          {result && <pre className="tc-term">{result}</pre>}
        </div>
      )
    }
    return (
      <div className="tc-body">
        <div className="tc-section">
          <div className="tc-label">回答</div>
          <div className="ask-result">
            {qs.map((q, i) => {
              const a = pairs[q.question]
              return (
                <div className="ask-result-row" key={i}>
                  <div className="ask-result-q">
                    {q.header && <span className="ask-q-chip">{q.header}</span>}
                    <span>{q.question}</span>
                  </div>
                  <div className={`ask-result-a ${a == null ? 'skipped' : ''}`}>
                    {a != null ? a : (noAns ?? '（等待回答）')}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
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

  // 多会话协作：发消息（原生 SendMessage / cc2desk peer_send）= 收件人 + 正文 + 回执；
  // 花名册（ListAgents / peers_list）= 结果清单
  if (t.name === 'SendMessage' || t.name === 'mcp__cc2desk__peer_send') {
    const to = inp?.to ?? ''
    const body = inp?.message ?? inp?.content ?? ''
    return (
      <div className="tc-body">
        <div className="tc-section">
          <div className="tc-label">
            发给
            {to && <code>{String(to)}</code>}
          </div>
          <pre className="tc-term">{typeof body === 'string' ? body : JSON.stringify(body, null, 2)}</pre>
        </div>
        {result && (
          <div className="tc-section">
            <div className="tc-label">回执</div>
            <pre className="tc-term">{result}</pre>
          </div>
        )}
      </div>
    )
  }
  if (t.name === 'ListAgents' || t.name === 'mcp__cc2desk__peers_list') {
    return (
      <div className="tc-body">
        {result ? <pre className="tc-term">{result}</pre> : <div className="tc-dim">（等待结果）</div>}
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
function SubagentCard({ m, subagentLog }: { m: ChatMessage; subagentLog?: string }): JSX.Element {
  // 默认展开：子代理卡的核心内容就是运行日志 + 完成报告，折叠起来还得点一下才能看，体验差。
  // 运行日志尾部限 4KB（main 侧已截断），不会撑爆视图。
  const [open, setOpen] = useState(true)
  const t = m.tool!
  const state: ToolState = t.state ?? 'running'
  const inp = t.input as { description?: string; prompt?: string; subagent_type?: string } | undefined
  const running = state === 'running'
  const log = subagentLog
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

// ---- P2C：diff 卡（Edit / Write 升级）----
// 折叠态：✎ path + +n −n 徽章（Write 新文件 ＋ 新建 · N 行）。
// 展开态：hunks 自绘（等宽 + 双列行号 + 红绿行）；行号可点 → 加入审阅清单（行评论回传）。
// 无 patch（原文过大/diff 超时/无变化）→ 退化：Edit 显示 old→new 文本块，Write 显示 content 摘要。
const HUNK_LINE_CAP = 300 // 单 hunk 超过此行数默认收起，防卡顿

function DiffCard({ m, onOpenFile }: { m: ChatMessage; onOpenFile?: (p: string, l?: number) => void }): JSX.Element {
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState(false) // 大 diff 是否展开全部 hunk
  const t = m.tool!
  const state: ToolState = t.state ?? 'running'
  const diff = projectDiff(t)
  const review = useReview()
  const running = state === 'running'
  const fp = (diff?.filePath ?? (t.input as { file_path?: string })?.file_path ?? '')

  // 退化路径：无 diff（运行中 / 无 patch）
  if (!diff) {
    return (
      <div className={`toolcard diff-card ${state}`}>
        <div className="tc-head" onClick={() => setOpen((o) => !o)}>
          <span className="tc-caret">{open ? '▾' : '▸'}</span>
          <span className="tc-icon">✎</span>
          <span className="tc-name" title={t.name}>
          {t.name.startsWith('mcp__cc2desk__') ? `cc2desk:${t.name.slice('mcp__cc2desk__'.length)}` : t.name}
        </span>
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
                {fp}
              </a>
            ) : (
              '…'
            )}
          </span>
          <StatusBadge state={state} />
        </div>
        {open && <ToolBody t={t} onOpenFile={onOpenFile} />}
      </div>
    )
  }

  const isCreate = diff.kind === 'write-create'
  const totalLines = diff.hunks.reduce((n, h) => n + h.lines.length, 0)
  const big = totalLines > HUNK_LINE_CAP
  const shownHunks = big && !expanded ? diff.hunks.slice(0, 1) : diff.hunks

  return (
    <div className={`toolcard diff-card ${state}`}>
      <div className="tc-head" onClick={() => setOpen((o) => !o)}>
        <span className="tc-caret">{open ? '▾' : '▸'}</span>
        <span className="tc-icon">{isCreate ? '＋' : '✎'}</span>
        <span className="tc-name" title={t.name}>
          {t.name.startsWith('mcp__cc2desk__') ? `cc2desk:${t.name.slice('mcp__cc2desk__'.length)}` : t.name}
        </span>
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
              {isCreate ? `新建 ${fp}` : fp}
            </a>
          ) : (
            '…'
          )}
        </span>
        {isCreate ? (
          <span className="tc-diff">
            <span className="add">＋ {diff.additions} 行</span>
          </span>
        ) : (
          <span className="tc-diff">
            <span className="add">+{diff.additions}</span>
            <span className="del">−{diff.deletions}</span>
          </span>
        )}
        <StatusBadge state={state} />
      </div>
      {open && (
        <div className="tc-body">
          {diff.hunks.length === 0 ? (
            // 无 patch：退化显示（Edit 的 old→new / Write 的 content 摘要）
            <div className="tc-section">
              <div className="tc-label">无差异（原文过大或无变化）</div>
              {t.name === 'Edit' && (
                <div className="diff">
                  <div className="diff-del">
                    <pre>{(t.input as { old_string?: string })?.old_string ?? ''}</pre>
                  </div>
                  <div className="diff-add">
                    <pre>{(t.input as { new_string?: string })?.new_string ?? ''}</pre>
                  </div>
                </div>
              )}
              {t.name === 'Write' && diff.fullNewText && <pre className="tc-term">{diff.fullNewText}</pre>}
            </div>
          ) : (
            <>
              {shownHunks.map((h, hi) => (
                <DiffHunkView key={hi} h={h} file={fp} review={review} />
              ))}
              {big && !expanded && (
                <button className="diff-expand" onClick={() => setExpanded(true)}>
                  展开全部 {diff.hunks.length} 个 hunk（共 {totalLines} 行）
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

// 单个 hunk：双列行号（旧/新）+ 红绿行。行号可点（新侧行号）→ 加入审阅清单。
function DiffHunkView({
  h,
  file,
  review
}: {
  h: DiffInfo['hunks'][number]
  file: string
  review: { add: (file: string, line: number, content: string) => void } | null
}): JSX.Element {
  let oldNo = h.oldStart
  let newNo = h.newStart
  const rows: { old: number | null; nw: number | null; type: ' ' | '+' | '-'; text: string }[] = []
  for (const ln of h.lines) {
    const type = ln[0] as ' ' | '+' | '-'
    const text = ln.slice(1)
    if (type === '-') {
      rows.push({ old: oldNo, nw: null, type, text })
      oldNo++
    } else if (type === '+') {
      rows.push({ old: null, nw: newNo, type, text })
      newNo++
    } else {
      rows.push({ old: oldNo, nw: newNo, type, text })
      oldNo++
      newNo++
    }
  }
  return (
    <div className="diff-hunk">
      <div className="diff-hunk-head">
        旧 {h.oldStart}–{h.oldStart + h.oldLines - 1} · 新 {h.newStart}–{h.newStart + h.newLines - 1}
      </div>
      <div className="diff-rows">
        {rows.map((r, i) => (
          <div key={i} className={`diff-row ${r.type === ' ' ? 'ctx' : r.type}`}>
            <span className="diff-no old">{r.old ?? ''}</span>
            <span className="diff-no new">{r.nw ?? ''}</span>
            <span className="diff-sign">{r.type === ' ' ? ' ' : r.type}</span>
            <span className="diff-text">{r.text}</span>
            {/* 行评论：新侧行号可点（删除行无新侧行号，不可评论） */}
            {r.nw != null && review && (
              <button
                className="diff-comment"
                title={`在第 ${r.nw} 行加评论`}
                onClick={() => review.add(file, r.nw!, r.text.slice(0, 80))}
              >
                💬
              </button>
            )}
          </div>
        ))}
      </div>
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
  // P2C：Edit / Write → diff 卡（自绘红绿 diff + 行评论回传）
  if (t.name === 'Edit' || t.name === 'Write') {
    return <DiffCard m={m} onOpenFile={onOpenFile} />
  }

  return (
    <div className={`toolcard ${state}`}>
      <div className="tc-head" onClick={() => setOpen((o) => !o)}>
        <span className="tc-caret">{open ? '▾' : '▸'}</span>
        <span className="tc-icon">{iconOf(t.name)}</span>
        <span className="tc-name" title={t.name}>
          {t.name.startsWith('mcp__cc2desk__') ? `cc2desk:${t.name.slice('mcp__cc2desk__'.length)}` : t.name}
        </span>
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
