import type { ChatMessage } from '../../shared/types'

export const HISTORY_BANNER_ID = '__history-omitted__'

// 两条消息是不是同一条：result 的 id 是随机数（不落盘），按时间戳对账
export function msgKey(m: ChatMessage): string {
  return m.kind === 'result' && m.timestamp ? `r@${m.timestamp}` : m.id
}

// 点「加载更早的消息」后，把重读出来的 hist 接回消息区。
// 当前消息区 = [横幅] + base 条来自文件的 + 其后实时追加的（这一轮里新产生的，可能已经落盘、也可能还没）。
// hist 是文件尾部的一段：凡是实时追加的消息已经落盘的，一定在 hist 里；没落盘的（本地气泡、流式半截、
// 完成行）不在 hist 里。所以：以 hist 为准，再把「不在 hist 里」的实时消息原样接在后面。
// 返回 null = 这次的结果比现在显示的还少（文件被截短 / 读取出错），调用方保持原样。
export function spliceOlder(cur: ChatMessage[], hist: ChatMessage[], base: number): ChatMessage[] | null {
  if (hist.length === 0) return null
  const keys = new Set(hist.map(msgKey))
  let b = cur.length > 0 && cur[0].id === HISTORY_BANNER_ID ? 1 : 0
  const end = Math.min(base, cur.length)
  // base 是上次读历史时的条数；消息区在那之后被别的路径改短过的话，这里只认真正来自文件的那一段
  while (b < end && keys.has(msgKey(cur[b]))) b++
  const shown = end - b
  if (hist.length < shown) return null
  // 点在回合进行中时，这轮的用户提示已经落盘、在 hist 里了，而消息区里它是发送时画的本地气泡（id 是
  // local-<时间>，和文件里的对不上）→ 本地气泡不再接在后面，否则同一条提示显示两遍。
  // 只认"上次读到的之后新落盘"的用户消息：提示还没落盘时，更早的同文字消息不能把气泡吃掉。
  const shownKeys = new Set(cur.slice(0, end).map(msgKey))
  const landed = new Set<string>()
  for (const h of hist) if (h.kind === 'user' && !h.peerFrom && h.text && !shownKeys.has(msgKey(h))) landed.add(h.text)
  const isLanded = (m: ChatMessage): boolean => {
    const text = m.text
    if (m.kind !== 'user' || !text || !/(^|-)local-\d+$/.test(m.id)) return false
    for (const t of landed) if (t === text || (t.startsWith(text) && t.charAt(text.length) === '\n')) return true
    return false
  }
  const tail = cur.slice(end).filter((m) => m.id !== HISTORY_BANNER_ID && !keys.has(msgKey(m)) && !isLanded(m))
  // 已经显示着的消息沿用原来的对象，不换成这次新读出来的：Message 靠 memo 跳过重渲染，
  // 对象一换，整列消息全部重渲染，代码块还会整个卸载重建、重新高亮（点一次的代价随已加载条数线性涨）。
  const keep = new Map<string, ChatMessage>()
  for (let i = 0; i < cur.length; i++) {
    if (cur[i].id !== HISTORY_BANNER_ID) keep.set(msgKey(cur[i]), cur[i])
  }
  return hist.map((m) => keep.get(msgKey(m)) ?? m).concat(tail)
}
