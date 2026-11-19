// 会话任务状态监测（钩子驱动，非轮询）。
//
// 原理：claude 的 Stop / UserPromptSubmit / Notification 钩子在"任务完成 / 提交 prompt /
// 需要人参与"时触发（可视化 + TUI 两种模式都触发，已实测）。钩子命令把 stdin 的
// {session_id} 连同事件名 POST 到本模块起的本地 HTTP 服务，服务据此驱动四态状态机，
// 再通过 session:event 把 {type:'state'} 推给 renderer。
//
// 回调走 HTTP（两 host 统一）：
//   - Windows：钩子在 cmd.exe 里跑，node 脚本 POST 127.0.0.1:<port>。
//   - WSL：钩子在 WSL 的 bash 里跑，node 脚本 POST <winVethIP>:<port>（winVethIP =
//     vEthernet (WSL) 适配器的 Windows 侧 IP，解析 ipconfig 自动探测）。
//   - 兜底：HTTP 不通（IP 变了 / 防火墙）→ 脚本把事件追加到 ~/.cc2desk/hooks.log
//     （Windows 钩子写 Windows 家目录、WSL 钩子写 WSL 家目录），本模块每 30s 读这两份
//     日志的新增行。**不静默**：回退时通知用户。
//
// settings 无感合并（不动用户文件）：用户自带 --settings 文件时，检测是否已含我们的钩子
// （命令含 cc2desk-hook 标记）；没有则拷一份到 <userData>/cc2desk-settings/<hash>.json 加上
// 我们的钩子，--settings 指向拷贝；有则直接用原文件。没填则直接用我们的文件。
import http from 'http'
import { app, Notification } from 'electron'
import path from 'path'
import fs from 'fs'
import crypto from 'crypto'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { wslDistro, wslHome, toLinuxPath } from './wsl'
import type { HostKind, LiveEvent, TaskState } from '../shared/types'

const execFileAsync = promisify(execFile)

// 钩子命令里的标记：用它判断用户 settings 是否已含我们的钩子
const HOOK_MARKER = 'cc2desk-hook'

let server: http.Server | null = null
let port = 0
let winVethIP = ''
let userData = ''
let settingsDir = ''
let scriptPath = ''
let ourWinSettings = ''
let ourWslSettings = ''
let initPromise: Promise<void> | null = null

// 状态机：sessionId → 当前态
const state = new Map<string, TaskState>()
// 乱序守卫：sessionId → 最近已应用事件的时间戳（ms）。钩子经 HTTP/文件可能乱序或延迟
// 到达（如某轮的 UserPromptSubmit 在上一轮 Stop 之后才到），按"最后写入者胜"会把
// 已结束/空闲的会话又翻回 running。这里按 sessionId 记录已应用事件的最大 ts，丢弃更旧的。
const lastEventTs = new Map<string, number>()
// 回合已结束标记：sessionId → 自上一个 UserPromptSubmit 以来是否已见 Stop。
// 用途：回合末尾的 PreToolUse 脚本若 node 冷启动慢，其 ts（脚本执行时刻 Date.now()）
// 可能比随后的 Stop 更新，乱序到 Stop 之后才到 → 把已 completed 的会话又翻回 running
// （绿圆卡闪）。ts 守卫只挡"更旧"的事件，挡不住这种"ts 更新但实为陈旧"的 PreToolUse。
// 这里改用事件序判定：Stop 之后、下一个 UserPromptSubmit 之前的 PreToolUse 一律视为
// 陈旧、忽略。新回合的 UserPromptSubmit 会清掉该标记（见 applyEvent / markIdle）。
const settled = new Map<string, boolean>()
let foregroundId: string | null = null

// 兜底日志轮询游标：win/wsl 各记"已读到哪"。init 时把现有大小设为基线，
// 只处理本次运行新增的行（避免重放上次运行残留的旧事件）。
const pollState = {
  win: { lastSize: 0 },
  wsl: { lastSize: 0 }
}

