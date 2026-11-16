// @ 文件补全菜单（纯展示）。键盘/高亮状态由 ChatView 持有，这里只渲染 + hover/click。
// 交互抄 CommandMenu：弹在输入框上方、stale-while-revalidate、全空自动关。
import { useEffect, useRef } from 'react'

interface Props {
  open: boolean
  items: string[] // 相对路径
  loading: boolean
  hl: number
  onHlChange: (i: number) => void
  onPick: (path: string) => void
}

export function FileMenu({ open, items, loading, hl, onHlChange, onPick }: Props): JSX.Element | null {
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (hl >= items.length && items.length > 0) onHlChange(0)
  }, [items.length, hl, onHlChange])

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${hl}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [hl])

  if (!open) return null
  if (!loading && items.length === 0) return null

  const pick = (i: number) => {
    const it = items[i]
    if (it) onPick(it)
  }

  return (
    <div className="cmdmenu" ref={listRef}>
      <div className="cmdmenu-title">@ 引用文件 · 输入 @ 触发</div>
      {loading && items.length === 0 && <div className="cmdmenu-empty">加载中…</div>}
      {!loading && items.length === 0 && <div className="cmdmenu-empty">无匹配文件</div>}
      {items.map((p, i) => (
        <div
          key={p}
          data-idx={i}
          className={`cmdmenu-item ${i === hl ? 'hl' : ''}`}
          onMouseEnter={() => onHlChange(i)}
          onClick={() => pick(i)}
        >
          <span className="cmdmenu-name">@{p}</span>
        </div>
      ))}
    </div>
  )
}
