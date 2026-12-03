// @ 补全菜单（纯展示）：技能在前、文件在后。键盘/高亮状态由 ChatView 持有，这里只渲染 + hover/click。
// 交互抄 CommandMenu：弹在输入框上方、stale-while-revalidate、全空自动关。
import { useEffect, useRef } from 'react'

export interface AtItem {
  key: string // React key（技能 = skill:<name>，文件 = path）
  insert: string // 选中后写进输入框的串（技能名 / 相对路径）
  desc?: string // 技能：frontmatter description
  kind: 'file' | 'skill'
}

interface Props {
  open: boolean
  items: AtItem[]
  loading: boolean
  hl: number
  onHlChange: (i: number) => void
  onPick: (item: AtItem) => void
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
      <div className="cmdmenu-title">@ 引用 · 技能 / 文件</div>
      {loading && items.length === 0 && <div className="cmdmenu-empty">加载中…</div>}
      {!loading && items.length === 0 && <div className="cmdmenu-empty">无匹配文件</div>}
      {items.map((it, i) => (
        <div
          key={it.key}
          data-idx={i}
          data-kind={it.kind}
          className={`cmdmenu-item ${i === hl ? 'hl' : ''}`}
          onMouseEnter={() => onHlChange(i)}
          onClick={() => pick(i)}
        >
          <span className="cmdmenu-name">@{it.insert}</span>
          {it.kind === 'skill' && <span className="cmdmenu-tag">技能</span>}
          {it.desc && <span className="cmdmenu-desc">{it.desc}</span>}
        </div>
      ))}
    </div>
  )
}
