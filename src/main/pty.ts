// TUI 模式：用 node-pty 起一个"真交互"的 claude（不带 stream-json 那套参数），
// 让 CLI 原生的 TUI 直接跑在终端里。可视化模式（claude.ts）和这里共享同一个 jsonl 会话。
// Windows 上 node-pty 走 ConPTY；claude 是 npm shim，用 cmd /c 起。
// WSL 会话：ConPTY 直接驱动 wsl.exe（wsl -d <distro> -- bash -lic 'cd <cwd> && exec claude'），
// 和可视化模式（claude.ts）同一套驱动方式，只是这里起的是交互 TUI 而非 stream-json。
import { spawn, type IPty } from 'node-pty'
import path from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { wslDistro, toLinuxPath, shQuote } from './wsl'
import { resolveSettingsPath, extractSettingsArg, warnSettingsConflict, markIdle } from './hooks'
import { appLog } from './applog'
import { classifyPtyTail } from '../shared/start-fail'
import type { HostKind } from '../shared/types'

const execFileAsync = promisify(execFile)

interface PtySession {
  id: string
  pty: IPty
  emit: (e: PtyEvent) => void
  // 去 ANSI 后的输出尾巴（最多 TAIL_MAX 字节）：进程启动即退出时用来判断原因
  tail: string
  startedAt: number
  // 新会话回填了真实 sessionId（adoptPty）：之后的退出不算"没起来"
  adopted: boolean
  // cc2desk 自己停掉的（切到内置 / 用户点停止 / 退出应用）：不算"没起来"
  stopped?: boolean
  // 本 pty 对应的 conhost.exe PID（ConPTY 控制台宿主，父进程是主进程）。
  // node-pty 的 kill() 拿到的控制台进程列表里没有它 → 不显式杀会泄漏（每个 7-13MB）。
  conhostPid?: number
}

export type PtyEvent =
  | { type: 'pty:data'; ptyId: string; data: string }
  // detail：进程没起来时的人话原因（classifyPtyTail 认出来的才有；正常退出 / 认不出不带）
  | { type: 'pty:exit'; ptyId: string; code: number; detail?: string }

const sessions = new Map<string, PtySession>()
// 正在起、还没 spawn 完的 ptyId。StrictMode 双挂载 / 快速重开时，
// 两次 startPty 可能都还没进 sessions，靠这个集合挡住并发重复 spawn。
const pending = new Set<string>()
// 新会话 TUI 回填后登记：ptyId（形如 tui-new-<tok>）→ 真实 sessionId。
// 这样 ws:list 能把新会话的 pty 映射回真实 id，点亮绿圆 / 「打开的会话」。
const ptyAdoptions = new Map<string, string>()

// ptyId → 真实 sessionId（有回填登记用登记的，否则去掉 tui- 前缀）
export function ptySessionId(ptyId: string): string {
  return ptyAdoptions.get(ptyId) ?? ptyId.replace(/^tui-/, '')
}

export function adoptPty(ptyId: string, sessionId: string): void {
  ptyAdoptions.set(ptyId, sessionId)
  const s = sessions.get(ptyId)
  if (s) s.adopted = true
}

// ---- 启动失败诊断 ----
// 终端输出里留着"为什么没起来"（command not found / cd 失败 / settings not found …）。
// 留一段去 ANSI 的尾巴，退出时翻成原因随 pty:exit 带给渲染层 + 记日志。
// 只在"没起来"时用：新会话还没回填 id，或启动 30 秒内非 0 退出。正常用完退出（/exit、
// Ctrl+D）的输出里是对话内容，不分析、不记。
const TAIL_MAX = 8192
const START_FAIL_WINDOW_MS = 30000
// CSI / OSC / 单字符转义
const ANSI_RE = /\x1b\[[0-9;?<>=]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]|[\x00-\x08\x0b-\x1f\x7f]/g

function classifyExit(s: PtySession, exitCode: number): string | undefined {
  const failed = !s.stopped && (!s.adopted || (exitCode !== 0 && Date.now() - s.startedAt < START_FAIL_WINDOW_MS))
  if (!failed) return undefined
  return classifyPtyTail(s.tail, exitCode)
}

