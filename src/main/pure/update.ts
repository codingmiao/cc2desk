// 自更新的纯逻辑（DESIGN-UPDATE.md §2/§3）：清单结构、签名/验签、版本比较、
// 路径安全、文件级 diff。不依赖 electron，客户端（updater.ts）与发布脚本
// （scripts/release.ts）共用同一份，保证两端对清单的理解一致。
import crypto from 'crypto'
import fs from 'fs'

export const UPDATE_FORMAT = 1
// updater 协议版本：清单的 minUpdater 高于它 → 本客户端看不懂，只能提示手动装 zip。
//   1 = 0.2.1–0.2.4（只认 minUpdater，不认 minVersion）
//   2 = 0.2.5 起（认 minVersion：当前版本低于它 → 版本过低，提示手动装 zip）
export const UPDATER_VERSION = 2
export const UPDATE_PLATFORM = 'win32-x64'

export interface ManifestFile {
  path: string // 相对安装根，正斜杠
  size: number // 解压后字节数
  sha256: string // 解压后内容的 sha256（hex）
  gz?: boolean // 服务器上以 <path>.gz 存储（客户端解压后校验）
}

export interface UpdateManifest {
  format: number
  product: 'cc2desk'
  version: string
  platform: string
  minUpdater: number
  // 可选：还能在线更新到这一版的最低当前版本。当前版本更低 → manual（版本过低，
  // 提示下载全量 zip）。不认这个字段的老客户端（协议 1）会忽略它——要把它们也拦下，
  // 得同时把 minUpdater 提到 2。
  minVersion?: string
  publishedAt: string
  notes: string
  files: ManifestFile[]
  zip?: { name: string; size: number; sha256: string }
}

// 包内自带的本地清单（resources/app/cc2desk-manifest.json）：本安装应有哪些文件。
export interface LocalManifest {
  format: number
  product: 'cc2desk'
  version: string
  platform: string
  files: ManifestFile[]
}

export function emptyManifest(): UpdateManifest {
  return {
    format: UPDATE_FORMAT,
    product: 'cc2desk',
    version: '',
    platform: UPDATE_PLATFORM,
    minUpdater: UPDATER_VERSION,
    publishedAt: new Date().toISOString(),
    notes: '',
    files: []
  }
}

// ---- 签名 ----

export interface SignedChannel {
  payload: string // base64(JSON 清单原始字节)
  sig: string // ed25519 签名 hex，对 base64 解码后的字节签
}

export function signManifest(payload: unknown, privateKeyPem: string): SignedChannel {
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8')
  const sig = crypto.sign(null, bytes, crypto.createPrivateKey(privateKeyPem))
  return { payload: bytes.toString('base64'), sig: sig.toString('hex') }
}

export class UpdateVerifyError extends Error {}

// 签名信封 → 验签 → 解出 JSON。channel 清单与远端包索引（remote/index.json）共用。
// 任何一处不对都抛 UpdateVerifyError；what 只用于错误文案。
export function openSigned(text: string, pubkeySpkiB64: string, what = '更新清单'): unknown {
  let ch: SignedChannel
  try {
    ch = JSON.parse(text)
  } catch {
    throw new UpdateVerifyError(`${what}不是合法 JSON`)
  }
  if (!ch || typeof ch.payload !== 'string' || typeof ch.sig !== 'string') {
    throw new UpdateVerifyError(`${what}缺少 payload / sig`)
  }
  const bytes = Buffer.from(ch.payload, 'base64')
  const key = crypto.createPublicKey({ key: Buffer.from(pubkeySpkiB64, 'base64'), format: 'der', type: 'spki' })
  let ok = false
  try {
    ok = crypto.verify(null, bytes, key, Buffer.from(ch.sig, 'hex'))
  } catch {
    ok = false
  }
  if (!ok) throw new UpdateVerifyError(`${what}签名无效（服务器地址不对，或内容被篡改）`)

  try {
    return JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new UpdateVerifyError(`${what}内容不是合法 JSON`)
  }
}

// 解析 + 验签 + 结构校验。任何一处不对都抛 UpdateVerifyError（调用方转成用户可见错误）。
export function parseChannel(text: string, pubkeySpkiB64: string): UpdateManifest {
  const m = openSigned(text, pubkeySpkiB64)
  validateManifest(m)
  return m
}

// ---- 远端包索引（DESIGN-UPDATE.md §6 E 组）----
// 发布时把"远端 daemon 运行所需"预编译成 tar.gz 放到同一静态服务器，cc2desk 连远端时
// 按需下载、校验后推到远端解压，远端不必能访问 npm registry。
//   remote/bin-<platform>-<sdkVersion>.tgz     node_modules/@anthropic-ai/claude-agent-sdk-<platform>/…
//   remote/js-<sdkVersion>.tgz                 node_modules/…（SDK 的纯 JS 依赖闭包，不含平台二进制）
// 两者都按内容命名：SDK 版本不变则跨版本复用，上传时服务器已有就跳过。

