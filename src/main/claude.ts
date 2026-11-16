// 驱动 claude CLI 子进程（stream-json 协议）。
// Phase 1 只做 Windows host。WSL/SSH 在 Phase 2 用同一套协议扩展。
import { spawn, type ChildProcess } from 'child_process'
import crypto from 'crypto'
import { parseEvent } from './storage'
import { wslDistro, toLinuxPath, shQuote } from './wsl'
import { resolveSettingsPath, extractSettingsArg, warnSettingsConflict } from './hooks'
import type { LiveEvent, SessionStatus, StartSessionOpts } from '../shared/types'

interface LiveSession {
  id: string
  proc: ChildProcess
  status: SessionStatus
  lineBuf: string
  emit: (e: LiveEvent) => void
  host: StartSessionOpts['host']
}

const sessions = new Map<string, LiveSession>()

export function liveSessionIds(): Set<string> {
  return new Set(sessions.keys())
}

export function isLive(sessionId: string): boolean {
  return sessions.has(sessionId)
}

function setStatus(s: LiveSession, status: SessionStatus): void {
  s.status = status
  s.emit({ type: 'status', sessionId: s.id, status })
}

// 构造启动命令。windows：claude.cmd + shell。wsl：wsl -d <distro> -- bash -c 'cd <cwd> && exec claude ...'。
// 返回 { cmd, args, shell, cwd }。wsl 的真实工作目录由 bash -c 里的 cd 设置；
// spawn 的 cwd 必须是 Windows 有效路径（linux 路径会让 spawn 抛 ENOENT），所以 wsl 不传 cwd。
async function buildSpawn(opts: StartSessionOpts): Promise<{ cmd: string; args: string[]; shell: boolean; cwd?: string }> {
  const flags = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']
  if (opts.resumeId) flags.push('--resume', opts.resumeId)
  // 额外参数里可能带 --settings <path>（用户习惯）：抽出来和"settings 路径"字段二选一
  // 走统一合并——不抽的话会和我们自动追加的 --settings 重复，用户的被覆盖。
  const { rest: extraArgs, settingsPath: settingsFromArgs } = extractSettingsArg(opts.extraArgs)
  if (extraArgs.length) flags.push(...extraArgs)
  // 完全权限：bypass permissions（会话级，sidecar 持久化）
  if (opts.fullPermissions) flags.push('--dangerously-skip-permissions')
  // 两处同时填了 settings：字段优先，但要让用户知道额外参数里那份被忽略了
  if (opts.settingsPath && settingsFromArgs) {
    warnSettingsConflict(`「settings 路径」和「额外参数」里的 --settings 同时存在，已用前者：${opts.settingsPath}`)
  }
  // 状态监测钩子：--settings 指向含 cc2desk 钩子的文件（与用户全局/项目 settings 自动合并，已实测共存）
  const settingsPath = await resolveSettingsPath(opts.host, opts.settingsPath || settingsFromArgs)
  // 路径可能含空格（Windows 用户名带空格 → /mnt/c/Users/My Name/... 或 C:\...\My Set.json）。
  // WSL 分支拼 bash -c 字符串、Windows 分支 shell:true（Node 不给参数自动加引号），
  // 都会按空格拆参数，这里手动加引号。
  flags.push('--settings', opts.host === 'wsl' ? shQuote(settingsPath) : `"${settingsPath}"`)

  if (opts.host === 'wsl') {
    const distro = (await wslDistro()) ?? ''
    // 按会话自己的 wslUser 起（空 = 默认用户），不再用全局单值（修掉 resume 用错用户）。
    const userArgs = opts.wslUser ? ['-u', opts.wslUser] : []
    const linuxCwd = toLinuxPath(opts.cwd)
    const inner = `cd ${shQuote(linuxCwd)} && exec claude ${flags.join(' ')}`
    // 不用 `wsl --cd`（对 /mnt 路径有 bug），用 bash -c 包一层 cd。
    // 指定了 WSL 用户就 -u <user>，让 claude 以该用户身份跑（会话落该用户 home 下）。
    return { cmd: 'wsl', args: ['-d', distro, ...userArgs, '--', 'bash', '-c', inner], shell: false }
  }

  // Windows 坑：claude 是 npm shim，必须用 claude.cmd + shell:true
  return { cmd: 'claude.cmd', args: flags, shell: true, cwd: opts.cwd }
}

