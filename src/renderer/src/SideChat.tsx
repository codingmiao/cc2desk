// P2 Side Chat（旁聊）抽屉：聊天区右侧滑入的独立小会话。
// 两种形态（App 侧决定）：
//   - fork  = 带主会话上下文分叉（SDK forkSession + resume，fork 点固定在打开时刻）
//   - clean = 同 cwd 干净上下文（隐藏新会话）
// 懒启动：首条消息才 startSession（App 的 sendSide 里做），之后照常 api.send。
// 同时只开一个；关闭抽屉 = 杀旁聊进程；side 会话写 sidecar side:true 不进侧栏。
import { useEffect, useRef, useState } from 'react'
import type { ChatMessage, PermissionRequest, SessionStatus } from '../../shared/types'
import { mergeMessages } from './merge'
import { Message, PermCard } from './ChatView'
import { Markdown } from './Markdown'
import { Icon } from './icons'

export type SideChatMode = 'clean' | 'fork'

export function SideChat({
  mode,
  baseTitle,
  forkPoint,
  messages,
  status,
  busy,
  errMsg,
  pendingPerm,
  stream,
  onSend,
  onPermRespond,
  onRefork,
  onClose
}: {
  mode: SideChatMode
  baseTitle: string
  forkPoint: string | null
  messages: ChatMessage[]
  status: SessionStatus
  busy: boolean
  errMsg: string
  pendingPerm?: PermissionRequest
  stream?: { text: string; thinking: string } | null
  onSend: (text: string) => void
  onPermRespond: (toolUseID: string, behavior: 'allow' | 'deny', always: boolean) => void
  onRefork: () => void
  onClose: () => void
}): JSX.Element {
  const [input, setInput] = useState('')
  const bottomRef = useRef<HTMLDivElement>(null)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  // 贴底跟随（与主视图 ChatView 同构）：上翻阅读历史时不被新消息/流式拽回底部，
  // 只有停在底部附近（<80px）才自动跟；自己刚发的消息无条件跳底。
  const stickRef = useRef(true)
  // 与主视图同构，分两层（见 ChatView）："是不是自己发的"只在新消息到达时判一次，
  // 流式 partial 仅贴底时跟随——否则流式期间往上翻一下就被拽回底部。
  const lastIdRef = useRef('')
  const wheelUpRef = useRef(0) // 滚轮往上手势的截止时刻（见 ChatView onScroll）
  useEffect(() => {
    const last = messages[messages.length - 1]
    const id = last ? last.id : ''
    if (id === lastIdRef.current) return
    lastIdRef.current = id
    const own = !!last && last.kind === 'user'
    if (own) stickRef.current = true
    if (own || stickRef.current) bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])
  useEffect(() => {
    // 流式期间用即时滚动（smooth 每 ~60ms 重启会抖）
    if (stickRef.current) bottomRef.current?.scrollIntoView({ behavior: 'auto' })
  }, [stream, busy])
  useEffect(() => {
    taRef.current?.focus()
  }, [])

  // tool_use + tool_result 合并成工具卡片（与主视图同构）
  const merged = mergeMessages(messages)

  const send = (): void => {
    const t = input.trim()
    if (!t || busy) return
    setInput('')
    onSend(t)
  }

  return (
    <div className="side-drawer">
      <div className="side-drawer-head">
        <span className="title" title={mode === 'fork' ? `分叉自「${baseTitle}」` : '干净上下文'}>
          旁聊 · {mode === 'fork' ? '带上下文' : '干净上下文'}
          {mode === 'fork' && forkPoint && <span className="side-fork-pt"> @{forkPoint.slice(0, 8)}</span>}
        </span>
        {mode === 'fork' && (
          <button className="side-btn" onClick={onRefork} title="丢弃当前旁聊，从主会话最新进展重新分叉">
            重新分叉
          </button>
        )}
        <button className="side-btn" onClick={onClose} title="关闭并结束旁聊进程">
          关闭
        </button>
      </div>
      {errMsg && (
        <div className="side-err" title={errMsg}>
          <Icon name="alert" size={14} />
          {errMsg}
        </div>
      )}
      {pendingPerm && <PermCard pendingPerm={pendingPerm} onPermRespond={onPermRespond} />}
      <div
        className="side-drawer-body"
        ref={bodyRef}
        onWheel={(e) => {
          // 滚轮往上：先解除贴底，不等滚动事件（见 ChatView）
          if (e.deltaY < 0) {
            stickRef.current = false
            wheelUpRef.current = Date.now() + 400
          }
        }}
        onScroll={() => {
          if (Date.now() < wheelUpRef.current) return
          const el = bodyRef.current
          if (el) stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
        }}
      >
        {merged.length === 0 && (
          <div className="side-hint">
            {mode === 'fork'
              ? '已带主会话上下文（分叉时刻为止），直接提问。'
              : '干净上下文（同目录新会话），不影响主会话。'}
          </div>
        )}
        {merged.map((m) => (
          <Message key={m.id} m={m} />
        ))}
        {/* P2B①：流式气泡（与主视图同构；完整消息到达后 App 清空 sideStream → 气泡消失） */}
        {stream && (stream.text || stream.thinking) && (
          <div className="msg assistant stream-bubble">
            <div className="avatar">◆</div>
            <div className="content">
              <div className="who">Claude</div>
              {stream.thinking && (
                // 默认收起，点击展开（与主视图一致）；标题 shimmer 表示还在输出
                <details className="think-block think-live">
                  <summary><Icon name="brain" /><span className="shimmer">思考中…</span></summary>
                  <div className="think-text">{stream.thinking}</div>
                </details>
              )}
              {stream.text && (
                <div className="md">
                  {/* streaming：流式期间代码块跳过 shiki 高亮（O(n²) 大头），完成后 Message 富渲染补上 */}
                  <Markdown text={stream.text} streaming />
                  <span className="stream-caret" />
                </div>
              )}
            </div>
          </div>
        )}
        <div ref={bottomRef} />
      </div>
      <div className="side-drawer-composer">
        <textarea
          ref={taRef}
          value={input}
          placeholder={busy ? '旁聊生成中…' : '问点什么…（Enter 发送，Shift+Enter 换行）'}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              send()
            }
          }}
        />
        <button disabled={busy || !input.trim()} onClick={send}>
          发送
        </button>
      </div>
    </div>
  )
}