export const REMOTE_INDEX_FORMAT = 1
// 认识的远端平台（= SDK 平台包的后缀)。索引里出现这些平台客户端都能装。
export const REMOTE_PLATFORMS = ['linux-x64', 'linux-arm64', 'linux-x64-musl', 'linux-arm64-musl'] as const
// 发布时默认只打的平台：目前远端只有 x86-64 Linux。其它平台有需要时用 --platforms / --remote-platforms 显式指定。
export const DEFAULT_REMOTE_PLATFORMS: readonly RemotePlatform[] = ['linux-x64']
export type RemotePlatform = (typeof REMOTE_PLATFORMS)[number]

export interface RemotePackage {
  platform: string
  sdkVersion: string
  file: string // 相对 <baseUrl>/remote/
  size: number // 压缩后字节数
  sha256: string // 压缩后内容的 sha256（hex）
}

export interface RemoteJsPackage {
  sdkVersion: string
  file: string
  size: number
  sha256: string
}

export interface RemoteIndex {
  format: number
  product: 'cc2desk'
  generatedAt: string
  bins: RemotePackage[]
  js: RemoteJsPackage[]
}

export function emptyRemoteIndex(): RemoteIndex {
  return { format: REMOTE_INDEX_FORMAT, product: 'cc2desk', generatedAt: new Date().toISOString(), bins: [], js: [] }
}

function validFileRef(e: Record<string, unknown>): boolean {
  return (
    typeof e.file === 'string' &&
    /^[A-Za-z0-9._-]+\.tgz$/.test(e.file) &&
    typeof e.size === 'number' &&
    e.size > 0 &&
    typeof e.sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(e.sha256)
  )
}

export function validateRemoteIndex(m: unknown): asserts m is RemoteIndex {
  const o = m as Record<string, unknown>
  if (!o || typeof o !== 'object') throw new UpdateVerifyError('远端包索引结构错误')
  if (o.format !== REMOTE_INDEX_FORMAT) throw new UpdateVerifyError(`远端包索引格式版本不支持（${String(o.format)}）`)
  if (o.product !== 'cc2desk') throw new UpdateVerifyError('远端包索引不是 cc2desk 的')
  if (!Array.isArray(o.bins) || !Array.isArray(o.js)) throw new UpdateVerifyError('远端包索引缺 bins / js')
  for (const b of o.bins as unknown[]) {
    const e = b as Record<string, unknown>
    if (!e || !(REMOTE_PLATFORMS as readonly string[]).includes(String(e.platform))) throw new UpdateVerifyError('远端包索引含未知平台')
    if (typeof e.sdkVersion !== 'string' || !e.sdkVersion) throw new UpdateVerifyError('远端包索引条目缺 sdkVersion')
    if (!validFileRef(e)) throw new UpdateVerifyError(`远端包索引条目非法：${String(e?.file)}`)
  }
  for (const j of o.js as unknown[]) {
    const e = j as Record<string, unknown>
    if (!e || typeof e.sdkVersion !== 'string' || !e.sdkVersion) throw new UpdateVerifyError('远端包索引条目缺 sdkVersion')
    if (!validFileRef(e)) throw new UpdateVerifyError(`远端包索引条目非法：${String(e?.file)}`)
  }
}

export function parseRemoteIndex(text: string, pubkeySpkiB64: string): RemoteIndex {
  const m = openSigned(text, pubkeySpkiB64, '远端包索引')
  validateRemoteIndex(m)
  return m
}

export function validateManifest(m: unknown): asserts m is UpdateManifest {
  const o = m as Record<string, unknown>
  if (!o || typeof o !== 'object') throw new UpdateVerifyError('清单结构错误')
  if (o.format !== UPDATE_FORMAT) throw new UpdateVerifyError(`清单格式版本不支持（${String(o.format)}）`)
  if (o.product !== 'cc2desk') throw new UpdateVerifyError('清单不是 cc2desk 的更新')
  if (typeof o.version !== 'string' || !/^\d+\.\d+\.\d+/.test(o.version)) {
    throw new UpdateVerifyError('清单版本号非法')
  }
  if (typeof o.platform !== 'string' || !o.platform) throw new UpdateVerifyError('清单缺 platform')
  if (typeof o.minUpdater !== 'number' || !Array.isArray(o.files)) throw new UpdateVerifyError('清单缺 minUpdater / files')
  if (o.minVersion !== undefined && (typeof o.minVersion !== 'string' || !/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(o.minVersion))) {
    throw new UpdateVerifyError('清单 minVersion 非法')
  }
  const seen = new Set<string>()
  for (const f of o.files as unknown[]) {
    const e = f as Record<string, unknown>
    if (!e || typeof e.path !== 'string' || !safeRelPath(e.path)) throw new UpdateVerifyError(`清单含非法路径：${String(e?.path)}`)
    if (seen.has(e.path)) throw new UpdateVerifyError(`清单路径重复：${e.path}`)
    seen.add(e.path)
    if (protectedPath(e.path)) throw new UpdateVerifyError(`清单含受保护路径：${e.path}`)
    if (typeof e.size !== 'number' || e.size < 0 || !/^[0-9a-f]{64}$/.test(String(e.sha256))) {
      throw new UpdateVerifyError(`清单条目缺 size/sha256：${e.path}`)
    }
    if (e.gz !== undefined && typeof e.gz !== 'boolean') throw new UpdateVerifyError(`清单条目 gz 非法：${e.path}`)
  }
}

