// 应用级设置（<userData>/cc2desk-settings.json）。
// 字段：
//   refreshMs    会话列表轮询间隔（毫秒）。renderer 读走（setInterval），main 不关心。
//   wslUsers     WSL 监听用户列表（空 = 只默认用户）。main 进程读走（listWorkspacesWsl 遍历）。
//   defaultMode  打开会话的默认显示模式（'tui' | 'visual'，缺省 = 'visual'）。renderer 读走。
//   mochi        ClawdMochi 桌面状态灯：{ enabled, url }。renderer 按会话状态归并后经 main/mochi.ts 发给设备。
// 改 wslUsers 会 setMonitoredUsers（清 home 缓存，新增用户要重算 home）。
// 改 refreshMs 是 renderer 侧动态生效（重设 interval）；wslUsers 也是动态生效（下次轮询就按新用户读）。
import { app } from 'electron'
import path from 'path'
import fs from 'fs'
import { setMonitoredUsers } from './wsl'

// SSH 远程主机配置（DESIGN-REMOTE.md §7）。passwordEnc/keyPassEnc 是
// encryptSecret 的产物（safeStorage 密文或降级前缀），绝不存明文。
export interface RemoteHostCfg {
  name: string
  host: string
  port?: number
  user: string
  auth: 'password' | 'key'
  passwordEnc?: string
  keyPath?: string
  keyPassEnc?: string
}

function saneHosts(v: unknown): RemoteHostCfg[] | null {
  if (!Array.isArray(v)) return null
  const out: RemoteHostCfg[] = []
  for (const h of v) {
    if (!h || typeof h !== 'object') continue
    const o = h as Record<string, unknown>
    if (typeof o.name !== 'string' || typeof o.host !== 'string' || typeof o.user !== 'string') continue
    if (o.auth !== 'password' && o.auth !== 'key') continue
    out.push({
      name: o.name,
      host: o.host,
      port: typeof o.port === 'number' ? o.port : undefined,
      user: o.user,
      auth: o.auth,
      passwordEnc: typeof o.passwordEnc === 'string' ? o.passwordEnc : undefined,
      keyPath: typeof o.keyPath === 'string' ? o.keyPath : undefined,
      keyPassEnc: typeof o.keyPassEnc === 'string' ? o.keyPassEnc : undefined
    })
  }
  return out
}

// ClawdMochi 桌面状态灯（shared/mochi.ts）：enabled 开关 + url 设备地址（http(s)）。
export interface MochiCfg {
  enabled: boolean
  url: string
}

export interface AppSettings {
  refreshMs: number
  wslUsers: string[]
  defaultMode: 'tui' | 'visual'
  remoteHosts: RemoteHostCfg[]
  // 自更新（DESIGN-UPDATE.md §5）。updateServer 空 = 用包内 update-server.json 的默认地址。
  updateServer: string
  updateChannel: string
  updateAutoCheck: boolean
  updateAutoDownload: boolean
  // ClawdMochi 状态灯：缺省关闭、地址空（不发任何请求）。
  mochi: MochiCfg
  // 外部接口（main/extapi.ts）：本机 / WSL 的外部程序经本地 HTTP 给内置会话发消息、取回答。
  // 缺省开。extapiPort（0 = 每次启动随机）和 extapiToken（'' = 每次启动随机）可以固定，
  // 调用方不必每次去读 <userData>/extapi.json。改任何一个主进程即时重启 / 换令牌。
  extapi: boolean
  extapiPort: number
  extapiToken: string
  // 允许局域网连接（缺省关）：开 = 绑 0.0.0.0，局域网里的设备（手机等）凭令牌可直连。
  // 令牌仍是唯一门槛，建议配合固定令牌用；带 Origin 的请求照旧一律拒。
  extapiLan: boolean
}

export const EXT_PORT_MIN = 1
export const EXT_PORT_MAX = 65535
export const EXT_TOKEN_MAX = 256
// 固定令牌只认不含空白的可见 ASCII（要放进 HTTP 头）；不合法 → ''（随机）
export function saneExtToken(v: unknown): string {
  if (typeof v !== 'string') return ''
  const t = v.trim()
  return t.length <= EXT_TOKEN_MAX && /^[\x21-\x7e]+$/.test(t) ? t : ''
}
// 固定端口：整数且在范围内才认，否则 0（随机）
export function saneExtPort(v: unknown): number {
  const n = typeof v === 'string' ? Number(v) : v
  return typeof n === 'number' && Number.isInteger(n) && n >= EXT_PORT_MIN && n <= EXT_PORT_MAX ? n : 0
}

const DEFAULTS: AppSettings = {
  refreshMs: 5000,
  wslUsers: [],
  defaultMode: 'visual',
  remoteHosts: [],
  updateServer: '',
  updateChannel: 'stable',
  updateAutoCheck: true,
  updateAutoDownload: true,
  mochi: { enabled: false, url: '' },
  extapi: true,
  extapiPort: 0,
  extapiToken: '',
  extapiLan: false
}

// 自更新相关字段：只认类型正确的值。
function readUpdate(o: Record<string, unknown>): void {
  if (typeof o.updateServer === 'string') settings.updateServer = o.updateServer.trim().slice(0, 500)
  if (o.updateChannel === 'stable' || o.updateChannel === 'beta' || o.updateChannel === 'dev') settings.updateChannel = o.updateChannel
  if (typeof o.updateAutoCheck === 'boolean') settings.updateAutoCheck = o.updateAutoCheck
  if (typeof o.updateAutoDownload === 'boolean') settings.updateAutoDownload = o.updateAutoDownload
}

// ClawdMochi：地址只认 http(s)（不给别的协议留口），最长 500。
function saneMochi(v: unknown): MochiCfg | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (typeof o.enabled !== 'boolean' || typeof o.url !== 'string') return null
  let url = o.url.trim().slice(0, 500)
  if (!/^https?:\/\/[^/\s]+/i.test(url)) url = ''
  return { enabled: o.enabled, url }
}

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
    const rh = saneHosts(j.remoteHosts)
    if (rh) settings.remoteHosts = rh
    readUpdate(j)
    const mo = saneMochi(j.mochi)
    if (mo) settings.mochi = mo
    if (typeof j.extapi === 'boolean') settings.extapi = j.extapi
    settings.extapiPort = saneExtPort(j.extapiPort)
    settings.extapiToken = saneExtToken(j.extapiToken)
    if (typeof j.extapiLan === 'boolean') settings.extapiLan = j.extapiLan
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
  const rh = saneHosts(patch.remoteHosts)
  if (rh) settings.remoteHosts = rh
  readUpdate(patch as Record<string, unknown>)
  const mo = saneMochi((patch as Record<string, unknown>).mochi)
  if (mo) settings.mochi = mo
  if (typeof patch.extapi === 'boolean') settings.extapi = patch.extapi
  if (typeof patch.extapiPort !== 'undefined') settings.extapiPort = saneExtPort(patch.extapiPort)
  if (typeof patch.extapiToken !== 'undefined') settings.extapiToken = saneExtToken(patch.extapiToken)
  if (typeof patch.extapiLan === 'boolean') settings.extapiLan = patch.extapiLan
  try {
    fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2), 'utf8')
  } catch {
    /* 写失败不致命，本次运行仍生效 */
  }
  return settings
}
