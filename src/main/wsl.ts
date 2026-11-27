// WSL 宿主支持：从 Windows 侧驱动 WSL 里的 claude。
// 读：Windows 能直接读 WSL 文件系统（//wsl.localhost/<distro>/...），复用 storage 的 jsonl 解析。
// 写：spawn `wsl -d <distro> [-u <user>] -- bash -c 'cd <cwd> && exec claude ...'`，走 stream-json 协议。
// 注意：`wsl --cd <path>` 对 /mnt 路径有 bug（报 ERROR_PATH_NOT_FOUND），所以用 bash -c 包一层 cd。
//
// 用户模型：监听用户列表（monitoredUsers，设置界面配置，空 = 只默认用户）。
// 侧边栏遍历每个监听用户读各自的 ~/.claude/projects；每个会话记住自己的 wslUser（sidecar），
// 起 claude / 定位会话文件都按该会话的用户，不再用全局单值（修掉"resume 用错用户"的 bug）。
import { execFile, spawn } from 'child_process'
import { StringDecoder } from 'string_decoder'
import { promisify } from 'util'

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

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

// UNC 路径 → WSL 内 Linux 路径（//wsl.localhost/<distro>/<rest> → /<rest>）。
// 9P/UNC 写入的文件属主固定是 root（实测），claude 以普通用户跑时写不了 → /compact EACCES。
// 所以"写 jsonl"这类要 claude 能原地重写的操作，改走 wslExecAsUser 在 WSL 内以目标用户身份落盘。
// 调用方传进来的都是 path.join 的结果（Windows 上分隔符是反斜杠：\\wsl.localhost\<distro>\...），
// 所以先把反斜杠归一成正斜杠再匹配。之前只认正斜杠形式，反斜杠 UNC 原样返回，进了 bash 的单引号
// 就成了一个"名字里带反斜杠的相对路径"——cat > 落在进程 cwd（exe 目录），写到 app 安装目录里
// 一堆 100MB+ 的假 jsonl，而真正的目标文件根本没写。认不出 UNC 时返回 undefined，让调用方直接报错。
export function uncToLinux(unc: string): string | undefined {
  const norm = unc.replace(/\\/g, '/')
  const m = norm.match(/^\/\/wsl(?:\.localhost|\$)\/[^/]+\/(.*)$/)
  return m ? '/' + m[1] : undefined
}

// 在 WSL 内以指定用户身份跑一条 bash 命令（stdin 喂数据，stdout 收结果）。
// user 空 = 默认用户。用于"以目标用户身份写文件"：文件属主 = 该用户，claude 之后能原地重写。
// 返回 { code, stdout, stderr }；wsl 不存在 / 无发行版 → code 非 0。
// stdin：字符串（utf8，如 base64 上传）或二进制 Buffer（远端包，分块写、等 drain）。
// 远端提前退出而 stdin 还没写完时，EPIPE 只记日志，结果仍按退出码返回。
export function wslExecAsUser(
  user: string | undefined,
  bashCmd: string,
  stdin?: string | Buffer,
  timeoutMs = 600000
): Promise<{ code: number; stdout: string; stderr: string }> {
  const d = wslDistro()
  return new Promise((resolve) => {
    void d.then((distro) => {
      if (!distro) {
        resolve({ code: 1, stdout: '', stderr: 'no distro' })
        return
      }
      const userArgs = user ? ['-u', user] : []
      // 用 -e（--exec）而不是 --：`--` 会先经过发行版的默认 shell，命令串里的 $var / `cmd` 被外层
      // 先展开掉（远端包安装的平台探测 `a=$(uname -m)` 因此拿到空串）。-e 不过外层 shell，
      // bash -c 拿到的是原样脚本；stdin 管道、引号、退出码都实测不受影响。
      const p = spawn('wsl', ['-d', distro, ...userArgs, '-e', 'bash', '-c', bashCmd], { stdio: ['pipe', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      let done = false
      // 按 utf8 增量解码：中文等多字节字符可能被切在两个 chunk 之间，逐 chunk toString 会出乱码
      // （降级列举取回的会话标题里有中文）。
      const outDec = new StringDecoder('utf8')
      const errDec = new StringDecoder('utf8')
      const finish = (r: { code: number; stdout: string; stderr: string }) => {
        if (done) return
        done = true
        clearTimeout(t)
        out += outDec.end()
        resolve({ code: r.code, stdout: out, stderr: r.stderr + errDec.end() })
      }
      const t = setTimeout(() => {
        try {
          p.kill()
        } catch {
          /* ignore */
        }
        finish({ code: 1, stdout: out, stderr: err + `\nwsl exec 超时（${Math.round(timeoutMs / 1000)}s）` })
      }, timeoutMs)
      p.stdout.on('data', (c: Buffer) => (out += outDec.write(c)))
      p.stderr.on('data', (c: Buffer) => (err += errDec.write(c)))
      p.on('error', (e) => finish({ code: 1, stdout: out, stderr: err + String(e.message) }))
      p.on('close', (code) => finish({ code: code ?? 1, stdout: out, stderr: err }))
      const si = p.stdin
      if (!si) return
      si.on('error', (e: Error) => console.warn('[wsl] exec stdin 写入中断：', String(e)))
      void (async () => {
        try {
          if (typeof stdin === 'string') {
            si.write(stdin)
          } else if (stdin) {
            const CHUNK = 1 << 20
            for (let i = 0; i < stdin.length; i += CHUNK) {
              si.write(stdin.subarray(i, Math.min(i + CHUNK, stdin.length)))
              while (si.writableLength > 8 << 20 && !done) await sleep(20)
            }
          }
          si.end()
        } catch (e) {
          if (!done) console.warn('[wsl] exec stdin 写入失败：', String(e))
        }
      })()
    })
  })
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