// main 注入的推送回调（session:event）
let sendEvent: (ev: LiveEvent) => void = () => {}
// 回退通知回调（index.ts 注入，弹提示让用户知道 WSL 走文件了）
let onFallback: (msg: string) => void = () => {}
let fallbackActive = false

// 会话索引：sessionId → { title, cwd }。ws:list 时由 index.ts 喂入，通知弹标题用。
const sessionIndex = new Map<string, { title: string; cwd: string }>()
// 点通知 → 切到该会话（index.ts 注入，转发给 renderer）
let onNotifyClick: (sessionId: string) => void = () => {}

// 起 HTTP 服务 + 写脚本/settings + 起 WSL 日志轮询。app 就绪后调一次。
export function initHooks(send: (ev: LiveEvent) => void): void {
  if (initPromise) return
  sendEvent = send
  initPromise = doInit().catch((e) => {
    console.error('[cc2desk] hooks init failed', e)
  })
}

// 回退通知回调（renderer 弹 toast 用）
export function setFallbackHandler(fn: (msg: string) => void): void {
  onFallback = fn
}

// 喂入会话索引（ws:list 时调）：通知弹标题用。
export function setSessionIndex(idx: Record<string, { title: string; cwd: string }>): void {
  sessionIndex.clear()
  for (const [id, v] of Object.entries(idx)) sessionIndex.set(id, v)
}

// 点通知 → 切到该会话（index.ts 注入，转发给 renderer）。
export function setNotifyClickHandler(fn: (sessionId: string) => void): void {
  onNotifyClick = fn
}

async function doInit(): Promise<void> {
  userData = app.getPath('userData')
  settingsDir = path.join(userData, 'cc2desk-settings')
  scriptPath = path.join(userData, 'cc2desk-hook.js')
  winVethIP = await detectWinVethIP()

  // 起 HTTP 服务（0.0.0.0 让 WSL 能经 vEthernet IP 访问；端口随机，OS 分配）
  await new Promise<void>((resolve, reject) => {
    server = http.createServer(handleRequest)
    server.on('error', reject)
    server.listen(0, '0.0.0.0', () => {
      const addr = server?.address()
      if (addr && typeof addr === 'object') port = addr.port
      resolve()
    })
  })

  fs.mkdirSync(settingsDir, { recursive: true })
  fs.writeFileSync(scriptPath, buildScript(), 'utf8')
  ourWinSettings = writeOurSettings('windows')
  ourWslSettings = writeOurSettings('wsl')

  // 兜底日志轮询（30s）：Windows + WSL 两份 hooks.log 都读。
  // 先把现有大小设为基线，只处理本次运行新增的行（不重放上次残留）。
  await baselinePollState()
  setInterval(pollFallbackLogs, 30000)
  console.log(`[cc2desk] hooks init: port=${port} winVethIP=${winVethIP || '(none)'}`)
}

// 探测 vEthernet (WSL) 适配器的 Windows 侧 IPv4（WSL 经它访问 Windows）。
async function detectWinVethIP(): Promise<string> {
  try {
    const { stdout } = await execFileAsync('ipconfig', { encoding: 'utf8' })
    let inWsl = false
    for (const line of stdout.split(/\r?\n/)) {
      const t = line.trim()
      // 适配器头：含 vEthernet 且含 WSL（中英文系统都匹配）
      if (/vEthernet/i.test(t) && /WSL/i.test(t)) {
        inWsl = true
        continue
      }
      // 遇到别的适配器头就退出当前段
      if (/adapter|适配器/i.test(t)) {
        inWsl = false
        continue
      }
      if (inWsl) {
        // 标签随系统语言变（中文「IPv4 地址」/ 英文「IPv4 Address」），只锚定 IPv4，
        // 后面任意非冒号字符 + 冒号 + IP，兼容各语言。
        const m = t.match(/IPv4[^:]*:\s*(\d+\.\d+\.\d+\.\d+)/i)
        if (m) return m[1]
      }
    }
  } catch {
    /* ipconfig 不存在或失败 */
  }
  return ''
}

