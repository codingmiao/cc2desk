// 自更新客户端（DESIGN-UPDATE.md §3/§4/§5）：检查 → 下载到暂存区 → 退出时交给应用器。
//
// 目录 <安装目录>/.cc2desk-update/：
//   state.json    阶段机（persisted）
//   target.json   已验签的目标清单 + replace/remove 列表（应用器的输入）
//   staging/      下载好的文件
//   apply.cjs     应用器（优先取 staged 的新版副本）
//   dl.lock       下载锁（活 pid）；多实例同时下载同一个暂存区会互相踩
//
// 信任模型：只信内置公钥签过的清单；每个文件下载后按清单 sha256 校验（解压后比对）。
// 服务器被篡改/劫持最多导致更新失败（校验不过），装不进未签名的内容。
// dev 模式（app.isPackaged === false）整个模块禁用。
import { app } from 'electron'
import { execFile, spawn } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import http from 'http'
import https from 'https'
import path from 'path'
import { Transform } from 'stream'
import { pipeline } from 'stream/promises'
import zlib from 'zlib'
import {
  LOCAL_MANIFEST_PATH,
  MANIFEST_NAME,
  UPDATE_PLATFORM,
  UPDATER_VERSION,
  UpdateVerifyError,
  cmpVersion,
  hashFile,
  parseChannel,
  planFiles,
  protectedPath,
  safeRelPath,
  versionTooLow,
  type LocalManifest,
  type ManifestFile,
  type UpdateManifest,
  type UpdatePlan
} from './pure/update'
import { UPDATE_PUBKEY_SPKI_B64 } from './update-pubkey'
import { getSettings } from './settings'

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'uptodate'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'applying'
  | 'done'
  | 'rolledback'
  | 'manual' // 不能在线更新（清单要求的 updater 版本更高 / 当前版本过低）→ 提示手动装 zip

export interface UpdateState {
  enabled: boolean
  currentVersion: string
  baseUrl: string
  channel: string
  phase: UpdatePhase
  version: string | null
  notes: string | null
  error: string | null
  fileCount: number
  fileDone: number
  downloaded: number // 解压后字节
  total: number
  removeCount: number
  relaunch: boolean
  checkedAt: number | null
  autoCheck: boolean
  autoDownload: boolean
  othersRunning: boolean // 本目录还有别的实例在跑（它们退出后才会真正应用）
  zipUrl: string | null // phase=manual 时的全量包地址
  tooOld: boolean // phase=manual 且原因是"当前版本低于清单的 minVersion"
}

interface Persisted {
  phase: UpdatePhase
  version: string | null
  notes: string | null
  error: string | null
  relaunch: boolean
  fileCount: number
  fileDone: number
  downloaded: number
  total: number
  removeCount: number
  checkedAt: number | null
  blocked: string | null // 启动失败被回滚过的版本：不再自动下载/应用（用户手动点"下载"才重试）
  ts: number
}

interface TargetFile {
  manifest: UpdateManifest
  replace: string[]
  remove: string[]
}

export class UpdateError extends Error {}

const CONCURRENCY = 4
const RETRIES = 3
const AUTO_CHECK_INTERVAL = 24 * 3600 * 1000
const AUTO_CHECK_DELAY = 15000
const APPLY_SCRIPT_REL = 'resources/app/updater/apply.cjs'

let enabled = false
let installDir = ''
let exePath = ''
let updateDir = ''
let stateFile = ''
let targetFile = ''
let stagingDir = ''
let jobFile = ''
let dlLockFile = ''
let applyScript = ''

let persisted: Persisted = freshPersisted()
let busy = false
let dlOwner = false
let abort: AbortController | null = null
let onState: ((s: UpdateState) => void) | null = null
let others = 0 // 本目录其它实例数（异步刷新，UI 用）