// ---- conhost 回收 ----
// ConPTY 的 conhost.exe 父进程是主进程（不是 shell 的控制台），node-pty kill() 拿到的
// 控制台进程列表里没有它 → 每次 kill 泄漏一个（7-13MB，实测累积到几十个）。
// 做法：spawn 后 diff 出本 pty 的 conhost PID 存进 session，kill 时显式 process.kill 掉
// （SIGTERM 在 Windows 上即 TerminateProcess，已验证）。
// 短时间连开多个 pty 时，光靠 diff 分不清新 conhost 归谁 → 按 conhost 创建时间序
// 分配给 spawn 序（conhost 在 CreatePty 时创建、早于 shell，顺序稳定）。
// 基线用"整批第一个 pty 的 before 快照"（批前状态）：后续 pty 的 before 会包含本批更早
// pty 刚建的 conhost，若各用各的会把前一个的 conhost 误判成"已存在"而漏分配（已实测）。

interface ConhostCapture {
  order: number
  t0: number
}
const conhostCaptures = new Map<string, ConhostCapture>()
const conhostAssigned = new Set<number>()
let conhostCaptureSeq = 0
let conhostPolling = false
// 整批共享基线：本批第一个 pty 的 before 快照（批前状态）。批结束（无待捕获）时清空。
let conhostBaseline: Set<number> | null = null

// 本进程名下的 conhost：pid → 创建时间 ticks（用于排序）。
function listConhostChildren(): Promise<Map<number, number>> {
  const filter = `Name='conhost.exe' and ParentProcessId=${process.pid}`
  return execFileAsync('powershell', [
    '-NoProfile',
    '-Command',
    `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { "$($_.ProcessId) $($_.CreationDate.Ticks)" }`
  ], { timeout: 4000 })
    .then((res) => {
      const m = new Map<number, number>()
      for (const line of res.stdout.split(/\r?\n/)) {
        const [pid, ticks] = line.trim().split(' ')
        const p = parseInt(pid, 10)
        if (p) m.set(p, parseInt(ticks, 10) || 0)
      }
      return m
    })
    .catch(() => new Map<number, number>())
}

function killConhost(pid?: number): void {
  if (!pid) return
  try {
    process.kill(pid)
  } catch {
    /* 已退出（ESRCH），忽略 */
  }
}

// spawn 前调：登记本 pty 的捕获（顺序号），并拉起轮询。
// 整批第一个 pty 的 before 快照作为共享基线（批前状态）；后续 pty 的 before 忽略
// （它们会包含本批更早 pty 刚建的 conhost，不能当基线）。
function beginConhostCapture(ptyId: string, before: Map<number, number>): void {
  if (conhostCaptures.size === 0) conhostBaseline = new Set(before.keys())
  conhostCaptures.set(ptyId, { order: conhostCaptureSeq++, t0: Date.now() })
  void conhostPollLoop()
}

// 轮询循环：有待捕获时才跑；自调度（await 完再排下一次），避免 powershell 调用堆积。
async function conhostPollLoop(): Promise<void> {
  if (conhostPolling) return
  conhostPolling = true
  try {
    while (conhostCaptures.size > 0) {
      await new Promise((r) => setTimeout(r, 700))
      // 过期（4s 还没出现 conhost 的）放弃，退回泄漏，不阻塞
      for (const [ptyId, c] of [...conhostCaptures]) {
        if (Date.now() - c.t0 > 4000) conhostCaptures.delete(ptyId)
      }
      if (conhostCaptures.size === 0) return
      const now = await listConhostChildren()
      const baseline = conhostBaseline ?? new Set<number>()
      const fresh = [...now.entries()].filter(([pid]) => !baseline.has(pid) && !conhostAssigned.has(pid))
      if (fresh.length === 0) continue
      fresh.sort((a, b) => a[1] - b[1]) // conhost 创建序
      const pending = [...conhostCaptures.entries()].sort((a, b) => a[1].order - b[1].order)
      for (let i = 0; i < fresh.length && i < pending.length; i++) {
        const [ptyId] = pending[i]
        const s = sessions.get(ptyId)
        if (s) {
          s.conhostPid = fresh[i][0]
          console.log(`[cc2desk:pty] conhost assign ${ptyId} → conhost ${fresh[i][0]}`)
        }
        conhostAssigned.add(fresh[i][0])
        conhostCaptures.delete(ptyId)
      }
    }
    conhostBaseline = null
  } finally {
    conhostPolling = false
  }
}

// 启动清扫：上次运行残留的 conhost（父进程=主进程，但已无对应活 pty）。
// 只在启动时跑——那时还没有活 pty，本进程名下的 conhost 全是孤儿。
// 只动 ParentProcessId=自己的 conhost，不影响其他 cc2desk 实例。
export async function sweepOrphanConhosts(): Promise<void> {
  const orphans = await listConhostChildren()
  for (const pid of orphans.keys()) killConhost(pid)
}

