// 外部接口（main/extapi.ts）的回答配对：纯逻辑，不碰 http / electron。
//
// 一条外部消息经 injectRelay 进了目标会话之后，回答只体现在流上。CLI 不会回放被注入的提示
// （cc2desk E2E 实测），所以不靠 request-id 配对，按"回合"记账：
//   - 投递时会话空闲：CLI 立刻拿它开新回合 → 这条就是 current，下一个 result 之前的助手正文是给它的；
//   - 投递时会话在跑：CLI 自己排队（pending）。要么被当前回合"吸收"（引擎读 jsonl 后报
//     queued-absorbed），要么等当前回合的 result 之后 CLI 拿队首开新回合 —— 之后的第一条
//     assistant 输出 = 队首开跑（升成 current）。
// 所以每条请求有三个状态：
//   pending  已投递、在排队
//   current  当前回合是在回它
//   done     收尾：reply = 它起点到截止点之间的助手正文
// 没等到自己的回合就收尾的（被吸收、会话停了）absorbed = true，正文按时间切出来。
import type { ChatMessage } from '../../shared/types'

export type ReqState = 'pending' | 'current' | 'done'

export interface ExtRequest {
  id: string
  sessionId: string
  state: ReqState
  text: string // 推进目标会话的完整正文（和引擎记的排队正文一字不差，用来认 queued-absorbed）
  mark: number // 会话正文缓冲里的起点
  snap?: number // 最近一条 result 时的缓冲长度（收尾截止）
  createdAt: number
  doneAt?: number
  reply?: string
  absorbed?: boolean
  interrupted?: boolean
  error?: boolean
  stale?: boolean
  waiters: Array<(r: ExtRequest) => void>
}

interface Sess {
  buf: string
  pending: ExtRequest[] // 投递顺序
  current: ExtRequest | null
  awaiting: boolean // 上一回合的 result 到了、还排着：下一条 assistant 输出 = 队首开跑
}

// 没等到回合 / 回答的兜底时限：会话一直不停（长任务）也不能让调用方永远挂着
export const STALE_MS = 30 * 60_000
const DONE_KEEP = 1000
const DONE_TTL = 2 * 3600_000

const BUSY: ReadonlySet<string> = new Set(['running', 'waiting-permission']) // 回合进行中（含引擎保持 running 的那一段）

export class ReplyTracker {
  private sess = new Map<string, Sess>()
  private done = new Map<string, ExtRequest>()

  private s(sessionId: string): Sess {
    let s = this.sess.get(sessionId)
    if (!s) {
      s = { buf: '', pending: [], current: null, awaiting: false }
      this.sess.set(sessionId, s)
    }
    return s
  }

  // 投递之前登记（回答可能比 deliverTo 返回还快）。busy = 投递那一刻目标会话在跑（花名册里的 busy）
  add(sessionId: string, id: string, text: string, busy: boolean): ExtRequest {
    const s = this.s(sessionId)
    const r: ExtRequest = { id, sessionId, state: 'pending', text, mark: s.buf.length, createdAt: Date.now(), waiters: [] }
    if (busy) s.pending.push(r)
    else {
      // 空闲：它自己开回合。上一条还没被 result 收掉的就到此为止
      if (s.current) this.finish(s.current, s.buf.slice(s.current.mark), { interrupted: true })
      r.state = 'current'
      s.current = r
    }
    return r
  }

  // 投递没成功：撤掉
  cancel(sessionId: string, id: string): void {
    const s = this.sess.get(sessionId)
    if (!s) return
    const i = s.pending.findIndex((r) => r.id === id)
    if (i >= 0) s.pending.splice(i, 1)
    else if (s.current?.id === id) s.current = null
    this.tidy(sessionId, s)
  }

  get(id: string): ExtRequest | undefined {
    const d = this.done.get(id)
    if (d) return d
    for (const s of this.sess.values()) {
      const hit = s.current?.id === id ? s.current : s.pending.find((x) => x.id === id)
      if (!hit) continue
      this.sweep(s)
      return hit.state === 'done' ? this.done.get(id) : hit
    }
    return undefined
  }

  // 服务停掉（设置关闭 / 应用退出）：挂着的请求全按出错收掉，等着的调用方立刻返回
  reset(): void {
    for (const s of this.sess.values()) this.finishAll(s, 'error')
    this.sess.clear()
  }