function freshPersisted(): Persisted {
  return {
    phase: 'idle',
    version: null,
    notes: null,
    error: null,
    relaunch: false,
    fileCount: 0,
    fileDone: 0,
    downloaded: 0,
    total: 0,
    removeCount: 0,
    checkedAt: null,
    blocked: null,
    ts: Date.now()
  }
}

function readJson<T>(f: string, d: T): T {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8')) as T
  } catch {
    return d
  }
}

function writeJson(f: string, o: unknown): void {
  fs.writeFileSync(f + '.tmp', JSON.stringify(o, null, 1))
  fs.renameSync(f + '.tmp', f)
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function errMsg(e: unknown): string {
  if (e instanceof UpdateError || e instanceof UpdateVerifyError) return e.message
  if (e instanceof Error) {
    if (/ENOTFOUND|EAI_AGAIN/.test(e.message)) return '无法解析更新服务器地址'
    if (/ECONNREFUSED/.test(e.message)) return '连接更新服务器被拒绝'
    return e.message
  }
  return String(e)
}

// ---------------------------------------------------------------- 初始化
export function initUpdater(notify: (s: UpdateState) => void): void {
  onState = notify
  if (!app.isPackaged) return
  installDir = path.dirname(process.execPath)
  exePath = process.execPath
  updateDir = path.join(installDir, '.cc2desk-update')
  stateFile = path.join(updateDir, 'state.json')
  targetFile = path.join(updateDir, 'target.json')
  stagingDir = path.join(updateDir, 'staging')
  jobFile = path.join(updateDir, 'job.json')
  dlLockFile = path.join(updateDir, 'dl.lock')
  applyScript = path.join(updateDir, 'apply.cjs')
  try {
    fs.mkdirSync(updateDir, { recursive: true })
    const probe = path.join(updateDir, '.w')
    fs.writeFileSync(probe, '1')
    fs.rmSync(probe)
    enabled = true
  } catch {
    return // 安装目录只读 → 没法自更新
  }
  const verify = verifyMarker !== null
  persisted = { ...freshPersisted(), ...(verify ? {} : readJson<Partial<Persisted>>(stateFile, {})) }
  // 上次没收尾的状态（崩溃/断电）：有目标清单就回到 available，否则 idle
  const hasTarget = !!readJson<TargetFile | null>(targetFile, null)
  if (persisted.phase === 'applying' || persisted.phase === 'checking' || persisted.phase === 'downloading') {
    persisted.phase = hasTarget ? 'available' : 'idle'
  }
  if (persisted.phase === 'ready' && !hasTarget) persisted.phase = 'idle'
  if (!verify) save()
  // 残留的下载锁：持有者已死就清掉
  const l = readJson<{ pid?: number }>(dlLockFile, {})
  if (typeof l.pid !== 'number' || !pidAlive(l.pid)) {
    try {
      fs.rmSync(dlLockFile, { force: true })
    } catch {}
  }
  void refreshOthers()
}

export function updaterEnabled(): boolean {
  return enabled
}

function resolveBaseUrl(): string {
  const custom = (getSettings().updateServer || '').trim().replace(/\/+$/, '')
  if (custom) return custom
  try {
    const j = readJson<{ url?: string }>(path.join(app.getAppPath(), 'update-server.json'), {})
    return (j.url || '').trim().replace(/\/+$/, '')
  } catch {
    return ''
  }
}

function channel(): string {
  return getSettings().updateChannel || 'stable'
}

function fileUrl(base: string, version: string, f: ManifestFile): string {
  const p = f.path.split('/').map(encodeURIComponent).join('/')
  return `${base}/releases/${version}/${UPDATE_PLATFORM}/files/${p}${f.gz ? '.gz' : ''}`
}

export function zipUrl(base: string, m: UpdateManifest): string {
  if (!m.zip) return ''
  return `${base}/releases/${m.version}/${m.platform}/${m.zip.name}`
}

function view(): UpdateState {
  // 不是下载持有者时（另一个实例在下），进度以磁盘上的 state.json 为准
  if (enabled && !dlOwner) {
    const p = readJson<Persisted | null>(stateFile, null)
    if (p && typeof p.phase === 'string' && p.ts >= persisted.ts) persisted = p
  }
  const s = getSettings()
  const base = resolveBaseUrl()
  let zip: string | null = null
  let tooOld = false
  if (persisted.phase === 'manual') {
    const t = readJson<TargetFile | null>(targetFile, null)
    if (t && base) zip = zipUrl(base, t.manifest)
    if (t && versionTooLow(t.manifest, app.getVersion())) tooOld = true
  }
  return {
    enabled,
    currentVersion: app.getVersion(),
    baseUrl: base,
    channel: channel(),
    phase: persisted.phase,
    version: persisted.version,
    notes: persisted.notes,
    error: persisted.error,
    fileCount: persisted.fileCount,
    fileDone: persisted.fileDone,
    downloaded: persisted.downloaded,
    total: persisted.total,
    removeCount: persisted.removeCount,
    relaunch: persisted.relaunch,
    checkedAt: persisted.checkedAt,
    autoCheck: s.updateAutoCheck !== false,
    autoDownload: s.updateAutoDownload !== false,
    othersRunning: others > 0,
    zipUrl: zip,
    tooOld
  }
}

function save(): void {
  persisted.ts = Date.now()
  if (!enabled) return
  try {
    writeJson(stateFile, persisted)
  } catch {}
}

let lastPush = 0
function set(patch: Partial<Persisted>, force = true): void {
  persisted = { ...persisted, ...patch }
  save()
  const now = Date.now()
  if (onState && (force || now - lastPush > 250)) {
    lastPush = now
    try {
      onState(view())
    } catch {}
  }
}

export function getState(): UpdateState {
  const v = view()
  // done / rolledback 是一次性结果：被读走（toast 已提示）后回到 idle
  if (v.phase === 'done' || v.phase === 'rolledback') set({ phase: 'idle', error: null })
  void refreshOthers()
  return v
}

// ---------------------------------------------------------------- 本地清单
function loadLocal(): Map<string, { sha256: string; size: number }> | null {
  const m = readJson<LocalManifest | null>(path.join(installDir, ...LOCAL_MANIFEST_PATH.split('/')), null)
  if (!m || !Array.isArray(m.files)) return null
  const map = new Map<string, { sha256: string; size: number }>()
  for (const e of m.files) map.set(e.path, { sha256: e.sha256, size: e.size })
  return map
}

// 没有本地清单（更老的包）：对远端清单列出的、本地存在的文件现场算 hash。
async function hashLocal(remote: ManifestFile[]): Promise<Map<string, { sha256: string; size: number }>> {
  const map = new Map<string, { sha256: string; size: number }>()
  let done = 0
  for (const f of remote) {
    if (abort?.signal.aborted) break
    const abs = path.join(installDir, ...f.path.split('/'))
    let st: fs.Stats | null = null
    try {
      st = fs.statSync(abs)
    } catch {}
    if (st && st.isFile()) {
      map.set(f.path, { sha256: await hashFile(abs), size: st.size })
      done++
      if (done % 25 === 0) set({ fileDone: done }, false)
    }
  }
  return map
}

function stagedPath(f: ManifestFile | string): string {
  const rel = typeof f === 'string' ? f : f.path
  return path.join(stagingDir, ...rel.split('/'))
}

async function stagedOk(f: ManifestFile): Promise<boolean> {
  const p = stagedPath(f)
  let st: fs.Stats
  try {
    st = fs.statSync(p)
  } catch {
    return false
  }
  if (!st.isFile() || st.size !== f.size) return false
  return (await hashFile(p)) === f.sha256
}

// ---------------------------------------------------------------- HTTP
function request(url: string, signal: AbortSignal, redirects = 0): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new UpdateError('重定向过多'))
    const mod = url.startsWith('https:') ? https : http
    const req = mod.get(
      url,
      { headers: { 'cache-control': 'no-cache', 'user-agent': `cc2desk-updater/${UPDATER_VERSION}` } },
      (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume()
          return resolve(request(new URL(res.headers.location, url).toString(), signal, redirects + 1))
        }
        if (res.statusCode !== 200) {
          res.resume()
          return reject(new UpdateError(`HTTP ${res.statusCode}`))
        }
        resolve(res)
      }
    )
    req.on('error', (e) => reject(signal.aborted ? new UpdateError('已取消') : e))
    req.setTimeout(30000, () => req.destroy(new UpdateError('连接超时')))
    signal.addEventListener('abort', () => req.destroy(new UpdateError('已取消')), { once: true })
  })
}

