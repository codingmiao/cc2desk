import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { ChatMessage, HostKind, PermissionRequest, SessionStatus } from '../../shared/types'
import { Markdown } from './Markdown'
import { ToolCard } from './ToolCard'
import { CommandMenu, type CommandItem } from './CommandMenu'
import { FileMenu } from './FileMenu'
import { detectTrigger } from './trigger'
import { ContextMenu } from './ContextMenu'
import { copyText, pasteText } from './clipboard'

interface Props {
  messages: ChatMessage[]
  status: SessionStatus
  busy: boolean
  errMsg: string
  input: string
  setInput: (s: string) => void
  onSend: () => void
  onStop: () => void
  onOpenFile?: (path: string, line?: number) => void
  bottomRef: React.RefObject<HTMLDivElement>
  hasSelection: boolean
  readOnly: boolean
  // 当前是否显示（内置模式可见）。变可见时自动聚焦输入框——从终端切过来焦点还留在
  // 被隐藏的 xterm 上，不聚焦就得先点一下才能敲字（对齐 Terminal 的 term.focus()）。
  visible: boolean
  title: string
  cwd: string
  host: HostKind
  // 权限卡片（内置模式）：当前会话挂起的权限请求；无 = 不显示。
  pendingPerm?: PermissionRequest
  onPermRespond?: (toolUseID: string, behavior: 'allow' | 'deny', always: boolean) => void
}

const STATUS_TEXT: Record<SessionStatus, string> = {
  idle: '空闲',
  running: '运行中…',
  'waiting-permission': '等待许可',
  error: '出错',
  stopped: '已停止'
}

// 权限卡片里"input 摘要"：把工具入参压成一行可读文本（Bash→command、Write→file_path…）。
// 取最可能有信息量的字段；都没有就 JSON 截断。
function summarizeInput(toolName: string, input: unknown): string {
  if (input && typeof input === 'object') {
    const o = input as Record<string, unknown>
    const pick = (k: string): string | undefined => {
      const v = o[k]
      return typeof v === 'string' && v ? v : undefined
    }
    const line =
      pick('command') ??
      pick('file_path') ??
      pick('path') ??
      pick('url') ??
      pick('pattern') ??
      pick('prompt') ??
      pick('description')
    if (line) return line
  }
  try {
    const s = JSON.stringify(input)
    return s && s !== 'null' ? (s.length > 120 ? s.slice(0, 120) + '…' : s) : ''
  } catch {
    return ''
  }
}

// 内置斜杠命令（项目自定义命令走 api.listCommands 追加）
const BUILTIN_COMMANDS: CommandItem[] = [
  { name: 'help', desc: '查看帮助' },
  { name: 'clear', desc: '清空上下文' },
  { name: 'compact', desc: '压缩上下文' },
  { name: 'review', desc: '代码审查' },
  { name: 'init', desc: '初始化 CLAUDE.md' },
  { name: 'config', desc: '配置' },
  { name: 'model', desc: '切换模型' },
  { name: 'cost', desc: '查看用量' },
  { name: 'doctor', desc: '诊断' },
  { name: 'memory', desc: '编辑记忆' },
  { name: 'permissions', desc: '权限' },
  { name: 'status', desc: '会话状态' }
]

