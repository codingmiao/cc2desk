import { createElement, type CSSProperties } from 'react'

// 16px 线性图标（描边 1.5，跟随文字颜色 currentColor）。用来替掉界面上的 emoji 字符：
// emoji 由字体渲染，不同机器长得不一样、基线忽高忽低，也没法跟强调色联动。
//
// 用法：<Icon name="folder" />，可选 size / className / style。

// 每个图标 = viewBox 0 0 16 16 里的若干自闭合 SVG 图元
const P = {
  plus: '<path d="M8 3v10M3 8h10"/>',
  clock: '<circle cx="8" cy="8" r="6"/><path d="M8 4.5V8l2.5 1.5"/>',
  swap: '<path d="M3 5.5h10M10.5 3 13 5.5 10.5 8M13 10.5H3M5.5 8 3 10.5 5.5 13"/>',
  gear: '<circle cx="8" cy="8" r="2.2"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4"/>',
  'chev-r': '<path d="M6 3.5 10.5 8 6 12.5"/>',
  'chev-d': '<path d="M3.5 6 8 10.5 12.5 6"/>',
  'chev-u': '<path d="M3.5 10 8 5.5 12.5 10"/>',
  search: '<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14"/>',
  refresh: '<path d="M13 8a5 5 0 1 1-1.5-3.5M13 2.5v3h-3"/>',
  folder: '<path d="M2 4.5a1 1 0 0 1 1-1h3.5l1.5 1.5h5a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z"/>',
  'folder-open': '<path d="M2 5V4a1 1 0 0 1 1-1h3.2l1.3 1.5H13a1 1 0 0 1 1 1v1M2 12.5 4 6.5h10l-2 6z"/>',
  dots: '<circle cx="3.5" cy="8" r="1.1" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none"/><circle cx="12.5" cy="8" r="1.1" fill="currentColor" stroke="none"/>',
  file: '<path d="M4 2h5l3.5 3.5V14H4z"/><path d="M9 2v4h3.5"/>',
  'file-text': '<path d="M4 2h5l3.5 3.5V14H4z"/><path d="M9 2v4h3.5M6 9h4M6 11.5h4"/>',
  route: '<circle cx="4" cy="12" r="1.6"/><circle cx="12" cy="4" r="1.6"/><path d="M4 10.4V8a3 3 0 0 1 3-3h3.4"/>',
  'arrow-up': '<path d="M8 13V3M3.5 7.5 8 3l4.5 4.5"/>',
  stop: '<rect x="3.5" y="3.5" width="9" height="9" rx="1.5" fill="currentColor" stroke="none"/>',
  close: '<path d="M4 4l8 8M12 4l-8 8"/>',
  play: '<path d="M5.5 3.5v9l7-4.5z" fill="currentColor" stroke="none"/>',
  check: '<path d="M3 8.5l3 3 7-7"/>',
  sparkles: '<path d="M6.5 2l1.2 3.3L11 6.5 7.7 7.7 6.5 11 5.3 7.7 2 6.5l3.3-1.2z"/><path d="M12 9.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/>',
  plug: '<path d="M5.5 2.5v3M10.5 2.5v3M4 5.5h8v2.5a4 4 0 0 1-8 0zM8 12v1.5"/>',
  bot: '<rect x="3" y="5" width="10" height="8" rx="2"/><path d="M8 5V2.5M6.2 9h.01M9.8 9h.01M6.5 11h3"/>',
  terminal: '<path d="M3 5l3 3-3 3M8 11.5h5"/>',
  layout: '<rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M6.5 3v10"/>',
  panel: '<rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M10 3v10"/>',
  branch: '<path d="M5 13.5V9a3 3 0 0 1 3-3h3.5"/><path d="M9.5 3.5 12.5 6 9.5 8.5"/>',
  list: '<path d="M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01"/>',
  info: '<circle cx="8" cy="8" r="6"/><path d="M8 7.5V11M8 5h.01"/>',
  box: '<path d="M2.5 5 8 2.5 13.5 5v6L8 13.5 2.5 11zM2.5 5 8 7.5 13.5 5M8 7.5v6"/>',
  // ---- 2026-12-04 第二轮：替掉对话区 / 卡片 / 弹窗里当图标用的 emoji ----
  wrench: '<path d="M10.5 2.2a3.3 3.3 0 0 0-3.9 4.4L2.4 10.8a1.6 1.6 0 0 0 2.3 2.3l4.2-4.2a3.3 3.3 0 0 0 4.4-3.9l-2.2 2.2-2.1-.5-.5-2.1z"/>',
  book: '<path d="M2.5 3.5h4a2 2 0 0 1 2 2V13a1.5 1.5 0 0 0-1.5-1.5h-4.5zM13.5 3.5h-4a2 2 0 0 0-2 2V13a1.5 1.5 0 0 1 1.5-1.5h4.5z"/>',
  pencil: '<path d="M9.5 3.5l3 3M2.5 13.5l.8-3.6 7.7-7.7a1.2 1.2 0 0 1 1.7 0l1.1 1.1a1.2 1.2 0 0 1 0 1.7l-7.7 7.7z"/>',
  globe: '<circle cx="8" cy="8" r="6"/><path d="M2 8h12M8 2a9 9 0 0 1 0 12M8 2a9 9 0 0 0 0 12"/>',
  puzzle: '<path d="M5.5 3.5a1.5 1.5 0 0 1 3 0V4.5h2a1 1 0 0 1 1 1v2h1a1.5 1.5 0 0 1 0 3h-1v2a1 1 0 0 1-1 1h-2v-1a1.5 1.5 0 0 0 0-3v-1h-2a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1z"/>',
  'check-square': '<rect x="2.5" y="2.5" width="11" height="11" rx="2"/><path d="M5.5 8l2 2 3.5-4"/>',
  brain: '<path d="M8 3a2 2 0 0 0-2 2 2 2 0 0 0-2 2 2 2 0 0 0-1 1.7A1.8 1.8 0 0 0 5 10.5c0 1.2.9 2 2 2h1M8 3a2 2 0 0 1 2 2 2 2 0 0 1 2 2 2 2 0 0 1 1 1.7 1.8 1.8 0 0 1-2 1.8c0 1.2-.9 2-2 2H8M8 3v9.5"/>',
  compass: '<circle cx="8" cy="8" r="6"/><path d="M10.5 5.5l-1.5 4-4 1.5 1.5-4z"/>',
  clipboard: '<path d="M6 3.5H4.5a1 1 0 0 0-1 1V13a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V4.5a1 1 0 0 0-1-1H10"/><rect x="6" y="2" width="4" height="2.5" rx="0.8"/><path d="M5.5 8h5M5.5 11h3"/>',
  bell: '<path d="M8 2.5A3.5 3.5 0 0 0 4.5 6c0 3-1.5 4.5-1.5 4.5h10S11.5 9 11.5 6A3.5 3.5 0 0 0 8 2.5M6.8 13a1.3 1.3 0 0 0 2.4 0"/>',
  alert: '<path d="M8 2.5 14 13H2z"/><path d="M8 6.5v3M8 11.2h.01"/>',
  message: '<path d="M13.5 9.5a1.5 1.5 0 0 1-1.5 1.5H6l-3 2.5V4a1.5 1.5 0 0 1 1.5-1.5H12A1.5 1.5 0 0 1 13.5 4z"/>',
  question: '<circle cx="8" cy="8" r="6"/><path d="M6.2 6a1.9 1.9 0 1 1 2.6 1.8c-.6.3-.8.7-.8 1.4M8 11.3h.01"/>',
  paperclip: '<path d="M11 7.5 7.3 11.2a2.3 2.3 0 0 1-3.3-3.3l5-5a1.5 1.5 0 0 1 2.1 2.1l-4.8 4.8a.8.8 0 0 1-1.1-1.1L9.5 4.5"/>',
  antenna: '<path d="M5 5.5a4.2 4.2 0 0 1 6 0M3.2 3.5a6.8 6.8 0 0 1 9.6 0M8 8v5.5M6 13.5h4"/><circle cx="8" cy="7.5" r="0.9" fill="currentColor" stroke="none"/>',
  repeat: '<path d="M2.5 6.5V6a2 2 0 0 1 2-2h9M10.5 1.5 13.5 4l-3 2.5M13.5 9.5v.5a2 2 0 0 1-2 2h-9M5.5 14.5 2.5 12l3-2.5"/>',
  'file-plus': '<path d="M9 1.5H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5.5z"/><path d="M9 1.5v4h4M8 8v4M6 10h4"/>'
} as const

