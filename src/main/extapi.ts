// 外部接口：让本机 / WSL 里的外部程序经本地 HTTP 给 cc2desk 打开着的内置会话发消息、取回答。
// 投递复用协作消息的链路（peers.deliverTo → injectRelay），差别只是调用方不是会话、要拿回本轮助手正文。
// 见 docs/DESIGN-EXTAPI.md。
//
// 安全模型（和 hooks.ts 那个 0.0.0.0 无鉴权的服务分开起、不共用端口）：
//   - 只监听回环 + WSL vEthernet 的 Windows 侧 IP（WSL2 NAT 下够不到 Windows 的 127.0.0.1）
//   - 令牌 Authorization: Bearer：缺省每次启动随机；设置里可以固定（extapiToken），端口也可以固定（extapiPort）
//   - 端口和令牌写 <userData>/extapi.json（尽力限制成仅本用户可读），设置弹窗里也直接显示
//   - 带 Origin 的请求一律拒绝（网页里的脚本不能调）；Host 必须是本机地址（防 DNS 重绑定）
//   - 局域网模式（设置 extapiLan，缺省关）：绑 0.0.0.0，局域网设备凭令牌直连。
//     Host 校验放宽到「IP 字面量也认」（域名仍拒 → DNS 重绑定还是进不来）；Origin 照旧全拒。
import http from 'http'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFile } from 'child_process'
import type { ChatMessage } from '../shared/types'
import type { PeerSession, RelayPayload } from '../shared/peers'
import { ReplyTracker, extView } from './pure/extapi'
import { EXT_BODY_MAX, truncateExtBody } from './pure/peers'
import { buildExternalText } from '../shared/peers'
import { saneExtPort, saneExtToken } from './settings'

export interface ExtPeer extends PeerSession {
  wslUser?: string
  sshHost?: string
}

export interface ExtApiDeps {
  listSessions(): Promise<PeerSession[]>
  // 会话的显示名（和侧栏标题同一套规则：sidecar 自定义标题 → jsonl 头推导 → 回落花名册名字）。
  // 不传 = 直接用花名册名字（旧行为）。
  displayName?(p: ExtPeer): Promise<string>
  deliver(hostLabel: string, sessionId: string, payload: RelayPayload): Promise<string | null>
  readHistory(p: ExtPeer): Promise<ChatMessage[]>
  log(msg: string, data?: Record<string, unknown>): void
  // WSL vEthernet 的 Windows 侧 IPv4（没有 WSL → ''）
  wslIpAddress(): Promise<string>
  // extapi.json 所在目录（数据目录）
  dataDir(): string
}

const BODY_MAX = 1024 * 1024
const WAIT_MAX = 600_000
const RATE_PER_HOUR = 120 // 每个自报名字每小时
const RATE_KEEP = 500
const REJECT_LOG_GAP = 10_000

let server: http.Server | null = null
let wslServer: http.Server | null = null
let token = ''
let port = 0
let fixedPort = 0 // 设置里的固定端口（0 = 随机）
let portFallback = false // 固定端口绑不上，这次用的随机端口
let fixedToken = false // 令牌是设置里固定的（false = 本次启动随机）
let lanMode = false // 局域网模式：绑 0.0.0.0，Host 校验放宽到 IP 字面量
let hosts = new Set<string>()
let urls: string[] = []
let stateFile = ''
let deps: ExtApiDeps | null = null
const tracker = new ReplyTracker()
const rateBuckets = new Map<string, number[]>()
const lastReject = new Map<string, number>()

class HttpError extends Error {
  candidates?: { id: string; name: string; cwd: string; host: string }[]
  constructor(
    public status: number,
    public code: string,
    message: string
  ) {
    super(message)
  }
}

export interface ExtApiInfo {
  enabled: boolean
  port: number
  urls: string[]
  file: string
  // 同一个 extapi.json 在 WSL 里的路径（/mnt/<盘符>/…；非 Windows = file；没在跑 → ''）
  wslFile: string
  // 当前生效的令牌（没在跑 → ''）；fixedToken=false 表示这次是随机的、重启会变
  token: string
  fixedToken: boolean
  // 设置里的固定端口（0 = 随机）；fallback=true 表示它绑不上、这次用了随机端口
  fixedPort: number
  fallback: boolean
  // 局域网模式（绑 0.0.0.0，urls 里有局域网地址）
  lan: boolean
}

