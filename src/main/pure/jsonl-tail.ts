// 会话 jsonl 的按需读取：从文件尾往前读到够数为止、按字节偏移增量续读、分片让出事件循环。
// 背景：readHistory 为了渲染最近 100 条，以前把整个文件读成字符串逐行解析——几百 MB 的
// 会话要 2 秒以上，而且在主进程/daemon 线程上不让出。这里提供：
//   - scanBack：从尾部按块往前扫，收够 want 条消息、再往前遇到一条 result（指标状态的锚点）即停
//   - scanForward：按块流式扫一段字节范围，每块之间 setImmediate 让出（不全量驻留内存）
//   - readHistoryTail：带缓存的「最近 N 条」读取（文件只增长时只解析新增的字节）
//   - readHistoryOmitted：更早部分还有多少条（后台数，数完才返回）
//   - scanUserInputs：某个文件里用户亲手输入的内容（↑ 历史），同样按偏移增量
// 主进程与远端 daemon 共用（同 readHistory）。
//
// 主链过滤：jsonl 里 /rewind（原地回退）之后旧尾巴留在文件里成为废弃分支，CLI 重试也会留下
// 死端条目（同一父节点的两个子节点）。scanBack 从尾部沿 parentUuid 回溯，只保留主链上的条目；
// compact_boundary 的 parentUuid 为 null，内容从 logicalParentUuid 接着走。已知不过滤的地方：
// 「更早的 N 条」横幅计数（startCounting，线性数，分支时偏大）、↑ 历史（scanUserInputs）、
// 线性续读region 内部的死端（extendTail 只核对与旧链尾的衔接，分支衔接 → 整份重扫）。

import { promises as fs } from 'fs'
import type { FileHandle } from 'fs/promises'
import { createReadStream } from 'fs'
import type { ChatMessage } from '../../shared/types'
import { parseEvent, computeTurnMetrics, typedUserInput } from './parse'

const CHUNK = 2 * 1024 * 1024
const EMPTY: Buffer = Buffer.alloc(0)

// 每轮指标后处理状态：usage 单轮直用；duration_api_ms 跨轮累计 → 记上次值做差
export interface MetricsState {
  prevApiMs?: number
  retryCount: number
}

// 逐条事件喂给消息列表。readHistory 的全量路径与尾部路径都走这里，保证输出一致。
export function feedEvent(msgs: ChatMessage[], ev: any, st: MetricsState): void {
  if (!ev || typeof ev !== 'object') return
  const before = msgs.length
  msgs.push(...parseEvent(ev))
  if (ev.type === 'system' && ev.subtype === 'api_retry') st.retryCount++
  if (ev.type === 'result') {
    if (ev.usage) {
      const m = computeTurnMetrics(ev, st.retryCount, st.prevApiMs)
      // parseEvent 对 result 恒返回 1 条，metrics 挂到它上面
      if (m && msgs.length > before) msgs[msgs.length - 1].metrics = m
    }
    if (typeof ev.duration_api_ms === 'number') st.prevApiMs = ev.duration_api_ms
    st.retryCount = 0
  }
}

async function readAt(fh: FileHandle, start: number, end: number): Promise<Buffer> {
  const b = Buffer.allocUnsafe(Math.max(0, end - start))
  let got = 0
  while (got < b.length) {
    const r = await fh.read(b, got, b.length - got, start + got)
    if (r.bytesRead === 0) break // 文件在读的途中被截短
    got += r.bytesRead
  }
  return got === b.length ? b : b.subarray(0, got)
}

function parseLine(s: string): any {
  if (!s.trim()) return undefined
  try {
    return JSON.parse(s)
  } catch {
    return undefined // 写了一半的行 / 坏行：跳过
  }
}

// 最后一个换行符之后、还没换行的那一段的终点。正在写的文件，末尾可能是一行没写完的半截，不读它；
// 但会话停在最后一行时 CLI 不一定补换行符——那段本身已经是完整 JSON 就算写完了（否则最后一条消息丢掉）。
// 一个 JSON 对象被截断后凑巧还能解析，只可能截在最外层的右花括号上，也就是正好写完。
async function lineDone(fh: FileHandle, from: number, size: number): Promise<number> {
  if (from >= size) return from
  const b = await readAt(fh, from, size)
  return parseLine(b.toString('utf8')) === undefined ? from : size
}