// 钩子回调脚本：读 stdin 的 {session_id}，POST {session_id, event} 到本地服务；
// HTTP 失败则追加到兜底日志（win=数据目录 / wsl=WSL 家目录）。用法：node cc2desk-hook.js <event> <win|wsl>
function buildScript(): string {
  // 烤进脚本的 win 兜底日志路径（转成 / 分隔，避免模板字符串里转义反斜杠）
  const winLogFileFwd = path.join(userData, 'logs', 'hooks-win.log').replace(/\\/g, '/')
  return `// cc2desk hook 回调（自动生成，勿手改）
const [event, host] = process.argv.slice(2)
const PORT = ${port}
const WIN_VETH_IP = '${winVethIP}'
let d = ''
process.stdin.on('data', (c) => (d += c))
process.stdin.on('end', () => {
  let sid = ''
  let ntype = ''
  try { const j = JSON.parse(d); sid = j.session_id || ''; ntype = j.notification_type || '' } catch (e) {}
  const body = JSON.stringify({ session_id: sid, event: event, ts: Date.now(), notification_type: ntype })
  const target = host === 'wsl' ? WIN_VETH_IP : '127.0.0.1'
  if (!target) { fallback(body); return }
  const http = require('http')
  const req = http.request({ host: target, port: PORT, path: '/cc2desk-hook', method: 'POST', headers: { 'Content-Type': 'application/json' } }, (r) => { r.resume(); r.on('end', () => process.exit(0)) })
  req.setTimeout(3000, () => { req.destroy(); fallback(body); process.exit(0) })
  req.on('error', () => { fallback(body); process.exit(0) })
  req.end(body)
})
function fallback(body) {
  try {
    const p = require('path')
    const fs = require('fs')
    // win：数据目录（便携化，不写 C 盘家目录）；wsl：WSL 家目录
    const file = host === 'wsl' ? p.join(require('os').homedir(), '.cc2desk', 'hooks.log') : '${winLogFileFwd}'
    fs.mkdirSync(p.dirname(file), { recursive: true })
    fs.appendFileSync(file, body + '\\n')
  } catch (e) {}
}
`
}

// 构造某 host 的钩子（Stop / UserPromptSubmit / Notification），命令按 host 拼。
function buildHooks(host: HostKind): Record<string, unknown[]> {
  // WSL 会话：claude 在 WSL 里跑，--settings 与脚本路径都得是 WSL 路径
  const script = host === 'wsl' ? toLinuxPath(scriptPath) : scriptPath
  const hostArg = host === 'wsl' ? 'wsl' : 'win'
  const group = (ev: string) => ({ hooks: [{ type: 'command', command: `node "${script}" ${ev} ${hostArg}` }] })
  return {
    Stop: [group('Stop')],
    UserPromptSubmit: [group('UserPromptSubmit')],
    Notification: [group('Notification')],
    // 工具开始执行 = 回合在推进。批准权限后回合恢复，但批准【不】触发 UserPromptSubmit
    // （那是新一轮 prompt 才触发），所以靠 PreToolUse 补一个"恢复 running"的信号。
    PreToolUse: [group('PreToolUse')]
  }
}

// 写"我们的" settings 文件（按 host 区分，因为钩子命令不同）。返回 Windows 路径。
function writeOurSettings(host: HostKind): string {
  const p = path.join(userData, host === 'wsl' ? 'cc2desk-hooks-wsl.json' : 'cc2desk-hooks-win.json')
  fs.writeFileSync(p, JSON.stringify({ hooks: buildHooks(host) }, null, 2), 'utf8')
  return p
}

// 合并钩子：把我们的钩子追加到用户已有钩子后面（不覆盖用户的）。
function mergeHooks(existing: unknown, ours: Record<string, unknown[]>): Record<string, unknown[]> {
  const ex = (existing || {}) as Record<string, unknown[]>
  const out: Record<string, unknown[]> = { ...ex }
  for (const [ev, groups] of Object.entries(ours)) {
    out[ev] = [...(Array.isArray(ex[ev]) ? (ex[ev] as unknown[]) : []), ...groups]
  }
  return out
}