export function extApiInfo(): ExtApiInfo {
  return {
    enabled: !!server,
    port,
    urls,
    file: server ? stateFile : '',
    wslFile: server ? wslPath(stateFile) : '',
    token: server ? token : '',
    fixedToken: !!server && fixedToken,
    fixedPort: server ? fixedPort : 0,
    fallback: !!server && portFallback,
    lan: !!server && lanMode
  }
}

// 服务在跑，但设置和当前状态对不上 → 要重启服务（在跑的请求回执会丢，等回复的调用方拿到连接断开）：
// 固定端口变了，或者令牌在"固定"和"随机"之间切换，或者局域网开关切了。固定令牌换成另一个固定令牌不用重启（见下）。
export function extApiNeedsRestart(o: ExtApiOptions): boolean {
  if (!server) return false
  return (
    saneExtPort(o.port) !== fixedPort ||
    !!saneExtToken(o.token) !== fixedToken ||
    !!o.lan !== lanMode
  )
}

// 服务在跑、只是固定令牌换了 → 不重启，直接换令牌（在跑的请求照常回）。空串 = 随机 = 不归这里管。
export function extApiRetoken(tokenSetting: string): void {
  if (!server || !tokenSetting || tokenSetting === token) return
  token = tokenSetting
  fixedToken = true
  writeState()
  deps?.log('token changed')
}

export interface ExtApiOptions {
  port?: number // 固定端口（0 / 不传 = 随机）
  token?: string // 固定令牌（'' / 不传 = 每次启动随机）
  lan?: boolean // 允许局域网连接（缺省 false = 只绑回环 + WSL 网卡）
}

// 本机局域网 IPv4（非回环、非内部）。局域网模式下当可达地址展示 / 加进 Host 白名单。
function lanIps(): string[] {
  const out: string[] = []
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const i of list ?? []) {
        if (i && (i.family === 'IPv4' || String((i as { family?: unknown }).family) === '4') && !i.internal) out.push(i.address)
      }
    }
  } catch {
    /* 拿不到就算了，只是地址列表少几行 */
  }
  return out
}

function listen(srv: http.Server, p: number, host: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    srv.once('error', reject)
    srv.listen(p, host, () => {
      const a = srv.address()
      resolve(a && typeof a === 'object' ? a.port : 0)
    })
  })
}

// app 就绪后调（设置开着时）。已经在跑 → 无效。
export async function startExtApi(d: ExtApiDeps, o: ExtApiOptions = {}): Promise<void> {
  if (server) return
  deps = d
  fixedPort = saneExtPort(o.port)
  const fixedTok = saneExtToken(o.token)
  token = fixedTok || crypto.randomBytes(32).toString('hex')
  fixedToken = !!fixedTok
  lanMode = !!o.lan
  portFallback = false
  hosts = new Set()
  urls = []
  // 局域网模式绑所有网卡（0.0.0.0 已经盖住 WSL vEthernet 的 Windows 侧 IP，不用再单独绑一份）
  const bind = lanMode ? '0.0.0.0' : '127.0.0.1'
  const main = http.createServer(handle)
  server = main
  try {
    let p = 0
    if (fixedPort) {
      p = await listen(main, fixedPort, bind).catch((e: NodeJS.ErrnoException) => {
        deps?.log('fixed port unavailable, using a random one', { port: fixedPort, code: e?.code })
        return 0
      })
      portFallback = p === 0
    }
    if (!p) p = await listen(main, 0, bind)
    port = p
    if (!port) throw new Error('no port')
    urls = [`http://127.0.0.1:${port}`]
    hosts.add(`127.0.0.1:${port}`)
    hosts.add(`localhost:${port}`)
    if (lanMode) {
      for (const ip of lanIps()) {
        urls.push(`http://${ip}:${port}`)
        hosts.add(`${ip}:${port}`)
      }
      writeState()
      deps?.log(`listening port=${port}${portFallback ? ` (fixed port ${fixedPort} taken)` : fixedPort ? ' (fixed)' : ''}${fixedToken ? ' fixed-token' : ''} lan=yes (0.0.0.0)`)
      return
    }
    // WSL 侧：同一个端口再绑到 vEthernet IP 上（绑不上不影响本机使用）
    const veth = await d.wslIpAddress().catch(() => '')
    if (veth) {
      const w = http.createServer(handle)
      wslServer = w
      const ok = await new Promise<boolean>((resolve) => {
        w.once('error', () => resolve(false))
        w.listen(port, veth, () => resolve(true))
      })
      if (ok) {
        urls.push(`http://${veth}:${port}`)
        hosts.add(`${veth}:${port}`)
      } else {
        wslServer = null
      }
    }
    writeState()
    deps?.log(`listening port=${port}${portFallback ? ` (fixed port ${fixedPort} taken)` : fixedPort ? ' (fixed)' : ''}${fixedToken ? ' fixed-token' : ''} wsl=${urls.length > 1 ? 'yes' : 'no'}`)
  } catch (e) {
    stopExtApi()
    throw e
  }
}

