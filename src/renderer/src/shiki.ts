// shiki 高亮器（懒加载 + 单例）。主题色对齐 DESIGN-UI.md §2.2 的 --c2d-code-* token。
import { createHighlighter, type Highlighter } from 'shiki'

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

// 高亮器单例：只带主题，**不预载任何语言语法**。
// 之前一次性 createHighlighter({langs: 25 种}) 会把 25 套文法全解析进内存（~50-100MB 常驻），
// 而实际一个会话只用到其中几种。改成按需 loadLanguage（见 ensureLang），首次高亮某语言时
// 才加载它，之后缓存复用。
export function getHighlighter(): Promise<Highlighter> {
  if (!highlighterPromise) {
    // langs: [] = 不预载任何语法（bundled createHighlighter 要求该键，空数组即"全按需"）。
    // 运行时 loadLanguage 仍可按 key 加载任意内置语言。
    highlighterPromise = createHighlighter({ themes: [c2dTheme], langs: [] })
  }
  return highlighterPromise
}

// 已加载语言集合（shiki 1.29 没有 hasLoadedLanguage，自己记）。
const loadedLangs = new Set<string>()

// 确保某语言已加载（幂等）。返回是否可用：false = 该语言 shiki 不认识（CodeBlock 降级 plaintext）。
// 已加载的语言直接返回 true，避免重复 loadLanguage 的开销。
export async function ensureLang(lang: string): Promise<boolean> {
  if (loadedLangs.has(lang)) return true
  const h = await getHighlighter()
  try {
    // lang 是运行时字符串（markdown 里 language-xxx 抓出来的），shiki 类型把它收窄成
    // bundled 字面量联合；运行时按 key 加载任意内置语言都合法，这里放宽类型。
    await h.loadLanguage(lang as never)
    loadedLangs.add(lang)
    return true
  } catch {
    return false
  }
}
