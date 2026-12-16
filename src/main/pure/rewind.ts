// /rewind 的列表（读会话 jsonl，不经过 SDK）：用户亲手发过的每条消息一行，旧 → 新。
// 主进程（Windows）与远端 daemon 共用这一份（与 pure/parse.ts 同理，本地/远端解析永不漂移）。
//
// 只看「主链」：从文件里最后一条消息起沿 parentUuid 往回走到根（user / assistant / system /
// attachment 都算）。压缩之后的会话主链只占文件尾部，子代理的旁链、分叉掉的旧分支都不在主链上，
// 所以从文件尾往前按块读，读到根就停——不整文件解析（几百 MB 的会话打开 /rewind 不能卡住主进程）。
// 每块之间让出事件循环。
//
// 每行的改动统计 = 这条消息之后、下一条消息之前，那一轮里 Edit/Write 补丁的行数（+ / -）。
// 与终端一致：bash 里改的、用户手改的文件不在统计里，也不会被恢复。
import { promises as fs } from 'fs'
import type { RewindRow } from '../../shared/types'
import { typedUserInput } from './parse'

const CHUNK = 1024 * 1024
const UUID_MARK = '"uuid":"'
const UUID_RE = /"uuid":"([0-9a-fA-F-]{36})"/
const PARENT_RE = /"parentUuid":(?:"([0-9a-fA-F-]{36})"|null)/
const USER_MARK = '"type":"user"'
const PATCH_MARK = '"structuredPatch":'
const TOOL_RESULT_MARK = '"type":"tool_result"'
const SIDECHAIN_MARK = '"isSidechain":true'
const MESSAGE_MARK = '"message":'
// cc2desk 起会话时推的 /model（只为触发 init）：不是用户发的，不列出来
const HIDDEN = new Set(['/model'])

interface Stats {
  files: Set<string>
  // 这条链上最早出现的改动文件（按时间顺序；链上的节点是按文件倒序读进来的，所以只在空时才记）
  first?: string
  ins: number
  del: number
}
interface Node {
  uuid: string
  parent: string | null
  // 用户亲手发的消息（含斜杠命令）：它是一次分叉点。undefined = 不是
  text?: string
  ts?: number
  // 这一条上记录的文件改动（工具结果条目的 toolUseResult）
  stats?: Stats
}

function addPatch(tur: unknown, st: Stats): void {
  if (!tur || typeof tur !== 'object') return
  const t = tur as { filePath?: unknown; structuredPatch?: unknown; type?: unknown; content?: unknown }
  if (typeof t.filePath !== 'string' || !t.filePath || !Array.isArray(t.structuredPatch)) return
  let ins = 0
  let del = 0
  if (t.structuredPatch.length === 0 && t.type === 'create' && typeof t.content === 'string') {
    // 新建文件（Write）：structuredPatch 是空的，整份内容都算新增
    ins = t.content.split('\n').length - (t.content.endsWith('\n') ? 1 : 0)
  }
  for (const h of t.structuredPatch) {
    const ls = (h as { lines?: unknown } | null)?.lines
    if (!Array.isArray(ls)) continue
    for (const l of ls) {
      if (typeof l !== 'string' || l.length < 2) continue
      if (l[0] === '+') ins++
      else if (l[0] === '-') del++
    }
  }
  if (!ins && !del) return
  st.files.add(t.filePath)
  if (!st.first) st.first = t.filePath
  st.ins += ins
  st.del += del
}