export async function fetchText(url: string): Promise<string> {
  const ac = new AbortController()
  const res = await request(url, ac.signal)
  const chunks: Buffer[] = []
  for await (const c of res) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

// 更新服务器地址（设置里的自定义地址，空 = 包内 update-server.json 的默认地址）。
// 远端包安装器（remote.ts）与自更新共用同一地址。
export function updateBaseUrl(): string {
  return resolveBaseUrl()
}

// 整个下到内存并校验 sha256（远端包：百 MB 级 tar.gz，由 cc2desk 下完再推给远端，
// 所以不落盘）。任何一处不对抛 UpdateError。
export async function fetchVerified(
  url: string,
  size: number,
  sha256: string,
  label: string,
  onBytes?: (n: number) => void
): Promise<Buffer> {
  const ac = new AbortController()
  const res = await request(url, ac.signal)
  const chunks: Buffer[] = []
  const h = crypto.createHash('sha256')
  let n = 0
  for await (const c of res) {
    const b = c as Buffer
    h.update(b)
    chunks.push(b)
    n += b.length
    onBytes?.(n)
  }
  const buf = Buffer.concat(chunks)
  if (buf.length !== size || h.digest('hex') !== sha256) throw new UpdateError(`远端包校验失败：${label}`)
  return buf
}

// 下载一个文件到暂存区（流式解压 + sha256 校验）。
async function fetchToFile(f: ManifestFile, url: string, signal: AbortSignal, onBytes: (n: number) => void): Promise<void> {
  const res = await request(url, signal)
  const dest = stagedPath(f)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const tmp = dest + '.part'
  const h = crypto.createHash('sha256')
  let n = 0
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      h.update(chunk)
      n += chunk.length
      onBytes(n)
      cb(null, chunk)
    }
  })
  try {
    // 注意：counter 只能接一次（曾经写成 gz/非 gz 两个分支都传 counter → 自己接自己，两块后卡死）
    const ws = fs.createWriteStream(tmp)
    const streams: (NodeJS.ReadableStream | NodeJS.WritableStream)[] = f.gz ? [res, zlib.createGunzip(), counter, ws] : [res, counter, ws]
    await pipeline(streams, { signal })
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {}
    throw e
  }
  if (h.digest('hex') !== f.sha256) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {}
    throw new UpdateError(`文件校验失败：${f.path}`)
  }
  fs.renameSync(tmp, dest)
}

