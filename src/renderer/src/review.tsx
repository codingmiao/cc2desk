// P2C 行评论回传：审阅清单（review list）的共享上下文 + 浮层面板。
// 设计：点 diff 行号 → 该行加入清单（{file, line, 行内容, 评论}）；可批量积累多文件多条；
// [回传给 Claude] 组装成一条 user 消息走现有发送通道（模型看得懂 file:line 引用并据此改）。
// 上下文独立成模块，避免 ChatView ↔ ToolCard 循环依赖（两者都从这里 import）。
import { createContext, useContext } from 'react'
import { Icon } from './icons'

// 一条审阅意见
export interface ReviewItem {
  file: string
  line: number // 新侧行号（改完后的文件行号，模型下一步操作以此为準）
  content: string // 引用的行内容（截断 80 字符，仅为模型定位辅助）
  comment: string // 用户填的意见
}

// DiffCard 通过它把"点行号"加进清单。add 用 useCallback 稳定，context 值不变 → 消息列表不重渲。
export const ReviewCtx = createContext<{
  add: (file: string, line: number, content: string) => void
} | null>(null)

export function useReview() {
  return useContext(ReviewCtx)
}

// 组装回传消息（编号列表，file:line + 引用行 + 意见）
export function buildReviewMessage(items: ReviewItem[]): string {
  const lines = items.map((it, i) => {
    const ref = it.content ? `「${it.content}」` : ''
    const cmt = it.comment.trim()
    return `${i + 1}. ${it.file}:${it.line} ${ref}${cmt ? ` — ${cmt}` : ''}`
  })
  return `请按以下审阅意见修改（逐条处理，完成后简述改动）：\n${lines.join('\n')}`
}

// 浮层面板：chat 右缘，列出清单 + 评论输入 + 回传/放弃。
export function ReviewPanel({
  items,
  onRemove,
  onComment,
  onSend,
  onDiscard,
  disabled
}: {
  items: ReviewItem[]
  onRemove: (i: number) => void
  onComment: (i: number, comment: string) => void
  onSend: () => void
  onDiscard: () => void
  disabled: boolean // 会话运行中 → 回传禁用（防打断；要打断用现有停止）
}): JSX.Element {
  return (
    <div className="review-panel">
      <div className="review-head">
        <span className="review-title"><Icon name="message" />审阅清单</span>
        <span className="review-count">{items.length}</span>
      </div>
      <div className="review-list">
        {items.map((it, i) => (
          <div className="review-item" key={i}>
            <div className="review-ref" title={`${it.file}:${it.line}`}>
              <a className="review-file">{it.file}</a>
              <span className="review-line">:{it.line}</span>
              <button className="review-del" title="移除这条" onClick={() => onRemove(i)}>
                ✕
              </button>
            </div>
            {it.content && <div className="review-content">「{it.content}」</div>}
            <textarea
              className="review-comment"
              placeholder="写点意见…"
              value={it.comment}
              onChange={(e) => onComment(i, e.target.value)}
            />
          </div>
        ))}
      </div>
      <div className="review-actions">
        <button className="review-send" disabled={disabled} onClick={onSend} title={disabled ? '会话运行中，先停止再回传' : ''}>
          回传给 Claude
        </button>
        <button className="review-discard" onClick={onDiscard}>
          放弃
        </button>
      </div>
    </div>
  )
}