// 文件里「最后一个完整行」之后的位置。
async function completeEnd(fh: FileHandle, size: number): Promise<number> {
  let n = Math.min(size, 4096)
  while (n > 0) {
    const b = await readAt(fh, size - n, size)
    const i = b.lastIndexOf(10)
    if (i >= 0) return lineDone(fh, size - (b.length - 1 - i), size)
    if (b.length >= size) return size // 整个文件一行且没有换行符（是否完整由 JSON.parse 判断）
    n = Math.min(size, n * 8)
  }
  return size
}

// end 之前 64 字节的指纹：缓存项续读之前核对，文件被整体替换/截短重写时对不上 → 重扫
async function sigAt(file: string, end: number): Promise<string> {
  if (end <= 0) return ''
  const fh = await fs.open(file, 'r')
  try {
    return (await readAt(fh, Math.max(0, end - 64), end)).toString('hex')
  } finally {
    await fh.close()
  }
}

interface ScanBack {
  evs: any[] // 窗口内的事件，旧 → 新
  st: MetricsState // 窗口起点处的指标状态
  start: number // 窗口第一个字节的下标
  end: number // 本次读到的文件末尾（最后一个换行符之后）
  complete: boolean // true = 读到了文件头（evs 就是整个文件，没有更早的消息）
  win: number // 窗口第一个字节的下标。win > start 时，[start, win) 里的行不在窗口里也不在 start 之前，要另外数
  tip?: string // 文件尾的主链叶子（最后一条带 uuid 的非 sidechain 条目的 uuid）；extendTail 核对续读衔接用
}

// 主链回溯用的父指针：compact_boundary 的 parentUuid 为 null，内容从 logicalParentUuid 接着走
function chainParent(ev: any): string | null {
  if (typeof ev.parentUuid === 'string') return ev.parentUuid
  if (typeof ev.logicalParentUuid === 'string') return ev.logicalParentUuid
  return null
}

// 参与主链过滤的条目：带 uuid 且不是 sidechain（sidechain / 无 uuid 的行照原样通过，行为不变）
export function chainNode(ev: any): boolean {
  return typeof ev.uuid === 'string' && ev.isSidechain !== true
}

// 会话文件里只有两类行影响窗口内的每轮指标：result（上次 API 累计耗时）和 system/api_retry（重试计数）。
const RESULT_MARK = '"type":"result"'
const RETRY_MARK = '"subtype":"api_retry"'
const STATE_CHUNK = 16 * 1024 * 1024
const LOOKBACK = 32 * 1024 * 1024

