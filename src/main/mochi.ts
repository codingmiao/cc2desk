// ClawdMochi 桌面状态灯：把会话状态归并结果发给设备（GET <url>/event?s=<state>）。
// 原则（_local/ClawdMochi.md §1/§5）：设备是被动指示器，绝不能拖慢/影响应用本身 ——
//   · 快速失败：每个请求 1 秒超时，失败只记一次日志、不重试、不排队；
//   · 去重：同一状态不连发（设备 busy 期间不宜连发请求）；
//   · 只打 /event 和 /state（测试连接），别的接口（/wifi* 等）一律不碰。
// 请求失败对调用方只返回 {ok:false}，永不抛到会话事件流里。
import { getSettings } from './settings'
import { MOCHI_EVENTS } from '../shared/mochi'

const TIMEOUT_MS = 1000

// 上一次成功发出的 (地址, 事件)：状态没变就不再发。地址变了（改设置）自动作废。
let lastUrl = ''
let lastEvent = ''

// 设备不通是常态（关机/换网）：连续失败只记一次，成功后恢复记录。
let failLogged = false

// 设置变了（开关/地址）→ 调用方调它作废去重记录：重新打开时哪怕状态没变也再发一次，
// 让设备跟当前状态对齐（中间可能被别的工具改过画面、或设备重启过）。
export function mochiForget(): void {
  lastUrl = ''
  lastEvent = ''
}

// 取配置：没开 / 地址不是 http(s) → null（调用方直接跳过）。
function target(): { url: string; eventUrl: (s: string) => string } | null {
  const { enabled, url } = getSettings().mochi
  const base = url.trim().replace(/\/+$/, '')
  if (!enabled || !/^https?:\/\/[^/\s]+/i.test(base)) return null
  return { url: base, eventUrl: (s: string) => `${base}/event?s=${encodeURIComponent(s)}` }
}

async function getJson(u: string): Promise<unknown> {
  const r = await fetch(u, { signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return r.json()
}

// 发一个事件（渲染层在会话状态归并结果变化时调）。
// 返回 {ok, sent, error}：sent=false 表示跳过（没开/没配地址/与上次相同/事件名不认）。
export async function mochiSendEvent(state: string): Promise<{ ok: boolean; sent: boolean; error?: string }> {
  if (!(MOCHI_EVENTS as readonly string[]).includes(state)) return { ok: false, sent: false, error: `未知事件 ${state}` }
  const t = target()
  if (!t) return { ok: false, sent: false }
  if (t.url === lastUrl && state === lastEvent) return { ok: true, sent: false }
  try {
    await getJson(t.eventUrl(state))
    lastUrl = t.url
    lastEvent = state
    failLogged = false
    console.log(`[mochi] 已发送 ${state}`)
    return { ok: true, sent: true }
  } catch (e: any) {
    if (!failLogged) console.log(`[mochi] 发送失败（之后不再重复记，直到恢复）：${state} ${e?.message ?? e}`)
    failLogged = true
    return { ok: false, sent: false, error: String(e?.message ?? e) }
  }
}

// 测试连接（设置弹窗的"测试"按钮）：读设备的 /state，不改显示。
// 用弹窗里正在填的地址（不必先保存），要求 http(s)。
export async function mochiTest(url: string): Promise<{ ok: boolean; error?: string; state?: unknown }> {
  const base = String(url ?? '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\/[^/\s]+/i.test(base)) return { ok: false, error: '地址要以 http:// 或 https:// 开头' }
  try {
    const state = await getJson(`${base}/state`)
    return { ok: true, state }
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e) }
  }
}
