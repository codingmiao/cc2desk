// 文件查看器（Monaco 编辑 + 保存 + 外部修改检测）。
// 每个文件一个 Monaco model（全局缓存），切 tab 保留编辑/光标/撤销。
// 从文件树 / 对话文件链接 / 工具卡片打开（统一走 App 的 openFile）。
import { useEffect, useRef, useState } from 'react'
import { monaco, initMonaco } from './monaco'
import { modelCache, dirtySet } from './fileModelCache'
import { Markdown } from './Markdown'
import { Icon } from './icons'
import { IMAGE_MIME } from '../../shared/types'

const api = (window as any).cc2desk

// 扩展名 → Monaco 语言 id（没列到的降级 plaintext）
const EXT_MONACO: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  json: 'json', jsonc: 'json',
  md: 'markdown', markdown: 'markdown',
  css: 'css', scss: 'scss', less: 'less',
  html: 'html', htm: 'html', vue: 'html',
  xml: 'xml', svg: 'xml',
  yml: 'yaml', yaml: 'yaml',
  toml: 'ini', ini: 'ini',
  py: 'python',
  sh: 'shell', bash: 'shell', zsh: 'shell',
  go: 'go', rs: 'rust', java: 'java',
  c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', cc: 'cpp',
  rb: 'ruby', php: 'php', sql: 'sql'
}

function langOf(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? ''
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : ''
  return EXT_MONACO[ext] ?? 'plaintext'
}

// 把 Electron IPC 抛的原始错误串（"Error invoking remote method 'files:read': Error: ENOENT: ..."）
// 翻译成友好提示。ENOENT → 文件不存在；EACCES/EPERM → 无权限；EISDIR → 是目录；其余原样。
function friendlyErr(e: any, filePath: string): string {
  const raw = e?.message ?? String(e)
  if (/ENOENT/.test(raw)) return `文件不存在：${filePath}`
  if (/EACCES|EPERM/.test(raw)) return `无权限读取：${filePath}`
  if (/EISDIR/.test(raw)) return `这是个目录，不是文件：${filePath}`
  return raw
}

// model 缓存 / 脏标记 / disposeFileModel 都在 ./fileModelCache（monaco-free，App 直接 import，
// 不拖 monaco 进启动 chunk）。

interface Props {
  cwd: string
  filePath: string
  line?: number
  // 全屏态 + 切换回调（App 持有状态，铺满整个窗口）
  fullscreen?: boolean
  onToggleFullscreen?: () => void
  // 会话 host：ssh 走远端 daemon 读文件（wsl/windows 走 UNC/本地，忽略 sshHost）
  host?: string
  sshHost?: string
}

