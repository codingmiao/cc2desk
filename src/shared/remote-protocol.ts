// cc2desk ↔ cc2desk-serve 远端协议（DESIGN-REMOTE.md §2）。
// 载体无关的 NDJSON 帧：两端（Electron 主进程 / 远端 Node daemon）import 同一份定义，
// 版本常量改这里即可，防两端漂移。
//
// 帧三类：
//   请求  { id, op, args }            client → server
//   响应  { id, ok, result? | error? } server → client
//   推送  { push: true, ev }           server → client（ev 与 LiveEvent 同构）

import type { LiveEvent } from './types'

// 协议版本：两端 hello 握手比对，不一致即拒绝连接（防老 client 连新 daemon）。
export const REMOTE_PROTOCOL_VERSION = 1

// ---- op 名单（与本地 IPC 面 1:1，见 DESIGN-REMOTE.md §2.4）----
export type RemoteOp =
  | 'hello'
  | 'start'
  | 'startIdle'
  | 'send'
  | 'stop'
  | 'kill'
  | 'permRespond'
  | 'setModel'
  | 'setPermissionMode'
  | 'setEffort'
  | 'getSettings'
  | 'getContextUsage'
  | 'stopBackgroundTask'
  | 'setForeground'
  | 'listWorkspaces'
  | 'readHistory'
  | 'readUserInputs'
  | 'listCommands'
  | 'isLive'
  | 'writeFile'
  // 文件树四件套 + isDir（SSH 无 UNC 桥，走远端 daemon；WSL 仍走 UNC）
  | 'listDir'
  | 'readFile'
  | 'statFile'
  | 'completeFiles'
  | 'isDir'
  | 'writeText'
  | 'shutdown'

// ---- 帧 ----
export interface RemoteRequest {
  id: number
  op: RemoteOp
  args?: Record<string, unknown>
}
export interface RemoteResponse {
  id: number
  ok: boolean
  result?: unknown
  error?: string
}
export interface RemotePush {
  push: true
  ev: LiveEvent
}
export type RemoteFrame = RemoteRequest | RemoteResponse | RemotePush

// ---- 帧编解码（NDJSON：一行一帧）----
// 写端逐帧 JSON.stringify + '\n'；读端按行切（管道可能拆包，标准 bufio 行为）。
export function encodeFrame(f: RemoteFrame): string {
  return `${JSON.stringify(f)}\n`
}
export function decodeFrame(line: string): RemoteFrame | null {
  const s = line.trim()
  if (!s) return null
  try {
    const f = JSON.parse(s)
    if (f && typeof f === 'object') return f as RemoteFrame
    return null
  } catch {
    return null
  }
}

// ---- NDJSON 行读取器（ReadableStream / 子进程 stdout 通用）----
// 用法：onLine(chunk) 喂原始字节文本，回调逐帧吐出。
export class NdjsonReader {
  private buf = ''
  constructor(private readonly onFrame: (f: RemoteFrame) => void) {}

  feed(text: string): void {
    this.buf += text
    for (;;) {
      const i = this.buf.indexOf('\n')
      if (i < 0) break
      const line = this.buf.slice(0, i)
      this.buf = this.buf.slice(i + 1)
      const f = decodeFrame(line)
      if (f) this.onFrame(f)
      // 解析失败的行丢弃（daemon 启动横幅等非协议输出不应出现，出现也别炸通道）
    }
  }
}