// ---------------------------------------------------------------- 进程探测
// 本安装目录下"别的实例"个数。Electron 的 GPU/渲染/工具进程也是同一个 exe，所以：
// 先收齐本目录下所有同名进程（pid → 父 pid），再只数"父进程不是这些进程之一"的，即各实例的主进程。
function listOthers(): Promise<number> {
  const name = path.basename(exePath, '.exe').replace(/[^A-Za-z0-9_.-]/g, '')
  const ps =
    `Get-CimInstance Win32_Process -Filter "Name='${name}.exe'" | ` +
    `ForEach-Object { $_.ProcessId.ToString() + '|' + $_.ParentProcessId + '|' + $_.ExecutablePath }`
  const exe = exePath.toLowerCase()
  const prefix = installDir.toLowerCase() + path.sep
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', ps],
      { windowsHide: true, timeout: 30000 },
      (err, stdout) => {
        if (err) return resolve(0)
        const procs = new Map<number, number>()
        for (const line of stdout.split(/\r?\n/)) {
          const c = line.split('|')
          if (c.length < 3) continue
          const pid = Number(c[0])
          const ppid = Number(c[1])
          const p = c[2].trim().toLowerCase()
          if (pid > 0 && (p === exe || p.startsWith(prefix))) procs.set(pid, ppid)
        }
        let n = 0
        for (const [pid] of procs) {
          if (pid === process.pid) continue
          // 父进程不在集合里（不是另一个 cc2desk.exe 起的）→ 它是一个实例的主进程
          if (!procs.has(procs.get(pid)!)) n++
        }
        resolve(n)
      }
    )
  })
}

