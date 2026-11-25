// 远端会话连接层（DESIGN-REMOTE.md §4/§5）：cc2desk 主进程 ↔ cc2desk-serve daemon。
//
// 两种承载，协议帧完全一致（NDJSON over stdio 通道）：
//   WSL：wsl.exe 子进程的 stdin/stdout 管道（不出本机）；
//   SSH：ssh2 库（密码/密钥）的 shell 通道（主机配置 settings.remoteHosts，密码
//        safeStorage 加密，见 ssh.ts）。一条 Client 连接承载全部动作：
//        exec 跑安装器 → shell 承载协议流。
// 连接按 host 键缓存（wsl:<user> / ssh:<name>），首个远端会话开启时懒建：
// ensureInstalled（上传 bundle + npm install，秒级缓存命中跳过）→ 起 daemon →
// hello 握手。daemon 断开 → 对该连接上每个会话 emit stopped 收尾，UI 回落
// "重新打开即 resume"。
//
// push 路由：daemon 的 push（event/partial/status/settings/permission…）按
// sessionId 路由到发起会话时注册的 emit（与本地 SDK 会话同一 session:event 通道）；
// {type:'state'} 例外——映射回 hooks.ts 本地状态机（通知/前台过滤在本地做，
// daemon 的状态机只负责算出转移，见 applyRemoteState）。
//
// env 中继（§2.5）：远端 shell 没有 Windows 侧的网关变量（ANTHROPIC_BASE_URL
// 等）；settings 文件里的 env 段在 client 侧读出来，随 start/startIdle 传给
// daemon 注入 CLI 子进程。
import { spawn } from 'child_process'
import { app } from 'electron'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import type { Client, ClientChannel } from 'ssh2'
import { NdjsonReader, REMOTE_PROTOCOL_VERSION, type RemoteFrame } from '../shared/remote-protocol'
import { wslDistro, wslHome, wslExecAsUser, shQuote } from './wsl'
import { sshConnect, sshExec, sshShell, resolveHost } from './ssh'
import { applyRemoteState } from './hooks'
import { fetchText, fetchVerified, updateBaseUrl } from './updater'
import { parseRemoteIndex } from './pure/update'
import { UPDATE_PUBKEY_SPKI_B64 } from './update-pubkey'
import type { RemoteHostCfg } from './settings'
import type {
  ChatMessage,
  ContextUsage,
  LiveEvent,
  PermissionRespond,
  RemoteProgress,
  SessionSettings,
  StartSessionOpts
} from '../shared/types'

export type { RemoteProgress }

// ---- 载体抽象（wsl.exe 子进程 / ssh2 shell 通道同构）----

// 承载 NDJSON 的单向写端 + 拆除。daemon 的 stdout 由 factory 直接灌 reader。
interface Wire {
  write(s: string): void
  end(): void
  kill(): void
}

// 远端命令执行器（安装器用）：code = 退出码，stdin 可喂数据。
// stdin：字符串（utf8 文本，如 base64 上传）或二进制 Buffer（远端包，分块写、带背压）；
// timeoutMs 缺省 600s。
type Runner = (cmd: string, stdin?: string | Buffer, timeoutMs?: number) => Promise<{ code: number; stdout: string; stderr: string }>

interface WireAttach {
  wire: Wire
  run?: Runner // 存活期间的 exec 通道（ssh 有；wsl 走 wslExecAsUser 不需要）
}

type WireFactory = (
  onData: (chunk: string) => void,
  onExit: () => void,
  onStderr: (chunk: string) => void,
  onProgress: (p: RemoteProgress) => void
) => Promise<WireAttach>

// ---- 连接准备进度（首装远端包要几十秒到几分钟，UI 要有反馈）----

const progressListeners = new Set<(key: string, p: RemoteProgress) => void>()

// 订阅"某条连接（key = wsl:<user> / ssh:<name>）准备进度"。返回退订函数。
export function onRemoteProgress(fn: (key: string, p: RemoteProgress) => void): () => void {
  progressListeners.add(fn)
  return () => {
    progressListeners.delete(fn)
  }
}

// 同阶段内的字节进度最多每 interval ms 报一次（下载是按 chunk 回调的，不节流会刷上千条 IPC）；
// 阶段变化立即上报。
function throttleProgress(fn: (p: RemoteProgress) => void, interval = 200): (p: RemoteProgress) => void {
  let last = 0
  let lastStage = ''
  let timer: NodeJS.Timeout | null = null
  const flush = () => {
    timer = null
    if (!pending) return
    last = Date.now()
    lastStage = pending.stage
    const p = pending
    pending = null
    fn(p)
  }
  let pending: RemoteProgress | null = null
  return (p) => {
    pending = p
    if (p.stage !== lastStage || p.stage === 'done' || Date.now() - last >= interval) {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      flush()
    } else if (!timer) {
      timer = setTimeout(flush, interval)
    }
  }
}

// ---- 连接（一台 host 一条）----