export type IconName = keyof typeof P

// 工具名 → 图标。工具卡、轨迹面板、子代理摘要共用这一张表（以前三处各写一份 emoji 表）。
export const TOOL_ICON: Record<string, IconName> = {
  Bash: 'wrench',
  Read: 'book',
  Write: 'pencil',
  Edit: 'pencil',
  MultiEdit: 'pencil',
  NotebookEdit: 'pencil',
  Grep: 'search',
  Glob: 'search',
  WebFetch: 'globe',
  WebSearch: 'globe',
  Task: 'puzzle',
  Agent: 'puzzle',
  TodoWrite: 'check-square',
  AskUserQuestion: 'question'
}
export const toolIcon = (name: string): IconName => TOOL_ICON[name] ?? 'sparkles'

type Prim = { tag: string; attrs: Record<string, string> }

// 把 "<path d="…" />" 这种字符串在模块加载时解析成 React 属性表（内容是写死的常量，不是用户输入）
function parse(src: string): Prim[] {
  const out: Prim[] = []
  const re = /<([a-z]+)((?:\s+[a-z-]+="[^"]*")*)\s*\/>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) {
    const attrs: Record<string, string> = {}
    const ar = /([a-z-]+)="([^"]*)"/g
    let a: RegExpExecArray | null
    while ((a = ar.exec(m[2]))) attrs[a[1]] = a[2]
    out.push({ tag: m[1], attrs })
  }
  return out
}

const SHAPES = Object.fromEntries(
  (Object.keys(P) as IconName[]).map((k) => [k, parse(P[k])])
) as Record<IconName, Prim[]>

export function Icon({
  name,
  size = 16,
  className,
  style
}: {
  name: IconName
  size?: number
  className?: string
  style?: CSSProperties
}): JSX.Element {
  return (
    <svg
      className={`ic${className ? ` ${className}` : ''}`}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={style}
    >
      {SHAPES[name].map((p, i) => {
        const { tag, attrs } = p
        return createElement(tag, { key: i, ...attrs })
      })}
    </svg>
  )
}