// 读用户 settings 文件。WSL 风格路径（/root/... 这类 Linux 绝对路径）Windows 侧
// 直接 readFile 读不到，走 UNC（//wsl.localhost/<distro>/...）读；Windows 路径直接读。
// 读不到返回 null（调用方回落）。
async function readUserSettings(userSettingsPath: string): Promise<string | null> {
  const isWin = /^[A-Za-z]:[\\/]/.test(userSettingsPath)
  if (!isWin && userSettingsPath.startsWith('/')) {
    const d = await wslDistro()
    if (d) {
      try {
        return await fs.promises.readFile(`//wsl.localhost/${d}${userSettingsPath}`, 'utf8')
      } catch {
        /* 落到 Windows 侧再试一次 */
      }
    }
  }
  try {
    return await fs.promises.readFile(userSettingsPath, 'utf8')
  } catch {
    return null
  }
}

// 用户常把整个 flag 粘进"settings 路径"输入框（"--settings /root/x.json"，有时还带引号），
// 直接当路径读必失败 → 静默回落、用户设置被丢。这里剥掉前缀和成对外引号，只留路径。
export function normalizeSettingsPathValue(v: string): string {
  const t = v.trim()
  const m = t.match(/^--settings[=\s]+(.+)$/)
  return (m ? m[1] : t).trim().replace(/^["'](.*)["']$/, '$1')
}

// 从"额外参数"里抽出 --settings <path>。用户习惯把 --settings 放额外参数里（和老版
// cc2desk 一样），而我们会自动追加自己的 --settings（钩子文件）——两个 --settings 会
// 重复/相互覆盖（实测后者生效、用户的被丢）。抽出来交给 resolveSettingsPath 统一合并，
// 最终只保留一个 --settings。
export function extractSettingsArg(
  extraArgs?: string[]
): { rest: string[]; settingsPath?: string } {
  const rest: string[] = []
  let settingsPath: string | undefined
  const src = extraArgs ?? []
  for (let i = 0; i < src.length; i++) {
    const a = src[i]
    // 值本身是 flag（"--settings --settings /x"）说明当前这个是悬空的，丢掉让下一轮处理
    if (a === '--settings' && i + 1 < src.length && !src[i + 1].startsWith('--')) {
      settingsPath = normalizeSettingsPathValue(src[i + 1])
      i++
    } else if (a.startsWith('--settings=')) {
      const v = normalizeSettingsPathValue(a.slice('--settings='.length))
      if (v) settingsPath = v
    } else if (a === '--settings') {
      // 悬空的 --settings（末尾没跟值）：丢掉。留着会和后面自动追加的 --settings
      // 连成 "--settings --settings <ours>"，claude 把第二个 flag 当路径用。
    } else {
      rest.push(a)
    }
  }
  return { rest, settingsPath }
}

// "settings 路径"字段和"额外参数"里的 --settings 同时存在时，字段优先、额外参数里的被忽略。
// 静默忽略用户输入不好——弹提示让用户知道有一处没生效。
const conflictWarned = new Set<string>()
export function warnSettingsConflict(msg: string): void {
  if (conflictWarned.has(msg)) return
  conflictWarned.add(msg)
  console.log(`[cc2desk] ${msg}`)
  onFallback(msg)
}

// settings 文件读不到的提示去重：同一会话反复开关 / 多个会话指同一个文件时只弹一次。
const unreadableWarned = new Set<string>()
function warnSettingsUnreadable(p: string): void {
  if (unreadableWarned.has(p)) return
  unreadableWarned.add(p)
  console.log(`[cc2desk] settings 文件读不到，已忽略（用内置钩子文件）：${p}`)
  onFallback(`settings 文件读不到，已忽略：${p}`)
}

// 解析某会话该用的 --settings 路径（host 决定路径形态：WSL 会话要 WSL 路径）。
// 无 userSettingsPath → 我们的文件；有 → 查标记，无则拷贝+合并，有则用原文件。
export async function resolveSettingsPath(host: HostKind, userSettingsPath?: string): Promise<string> {
  if (initPromise) await initPromise
  const toHostPath = (winPath: string): string => (host === 'wsl' ? toLinuxPath(winPath) : winPath)
  const ours = host === 'wsl' ? ourWslSettings : ourWinSettings

  // 输入可能是带 flag 前缀的（"--settings /root/x.json"），剥出纯路径再往下走
  const userPath = userSettingsPath ? normalizeSettingsPathValue(userSettingsPath) : ''
  if (!userPath) return toHostPath(ours)

  const raw = await readUserSettings(userPath)
  if (raw === null) {
    // 读不到（路径不存在 / 无 WSL 发行版）→ 回落到我们的文件，但要让用户知道
    warnSettingsUnreadable(userPath)
    return toHostPath(ours)
  }
  // 已含我们的钩子，直接用原文件。注意 host 转换：
  //  - Windows 路径 + WSL 会话：D:\... 在 WSL 不存在，必须转 /mnt/... 形态（toHostPath）
  //  - Linux 路径 + Windows 会话：/root/... Windows 侧读不到，转 UNC（\\wsl.localhost\...）
  if (raw.includes(HOOK_MARKER)) {
    if (host === 'windows' && userPath.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(userPath)) {
      const d = await wslDistro()
      if (d) return `\\\\wsl.localhost\\${d}${userPath.replace(/\//g, '\\')}`
    }
    return toHostPath(userPath)
  }

  let userObj: Record<string, unknown> = {}
  try {
    userObj = JSON.parse(raw)
  } catch {
    userObj = {}
  }
  const merged = { ...userObj, hooks: mergeHooks(userObj['hooks'], buildHooks(host)) }
  const hash = crypto.createHash('sha256').update(userPath).digest('hex').slice(0, 16)
  const copyWinPath = path.join(settingsDir, `${hash}.json`)
  try {
    fs.mkdirSync(settingsDir, { recursive: true })
    fs.writeFileSync(copyWinPath, JSON.stringify(merged, null, 2), 'utf8')
  } catch (e) {
    // 合并副本写失败（磁盘满/权限）不该让整个会话起不来：回落到我们的钩子文件
    console.error(`[cc2desk] settings 合并副本写失败，回落到内置钩子文件`, e)
    warnSettingsConflict(`settings 合并写失败，仅用 cc2desk 默认配置：${userPath}`)
    return toHostPath(ours)
  }
  return toHostPath(copyWinPath)
}

// HTTP 服务：收钩子 POST
function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  if (req.method === 'POST' && req.url === '/cc2desk-hook') {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      let j: { session_id?: string; event?: string; ts?: number; notification_type?: string }
      try {
        j = JSON.parse(body)
      } catch {
        j = {}
      }
      if (j.session_id && j.event) applyEvent(j.session_id, j.event, j.ts, j.notification_type)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{}')
    })
    return
  }
  res.writeHead(404)
  res.end()
}

