// 通用右键菜单（复用 .ctx-menu / .ctx-item 样式）。定位夹在视口内，点空白关闭。
export interface CtxItem {
  label: string
  onClick: () => void
  danger?: boolean
  disabled?: boolean
}

interface Props {
  x: number
  y: number
  items: CtxItem[]
  onClose: () => void
}

export function ContextMenu({ x, y, items, onClose }: Props): JSX.Element {
  const W = 160
  const H = items.length * 32 + 8
  const left = Math.max(0, Math.min(x, window.innerWidth - W - 8))
  const top = Math.max(0, Math.min(y, window.innerHeight - H - 8))
  return (
    <>
      <div className="ctx-backdrop" onClick={onClose} />
      <div className="ctx-menu" style={{ left, top }}>
        {items.map((it, i) => (
          <div
            key={i}
            className={`ctx-item ${it.danger ? 'danger' : ''} ${it.disabled ? 'disabled' : ''}`}
            onClick={() => {
              if (it.disabled) return
              it.onClick()
              onClose()
            }}
          >
            {it.label}
          </div>
        ))}
      </div>
    </>
  )
}
