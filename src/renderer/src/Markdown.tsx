// Markdown 渲染：react-markdown + remark-gfm（表格）+ shiki（代码高亮）+ 文件可点击。
// 抄 DESIGN-UI.md §4。raw HTML 不渲染（不挂 rehype-raw），外链只放行 http(s)。
import { useEffect, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { ensureLang, getHighlighter } from './shiki'

interface Props {
  text: string
  onOpenFile?: (path: string, line?: number) => void
  // 流式期间为 true：代码块跳过 shiki 高亮（对"增长中的代码块"每次 partial 都整段重高亮是
  // O(n²) 大头），改用纯 <pre> 占位；完整消息到达后由 Message 组件做一次性富渲染（含高亮）。
  streaming?: boolean
}

// 行内 code 是否"长得像文件路径"（Phase 1.5 启发式；Phase 2 接查看器后可换成真实存在性检查）
function looksLikeFilePath(s: string): boolean {
  if (!s || s.length > 200) return false
  if (/\s/.test(s)) return false
  if (s.includes('://')) return false
  // 含路径分隔符，或带常见扩展名
  if (/[\\/]/.test(s)) return true
  return /\.(ts|tsx|js|jsx|json|md|css|scss|html|py|go|rs|java|c|cpp|h|rb|php|sh|yml|yaml|toml|sql|txt|vue|svelte)$/i.test(s)
}

// 从 `path:12` / `path#L12` 里拆出行号
function splitLine(s: string): { path: string; line?: number } {
  const m = /:(\d+)$|#L?(\d+)$/.exec(s)
  if (m) {
    const line = parseInt(m[1] ?? m[2], 10)
    return { path: s.slice(0, m.index), line }
  }
  return { path: s }
}

function FileCode({ text, onOpenFile }: { text: string; onOpenFile?: (p: string, l?: number) => void }): JSX.Element {
  if (!looksLikeFilePath(text) || !onOpenFile) {
    return <code>{text}</code>
  }
  const { path, line } = splitLine(text)
  return (
    <code
      className="file-mention"
      title={`打开 ${path}`}
      onClick={(e) => {
        e.stopPropagation()
        onOpenFile(path, line)
      }}
    >
      {text}
    </code>
  )
}

// 代码块：shiki 高亮 + 语言标签 + 复制按钮
function CodeBlock({ lang, code, streaming }: { lang: string; code: string; streaming?: boolean }): JSX.Element {
  const [html, setHtml] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    // 流式期间不高亮：代码块在增长，每次 partial 整段重跑 shiki 是 O(n²) 大头。
    // 直接留空 → 下方走纯 <pre> 占位；完整消息到达后 streaming=false，这里才真正高亮。
    if (streaming) {
      setHtml(null)
      return
    }
    let cancelled = false
    setHtml(null)
    ;(async () => {
      const h = await getHighlighter()
      // 按需加载该语言（shiki 不再预载 25 种语法，省 ~50-100MB 常驻内存）。
      // 不认识的语言 → 降级 plaintext（'text' 同样按需加载）。
      const ok = await ensureLang(lang)
      if (cancelled) return
      const useLang = ok ? lang : 'text'
      if (!ok) await ensureLang('text')
      if (cancelled) return
      try {
        setHtml(h.codeToHtml(code, { lang: useLang, theme: 'c2d-dark' }))
      } catch {
        setHtml(null)
      }
    })().catch(() => {
      if (!cancelled) setHtml(null)
    })
    return () => {
      cancelled = true
    }
  }, [code, lang, streaming])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      /* ignore */
    }
  }

  return (
    <div className="codeblock">
      <div className="codeblock-bar">
        <span className="codeblock-lang">{lang}</span>
        <button className="codeblock-copy" onClick={copy}>
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      {html ? (
        <div className="codeblock-body" dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <pre className="codeblock-plain">
          <code>{code}</code>
        </pre>
      )}
    </div>
  )
}

export function Markdown({ text, onOpenFile, streaming }: Props): JSX.Element {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        // 拆掉 pre，让 code 成为块级代码的顶层，靠 className 判语言
        pre: ({ children }) => <>{children}</>,
        code(props) {
          const { children, className, node, ...rest } = props as any
          const match = /language-(\w+)/.exec(className || '')
          const code = String(children).replace(/\n$/, '')
          const isBlock = match || code.includes('\n')
          if (isBlock) {
            return <CodeBlock lang={match?.[1] ?? 'text'} code={code} streaming={streaming} />
          }
          return <FileCode text={code} onOpenFile={onOpenFile} />
        },
        a(props) {
          const { href, children } = props as any
          // 只放行 http(s)，禁 javascript: 等
          if (typeof href === 'string' && /^https?:\/\//i.test(href)) {
            return (
              <a href={href} target="_blank" rel="noreferrer noopener">
                {children}
              </a>
            )
          }
          return <span>{children}</span>
        }
      }}
    >
      {text}
    </ReactMarkdown>
  )
}