// 状态机核心：按事件 + 前后台判定下一态，变化才推送。
// ts = 事件发生时间戳（钩子脚本 Date.now()）。乱序守卫：比该会话已应用事件更旧的丢弃，
// 防止"延迟到达的 UserPromptSubmit 把已 Stop 的会话又翻回 running"这类偶发错乱。
// 无 ts（老脚本/异常）时不守卫，保持原行为。
function applyEvent(sessionId: string, event: string, ts?: number, notificationType?: string): void {
  if (!sessionId) return
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    const last = lastEventTs.get(sessionId)
    if (last !== undefined && ts < last) {
      console.log(`[cc2desk:hook] DROP ${sessionId} ${event} ts=${ts} (last=${last})`)
      return // 更旧的事件，丢弃
    }
    lastEventTs.set(sessionId, ts)
  }
  const isFg = sessionId === foregroundId
  let next: TaskState | null = null
  let notifyKind: 'completed' | 'needs-confirm' | null = null
  if (event === 'UserPromptSubmit') {
    // 新一轮 prompt 开始 → 回合未结束，清掉 settled（此后 PreToolUse 正常生效）。
    settled.delete(sessionId)
    next = 'running'
  } else if (event === 'PreToolUse') {
    // PreToolUse：工具开始执行 = 回合在推进。批准权限后回合恢复但不再触发
    // UserPromptSubmit，靠它把状态从 idle/needs-confirm 拉回 running（绿圆恢复闪）。
    // 但回合已 Stop（settled）后迟到的 PreToolUse 是陈旧的（见 settled 注释）→ 忽略，
    // 否则会把已 completed 的会话又翻回 running（绿圆卡闪）。
    if (settled.get(sessionId)) {
      console.log(`[cc2desk:hook] DROP ${sessionId} PreToolUse ts=${ts} (settled)`)
      return
    }
    next = 'running'
  } else if (event === 'Stop') {
    // 回合结束 → 置 settled：此后迟到的 PreToolUse（同回合末尾、ts 更新但陈旧）被忽略。
    // 下一个 UserPromptSubmit 会清掉它。
    settled.set(sessionId, true)
    if (isFg) next = 'idle'
    else {
      next = 'completed'
      notifyKind = 'completed'
    }
  } else if (event === 'Notification') {
    // 只有"真需要确认"的通知才变蓝：permission_prompt（权限）/ elicitation（等回答）。
    // idle_prompt（"Claude is waiting for your input"，空闲等输入）【不算】——否则任务
    // 跑完（橙 completed）等一会儿空闲通知一来，会被翻成蓝，用户觉得"没要确认也变蓝"。
    // 黑名单只挡 idle_prompt；未知/缺失的 notification_type 默认当确认（宁可蓝，别漏）。
    const isIdle = notificationType === 'idle_prompt'
    if (!isIdle) {
      next = 'needs-confirm'
      notifyKind = 'needs-confirm'
    }
  }
  if (next === null) return
  console.log(`[cc2desk:hook] ${sessionId} ${event} ts=${ts} isFg=${isFg} ntype=${notificationType ?? ''} ${state.get(sessionId) ?? '∅'}→${next}`)
  if (state.get(sessionId) === next) return // 无变化，不重复推/通知
  state.set(sessionId, next)
  sendEvent({ type: 'state', sessionId, state: next })
  if (notifyKind) notify(sessionId, notifyKind)
}

