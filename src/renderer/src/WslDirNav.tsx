// WSL 目录简单导航器：列当前目录子项、进/上/选此目录（走 UNC，api.listDir）。
// 起点是 WSL home（或当前 cwd 若已是 linux 路径）。
import { useEffect, useState } from 'react'
import { Icon } from './icons'

const api = (window as any).cc2desk

interface DirEntry {
  name: string
  isDir: boolean
}

interface Props {
  initialPath: string
  onPick: (path: string) => void
  onClose: () => void
}

// linux 路径拼接 / 取父目录
function joinPath(base: string, name: string): string {
  if (base === '/') return `/${name}`
  return `${base}/${name}`
}
function parentPath(p: string): string {
  if (p === '/') return '/'
  const trimmed = p.replace(/\/+$/, '')
  const idx = trimmed.lastIndexOf('/')
  if (idx <= 0) return '/'
  return trimmed.slice(0, idx)
}

export function WslDirNav({ initialPath, onPick, onClose }: Props): JSX.Element {
  const [cur, setCur] = useState(initialPath)
  const [entries, setEntries] = useState<DirEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')

  useEffect(() => {
    let alive = true
    setLoading(true)
    setErr('')
    api
      .listDir(cur, '')
      .then((e: DirEntry[]) => {
        if (alive) setEntries(e)
      })
      .catch((e: any) => {
        if (alive) setErr(e?.message ?? String(e))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [cur])

  return (
    <div className="modal wsl-nav" onClick={(e) => e.stopPropagation()}>
      <h3>选择 WSL 目录</h3>
      <div className="wsl-nav-path" title={cur}>
        {cur}
      </div>
      <div className="wsl-nav-list">
        {cur !== '/' && (
          <div className="wsl-nav-item" onClick={() => setCur(parentPath(cur))}>
            <span className="wsl-nav-icon">↩</span> ..
          </div>
        )}
        {loading && <div className="wsl-nav-empty">加载中…</div>}
        {!loading && err && <div className="wsl-nav-empty">{err}</div>}
        {!loading && !err && entries.length === 0 && <div className="wsl-nav-empty">（空目录）</div>}
        {entries.map((e) =>
          e.isDir ? (
            <div key={e.name} className="wsl-nav-item" onClick={() => setCur(joinPath(cur, e.name))}>
              <span className="wsl-nav-icon"><Icon name="folder" /></span> {e.name}
            </div>
          ) : (
            <div key={e.name} className="wsl-nav-item file" title="文件（不可进入）">
              <span className="wsl-nav-icon"><Icon name="file" /></span> {e.name}
            </div>
          )
        )}
      </div>
      <div className="actions">
        <button className="btn" onClick={onClose}>
          取消
        </button>
        <button className="btn primary" onClick={() => onPick(cur)}>
          选择此目录
        </button>
      </div>
    </div>
  )
}
