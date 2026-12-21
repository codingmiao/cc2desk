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
//   5：/rewind 原地回退（StartSessionOpts.resumeAt：同 id resume + resumeSessionAt，不 fork；
//      historyReset：回退后作废远端尾读缓存）
//   4：/rewind（rewindList / rewindDryRun / rewindFiles；StartSessionOpts.forkAt）
//   3：状态栏“自动回答”开关（setAutoAnswer，提问在 daemon 的 canUseTool 里直接答掉；
//      后来语义扩展为权限类请求也一并放行——同一 op、载荷没变，不另升版本）
//   2：会话元信息写（saveMeta/renameSession/deleteSession/copySession）+ 技能/MCP/agents 列表
//      （与本地 Windows 内置模式对齐，见 pure/session-meta.ts）
export const REMOTE_PROTOCOL_VERSION = 5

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
  | 'setAutoAnswer'
  | 'getSettings'
  | 'getContextUsage'
  | 'stopBackgroundTask'
  // /rewind（内置模式）：列表读会话 jsonl，恢复代码走 SDK 文件快照
  | 'rewindList'
  | 'rewindDryRun'
  | 'rewindFiles'
  | 'setForeground'
  | 'listWorkspaces'
  | 'readHistory'
  | 'historyOmitted'
  | 'historyReset'
  | 'readUserInputs'
  | 'listCommands'
  | 'isLive'
  | 'writeFile'
  // 文件树四件套 + isDir（SSH 无 UNC 桥，走远端 daemon；WSL 仍走 UNC）
  | 'listDir'
  | 'readFile'
  | 'readImage'
  | 'statFile'
  | 'completeFiles'
  | 'isDir'
  | 'writeText'
  // 会话元信息（sidecar/jsonl）写：实现与主进程同源（pure/session-meta.ts）
  | 'saveMeta'
  | 'renameSession'
  | 'deleteSession'
  | 'copySession'
  // 状态栏旁的三个列表（/skills、MCP、agents）：实现与主进程同源（skills.ts / mcp.ts / agents.ts）
  | 'listSkills'
  | 'listMcpServers'
  | 'listAgents'
  // 多会话协作（docs/DESIGN-COLLAB.md L2）：花名册 + 跨侧中继。
  // 老 daemon 不认这两个 op → 回"未知 op"，主进程降级成"该侧无花名册"。
  | 'listPeers'
  | 'relaySend'
  // 'peerSend' / 'peerContext' 只在反向请求（daemon → 主进程）里出现，见 REVERSE_ID_BASE
  | 'peerSend'
  | 'peerContext'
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
// 反向请求（daemon → 主进程）：WSL/SSH 会话里的 peer_send 要找 Windows 侧的目标时用。
// id 与正向共用一个命名空间，daemon 侧从 REVERSE_ID_BASE 起编号避免撞车。
export const REVERSE_ID_BASE = 1_000_000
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
// 单帧上限。粘贴图片 base64、大文件读写都是"一行一帧"，给个够用的上限防内存被
// 一行畸形数据撑爆（96MB ≈ 粘贴图 base64 64MB 之上再留余量）。超过的帧整段丢弃并回调。
export const MAX_FRAME_BYTES = 96 * 1024 * 1024

export class NdjsonReader {
  // scanned：buf 里已经确认不含 '\n' 的前缀长度。大帧（几十 MB）分很多 chunk 到达时，
  // 不必每次都从头 indexOf（O(n²)），只从上次扫到的位置接着找。
  private buf = ''
  private scanned = 0
  constructor(
    private readonly onFrame: (f: RemoteFrame) => void,
    private readonly onOversize?: (droppedBytes: number) => void
  ) {}

  feed(text: string): void {
    this.buf += text
    for (;;) {
      const i = this.buf.indexOf('\n', this.scanned)
      if (i < 0) {
        this.scanned = this.buf.length
        break
      }
      const line = this.buf.slice(0, i)
      this.buf = this.buf.slice(i + 1)
      this.scanned = 0
      const f = decodeFrame(line)
      if (f) this.onFrame(f)
      // 解析失败的行丢弃（daemon 启动横幅等非协议输出不应出现，出现也别炸通道）
    }
    // 半帧超限：对端发了一帧比上限还大的数据（或 stdout 混入了非协议输出）→ 丢弃缓冲，
    // 丢到下一个换行为止（残帧解析不出合法 JSON，自然被丢），不让它无限涨。
    if (this.buf.length > MAX_FRAME_BYTES) {
      const dropped = this.buf.length
      this.buf = ''
      this.scanned = 0
      this.onOversize?.(dropped)
    }
  }
}
