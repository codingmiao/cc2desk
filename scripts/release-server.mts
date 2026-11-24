// 发布脚本共用的"静态更新服务器"访问层：HTTP 读 + SFTP/SSH 写（ssh2）。
// 机密（主机/端口/密码/目录）只从 _pw/release-server.json 读，调用方传对象进来。
import http from 'http'
import https from 'https'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)

export interface ReleaseServerCfg {
  baseUrl?: string // 浏览器/客户端访问地址，如 http://host:port/cc2desk
  host?: string // SSH 主机
  port?: number
  user?: string
  password?: string
  remoteDir?: string // 站点根在服务器上的目录
}

export function fetchText(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : http
    const req = mod.get(url, { headers: { 'cache-control': 'no-cache' } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume()
        return reject(new Error(`HTTP ${res.statusCode} ${url}`))
      }
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    })
    req.on('error', reject)
    req.setTimeout(30000, () => req.destroy(new Error(`HTTP 超时 ${url}`)))
  })
}

export function httpStatus(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : http
    const req = mod.request(url, { method: 'HEAD' }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.setTimeout(30000, () => req.destroy(new Error(`HTTP 超时 ${url}`)))
    req.end()
  })
}

// bash 单引号转义
export function shq(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'"
}

export interface ReleaseServer {
  // 跑一条远端命令；非 0 退出 → reject（带输出尾部）
  exec(cmd: string): Promise<string>
  put(local: string, remote: string): Promise<void>
  // put 到 <remote>.incoming 再 mv（同目录 rename 原子，别人看不到半截文件）
  putAtomic(local: string, remote: string): Promise<void>
  close(): void
}

export function openServer(cfg: ReleaseServerCfg): Promise<ReleaseServer> {
  const { Client } = require('ssh2') as { Client: any }
  const client = new Client()
  const ready = new Promise<void>((resolve, reject) => {
    client.on('ready', resolve).on('error', reject).connect({
      host: cfg.host,
      port: cfg.port || 22,
      username: cfg.user,
      password: cfg.password,
      readyTimeout: 20000
    })
  })
  const exec = (cmd: string) =>
    new Promise<string>((resolve, reject) => {
      client.exec(cmd, (e: Error | undefined, s: any) => {
        if (e) return reject(e)
        let out = ''
        s.setEncoding('utf8')
        s.stderr.setEncoding('utf8')
        s.on('data', (d: string) => (out += d))
        s.stderr.on('data', (d: string) => (out += d))
        s.on('close', (code: number) => (code === 0 ? resolve(out) : reject(new Error(`remote exit ${code}: ${out.slice(-600)}`))))
        s.end()
      })
    })
  const put = (local: string, remote: string) =>
    new Promise<void>((resolve, reject) => {
      client.sftp((e: Error | undefined, sftp: any) => {
        if (e) return reject(e)
        sftp.fastPut(local, remote, (err: Error | null) => (err ? reject(err) : resolve()))
      })
    })
  return ready.then(() => ({
    exec,
    put,
    async putAtomic(local, remote) {
      await put(local, remote + '.incoming')
      await exec(`mv -f ${shq(remote + '.incoming')} ${shq(remote)}`)
    },
    close: () => client.end()
  }))
}