let othersAt = 0
let othersBusy = false
async function refreshOthers(): Promise<void> {
  // CIM 查询要几百毫秒；UI 轮询 update:get 时别每次都查
  if (!enabled || othersBusy || Date.now() - othersAt < 5000) return
  othersBusy = true
  othersAt = Date.now()
  try {
    others = await listOthers()
  } finally {
    othersBusy = false
  }
}

// ---------------------------------------------------------------- 检查
export async function check(): Promise<UpdateState> {
  if (!enabled || busy) return view()
  busy = true
  const prevPhase = persisted.phase
  try {
    set({ phase: 'checking', error: null })
    const base = resolveBaseUrl()
    if (!base) throw new UpdateError('未配置更新服务器地址（设置 → 更新）')
    const text = await fetchText(`${base}/channels/${channel()}.json?t=${Date.now()}`)
    const m = parseChannel(text, UPDATE_PUBKEY_SPKI_B64)
    if (m.platform !== UPDATE_PLATFORM) throw new UpdateError(`服务器上的包是 ${m.platform}，与本机 ${UPDATE_PLATFORM} 不符`)
    const cur = app.getVersion()
    const checkedAt = Date.now()
    if (cmpVersion(m.version, cur) <= 0) {
      set({ phase: 'uptodate', version: cur, notes: null, checkedAt })
      return view()
    }
    // 在线更新的两个前提：清单的 updater 版本不高于本客户端；当前版本不低于清单的 minVersion
    if (m.minUpdater > UPDATER_VERSION || versionTooLow(m, cur)) {
      writeJson(targetFile, { manifest: m, replace: [], remove: [] } satisfies TargetFile)
      set({ phase: 'manual', version: m.version, notes: m.notes, checkedAt, error: null })
      return view()
    }
    // 已经 ready 的就是这一版且内容没变 → 不动
    const t = readJson<TargetFile | null>(targetFile, null)
    if (prevPhase === 'ready' && t && t.manifest.version === m.version && JSON.stringify(t.manifest.files) === JSON.stringify(m.files)) {
      set({ phase: 'ready', version: m.version, notes: m.notes, checkedAt })
      return view()
    }
    // 目标清单先落盘（download() 以它为准），replace/remove 等下载完再填
    writeJson(targetFile, { manifest: m, replace: [], remove: [] } satisfies TargetFile)
    // 估算增量规模（只读本地清单，不 hash 磁盘）
    const local = loadLocal()
    const plan = planFiles(m.files, local, () => false)
    const blocked = persisted.blocked === m.version
    set({
      phase: 'available',
      version: m.version,
      notes: m.notes,
      checkedAt,
      error: blocked ? `新版本 ${m.version} 上次启动失败已被回滚，不再自动更新；点"下载"可重试` : null,
      fileCount: plan.need.length,
      fileDone: 0,
      downloaded: 0,
      total: plan.bytes,
      removeCount: plan.remove.length
    })
    if (!blocked && getSettings().updateAutoDownload !== false) {
      busy = false
      await download()
    }
    return view()
  } catch (e) {
    set({ phase: prevPhase === 'checking' || prevPhase === 'downloading' ? 'idle' : prevPhase, error: errMsg(e) })
    return view()
  } finally {
    busy = false
  }
}