  // 等到收尾或超时（返回当时的状态）
  wait(id: string, ms: number): Promise<ExtRequest | undefined> {
    const r = this.get(id)
    if (!r || r.state === 'done') return Promise.resolve(r)
    return new Promise((resolve) => {
      let settled = false
      const end = (): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resolve(this.done.get(id) ?? r)
      }
      const timer = ms > 0 ? setTimeout(end, ms) : null
      r.waiters.push(end)
    })
  }

  // 主进程每条 LiveEvent 过来时调（session:event）。只认 status / event / queued-absorbed。
  tap(ev: { type: string; sessionId?: string; event?: ChatMessage; status?: string; text?: string }): void {
    if (!ev.sessionId) return
    if (ev.type === 'status') {
      if (!BUSY.has(String(ev.status))) {
        const s = this.sess.get(ev.sessionId)
        if (s) this.finishAll(s, ev.status === 'error' ? 'error' : ev.status === 'stopped' ? 'stopped' : 'idle')
      }
      return
    }
    if (ev.type === 'queued-absorbed') {
      const s = this.sess.get(ev.sessionId)
      if (!s) return
      const i = s.pending.findIndex((r) => r.text === ev.text)
      if (i < 0) return
      const [r] = s.pending.splice(i, 1)
      this.finish(r, s.buf.slice(r.mark, r.snap ?? s.buf.length), { absorbed: true })
      this.tidy(ev.sessionId, s)
      return
    }
    if (ev.type !== 'event' || !ev.event) return
    const s = this.sess.get(ev.sessionId)
    if (!s) return
    this.sweep(s)
    const m = ev.event
    if (m.kind === 'assistant') {
      // 上一回合收尾了、还排着：新回合的第一条输出 = 队首开跑
      if (!s.current && s.awaiting && s.pending.length > 0) {
        const r = s.pending.shift() as ExtRequest
        s.awaiting = false
        r.state = 'current'
        r.mark = s.buf.length
        s.current = r
      }
      if (m.text) s.buf += (s.buf ? '\n\n' : '') + m.text
      return
    }
    if (m.kind === 'result') {
      const snap = s.buf.length
      for (const q of s.pending) q.snap = snap
      if (s.current) {
        const c = s.current
        s.current = null
        this.finish(c, s.buf.slice(c.mark, snap), { interrupted: !!m.interrupted, error: !!m.isError && !m.interrupted })
      }
      // 还有排着的：它们要么已被吸收（引擎随后报 queued-absorbed），要么下一个回合开跑
      s.awaiting = s.pending.length > 0
      this.tidy(ev.sessionId, s)
    }
  }

  // 超时兜底：挂了 STALE_MS 还没收尾的按现状收掉
  private sweep(s: Sess): void {
    const now = Date.now()
    let hit = false
    for (const q of s.pending) {
      if (q.state !== 'done' && now - q.createdAt > STALE_MS) {
        this.finish(q, s.buf.slice(q.mark, q.snap ?? s.buf.length), { absorbed: true, stale: true })
        hit = true
      }
    }
    if (hit) s.pending = s.pending.filter((q) => q.state !== 'done')
    if (s.current && now - s.current.createdAt > STALE_MS) {
      const c = s.current
      s.current = null
      this.finish(c, s.buf.slice(c.mark, c.snap ?? s.buf.length), { stale: true })
    }
  }

  // 会话不在跑了：还没等到自己回合的 = 被吸收 / 被丢掉；正在回的那条没等到 result = 被打断
  private finishAll(s: Sess, why: 'idle' | 'stopped' | 'error'): void {
    const base = why === 'error' ? { error: true } : why === 'stopped' ? { interrupted: true } : {}
    for (const q of s.pending) this.finish(q, s.buf.slice(q.mark, q.snap ?? s.buf.length), { ...base, absorbed: true })
    s.pending = []
    s.awaiting = false
    if (s.current) {
      const c = s.current
      s.current = null
      this.finish(c, s.buf.slice(c.mark, c.snap ?? s.buf.length), { ...base, interrupted: true })
    }
  }

  private finish(r: ExtRequest, text: string, o: { absorbed?: boolean; stale?: boolean; error?: boolean; interrupted?: boolean }): void {
    if (r.state === 'done') return
    r.state = 'done'
    r.reply = text.trim()
    r.absorbed = o.absorbed || undefined
    r.stale = o.stale || undefined
    r.error = o.error || undefined
    r.interrupted = o.interrupted || undefined
    r.doneAt = Date.now()
    this.done.set(r.id, r)
    if (this.done.size > DONE_KEEP) {
      const now = Date.now()
      for (const [k, v] of this.done) {
        if (now - (v.doneAt ?? 0) > DONE_TTL || this.done.size <= DONE_KEEP) break
        this.done.delete(k)
      }
    }
    const ws = r.waiters
    r.waiters = []
    for (const w of ws) w(r)
  }

  // 没有未收尾的请求了 → 会话的正文缓冲丢掉（下次从空开始）
  private tidy(sessionId: string, s: Sess): void {
    if (s.pending.length === 0 && !s.current) this.sess.delete(sessionId)
  }
}

// 给接口调用方看的投影（waiters 等内部字段不带出去）
export function extView(r: ExtRequest): Record<string, unknown> {
  const v: Record<string, unknown> = { id: r.id, sessionId: r.sessionId, state: r.state }
  if (r.state === 'done') {
    v.reply = r.reply ?? ''
    v.absorbed = !!r.absorbed
    v.interrupted = !!r.interrupted
    v.error = !!r.error
    v.stale = !!r.stale
  }
  return v
}