// memo：打字时 input 变 → App 重渲染 → 这里所有历史消息的 m 引用不变（merge 对非工具消息
// 保持原引用，merged 是 useMemo([messages])）→ 跳过重渲染，不再每次按键把全部消息的
// markdown 重新解析一遍（那是可视化输入卡顿的根因）。
const Message = memo(function Message({
  m,
  onOpenFile
}: {
  m: ChatMessage
  onOpenFile?: (p: string, l?: number) => void
}): JSX.Element | null {
  if (m.kind === 'result') {
    const cost = m.cost != null ? `$${m.cost.toFixed(4)}` : ''
    return <div className="result-line">✓ 完成 {cost && <span>· {cost}</span>}</div>
  }
  if (m.kind === 'tool') {
    return <ToolCard m={m} onOpenFile={onOpenFile} />
  }
  const isUser = m.kind === 'user'
  return (
    <div className={`msg ${isUser ? 'user' : 'assistant'}`}>
      <div className="avatar">{isUser ? '你' : '◆'}</div>
      <div className="content">
        <div className="who">{isUser ? '你' : 'Claude'}</div>
        {isUser ? (
          // 用户消息原样显示（pre-wrap 保留换行）：不走 markdown，否则单个 \n 被当普通
          // 空白渲染成空格（"你好\n测试" 显示成 "你好 测试"）。用户输入本就不是 markdown。
          <div className="md user-text">{m.text ?? ''}</div>
        ) : (
          <div className="md">
            <Markdown text={m.text ?? ''} onOpenFile={onOpenFile} />
          </div>
        )}
      </div>
    </div>
  )
})