class RemoteConn {
  private wire: Wire | null = null
  private attach: WireAttach | null = null
  private reader = new NdjsonReader((f) => this.onFrame(f))
  private nextId = 1
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private pendingEmits: ((e: LiveEvent) => void)[] = [] // start 未回 id 前的 emit（首 push 到达即绑定）
  alive = false
  private dead = false // kill/退出后拒绝 rpc；hello 握手阶段 alive 尚未置位，不能用 alive 当守卫
  readonly key: string
  starting: Promise<void> | null = null

  constructor(
    readonly kind: 'wsl' | 'ssh',
    readonly label: string, // wsl:user / ssh 主机名（日志与排障用）
    private factory: WireFactory
  ) {
    this.key = kind === 'wsl' ? `wsl:${label}` : `ssh:${label}`
  }

  private emitFor(sessionId: string): ((e: LiveEvent) => void) | undefined {
    return sessionEmits.get(sessionId) ?? this.pendingEmits[0]
  }
  private bindEmit(sessionId: string): void {
    if (!sessionId || sessionEmits.has(sessionId)) return
    const emit = this.pendingEmits.shift()
    if (emit) sessionEmits.set(sessionId, emit)
  }

  private onFrame(f: RemoteFrame): void {
    if ('push' in f && f.push) {
      const ev = f.ev
      // state 走本地状态机（前台过滤 + 系统通知在本地），由 hooks 推给 renderer
      if (ev.type === 'state') {
        applyRemoteState(ev.sessionId, ev.state)
        this.bindEmit(ev.sessionId)
        return
      }
      if (ev.type === 'remote-progress') return // 只在本地产生，daemon 不该推；真推了也无处投递
      this.bindEmit(ev.sessionId)
      this.emitFor(ev.sessionId)?.(ev)
      return
    }
    if ('ok' in f && this.pending.has(f.id)) {
      const p = this.pending.get(f.id)!
      this.pending.delete(f.id)
      if (f.ok) p.resolve(f.result)
      else p.reject(new Error(f.error ?? 'daemon 错误'))
    }
  }

  rpc<T = unknown>(op: string, args?: Record<string, unknown>): Promise<T> {
    if (this.dead || !this.wire) return Promise.reject(new Error('远端连接已断开'))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      this.wire!.write(JSON.stringify({ id, op, args }) + '\n')
    })
  }

  // 存活期间的远端 exec（ssh 载体才有；settings 文件读取用）。wsl → undefined。
  run(cmd: string, stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> | undefined {
    return this.attach?.run?.(cmd, stdin)
  }

  // ensureInstalled + 起 daemon + hello。并发调只跑一次（starting 复用）。
  async start(): Promise<void> {
    if (this.alive) return
    if (!this.starting) this.starting = this.doStart()
    try {
      await this.starting
    } finally {
      this.starting = null
    }
  }

  // 后台只读 RPC（文件树 / 查看器 2s 轮询 / @ 补全）用：活着 → 立即可用；正在准备 → 等这次准备
  // （失败随它报错）；没活着也没在准备 → 报"远端未连接"。绝不在后台触发 start()：
  // getConn 失败/断开后会把连接从表里删掉，后台调用若各自冷启动，SSH 掉线时 2s 轮询就会
  // 不停地重连 + 重装远端包。连接只由显式的会话操作（start/startIdle/打开会话读历史）建立。
  async join(): Promise<RemoteConn> {
    if (this.alive) return this
    if (this.starting) {
      await this.starting
      if (this.alive) return this
    }
    throw new Error('远端未连接')
  }

  private async doStart(): Promise<void> {
    this.dead = false
    const report = (p: RemoteProgress) => {
      for (const l of progressListeners) l(this.key, p)
    }
    const att = await this.factory(
      (c) => this.reader.feed(c),
      () => this.onExit(),
      (c) => process.stderr.write(`[remote:${this.key}] ${c}`),
      throttleProgress(report)
    )
    this.attach = att
    this.wire = att.wire

    try {
      report({ stage: 'launch', label: '启动远端守护进程' })
      const hello = await withTimeout(this.rpc('hello', { protocolVersion: REMOTE_PROTOCOL_VERSION }), 30000, 'hello 握手超时')
      const v = (hello as { version?: unknown })?.version
      if (typeof v !== 'string') throw new Error('hello 应答缺 version')
    } catch (e) {
      this.kill()
      throw e instanceof Error ? e : new Error(String(e))
    }
    this.alive = true
    report({ stage: 'done', label: '' })
  }

  private onExit(): void {
    this.alive = false
    this.dead = true
    this.wire = null
    this.attach = null
    const err = new Error('远端连接已断开')
    for (const p of this.pending.values()) p.reject(err)
    this.pending.clear()
    conns.delete(this.key)
    // 该连接上的每个会话：收尾 stopped（UI 回落"重新打开即 resume"）
    for (const [sid, conn] of sessionOwner) {
      if (conn !== this) continue
      sessionOwner.delete(sid)
      const emit = sessionEmits.get(sid)
      sessionEmits.delete(sid)
      emit?.({ type: 'status', sessionId: sid, status: 'stopped' })
    }
  }

  kill(): void {
    this.alive = false
    this.dead = true
    try {
      this.wire?.kill()
    } catch {
      /* ignore */
    }
    this.wire = null
    this.attach = null
    conns.delete(this.key)
  }
}