// 启动清扫（跨实例）：杀掉"父进程已死"的 headless conhost。
// 这些是上一个 cc2desk 实例崩溃/被强杀后残留的 ConPTY 控制台宿主——父进程 pid 已死，
// 对任何后续实例的 sweepOrphanConhosts（只认 ParentProcessId=自己）都不可见，于是跨重启
// 累积（实测一次能攒到十几个，每个 7-13MB）。父进程死了 = 创建它的 cc2desk 没了 = ConPTY
// 已死 = conhost 是僵尸，杀它绝对安全；父进程还活着的（别的活实例 / 本实例活 pty）一律不碰。
// 判定全在 PowerShell 里做（父 pid 是否还存在于进程表），避免 process.kill(pid,0) 在
// Windows 上的 EPERM 误判（对别的用户/服务进程探活会抛 EPERM 而非 ESRCH，会把活 conhost 误判成孤儿）。
export async function sweepDeadParentConhosts(): Promise<void> {
  const res = await execFileAsync('powershell', [
    '-NoProfile',
    '-Command',
    `$live = @(Get-CimInstance Win32_Process).ProcessId; ` +
      `Get-CimInstance Win32_Process -Filter "Name='conhost.exe'" | ` +
      `Where-Object { $_.CommandLine -like '*--headless*' -and ($live -notcontains $_.ParentProcessId) } | ` +
      `ForEach-Object { $_.ProcessId }`
  ], { timeout: 8000 })
    .catch(() => null)
  if (!res) return
  for (const line of res.stdout.split(/\r?\n/)) {
    const pid = parseInt(line.trim(), 10)
    if (pid) killConhost(pid)
  }
}

// 构造 claude 交互命令。resumeId 有 → 续接已有会话；无 → 全新交互会话。
// extraArgs 是用户为该会话设置的额外参数（sidecar 持久化），拼在 claude 后、--resume 前。
// windows：cmd /c claude（npm shim）。wsl：wsl.exe -d <distro> -- bash -lic 'cd <cwd> && exec claude'。
// 返回 { file, args, cwd? }：wsl 不传 spawn 的 cwd（linux 路径会让 ConPTY 抛 ENOENT，cd 在 bash -c 里做）。
async function buildCmd(
  host: HostKind,
  cwd: string,
  resumeId?: string,
  extraArgs?: string[],
  settingsPath?: string,
  wslUser?: string,
  fullPermissions?: boolean
): Promise<{ file: string; args: string[]; cwd?: string }> {
  // 额外参数里可能带 --settings <path>（用户习惯）：抽出来和"settings 路径"字段二选一
  // 走统一合并——不抽的话会和我们自动追加的 --settings 重复，用户的被覆盖。
  const { rest: extra, settingsPath: settingsFromArgs } = extractSettingsArg(extraArgs)
  const resume = resumeId ? ['--resume', resumeId] : []
  // 完全权限：bypass permissions（会话级，sidecar 持久化）
  const permFlag = fullPermissions ? ['--dangerously-skip-permissions'] : []
  // 两处同时填了 settings：字段优先，但要让用户知道额外参数里那份被忽略了
  if (settingsPath && settingsFromArgs) {
    warnSettingsConflict(`「settings 路径」和「额外参数」里的 --settings 同时存在，已用前者：${settingsPath}`)
  }
  // 状态监测钩子：--settings 指向含 cc2desk 钩子的文件（与用户全局/项目 settings 自动合并，已实测共存）。
  // 引号规则：WSL 分支拼 bash -c 字符串，要 shQuote 单引号；Windows 分支【不能】预加引号——
  // node-pty 的 argsToCommandLine 自己做完整 argv→cmdline 转义（含空格自动加引号、内嵌 "
  // 转义成 \"），预加的双引号会变成路径里的字面引号（实测：claude 报 Settings file not found: "C:\...）。
  const settings = await resolveSettingsPath(host, settingsPath || settingsFromArgs)
  const settingsFlag = ['--settings', host === 'wsl' ? shQuote(settings) : settings]
  if (host === 'wsl') {
    const distro = (await wslDistro()) ?? ''
    // 按会话自己的 wslUser 起（空 = 默认用户），不再用全局单值（修掉 resume 用错用户）。
    const userArgs = wslUser ? ['-u', wslUser] : []
    const linuxCwd = toLinuxPath(cwd)
    const inner = `cd ${shQuote(linuxCwd)} && exec claude ${[...extra, ...resume, ...permFlag, ...settingsFlag].join(' ')}`.trim()
    // node-pty 的 ConPTY 不从 PATH 解析可执行文件，必须给 wsl.exe 绝对路径（裸 wsl 会 File not found）。
    // 指定了 WSL 用户就 -u <user>，让 claude 以该用户身份跑（会话落该用户 home 下）。
    const wslExe = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'wsl.exe')
    return { file: wslExe, args: ['-d', distro, ...userArgs, '--', 'bash', '-lic', inner] }
  }
  return { file: 'cmd.exe', args: ['/c', 'claude', ...extra, ...resume, ...permFlag, ...settingsFlag], cwd }
}