// 启动会话并发出第一条消息，等 system/init 拿到真实 session_id 后 resolve。
// 关键：stream-json 的 init 事件要等第一条输入才发，所以这里必须带 firstMessage，
// 否则干等 init 会死锁。renderer 拿到的 id 与 jsonl 文件名一致，和左侧树对得上。
export function startSession(
  opts: StartSessionOpts,
  firstMessage: string,
  emit: (e: LiveEvent) => void
): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false
    buildSpawn(opts).then(({ cmd, args, shell, cwd }) => {
      const proc = spawn(cmd, args, { cwd, shell, stdio: ['pipe', 'pipe', 'pipe'] })
      const s: LiveSession = { id: '', proc, status: 'running', lineBuf: '', emit, host: opts.host }

    // 立刻发第一条消息，触发 init
    proc.stdin?.write(JSON.stringify({ type: 'user', message: { role: 'user', content: firstMessage } }) + '\n')

    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true
        try {
          proc.kill()
        } catch {
          /* ignore */
        }
        reject(new Error('claude 未返回 session_id（15s 超时）'))
      }
    }, 15000)

    proc.stdout?.on('data', (chunk: Buffer) => {
      s.lineBuf += chunk.toString('utf8')
      let nl: number
      while ((nl = s.lineBuf.indexOf('\n')) !== -1) {
        const line = s.lineBuf.slice(0, nl).replace(/\r$/, '')
        s.lineBuf = s.lineBuf.slice(nl + 1)
        if (!line.trim()) continue
        let ev: any
        try {
          ev = JSON.parse(line)
        } catch {
          continue
        }
        if (ev.type === 'system' && ev.subtype === 'init' && ev.session_id) {
          s.id = ev.session_id
          sessions.set(s.id, s)
          if (!settled) {
            settled = true
            clearTimeout(timeout)
            resolve(s.id)
          }
        }
        for (const m of parseEvent(ev)) emit({ type: 'event', sessionId: s.id || 'pending', event: m })
        if (ev.type === 'result') setStatus(s, 'idle')
      }
    })

    proc.stderr?.on('data', (d: Buffer) => {
      const t = d.toString('utf8').trim()
      if (t) emit({ type: 'error', sessionId: s.id || 'pending', message: t.slice(0, 500) })
    })

    proc.on('error', (e) => {
      emit({ type: 'error', sessionId: s.id || 'pending', message: e.message })
      if (!settled) {
        settled = true
        clearTimeout(timeout)
        reject(e)
      } else {
        setStatus(s, 'error')
      }
    })

    proc.on('close', (code) => {
      if (s.id) sessions.delete(s.id)
      if (code !== 0 && s.status !== 'stopped') setStatus(s, 'error')
    })
    }).catch((e) => {
      if (!settled) {
        settled = true
        reject(e)
      }
    })
  })
}