// 显式置 idle：用户中止（Ctrl+C / 停止按钮）时调。中止不一定触发 Stop 钩子，
// 状态机会卡在 running（绿圆闪）；这里直接清成 idle（绿圆不闪）。
// 同时把 lastEventTs 顶到 now，让中止后迟到的旧钩子事件（如上一轮的 Stop）被乱序守卫丢弃，
// 避免把"已中止"又翻成 completed。
export function markIdle(sessionId: string): void {
  if (!sessionId) return
  lastEventTs.set(sessionId, Date.now())
  // 中止后用户会发新 prompt：清掉 settled，否则新回合的 PreToolUse 会被误判为陈旧而忽略。
  settled.delete(sessionId)
  if (state.get(sessionId) === 'idle') return
  console.log(`[cc2desk:hook] markIdle ${sessionId} ${state.get(sessionId) ?? '∅'}→idle`)
  state.set(sessionId, 'idle')
  sendEvent({ type: 'state', sessionId, state: 'idle' })
}

// 前台切换：renderer 选中会话变化时调。切到某会话 → 清它的"未读"（completed/needs-confirm → idle）。
// running 的会话保持 running（它还在跑）。
export function setForeground(sessionId: string | null): void {
  foregroundId = sessionId
  if (sessionId) {
    const cur = state.get(sessionId)
    if (cur === 'completed' || cur === 'needs-confirm') {
      state.set(sessionId, 'idle')
      sendEvent({ type: 'state', sessionId, state: 'idle' })
    }
  }
}

// 内置（SDK）会话的驱动入口：与 HTTP 钩子共用同一状态机核心 applyEvent。
// ts 用 Date.now()（进程内直调不跨网络，天然无乱序，乱序守卫空转不碍事）。
// 事件语义与钩子一致（UserPromptSubmit/PreToolUse/Stop/Notification），applyEvent 一行不用改。
export function applyStreamEvent(sessionId: string, event: string, notificationType?: string): void {
  applyEvent(sessionId, event, Date.now(), notificationType)
}

