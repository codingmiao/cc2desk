import { useEffect, useState } from 'react'
import type { HostKind } from '../../shared/types'
import { WslDirNav } from './WslDirNav'
import { SettingsFilePicker } from './SettingsFiles'

const api = (window as any).cc2desk

// Windows 路径 → WSL 路径（D:\x\y → /mnt/d/x/y）。已是 linux 路径则原样返回。
function toLinuxPath(cwd: string): string {
  const m = cwd.match(/^([A-Za-z]):[\\/](.*)$/)
  if (!m) return cwd
  const drive = m[1].toLowerCase()
  const rest = m[2].replace(/\\/g, '/')
  return `/mnt/${drive}/${rest}`
}

interface Props {
  onClose: () => void
  onCreate: (
    cwd: string,
    host: HostKind,
    extraArgs?: string[],
    settingsPath?: string,
    wslUser?: string,
    fullPermissions?: boolean,
    maxBudgetUsd?: number
  ) => void
  // 目录右键「新建会话」时预填该目录的 cwd + host
  initialCwd?: string
  initialHost?: HostKind
}

export function NewSessionModal({ onClose, onCreate, initialCwd, initialHost }: Props): JSX.Element {
  const [host, setHost] = useState<HostKind>(initialHost ?? 'windows')
  const [cwd, setCwd] = useState(initialCwd ?? '')
  const [extra, setExtra] = useState('')
  const [settingsPath, setSettingsPath] = useState('')
  // 指定 WSL 用户（空 = 默认用户）。会话存在哪个用户下，就读/起哪个用户。
  const [wslUser, setWslUser] = useState('')
  // 完全权限：勾选后起 claude 时附加 --dangerously-skip-permissions（bypass permissions）。
  const [fullPermissions, setFullPermissions] = useState(false)
  // 预算上限（USD）：内置模式 query 累计花费超过即停。空 = 不限。
  const [budget, setBudget] = useState('')
  // WSL 监听用户列表（来自应用设置）：下拉选项。
  const [monitoredUsers, setMonitoredUsers] = useState<string[]>([])
  // WSL 简单导航器（点「浏览」时打开）
  const [showNav, setShowNav] = useState(false)
  const [navErr, setNavErr] = useState('')

  useEffect(() => {
    // 没预填 cwd 时才取用户主目录当默认
    if (!initialCwd) api.home().then((h: string) => setCwd(h))
    // 回显 WSL 监听用户列表（下拉选项）
    api.settingsGet().then((s: { wslUsers: string[] }) => setMonitoredUsers(s.wslUsers ?? []))
  }, [initialCwd])

  // Windows 原生文件夹选择器
  const pickWindows = async () => {
    const p = await api.pickDir()
    if (p) setCwd(p)
  }

  // WSL「选 Windows 目录」：原生选择器 → 映射成 /mnt/...
  const pickWindowsForWsl = async () => {
    const p = await api.pickDir()
    if (p) setCwd(toLinuxPath(p))
  }

  // WSL 导航器起点：当前 cwd 若已是 linux 路径就用它，否则取所选 WSL 用户的 home
  const openWslNav = async () => {
    setNavErr('')
    if (cwd.trim().startsWith('/')) {
      setShowNav(true)
      return
    }
    const h = await api.wslHome(wslUser || undefined)
    if (!h) {
      setNavErr('WSL 不可用：未找到默认发行版。')
      return
    }
    setCwd(h)
    setShowNav(true)
  }

  const submit = () => {
    const c = cwd.trim()
    if (!c) return
    const args = extra
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean)
    const b = parseFloat(budget)
    onCreate(
      c,
      host,
      args.length ? args : undefined,
      settingsPath.trim() || undefined,
      wslUser.trim() || undefined,
      fullPermissions || undefined,
      Number.isFinite(b) && b > 0 ? b : undefined
    )
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>新建会话</h3>
        <label>宿主</label>
        <div className="host-pick">
          <button
            className={`host-btn ${host === 'windows' ? 'active' : ''}`}
            onClick={() => setHost('windows')}
          >
            Windows
          </button>
          <button className={`host-btn ${host === 'wsl' ? 'active' : ''}`} onClick={() => setHost('wsl')}>
            WSL
          </button>
        </div>
        {host === 'wsl' && (
          <>
            <label>WSL 用户（可选，留空用默认用户）</label>
            <select value={wslUser} onChange={(e) => setWslUser(e.target.value)}>
              <option value="">默认用户</option>
              {monitoredUsers.map((u) => (
                <option key={u} value={u}>
                  {u}
                </option>
              ))}
            </select>
            <div className="form-hint">
              会话存在哪个 WSL 用户下就选哪个；监听用户在「设置」里维护。
            </div>
          </>
        )}
        <label>工作目录（cwd）</label>
        <div className="cwd-row">
          <input
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
            placeholder={host === 'wsl' ? '/root/project 或 /mnt/d/...' : 'D:\\path\\to\\project'}
          />
          {host === 'windows' ? (
            <button className="btn" onClick={pickWindows} title="选择 Windows 文件夹">
              浏览…
            </button>
          ) : (
            <>
              <button className="btn" onClick={openWslNav} title="在 WSL 里浏览目录">
                浏览…
              </button>
              <button
                className="btn"
                onClick={pickWindowsForWsl}
                title="选 Windows 目录，自动映射成 /mnt/..."
              >
                选 Windows 目录
              </button>
            </>
          )}
        </div>
        {navErr && <div className="form-err">{navErr}</div>}
        <label>额外参数（可选，空格分隔，下次开启带上）</label>
        <input
          value={extra}
          onChange={(e) => setExtra(e.target.value)}
          placeholder="--model opus"
        />
        <label>settings 文件路径（可选，留空用 cc2desk 默认；只填路径不带 --settings）</label>
        <SettingsFilePicker currentPath={settingsPath} onPick={(p) => setSettingsPath(p)} />
        <input
          value={settingsPath}
          onChange={(e) => setSettingsPath(e.target.value)}
          placeholder="C:\Users\me\.claude\my-settings.json 或 /root/.claude/settings.json"
        />
        <label className="check-row">
          <input
            type="checkbox"
            checked={fullPermissions}
            onChange={(e) => setFullPermissions(e.target.checked)}
          />
          完全权限（--dangerously-skip-permissions，跳过所有权限确认）
        </label>
        <label>预算上限（USD，可选，留空不限；仅内置模式生效）</label>
        <input
          value={budget}
          onChange={(e) => setBudget(e.target.value)}
          placeholder="如 5.00"
          inputMode="decimal"
        />
        <div className="form-hint">
          内置模式 query 累计花费超过该值即停（返回 error_max_budget_usd）。
        </div>
        <div className="actions">
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn primary" onClick={submit} disabled={!cwd.trim()}>
            启动
          </button>
        </div>
      </div>
      {showNav && (
        <WslDirNav
          initialPath={cwd.trim().startsWith('/') ? cwd.trim() : ''}
          onPick={(p) => {
            setCwd(p)
            setShowNav(false)
          }}
          onClose={() => setShowNav(false)}
        />
      )}
    </div>
  )
}
