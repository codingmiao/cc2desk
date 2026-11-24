// 远端会话连接层（DESIGN-REMOTE.md §4/§5）：cc2desk 主进程 ↔ cc2desk-serve daemon。
//
// P1 承载 = WSL（wsl.exe 子进程的 stdin/stdout 管道承载 NDJSON，不出本机）；
// SSH 承载（ssh2）在 batch D 加。连接按 host 键缓存（wsl:<user>），首个远端会话
// 开启时懒建：ensureInstalled（上传 bundle + npm install，秒级缓存命中跳过）→
// 起 daemon → hello 握手。daemon 断开 → 对该连接上每个会话 emit stopped 收尾，
// UI 回落"重新打开即 resume"。
//
// push 路由：daemon 的 push（event/partial/status/settings/permission…）按
// sessionId 路由到发起会话时注册的 emit（与本地 SDK 会话同一 session:event 通道）；
// {type:'state'} 例外——映射回 hooks.ts 本地状态机（通知/前台过滤在本地做，
// daemon 的状态机只负责算出转移，见 applyRemoteState）。
//
// env 中继（§2.5）：远端 shell 没有 Windows 侧的网关变量（ANTHROPIC_BASE_URL
// 等）；settings 文件里的 env 段在 client 侧读出来，随 start/startIdle 传给
// daemon 注入 CLI 子进程。
import { spawn, type ChildProcess } from 'child_process'
import { app } from 'electron'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { NdjsonReader, REMOTE_PROTOCOL_VERSION, type RemoteFrame } from '../shared/remote-protocol'
import { wslDistro, wslHome, wslExecAsUser, shQuote } from './wsl'
import { applyRemoteState } from './hooks'
import type {
  ContextUsage,
  LiveEvent,
  PermissionRespond,
  SessionSettings,
  StartSessionOpts
} from '../shared/types'

// ---- 连接（一台 host 一条）----

class RemoteConn {
  private proc: ChildProcess | null = null
  private reader = new NdjsonReader((f) => this.onFrame(f))
  private nextId = 1
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  private pendingEmits: ((e: LiveEvent) => void)[] = [] // start 未回 id 前的 emit（首 push 到达即绑定）
  alive = false
  private dead = false // kill/退出后拒绝 rpc；hello 握手阶段 alive 尚未置位，不能用 alive 当守卫
  readonly key: string
  starting: Promise<void> | null = null

  constructor(
    readonly kind: 'wsl',
    readonly user: string | undefined
  ) {
    this.key = `wsl:${user ?? ''}`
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
    if (this.dead || !this.proc?.stdin) return Promise.reject(new Error('远端连接已断开'))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      this.proc!.stdin!.write(JSON.stringify({ id, op, args }) + '\n')
    })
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

  private async doStart(): Promise<void> {
    this.dead = false
    const distro = await wslDistro()
    if (!distro) throw new Error('未找到 WSL 发行版（wsl -l -v 无默认发行版）')
    await ensureInstalled(distro, this.user)

    const userArgs = this.user ? ['-u', this.user] : []
    // bash -lc：登录 shell 才有 nvm 等注入的 PATH（node 不一定在 /usr/bin）。
    // profile 若往 stdout echo 横幅，NdjsonReader 会丢弃解析失败的行，不炸协议。
    this.proc = spawn(
      'wsl',
      ['-d', distro, ...userArgs, '--', 'bash', '-lc', 'exec node "$HOME/.cc2desk/serve.mjs"'],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    )
    this.proc.stdout?.setEncoding('utf8')
    this.proc.stdout?.on('data', (c: string) => this.reader.feed(c))
    this.proc.stderr?.setEncoding('utf8')
    this.proc.stderr?.on('data', (c: string) => process.stderr.write(`[remote:${this.key}] ${c}`))
    this.proc.on('exit', () => this.onExit())

    try {
      const hello = await withTimeout(this.rpc('hello', { protocolVersion: REMOTE_PROTOCOL_VERSION }), 30000, 'hello 握手超时')
      const v = (hello as { version?: unknown })?.version
      if (typeof v !== 'string') throw new Error('hello 应答缺 version')
    } catch (e) {
      this.kill()
      throw e instanceof Error ? e : new Error(String(e))
    }
    this.alive = true
  }

  private onExit(): void {
    this.alive = false
    this.dead = true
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
      this.proc?.kill()
    } catch {
      /* ignore */
    }
    this.proc = null
    conns.delete(this.key)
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
  const user = opts.wslUser || undefined
  const key = `wsl:${user ?? ''}`
  let conn = conns.get(key)
  if (!conn) {
    conn = new RemoteConn('wsl', user)
    conns.set(key, conn)
  }
  await conn.start()
  return conn
}