async function scanBack(fh: FileHandle, size: number, want: number): Promise<ScanBack> {
  const evs: any[] = [] // 新 → 旧，最后反转
  let count = 0
  let prevApiMs: number | undefined
  let retryCount = 0
  // window = 收窗口里的行（逐行解析）；state = 窗口收够了，再往前的行只要不带 result/api_retry
  // 标记就不看（这些文件里根本没有 result 行，逐行解析会变成读全文）
  let mode: 'window' | 'state' = 'window'
  let start = 0
  let found = false
  let anchored = false // 窗口之前的锚点 result 已找到（start 已定，后面只可能再补 prevApiMs）
  let straddle = false // 只找标记的模式下，跨过窗口起点的那一行还没划归「更早」
  let winStart = -1 // 窗口第一个字节的下标（还没离开窗口模式时未定）
  // 主链过滤（只在窗口模式下做；state 模式窗口已收够，只剩指标锚点/重试计数，不影响显示）：
  // 从尾部往前，第一条带 uuid 的条目就是叶子；cursor = 它（及后续命中条目）的父指针。
  // uuid ≠ cursor 的条目是废弃分支（/rewind 留下的旧尾巴、重试死端），不进窗口也不计数。
  let cursor: string | null | undefined // undefined = 还没见到叶子；null = 已到根
  let tip: string | undefined
  let pos = await completeEnd(fh, size)
  const end = pos
  const last = Buffer.alloc(1)
  await fh.read(last, 0, 1, Math.max(0, size - 1))
  let open = end === size && last[0] !== 10 // 读到的最后一行后面没有换行符（但内容完整）
  // carry = 更靠后的那一行落在更早字节里的后半截（下一块读出来后拼在块尾）
  let carry: Buffer = EMPTY

  const visit = (lb: Buffer, after: number): boolean => {
    if (mode === 'state') {
      if (lb.indexOf(RESULT_MARK) < 0) {
        // 锚点之前（更早）的重试不属于窗口里的这一轮，不数
        if (anchored || lb.indexOf(RETRY_MARK) < 0) return false
        const ev = parseLine(lb.toString('utf8'))
        if (ev?.type === 'system' && ev.subtype === 'api_retry') retryCount++
        return false
      }
    }
    const ev = parseLine(lb.toString('utf8'))
    if (ev === undefined) return false
    // 主链过滤（见上）。parentUuid 字段整个缺失的防御性重置（真实文件里不会出现）
    if (mode === 'window' && chainNode(ev)) {
      if (ev.parentUuid === undefined && ev.logicalParentUuid === undefined) cursor = undefined
      else if (cursor === undefined) {
        cursor = chainParent(ev)
        tip = ev.uuid
      } else if (cursor !== null && ev.uuid === cursor) cursor = chainParent(ev)
      else return false // uuid ≠ cursor（或已到根）：废弃分支，丢弃
    }
    // 窗口：至少要有最新的一行；收够之后遇到的第一个 result 就是锚点（它自己和更早的都算「更早的消息」）
    if (mode === 'window' && !(evs.length > 0 && count >= want && ev?.type === 'result')) {
      evs.push(ev)
      count += parseEvent(ev).length
      return false
    }
    if (ev?.type !== 'result') return false
    const d = typeof ev.duration_api_ms === 'number' ? ev.duration_api_ms : undefined
    if (!anchored) {
      // 窗口之前最近的一条 result = 锚点。之后更早的行只有带 result / api_retry 标记的才需要看
      anchored = true
      mode = 'state'
      start = after
      if (winStart < 0) winStart = after // 在窗口模式里碰到锚点：更新的行都已收进窗口，没有夹在中间的
      if (d === undefined) return false // 它不带累计 API 耗时：沿用再往前一条带的（与全量解析一致）
    } else if (d === undefined) return false
    prevApiMs = d
    found = true
    return true
  }

  while (pos > 0) {
    // 只找标记时最多往回看 LOOKBACK 字节：再往前的 result/api_retry 属于更早的轮次，
    // 不去读全文（几百 MB 的会话为此要读一遍）
    const floor = mode === 'state' ? Math.max(0, end - LOOKBACK) : 0
    if (pos <= floor) break
    const cs = Math.max(floor, pos - (mode === 'state' ? STATE_CHUNK : CHUNK))
    const raw = await readAt(fh, cs, pos)
    if (raw.length === 0) break
    const buf = carry.length ? Buffer.concat([raw, carry]) : raw
    const first = buf.indexOf(10)
    if (cs > 0 && first < 0) {
      // 整块是同一行的后半截（超长的工具输出）→ 再往前读
      carry = buf
      pos = cs
      continue
    }
    // 窗口收够了、这一块还没碰到 result：从这块的下一块起只找标记
    if (mode === 'window' && count >= want && cs > 0) {
      mode = 'state'
      start = pos // 窗口从上一块的末尾开始（上一块里多收的行算窗口内，裁掉时记进 cut）
      winStart = pos
      // 块头半行（carry）是更早一行的后半截：那一行不进窗口，要在只找标记的第一块里
      // 把它划给「更早」（它就在这一块里、以最后一个换行符结束），否则横幅数字会少算
      straddle = carry.length > 0
    }
    const marked = buf.indexOf(RESULT_MARK) >= 0 || buf.indexOf(RETRY_MARK) >= 0
    if (mode === 'state' && !marked && !straddle) {
      // 整块没有标记（carry 里的字节在它原来那块里已经查过）→ 不用切行。
      // 还有跨块行没划归时不跳过：标记可能正好被块边界切开，两半各查一遍都查不到，得整行看一次
      carry = first >= 0 ? buf.subarray(0, first + 1) : EMPTY
      pos = cs
      continue
    }
    const bounds: number[] = []
    for (let i = first; i >= 0; i = buf.indexOf(10, i + 1)) bounds.push(i)
    let stopped = false
    let openDone = false
    if (open) {
      // 最后一行后面没有换行符（但内容完整）：它不以换行符结束，下面按换行符切行的循环碰不到它。
      // 它是最新的一行，要先于其余各行访问
      open = false
      const a = first >= 0 ? buf.lastIndexOf(10) + 1 : 0
      if (buf.length > a) {
        openDone = true
        stopped = visit(buf.subarray(a), cs + buf.length)
      }
    }
    // 从新到旧：每个换行符结束一行
    for (let k = bounds.length - 1; k >= 0 && !stopped; k--) {
      if (k === 0 && cs > 0) break // 块头是半行 → 留给下一轮
      const a = k === 0 ? 0 : bounds[k - 1] + 1
      const b = bounds[k]
      if (b > a) stopped = visit(buf.subarray(a, b), cs + b + 1)
      if (mode === 'state' && !marked && k === bounds.length - 1) break // 块里没标记：只看最新那行（跨块行）就够
    }
    if (stopped) break
    if (straddle) {
      start = cs + (bounds.length ? bounds[bounds.length - 1] : buf.length) + 1
      winStart = start
      straddle = false
    }
    if (cs === 0) {
      // 整个文件一行且没有换行符（上面没通过 open 访问过）
      if (bounds.length === 0 && buf.length && !openDone) visit(buf, buf.length)
      break
    }
    carry = first >= 0 ? buf.subarray(0, first + 1) : EMPTY
    pos = cs
  }
  // 没找到锚点（整个文件没收够）→ 整个文件就是窗口，没有更早的消息。
  // 找到锚点后读到文件头不算：窗口起点仍是 start，更早的部分另有其数
  const whole = pos === 0 && !anchored && mode === 'window'
  if (whole) start = 0
  evs.reverse()
  // 没找到锚点：窗口之前全是「更早的消息」，从窗口起点数起
  const win = anchored ? winStart : start
  return { evs, st: { prevApiMs, retryCount }, start, end, complete: whole, win: Math.max(win, start), tip }
}