// 退出警告用（G 组）：当前处于 running / needs-confirm 的会话 id 集合（两模式共用状态机）。
// 只读查询，不改状态机逻辑。调用方再与 live 集合求交，滤掉已关闭会话的陈旧状态。
export function runningSessionIds(): Set<string> {
  const out = new Set<string>()
  for (const [id, st] of state) {
    if (st === 'running' || st === 'needs-confirm') out.add(id)
  }
  return out
}

// 弹 Windows 系统通知（仅后台会话，前台不弹）。
//   completed     → 「任务完成」
//   needs-confirm → 「需要确认」
// 标题从会话索引查（ws:list 喂入），查不到用 cwd 末段。点通知 → 切到该会话。
function notify(sessionId: string, kind: 'completed' | 'needs-confirm'): void {
  if (!Notification.isSupported()) return
  const meta = sessionIndex.get(sessionId)
  const title = kind === 'completed' ? '任务完成' : '需要确认'
  const body = meta?.title || (meta?.cwd ? meta.cwd.split(/[\\/]/).filter(Boolean).pop() : '') || sessionId
  const n = new Notification({ title, body })
  n.on('click', () => onNotifyClick(sessionId))
  n.show()
}

// 兜底日志路径：Windows 钩子回退写数据目录 logs/hooks-win.log（便携化，不写 C 盘
// 家目录）；WSL 钩子回退写 WSL 家目录的 ~/.cc2desk/hooks.log（经 UNC 读，在 WSL 文件系统里）。
function winLogPath(): string {
  return path.join(userData, 'logs', 'hooks-win.log')
}
async function wslLogPath(): Promise<string | null> {
  const d = await wslDistro()
  const h = await wslHome()
  if (!d || !h) return null
  return `//wsl.localhost/${d}/${h.replace(/^\//, '')}/.cc2desk/hooks.log`
}

// init 时把两份日志的现有大小设为基线：只处理本次运行新增的行，
// 避免重放上次运行残留的旧事件（那些 ts 更旧，乱序守卫也会挡，但基线更干净）。
async function baselinePollState(): Promise<void> {
  const set = async (kind: 'win' | 'wsl', p: string | null) => {
    if (!p) return
    try {
      pollState[kind].lastSize = (await fs.promises.stat(p)).size
    } catch {
      /* 文件不存在 → 保持 0 */
    }
  }
  await set('win', winLogPath())
  await set('wsl', await wslLogPath())
}

// 兜底日志轮询：Windows + WSL 两份 hooks.log 的新增行都走同一状态机。
// 不静默：首次检测到回退时通知用户。
async function pollFallbackLogs(): Promise<void> {
  await pollLogFile('win', winLogPath())
  await pollLogFile('wsl', await wslLogPath())
}

async function pollLogFile(kind: 'win' | 'wsl', logPath: string | null): Promise<void> {
  if (!logPath) return
  let size = 0
  try {
    size = (await fs.promises.stat(logPath)).size
  } catch {
    return // 文件不存在（没回退过）
  }
  const st = pollState[kind]
  // 文件被截断/轮转 → 从头读
  if (size < st.lastSize) st.lastSize = 0
  if (size <= st.lastSize) return
  let text = ''
  try {
    const fh = await fs.promises.open(logPath, 'r')
    const len = size - st.lastSize
    const buf = Buffer.alloc(len)
    await fh.read(buf, 0, len, st.lastSize)
    await fh.close()
    text = buf.toString('utf8')
  } catch {
    return
  }
  st.lastSize = size
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let j: { session_id?: string; event?: string; ts?: number; notification_type?: string }
    try {
      j = JSON.parse(line)
    } catch {
      continue
    }
    if (j.session_id && j.event) {
      applyEvent(j.session_id, j.event, j.ts, j.notification_type)
      if (!fallbackActive) {
        fallbackActive = true
        onFallback('回调走文件了（网络不通），状态可能延迟。')
      }
    }
  }
}
