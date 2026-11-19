// 应用级设置（<userData>/cc2desk-settings.json）。
// 目前三项：
//   refreshMs    会话列表轮询间隔（毫秒）。renderer 读走（setInterval），main 不关心。
//   wslUsers     WSL 监听用户列表（空 = 只默认用户）。main 进程读走（listWorkspacesWsl 遍历）。
//   defaultMode  打开会话的默认显示模式（'tui' | 'visual'，缺省 = 'tui'）。renderer 读走。
// 改 wslUsers 会 setMonitoredUsers（清 home 缓存，新增用户要重算 home）。
// 改 refreshMs 是 renderer 侧动态生效（重设 interval）；wslUsers 也是动态生效（下次轮询就按新用户读）。
import { app } from 'electron'
import path from 'path'
import fs from 'fs'
import { setMonitoredUsers } from './wsl'

export interface AppSettings {
  refreshMs: number
  wslUsers: string[]
  defaultMode: 'tui' | 'visual'
}

const DEFAULTS: AppSettings = { refreshMs: 5000, wslUsers: [], defaultMode: 'tui' }

let settings: AppSettings = { ...DEFAULTS }

function settingsFile(): string {
  return path.join(app.getPath('userData'), 'cc2desk-settings.json')
}

export function getSettings(): AppSettings {
  return settings
}

// 读盘 + 应用（setMonitoredUsers）。启动时调。文件不存在 / 损坏 → 用默认。
export function loadSettings(): void {
  try {
    const raw = fs.readFileSync(settingsFile(), 'utf8')
    const j = JSON.parse(raw)
    if (typeof j.refreshMs === 'number' && j.refreshMs >= 1000) settings.refreshMs = j.refreshMs
    if (Array.isArray(j.wslUsers)) settings.wslUsers = j.wslUsers.filter((x: unknown) => typeof x === 'string')
    if (j.defaultMode === 'tui' || j.defaultMode === 'visual') settings.defaultMode = j.defaultMode
  } catch {
    /* 文件不存在 / 损坏 → 用默认 */
  }
  setMonitoredUsers(settings.wslUsers)
}

// 合并写 + 落盘 + 应用。只动传入的字段。返回新设置（供 UI 回显）。
export function updateSettings(patch: Partial<AppSettings>): AppSettings {
  if (typeof patch.refreshMs === 'number' && patch.refreshMs >= 1000) settings.refreshMs = patch.refreshMs
  if (patch.defaultMode === 'tui' || patch.defaultMode === 'visual') settings.defaultMode = patch.defaultMode
  if (Array.isArray(patch.wslUsers)) {
    settings.wslUsers = patch.wslUsers.filter((x: unknown) => typeof x === 'string')
    setMonitoredUsers(settings.wslUsers)
  }
  try {
    fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2), 'utf8')
  } catch {
    /* 写失败不致命，本次运行仍生效 */
  }
  return settings
}