// ---------------------------------------------------------------- 下载
function acquireDlLock(): boolean {
  const l = readJson<{ pid?: number }>(dlLockFile, {})
  if (typeof l.pid === 'number' && l.pid !== process.pid && pidAlive(l.pid)) return false
  try {
    writeJson(dlLockFile, { pid: process.pid, ts: Date.now() })
  } catch {
    return false
  }
  dlOwner = true
  return true
}

function releaseDlLock(): void {
  if (!dlOwner) return
  dlOwner = false
  try {
    const l = readJson<{ pid?: number }>(dlLockFile, {})
    if (l.pid === process.pid) fs.rmSync(dlLockFile, { force: true })
  } catch {}
}

// manual=true：用户点的"下载"（解除被回滚版本的拉黑，重试一次）。
export async function download(manual = false): Promise<UpdateState> {
  if (!enabled || busy) return view()
  const t = readJson<TargetFile | null>(targetFile, null)
  if (!t) return check()
  busy = true
  try {
    if (persisted.phase === 'ready') return view()
    if (manual && persisted.blocked === t.manifest.version) set({ blocked: null })
    if (!acquireDlLock()) {
      // 另一个实例在下：不报错，进度从它的 state.json 读
      set({}, false)
      return view()
    }
    abort = new AbortController()
    const m = t.manifest
    set({ phase: 'downloading', error: null, version: m.version, notes: m.notes, fileDone: 0, downloaded: 0 })
    const base = resolveBaseUrl()
    const local = loadLocal() ?? (await hashLocal(m.files))
    let done = 0
    const staged = new Set<string>()
    for (const f of m.files) {
      if (await stagedOk(f)) staged.add(f.path)
    }
    const plan = planFiles(
      m.files,
      local,
      (f) => staged.has(f.path)
    )
    set({ fileCount: plan.need.length, total: plan.bytes, removeCount: plan.remove.length })
    const queue = [...plan.need]
    const got = new Map<string, number>() // path → 本次已下载字节（并发 worker 各记各的，不互相覆盖）
    let workerErr: unknown = null
    const worker = async (): Promise<void> => {
      for (;;) {
        if (workerErr || abort!.signal.aborted) return
        const f = queue.shift()
        if (!f) return
        let lastErr: unknown = null
        for (let attempt = 1; attempt <= RETRIES; attempt++) {
          if (abort!.signal.aborted) return
          try {
            await fetchToFile(f, fileUrl(base, m.version, f), abort!.signal, (n) => {
              got.set(f.path, n)
              set({ downloaded: sumGot(got) }, false)
            })
            got.set(f.path, f.size)
            lastErr = null
            break
          } catch (e) {
            lastErr = e
            if (abort!.signal.aborted) return
            await new Promise((r) => setTimeout(r, 500 * attempt))
          }
        }
        if (lastErr) {
          workerErr = lastErr
          return
        }
        done++
        set({ fileDone: done, downloaded: sumGot(got) })
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker))
    if (workerErr) throw workerErr
    if (abort.signal.aborted) {
      set({ phase: 'available', error: null })
      return view()
    }
    await finalizeReady(m, plan)
    return view()
  } catch (e) {
    const cancelled = abort?.signal.aborted
    set({ phase: 'available', error: cancelled ? null : errMsg(e) })
    return view()
  } finally {
    abort = null
    releaseDlLock()
    busy = false
  }
}

function sumGot(got: Map<string, number>): number {
  let sum = 0
  for (const v of got.values()) sum += v
  return sum
}

