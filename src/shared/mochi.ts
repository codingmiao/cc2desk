// ClawdMochi 桌面状态灯（局域网 HTTP 的小固件，_local/ClawdMochi.md）。
// 设备是被动指示器：只收 GET <地址>/event?s=<事件>，成功回 {"ok":1}。
// 这里只做"多个会话的状态 → 一个设备事件"的归并，不发请求（发在 main/mochi.ts）。

// 事件共 13 个；cc2desk 只用这 4 个（按打开的会话状态归并）。
export type MochiEvent = 'sleep' | 'done' | 'waiting' | 'coding'

// 设备认的全部事件值（主进程校验用：渲染层/IPC 只许发这些）。
export const MOCHI_EVENTS = [
  'idle',
  'thinking',
  'reading',
  'coding',
  'running',
  'delegating',
  'planning',
  'waiting',
  'compacting',
  'notify',
  'done',
  'error',
  'sleep'
] as const

export interface MochiCfg {
  enabled: boolean
  url: string // 设备地址，如 http://<ip>:<port>/；空 = 未配
}

// done 的有效期：completed 是"没点开看过"的未读态，不点开就一直留着（状态机如此）。
// 设备上的 done 是一次性动画（约 5 秒回待机），所以只在这段时间内算数，过期就当没这回事——
// 否则一个没点开的后台会话会把灯永远钉在 done，之后别的会话跑不跑都不再变化。
export const MOCHI_DONE_LINGER_MS = 60_000

export interface MochiInput {
  state: string
  at?: number // 该状态到达的时间（ms）；不知道就省略（completed 没有 at = 过期）
}

// 归并规则（优先级从高到低），输入 = 每个打开（活着）的会话的任务状态：
//   running       （此刻在跑）              → coding
//   needs-confirm （待确认且没点开看过）    → waiting
//   completed     （刚跑完、没点开看过、还在有效期内） → done
//   其它（都空闲 / 没有会话）               → sleep
// "正在跑"排最前：completed / needs-confirm 都是会一直留着的未读态，只要有一个后台会话
// 没点开，灯就不再跟随别的会话变化（实测踩过的坑）。needs-confirm 仍然比 done 稳：它要人处理。
// "点开看过"由状态机负责：切到某会话时 completed/needs-confirm 已被清成 idle。
export function mochiEventOf(states: Iterable<MochiInput | string>, now?: number): MochiEvent {
  let running = false
  let waiting = false
  let done = false
  for (const item of states) {
    const s = typeof item === 'string' ? item : item.state
    const at = typeof item === 'string' ? undefined : item.at
    if (s === 'running') running = true
    else if (s === 'needs-confirm') waiting = true
    else if (s === 'completed' && typeof at === 'number' && (now === undefined || now - at < MOCHI_DONE_LINGER_MS)) done = true
  }
  if (running) return 'coding'
  if (waiting) return 'waiting'
  if (done) return 'done'
  return 'sleep'
}
