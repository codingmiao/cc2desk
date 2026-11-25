// 发布脚本共用的"静态更新服务器"访问层：HTTP 读 + SSH 写（系统 ssh，公钥登录，不走密码）。
// 主机/端口/目录只从 _pw/release-server.json 读，调用方传对象进来；私钥默认 ~/.ssh/cc2desk-release（不进 git）。
import { spawn, spawnSync, type ChildProcess } from 'child_process'
import fs from 'fs'
import http from 'http'
import https from 'https'
import os from 'os'
import path from 'path'

export interface ReleaseServerCfg {
  baseUrl?: string // 浏览器/客户端访问地址，如 http://host:port/cc2desk
  host?: string // SSH 主机
  port?: number
  user?: string
  key?: string // 私钥文件；缺省 ~/.ssh/cc2desk-release
  ssh?: string // ssh 可执行文件；缺省先找 PATH 上的，再找 Git for Windows 自带的
  remoteDir?: string // 站点根在服务器上的目录
}

const GIT_SSH = 'C:\\Program Files\\Git\\usr\\bin\\ssh.exe'
const DEFAULT_KEY = path.join(os.homedir(), '.ssh', 'cc2desk-release')

// 找得到、起得来的 ssh；都找不到就报错并说明怎么指定
export function resolveSsh(explicit?: string): string {
  const cands = [explicit, process.env.CC2DESK_SSH, 'ssh', GIT_SSH].filter((x): x is string => !!x)
  for (const c of cands) {
    const r = spawnSync(c, ['-V'], { encoding: 'utf8', windowsHide: true })
    if (!r.error) return c
  }
  throw new Error('找不到 ssh（PATH 上没有，' + GIT_SSH + ' 也没有）。装 Git for Windows 或 OpenSSH，或在 _pw/release-server.json 里写 "ssh": "<ssh.exe 路径>"')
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

// 一次调用一条 ssh 进程（BatchMode：密钥不通就直接失败，绝不会卡在密码提示上）。
// 命令和远端路径作为独立参数交给 ssh，由远端 shell 解释，所以路径用 shq 转义。
export function openServer(cfg: ReleaseServerCfg): Promise<ReleaseServer> {
  const ssh = resolveSsh(cfg.ssh)
  if (!cfg.host || !cfg.user) throw new Error('release-server.json 缺 host / user')
  const key = cfg.key || DEFAULT_KEY
  if (!fs.existsSync(key)) throw new Error(`找不到私钥 ${key}（公钥要已在服务器 ~/.ssh/authorized_keys 里）`)
  const base = [
    '-p',
    String(cfg.port || 22),
    '-i',
    key,
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'ConnectTimeout=20',
    `${cfg.user}@${cfg.host}`
  ]
  const run = (remoteCmd: string, stdinFile?: string): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      const child: ChildProcess = spawn(ssh, [...base, '--', remoteCmd], { stdio: [stdinFile ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true })
      let out = ''
      let err = ''
      let done = false
      const fail = (msg: string) => {
        if (done) return
        done = true
        reject(new Error(msg))
      }
      // stderr 只用于报错：服务器登录横幅也走 stderr，不能混进命令输出
      child.stdout!.setEncoding('utf8')
      child.stderr!.setEncoding('utf8')
      child.stdout!.on('data', (d: string) => (out += d))
      child.stderr!.on('data', (d: string) => (err += d))
      child.on('error', (e) => fail(`ssh 起不来（${ssh}）：${e.message}`))
      child.on('close', (code) => {
        if (done) return
        done = true
        if (code === 0) return resolve(out)
        const tail = err.replace(/^Authorized users only.*$/m, '').trim().slice(-600)
        reject(new Error(`ssh exit ${code}：${tail || `没有输出（stdout ${out.length} 字节）`}`))
      })
      if (stdinFile) {
        // 文件读不出（路径错）会让 ssh 以 0 退出但只传了半截：记下来，close 时判失败
        const rs = fs.createReadStream(stdinFile)
        rs.on('error', (e) => {
          fail(`读不了要上传的文件 ${stdinFile}：${e.message}`)
          child.kill()
        })
        rs.pipe(child.stdin!)
      }
    })
  const put = (local: string, remote: string) => run(`cat > ${shq(remote)}`, local).then(() => undefined)
  return Promise.resolve({
    exec: (cmd: string) => run(cmd),
    put,
    async putAtomic(local, remote) {
      await put(local, remote + '.incoming')
      await run(`mv -f ${shq(remote + '.incoming')} ${shq(remote)}`)
    },
    close: () => {}
  })
}