// ---- 版本比较 ----

// 语义化版本比较（支持预发布后缀）。返回 -1 / 0 / 1。
export function cmpVersion(a: string, b: string): number {
  const pa = splitVer(a)
  const pb = splitVer(b)
  for (let i = 0; i < 3; i++) {
    if (pa.num[i] !== pb.num[i]) return pa.num[i] < pb.num[i] ? -1 : 1
  }
  // 有预发布 < 无预发布；都有 → 逐段比（数字段按数值）
  if (!pa.pre.length && !pb.pre.length) return 0
  if (!pa.pre.length) return 1
  if (!pb.pre.length) return -1
  const n = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < n; i++) {
    const x = pa.pre[i]
    const y = pb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) {
      if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1
    } else if (x !== y) {
      return xn ? -1 : x < y ? -1 : 1
    }
  }
  return 0
}

// 当前版本 cur 低于清单声明的 minVersion → 版本过低，不让在线更新（跨太多版本）。
export function versionTooLow(m: Pick<UpdateManifest, 'minVersion'>, cur: string): boolean {
  return !!m.minVersion && cmpVersion(cur, m.minVersion) < 0
}

function splitVer(v: string): { num: number[]; pre: string[] } {
  const m = v.trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/)
  if (!m) return { num: [0, 0, 0], pre: [] }
  return { num: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] }
}

// ---- 路径安全 ----

// 清单里的相对路径必须是"安装根之下的普通相对路径"：拒绝绝对路径、盘符、..、反斜杠。
export function safeRelPath(p: string): boolean {
  if (!p || p.length > 500) return false
  if (p.includes('\\') || p.includes('\0') || p.includes(':')) return false
  if (p.startsWith('/')) return false
  const segs = p.split('/')
  for (const s of segs) {
    if (!s || s === '.' || s === '..') return false
    if (/[. ]$/.test(s)) return false // Windows 会去掉结尾的点/空格 → 可绕过
    if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) return false
  }
  return true
}

// 用户数据与更新器自己的目录绝不属于清单（签名清单正常不会出现，双保险）。
export function protectedPath(p: string): boolean {
  const head = p.split('/')[0].toLowerCase()
  return head === 'data' || head === '.cc2desk-update'
}

// ---- 文件级 diff ----

export interface LocalFileRef {
  sha256: string
  size: number
}

export interface UpdatePlan {
  need: ManifestFile[] // 要下载的
  remove: string[] // 本地清单有、远端清单没有 → 应用时删除
  bytes: number // need 的解压后总字节数（进度显示用）
}

// local = 本地文件索引（path → {sha256,size}）；stagedOk(f) = 暂存区已有且 hash 正确。
export function planFiles(
  remote: ManifestFile[],
  local: Map<string, LocalFileRef> | null,
  stagedOk: (f: ManifestFile) => boolean
): UpdatePlan {
  const need: ManifestFile[] = []
  const remotePaths = new Set<string>()
  let bytes = 0
  for (const f of remote) {
    remotePaths.add(f.path)
    if (stagedOk(f)) continue
    const l = local?.get(f.path)
    if (l && l.sha256 === f.sha256 && l.size === f.size) continue
    need.push(f)
    bytes += f.size
  }
  const remove: string[] = []
  if (local) for (const p of local.keys()) if (!remotePaths.has(p)) remove.push(p)
  return { need, remove, bytes }
}

// ---- 文件工具 ----

export function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256')
    fs.createReadStream(file)
      .on('data', (c) => h.update(c))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')))
  })
}

export function hashBuffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

export const MANIFEST_NAME = 'cc2desk-manifest.json' // 包内本地清单（resources/app/ 下）
export const LOCAL_MANIFEST_PATH = `resources/app/${MANIFEST_NAME}`

// 递归列出 dir 下的文件（相对路径，正斜杠，排序稳定）。
export function listFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string, rel: string) => {
    let ents: fs.Dirent[]
    try {
      ents = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
    } catch {
      return
    }
    for (const e of ents) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(pathJoin(d, e.name), r)
      else if (e.isFile()) out.push(r)
    }
  }
  walk(dir, '')
  return out
}

function pathJoin(a: string, b: string): string {
  return a.endsWith('\\') || a.endsWith('/') ? a + b : `${a}/${b}`
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(1)} MB`
  return `${(n / 1073741824).toFixed(2)} GB`
}