// ---- 两种载体工厂 ----

// WSL：安装器走 wslExecAsUser，daemon = wsl.exe 子进程。
function wslFactory(user: string | undefined): WireFactory {
  return async (onData, onExit, onStderr, onProgress) => {
    const distro = await wslDistro()
    if (!distro) throw new Error('未找到 WSL 发行版（wsl -l -v 无默认发行版）')
    const home = await wslHome(user)
    if (!home) throw new Error('WSL home 探测失败（wsl.exe 无响应）')
    await ensureInstalledRun((cmd, stdin, ms) => wslExecAsUser(user, cmd, stdin, ms), home, onProgress)

    const userArgs = user ? ['-u', user] : []
    // bash -lc：登录 shell 才有 nvm 等注入的 PATH（node 不一定在 /usr/bin）。
    // profile 若往 stdout echo 横幅，NdjsonReader 会丢弃解析失败的行，不炸协议。
    const proc = spawn(
      'wsl',
      ['-d', distro, ...userArgs, '--', 'bash', '-lc', 'exec node "$HOME/.cc2desk/serve.mjs"'],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    )
    proc.stdout?.setEncoding('utf8')
    proc.stdout?.on('data', onData)
    proc.stderr?.setEncoding('utf8')
    proc.stderr?.on('data', onStderr)
    proc.on('exit', () => onExit())
    return {
      wire: {
        write: (s) => proc.stdin?.write(s),
        end: () => proc.stdin?.end(),
        kill: () => {
          try {
            proc.kill()
          } catch {
            /* ignore */
          }
        }
      }
    }
  }
}

// SSH：一条 Client 连接承载全部——exec 跑安装器（run 留给后续读远端文件）+
// shell 通道承载 NDJSON。断线（shell close / client error|close）→ onExit。
function sshFactory(cfg: RemoteHostCfg): WireFactory {
  return async (onData, onExit, onStderr, onProgress) => {
    const client = await sshConnect(cfg)
    let exited = false
    const fireExit = () => {
      if (exited) return
      exited = true
      try {
        client.end()
      } catch {
        /* ignore */
      }
      onExit()
    }
    client.on('error', (e: Error) => onStderr(`ssh error: ${e.message}\n`))
    client.on('close', () => fireExit())

    const home = (await sshExec(client, 'printf %s "$HOME"', undefined, 15000)).stdout.trim()
    if (!home || !home.startsWith('/')) throw new Error(`SSH home 探测失败（${cfg.host}）`)
    await ensureInstalledRun((cmd, stdin, ms) => sshExec(client, cmd, stdin, ms), home, onProgress)

    const shell: ClientChannel = await sshShell(client)
    shell.setEncoding('utf8')
    shell.on('data', (c: string) => onData(c))
    shell.stderr.setEncoding('utf8')
    shell.stderr.on('data', (c: string) => onStderr(c))
    shell.on('close', () => fireExit())
    // 先喂 daemon 启动命令（bash -lc 语义：登录 shell 的 PATH/node 环境）；
    // exec 替换进程后，后续写进通道的就是 daemon 的 stdin（顺序天然保持）。
    // 无 PTY → 无回显，stdout 起来即纯 NDJSON。
    shell.write('exec bash -lc \'exec node "$HOME/.cc2desk/serve.mjs"\'\n')
    return {
      wire: {
        write: (s) => shell.write(s),
        end: () => shell.end(),
        kill: () => {
          try {
            shell.close()
          } catch {
            /* ignore */
          }
          fireExit()
        }
      },
      run: (cmd, stdin) => sshExec(client, cmd, stdin)
    }
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(what)), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e) => {
        clearTimeout(t)
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    )
  })
}

// ---- 注册表 ----

const conns = new Map<string, RemoteConn>()
const sessionOwner = new Map<string, RemoteConn>()
const sessionEmits = new Map<string, ((e: LiveEvent) => void)>()

async function getConn(opts: StartSessionOpts): Promise<RemoteConn> {
  let key: string
  let conn: RemoteConn
  if (opts.host === 'ssh') {
    const cfg = resolveHost(opts.sshHost) // 未配置/找不到 → 抛错（UI 转提示）
    key = `ssh:${cfg.name}`
    let c = conns.get(key)
    if (!c) {
      c = new RemoteConn('ssh', cfg.name, sshFactory(cfg))
      conns.set(key, c)
    }
    conn = c
  } else {
    const user = opts.wslUser || undefined
    key = `wsl:${user ?? ''}`
    let c = conns.get(key)
    if (!c) {
      c = new RemoteConn('wsl', user ?? '', wslFactory(user))
      conns.set(key, c)
    }
    conn = c
  }
  await conn.start()
  return conn
}

// ---- 会话出入口（claude.ts 本地 sessions 未命中时走这里）----