// 干净的 env（过滤掉 undefined 值），并设 TERM 让 TUI 正常上色。
// 关键：剥掉 CLAUDE_CODE_CHILD_SESSION —— 它会让 claude 关掉 transcript 落盘（jsonl），
// 而我们的可视化模式靠读 jsonl 续接会话。cc2desk 独立启动时本就没有这个标记，
// 但万一从某个 claude 会话里拉起 cc2desk，也得保证落盘开着。
function buildEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v
  delete env['CLAUDE_CODE_CHILD_SESSION']
  env['TERM'] = 'xterm-256color'
  return env
}

export async function startPty(
  ptyId: string,
  cwd: string,
  resumeId: string | undefined,
  host: HostKind,
  emit: (e: PtyEvent) => void,
  extraArgs?: string[],
  settingsPath?: string,
  wslUser?: string,
  fullPermissions?: boolean
): Promise<void> {
  // 幂等：pty 已活着（或正在起）就直接返回，不重复 spawn。
  // 这样"切走再切回"复用同一个 pty，滚动历史保留，不会重开。
  if (sessions.has(ptyId) || pending.has(ptyId)) return
  pending.add(ptyId)
  try {
    await startPtyInner(ptyId, cwd, resumeId, host, emit, extraArgs, settingsPath, wslUser, fullPermissions)
  } finally {
    pending.delete(ptyId)
  }
}

async function startPtyInner(
  ptyId: string,
  cwd: string,
  resumeId: string | undefined,
  host: HostKind,
  emit: (e: PtyEvent) => void,
  extraArgs?: string[],
  settingsPath?: string,
  wslUser?: string,
  fullPermissions?: boolean
): Promise<void> {
  const { file, args, cwd: spawnCwd } = await buildCmd(host, cwd, resumeId, extraArgs, settingsPath, wslUser, fullPermissions)
  // WSL 无发行版：buildCmd 仍会返回 wsl.exe，但 distro 为空会起一个空会话。这里提前挡掉。
  if (host === 'wsl' && !(await wslDistro())) {
    appLog('pty', 'start failed', { ptyId, host, wslUser, cwd, resumeId: resumeId ?? 'new', detail: 'WSL 不可用：未找到默认发行版' })
    emit({ type: 'pty:data', ptyId, data: 'WSL 不可用：未找到默认发行版。\r\n' })
    emit({ type: 'pty:exit', ptyId, code: 1, detail: 'WSL 不可用：没有找到默认发行版' })
    return
  }
  // spawn 前快照本进程名下的 conhost，spawn 后 diff 出本 pty 的 conhost（见 captureConhost）。
  const conhostBefore = await listConhostChildren()
  const pty = spawn(file, args, {
    name: 'xterm-256color',
    cols: 100,
    rows: 30,
    ...(spawnCwd ? { cwd: spawnCwd } : {}),
    env: buildEnv()
  })
  const s: PtySession = { id: ptyId, pty, emit, tail: '', startedAt: Date.now(), adopted: false }
  sessions.set(ptyId, s)
  console.log(`[cc2desk:pty] startPty ${ptyId} host=${host} user=${wslUser ?? 'default'} cwd=${cwd} resume=${resumeId ?? 'new'}`)
  beginConhostCapture(ptyId, conhostBefore)
  // 临时抓包（调试 xterm buffer desync 用）：CC2DESK_PTY_CAPTURE=<file> 时把 pty 原始输出
  // 追加写盘，用于分析 claude 发的擦除/重画序列 xterm 是否正确应用。默认关。
  const captureFile = process.env['CC2DESK_PTY_CAPTURE']
  const capStream = captureFile ? require('fs').createWriteStream(captureFile, { flags: 'a' }) : null
  pty.onData((data) => {
    if (capStream) capStream.write(`\n\x1b[36m=== ${new Date().toISOString()} ===\x1b[0m\n`)
    if (capStream) capStream.write(data)
    s.tail = (s.tail + data.replace(ANSI_RE, '')).slice(-TAIL_MAX)
    s.emit({ type: 'pty:data', ptyId, data })
  })
  pty.onExit(({ exitCode }) => {
    // 自然退出也回收 ConPTY 控制台宿主（conhost.exe）：node-pty 只在 kill() 里回收，
    // 不显式 kill 会残留 conhost（claude 一退出就变孤儿）。WSL 会话杀 wsl.exe 会连带
    // 带走 WSL 侧的 claude/bash（已实测），所以 Windows / WSL 都走这一条。
    try {
      s.pty.kill()
    } catch {
      /* ignore */
    }
    killConhost(s.conhostPid)
    sessions.delete(ptyId)
    const detail = classifyExit(s, exitCode)
    if (detail) appLog('pty', 'start failed', { ptyId, host, wslUser, cwd, resumeId: resumeId ?? 'new', code: exitCode, detail, tail: s.tail.replace(/\s+/g, ' ').slice(-600) })
    s.emit({ type: 'pty:exit', ptyId, code: exitCode, ...(detail ? { detail } : {}) })
  })
}

