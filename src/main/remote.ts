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
import { NdjsonReader, REMOTE_PROTOCOL_VERSION, MAX_FRAME_BYTES, type RemoteFrame, type RemoteResponse } from '../shared/remote-protocol'
import { wslDistro, wslHome, wslExecAsUser, shQuote } from './wsl'
import { appLog } from './applog'
import { sshConnect, sshExec, sshShell, resolveHost } from './ssh'
import { applyRemoteState } from './hooks'
import { fetchText, fetchVerified, updateBaseUrl } from './updater'
import { parseRemoteIndex } from './pure/update'
import { fetchGatewayModels, gatewayConnFromEnv, type GatewayModel } from './pure/gatewayModels'
import { UPDATE_PUBKEY_SPKI_B64 } from './update-pubkey'
import type { RemoteHostCfg } from './settings'
import type { SessionMetaPatch } from './pure/session-meta'
import type {
  AgentInfo,
  ChatMessage,
  Workspace,
  ContextUsage,
  LiveEvent,
  McpServerInfo,
  PermissionRespond,
  RemoteProgress,
  SessionSettings,
  SkillInfo,
  StartSessionOpts,
  RewindFilesResult,
  RewindRow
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

// ---- RPC 超时（毫秒）。没有超时的话 daemon 卡住/网络半开时调用方永远挂着 ----
// hello 30s；起会话要 spawn CLI + init（远端机器慢时久）180s；大文件/图片写 120–180s；
// 用量查询 60s；其余（读文件、设置、列表）缺省 30s。
const RPC_TIMEOUTS: Record<string, number> = {
  hello: 30000,
  start: 180000,
  startIdle: 180000,
  writeFile: 180000,
  writeText: 120000,
  getContextUsage: 60000,
  listPeers: 8000, // 花名册聚合：只问活着的连接，慢了就当该侧没有
  relaySend: 15000
}
const RPC_TIMEOUT_DEFAULT = 30000

// ---- 意外掉线后的重连退避（毫秒，有上限）。重试次数 = 数组长度；全部失败 → 会话回落 stopped ----
const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000, 30000]
const RECONNECT_MAX = RECONNECT_DELAYS_MS.length
// 连接存活超过这个时长才算"稳定"：之后再断从头退避；不到就断视为抖动，接着上次的序号退避
const RECONNECT_STABLE_MS = 30000

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms)) // 不 unref：主进程里 unref 的定时器不会触发
}

function connMessage(state: 'reconnecting' | 'reconnected' | 'failed', attempt: number, max: number): string {
  if (state === 'reconnecting') return `连接已断开，正在重连（${attempt}/${max}）…`
  if (state === 'reconnected') return '连接已恢复'
  return `连接已断开，重连 ${max} 次均失败；请重新打开会话`
}

// ---- 连接（一台 host 一条）----

interface PendingRpc {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
}

class RemoteConn {
  private wire: Wire | null = null
  private attach: WireAttach | null = null
  private reader = this.newReader()
  private nextId = 1
  private pending = new Map<number, PendingRpc>()
  private pendingEmits: ((e: LiveEvent) => void)[] = [] // start 未回 id 前的 emit（首 push 到达即绑定）
  alive = false
  private dead = false // kill/退出后拒绝 rpc；hello 握手阶段 alive 尚未置位，不能用 alive 当守卫
  readonly key: string
  starting: Promise<void> | null = null
  // closing：用户侧主动断开（kill / 退出应用）——之后不再重连
  private closing = false
  // reconnecting：意外掉线后重连循环在跑（期间 join() 立即报错，不排队等）
  private reconnecting = false
  // reconnectFailed：重试耗尽。之后的 start() 报"重连失败"而不是"未连接"
  private reconnectFailed = false
  private attempt = 0
  // 抖动防护：上次连上时的重试序号 + 连接存活起点。连上后 STABLE_MS 内又断 → 下次从同一个
  // 序号继续退避（而不是每次成功都清零、永远 1s 间隔空转）；稳定超过 STABLE_MS 才算真正恢复。
  private lastAttempt = 0
  private aliveAt = 0
  // 恢复会话期间（resumeAll）又掉线：循环结束后再起一轮重连，而不是把剩下的会话判"恢复失败"
  private reexit = false
  // 重连后要在远端重新拉起的会话：sessionId → 首次 start/startIdle 的参数（resume 用）
  private sessionOpts = new Map<string, StartSessionOpts>()
  // 自动回答开着的会话（daemon 重启后会丢，重连 resumeAll 时按它重新下发；remoteSetAutoAnswer 读写）
  readonly autoAnswerIds = new Set<string>()