function remoteOpts(opts: StartSessionOpts): StartSessionOpts {
  // settingsPath 原样透传。wsl 会话的 Windows 路径转 /mnt 形态 daemon 才读得到
  // （SSH 远端没有 /mnt 挂载，Windows 路径本来就不该出现在 ssh 会话上）。
  // 不传 hooks 合并副本——远端状态机由 daemon 消息流驱动，HTTP 钩子回 Windows
  // 反而会双驱动。
  const settingsPath =
    opts.host !== 'ssh' && opts.settingsPath?.match(/^[A-Za-z]:[\\/]/)
      ? opts.settingsPath.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_m, d: string) => `/mnt/${d.toLowerCase()}`)
      : opts.settingsPath
  return { ...opts, settingsPath }
}

async function relayEnv(opts: StartSessionOpts, conn?: RemoteConn): Promise<Record<string, string> | undefined> {
  if (!opts.settingsPath) return undefined
  const raw = await readSettingsRaw(opts.settingsPath, conn)
  if (!raw) return undefined
  try {
    const env = (JSON.parse(raw) as { env?: unknown }).env
    if (!env || typeof env !== 'object' || Array.isArray(env)) return undefined
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
      if (typeof v === 'string') out[k] = v
    }
    return Object.keys(out).length ? out : undefined
  } catch {
    return undefined
  }
}

// settings 文件读取：Windows 路径直读；Linux 路径——ssh 会话走该连接的 exec
// （真远端文件系统），wsl 会话走 UNC（daemon 同款数据，Windows 侧也能读）。
async function readSettingsRaw(p: string, conn?: RemoteConn): Promise<string | null> {
  if (/^[A-Za-z]:[\\/]/.test(p)) {
    try {
      return await fs.promises.readFile(p, 'utf8')
    } catch {
      return null
    }
  }
  if (p.startsWith('/')) {
    if (conn?.kind === 'ssh') {
      const r = conn.run(`cat ${shQuote(p)} 2>/dev/null || true`, undefined)
      if (r) {
        try {
          const { code, stdout } = await r
          return code === 0 ? stdout : null
        } catch {
          return null
        }
      }
    }
    const d = await wslDistro()
    if (d) {
      try {
        return await fs.promises.readFile(`//wsl.localhost/${d}${p}`, 'utf8')
      } catch {
        return null
      }
    }
  }
  return null
}

export async function remoteStartSession(
  opts: StartSessionOpts,
  firstMessage: string,
  emit: (e: LiveEvent) => void
): Promise<string> {
  const conn = await getConn(opts)
  conn['pendingEmits'].push(emit) // bindEmit 在首 push 到达时按 sessionId 绑定
  try {
    const sid = await conn.rpc<string>('start', {
      opts: remoteOpts(opts),
      firstMessage,
      env: await relayEnv(opts, conn)
    })
    if (typeof sid !== 'string' || !sid) throw new Error('daemon start 未返回 sessionId')
    sessionOwner.set(sid, conn)
    if (!sessionEmits.has(sid)) sessionEmits.set(sid, emit)
    return sid
  } catch (e) {
    conn['pendingEmits'] = conn['pendingEmits'].filter((x) => x !== emit)
    throw e instanceof Error ? e : new Error(String(e))
  }
}

export async function remoteStartSessionIdle(opts: StartSessionOpts, emit: (e: LiveEvent) => void): Promise<string> {
  const conn = await getConn(opts)
  conn['pendingEmits'].push(emit)
  try {
    const sid = await conn.rpc<string>('startIdle', {
      opts: remoteOpts(opts),
      env: await relayEnv(opts, conn)
    })
    if (typeof sid !== 'string' || !sid) throw new Error('daemon startIdle 未返回 sessionId')
    sessionOwner.set(sid, conn)
    if (!sessionEmits.has(sid)) sessionEmits.set(sid, emit)
    return sid
  } catch (e) {
    conn['pendingEmits'] = conn['pendingEmits'].filter((x) => x !== emit)
    throw e instanceof Error ? e : new Error(String(e))
  }
}

function connOf(sessionId: string): RemoteConn | undefined {
  return sessionOwner.get(sessionId)
}

export function remoteSend(sessionId: string, text: string): void {
  const conn = connOf(sessionId)
  if (!conn) return
  void conn.rpc('send', { sessionId, text }).catch(() => {})
}

export function remoteStop(sessionId: string): void {
  const conn = connOf(sessionId)
  if (!conn) return
  void conn.rpc('stop', { sessionId }).catch(() => {})
}

export function remoteKill(sessionId: string): void {
  const conn = connOf(sessionId)
  sessionOwner.delete(sessionId)
  const emit = sessionEmits.get(sessionId)
  sessionEmits.delete(sessionId)
  if (!conn) {
    emit?.({ type: 'status', sessionId, status: 'stopped' })
    return
  }
  void conn.rpc('kill', { sessionId }).catch(() => {})
  emit?.({ type: 'status', sessionId, status: 'stopped' })
}

export function remoteStopAll(): void {
  for (const conn of [...conns.values()]) conn.kill()
  sessionOwner.clear()
  sessionEmits.clear()
}

export function remoteIsLive(sessionId: string): boolean {
  return sessionOwner.has(sessionId)
}

