// shiki 高亮器（懒加载 + 单例）。主题色对齐 DESIGN-UI.md §2.2 的 --c2d-code-* token。
import { createHighlighter, type Highlighter } from 'shiki'

// 常用语言；没列到的语言 codeToHtml 会抛错，CodeBlock 里降级成 plaintext。
const LANGS = [
  'js', 'ts', 'tsx', 'jsx', 'json', 'bash', 'sh', 'shell', 'python', 'py',
  'css', 'scss', 'html', 'xml', 'md', 'markdown', 'yaml', 'toml', 'sql',
  'go', 'rust', 'rs', 'java', 'c', 'cpp', 'ruby', 'rb', 'php',
  'diff', 'text', 'plaintext'
]

// 自定义主题：GitHub dark 底 + 我们的 token 配色
const c2dTheme = {
  name: 'c2d-dark',
  type: 'dark' as const,
  colors: {
    'editor.background': '#010409',
    'editor.foreground': '#adb5bd',
    'lineHighlight.background': '#161b22',
    'editorLineNumber.foreground': '#6e7681'
  },
  tokenColors: [
    { scope: ['comment', 'punctuation.definition.comment'], settings: { foreground: '#adb5bd', fontStyle: 'italic' } },
    { scope: ['string', 'string.quoted', 'markup.raw.inline'], settings: { foreground: '#69db7c' } },
    { scope: ['keyword', 'storage', 'storage.type', 'keyword.control'], settings: { foreground: '#faa2c1' } },
    { scope: ['constant', 'constant.language', 'variable.other.constant', 'constant.numeric'], settings: { foreground: '#4dabf7' } },
    { scope: ['entity.name.function', 'support.function'], settings: { foreground: '#b197fc' } },
    { scope: ['variable.parameter'], settings: { foreground: '#ffa94d' } },
    { scope: ['entity.name.tag', 'support.type', 'support.class', 'entity.name.type'], settings: { foreground: '#4dabf7' } },
    { scope: ['punctuation', 'punctuation.definition'], settings: { foreground: '#ced4da' } },
    { scope: ['markup.link', 'string.other.link'], settings: { foreground: '#74c0fc' } }
  ]
}

let highlighterPromise: Promise<Highlighter> | null = null

export function getHighlighter(): Promise<Highlighter> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighter({ themes: [c2dTheme], langs: LANGS })
  }
  return highlighterPromise
}