  constructor(
    readonly kind: 'wsl' | 'ssh',
    readonly label: string, // wsl:user / ssh 主机名（日志与排障用）
    private factory: WireFactory
  ) {
    this.key = kind === 'wsl' ? `wsl:${label}` : `ssh:${label}`
  }

  private newReader(): NdjsonReader {
    return new NdjsonReader(
      (f) => this.onFrame(f),
      (n) => process.stderr.write(`[remote:${this.key}] dropped oversize frame buffer (${n} bytes)\n`)
    )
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
      // 网关模型列表在 main 侧（daemon 不知道），settings 事件下行前附上
      if (ev.type === 'settings') ev.settings = withGatewayModels(ev.sessionId, ev.settings) as typeof ev.settings
      this.bindEmit(ev.sessionId)
      this.emitFor(ev.sessionId)?.(ev)
      return
    }
    // 反向请求（daemon → 主进程，见 shared/remote-protocol.ts REVERSE_ID_BASE）：WSL/SSH 会话里的
    // peer_send 要查全局花名册 / 找 Windows 侧的目标 → 交给 peers.ts 注册的处理器，结果写回。
    if ('op' in f && typeof f.op === 'string' && typeof f.id === 'number') {
      const h = reverseHandler
      const id = f.id
      if (!h) {
        this.sendLine({ id, ok: false, error: '反向请求没有处理器' })
        return
      }
      h(f.op, (f.args as Record<string, unknown> | undefined) ?? {}, this.key)
        .then((result) => this.sendLine({ id, ok: true, result }), (e: unknown) => this.sendLine({ id, ok: false, error: errMsg(e) }))
      return
    }
    if ('ok' in f && this.pending.has(f.id)) {
      const p = this.pending.get(f.id)!
      this.pending.delete(f.id)
      clearTimeout(p.timer)
      if (f.ok) p.resolve(f.result)
      else p.reject(new Error(f.error ?? 'daemon 错误'))
    }
  }

  // 写一帧（反向响应用；wire 已拆则丢弃）
  private sendLine(f: RemoteResponse): void {
    if (this.dead || !this.wire) return
    try {
      this.wire.write(JSON.stringify(f) + '\n')
    } catch {
      /* 连接已断：对端的反向请求会超时 */
    }
  }

  // 已握手、可收发（花名册聚合只问活着的连接，不去触发重连/安装）
  peerReady(): boolean {
    return this.alive && !this.dead && !!this.wire
  }

  // 一次 RPC：带超时（见 RPC_TIMEOUTS），超时/断线时 pending 必清（否则 Map 只增不减）。
  rpc<T = unknown>(op: string, args?: Record<string, unknown>): Promise<T> {
    if (this.dead || !this.wire) return Promise.reject(new Error('远端连接已断开'))
    const id = this.nextId++
    const line = JSON.stringify({ id, op, args }) + '\n'
    if (line.length > MAX_FRAME_BYTES) {
      return Promise.reject(new Error(`请求过大（${op}，${Math.round(line.length / 1048576)}MB），超过单帧上限`))
    }
    const ms = RPC_TIMEOUTS[op] ?? RPC_TIMEOUT_DEFAULT
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`远端响应超时（${op}，${Math.round(ms / 1000)}s）`))
      }, ms)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      try {
        this.wire!.write(line)
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    })
  }

  // 存活期间的远端 exec（ssh 载体才有；settings 文件读取用）。wsl → undefined。
  run(cmd: string, stdin?: string): Promise<{ code: number; stdout: string; stderr: string }> | undefined {
    return this.attach?.run?.(cmd, stdin)
  }

  // 记住"这个会话是用什么参数起的"——意外掉线重连后据此在远端重新拉起（resume 同一 sessionId）。
  rememberSession(sessionId: string, opts: StartSessionOpts): void {
    this.sessionOpts.set(sessionId, opts)
  }
  // 会话被用户关闭：不再参与重连恢复。
  forgetSession(sessionId: string): void {
    this.sessionOpts.delete(sessionId)
  }

  // ensureInstalled + 起 daemon + hello。并发调只跑一次（starting 复用）。
  // 重连进行中调它 → 等重连结束（成功即返回；失败报"重连失败"）。
  async start(): Promise<void> {
    if (this.alive) return
    if (!this.starting) this.starting = this.boot()
    const p = this.starting
    try {
      await p
    } finally {
      // 可能是重连循环的 promise（循环自己清），只清自己这一次的
      if (this.starting === p) this.starting = null
    }
    if (!this.alive) throw new Error(this.reconnectFailed ? '远端连接已断开，重连失败' : '远端连接已断开')
  }

  // 后台只读 RPC（文件树 / 查看器 2s 轮询 / @ 补全）用：活着 → 立即可用；正在准备 → 等这次准备
  // （失败随它报错）；没活着也没在准备 → 报"远端未连接"；重连中 → 立即报错（不排队等，
  // 否则 2s 轮询会在重连期间堆一串等待者）。绝不在后台触发 start()：
  // getConn 失败/断开后会把连接从表里删掉，后台调用若各自冷启动，SSH 掉线时 2s 轮询就会
  // 不停地重连 + 重装远端包。连接只由显式的会话操作（start/startIdle/打开会话读历史）建立。
  async join(): Promise<RemoteConn> {
    if (this.alive) return this
    if (this.reconnecting) throw new Error('远端连接已断开，正在重连')
    if (this.starting) {
      await this.starting
      if (this.alive) return this
    }
    throw new Error(this.reconnectFailed ? '远端连接已断开，重连失败' : '远端未连接')
  }

  private async boot(): Promise<void> {
    this.reconnectFailed = false
    this.attempt = 0
    try {
      await this.connectOnce()
    } catch (e) {
      this.teardown(new Error('远端连接已断开'))
      conns.delete(this.key) // 首次建立失败：从表里摘掉，下次显式操作重新来（不进重连）
      throw e instanceof Error ? e : new Error(String(e))
    }
  }

  // 建一次承载（安装检查 → 起 daemon → hello）。失败时把本次半成品拆干净再抛。
  private async connectOnce(): Promise<void> {
    this.dead = false
    const report = (p: RemoteProgress) => {
      // 重连时的 launch/done 不进 UI 横幅（那不是"正在准备"），只有首建/首装才报进度
      if (this.reconnecting) return
      for (const l of progressListeners) l(this.key, p)
    }
    const att = await this.factory(
      (c) => this.reader.feed(c),
      () => this.onExit(),
      (c) => {
        // daemon 的 stderr（含它自己的未捕获异常）进应用日志；终端里照旧打
        appLog('daemon', `[${this.key}] ${c.replace(/\s+$/, '')}`)
        process.stderr.write(`[remote:${this.key}] ${c}`)
      },
      throttleProgress(report)
    )
    this.attach = att
    this.wire = att.wire

    try {
      report({ stage: 'launch', label: '启动远端守护进程' })
      const hello = await this.rpc<{ version?: unknown }>('hello', { protocolVersion: REMOTE_PROTOCOL_VERSION })
      if (typeof hello?.version !== 'string') throw new Error('hello 应答缺 version')
    } catch (e) {
      this.teardown(new Error('远端连接已断开'))
      throw e instanceof Error ? e : new Error(String(e))
    }
    this.alive = true
    report({ stage: 'done', label: '' })
  }

  // 拆承载 + 清在途 RPC/emit。可重入（exit 回调与失败路径可能各调一次）。
  private teardown(err: Error): void {
    this.alive = false
    this.dead = true
    const wire = this.wire
    this.wire = null
    this.attach = null
    try {
      wire?.kill()
    } catch {
      /* ignore */
    }
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
    this.pendingEmits = []
    this.reader = this.newReader()
    // sessionOwner / sessionEmits / sessionOpts 不动：重连成功后还要用它们恢复会话
  }

  private ownedIds(): string[] {
    const out: string[] = []
    for (const [sid, conn] of sessionOwner) if (conn === this) out.push(sid)
    return out
  }

  private connEvent(sessionId: string, state: 'reconnecting' | 'reconnected' | 'failed'): LiveEvent {
    return { type: 'conn', sessionId, state, attempt: this.attempt, max: RECONNECT_MAX, message: connMessage(state, this.attempt, RECONNECT_MAX) }
  }

  // 会话收尾：摘表 + stopped（有 conn 事件先发它，UI 先知道原因再看到 stopped）
  private dropSession(sessionId: string, connEv?: LiveEvent): void {
    sessionOwner.delete(sessionId)
    this.sessionOpts.delete(sessionId)
    const emit = sessionEmits.get(sessionId)
    sessionEmits.delete(sessionId)
    if (connEv) emit?.(connEv)
    emit?.({ type: 'status', sessionId, status: 'stopped' })
  }

  // 承载断了。三种情形：
  //   主动断开（closing）→ 什么都不做（kill 已拆）；
  //   握手阶段就断（alive 还没置位）→ 只拆，由 connectOnce 的失败路径收尾；
  //   建立之后意外掉线 → 进入重连循环（有上限），成功后把该连接上的会话逐个 resume 回来。
  private onExit(): void {
    if (this.closing) return
    const established = this.alive
    this.teardown(new Error('远端连接已断开'))
    if (!established) return
    if (Date.now() - this.aliveAt < RECONNECT_STABLE_MS) this.attempt = this.lastAttempt // 连上就断：接着退避
    else this.attempt = 0 // 稳定运行过一阵才断：从头开始重试
    if (this.reconnecting) {
      this.reexit = true // 正在恢复会话时又断：循环收尾时再起一轮
      return
    }
    this.beginReconnect()
  }

  private beginReconnect(): void {
    this.reconnecting = true
    const loop = this.reconnectLoop()
    this.starting = loop // 显式的 start() 等重连结果；join() 见 reconnecting 直接报错
    void loop.finally(() => {
      this.reconnecting = false
      if (this.starting === loop) this.starting = null
      if (this.reexit && !this.closing) {
        this.reexit = false
        this.beginReconnect()
      }
    })
  }

  private async reconnectLoop(): Promise<void> {
    for (;;) {
      const owned = this.ownedIds()
      if (this.closing || !owned.length) {
        if (!owned.length) conns.delete(this.key) // 没有要恢复的会话了：不用重连，下次显式操作再建
        return
      }
      if (this.attempt >= RECONNECT_MAX) {
        this.reconnectFailed = true
        for (const sid of owned) this.dropSession(sid, this.connEvent(sid, 'failed'))
        conns.delete(this.key)
        return
      }
      const n = this.attempt + 1
      this.attempt = n // 先记下第几次再发事件：提示里是 "1/6" 而不是 "0/6"
      for (const sid of owned) sessionEmits.get(sid)?.(this.connEvent(sid, 'reconnecting'))
      await sleep(RECONNECT_DELAYS_MS[this.attempt - 1])
      if (this.closing) return
      try {
        await this.connectOnce()
      } catch (e) {
        process.stderr.write(`[remote:${this.key}] reconnect ${n}/${RECONNECT_MAX} failed: ${errMsg(e)}\n`)
        continue
      }
      this.lastAttempt = n // 记下这次是第几次试通的；连上就断的话从它接着退避
      this.attempt = 0
      this.aliveAt = Date.now()
      await this.resumeAll()
      return
    }
  }

  // 重连成功：把记住的会话逐个在远端重新拉起（startIdle + resumeId，daemon 回同一 sessionId）。
  // 被打断的那一轮回复丢了（daemon 进程没了，流没法续），会话以 idle 回到可发消息状态。
  private async resumeAll(): Promise<void> {
    for (const sid of this.ownedIds()) {
      const o = this.sessionOpts.get(sid)
      if (!o) {
        this.dropSession(sid)
        continue
      }
      try {
        const env = await relayEnv(o, this)
        await this.rpc<string>('startIdle', { opts: { ...o, resumeId: sid }, env })
        // 重新下发失败不算恢复失败（只是提问会退回弹卡），别把会话 drop 掉
        if (this.autoAnswerIds.has(sid)) await this.rpc('setAutoAnswer', { sessionId: sid, value: true }).catch(() => {})
      } catch (e) {
        // 恢复途中连接又断了：不是这条会话的问题，停在这里，剩下的由下一轮重连接着恢复
        if (!this.alive) return
        sessionEmits.get(sid)?.({ type: 'error', sessionId: sid, message: `重连后恢复会话失败：${errMsg(e)}` })
        this.dropSession(sid)
        continue
      }
      sessionEmits.get(sid)?.(this.connEvent(sid, 'reconnected'))
    }
  }

  // 主动断开（关闭应用 / stopAll）：拆承载、摘表，不重连。会话的 stopped 由调用方发。
  kill(): void {
    this.closing = true
    this.teardown(new Error('远端连接已断开'))
    this.sessionOpts.clear()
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

    try {
      const home = (await sshExec(client, 'printf %s "$HOME"', undefined, 15000)).stdout.trim()
      if (!home || !home.startsWith('/')) throw new Error(`SSH home 探测失败（${cfg.host}）`)
      await ensureInstalledRun((cmd, stdin, ms) => sshExec(client, cmd, stdin, ms), home, onProgress)

      // 先喂 daemon 启动命令（bash -lc 语义：登录 shell 的 PATH/node 环境）；
      // exec 替换进程后，后续写进通道的就是 daemon 的 stdin（顺序天然保持）。
      // 无 PTY → 无回显，stdout 起来即纯 NDJSON。
      const shell: ClientChannel = await sshShell(client)
      shell.setEncoding('utf8')
      shell.on('data', (c: string) => onData(c))
      shell.stderr.setEncoding('utf8')
      shell.stderr.on('data', (c: string) => onStderr(c))
      shell.on('close', () => fireExit())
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
    } catch (e) {
      // 承载没建起来（首装中途失败等）：把这条 SSH 连接也关掉，别泄漏
      try {
        client.end()
      } catch {
        /* ignore */
      }
      throw e instanceof Error ? e : new Error(String(e))
    }
  }
}