export function remoteLiveIds(): Set<string> {
  return new Set(sessionOwner.keys())
}

// 权限答复整包转发（persist 落盘由 daemon 在远端做，cwd 是远端路径）。
// permission-resolved push 由 daemon 回推 → emit → renderer 收卡。
export async function remotePermRespond(r: PermissionRespond): Promise<boolean> {
  const conn = connOf(r.sessionId)
  if (!conn) return false
  return (await conn.rpc('permRespond', { ...r })) === true
}

export async function remoteGetSettings(sessionId: string): Promise<SessionSettings | null> {
  const conn = connOf(sessionId)
  if (!conn) return null
  return conn.rpc<SessionSettings | null>('getSettings', { sessionId })
}

export async function remoteSetModel(sessionId: string, model: string): Promise<void> {
  const conn = connOf(sessionId)
  if (!conn) throw new Error('会话不在线')
  await conn.rpc('setModel', { sessionId, value: model })
}

export async function remoteSetPermissionMode(sessionId: string, mode: string): Promise<void> {
  const conn = connOf(sessionId)
  if (!conn) throw new Error('会话不在线')
  await conn.rpc('setPermissionMode', { sessionId, value: mode })
}

export async function remoteSetEffort(sessionId: string, effort: string | null): Promise<void> {
  const conn = connOf(sessionId)
  if (!conn) throw new Error('会话不在线')
  await conn.rpc('setEffort', { sessionId, value: effort })
}

export async function remoteStopBackgroundTask(sessionId: string, taskId: string): Promise<void> {
  const conn = connOf(sessionId)
  if (!conn) throw new Error('会话不在线')
  await conn.rpc('stopBackgroundTask', { sessionId, taskId })
}

export async function remoteGetContextUsage(sessionId: string): Promise<ContextUsage | null> {
  const conn = connOf(sessionId)
  if (!conn) return null
  return conn.rpc<ContextUsage | null>('getContextUsage', { sessionId })
}

// ---- SSH 读操作（历史/命令/图片）走 daemon ----
// WSL 这些走 UNC 已能用（且 TUI 会话无 daemon），只有 SSH 没有 UNC 桥 → 走远端 daemon。
// 没有 sessionId 可查 conn，直接按 host 键 getConn（懒建 + start）。选中内置会话时
// startSessionIdle 已保证该 host 的 daemon 在线，这里 getConn 命中缓存。
function sshOpts(sshHost: string | undefined): StartSessionOpts {
  return { host: 'ssh', cwd: '', sshHost }
}

export async function remoteReadUserInputs(sshHost: string | undefined, dir: string): Promise<string[]> {
  const conn = await getConn(sshOpts(sshHost))
  return conn.rpc<string[]>('readUserInputs', { dir })
}

export async function remoteListCommands(sshHost: string | undefined, cwd: string): Promise<string[]> {
  const conn = await getConn(sshOpts(sshHost))
  return conn.rpc<string[]>('listCommands', { cwd })
}

export async function remoteReadHistory(
  sshHost: string | undefined,
  dir: string,
  sessionId: string,
  tail?: number
): Promise<ChatMessage[]> {
  const conn = await getConn(sshOpts(sshHost))
  return conn.rpc<ChatMessage[]>('readHistory', { dir, sessionId, tail })
}

// 粘贴图片：远端是 linux，路径用 / 拼（不用 path.join，Windows 侧是反斜杠）。
// 返回远端 linux 路径（claude 在远端 Read 的就是它）。
export async function remoteSaveImage(
  sshHost: string | undefined,
  cwd: string,
  fname: string,
  base64: string
): Promise<{ path: string }> {
  const conn = await getConn(sshOpts(sshHost))
  // cwd 可能带尾斜杠 → 去掉，免得拼出 //（同一个目录两种写法，claude 的路径引用不好看）
  const p = `${cwd.replace(/\/+$/, '')}/.cc2desk-paste/${fname}`
  await conn.rpc('writeFile', { path: p, base64 })
  return { path: p }
}

// ---- SSH 文件树四件套 + isDir + 保存（走远端 daemon；WSL 仍走 UNC）----
// 都是后台/高频调用 → 用 fileConn（只搭现有连接或在途准备，不触发冷启动，见 RemoteConn.join）。
async function fileConn(sshHost: string | undefined): Promise<RemoteConn> {
  const c = conns.get(`ssh:${resolveHost(sshHost).name}`)
  if (!c) throw new Error('远端未连接')
  return c.join()
}

export async function remoteListDir(
  sshHost: string | undefined,
  cwd: string,
  subpath: string
): Promise<{ name: string; isDir: boolean }[]> {
  const conn = await fileConn(sshHost)
  return conn.rpc('listDir', { cwd, subpath })
}

export async function remoteReadFile(
  sshHost: string | undefined,
  cwd: string,
  filePath: string
): Promise<{ content: string | null; mtime: number; size: number; tooLarge: boolean; binary: boolean }> {
  const conn = await fileConn(sshHost)
  return conn.rpc('readFile', { cwd, filePath })
}

