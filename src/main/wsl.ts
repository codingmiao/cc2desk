// WSL 宿主支持：从 Windows 侧驱动 WSL 里的 claude。
// 读：Windows 能直接读 WSL 文件系统（//wsl.localhost/<distro>/...），复用 storage 的 jsonl 解析。
// 写：spawn `wsl -d <distro> [-u <user>] -- bash -c 'cd <cwd> && exec claude ...'`，走 stream-json 协议。
// 注意：`wsl --cd <path>` 对 /mnt 路径有 bug（报 ERROR_PATH_NOT_FOUND），所以用 bash -c 包一层 cd。
//
// 用户模型：监听用户列表（monitoredUsers，设置界面配置，空 = 只默认用户）。
// 侧边栏遍历每个监听用户读各自的 ~/.claude/projects；每个会话记住自己的 wslUser（sidecar），
// 起 claude / 定位会话文件都按该会话的用户，不再用全局单值（修掉"resume 用错用户"的 bug）。
import { execFile } from 'child_process'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

let distroCache: string | undefined
// 每个 WSL 用户各自的 $HOME（key = 用户名，空串 = 默认用户）。
const homeCache = new Map<string, string>()
// 监听的 WSL 用户列表（设置界面配置）。空 = 只监听默认用户。
let monitoredUsers: string[] = []

// 默认发行版（wsl -l -v 里带 * 的那行）。输出是 UTF-16LE，用 utf16le 解码。
export async function wslDistro(): Promise<string | undefined> {
  if (distroCache) return distroCache
  try {
    const { stdout } = await execFileAsync('wsl', ['-l', '-v'], { encoding: 'utf16le' })
    for (const line of stdout.split(/\r?\n/)) {
      const t = line.trim()
      if (t.startsWith('*')) {
        distroCache = t.slice(1).trim().split(/\s+/)[0]
        return distroCache
      }
    }
  } catch {
    /* wsl 不存在或无发行版 */
  }
  return undefined
}

// 监听的 WSL 用户列表（空 = 只默认用户）。改后清 home 缓存（新增用户要重算 home）。
export function getMonitoredUsers(): string[] {
  return monitoredUsers
}
export function setMonitoredUsers(u: string[]): void {
  monitoredUsers = (u ?? []).map((x) => (x ?? '').trim()).filter(Boolean)
  homeCache.clear()
}

// 实际要遍历的用户：默认用户（空串）永远在，后面拼上监听用户。
// 侧边栏 / 新建会话下拉都按这个来。
export function effectiveMonitoredUsers(): string[] {
  return [''].concat(monitoredUsers)
}

// WSL 里某用户的 $HOME（如 /root）。user 空 = WSL 默认用户。
export async function wslHome(user?: string): Promise<string | undefined> {
  const u = (user ?? '').trim()
  if (homeCache.has(u)) return homeCache.get(u)
  const d = await wslDistro()
  if (!d) return undefined
  const userArgs = u ? ['-u', u] : []
  try {
    // timeout 关键：WSL 服务卡死时这条命令会永久挂起。没超时的话，轮询每轮都 spawn
    // 一个永不退出的 wsl.exe，堆积把服务压死（wsl --shutdown 也因此拆不动）。
    // 超时后 Node 杀子进程、走 catch、不缓存，下次再试 → 最多 1-2 个在飞探测。
    const { stdout } = await execFileAsync('wsl', ['-d', d, ...userArgs, '--', 'bash', '-c', 'echo $HOME'], {
      encoding: 'utf8',
      timeout: 8000
    })
    const h = stdout.trim()
    if (h) homeCache.set(u, h)
  } catch {
    /* ignore */
  }
  return homeCache.get(u)
}

// WSL 某用户的 projects 根（UNC 路径，Windows 侧可直接读）。
export async function wslProjectsRoot(user?: string): Promise<string | undefined> {
  const d = await wslDistro()
  const h = await wslHome(user)
  if (!d || !h) return undefined
  return `//wsl.localhost/${d}/${h.replace(/^\//, '')}/.claude/projects`
}

// 把 Windows 路径转成 WSL 路径（D:\x\y → /mnt/d/x/y）。已是 Linux 路径则原样返回。
export function toLinuxPath(cwd: string): string {
  const m = cwd.match(/^([A-Za-z]):[\\/](.*)$/)
  if (!m) return cwd
  const drive = m[1].toLowerCase()
  const rest = m[2].replace(/\\/g, '/')
  return `/mnt/${drive}/${rest}`
}

// 给 bash -c 命令串里的参数加单引号（含转义）。bash 的字符串拼接：'...'\''...'。
// 路径含空格（如 /mnt/c/Users/My Name/...）不加引号会被 bash 按空格拆成多个参数。
export function shQuote(s: string): string {
  return "'" + s.replace(/'/g, `'\\''`) + "'"
}
