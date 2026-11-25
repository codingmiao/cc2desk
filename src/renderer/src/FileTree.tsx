// 右侧文件树：懒加载。展开某目录时调 api.listDir(cwd, rel) 拉直接子项。
// 节点用相对 cwd 的 rel 路径标识（'' = 根）。点文件 → onOpenFile(rel)。
// 子项用扁平 map（rel → 已加载的直接子项）存，避免不可变树更新的脆弱性。
import { useCallback, useEffect, useRef, useState } from 'react'

const api = (window as any).cc2desk

interface Entry {
  name: string
  isDir: boolean
}

interface Props {
  cwd: string
  onOpenFile: (rel: string) => void
  // 要展开/定位到的目录（相对 cwd）。点对话/工具卡片里的目录路径时由 App 设，
  // 把该路径的各级祖先都展开并加载，让树"跳"到那。
  reveal?: string
  // 会话 host：ssh 走远端 daemon 列目录（wsl/windows 走 UNC/本地，忽略 sshHost）
  host?: string
  sshHost?: string
}

// 拼子项 rel：父 rel 为空 → name；否则 父/name
function childRel(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name
}

// 目录标题：取 cwd 的最后一段（Windows 盘符根 / WSL 根等兜底）。
function dirName(cwd: string): string {
  const s = cwd.replace(/[\\/]+$/, '')
  const seg = s.split(/[\\/]/).filter(Boolean)
  return seg[seg.length - 1] || cwd
}

export function FileTree({ cwd, onOpenFile, reveal, host, sshHost }: Props): JSX.Element {
  const [children, setChildren] = useState<Record<string, Entry[]>>({})
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [collapsed, setCollapsed] = useState(false)

  // 拉某目录的直接子项（rel 相对 cwd）。
  // ssh：主进程只搭现有连接、不在后台触发首装（见 remote.ts fileConn）→ 选中会话到 daemon
  // 就绪之间有窗口，这时报"远端未连接"。隔 1.5s 重试（冷 SSH 首装要一分多钟），最多 5 分钟。
  // 重试期间 cwd/host 变了（loadDir 重建）→ 丢弃，别把旧工作区的子项写进新树。
  const loadGen = useRef(0)
  const loadDir = useCallback(
    async (rel: string) => {
      const gen = loadGen.current
      for (let i = 0; ; i++) {
        let entries: Entry[]
        try {
          entries = await api.listDir(cwd, rel, host, sshHost)
        } catch (e) {
          const notReady = host === 'ssh' && /未连接/.test(String((e as Error)?.message ?? e))
          if (notReady && i < 200) {
            await new Promise((r) => setTimeout(r, 1500))
            if (loadGen.current !== gen) return
            continue
          }
          entries = []
        }
        if (loadGen.current !== gen) return
        setChildren((prev) => ({ ...prev, [rel]: entries }))
        return
      }
    },
    [cwd, host, sshHost]
  )

  // 初始加载根（cwd 变时重置）
  useEffect(() => {
    loadGen.current++
    setChildren({})
    setExpanded(new Set())
    loadDir('')
  }, [loadDir])

  // reveal：把该目录的各级祖先都展开 + 加载（让树"跳"到点进来的目录）。
  // 逐级 await，保证父级子项先就位，展开态才渲染得出。
  useEffect(() => {
    if (!reveal) return
    let cancelled = false
    ;(async () => {
      const parts = reveal.split('/').filter(Boolean)
      const ancestors: string[] = []
      for (let i = 0; i < parts.length; i++) ancestors.push(parts.slice(0, i + 1).join('/'))
      for (const a of ancestors) {
        if (cancelled) return
        setExpanded((prev) => new Set(prev).add(a))
        if (!(a in children)) await loadDir(a)
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal])

  const toggle = (rel: string, isDir: boolean) => {
    if (!isDir) return
    const isExp = expanded.has(rel)
    if (isExp) {
      setExpanded((prev) => {
        const n = new Set(prev)
        n.delete(rel)
        return n
      })
    } else {
      setExpanded((prev) => new Set(prev).add(rel))
      if (!(rel in children)) loadDir(rel) // 首次展开才拉
    }
  }

  const renderEntries = (rel: string, depth: number): JSX.Element[] => {
    const entries = children[rel]
    if (!entries) return []
    return entries.map((c) => {
      const cRel = childRel(rel, c.name)
      const isExp = expanded.has(cRel)
      return (
        <div key={cRel}>
          <div
            className="ft-row"
            style={{ paddingLeft: 8 + depth * 14 }}
            onClick={() => (c.isDir ? toggle(cRel, true) : onOpenFile(cRel))}
            title={cRel}
          >
            <span className="ft-arrow">{c.isDir ? (isExp ? '▾' : '▸') : ''}</span>
            <span className="ft-name">{c.name}</span>
          </div>
          {c.isDir && isExp && <div className="ft-children">{renderEntries(cRel, depth + 1)}</div>}
        </div>
      )
    })
  }

  if (collapsed) {
    return (
      <div className="ft ft-collapsed">
        <button className="ft-toggle" onClick={() => setCollapsed(false)} title={cwd}>
          ▸ {dirName(cwd)}
        </button>
      </div>
    )
  }

  const rootEntries = children['']
  return (
    <div className="ft">
      <div className="ft-head">
        <span className="ft-title" title={cwd}>
          {dirName(cwd)}
        </span>
        <button className="ft-toggle" onClick={() => setCollapsed(true)} title="收起">
          ▾
        </button>
      </div>
      <div className="ft-body">
        {rootEntries ? (
          rootEntries.length > 0 ? (
            renderEntries('', 0)
          ) : (
            <div className="ft-empty">（空目录）</div>
          )
        ) : (
          <div className="ft-empty">加载中…</div>
        )}
      </div>
    </div>
  )
}
