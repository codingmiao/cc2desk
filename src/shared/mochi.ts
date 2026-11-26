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

// 归并规则（优先级从高到低），输入 = 每个打开（活着）的会话的任务状态：
//   needs-confirm（待确认且没点开看过） → waiting
//   completed   （跑完了没点开看过）     → done
//   running     （在跑，且不属于上面）   → coding
//   其它（都空闲 / 没有会话）            → sleep
// "点开看过"由状态机负责：切到某会话时 completed/needs-confirm 已被清成 idle。
export function mochiEventOf(states: Iterable<string>): MochiEvent {
  let done = false
  let running = false
  for (const s of states) {
    if (s === 'needs-confirm') return 'waiting'
    if (s === 'completed') done = true
    else if (s === 'running') running = true
  }
  if (done) return 'done'
  if (running) return 'coding'
  return 'sleep'
}