// ---- 注册表 ----

const conns = new Map<string, RemoteConn>()
const sessionOwner = new Map<string, RemoteConn>()
const sessionEmits = new Map<string, ((e: LiveEvent) => void)>()

// 一条远端连接的键：wsl:<user> / ssh:<主机名>。本地会话 → null。
// 进度事件按它过滤（同一条连接的进度才进当前会话的"正在准备"横幅，避免两个远端会话串台）。
export function remoteConnKey(opts: Pick<StartSessionOpts, 'host' | 'wslUser' | 'sshHost'>): string | null {
  if (opts.host === 'ssh') return `ssh:${resolveHost(opts.sshHost).name}` // 未配置/找不到 → 抛错（UI 转提示）
  if (opts.host === 'wsl') return `wsl:${opts.wslUser ?? ''}`
  return null
}

async function getConn(opts: StartSessionOpts): Promise<RemoteConn> {
  let key: string
  let make: () => RemoteConn
  if (opts.host === 'ssh') {
    const cfg = resolveHost(opts.sshHost)
    key = `ssh:${cfg.name}`
    make = () => new RemoteConn('ssh', cfg.name, sshFactory(cfg))
  } else {
    const user = opts.wslUser || undefined
    key = `wsl:${user ?? ''}`
    make = () => new RemoteConn('wsl', user ?? '', wslFactory(user))
  }
  let c = conns.get(key)
  if (!c) {
    c = make()
    conns.set(key, c)
  }
  await c.start()
  return c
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

// ---- 网关模型列表（远端会话）----
// 网关地址在 Windows 侧（settings 文件 env / 进程环境），main 统一拉好，按 sessionId
// 存一份；daemon 推的 settings 事件和 getSettings 应答在 main 侧被附上这组再给渲染层。
// daemon 完全不用动（协议不升版本）。
const remoteGateway = new Map<string, GatewayModel[]>()
const gatewayCache = new Map<string, GatewayModel[]>()

// 中继给 daemon 的那份 env（settings 文件 env 段）→ 拉网关模型。没配网关/失败 → undefined。
async function gatewayModelsForEnv(env: Record<string, string> | undefined): Promise<GatewayModel[] | undefined> {
  const merged: Record<string, unknown> = { ...(process.env as Record<string, unknown>), ...(env ?? {}) }
  const conn = gatewayConnFromEnv(merged)
  if (!conn) return undefined
  let list = gatewayCache.get(conn.baseUrl)
  if (!list) {
    list = await fetchGatewayModels(conn.baseUrl, { token: conn.token, apiKey: conn.apiKey })
    if (list.length) gatewayCache.set(conn.baseUrl, list)
  }
  return list.length ? list : undefined
}

// 把网关模型附到 settings 载荷上（没有就不动，保持 undefined）
function withGatewayModels(sid: string, st: SessionSettings | null | undefined): SessionSettings | null {
  if (!st) return null
  const gm = remoteGateway.get(sid)
  if (gm && !st.gatewayModels) return { ...st, gatewayModels: gm }
  return st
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
  const ropts = remoteOpts(opts)
  try {
    const env = await relayEnv(opts, conn)
    // 网关模型列表与 start 并行拉（失败静默，不影响开会话）
    const [sid, gm] = await Promise.all([
      conn.rpc<string>('start', { opts: ropts, firstMessage, env }),
      gatewayModelsForEnv(env)
    ])
    if (typeof sid !== 'string' || !sid) throw new Error('daemon start 未返回 sessionId')
    if (gm) remoteGateway.set(sid, gm)
    sessionOwner.set(sid, conn)
    conn.rememberSession(sid, ropts) // 意外掉线后据此 resume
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
  const ropts = remoteOpts(opts)
  try {
    const env = await relayEnv(opts, conn)
    const [sid, gm] = await Promise.all([
      conn.rpc<string>('startIdle', { opts: ropts, env }),
      gatewayModelsForEnv(env)
    ])
    if (typeof sid !== 'string' || !sid) throw new Error('daemon startIdle 未返回 sessionId')
    if (gm) remoteGateway.set(sid, gm)
    sessionOwner.set(sid, conn)
    conn.rememberSession(sid, ropts)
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
  conn.forgetSession(sessionId) // 重连期间关闭的会话不再被恢复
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
  const st = await conn.rpc<SessionSettings | null>('getSettings', { sessionId })
  return withGatewayModels(sessionId, st)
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

export async function remoteSetAutoAnswer(sessionId: string, on: boolean): Promise<void> {
  const conn = connOf(sessionId)
  if (!conn) throw new Error('会话不在线')
  if (on) conn.autoAnswerIds.add(sessionId)
  else conn.autoAnswerIds.delete(sessionId)
  await conn.rpc('setAutoAnswer', { sessionId, value: on })
}

export async function remoteStopBackgroundTask(sessionId: string, taskId: string): Promise<void> {
  const conn = connOf(sessionId)
  if (!conn) throw new Error('会话不在线')
  await conn.rpc('stopBackgroundTask', { sessionId, taskId })
}

// ---- /rewind（内置模式）----
// 恢复代码要该会话自己的 SDK 句柄（文件快照在 CLI 进程里）→ 只能找它所在的连接。
export async function remoteRewindFiles(sessionId: string, uuid: string, dryRun: boolean): Promise<RewindFilesResult> {
  const conn = connOf(sessionId)
  if (!conn) throw new Error('会话不在线')
  return conn.rpc<RewindFilesResult>(dryRun ? 'rewindDryRun' : 'rewindFiles', { sessionId, uuid })
}

// 列表读远端的会话文件（daemon 用同一份 pure/rewind.ts）。按 host 键取连接。
export async function remoteReadRewindList(opts: Pick<StartSessionOpts, 'host' | 'wslUser' | 'sshHost'>, dir: string, sessionId: string): Promise<RewindRow[]> {
  const conn = await getConn({ host: opts.host, cwd: '', wslUser: opts.wslUser, sshHost: opts.sshHost })
  return conn.rpc<RewindRow[]>('rewindList', { dir, sessionId })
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

// sessionId 可选：传了就把这个会话自己的输入排到最前（旧 daemon 不认这个参数，按原来的顺序返回）。
export async function remoteReadUserInputs(sshHost: string | undefined, dir: string, sessionId?: string): Promise<string[]> {
  const conn = await getConn(sshOpts(sshHost))
  return conn.rpc<string[]>('readUserInputs', sessionId ? { dir, sessionId } : { dir })
}

export async function remoteListCommands(sshHost: string | undefined, cwd: string): Promise<string[]> {
  const conn = await getConn(sshOpts(sshHost))
  return conn.rpc<string[]>('listCommands', { cwd })
}

// 远端工作区列表（daemon 侧实现和 UI 标题同源）。外部接口拿远端会话显示名用；
// poll=true → 死会话吃 daemon 的缓存，只重读 liveIds 里的。
export async function remoteListWorkspaces(sshHost: string | undefined, liveIds: string[]): Promise<Workspace[]> {
  const conn = await getConn(sshOpts(sshHost))
  return conn.rpc<Workspace[]>('listWorkspaces', { liveIds, host: 'ssh', poll: true })
}

export async function remoteReadHistory(
  sshHost: string | undefined,
  dir: string,
  sessionId: string,
  tail?: number
): Promise<ChatMessage[]> {
  const conn = await getConn(sshOpts(sshHost))
  // lazyTotal：横幅数字没数出来先返回（旧 daemon 不认这个参数，会数完再返回，结果一样只是慢）
  return conn.rpc<ChatMessage[]>('readHistory', tail ? { dir, sessionId, tail, lazyTotal: true } : { dir, sessionId, tail })
}

export async function remoteReadHistoryOmitted(
  sshHost: string | undefined,
  dir: string,
  sessionId: string
): Promise<number | null> {
  const conn = await getConn(sshOpts(sshHost))
  return conn.rpc<number | null>('historyOmitted', { dir, sessionId })
}

// 原地 /rewind 后作废远端尾读缓存（老 daemon 不认这个 op → 报错，调用方忽略即可）
export async function remoteHistoryReset(sshHost: string | undefined, dir: string, sessionId: string): Promise<boolean> {
  const conn = await getConn(sshOpts(sshHost))
  return conn.rpc<boolean>('historyReset', { dir, sessionId })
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

export async function remoteReadImage(
  sshHost: string | undefined,
  cwd: string,
  filePath: string
): Promise<{ dataUrl: string; mtime: number; size: number }> {
  const conn = await fileConn(sshHost)
  return conn.rpc('readImage', { cwd, filePath })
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

// ---- 会话元信息写（重命名 / 保存设置 / 删除 / 复制）：SSH 的 projects 在远端，走 daemon ----
// 实现与主进程同源（pure/session-meta.ts）。显式的用户操作 → getConn（命中缓存；
// 连接没了就重建，同 readHistory）。dir 是工作区编码目录名，daemon 自己拼 projectsRoot。
export async function remoteSaveMeta(sshHost: string | undefined, dir: string, sessionId: string, meta: SessionMetaPatch): Promise<void> {
  const conn = await getConn(sshOpts(sshHost))
  await conn.rpc('saveMeta', { dir, sessionId, meta })
}

export async function remoteRenameSession(sshHost: string | undefined, dir: string, sessionId: string, title: string): Promise<void> {
  const conn = await getConn(sshOpts(sshHost))
  await conn.rpc('renameSession', { dir, sessionId, title })
}

export async function remoteDeleteSession(sshHost: string | undefined, dir: string, sessionId: string): Promise<void> {
  const conn = await getConn(sshOpts(sshHost))
  await conn.rpc('deleteSession', { dir, sessionId })
}

export async function remoteCopySession(sshHost: string | undefined, dir: string, sessionId: string): Promise<string> {
  const conn = await getConn(sshOpts(sshHost))
  const id = await conn.rpc<string>('copySession', { dir, sessionId })
  if (typeof id !== 'string' || !id) throw new Error('daemon copySession 未返回新 sessionId')
  return id
}

// ---- 状态栏旁的列表（/skills、MCP、agents）：SSH 的配置文件在远端 home，走 daemon ----
// 实现与主进程同源（skills.ts / mcp.ts / agents.ts）。一次性读取（选中会话 / 发 / 时）→ getConn。
export async function remoteListSkills(sshHost: string | undefined, cwd: string): Promise<SkillInfo[]> {
  const conn = await getConn(sshOpts(sshHost))
  return conn.rpc<SkillInfo[]>('listSkills', { cwd })
}

export async function remoteListMcp(sshHost: string | undefined, cwd: string): Promise<McpServerInfo[]> {
  const conn = await getConn(sshOpts(sshHost))
  return conn.rpc<McpServerInfo[]>('listMcpServers', { cwd })
}

export async function remoteListAgents(sshHost: string | undefined, cwd: string): Promise<AgentInfo[]> {
  const conn = await getConn(sshOpts(sshHost))
  return conn.rpc<AgentInfo[]>('listAgents', { cwd })
}

// ---- 多会话协作（docs/DESIGN-COLLAB.md L2）：跨侧花名册 / 中继 / 反向请求 ----

// 一条活着的远端连接（花名册聚合用）。hostLabel 与 shared/peers.ts 的 PeerSession.hostLabel 同一套，
// 恒等于连接键 key（'wsl:<user>' / 'ssh:<name>'，默认 WSL 用户是 'wsl:'）。
export interface RemotePeerConn {
  key: string
  kind: 'wsl' | 'ssh'
  hostLabel: string
  rpc: <T>(op: string, args?: Record<string, unknown>) => Promise<T>
}

export function remotePeerConns(): RemotePeerConn[] {
  const out: RemotePeerConn[] = []
  for (const c of conns.values()) {
    if (!c.peerReady()) continue
    out.push({
      key: c.key,
      kind: c.kind,
      // hostLabel = 连接键（'wsl:' 默认用户 / 'wsl:<user>' / 'ssh:<name>'），hub 按它找回这条连接
      hostLabel: c.key,
      rpc: (op, args) => c.rpc(op, args)
    })
  }
  return out
}

// 按连接键（wsl:<user> / ssh:<name>）对某条活着的远端连接发一次 RPC；没连 → 拒绝。
export function remotePeerCall<T = unknown>(key: string, op: string, args?: Record<string, unknown>): Promise<T> {
  const c = conns.get(key)
  if (!c || !c.peerReady()) return Promise.reject(new Error('远端连接已断开'))
  return c.rpc<T>(op, args)
}

// hostLabel = 这条连接的 key（wsl:<user> / ssh:<name>）：daemon 不知道自己的标签，由主进程补上
type ReverseHandler = (op: string, args: Record<string, unknown>, hostLabel: string) => Promise<unknown>
let reverseHandler: ReverseHandler | null = null
// daemon → 主进程的反向请求处理器（peers.ts 注册：listPeers / peerSend）。null = 卸载。
export function setReverseHandler(h: ReverseHandler | null): void {
  reverseHandler = h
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