// ---- 会话出入口（claude.ts 本地 sessions 未命中时走这里）----

function remoteOpts(opts: StartSessionOpts): StartSessionOpts {
  // settingsPath 原样透传（wsl 会话本来就是 Linux 路径；Windows 路径转 /mnt 形态
  // daemon 也读得到）。不传 hooks 合并副本——远端状态机由 daemon 消息流驱动，
  // HTTP 钩子回 Windows 反而会双驱动。
  const settingsPath = opts.settingsPath?.match(/^[A-Za-z]:[\\/]/)
    ? opts.settingsPath.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_m, d: string) => `/mnt/${d.toLowerCase()}`)
    : opts.settingsPath
  return { ...opts, settingsPath }
}

async function relayEnv(opts: StartSessionOpts): Promise<Record<string, string> | undefined> {
  if (!opts.settingsPath) return undefined
  const raw = await readSettingsRaw(opts.settingsPath)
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

// settings 文件读取：Linux 路径走 UNC（daemon 同款数据，Windows 侧也能读）；Windows 路径直读。
async function readSettingsRaw(p: string): Promise<string | null> {
  if (/^[A-Za-z]:[\\/]/.test(p)) {
    try {
      return await fs.promises.readFile(p, 'utf8')
    } catch {
      return null
    }
  }
  if (p.startsWith('/')) {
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
      env: await relayEnv(opts)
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
      env: await relayEnv(opts)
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

async function ensureInstalled(distro: string, user: string | undefined): Promise<void> {
  const home = await wslHome(user)
  if (!home) throw new Error('WSL home 探测失败（wsl.exe 无响应）')

  // node ≥ 18？
  const nv = await wslExecAsUser(user, 'node --version')
  if (nv.code !== 0) throw new Error('WSL 里未安装 Node.js（需要 ≥ 18），请先在 WSL 中安装 Node')
  const m = nv.stdout.trim().match(/^v(\d+)/)
  if (!m || Number(m[1]) < 18) throw new Error(`WSL Node 版本过旧：${nv.stdout.trim()}（需要 ≥ 18）`)

  const { file, hash } = daemonBundle()
  const uncRoot = `//wsl.localhost/${distro}${home}/.cc2desk`

  // 已装且 bundle 未变 → 秒过
  try {
    const v = JSON.parse(await fs.promises.readFile(`${uncRoot}/version.json`, 'utf8')) as {
      protocolVersion?: number
      bundleHash?: string
    }
    if (v.protocolVersion === REMOTE_PROTOCOL_VERSION && v.bundleHash === hash) return
  } catch {
    /* 没装过 / 读失败 → 装 */
  }

  // 上传（经 wslExecAsUser 以目标用户身份写：UNC 直写属主固定 root，npm install 会 EACCES）
  const pkg = {
    name: 'cc2desk-serve',
    private: true,
    type: 'module',
    dependencies: { '@anthropic-ai/claude-agent-sdk': sdkVersion() || 'latest' }
  }
  const up = async (name: string, content: string) => {
    const b64 = Buffer.from(content, 'utf8').toString('base64')
    const r = await wslExecAsUser(
      user,
      `mkdir -p ${shQuote(`${home}/.cc2desk`)} && base64 -d > ${shQuote(`${home}/.cc2desk/${name}`)}`,
      b64
    )
    if (r.code !== 0) throw new Error(`上传 ${name} 失败：${r.stderr.slice(-300)}`)
  }
  await up('serve.mjs', fs.readFileSync(file, 'utf8'))
  await up('package.json', JSON.stringify(pkg, null, 2))

  // npm install（首装较久：SDK 的 linux CLI 二进制数百 MB；依赖没变时 npm 秒过）
  const inst = await wslExecAsUser(
    user,
    `cd ${shQuote(`${home}/.cc2desk`)} && npm install --omit=dev --no-audit --no-fund 2>&1`
  )
  if (inst.code !== 0) throw new Error(`远端 npm install 失败：${inst.stdout.slice(-500) || inst.stderr.slice(-500)}`)

  await up(
    'version.json',
    JSON.stringify({ protocolVersion: REMOTE_PROTOCOL_VERSION, bundleHash: hash, sdkVersion: sdkVersion() }, null, 2)
  )
}