// 读会话 jsonl 的主链，新 → 旧（叶子在前）。complete = 走到了根（parentUuid 为 null 的那条）。
export async function readRewindChain(file: string): Promise<{ nodes: Node[]; complete: boolean }> {
  let size: number
  try {
    size = (await fs.stat(file)).size
  } catch {
    return { nodes: [], complete: false }
  }
  const map = new Map<string, Node>()
  let leaf: Node | undefined
  const onLine = (line: string): void => {
    // 便宜的子串过滤在前，JSON.parse 只留给真正要看的行（带补丁的工具结果、用户消息）
    if (!line.includes(UUID_MARK)) return
    const mu = UUID_RE.exec(line)
    if (!mu) return
    let n = map.get(mu[1])
    if (!n) {
      const mp = PARENT_RE.exec(line)
      n = { uuid: mu[1], parent: mp && mp[1] ? mp[1] : null }
      map.set(mu[1], n)
    }
    // 文件里最后一条非旁链的消息 = 主链的叶子（这里是从尾往前读，所以取第一次遇到的）
    if (!leaf && !line.includes(SIDECHAIN_MARK) && line.includes(MESSAGE_MARK)) leaf = n
    if (!line.includes(USER_MARK)) return
    let o: any
    try {
      o = JSON.parse(line)
    } catch {
      return
    }
    if (line.includes(PATCH_MARK)) {
      if (!n.stats) n.stats = { files: new Set(), ins: 0, del: 0 }
      addPatch(o.toolUseResult, n.stats)
      if (!n.stats.files.size) n.stats = undefined
    } else if (!line.includes(TOOL_RESULT_MARK)) {
      const text = typedUserInput(o)
      if (text !== undefined && n.text === undefined) {
        n.text = text
        n.ts = Date.parse(o.timestamp) || 0
      }
    }
  }
  // 从叶子沿 parentUuid 往回走。父节点还没读到 → 不完整（要继续往前读文件）
  const walk = (): { nodes: Node[]; complete: boolean } => {
    const out: Node[] = []
    const seen = new Set<string>()
    for (let c = leaf; c; ) {
      out.push(c)
      seen.add(c.uuid)
      if (c.parent === null || seen.has(c.parent)) return { nodes: out, complete: true }
      const p = map.get(c.parent)
      if (!p) return { nodes: out, complete: false }
      c = p
    }
    return { nodes: out, complete: true }
  }

  const fh = await fs.open(file, 'r').catch(() => null)
  if (!fh) return { nodes: [], complete: false }
  let res: { nodes: Node[]; complete: boolean } = { nodes: [], complete: false }
  try {
    let pos = size
    let carry: Buffer = Buffer.alloc(0)
    while (pos > 0) {
      const start = Math.max(0, pos - CHUNK)
      const chunk = Buffer.alloc(pos - start)
      await fh.read(chunk, 0, chunk.length, start)
      const buf = carry.length ? Buffer.concat([chunk, carry]) : chunk
      // 块的开头多半切在某一行中间：这一段留到下一块前面拼
      const cut = start > 0 ? buf.indexOf(10) : -1
      if (start > 0 && cut < 0) {
        carry = buf
        pos = start
        await new Promise<void>((r) => setImmediate(r))
        continue
      }
      // 换行符之后是完整的行（现在处理）；第一个换行符之前那一截是某行的后半段（开头还在更前面的块里）→ 留到下一块
      const text = (cut >= 0 ? buf.subarray(cut + 1) : buf).toString('utf8')
      carry = cut >= 0 ? buf.subarray(0, cut + 1) : Buffer.alloc(0)
      let e = text.length
      for (;;) {
        // 注意 lastIndexOf 的参数会按字符串解释（传数字 10 = 找 "10"），必须是 '\n'
        const s = text.lastIndexOf('\n', e - 1)
        // 行尾的 \r（CRLF 文件）一并去掉
        onLine(e > s + 1 ? text.slice(s + 1, e).replace(/\r$/, '') : '')
        if (s < 0) break
        e = s
      }
      pos = start
      res = walk()
      if (res.complete || start === 0) break
      await new Promise<void>((r) => setImmediate(r))
    }
    if (!res.complete) {
      onLine(carry.toString('utf8'))
      res = walk()
    }
  } finally {
    await fh.close().catch(() => {})
  }
  return res
}

// /rewind 列表：用户亲手发过的消息，旧 → 新。文件不存在 / 读不了 → 空数组。
export async function readRewindList(file: string): Promise<RewindRow[]> {
  const { nodes } = await readRewindChain(file)
  type Row = RewindRow & { st: Stats }
  const rows: Row[] = []
  // nodes 是新 → 旧；反过来走（旧 → 新）：一条消息之后、下一条消息之前的改动都算它那一轮的
  let cur: Row | undefined
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i]
    if (n.text !== undefined) {
      cur = undefined
      if (HIDDEN.has(n.text)) continue
      cur = {
        uuid: n.uuid,
        parentUuid: n.parent,
        text: n.text,
        ts: n.ts || 0,
        files: 0,
        insertions: 0,
        deletions: 0,
        st: { files: new Set(), ins: 0, del: 0 }
      }
      rows.push(cur)
    }
    if (n.stats && cur) {
      if (!cur.st.first && n.stats.first) cur.st.first = n.stats.first
      n.stats.files.forEach((f) => cur!.st.files.add(f))
      cur.st.ins += n.stats.ins
      cur.st.del += n.stats.del
    }
  }
  return rows.map((r) => ({
    uuid: r.uuid,
    parentUuid: r.parentUuid,
    text: r.text,
    ts: r.ts,
    files: r.st.files.size,
    insertions: r.st.ins,
    deletions: r.st.del,
    ...(r.st.first ? { file: r.st.first } : {})
  }))
}
