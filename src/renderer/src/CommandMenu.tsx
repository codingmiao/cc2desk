// / 命令补全菜单（纯展示）。键盘/高亮状态由 ChatView 持有（onKey 里处理），
// 这里只负责渲染 + 鼠标 hover/click。抄 harness ui-input-trigger/core/menu.ts 的交互：
// 弹在输入框上方、分组、stale-while-revalidate、全空自动关。
import { useEffect, useRef } from 'react'

export interface CommandItem {
  name: string // 不含前导 /
  desc?: string
}

interface Props {
  open: boolean
  query: string
  items: CommandItem[] // 已按 query 过滤
  loading: boolean
  hl: number
  onHlChange: (i: number) => void
  onPick: (name: string) => void
  onClose: () => void
}

export function CommandMenu({ open, items, loading, hl, onHlChange, onPick }: Props): JSX.Element | null {
  const listRef = useRef<HTMLDivElement>(null)

  // 高亮越界时收回
  useEffect(() => {
    if (hl >= items.length && items.length > 0) onHlChange(0)
  }, [items.length, hl, onHlChange])

  // 高亮项滚进视野
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${hl}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [hl])

  if (!open) return null
  // 全空自动关（loading 时不关，避免闪空）
  if (!loading && items.length === 0) return null

  const pick = (i: number) => {
    const it = items[i]
    if (it) onPick(it.name)
  }

  return (
    <div className="cmdmenu" ref={listRef}>
      <div className="cmdmenu-title">斜杠命令 · 输入 / 触发</div>
      {loading && items.length === 0 && <div className="cmdmenu-empty">加载中…</div>}
      {!loading && items.length === 0 && <div className="cmdmenu-empty">无匹配命令</div>}
      {items.map((it, i) => (
        <div
          key={it.name}
          data-idx={i}
          className={`cmdmenu-item ${i === hl ? 'hl' : ''}`}
          onMouseEnter={() => onHlChange(i)}
          onClick={() => pick(i)}
        >
          <span className="cmdmenu-name">/{it.name}</span>
          {it.desc && <span className="cmdmenu-desc">{it.desc}</span>}
        </div>
      ))}
    </div>
  )
}
