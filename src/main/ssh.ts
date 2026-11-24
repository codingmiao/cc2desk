// SSH 宿主原语（DESIGN-REMOTE.md §5 SshTransport / batch D）：
// ssh2 库承载连接（支持密码 + OpenSSH 密钥，免交互；Windows 自带 ssh.exe 没法
// 非交互喂密码）。主机配置来自应用设置 remoteHosts（settings.ts），密码/密钥
// 口令用 Electron safeStorage 加密落盘（DPAPI），绝不回传 daemon。
//
// 这里只提供原语：连接、exec（带 stdin/超时）、shell 通道、主机配置解析；
// NDJSON 协议帧逻辑在 remote.ts（与 WSL 载体共用 RemoteConn）。
import { Client, type ClientChannel, type ConnectConfig } from 'ssh2'
import { safeStorage } from 'electron'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { getSettings, type RemoteHostCfg } from './settings'

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// ---- 密文（safeStorage；不可用时明文加前缀降级，保 dev/测试可用）----

export function encryptSecret(s: string): string {
  try {
    if (safeStorage.isEncryptionAvailable()) return 'v1:' + safeStorage.encryptString(s).toString('base64')
  } catch {
    /* 降级 */
  }
  return 'p:' + Buffer.from(s, 'utf8').toString('base64')
}

export function decryptSecret(enc?: string): string | undefined {
  if (!enc) return undefined
  if (enc.startsWith('v1:')) {
    try {
      return safeStorage.decryptString(Buffer.from(enc.slice(3), 'base64'))
    } catch {
      return undefined
    }
  }
  if (enc.startsWith('p:')) {
    try {
      return Buffer.from(enc.slice(2), 'base64').toString('utf8')
    } catch {
      return undefined
    }
  }
  return undefined
}

// ---- 主机配置 ----

// 按 name 找已配置的 SSH 主机；未指定 / 找不到 → 第一台。没配置 → 抛错。
export function resolveHost(name?: string): RemoteHostCfg {
  const list = getSettings().remoteHosts
  if (!list.length) throw new Error('未配置 SSH 主机（设置 → 远程主机）')
  return (name && list.find((h) => h.name === name)) || list[0]
}

// ---- 连接 / exec / shell ----

export function sshConnect(cfg: RemoteHostCfg, timeoutMs = 20000): Promise<Client> {
  const connectCfg: ConnectConfig = {
    host: cfg.host,
    port: cfg.port ?? 22,
    username: cfg.user,
    readyTimeout: timeoutMs,
    keepaliveInterval: 15000
  }
  if (cfg.auth === 'key') {
    const kp = cfg.keyPath || path.join(os.homedir(), '.ssh', 'id_rsa')
    try {
      connectCfg.privateKey = fs.readFileSync(kp)
    } catch (e) {
      return Promise.reject(new Error(`读取 SSH 私钥失败（${kp}）：${e instanceof Error ? e.message : String(e)}`))
    }
    const pp = decryptSecret(cfg.keyPassEnc)
    if (pp) connectCfg.passphrase = pp
  } else {
    const pw = decryptSecret(cfg.passwordEnc)
    if (!pw) return Promise.reject(new Error(`SSH 主机「${cfg.name}」未存密码`))
    connectCfg.password = pw
  }
  return new Promise((resolve, reject) => {
    const c = new Client()
    c.on('ready', () => resolve(c))
    c.on('error', (e: Error) => reject(new Error(`SSH 连接 ${cfg.host}:${cfg.port ?? 22} 失败：${e.message}`)))
    c.connect(connectCfg)
  })
}

// 跑一条远端命令（stdin 可喂数据，stdout 收结果）。code = 远端退出码。
// stdin：字符串（utf8）或二进制 Buffer（远端包，百 MB 级）。Buffer 分块写并等通道
// 缓冲排空（ssh2 窗口满时 write 只会无限排队），避免整包再拷一份堆在内存里。
export function sshExec(
  c: Client,
  cmd: string,
  stdin?: string | Buffer,
  timeoutMs = 600000
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    c.exec(cmd, (err, stream) => {
      if (err) return reject(err instanceof Error ? err : new Error(String(err)))
      let out = ''
      let er = ''
      let closed = false
      stream.setEncoding('utf8')
      stream.stderr.setEncoding('utf8')
      stream.on('data', (d: string) => (out += d))
      stream.stderr.on('data', (d: string) => (er += d))
      const t = setTimeout(() => {
        try {
          stream.close()
        } catch {
          /* ignore */
        }
        reject(new Error(`ssh exec 超时（${Math.round(timeoutMs / 1000)}s）：${cmd.slice(0, 80)}`))
      }, timeoutMs)
      stream.on('error', (e: Error) => {
        clearTimeout(t)
        reject(e)
      })
      stream.on('close', (code: number | null) => {
        closed = true
        clearTimeout(t)
        resolve({ code: code ?? 1, stdout: out, stderr: er })
      })
      void (async () => {
        try {
          if (typeof stdin === 'string') {
            stream.write(stdin)
          } else if (stdin) {
            const CHUNK = 1 << 20
            const LIMIT = 8 << 20
            for (let i = 0; i < stdin.length; i += CHUNK) {
              if (closed) break
              stream.write(stdin.subarray(i, Math.min(i + CHUNK, stdin.length)))
              while (!closed && stream.writableLength > LIMIT) await sleep(20)
            }
          }
          stream.end()
        } catch (e) {
          // 远端提前退出（cat 失败等）：close 事件随后就到，结果以它的退出码为准
          if (!closed) console.warn('[ssh] exec stdin 写入中断：', String(e))
        }
      })()
    })
  })
}

// 开 shell 通道（无 PTY，raw）：承载 NDJSON 协议流。
export function sshShell(c: Client): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    c.shell(false, (err, stream) => {
      if (err) return reject(err instanceof Error ? err : new Error(String(err)))
      resolve(stream)
    })
  })
}