// 全部下载完：把"新本地清单"和"应用器"放进暂存区，写好 target.json，进入 ready。
async function finalizeReady(m: UpdateManifest, plan: UpdatePlan): Promise<void> {
  for (const p of plan.remove) if (!safeRelPath(p) || protectedPath(p)) throw new UpdateError(`清单含非法路径：${p}`)
  const replace = plan.need.map((f) => f.path)
  for (const p of replace) if (!safeRelPath(p) || protectedPath(p)) throw new UpdateError(`清单含非法路径：${p}`)
  // 目标清单本身（它不在自己的 files 里，所以单独进 replace 列表）
  const manifestRel = `resources/app/${MANIFEST_NAME}`
  const manifestStaged = stagedPath(manifestRel)
  fs.mkdirSync(path.dirname(manifestStaged), { recursive: true })
  fs.writeFileSync(
    manifestStaged,
    JSON.stringify({ format: m.format, product: 'cc2desk', version: m.version, platform: m.platform, files: m.files }, null, 1)
  )
  // 应用器：优先用 staged 的新版（这样应用器自身的 bug 也能靠正常更新修），没有就用当前版
  const stagedApplier = stagedPath(APPLY_SCRIPT_REL)
  const curApplier = path.join(installDir, ...APPLY_SCRIPT_REL.split('/'))
  const src = fs.existsSync(stagedApplier) ? stagedApplier : curApplier
  if (!fs.existsSync(src)) throw new UpdateError('找不到应用器脚本 apply.cjs')
  fs.copyFileSync(src, applyScript + '.tmp')
  fs.renameSync(applyScript + '.tmp', applyScript)
  writeJson(targetFile, { manifest: m, replace: [...replace, manifestRel], remove: plan.remove } satisfies TargetFile)
  set({ phase: 'ready', version: m.version, notes: m.notes, error: null, fileDone: persisted.fileCount, downloaded: persisted.total })
}

// ---------------------------------------------------------------- 应用
// detached 拉起应用器（cc2desk.exe 以 Node 模式跑 apply.cjs）。
// 返回 Promise：应用器进程确认启动（或 3s 超时）后 resolve——调用方若随后要退出本进程，必须等它，
// 否则主进程可能在子进程真正创建之前就退出了，应用器永远起不来。返回 null = 没有可应用的更新/启动失败。
function spawnHelper(relaunch: boolean): Promise<void> | null {
  if (!enabled) return null
  const t = readJson<TargetFile | null>(targetFile, null)
  // 被回滚过的版本不自动应用（只有用户手动重新下载过才会清掉拉黑）
  if (!t || t.manifest.version === persisted.blocked || !t.replace.length) return null
  let started: (() => void) | null = null
  const settled = new Promise<void>((resolve) => {
    started = resolve
    setTimeout(resolve, 3000) // 不能 unref（见 index.ts 看门狗的说明）：否则 spawn 事件丢了时应用会卡在退出
  })
  try {
    writeJson(jobFile, { installDir, exePath, relaunch, version: t.manifest.version })
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    const child = spawn(exePath, [applyScript, installDir], { detached: true, stdio: 'ignore', env, windowsHide: true })
    child.once('spawn', () => started?.())
    child.once('error', () => started?.())
    child.unref()
    set({ phase: 'applying', relaunch })
    return settled
  } catch (e) {
    set({ error: '启动应用器失败：' + errMsg(e) })
    return null
  }
}

function launchHelper(relaunch: boolean): void {
  void spawnHelper(relaunch)
}

// 用户点"重启以更新"：标记 relaunch，走正常退出（经过运行中会话的确认）。
export function install(): UpdateState {
  if (!enabled || persisted.phase !== 'ready') return view()
  persisted.relaunch = true
  save()
  setImmediate(() => app.quit())
  return view()
}

// before-quit 被取消（用户在"有会话在运行"对话框点了取消）→ 撤销 relaunch 标记。
export function cancelInstall(): void {
  if (enabled && persisted.relaunch) set({ relaunch: false })
}