export function FileViewer({ cwd, filePath, line, fullscreen, onToggleFullscreen, host, sshHost }: Props): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const suppressRef = useRef(false) // 程序化 setValue 时不标脏
  const mtimeRef = useRef(0)
  const [err, setErr] = useState('')
  const [tooLarge, setTooLarge] = useState(false)
  const [binary, setBinary] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [stale, setStale] = useState(false)
  const [saving, setSaving] = useState(false)
  const [preview, setPreview] = useState(false)
  // 图片预览：data URL（null = 还没读到 / 读失败回落到二进制提示）
  const [imgUrl, setImgUrl] = useState<string | null>(null)
  const saveRef = useRef<() => void>(() => {})

  // md / html 才支持"编辑 / 预览"切换
  const ext = (filePath.split(/[\\/]/).pop() ?? '').split('.').pop()?.toLowerCase() ?? ''
  const canPreview = ext === 'md' || ext === 'markdown' || ext === 'html' || ext === 'htm'
  // 图片直接显示（不进 Monaco）。svg 是文本，照旧走编辑器。
  const isImage = !!IMAGE_MIME[ext]

  const loadImage = async (): Promise<void> => {
    const api = (window as any).cc2desk
    const r = await api.readImage(cwd, filePath, host, sshHost)
    mtimeRef.current = r.mtime
    setImgUrl(r.dataUrl)
  }
  // 切文件时重置预览态（避免上个文件的预览态串到新文件）
  useEffect(() => setPreview(false), [filePath])

  // 建编辑器（一次）
  useEffect(() => {
    initMonaco()
    const el = hostRef.current
    if (!el) return
    const ed = monaco.editor.create(el, {
      theme: 'c2d-dark',
      fontSize: 13,
      fontFamily: "'JetBrains Mono', 'Cascadia Code', Consolas, 'Microsoft YaHei', monospace",
      minimap: { enabled: false },
      automaticLayout: true,
      scrollBeyondLastLine: false,
      renderLineHighlight: 'line',
      padding: { top: 8 },
      tabSize: 2
    })
    editorRef.current = ed
    ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveRef.current())
    return () => {
      ed.dispose()
      editorRef.current = null
    }
  }, [])

  const save = async () => {
    const ed = editorRef.current
    const model = ed?.getModel()
    if (!ed || !model) return
    setSaving(true)
    try {
      await api.writeFile(cwd, filePath, model.getValue(), host, sshHost)
      dirtySet.delete(filePath)
      setDirty(false)
      setStale(false)
      const s = await api.statFile(cwd, filePath, host, sshHost)
      mtimeRef.current = s.mtime
    } catch (e: any) {
      setErr(e?.message ?? String(e))
    } finally {
      setSaving(false)
    }
  }
  saveRef.current = save

  // 切文件：get-or-create model，setModel（保留各文件编辑/光标）
  useEffect(() => {
    const ed = editorRef.current
    if (!ed) return
    setErr('')
    setTooLarge(false)
    setBinary(false)
    setStale(false)
    setImgUrl(null)
    let cancelled = false

    // 图片：读成 data URL 直接显示。读不了（旧版远端 daemon 没有这个操作、类型不支持）
    // → 回落到原来的"二进制文件，不显示内容。"
    if (isImage) {
      ed.setModel(null)
      loadImage()
        .catch((e: any) => {
          if (cancelled) return
          const raw = String(e?.message ?? e)
          // 自己给出的明确原因（过大 / 类型 / 不存在 / 无权限）直接显示；其余（如旧版远端
          // daemon 不认识这个操作）回落到"二进制文件，不显示内容。"
          if (/图片过大|不是支持的图片类型|ENOENT|EACCES|EPERM|EISDIR/.test(raw)) setErr(friendlyErr(e, filePath))
          else setBinary(true)
        })
      return () => {
        cancelled = true
      }
    }

    const apply = (content: string, jump: boolean) => {
      if (cancelled) return
      let model = modelCache.get(filePath)
      if (!model) {
        model = monaco.editor.createModel(content, langOf(filePath), monaco.Uri.file(filePath))
        modelCache.set(filePath, model)
        model.onDidChangeContent(() => {
          if (suppressRef.current) return
          dirtySet.add(filePath)
          setDirty(true)
        })
      }
      ed.setModel(model)
      setDirty(dirtySet.has(filePath))
      // 只在首次打开时跳到指定行；切回已开的 tab 保留光标
      if (jump && line) {
        ed.revealLineInCenter(line)
        ed.setPosition({ lineNumber: line, column: 1 })
      }
    }

    // 已有 model（切回）→ 直接用，不重读盘、不跳行
    if (modelCache.has(filePath)) {
      apply(modelCache.get(filePath)!.getValue(), false)
      return
    }
    api
      .readFile(cwd, filePath, host, sshHost)
      .then((r: any) => {
        if (cancelled) return
        if (r.tooLarge) {
          setTooLarge(true)
          return
        }
        if (r.binary) {
          setBinary(true)
          return
        }
        mtimeRef.current = r.mtime
        apply(r.content ?? '', true)
      })
      .catch((e: any) => {
        if (!cancelled) setErr(friendlyErr(e, filePath))
      })
    return () => {
      cancelled = true
    }
  }, [cwd, filePath, line, host, sshHost])

  // 外部修改检测：每 2s stat，mtime 变了 → 未编辑则重载，已编辑则提示
  useEffect(() => {
    const t = setInterval(async () => {
      try {
        const s = await api.statFile(cwd, filePath, host, sshHost)
        if (s.mtime === mtimeRef.current) return
        if (dirtySet.has(filePath)) {
          setStale(true)
          return
        }
        // 图片：mtime 变了重新读图
        if (isImage) {
          await loadImage()
          return
        }
        const r = await api.readFile(cwd, filePath, host, sshHost)
        if (r.content == null) return
        const model = modelCache.get(filePath)
        if (model) {
          suppressRef.current = true
          model.setValue(r.content)
          suppressRef.current = false
        }
        mtimeRef.current = s.mtime
      } catch {
        /* 文件被删等，忽略 */
      }
    }, 2000)
    return () => clearInterval(t)
  }, [cwd, filePath, host, sshHost])

  const name = filePath.split(/[\\/]/).pop() ?? filePath

  return (
    <div className="viewer">
      <div className="viewer-head">
        <span className="viewer-name" title={filePath}>
          {name}
          {dirty && <span className="viewer-dirty"> ●</span>}
        </span>
        <span className="viewer-path">{filePath}</span>
        {canPreview && !tooLarge && !binary && !err && (
          <button
            className={`viewer-save viewer-preview-toggle ${preview ? 'on' : ''}`}
            onClick={() => setPreview((p) => !p)}
            title={preview ? '切回编辑' : '可视化预览'}
          >
            {preview ? '编辑' : '预览'}
          </button>
        )}
        <button
          className="viewer-save"
          onClick={save}
          disabled={saving || tooLarge || binary || !!err || isImage}
          title="保存 (Ctrl+S)"
        >
          {saving ? '保存中…' : '保存'}
        </button>
        {onToggleFullscreen && (
          <button
            className="viewer-fs"
            onClick={onToggleFullscreen}
            title={fullscreen ? '退出全屏 (Esc)' : '全屏查看 (Esc 退出)'}
          >
            {fullscreen ? (
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden
              >
                <polyline points="4 14 10 14 10 20" />
                <polyline points="20 10 14 10 14 4" />
                <line x1="14" y1="10" x2="21" y2="3" />
                <line x1="3" y1="21" x2="10" y2="14" />
              </svg>
            ) : (
              '⛶'
            )}
          </button>
        )}
      </div>

      {stale && (
        <div className="viewer-stale">
          文件已被外部修改 · 有未保存的编辑
          <button
            className="viewer-stale-btn"
            onClick={async () => {
              try {
                const r = await api.readFile(cwd, filePath, host, sshHost)
                if (r.content != null) {
                  const model = modelCache.get(filePath)
                  if (model) {
                    suppressRef.current = true
                    model.setValue(r.content)
                    suppressRef.current = false
                  }
                  mtimeRef.current = r.mtime
                  dirtySet.delete(filePath)
                  setDirty(false)
                }
              } catch {
                /* ignore */
              }
              setStale(false)
            }}
          >
            丢弃我的编辑并刷新
          </button>
        </div>
      )}

      <div className="viewer-body">
        {err && <div className="viewer-err"><Icon name="alert" size={14} />{err}</div>}
        {tooLarge && <div className="viewer-note">文件过大，不显示内容。</div>}
        {binary && <div className="viewer-note">二进制文件，不显示内容。</div>}
        {/* monaco-host 常驻（编辑器绑定该 DOM 节点），预览时隐藏而非卸载 */}
        <div className={`monaco-host ${preview || isImage ? 'hidden' : ''}`} ref={hostRef} />
        {isImage && imgUrl && (
          <div className="viewer-image" data-testid="viewer-image">
            <img src={imgUrl} alt={name} />
          </div>
        )}
        {preview && canPreview && !tooLarge && !binary && !err && (
          ext === 'html' || ext === 'htm' ? (
            <iframe
              className="viewer-html-preview"
              title="HTML 预览"
              sandbox="allow-scripts"
              srcDoc={modelCache.get(filePath)?.getValue() ?? ''}
            />
          ) : (
            <div className="viewer-md-preview">
              <Markdown text={modelCache.get(filePath)?.getValue() ?? ''} />
            </div>
          )
        )}
      </div>
    </div>
  )
}