// 设置关掉 / 应用退出时调。清掉 extapi.json（只清本进程写的那份）。
export function stopExtApi(): void {
  const file = stateFile
  const pid = process.pid
  stateFile = ''
  for (const s of [server, wslServer]) {
    if (!s) continue
    try {
      s.closeAllConnections?.()
      s.close()
    } catch {
      /* 已关 */
    }
  }
  server = null
  wslServer = null
  port = 0
  fixedPort = 0
  portFallback = false
  fixedToken = false
  lanMode = false
  urls = []
  hosts = new Set()
  tracker.reset()
  if (file) {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid?: number }
      if (j.pid === pid) fs.unlinkSync(file)
    } catch {
      /* 文件已经不在 */
    }
  }
  deps?.log('stopped')
}

// 每条 LiveEvent 过来时调（index.ts 的 sendToWin 里）
export function extApiTap(ev: unknown): void {
  if (server && ev && typeof ev === 'object') tracker.tap(ev as Parameters<ReplyTracker['tap']>[0])
}

// extapi.json：{ port, token, pid, urls, file, wslFile, lan }。每次启动 / 换令牌重写（上次崩溃留下的也被盖掉）。
function writeState(): void {
  const file = path.join(deps!.dataDir(), 'extapi.json')
  const body = stateBody()
  try {
    fs.writeFileSync(file, body, { encoding: 'utf8', mode: 0o600 })
    stateFile = file
    restrictToUser(file)
  } catch (e) {
    deps?.log('cannot write extapi.json', { error: e instanceof Error ? e.message : String(e) })
  }
}

// Windows 路径 → 同一个文件在 WSL 里的路径（/mnt/<盘符>/…），WSL 里的程序直接读它。
function wslPath(file: string): string {
  return process.platform === 'win32' ? file.replace(/^([A-Za-z]):[\\/]/, (_m, d: string) => `/mnt/${d.toLowerCase()}/`).replace(/\\/g, '/') : file
}

// extapi.json 的正文。
function stateBody(): string {
  const file = path.join(deps!.dataDir(), 'extapi.json')
  const wslFile = wslPath(file)
  return JSON.stringify({ port, token, pid: process.pid, urls, file, wslFile, lan: lanMode }, null, 2)
}

// 令牌文件只让当前用户读。icacls 失败 / 把文件弄成读不了 → 撤销限制（删掉重写，回到继承的目录权限）。
function restrictToUser(file: string): void {
  if (process.platform !== 'win32') return
  execFile(
    'whoami',
    { encoding: 'utf8', timeout: 5000, windowsHide: true },
    (err, out) => {
      const user = out.trim()
      if (err || !user || /[^A-Za-z0-9\\.-]/.test(user)) return
      const args = [file, '/inheritance:r', '/grant:r', `${user}:(F)`, '*S-1-5-32-544:(F)']
      execFile('icacls', args, { encoding: 'utf8', timeout: 8000, windowsHide: true }, (e2) => {
        if (server === null) return
        try {
          const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { token?: string }
          if (j.token !== token) throw new Error('changed')
          if (!e2) deps?.log('token file restricted to current user')
        } catch {
          // 读不回来了：去掉限制
          try {
            fs.unlinkSync(file)
          } catch {
            /* ignore */
          }
          try {
            fs.writeFileSync(file, stateBody(), 'utf8')
            deps?.log('token file ACL reset to inherited (icacls made it unreadable)')
          } catch (e3) {
            deps?.log('cannot rewrite extapi.json', { error: e3 instanceof Error ? e3.message : String(e3) })
          }
        }
      })
    }
  )
}

