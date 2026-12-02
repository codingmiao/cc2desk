// 应用日志：主进程的运行记录落到 <数据目录>/logs/cc2desk.log（打包 = exe 旁 data\logs，
// dev = 项目根 dev-data\logs）。以前主进程的报错只有 console.log，打包后用户完全看不到，
// "会话建不起来"这类问题无从查起。
//
//   - appLog(tag, msg, ...extra)：结构化一行（会话启动 / 退出 / 预检 / IPC 失败），立即落盘
//   - installAppLog()：把主进程 console.* 接到日志（终端里照常打印，批量 300ms 落盘）
//   - 全部写盘内容先过 redactSecrets（网关 token / 密码不落明文）
//   - 单文件上限 2MB，超了轮转为 cc2desk.log.1（只留一份旧的）
import { app } from 'electron'
import fs from 'fs'
import path from 'path'
import { redactSecrets } from '../shared/redact'

const MAX_BYTES = 2 * 1024 * 1024
let logPath: string | null = null
let knownSize = -1
let queue: string[] = []
let timer: NodeJS.Timeout | null = null

export function logsDir(): string {
  const dataDir = app.isPackaged ? path.join(path.dirname(process.execPath), 'data') : path.join(app.getAppPath(), 'dev-data')
  return path.join(dataDir, 'logs')
}

function file(): string {
  if (logPath) return logPath
  const dir = logsDir()
  fs.mkdirSync(dir, { recursive: true })
  logPath = path.join(dir, 'cc2desk.log')
  return logPath
}

export function appLogFile(): string {
  return file()
}

function fmtArg(a: unknown): string {
  if (a instanceof Error) {
    const stack = a.stack && a.stack !== `${a.name}: ${a.message}` ? `\n${a.stack}` : ''
    return `${a.name}: ${a.message}${stack}`
  }
  if (typeof a === 'string') return a
  if (a === undefined) return 'undefined'
  try {
    return JSON.stringify(a) ?? String(a)
  } catch {
    return String(a)
  }
}

function ts(): string {
  const d = new Date()
  const p = (n: number, w = 2): string => String(n).padStart(w, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
}

// 把队列写盘。同步追加（一小段），失败就丢弃——日志写不进去不能影响功能。
function flush(): void {
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
  if (queue.length === 0) return
  const chunk = queue.join('\n') + '\n'
  queue = []
  try {
    const f = file()
    if (knownSize < 0) knownSize = fs.existsSync(f) ? fs.statSync(f).size : 0
    if (knownSize + chunk.length > MAX_BYTES) {
      try {
        fs.renameSync(f, f + '.1')
      } catch {
        /* 轮转失败就继续追加 */
      }
      knownSize = 0
    }
    fs.appendFileSync(f, chunk)
    knownSize += chunk.length
  } catch {
    /* ignore */
  }
}

// 结构化一行，立即落盘。extra：对象 / 错误 / 字符串，跟在后面。
export function appLog(tag: string, msg: string, ...extra: unknown[]): void {
  try {
    const line = `${ts()} [${tag}] ${msg}${extra.length ? ' ' + extra.map(fmtArg).join(' ') : ''}`
    queue.push(redactSecrets(line))
    flush()
  } catch {
    /* ignore */
  }
}

let installed = false

// console.* 接管 + 未捕获异常记录 + 退出前落盘。只在主进程启动时调一次。
export function installAppLog(): void {
  if (installed) return
  installed = true
  const orig = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console)
  }
  const tee = (level: 'log' | 'info' | 'warn' | 'error', args: unknown[]) => {
    try {
      queue.push(redactSecrets(`${ts()} [${level}] ${args.map(fmtArg).join(' ')}`))
      // error 立即落盘（后面很可能紧跟退出）；其余批量 300ms
      if (level === 'error' || queue.length >= 200) flush()
      else if (!timer) timer = setTimeout(flush, 300)
    } catch {
      /* ignore */
    }
    orig[level](...args)
  }
  console.log = (...a: unknown[]) => tee('log', a)
  console.info = (...a: unknown[]) => tee('info', a)
  console.warn = (...a: unknown[]) => tee('warn', a)
  console.error = (...a: unknown[]) => tee('error', a)
  // monitor 事件只旁观、不改变 Electron 对未捕获异常的默认处理（错误对话框照旧）。
  process.on('uncaughtExceptionMonitor', (e) => {
    try {
      appLog('uncaughtException', '', e)
    } catch {
      /* ignore */
    }
  })
  process.on('unhandledRejection', (e) => {
    try {
      appLog('unhandledRejection', '', e)
    } catch {
      /* ignore */
    }
  })
  app.once('will-quit', flush)
  process.on('exit', flush)
  appLog('app', `log file: ${file()}`)
}