// 流式扫 [start, end)，逐行回调（只给以换行符结束的完整行；off = 该行首字节下标）。
// 每处理完一块 setImmediate 让出一次：几百 MB 的文件不再把主进程/daemon 卡住几秒。
// 返回实际读到的末尾（最后一个换行符之后；末尾没写完的半行留到下次，见 lineDone）。
export function scanForward(
  file: string,
  start: number,
  end: number,
  onLine: (line: string, off: number) => void
): Promise<number> {
  return new Promise((resolve, reject) => {
    if (end <= start) return resolve(start)
    const rs = createReadStream(file, { start, end: end - 1, highWaterMark: 1 << 20 })
    let carry: Buffer = EMPTY
    let done = start
    rs.on('data', (chunkRaw) => {
      const chunk = chunkRaw as Buffer
      const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk
      const base = start + rs.bytesRead - buf.length // buf[0] 的绝对下标
      const last = buf.lastIndexOf(10)
      if (last >= 0) {
        let s = 0
        for (;;) {
          const j = buf.indexOf(10, s)
          if (j < 0 || j > last) break
          if (j > s) onLine(buf.toString('utf8', s, j), base + s)
          s = j + 1
        }
        done = base + last + 1
        carry = buf.subarray(last + 1)
      } else {
        carry = buf
      }
      rs.pause()
      setImmediate(() => rs.resume())
    })
    rs.on('end', () => {
      // 末尾没换行符的那一段：已经是完整的一行就算读到了（见 lineDone）
      const size = start + rs.bytesRead
      if (done >= size) return resolve(done)
      fs.open(file, 'r')
        .then(async (fh) => {
          try {
            resolve(await lineDone(fh, done, size))
          } finally {
            await fh.close()
          }
        })
        .catch(() => resolve(done))
    })
    rs.on('error', reject)
  })
}