// ---- 请求处理 ----

function rejectOnce(reason: string, extra?: Record<string, unknown>): void {
  const now = Date.now()
  const last = lastReject.get(reason) ?? 0
  if (now - last < REJECT_LOG_GAP) return
  lastReject.set(reason, now)
  deps?.log(`rejected ${reason}`, extra)
}

function tokenOk(auth: string | undefined): boolean {
  if (!auth) return false
  const a = crypto.createHash('sha256').update(String(auth)).digest()
  const b = crypto.createHash('sha256').update(`Bearer ${token}`).digest()
  return crypto.timingSafeEqual(a, b)
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    let tooBig: HttpError | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    // 超限：正文丢掉、剩下的照收不存，等请求体收完再回 413（边收边回，调用方多半读不到响应就撞上连接重置）；
    // 对方收着不停（恶意 / 失控）最多等 2 秒
    const fail = (): void => {
      const e = tooBig
      tooBig = null
      if (e) reject(e)
    }
    req.on('data', (c: Buffer) => {
      if (tooBig) return
      body += c.toString('utf8')
      if (body.length > BODY_MAX) {
        tooBig = new HttpError(413, 'too-large', `请求体超过 ${BODY_MAX} 字节`)
        body = ''
        timer = setTimeout(fail, 2000)
      }
    })
    req.on('end', () => {
      if (timer) clearTimeout(timer)
      if (tooBig) fail()
      else resolve(body)
    })
    req.on('error', (e) => {
      if (timer) clearTimeout(timer)
      if (tooBig) fail()
      else reject(e)
    })
  })
}