export async function remoteStatFile(
  sshHost: string | undefined,
  cwd: string,
  filePath: string
): Promise<{ mtime: number; size: number }> {
  const conn = await fileConn(sshHost)
  return conn.rpc('statFile', { cwd, filePath })
}

export async function remoteCompleteFiles(sshHost: string | undefined, cwd: string, query: string): Promise<string[]> {
  const conn = await fileConn(sshHost)
  return conn.rpc('completeFiles', { cwd, query })
}

export async function remoteIsDir(sshHost: string | undefined, cwd: string, filePath: string): Promise<boolean> {
  const conn = await fileConn(sshHost)
  return conn.rpc('isDir', { cwd, filePath })
}

export async function remoteWriteText(
  sshHost: string | undefined,
  cwd: string,
  filePath: string,
  content: string
): Promise<void> {
  const conn = await fileConn(sshHost)
  await conn.rpc('writeText', { cwd, filePath, content })
}

// ---- 安装器（一次性，自动；bundleHash 未变则秒过）----

function daemonBundle(): { file: string; hash: string } {
  const file = path.join(app.getAppPath(), 'resources', 'daemon', 'cc2desk-serve.mjs')
  const buf = fs.readFileSync(file)
  return { file, hash: crypto.createHash('sha256').update(buf).digest('hex') }
}