// will-quit：有就绪的更新就 detached 拉起应用器。relaunch = 用户点了"重启以更新"
// （应用器替换完会把新版窗口拉起来）；否则只是退出时顺手更新（隐藏验证，不弹窗）。
// 返回 Promise = 调用方应 preventDefault，等它 resolve 后再 app.exit。
export function onWillQuit(): Promise<void> | null {
  if (!enabled) return null
  if (abort) abort.abort()
  releaseDlLock()
  if (persisted.phase !== 'ready') return null
  return spawnHelper(persisted.relaunch === true)
}

// 启动时：有就绪的更新且本目录没有别的实例 → 拉起应用器（relaunch=true，它会把新版窗口拉起来）然后自己退出。
// 返回 true 表示本实例应当退出。
export async function startupApply(): Promise<boolean> {
  if (!enabled || persisted.phase !== 'ready') return false
  await refreshOthers()
  if (others > 0) return false
  return spawnHelper(true) !== null
}

// 应用器拉起的验证实例：新版加载成功后调它写 marker，并把内存态置为 done。
let verifyMarker: string | null = null
export function setVerifyMarker(file: string): void {
  verifyMarker = file
}

export function verifyMarkerWritten(): void {
  if (!verifyMarker) return
  try {
    fs.writeFileSync(verifyMarker, String(process.pid))
  } catch {}
  verifyMarker = null
  if (enabled) persisted = { ...freshPersisted(), phase: 'done', version: app.getVersion(), checkedAt: Date.now() }
  if (onState) {
    try {
      onState(view())
    } catch {}
    // 应用器还在收尾（清 old/、写 done）。磁盘状态一变就把最终结果推给 UI。
    // done 是应用器写的一次性结果：推给这次启动的 UI 后就从磁盘上消费掉，
    // 否则（relaunch 路径下这个实例就是以后的正式实例）下次启动还会再提示一遍。
    const t0 = Date.now()
    const poll = (): void => {
      const v = view()
      if (v.phase === 'applying' && Date.now() - t0 < 30000) {
        setTimeout(poll, 400)
        return
      }
      try {
        onState?.(v)
      } catch {}
      if (v.phase === 'done') set({ phase: 'idle' })
    }
    setTimeout(poll, 600)
  }
}

// renderer 已挂载（发来 update:get）：验证模式下这就是"新版能跑"的信号。
export function markRendererAlive(): void {
  if (verifyMarker) verifyMarkerWritten()
}

export function inVerifyMode(): boolean {
  return verifyMarker !== null
}

// 启动后延迟的自动检查（≤ 24h 一次）。
// delay 缺省 = 启动后 15s；服务器/通道刚被改过时传 0 立即查。
export function scheduleAutoCheck(delay = AUTO_CHECK_DELAY): void {
  if (!enabled) return
  if (getSettings().updateAutoCheck === false) return
  if (busyPhase(persisted.phase)) return
  void refreshOthers()
  if (others > 0) return // 多实例：只让一个去查（避免同时抢下载锁）
  const last = persisted.checkedAt || 0
  if (Date.now() - last < AUTO_CHECK_INTERVAL) return
  setTimeout(() => {
    void check()
  }, delay)
}

// 设置变化后调用。服务器地址/通道换了 → 旧结论作废，回到 idle 并立刻重新检查
// （autoCheck 开着才查；关着就等用户手动）。只开了自动检查 → 排一次延迟检查。
export function onSettingsChanged(serverChanged: boolean): void {
  if (!enabled) return
  if (!serverChanged) return scheduleAutoCheck()
  if (busy || busyPhase(persisted.phase)) return
  set({ phase: 'idle', version: null, notes: null, error: null, fileCount: 0, fileDone: 0, downloaded: 0, total: 0, removeCount: 0 })
  scheduleAutoCheck(0)
}

function busyPhase(p: UpdatePhase): boolean {
  return p === 'ready' || p === 'downloading' || p === 'applying'
}