function overRate(name: string): boolean {
  const now = Date.now()
  const arr = (rateBuckets.get(name) ?? []).filter((t) => now - t < 3600_000)
  if (arr.length >= RATE_PER_HOUR) {
    rateBuckets.set(name, arr)
    return true
  }
  arr.push(now)
  rateBuckets.set(name, arr)
  if (rateBuckets.size > RATE_KEEP) rateBuckets.delete(rateBuckets.keys().next().value as string)
  return false
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

// hostLabel（'windows' | 'wsl:<user>' | 'ssh:<name>'）→ readHistory 要的参数
function extPeer(p: PeerSession): ExtPeer {
  const label = p.hostLabel
  return {
    ...p,
    wslUser: label.startsWith('wsl:') ? label.slice(4) || undefined : undefined,
    sshHost: label.startsWith('ssh:') ? label.slice(4) || undefined : undefined
  }
}

function sessionView(p: PeerSession, name: string): Record<string, unknown> {
  return { id: p.id, name, cwd: p.cwd, host: p.hostLabel, busy: !!p.busy, bypass: !!p.bypass, builtin: !!p.ours }
}

// 一组会话的显示名（key = id|hostLabel，同一会话理论上不会跨侧撞 id，稳妥起见带上 hostLabel）。
// 侧栏里改过名的会话（标题存在 sidecar）在这之前暴露的是目录名 / 注册名，移动端对不上号；
// 这里按 deps.displayName（main 侧实现，和 UI 同一套标题规则）覆盖，解析不了就回落花名册名字。
async function displayNames(peers: PeerSession[]): Promise<Map<string, string>> {
  const m = new Map<string, string>()
  const fn = deps!.displayName
  await Promise.all(
    peers.map(async (p) => {
      let n = p.name
      if (fn) {
        try {
          n = (await fn(extPeer(p))) || p.name
        } catch {
          /* 读不到就走回落 */
        }
      }
      m.set(`${p.id}|${p.hostLabel}`, n)
    })
  )
  return m
}

function nameOf(m: Map<string, string>, p: PeerSession): string {
  return m.get(`${p.id}|${p.hostLabel}`) ?? p.name
}

// GET /v1/sessions/<id>/messages?after=N：会话历史（jsonl 全量读，index 是在整个历史里的位置），只要带正文的条目。
function messageView(m: ChatMessage, index: number): Record<string, unknown> | null {
  if (m.kind === 'tool') {
    if (!m.tool?.name) return null
    return { index, role: 'tool', tool: m.tool.name, isError: !!m.tool.isError, timestamp: m.timestamp }
  }
  if (m.kind === 'result') return { index, role: 'result', subtype: m.subtype, interrupted: !!m.interrupted, isError: !!m.isError, timestamp: m.timestamp }
  const text = (m.text ?? '').trim()
  if (!text) return null
  const v: Record<string, unknown> = { index, role: m.kind, text, timestamp: m.timestamp }
  if (m.peerFrom) v.from = m.peerFrom
  if (m.peerRequestId) v.requestId = m.peerRequestId
  return v
}

async function route(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const u = new URL(req.url ?? '/', 'http://x')
  const p = u.pathname.replace(/\/+$/, '') || '/'
  const m = req.method
  if (m === 'GET' && p === '/v1/status') {
    const peers = await deps!.listSessions()
    return { ok: true, pid: process.pid, sessions: peers.filter((x) => x.ours).length }
  }

  if (m === 'GET' && p === '/v1/sessions') {
    const peers = (await deps!.listSessions()).filter((x) => x.ours)
    const names = await displayNames(peers)
    return { sessions: peers.map((x) => sessionView(x, nameOf(names, x))) }
  }

  if (m === 'POST' && p === '/v1/send') {
    const raw = await readBody(req)
    let j: Record<string, unknown>
    try {
      j = JSON.parse(raw || '{}') as Record<string, unknown>
    } catch {
      throw new HttpError(400, 'bad-json', '请求体不是合法 JSON')
    }
    const to = str(j['to']).trim()
    const message = str(j['message'])
    if (!to) throw new HttpError(400, 'bad-request', '缺少 to（目标会话的 id 或名字）')
    if (!message.trim()) throw new HttpError(400, 'bad-request', '缺少 message（消息正文）')
    const name = str(j['name']).replace(/[\r\n]+/g, ' ').trim().slice(0, 60) || 'external'
    const summary = str(j['summary']).trim() || undefined
    const wait = Math.max(0, Math.min(WAIT_MAX, Math.floor(Number(j['wait']) || 0)))
    if (overRate(name)) throw new HttpError(429, 'rate-limited', `调用方「${name}」一小时内已发 ${RATE_PER_HOUR} 条，稍后再试`)
    const peers = await deps!.listSessions()
    // 名字匹配按显示名（和 GET /v1/sessions 暴露的 name 一致——移动端拿列表里的名字直接发就能中）；
    // 花名册原名也认（老调用方可能还在用目录名 / 注册名）。
    const names = await displayNames(peers)
    const bare = to.replace(/^@/, '')
    const lower = bare.toLowerCase()
    const hits = peers.filter((x) => x.id === bare)
    const byName =
      hits.length === 0
        ? peers.filter((x) => x.name.toLowerCase() === lower || nameOf(names, x).toLowerCase() === lower)
        : []
    const cands = hits.length > 0 ? hits : byName
    if (cands.length === 0) {
      throw new HttpError(404, 'not-found', `没有打开着的会话「${to}」。目标会话要先在 cc2desk 里用内置模式打开。`)
    }
    const ours = cands.filter((x) => x.ours)
    if (ours.length === 0)
      throw new HttpError(409, 'not-builtin', `会话「${nameOf(names, cands[0])}」开着，但不是 cc2desk 内置模式打开的，收不了外部消息。`)
    if (ours.length > 1) {
      const err = new HttpError(409, 'ambiguous', `有 ${ours.length} 个会话都叫「${to}」，请改用会话 id`)
      err.candidates = ours.map((x) => ({ id: x.id, name: nameOf(names, x), cwd: x.cwd, host: x.hostLabel }))
      throw err
    }
    const target = ours[0]
    const id = `ext_${crypto.randomBytes(8).toString('hex')}`
    const truncated = message.length > EXT_BODY_MAX
    const payload: RelayPayload = {
      kind: 'external',
      requestId: id,
      fromSessionId: `ext:${id}`,
      fromName: name,
      fromHost: 'external',
      toSessionId: target.id,
      toName: target.name,
      body: truncateExtBody(message),
      summary
    }
    // 先登记再投递：回答可能比投递返回先到。正文要和 injectRelay 推进目标会话的那条一字不差（引擎报"被吸收"时靠它认）
    tracker.add(target.id, id, buildExternalText({ name: payload.fromName, body: payload.body, id }), !!target.busy)
    try {
      const receipt = await deps!.deliver(target.hostLabel, target.id, payload)
      if (receipt) {
        tracker.cancel(target.id, id)
        throw new HttpError(409, 'undelivered', receipt)
      }
    } catch (e) {
      tracker.cancel(target.id, id)
      if (e instanceof HttpError) throw e
      const msg = e instanceof Error ? e.message : String(e)
      throw new HttpError(503, 'unreachable', `目标会话所在侧连接异常：${msg}`)
    }
    deps!.log('send', { id, sessionId: target.id, host: target.hostLabel, name, chars: message.length, wait })
    if (wait > 0) await tracker.wait(id, wait)
    const r = tracker.get(id)
    return { ...(r ? extView(r) : { id, sessionId: target.id, state: 'pending' }), name: nameOf(names, target), host: target.hostLabel, truncated: truncated || undefined }
  }

  if (m === 'GET' && /^\/v1\/replies\/[\w-]+$/.test(p)) {
    const id = p.slice('/v1/replies/'.length)
    const r = tracker.get(id)
    if (!r) throw new HttpError(404, 'unknown-id', '没有这条请求（已过期或不是本进程发出的）')
    return extView(r)
  }

  const mm = /^\/v1\/sessions\/([^/]+)\/messages$/.exec(p)
  if (m === 'GET' && mm) {
    const sid = decodeURIComponent(mm[1])
    const after = Math.max(0, Math.floor(Number(u.searchParams.get('after')) || 0))
    // limit：只返回最后 N 条（长会话首屏别拉全量）。不传 = 全量（老行为）。
    const limitRaw = u.searchParams.get('limit')
    const limit = limitRaw === null ? 0 : Math.max(0, Math.floor(Number(limitRaw) || 0))
    const peers = await deps!.listSessions()
    const target = peers.find((x) => x.id === sid)
    if (!target) throw new HttpError(404, 'not-found', '没有这个打开着的会话')
    const msgs = await deps!.readHistory(extPeer(target))
    const out: Record<string, unknown>[] = []
    msgs.forEach((x, i) => {
      if (i < after) return
      const v = messageView(x, i)
      if (v) out.push(v)
    })
    // count 一直是历史总条数（主链过滤后），limit 只截 messages 数组；
    // 增量拉（after=N 不带 limit）和全量拉的行为不变。
    const sliced = limit > 0 && out.length > limit ? out.slice(out.length - limit) : out
    return { sessionId: sid, after, count: msgs.length, limit: limit || undefined, messages: sliced }
  }

  throw new HttpError(404, 'no-route', `没有这个接口：${m} ${p}`)
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const send = (status: number, obj: unknown): void => {
    if (res.writableEnded) return
    try {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(obj))
    } catch {
      /* 对方已经断开 */
    }
  }
  try {
    if (req.headers['origin'] !== undefined) {
      rejectOnce('origin')
      throw new HttpError(403, 'origin', '不接受带 Origin 的请求（外部接口只给本机程序用，不给网页调用）')
    }
    const host = String(req.headers['host'] ?? '').toLowerCase()
    // 局域网模式：IP 字面量（可带端口）也认——手机连的就是 http://<IP>:<端口>。
    // 域名一律还是拒：DNS 重绑定靠的是让浏览器把域名解析到本机，Origin 全拒 + 域名不认，两条路都堵着。
    const hostIpOk = lanMode && /^(\d{1,3}\.){3}\d{1,3}(:\d+)?$/.test(host)
    if (!hosts.has(host) && !hostIpOk) {
      rejectOnce('host', { host, lan: lanMode })
      throw new HttpError(403, 'host', 'Host 不是本机地址')
    }
    if (!tokenOk(req.headers['authorization'])) {
      rejectOnce('token')
      throw new HttpError(401, 'unauthorized', '令牌不对（Authorization: Bearer <token>；令牌在设置弹窗的外部接口一栏，或数据目录的 extapi.json）')
    }
    const body = await route(req)
    send(200, body)
  } catch (e) {
    if (e instanceof HttpError) {
      const err: Record<string, unknown> = { code: e.code, message: e.message }
      if (e.candidates) err.candidates = e.candidates
      send(e.status, { error: err })
    } else {
      deps?.log('request failed', { error: e instanceof Error ? e.message : String(e) })
      send(500, { error: { code: 'internal', message: '接口内部错误' } })
    }
  }
}