// 全量路径（readHistory 不带 tail，外部接口用）的主链过滤：先正向收全部链上候选条目
// （uuid + 父指针，不解析消息体），再从尾往回走一遍主链，得出该保留的 uuid 集合。
// 注意：不走 scanBack 里 parentUuid 字段缺失的防御分支（那个场景下这里会把更早的当废弃丢掉，
// 真实文件里不会出现）。
export async function mainChainUuids(file: string, end: number): Promise<Set<string>> {
  const nodes: { uuid: string; parent: string | null }[] = []
  await scanForward(file, 0, end, (line) => {
    if (line.indexOf('"uuid"') < 0) return
    let ev: any
    try {
      ev = JSON.parse(line)
    } catch {
      return
    }
    if (chainNode(ev)) nodes.push({ uuid: ev.uuid, parent: chainParent(ev) })
  })
  const keep = new Set<string>()
  let cursor: string | null | undefined
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i]
    if (cursor === undefined) {
      keep.add(n.uuid)
      cursor = n.parent
    } else if (cursor !== null && n.uuid === cursor) {
      keep.add(n.uuid)
      cursor = n.parent
    }
  }
  return keep
}

// ---- 按文件缓存的公共部分 ----
// 缓存项记着「解析到哪个字节」（end）；文件只往后长时从 end 续读，不重扫。
interface Base {
  ino: number
  end: number
  sig: string
}

// 取某个文件可用的缓存项：没有 → first()；有 → 文件没换过且没变短就用，长了先 ext() 续读。
// 返回后调用方把项放回 cache（LRU）。读不到文件 → undefined。
async function syncTail<B extends Base>(
  file: string,
  cache: Map<string, B>,
  max: number,
  first: () => Promise<B>,
  ext: (e: B, size: number) => Promise<void>
): Promise<B | undefined> {
  for (;;) {
    let st
    try {
      st = await fs.stat(file)
    } catch {
      cache.delete(file)
      return undefined
    }
    let e = cache.get(file)
    if (e) {
      cache.delete(file)
      if (st.ino !== e.ino || st.size < e.end) {
        e = undefined // 换了文件 / 被截短
      } else {
        // 用缓存前核对 end 处的字节还是上次读到的那些（原地重写过就重扫，长度恰好相同也不放过）
        let same = false
        try {
          same = (await sigAt(file, e.end)) === e.sig
        } catch {
          same = false
        }
        if (!same) e = undefined
        else if (st.size > e.end) await ext(e, st.size)
      }
    }
    if (!e) e = await first()
    cache.set(file, e)
    touch(cache, max)
    return e
  }
}

function touch(map: Map<string, unknown>, max: number): void {
  while (map.size > max) map.delete(map.keys().next().value as string)
}

// ---- 最近 N 条消息 ----

interface TailEntry extends Base {
  file: string
  tail: number
  msgs: ChatMessage[]
  st: MetricsState
  older: number | null // 窗口之外更早的消息数；null = 还没数出来
  counting: Promise<void> | null
  countEnd: number // 更早部分的字节范围 [0, countEnd)
  gapEnd: number // 窗口前、锚点之后夹着的行 [countEnd, gapEnd)：不在窗口里，也算没显示的消息
  cut: number // 窗口向前滑动时被裁掉的消息数
  tip?: string // 已解析部分的主链叶子（最后一条带 uuid 的非 sidechain 条目）；续读时核对衔接
}

const tailCache = new Map<string, TailEntry>()
const tailScanning = new Map<string, Promise<TailEntry>>()
const TAIL_CACHE_MAX = 16
// 更早部分不超过这么多字节时直接数完再返回（几十毫秒），横幅上的数字不用等
const INLINE_COUNT_BYTES = 8 * 1024 * 1024