function sdkVersion(): string {
  try {
    const p = path.join(app.getAppPath(), 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json')
    return (JSON.parse(fs.readFileSync(p, 'utf8')) as { version?: string }).version ?? ''
  } catch {
    return ''
  }
}

// 安装器（一次性，自动；bundle + SDK 版本都未变则秒过）。run = 目标主机的
// 命令执行器（WSL = wslExecAsUser；SSH = 同一条 Client 上的 exec 通道），
// home = 远端 $HOME。
async function ensureInstalledRun(
  run: Runner,
  home: string,
  prog: (p: RemoteProgress) => void = () => {}
): Promise<void> {
  // node ≥ 18？
  prog({ stage: 'check', label: '检查远端环境' })
  // 登录 shell 才有 nvm 等注入的 PATH（daemon 就是用登录 shell 起的，见 connectWsl/connectSsh）。
  // 非登录 shell 里找不到 node 时按登录 shell 再查一次；仍然找不到才报"未安装"。
  // 用正则取版本号而不是 trim 整段：登录 shell 的 profile 可能往 stdout 打横幅。
  const verOf = (out: string) => /^v(\d+)\.\d+\.\d+/m.exec(out.trim())
  let nv = await run('node --version')
  let login = false
  if (!verOf(nv.stdout)) {
    const lv = await run(`bash -lc 'node --version'`)
    if (verOf(lv.stdout)) {
      nv = lv
      login = true
    }
  }
  const m = verOf(nv.stdout)
  if (!m) throw new Error('远端未安装 Node.js（需要 ≥ 18），请先在远端安装 Node')
  if (Number(m[1]) < 18) throw new Error(`远端 Node 版本过旧：${m[0].trim()}（需要 ≥ 18）`)
  // 登录 shell 模式：后面每条命令都包一层 bash -lc（npm 等也只在 nvm 的 PATH 里）
  const runL: Runner = login
    ? async (cmd, stdin, ms) => run(`bash -lc ${shQuote(cmd)}`, stdin, ms)
    : run

  const { file, hash } = daemonBundle()
  const dir = `${home}/.cc2desk`

  // 已装且 bundle + SDK 版本都未变 → 秒过（cat 走 run：wsl/ssh 同一条路，不做
  // UNC 特例）。sdkVersion 也进指纹：只升级本地 SDK（daemon 代码没动、bundleHash
  // 不变）时也能触发重装，否则远端会一直用旧 SDK。
  const vf = await runL(`cat ${shQuote(`${dir}/version.json`)} 2>/dev/null || true`)
  // 截第一个 { 到最后一个 } 再 JSON.parse（文件本身是多行美化输出）：登录 shell 的
  // profile 可能在前后打横幅，整段 parse 失败会被当成"损坏"→ 每次连接都重装。
  const vfi = vf.stdout.indexOf('{')
  const vfj = vf.stdout.lastIndexOf('}')
  const vfJson = vf.code === 0 && vfi >= 0 && vfj > vfi ? vf.stdout.slice(vfi, vfj + 1) : ''
  if (vfJson) {
    try {
      const v = JSON.parse(vfJson) as { protocolVersion?: number; bundleHash?: string; sdkVersion?: string }
      if (v.protocolVersion === REMOTE_PROTOCOL_VERSION && v.bundleHash === hash && v.sdkVersion === sdkVersion()) return
    } catch {
      /* 损坏 → 重装 */
    }
  }

  // 上传（base64 过 shell；WSL 场景经 wslExecAsUser 以目标用户身份写——UNC 直写
  // 属主固定 root，npm install 会 EACCES；SSH exec 天然以登录用户身份）
  const sdk = sdkVersion()
  const pkg = {
    name: 'cc2desk-serve',
    private: true,
    type: 'module',
    dependencies: { '@anthropic-ai/claude-agent-sdk': sdk || 'latest' }
  }
  const up = async (name: string, content: string) => {
    const b64 = Buffer.from(content, 'utf8').toString('base64')
    const r = await runL(
      `mkdir -p ${shQuote(dir)} && base64 -d > ${shQuote(`${dir}/${name}`)}`,
      b64
    )
    if (r.code !== 0) throw new Error(`上传 ${name} 失败：${r.stderr.slice(-300)}`)
  }
  prog({ stage: 'upload', label: '上传 cc2desk-serve' })
  await up('serve.mjs', fs.readFileSync(file, 'utf8'))
  await up('package.json', JSON.stringify(pkg, null, 2))

  // 首选：从更新服务器下预编译包推到远端解压（远端不需要能访问 npm registry）；
  // 任何一步失败（没有服务器地址 / 服务器上没有这个平台或 SDK 版本 / 校验不过 /
  // 包在该主机上跑不起来）→ 回落到远端 npm install。
  let mode: 'server' | 'npm' = 'npm'
  let lastServerErr: unknown = '未配置更新服务器'
  if (sdk) {
    try {
      await installFromServer(runL, dir, sdk, prog)
      mode = 'server'
    } catch (e) {
      lastServerErr = e
      console.warn('[remote] 预编译远端包安装失败，回落 npm install：', errMsg(e))
    }
  }
  if (mode === 'npm') {
    // npm install（首装较久：SDK 的 linux CLI 二进制数百 MB；依赖没变时 npm 秒过）。
    // 横幅上带一句回落原因：用户得知道为什么这次特别慢（服务器不可达 / 没有这个平台的包）。
    prog({ stage: 'npm', label: '远端 npm install（首次需要几分钟）', detail: `预编译包不可用（${friendlyServerErr(lastServerErr).slice(0, 120)}），改为远端直接安装` })
    const inst = await runL(`cd ${shQuote(dir)} && npm install --omit=dev --no-audit --no-fund 2>&1`)
    if (inst.code !== 0) {
      throw new Error(`远端 npm install 失败：${inst.stdout.slice(-500) || inst.stderr.slice(-500)}`)
    }
  }

  await up(
    'version.json',
    JSON.stringify({ protocolVersion: REMOTE_PROTOCOL_VERSION, bundleHash: hash, sdkVersion: sdk, installMode: mode }, null, 2)
  )
}

// ---- 预编译远端包（DESIGN-UPDATE.md §6 E 组）----
// 发布时 SDK 的 linux 依赖闭包已经打好包放在更新服务器（remote/index.json 签名索引）：
//   bin-<platform>-<sdk>.tgz   平台二进制包 node_modules/@anthropic-ai/claude-agent-sdk-<platform>/
//   js-<sdk>.tgz               其余纯 JS 依赖
// 这里：验签读索引 → 远端探平台 → cc2desk 下载并校验 → 经 stdin 推给远端 → 远端
// sha256sum 复核 → 解压到 node_modules.new → 试跑二进制 → 原子换成 node_modules。
// 目录形状与 npm install 完全一致，daemon 启动命令不用变；中途失败回落 npm install。

// 远端平台标识（= SDK 平台包后缀，如 linux-x64 / linux-arm64-musl）。libc 的判据与 SDK 选包的判据
// 完全一致：SDK 是 preferMusl = (glibcVersionRuntime === undefined)，再按 [优先, 次选] 找已装的包。
// 用远端 node 自己报的 process.report 来判，而不是看 os-release / 有没有 ld-musl 文件——
// 装了 musl 库的 glibc 主机，SDK 实际用 glibc 包，按文件猜会装错。（此前 node 已确认存在。）
// 输出唯一一行平台名；不认识的架构会原样带出来，在索引里查不到 → 回落 npm。
const DETECT_PLATFORM =
  `node -e "const h=process.report.getReport().header;` +
  `console.log('linux-'+process.arch+(h.glibcVersionRuntime===undefined?'-musl':''))"`

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

// 回落到 npm 时横幅上显示的原因。errMsg 出来的是 Node 的裸错误串
// （"connect ECONNREFUSED 127.0.0.1:20080"），用户看不懂 → 按常见错误码换成中文。
export function friendlyServerErr(e: unknown): string {
  const raw = errMsg(e)
  const target = (raw.match(/(?:ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH)\s+(\S+)/) || [])[1]
  if (/ECONNREFUSED/.test(raw)) return `连不上更新服务器${target ? `（${target}）` : ''}`
  if (/ETIMEDOUT|ESOCKETTIMEDOUT/.test(raw)) return `连接更新服务器超时${target ? `（${target}）` : ''}`
  if (/EHOSTUNREACH|ENETUNREACH/.test(raw)) return `更新服务器不可达${target ? `（${target}）` : ''}`
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/.test(raw)) return '更新服务器域名解析失败'
  if (/ECONNRESET|socket hang up|aborted/.test(raw)) return '更新服务器连接中断'
  const st = raw.match(/HTTP\s*(\d{3})/)
  if (st) return `更新服务器返回 HTTP ${st[1]}`
  return raw
}

