// 应用更新（应用设置弹窗里的一节，DESIGN-UPDATE.md §5）。
// 服务器地址 / 通道 / 自动检查 / 自动下载 改了立刻生效（不依赖弹窗底部的"保存"）。
// 状态由 App 从 main 的 update:state 推送来（update）；这里只负责展示 + 触发。
import { useEffect, useState } from 'react'

export interface UpdateState {
  enabled: boolean
  currentVersion: string
  baseUrl: string
  channel: string
  phase:
    | 'idle'
    | 'checking'
    | 'uptodate'
    | 'available'
    | 'downloading'
    | 'ready'
    | 'applying'
    | 'done'
    | 'rolledback'
    | 'manual'
  version: string | null
  notes: string | null
  error: string | null
  fileCount: number
  fileDone: number
  downloaded: number
  total: number
  removeCount: number
  relaunch: boolean
  checkedAt: number | null
  autoCheck: boolean
  autoDownload: boolean
  othersRunning: boolean
  zipUrl: string | null
  tooOld: boolean
}

interface AppUpdateSettings {
  updateServer: string
  updateChannel: string
  updateAutoCheck: boolean
  updateAutoDownload: boolean
}

const api = (window as any).cc2desk

function fmtBytes(n: number): string {
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)}MB`
  if (n >= 1024) return `${Math.round(n / 1024)}KB`
  return `${n}B`
}

function fmtTime(ts: number | null): string {
  if (!ts) return '从未'
  const d = new Date(ts)
  const p = (x: number) => String(x).padStart(2, '0')
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function UpdatePanel({ state, onInstall }: { state: UpdateState | null; onInstall: () => void }) {
  const [cfg, setCfg] = useState<AppUpdateSettings | null>(null)
  const [serverInput, setServerInput] = useState('')

  useEffect(() => {
    api.settingsGet().then((s: AppUpdateSettings) => {
      setCfg(s)
      setServerInput(s.updateServer)
    })
  }, [])

  const save = (patch: Partial<AppUpdateSettings>) => {
    api.settingsSet(patch).then((s: AppUpdateSettings) => setCfg(s))
  }

  if (!cfg) return null
  const st = state
  const ph = st?.phase ?? 'idle'
  const busy = ph === 'checking' || ph === 'downloading' || ph === 'applying'
  // 服务器地址留空 = 用包内默认地址（baseUrl 就是实际生效的那个）
  const defaultUrl = st?.baseUrl || ''
  const effective = serverInput.trim() || defaultUrl

  // 状态一句话
  let line: string
  if (!st || !st.enabled) {
    line = '当前运行方式不支持自动更新（开发模式或安装目录不可写）'
  } else
    switch (ph) {
      case 'checking':
        line = '正在检查…'
        break
      case 'uptodate':
        line = `已是最新（${st.currentVersion}）`
        break
      case 'available':
        line = `发现新版本 ${st.version}${st.autoDownload ? '' : '（自动下载已关闭）'}`
        break
      case 'downloading':
        line = `正在下载 ${st.version} · ${st.fileDone}/${st.fileCount} 个文件 · ${fmtBytes(st.downloaded)} / ${fmtBytes(st.total)}`
        break
      case 'ready':
        line = `新版本 ${st.version} 已就绪${st.relaunch ? '，正在等待重启…' : '，退出应用时自动安装'}`
        break
      case 'applying':
        line = `正在应用 ${st.version}…`
        break
      case 'manual':
        line = st.tooOld
          ? `当前版本 ${st.currentVersion} 过低，不能在线更新到 ${st.version}，请下载安装包手动安装`
          : `发现新版本 ${st.version}，但需要手动下载安装包`
        break
      default:
        line = `当前版本 ${st.currentVersion} · 上次检查 ${fmtTime(st.checkedAt)}`
    }

  const pct = st && st.total > 0 ? Math.min(100, Math.round((st.downloaded / st.total) * 100)) : 0

  return (
    <div className="upd-panel">
      <div className="upd-title">应用更新</div>
      <label>更新服务器地址（留空 = 默认 {defaultUrl || '未内置'}）</label>
      <input
        type="text"
        placeholder={defaultUrl || 'http://host/cc2desk'}
        value={serverInput}
        spellCheck={false}
        onChange={(e) => setServerInput(e.target.value)}
        onBlur={() => {
          if (serverInput.trim() !== cfg.updateServer) save({ updateServer: serverInput.trim() })
        }}
      />
      <div className="form-hint">任何静态文件服务都行：根下有 channels/&lt;通道&gt;.json 与 releases/。只接受内置公钥签过名的更新。</div>
      <div className="upd-row">
        <label className="upd-inline">
          通道
          <select value={cfg.updateChannel} onChange={(e) => save({ updateChannel: e.target.value })}>
            <option value="stable">stable</option>
            <option value="beta">beta</option>
            <option value="dev">dev</option>
          </select>
        </label>
      </div>
      <div className="upd-checks">
        <label className="upd-check">
          <input
            type="checkbox"
            checked={cfg.updateAutoCheck}
            onChange={(e) => save({ updateAutoCheck: e.target.checked })}
          />
          启动后自动检查（每天最多一次）
        </label>
        <label className="upd-check">
          <input
            type="checkbox"
            checked={cfg.updateAutoDownload}
            onChange={(e) => save({ updateAutoDownload: e.target.checked })}
          />
          发现新版本自动下载
        </label>
      </div>

      <div className={`upd-status${st?.error ? ' err' : ''}`}>
        <span className="upd-dot" data-phase={ph} />
        {line}
        {st?.othersRunning && ph === 'ready' ? '（本目录还有其它实例在运行，它们都退出后才会替换文件）' : ''}
        {st?.error ? ` · ${st.error}` : ''}
      </div>
      {ph === 'downloading' && (
        <div className="upd-bar">
          <div className="upd-bar-fill" style={{ width: `${pct}%` }} />
        </div>
      )}
      {st?.notes && (ph === 'available' || ph === 'downloading' || ph === 'ready' || ph === 'manual') && (
        <pre className="upd-notes">{st.notes}</pre>
      )}

      <div className="upd-row">
        <button className="btn" disabled={!st?.enabled || busy || ph === 'ready'} onClick={() => api.updateCheck()}>
          检查更新
        </button>
        {ph === 'available' && (
          <button className="btn primary" onClick={() => api.updateDownload()}>
            下载更新
          </button>
        )}
        {st && ph === 'ready' && (
          <button className="btn primary" disabled={st.relaunch} onClick={onInstall}>
            重启以更新
          </button>
        )}
        {st && st.phase === 'manual' && st.zipUrl && (
          <button className="btn primary" onClick={() => api.openExternal(st.zipUrl as string)}>
            下载安装包
          </button>
        )}
      </div>
      <div className="form-hint">
        {st?.phase === 'manual'
          ? '下载后解压、覆盖到安装目录即可（先退出 cc2desk；data 目录里的会话和设置会保留）。'
          : '更新是增量的（只下载变化的文件）；安装前旧文件全部备份，新版本启动失败会自动回滚。'}
      </div>
    </div>
  )
}