function trimTail(e: TailEntry): void {
  if (e.msgs.length > e.tail) {
    e.cut += e.msgs.length - e.tail
    e.msgs = e.msgs.slice(-e.tail)
  }
}

function startCounting(e: TailEntry): void {
  if (e.older !== null || e.counting) return
  const count = (a: number, b: number, n: number) =>
    scanForward(e.file, a, b, (line) => {
      const ev = parseLine(line)
      if (ev !== undefined) n += parseEvent(ev).length
    }).then(() => n)
  e.counting = count(0, e.countEnd, 0)
    .then((n) => (e.gapEnd > e.countEnd ? count(e.countEnd, e.gapEnd, n) : n))
    .then(
      (n) => {
        e.older = n
      },
      () => {
        e.counting = null // 数失败：下次再取时重试
      }
    )
}

function scanTail(file: string, tail: number): Promise<TailEntry> {
  let p = tailScanning.get(file)
  if (p) return p
  p = (async () => {
    const fh = await fs.open(file, 'r')
    try {
      const st = await fh.stat()
      const sb = await scanBack(fh, st.size, tail)
      const msgs: ChatMessage[] = []
      for (const ev of sb.evs) feedEvent(msgs, ev, sb.st)
      const e: TailEntry = {
        file,
        ino: st.ino,
        end: sb.end,
        sig: sb.end > 0 ? (await readAt(fh, Math.max(0, sb.end - 64), sb.end)).toString('hex') : '',
        tail,
        msgs,
        st: sb.st,
        older: sb.complete ? 0 : null,
        counting: null,
        countEnd: sb.start,
        gapEnd: sb.win,
        cut: 0,
        tip: sb.tip
      }
      trimTail(e)
      return e
    } finally {
      await fh.close()
    }
  })()
  const clear = () => tailScanning.delete(file)
  p.then(clear, clear)
  tailScanning.set(file, p)
  return p
}

async function extendTail(e: TailEntry, size: number): Promise<void> {
  let pending: any[] = []
  const apply = () => {
    for (const ev of pending) feedEvent(e.msgs, ev, e.st)
    pending = []
    trimTail(e)
  }
  // 原地 /rewind 之后 CLI 从回退点继续写：新区域第一条带 uuid 的条目的父指针 ≠ 旧主链尾（tip）→
  // 是分支，不是续读。已喂进 msgs 的部分作废，抛错让调用方清缓存整份重扫（scanBack 会过滤掉废弃分支）。
  let branch = false
  let lastUuid: string | undefined
  const end = await scanForward(e.file, e.end, size, (line) => {
    const ev = parseLine(line)
    if (ev === undefined) return
    if (chainNode(ev)) {
      if (!branch && e.tip !== undefined && lastUuid === undefined) {
        // 区域里第一条链上条目：核对是否接在旧链尾之后（parentUuid 可能是 null=回到根，同样算分支）
        if (chainParent(ev) !== e.tip) branch = true
      }
      if (!branch) lastUuid = ev.uuid
    }
    if (branch) return // 已经判分支：不再喂（msgs 反正要作废），少解析点
    pending.push(ev)
    if (pending.length >= 64) apply()
  })
  if (branch) throw new Error('rewind-branch')
  apply()
  e.end = end
  if (lastUuid !== undefined) e.tip = lastUuid
  e.sig = await sigAt(e.file, e.end)
}