async function installFromServer(
  run: Runner,
  dir: string,
  sdk: string,
  prog: (p: RemoteProgress) => void = () => {}
): Promise<void> {
  const base = updateBaseUrl()
  if (!base) throw new Error('没有更新服务器地址')
  prog({ stage: 'download', label: '读取远端包索引', detail: 'index.json' })
  const idx = parseRemoteIndex(await fetchText(`${base}/remote/index.json?t=${Date.now()}`), UPDATE_PUBKEY_SPKI_B64)
  const det = await run(DETECT_PLATFORM)
  const plat = det.stdout.trim().split(/\s+/).pop() || ''
  const binHit = idx.bins.find((b) => b.platform === plat && b.sdkVersion === sdk)
  const jsHit = idx.js.find((j) => j.sdkVersion === sdk)
  if (!binHit || !jsHit) throw new Error(`更新服务器上没有 ${plat || '未知平台'} / SDK ${sdk} 的预编译包`)
  // 判空后重新赋值成 const：下面 extract() 是内层函数，TS 不会把 if 里的收窄带进去
  const bin = binHit
  const js = jsHit

  // 下到本机内存、校验、原样推给远端（远端只需要能连到 cc2desk，不需要出网）
  const push = async (f: { file: string; size: number; sha256: string }) => {
    const mb = (n: number) => (n / 1048576).toFixed(1)
    const buf = await fetchVerified(`${base}/remote/${f.file}`, f.size, f.sha256, f.file, (n) =>
      prog({ stage: 'download', label: '下载远端运行包', detail: f.file, received: n, total: f.size })
    )
    prog({ stage: 'download', label: '下载远端运行包', detail: f.file, received: buf.length, total: f.size })
    const part = `${dir}/.dl/${f.file}.part`
    prog({ stage: 'push', label: `推送到远端 ${mb(buf.length)} MB`, detail: f.file })
    const r = await run(
      `mkdir -p ${shQuote(`${dir}/.dl`)} && cat > ${shQuote(part)} && echo ${shQuote(`${f.sha256}  ${part}`)} | sha256sum -c - >/dev/null && echo RECEIVED`,
      buf
    )
    if (r.code !== 0 || !r.stdout.includes('RECEIVED')) {
      throw new Error(`远端接收 ${f.file} 失败：${(r.stderr || r.stdout).trim().slice(-300)}`)
    }
  }
  const nm = `${dir}/node_modules.new`
  const binDir = `${nm}/@anthropic-ai/claude-agent-sdk-${plat}`
  // 探针必须从新解压的树里加载：此时 node_modules 还是旧的（或不存在），按包名解析只会命中旧树。
  // SDK 的 sdk.mjs 用 createRequire(import.meta.url) 定位平台包，所以从它的绝对路径 import 一次
  // 就等于把"SDK 能否找到平台二进制包"真实走了一遍；再试跑一次二进制（架构/libc 不对会直接 exec 失败）。
  const probe =
    `import { pathToFileURL } from 'url'; ` +
    `const u = pathToFileURL(${JSON.stringify(`${nm}/@anthropic-ai/claude-agent-sdk/sdk.mjs`)}).href; ` +
    `const s = await import(u); if (typeof s.query !== 'function') throw new Error('sdk.mjs 没有 query')`
  // 从往远端写第一个字节起，任何一步失败都要清掉 .dl / node_modules.new（后面的 npm install 不认它们）。
  // 推送阶段失败（如 bin 在本机就校验不过）时 js 已经落在远端 .dl/ 里了，不算进来的话会留下垃圾。
  try {
    await push(js)
    await push(bin)
    await extract()
  } catch (e) {
    await run(`rm -rf ${shQuote(nm)} ${shQuote(`${dir}/.dl`)}`).catch(() => {})
    throw e
  }

  async function extract(): Promise<void> {
    prog({ stage: 'extract', label: '远端解压并校验运行包' })
    const x = await run(
      [
        'set -e',
        `cd ${shQuote(dir)}`,
        `rm -rf ${shQuote(nm)} && mkdir -p ${shQuote(nm)}`,
        `tar -xzf ${shQuote(`${dir}/.dl/${js.file}.part`)} -C ${shQuote(nm)}`,
        `tar -xzf ${shQuote(`${dir}/.dl/${bin.file}.part`)} -C ${shQuote(nm)}`,
        `chmod +x ${shQuote(`${binDir}/claude`)} ${shQuote(`${nm}/.bin`)}/*`,
        `node --input-type=module -e ${shQuote(probe)}`,
        `${shQuote(`${binDir}/claude`)} --version >/dev/null`,
        `rm -rf ${shQuote(`${dir}/node_modules`)} && mv ${shQuote(nm)} ${shQuote(`${dir}/node_modules`)} && rm -rf ${shQuote(`${dir}/.dl`)}`,
        'echo INSTALLED'
      ].join('\n'),
      undefined,
      900000
    )
    if (x.code !== 0 || !x.stdout.includes('INSTALLED')) {
      throw new Error(`远端解压/校验失败：${(x.stderr || x.stdout).trim().slice(-400)}`)
    }
  }
}