export function ChatView({
  messages,
  status,
  busy,
  errMsg,
  input,
  setInput,
  onSend,
  onStop,
  onOpenFile,
  bottomRef,
  hasSelection,
  readOnly,
  visible,
  title,
  cwd,
  host,
  pendingPerm,
  onPermRespond
}: Props): JSX.Element {
  const taRef = useRef<HTMLTextAreaElement>(null)
  const [caret, setCaret] = useState(0)
  const [projCmds, setProjCmds] = useState<string[]>([])
  const [dismissed, setDismissed] = useState(false)
  const [hl, setHl] = useState(0)
  // @ 文件补全
  const [fileItems, setFileItems] = useState<string[]>([])
  const [fileLoading, setFileLoading] = useState(false)
  const [fileHl, setFileHl] = useState(0)
  const [fileDismissed, setFileDismissed] = useState(false)
  // 右键菜单（复制选区 / 粘贴进输入框）
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  // 剪贴板状态（右键菜单按内容显示"粘贴"/"粘贴图片"）：打开菜单时探测一次。
  const [clipState, setClipState] = useState<{ hasImage: boolean; hasText: boolean }>({
    hasImage: false,
    hasText: false
  })
  // 本次打开的探测是否完成：没完成前不显示粘贴项，避免闪现上一次的旧项。
  const [clipReady, setClipReady] = useState(false)
  const lastSigRef = useRef<string | null>(null)
  // ↑↓ 历史输入（对齐 TUI）：本会话历史（读 jsonl 的 user 消息 + 本次新发），
  // 多行时首行↑进历史 / 尾行↓进历史，中间行让光标上下移。
  const [history, setHistory] = useState<string[]>([])
  const histIdxRef = useRef(-1) // -1 = 不在历史里（当前是正在编辑的草稿）
  const draftRef = useRef('') // 进历史前暂存的草稿，退出历史时恢复

  // 自适应高度
  useEffect(() => {
    const ta = taRef.current
    if (!ta) return
    ta.style.height = 'auto'
    ta.style.height = Math.min(ta.scrollHeight, 160) + 'px'
  }, [input])

  // 变可见时聚焦输入框（从终端切到内置：焦点还留在被隐藏的 xterm 上，不聚焦敲字没反应）。
  // 只在"变为可见"那一帧聚焦，不抢用户正在编辑时的焦点（visible 持续为 true 时不重复触发）。
  useEffect(() => {
    if (!visible || readOnly) return
    const raf = requestAnimationFrame(() => taRef.current?.focus())
    return () => cancelAnimationFrame(raf)
  }, [visible, readOnly])

  // 拉项目自定义命令（cwd 变时）
  useEffect(() => {
    if (!cwd) return
    let cancelled = false
    const api = (window as any).cc2desk
    api
      .listCommands(cwd)
      .then((names: string[]) => {
        if (!cancelled) setProjCmds(names)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [cwd])

  // 载入本会话历史输入（cwd 变时）：读 jsonl 的 user 消息，倒序（最近在前）。
  // 本次新发的消息在 onSend 里 push 到 history 头部，↑ 能翻到刚发过的。
  useEffect(() => {
    if (!cwd) {
      setHistory([])
      return
    }
    let cancelled = false
    const api = (window as any).cc2desk
    api
      .readHistory(cwd, '', host)
      .then((msgs: ChatMessage[]) => {
        if (cancelled) return
        const userMsgs = msgs
          .filter((m) => m.kind === 'user' && typeof m.text === 'string' && m.text.trim())
          .map((m) => m.text as string)
        setHistory(userMsgs.reverse())
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [cwd, host])

  const hit = detectTrigger(input, caret)
  const menuOpen = hit?.trigger === '/' && !dismissed && hasSelection && !readOnly

  // token 变了就重置 dismissed（Esc 关掉的菜单，继续敲会重新弹）
  const tokenSig = hit ? `${hit.start}:${hit.query}` : null
  useEffect(() => {
    if (tokenSig !== lastSigRef.current) {
      lastSigRef.current = tokenSig
      setDismissed(false)
      setFileDismissed(false)
      setHl(0)
    }
  }, [tokenSig])

  const allCmds = useMemo<CommandItem[]>(
    () => [...BUILTIN_COMMANDS, ...projCmds.map((n) => ({ name: n, desc: '项目命令' }))],
    [projCmds]
  )
  const items = useMemo(() => {
    if (!hit) return []
    const q = hit.query.toLowerCase()
    return allCmds
      .filter((c) => c.name.toLowerCase().startsWith(q) || c.name.toLowerCase().includes(q))
      .slice(0, 50)
  }, [hit, allCmds])

  // @ 文件补全：query 变时防抖拉一次（stale-while-revalidate，旧结果先显示）
  const fileMenuOpen = hit?.trigger === '@' && !fileDismissed && hasSelection && !readOnly
  useEffect(() => {
    if (!fileMenuOpen || !cwd) {
      setFileItems([])
      return
    }
    const q = hit?.query ?? ''
    setFileLoading(true)
    let cancelled = false
    const t = setTimeout(async () => {
      try {
        const api = (window as any).cc2desk
        const res = await api.completeFiles(cwd, q)
        if (!cancelled) setFileItems(res)
      } catch {
        if (!cancelled) setFileItems([])
      } finally {
        if (!cancelled) setFileLoading(false)
      }
    }, 150)
    return () => {
      cancelled = true
      clearTimeout(t)
    }
  }, [fileMenuOpen, hit?.query, cwd])

  // token 变了重置文件菜单高亮
  useEffect(() => {
    setFileHl(0)
  }, [hit?.query])

  const pick = (name: string) => {
    if (!hit) return
    const before = input.slice(0, hit.start)
    const after = input.slice(caret)
    const newText = before + '/' + name + ' ' + after
    setInput(newText)
    const pos = (before + '/' + name + ' ').length
    setDismissed(true)
    requestAnimationFrame(() => {
      const ta = taRef.current
      if (ta) {
        ta.focus()
        ta.setSelectionRange(pos, pos)
      }
    })
  }

  // @ 文件：把 @query 替换成 @path（保留光标后的文本）
  const pickFile = (path: string) => {
    if (!hit) return
    const before = input.slice(0, hit.start)
    const after = input.slice(caret)
    const newText = before + '@' + path + ' ' + after
    setInput(newText)
    const pos = (before + '@' + path + ' ').length
    setFileDismissed(true)
    requestAnimationFrame(() => {
      const ta = taRef.current
      if (ta) {
        ta.focus()
        ta.setSelectionRange(pos, pos)
      }
    })
  }

  // 发送并记入历史（↑ 能翻到刚发过的）。onSend 内部会 trim + 判空。
  const doSend = () => {
    const t = input.trim()
    if (t) setHistory((h) => [t, ...h])
    onSend()
  }

  const onKey = (e: React.KeyboardEvent) => {
    if (fileMenuOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setFileHl((h) => (fileItems.length ? (h + 1) % fileItems.length : 0))
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setFileHl((h) => (fileItems.length ? (h - 1 + fileItems.length) % fileItems.length : 0))
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        pickFile(fileItems[fileHl] ?? '')
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setFileDismissed(true)
        return
      }
    }
    if (menuOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setHl((h) => (items.length ? (h + 1) % items.length : 0))
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setHl((h) => (items.length ? (h - 1 + items.length) % items.length : 0))
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        pick(items[hl]?.name ?? '')
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        setDismissed(true)
        return
      }
      // 其它键：让字符进输入框（会更新 query）
    }
    // Alt+Enter 换行（对齐 TUI）：光标处插 \n，不发送。Shift+Enter 也换行（习惯保留）。
    if (e.key === 'Enter' && (e.altKey || e.shiftKey)) {
      e.preventDefault()
      const ta = taRef.current
      if (!ta) return
      const s = ta.selectionStart ?? input.length
      const en = ta.selectionEnd ?? input.length
      const next = input.slice(0, s) + '\n' + input.slice(en)
      setInput(next)
      const pos = s + 1
      requestAnimationFrame(() => {
        ta.focus()
        ta.setSelectionRange(pos, pos)
      })
      return
    }
    // ↑↓ 历史输入（对齐 TUI）：菜单开着时上面已处理；这里处理无菜单时。
    // 多行：首行↑进历史 / 尾行↓进历史；中间行不拦，让光标在文本里上下移。
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const ta = taRef.current
      if (!ta) return
      const s = ta.selectionStart ?? input.length
      const en = ta.selectionEnd ?? input.length
      const before = input.slice(0, s)
      const lineStart = before.lastIndexOf('\n') + 1
      const lineEnd = input.indexOf('\n', s)
      const atLineStart = s === lineStart
      const atLineEnd = en === (lineEnd === -1 ? input.length : lineEnd)
      const up = e.key === 'ArrowUp'
      const apply = (text: string) => {
        setInput(text)
        requestAnimationFrame(() => {
          const t = taRef.current
          if (t) {
            t.focus()
            const n = text.length
            t.setSelectionRange(n, n)
          }
        })
      }
      if (up && atLineStart) {
        e.preventDefault()
        if (history.length === 0) return
        if (histIdxRef.current === -1) {
          draftRef.current = input
          histIdxRef.current = 0
        } else if (histIdxRef.current < history.length - 1) {
          histIdxRef.current++
        }
        apply(history[histIdxRef.current])
        return
      }
      if (!up && atLineEnd) {
        e.preventDefault()
        if (histIdxRef.current === -1) return
        if (histIdxRef.current > 0) {
          histIdxRef.current--
          apply(history[histIdxRef.current])
        } else {
          histIdxRef.current = -1
          apply(draftRef.current)
        }
        return
      }
      // 中间行：不拦，光标上下移（默认行为）
      return
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      doSend()
    }
  }

  const placeholder = readOnly
    ? 'SSH 远程会话 · 暂不能继续对话'
    : busy
      ? '正在生成… 点停止可中断'
      : hasSelection
        ? '输入消息，/ 命令，Enter 发送，Shift+Enter 换行'
        : '先选一个会话'

  return (
    <div className="chat">
      <div className="chat-head">
        <span className="title">{title || '对话'}</span>
        <span className="status">{STATUS_TEXT[status]}</span>
      </div>
      {errMsg && (
        <div className="error-banner" title={errMsg}>
          ⚠ {errMsg}
        </div>
      )}
      {pendingPerm && (
        <div className="perm-card">
          <div className="perm-head">
            <span className="perm-tool">{pendingPerm.toolName}</span>
            {pendingPerm.title && <span className="perm-title">{pendingPerm.title}</span>}
          </div>
          {pendingPerm.description && <div className="perm-desc">{pendingPerm.description}</div>}
          {(() => {
            const sum = summarizeInput(pendingPerm.toolName, pendingPerm.input)
            return sum ? <div className="perm-input" title={sum}>{sum}</div> : null
          })()}
          <div className="perm-actions">
            {pendingPerm.suggestions && pendingPerm.suggestions.length > 0 && (
              <button
                className="perm-btn always"
                onClick={() => onPermRespond?.(pendingPerm.toolUseID, 'allow', true)}
              >
                总是允许
              </button>
            )}
            <button className="perm-btn allow" onClick={() => onPermRespond?.(pendingPerm.toolUseID, 'allow', false)}>
              允许
            </button>
            <button className="perm-btn deny" onClick={() => onPermRespond?.(pendingPerm.toolUseID, 'deny', false)}>
              拒绝
            </button>
          </div>
        </div>
      )}
      <div
        className="messages"
        onContextMenu={(e) => {
          e.preventDefault()
          setMenu({ x: e.clientX, y: e.clientY })
          // 探测剪贴板（有图/有文本），菜单据此显示"粘贴"/"粘贴图片"
          setClipReady(false)
          void (window as any).cc2desk
            .clipboardState()
            .then((s: { hasImage: boolean; hasText: boolean }) => {
              setClipState(s)
              setClipReady(true)
            })
            .catch(() => setClipReady(true))
        }}
      >
        {!hasSelection && (
          <div className="empty">
            <h1>◆ cc2desk</h1>
            <div>从左侧选一个会话，或点"+ 新建会话"开始。</div>
          </div>
        )}
        {messages.map((m) => (
          <Message key={m.id} m={m} onOpenFile={onOpenFile} />
        ))}
        <div ref={bottomRef} />
      </div>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={(() => {
            const items: { label: string; disabled?: boolean; onClick: () => void }[] = [
              {
                label: '复制',
                disabled: !window.getSelection()?.toString(),
                onClick: () => copyText(window.getSelection()?.toString() ?? '')
              }
            ]
            // 按剪贴板内容显示粘贴项：有文本→"粘贴"，有图→"粘贴图片"，都有→两个都显示。
            // 探测没完成前（clipReady=false）不显示，避免闪现上一次的旧项。
            if (clipReady) {
              if (clipState.hasText) {
                items.push({
                  label: '粘贴',
                  onClick: async () => {
                    // 习惯：选中了文字就直接粘选区（省掉"复制"那一步）；没选区才读剪贴板。
                    const t = window.getSelection()?.toString() || (await pasteText())
                    if (!t) return
                    const ta = taRef.current
                    if (!ta) return
                    const start = ta.selectionStart ?? input.length
                    const end = ta.selectionEnd ?? input.length
                    const next = input.slice(0, start) + t + input.slice(end)
                    setInput(next)
                    const pos = start + t.length
                    requestAnimationFrame(() => {
                      ta.focus()
                      ta.setSelectionRange(pos, pos)
                    })
                  }
                })
              }
              if (clipState.hasImage) {
                items.push({
                  label: '粘贴图片',
                  onClick: async () => {
                    try {
                      const img = await (window as any).cc2desk.readClipboardImage()
                      if (!img?.data) return
                      const res = await (window as any).cc2desk.savePastedImage(cwd, host, img.data, img.mime)
                      if (!res?.path) return
                      const ta = taRef.current
                      const s = ta?.selectionStart ?? input.length
                      const en = ta?.selectionEnd ?? input.length
                      setInput(input.slice(0, s) + res.path + input.slice(en))
                      const pos = s + res.path.length
                      requestAnimationFrame(() => {
                        const t = taRef.current
                        if (t) {
                          t.focus()
                          t.setSelectionRange(pos, pos)
                        }
                      })
                    } catch (err) {
                      console.error('[cc2desk] 粘贴图片失败', err)
                    }
                  }
                })
              }
            }
            return items
          })()}
        />
      )}
      <div className="composer">
        <div className="box-wrap">
          {fileMenuOpen && (
            <FileMenu
              open={fileMenuOpen}
              items={fileItems}
              loading={fileLoading}
              hl={fileHl}
              onHlChange={setFileHl}
              onPick={pickFile}
            />
          )}
          {menuOpen && (
            <CommandMenu
              open={menuOpen}
              query={hit?.query ?? ''}
              items={items}
              loading={false}
              hl={hl}
              onHlChange={setHl}
              onPick={pick}
              onClose={() => setDismissed(true)}
            />
          )}
          <div className="box">
            <textarea
              ref={taRef}
              value={input}
              placeholder={placeholder}
              onChange={(e) => {
                setInput(e.target.value)
                setCaret(e.target.selectionStart)
              }}
              onSelect={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart)}
              onKeyDown={onKey}
              onPaste={async (e) => {
                // 粘贴图片：stream-json 的 user 消息只认纯文本，内嵌不了图片块。
                // 折中：存到磁盘（cwd 下，claude 用 Read 能"看到"），在输入框插入路径引用。
                // 先查 DOM paste 事件的 items（只暴露 PNG/JPEG/GIF/WebP）；查不到且剪贴板
                // 也没文本时，走 Electron 原生 clipboard.readImage() 兜底（Windows 原生位图
                // CF_BITMAP 不出现在 DOM items 里，这是"Ctrl+V 没反应"的常见根因）。
                const api = (window as any).cc2desk
                const insertPath = (p: string) => {
                  const ta = taRef.current
                  const s = ta?.selectionStart ?? input.length
                  const en = ta?.selectionEnd ?? input.length
                  setInput(input.slice(0, s) + p + input.slice(en))
                  const pos = s + p.length
                  requestAnimationFrame(() => {
                    const t = taRef.current
                    if (t) {
                      t.focus()
                      t.setSelectionRange(pos, pos)
                    }
                  })
                }
                const save = async (data: ArrayBuffer, mime: string) => {
                  const res = await api.savePastedImage(cwd, host, data, mime)
                  if (res?.path) insertPath(res.path)
                }
                const items = e.clipboardData?.items
                const list = items ? Array.from(items) : []
                const imgItem = list.find((it) => it.type.startsWith('image/'))
                const hasText = list.some((it) => it.type.startsWith('text/'))
                if (imgItem) {
                  e.preventDefault()
                  const file = imgItem.getAsFile()
                  if (!file) return
                  try {
                    await save(await file.arrayBuffer(), imgItem.type)
                  } catch (err) {
                    console.error('[cc2desk] 粘贴图片失败', err)
                  }
                  return
                }
                // 没有 DOM 图：剪贴板连文本都没暴露 = 大概率是原生位图 → 原生读兜底。
                // 有文本 = 用户在粘文本，别误插图片路径。
                if (!hasText) {
                  try {
                    const img = await api.readClipboardImage()
                    if (img?.data) {
                      e.preventDefault()
                      await save(img.data, img.mime)
                    }
                  } catch (err) {
                    console.error('[cc2desk] 读剪贴板图片失败', err)
                  }
                }
              }}
              disabled={!hasSelection || readOnly}
              rows={1}
            />
            {busy ? (
              <button className="stop" onClick={onStop} title="停止">
                ⏹ 停止
              </button>
            ) : (
              <button onClick={doSend} disabled={!hasSelection || readOnly || !input.trim()}>
                发送
              </button>
            )}
          </div>
        </div>
        <div className="hint">
          {readOnly
            ? '该会话在 SSH 远程上 · 暂仅可查看历史'
            : 'Windows / WSL 会话 · 工具卡片 + 代码高亮 + / 命令 + @ 引用文件'}
        </div>
      </div>
    </div>
  )
}