// 点开即起：resume 一个已有会话但不发首条消息，让进程在后台待命。
// 与 startSession 的区别：不发 firstMessage（stream-json 的 init 要等首条输入才发，
// 所以这里不等 init），直接按已知 id 注册。已验证 claude 空闲（无输入）也保持存活。
// 幂等：该 id 已活着就返回，不重复 spawn。
export function startSessionIdle(opts: StartSessionOpts, emit: (e: LiveEvent) => void): void {
  if (!opts.resumeId) return
  if (sessions.has(opts.resumeId)) return
  const id = opts.resumeId
  buildSpawn(opts).then(({ cmd, args, shell, cwd }) => {
    const proc = spawn(cmd, args, { cwd, shell, stdio: ['pipe', 'pipe', 'pipe'] })
    const s: LiveSession = { id, proc, status: 'idle', lineBuf: '', emit, host: opts.host }
    sessions.set(id, s)

    proc.stdout?.on('data', (chunk: Buffer) => {
      s.lineBuf += chunk.toString('utf8')
      let nl: number
      while ((nl = s.lineBuf.indexOf('\n')) !== -1) {
        const line = s.lineBuf.slice(0, nl).replace(/\r$/, '')
        s.lineBuf = s.lineBuf.slice(nl + 1)
        if (!line.trim()) continue
        let ev: any
        try {
          ev = JSON.parse(line)
        } catch {
          continue
        }
        for (const m of parseEvent(ev)) emit({ type: 'event', sessionId: id, event: m })
        if (ev.type === 'result') setStatus(s, 'idle')
      }
    })

    proc.stderr?.on('data', (d: Buffer) => {
      const t = d.toString('utf8').trim()
      if (t) emit({ type: 'error', sessionId: id, message: t.slice(0, 500) })
    })

    proc.on('error', (e) => {
      emit({ type: 'error', sessionId: id, message: e.message })
      if (sessions.get(id) === s) sessions.delete(id)
    })

    proc.on('close', (code) => {
      if (sessions.get(id) === s) sessions.delete(id)
      if (code !== 0 && s.status !== 'stopped') setStatus(s, 'error')
    })
  })
}

// 发送一条 user 消息
export function sendUserMessage(sessionId: string, text: string): void {
  const s = sessions.get(sessionId)
  if (!s) return
  if (s.status === 'idle' || s.status === 'running') setStatus(s, 'running')
  s.proc.stdin?.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n')
}

// 中止当前回合（不杀进程）：往 stdin 发一条 control_request{subtype:'interrupt'}。
// 这是 claude stream-json 协议的中止帧（已从二进制确认：CLI 的 stdin 处理器对
// T.request.subtype==='interrupt' 走 Me(...) 分发）。进程保持存活 → 会话仍 live（绿圆不闪），
// 和 TUI 里 Ctrl+C 的语义一致（中止当前任务，进程继续待命）。
// 进程不活着（已退出 / 未起）→ 无操作。
export function interruptSession(sessionId: string): void {
  const s = sessions.get(sessionId)
  if (!s) return
  try {
    const frame = JSON.stringify({
      type: 'control_request',
      request_id: crypto.randomUUID(),
      request: { subtype: 'interrupt' }
    })
    s.proc.stdin?.write(frame + '\n')
  } catch {
    /* stdin 已关（进程退出竞态），忽略 */
  }
}

// 停止会话 = 中止当前回合（不杀进程）。
// 之前这里 proc.kill() 会把进程杀掉 → 会话不再 live → 2.5s 轮询把绿圆变灰。
// 现在改成 interrupt：进程留着待命，绿圆保持不闪绿（与 TUI Ctrl+C 一致）。
// 真正"关闭"（杀进程）走 killSession / stopAllSessions。
export function stopSession(sessionId: string): void {
  interruptSession(sessionId)
}

// 关闭会话 = 真杀进程（右键"关闭" / 关闭全部 / 切到 TUI 前释放会话用）。
// 与 stopSession（interrupt，留活）相对：这里把进程杀掉并从 sessions 移除，
// 会话不再 live → 绿圆变灰。
export function killSession(sessionId: string): void {
  const s = sessions.get(sessionId)
  if (!s) return
  setStatus(s, 'stopped')
  try {
    s.proc.kill()
  } catch {
    /* ignore */
  }
  sessions.delete(sessionId)
}

// 停掉所有活着的可视化会话（app 退出前调）。WSL 会话的 wsl.exe 是 electron 的子进程，
// 不显式 kill 会在退出后残留（Windows 不自动杀子进程）。这里要真杀进程（不是 interrupt）。
export function stopAllSessions(): void {
  for (const id of [...sessions.keys()]) killSession(id)
}
