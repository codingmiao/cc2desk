import { useEffect, useRef, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'

// 应用内确认框：替代 window.confirm。
//
// 为什么不用 window.confirm：Electron 把它转成原生 TaskDialog（独立线程创建、以主窗口为 owner 的
// 模态框）。实测（Win10 + 中文输入法）该原生框关闭后，主窗口线程的键盘输入会坏掉一段时间——
// 字符键只剩 keydown/keyup、不再产生 keypress/字符输入，输入框打不了字，几十秒后才自行恢复，
// 期间点输入框 / 重开会话都没用。HTML 实现的确认框不离开渲染进程，没有这个问题。

type Opts = { okText?: string; cancelText?: string }

interface Pending {
  message: string
  okText: string
  cancelText: string
  resolve: (ok: boolean) => void
}

// 同时只显示一个；确认框开着时又来一个则排队。
const queue: Pending[] = []
let current: Pending | null = null
const listeners = new Set<() => void>()
let mounted = false

function emit() {
  for (const l of listeners) l()
}

function subscribe(l: () => void) {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

// 确认框挂在独立的 React root 上（不依赖主应用的 state，任何事件处理器里都能调）
function mount() {
  if (mounted) return
  mounted = true
  const el = document.createElement('div')
  el.className = 'confirm-host'
  document.body.appendChild(el)
  createRoot(el).render(<ConfirmHost />)
}

function settle(ok: boolean) {
  const done = current!
  current = queue.shift() ?? null
  emit()
  // 状态更新之后再 resolve：调用方的后续逻辑（关菜单 / 关弹窗 / 执行动作）在确认框卸载后跑
  queueMicrotask(() => done.resolve(ok))
}

function ConfirmHost() {
  const item = useSyncExternalStore(subscribe, () => current)
  const okRef = useRef<HTMLButtonElement>(null)
  const prevFocus = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!item) return
    prevFocus.current = document.activeElement as HTMLElement | null
    okRef.current?.focus()
    return () => {
      // 焦点还给确认前的元素（通常是输入框）
      prevFocus.current?.focus?.()
      prevFocus.current = null
    }
  }, [item])

  if (!item) return null
  return (
    <div
      className="modal-backdrop confirm-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) settle(false)
      }}
    >
      <div className="modal confirm-modal" role="alertdialog" aria-modal="true">
        <div className="confirm-msg">
          {item.message.split('\n').map((line, i) => (
            <div key={i}>{line || ' '}</div>
          ))}
        </div>
        <div className="actions">
          <button className="btn" onClick={() => settle(false)}>
            {item.cancelText}
          </button>
          <button ref={okRef} className="btn primary" onClick={() => settle(true)}>
            {item.okText}
          </button>
        </div>
      </div>
    </div>
  )
}

// 键盘：Esc = 取消；Enter = 确定（与原生框一致：默认按钮是"确定"）。挂在 document 捕获阶段，
// 只在确认框打开期间生效，并拦住主应用的全局快捷键。
document.addEventListener(
  'keydown',
  (e) => {
    if (!current) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopImmediatePropagation()
      ;(document.querySelector('.confirm-backdrop .actions .btn:not(.primary)') as HTMLElement | null)?.click()
    } else if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault()
      e.stopImmediatePropagation()
      ;(document.querySelector('.confirm-backdrop .actions .btn.primary') as HTMLElement | null)?.click()
    }
  },
  true
)

/**
 * 应用内确认框。返回 Promise<boolean>（true = 确定）。`message` 里的 \n 分行显示。
 */
export function confirm(message: string, opts: Opts = {}): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    mount()
    queue.push({ message, okText: opts.okText ?? '确定', cancelText: opts.cancelText ?? '取消', resolve })
    if (!current) {
      current = queue.shift()!
      emit()
    }
  })
}