// 最近 tail 条消息（更早的还有时顶部带一条「更早的 N 条」横幅，kind:'system'）。
// lazyTotal：更早部分的条数还没数出来时先返回，横幅 text 留空，随后用 readHistoryOmitted 取；
// 否则等数出来。更早部分不大时总是等（见 INLINE_COUNT_BYTES）。
export async function readHistoryTail(file: string, tail: number, lazyTotal: boolean): Promise<ChatMessage[]> {
  let e: TailEntry | undefined
  try {
    e = await syncTail(
      file,
      tailCache,
      TAIL_CACHE_MAX,
      () => scanTail(file, tail),
      async (x, size) => {
        if (x.tail < tail) throw new Error('tail-rescan')
        await extendTail(x, size)
      }
    )
  } catch (err) {
    // tail-rescan：缓存里的条数不够；rewind-branch：原地回退后文件从回退点分支续写（见 extendTail）。
    // 都清掉缓存整份重扫一次（重扫后的项不会再触发这两个错）。
    if (err instanceof Error && (err.message === 'tail-rescan' || err.message === 'rewind-branch')) {
      tailCache.delete(file)
      return readHistoryTail(file, tail, lazyTotal)
    }
    return []
  }
  if (!e) return []
  if (e.tail < tail) {
    // 缓存里只有更少的条数：按新的 tail 重扫一次
    tailCache.delete(file)
    return readHistoryTail(file, tail, lazyTotal)
  }
  if (e.tail > tail) {
    // 缓存里的条数比这次要的多（点过「加载更早的消息」后切走再回来）：裁到这次的条数，
    // 裁掉的记进 cut（横幅数字 = 更早的 + 裁掉的，总数不变）。以前只有固定一个条数，走不到这里。
    e.tail = tail
    trimTail(e)
  }
  startCounting(e)
  let older = e.older
  if (older === null && (!lazyTotal || e.countEnd <= INLINE_COUNT_BYTES) && e.counting) {
    await e.counting
    older = e.older
  }
  if (older === null) return [{ id: '__history-omitted__', kind: 'system', text: '' }, ...e.msgs]
  const omitted = older + e.cut
  if (omitted <= 0) return [...e.msgs]
  return [{ id: '__history-omitted__', kind: 'system', text: String(omitted) }, ...e.msgs]
}

// 丢掉某文件的尾读缓存（下次读整份重扫，重扫会做主链过滤）。原地 /rewind 之后调用：
// 新进程续写的分支字节可能还没落盘，靠"分支续写检测"（extendTail）兜不住，这里主动作废。
export function resetHistoryTail(file: string): void {
  tailCache.delete(file)
}

// readHistoryTail 的横幅数字还没出来时用它取：数完才返回；没有更早的消息 → null。
export async function readHistoryOmitted(file: string): Promise<number | null> {
  const e = tailCache.get(file)
  if (!e) return null
  startCounting(e)
  if (e.older === null && e.counting) await e.counting
  const n = e.older === null ? null : e.older + e.cut
  return n && n > 0 ? n : null
}

// ---- ↑ 输入历史：某个文件里用户亲手输入的内容 ----

interface InputEntry extends Base {
  file: string
  items: { ts: number; text: string }[]
}

const inputCache = new Map<string, InputEntry>()
const INPUT_CACHE_MAX = 32
const USER_MARK = '"type":"user"'

async function scanInputs(file: string, start: number, end: number, items: { ts: number; text: string }[]): Promise<number> {
  return scanForward(file, start, end, (line) => {
    // 只有 user 事件可能是输入：先做个便宜的子串判断，绝大多数行不用 JSON.parse
    if (!line.includes(USER_MARK)) return
    const ev = parseLine(line)
    const text = ev === undefined ? undefined : typedUserInput(ev)
    if (text) items.push({ ts: Date.parse(ev.timestamp) || 0, text })
  })
}

// 返回 {ts, text}[]，按文件里的先后（旧 → 新）。调用方不要改返回的数组。
export async function scanUserInputs(file: string): Promise<{ ts: number; text: string }[]> {
  const e = await syncTail(
    file,
    inputCache,
    INPUT_CACHE_MAX,
    async () => {
      const st = await fs.stat(file)
      const items: { ts: number; text: string }[] = []
      const end = await scanInputs(file, 0, st.size, items)
      return { file, ino: st.ino, end, sig: await sigAt(file, end), items }
    },
    async (x, size) => {
      x.end = await scanInputs(file, x.end, size, x.items)
      x.sig = await sigAt(file, x.end)
    }
  ).catch(() => undefined)
  return e ? e.items : []
}
