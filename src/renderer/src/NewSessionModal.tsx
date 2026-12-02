import { useEffect, useRef, useState } from 'react'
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
    maxBudgetUsd?: number,
    // SSH 主机（SSH 新建入口用；本弹窗只有 Windows / WSL，不传）
    sshHost?: string,
    // 预检给出的提醒（没有 fatal 问题、用户照常启动）：由调用方决定要不要带到会话视图里
    pfWarnings?: string[]
  ) => void
  // 目录右键「新建会话」时预填该目录的 cwd + host
  initialCwd?: string
  initialHost?: HostKind
  // 新会话用什么模式起（终端 / 内置）：预检据此决定"找不到 claude 命令"是不是致命问题
  mode: 'tui' | 'visual'
}

interface PreflightIssueLite {
  fatal: boolean
  message: string
  hint?: string
}

export function NewSessionModal({ onClose, onCreate, initialCwd, initialHost, mode }: Props): JSX.Element {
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
  // 环境预检（主进程 preflight.ts：只探测不修改）。以前"会话建不起来"全靠启动之后自己发现
  // （目录不可写 / 没装 claude / 没登录配置），这里在点「启动」之前就讲清楚。
  // - checking：正在查。这期间「启动」照常可点（不等检查；点早了由启动后的失败横幅兜底）。
  // - 致命问题：红字 + 禁用「启动」，另给「仍然启动」。
  // - 提醒：黄字，不拦。
  // 结果只对当时那组输入有效（pf.key）：用户又改了输入，旧结果作废。
  const [pf, setPf] = useState<{ key: string; issues: PreflightIssueLite[] } | null>(null)
  const [pfChecking, setPfChecking] = useState(false)
  const pfSeq = useRef(0)
  const pfInput = { host, cwd: cwd.trim(), wslUser: wslUser.trim(), settingsPath: settingsPath.trim(), mode }
  const pfInputRef = useRef(pfInput)
  pfInputRef.current = pfInput
  const pfKey = `${host}\n${pfInput.cwd}\n${pfInput.wslUser}\n${pfInput.settingsPath}\n${mode}`
  // 防抖：输入停下来 350ms 再查（弹窗一打开 / 预填了目录时立即查）
  const [pfApplied, setPfApplied] = useState(() => pfKey)
  useEffect(() => {
    if (pfApplied === pfKey) return
    const t = window.setTimeout(() => setPfApplied(pfKey), 350)
    return () => window.clearTimeout(t)
  }, [pfKey])
  useEffect(() => {
    const seq = ++pfSeq.current
    const input = pfInputRef.current
    if (!input.cwd) {
      setPf(null)
      setPfChecking(false)
      return
    }
    let alive = true
    const run = async () => {
      const t0 = Date.now()
      let res: { issues?: PreflightIssueLite[]; checked?: boolean } | undefined
      try {
        res = await api.sessionPreflight({
          host: input.host,
          cwd: input.cwd,
          wslUser: input.wslUser || undefined,
          settingsPath: input.settingsPath || undefined,
          mode: input.mode
        })
      } catch {
        res = undefined // 预检自己出错：当作没查，不拦启动（启动后的失败横幅兜底）
      }
      if (!alive || seq !== pfSeq.current) return // 用户又改了输入：这次的结果作废
      setPfChecking(false)
      const issues = res && res.checked !== false ? res.issues ?? [] : null
      if (!issues) {
        setPf(null)
        return
      }
      // 瞬间回来的结果会让红 / 黄字闪一下就换：至少显示 150ms
      const wait = Math.max(0, 150 - (Date.now() - t0))
      window.setTimeout(() => {
        if (!alive || seq !== pfSeq.current) return
        setPf({ key: pfApplied, issues })
      }, wait)
    }
    setPfChecking(true)
    void run()
    return () => {
      alive = false
    }
  }, [pfApplied])
  // 结果只在与当前输入对应时才算数（输入已改、新一轮还没查完 → 当作"正在检查"）
  const pfIssues = pf && pf.key === pfKey ? pf.issues : null
  const pfFatal = pfIssues?.filter((i) => i.fatal) ?? []
  const pfWarn = pfIssues?.filter((i) => !i.fatal) ?? []
  const pfBlock = pfFatal.length > 0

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

  // ignoreIssues：「仍然启动」——用户看过红字仍要起（预检也可能看走眼）。起不来由会话里的红条说明。
  const submit = (ignoreIssues = false) => {
    const c = cwd.trim()
    if (!c || (pfBlock && !ignoreIssues)) return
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
      Number.isFinite(b) && b > 0 ? b : undefined,
      undefined,
      pfWarn.length ? pfWarn.map((i) => i.message) : undefined
    )
  }

  const pfList = (
    <div className="pf-list" data-testid="preflight">
      {pfFatal.map((i, n) => (
        <div className="pf-item pf-fatal" key={`f${n}`} data-testid="pf-fatal">
          <b>无法启动：</b>
          {i.message}
          {i.hint && <span className="pf-hint">{i.hint}</span>}
        </div>
      ))}
      {pfWarn.map((i, n) => (
        <div className="pf-item pf-warn" key={`w${n}`} data-testid="pf-warn">
          <b>提醒：</b>
          {i.message}
          {i.hint && <span className="pf-hint">{i.hint}</span>}
        </div>
      ))}
    </div>
  )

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
          <button className="btn primary" onClick={() => submit()} disabled={!cwd.trim() || pfBlock}>
            启动
          </button>
          {pfBlock && (
            <button className="btn" onClick={() => submit(true)} title="忽略上面的问题，直接启动（起不来会有横幅说明原因）">
              仍然启动
            </button>
          )}
        </div>
        {cwd.trim() && (pfFatal.length > 0 || pfWarn.length > 0) && pfList}
        {cwd.trim() && !pfIssues && (pfChecking || pfApplied !== pfKey) && (
          <div className="form-hint pf-checking">正在检查环境…</div>
        )}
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