// 临时抓包（调试 xterm buffer desync 用）：CC2DESK_PTY_CAPTURE=<file> 时，把【输入路径】
// （renderer → pty 的键盘/IME 字节）追加写到 <file>.in，用于看 xterm.js 在中文 IME 组合时
// 到底往 pty 发了什么。默认关。惰性建流，避免每次 write 都判 env。
let inputCapStream: import('fs').WriteStream | null = null
function inputCapture(data: string): void {
  const f = process.env['CC2DESK_PTY_CAPTURE']
  if (!f) return
  if (!inputCapStream) inputCapStream = require('fs').createWriteStream(f + '.in', { flags: 'a' })
  const stream = inputCapStream
  if (!stream) return
  stream.write(`\n\x1b[35m=== IN ${new Date().toISOString()} ===\x1b[0m\n`)
  stream.write(data)
}

export function writePty(ptyId: string, data: string): void {
  const s = sessions.get(ptyId)
  if (!s) return
  inputCapture(data)
  s.pty.write(data)
  // TUI 里 Ctrl+C（\x03）= 中止当前任务。中止不一定触发 Stop 钩子，状态机会卡在
  // running（绿圆闪）；这里嗅到 \x03 就显式置 idle。
  if (data.includes('\x03')) markIdle(ptySessionId(ptyId))
}

export function resizePty(ptyId: string, cols: number, rows: number): void {
  try {
    sessions.get(ptyId)?.pty.resize(cols, rows)
  } catch {
    /* ignore */
  }
}

export function stopPty(ptyId: string): void {
  const s = sessions.get(ptyId)
  if (!s) return
  console.log(`[cc2desk:pty] stopPty ${ptyId} conhostPid=${s.conhostPid ?? '∅'}`)
  s.stopped = true
  try {
    s.pty.kill()
  } catch {
    /* ignore */
  }
  killConhost(s.conhostPid)
  sessions.delete(ptyId)
}

// 按 sessionId 停 pty：遍历活着的 pty，把 ptySessionId(ptyId) 解析回 sessionId 后比对。
// 这样无论 pty 是 `tui-<sessionId>`（点开已有会话）还是 `tui-new-<tok>`（新建会话回填后），
// 都能停到——renderer 侧不必知道 ptyId 的真实形态，避免"新建会话关不掉"的 ptyId 不匹配。
export function stopPtyBySession(sessionId: string): void {
  if (!sessionId) return
  for (const ptyId of [...sessions.keys()]) {
    if (ptySessionId(ptyId) === sessionId) stopPty(ptyId)
  }
}

// 停掉所有活着的 pty（app 退出前调，避免 ConPTY 控制台宿主 / wsl.exe 残留）。
export function stopAllPty(): void {
  for (const ptyId of [...sessions.keys()]) stopPty(ptyId)
}

export function isPtyLive(ptyId: string): boolean {
  return sessions.has(ptyId)
}

// 当前活着的 pty id 集合（供侧边栏把 TUI 会话也标成"激活"）。
// ptyId 形如 `tui-<sessionId>` 或 `tui-new`，这里原样返回，由调用方映射回 sessionId。
export function livePtyIds(): Set<string> {
  return new Set(sessions.keys())
}
