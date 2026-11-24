// 校验一个更新服务器（DESIGN-UPDATE.md §7）：经过真实的 HTTP（nginx 等）把签名清单拉回来
// 用内置公钥验签，再抽样下载文件比对 sha256，远端包索引同样验签。
//
//   npx tsx scripts/verify-site.mts <baseUrl> [--channel stable] [--full] [--remote-full] [--sample 40]
//
//   --full        清单里每个文件都下回来校验（含 zip；默认随机抽 N 个，必含 cc2desk.exe）
//   --remote-full 远端包每个都下回来校验（默认只验索引）
// 退出码 0 = 全部通过。只读，不接触任何机密。
import crypto from 'crypto'
import http from 'http'
import https from 'https'
import zlib from 'zlib'
import { UPDATE_PUBKEY_SPKI_B64 } from '../src/main/update-pubkey'
import { UPDATE_PLATFORM, parseChannel, parseRemoteIndex, formatBytes, type ManifestFile } from '../src/main/pure/update'

const REMOTE_DIR_NAME = 'remote'

const argv = process.argv.slice(2)
const BASE = (argv.find((a) => !a.startsWith('--')) || '').replace(/\/+$/, '')
const CHANNEL = argv.includes('--channel') ? argv[argv.indexOf('--channel') + 1] : 'stable'
const FULL = argv.includes('--full')
const REMOTE_FULL = argv.includes('--remote-full')
const SAMPLE = Number(argv.includes('--sample') ? argv[argv.indexOf('--sample') + 1] : 40)
if (!BASE) {
  console.error('用法：npx tsx scripts/verify-site.mts <baseUrl> [--channel stable] [--full] [--remote-full] [--sample N]')
  process.exit(2)
}

function get(url: string): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : http
    const req = mod.get(url, { headers: { 'cache-control': 'no-cache' } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume()
        return reject(new Error(`HTTP ${res.statusCode} ${url}`))
      }
      resolve(res)
    })
    req.on('error', reject)
    req.setTimeout(60000, () => req.destroy(new Error(`超时 ${url}`)))
  })
}
async function hashStream(url: string, gunzip: boolean): Promise<{ hex: string; raw: number; wire: number; ms: number }> {
  const t0 = Date.now()
  const res = await get(url)
  const h = crypto.createHash('sha256')
  let wire = 0
  let raw = 0
  const out = gunzip ? zlib.createGunzip() : null
  if (out) out.on('data', (c: Buffer) => { h.update(c); raw += c.length })
  for await (const c of res) {
    wire += c.length
    if (out) out.write(c)
    else { h.update(c as Buffer); raw += c.length }
  }
  if (out) {
    out.end()
    await new Promise<void>((r) => out.end(() => r()))
  }
  return { hex: h.digest('hex'), raw, wire, ms: Date.now() - t0 }
}

let bad = 0
const ok = (m: string) => console.log(`ok    ${m}`)
const fail = (m: string) => {
  bad++
  console.log(`FAIL  ${m}`)
}

async function fetchText(url: string): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of await get(url)) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

const chUrl = `${BASE}/channels/${CHANNEL}.json?t=${Date.now()}`
let manifest
try {
  manifest = parseChannel(await fetchText(chUrl), UPDATE_PUBKEY_SPKI_B64)
  ok(`channels/${CHANNEL}.json 验签通过：${manifest.version}，${manifest.files.length} 个文件，发布于 ${manifest.publishedAt}`)
} catch (e) {
  fail(`channels/${CHANNEL}.json：${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
}

// 抽样：必含 cc2desk.exe（不可压缩、最大的那个），其余随机
type Pick = { file: ManifestFile; zip?: boolean }
const picks: Pick[] = manifest.files.map((file) => ({ file }))
if (!FULL) {
  const exe = manifest.files.filter((f) => f.path === 'cc2desk.exe')
  const gz = manifest.files.filter((f) => f.gz)
  const plain = manifest.files.filter((f) => !f.gz && f.path !== 'cc2desk.exe')
  const rnd = <T,>(arr: T[], n: number): T[] => {
    const a = [...arr]
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[a[i], a[j]] = [a[j], a[i]]
    }
    return a.slice(0, n)
  }
  const half = Math.max(1, Math.floor(SAMPLE / 2))
  picks.length = 0
  picks.push(...exe.map((file) => ({ file })), ...rnd(gz, half).map((file) => ({ file })), ...rnd(plain, SAMPLE - half).map((file) => ({ file })))
}
const relBase = `${BASE}/releases/${manifest.version}/${UPDATE_PLATFORM}`
for (const { file } of picks) {
  const url = `${relBase}/files/${file.path}${file.gz ? '.gz' : ''}`
  try {
    const h = await hashStream(url, !!file.gz)
    if (h.hex === file.sha256 && h.raw === file.size) ok(`${file.path}${file.gz ? ' (gz)' : ''} ${formatBytes(h.raw)}（线上 ${formatBytes(h.wire)}，${h.ms}ms）`)
    else fail(`${file.path}：线上 ${h.hex.slice(0, 12)}…/${h.raw} 字节，清单 ${file.sha256.slice(0, 12)}…/${file.size} 字节`)
  } catch (e) {
    fail(`${file.path}：${e instanceof Error ? e.message : String(e)}`)
  }
}
if (manifest.zip) {
  const url = `${relBase}/${manifest.zip.name}`
  if (FULL) {
    try {
      const h = await hashStream(url, false)
      if (h.hex === manifest.zip.sha256 && h.raw === manifest.zip.size) ok(`${manifest.zip.name} ${formatBytes(h.raw)}（${h.ms}ms）`)
      else fail(`${manifest.zip.name}：线上哈希/大小与清单不符`)
    } catch (e) {
      fail(`${manifest.zip.name}：${e instanceof Error ? e.message : String(e)}`)
    }
  } else {
    try {
      const res = await get(url)
      const len = Number(res.headers['content-length'])
      res.destroy()
      if (len === manifest.zip.size) ok(`${manifest.zip.name} 存在，大小 ${formatBytes(len)}（--full 才校验内容）`)
      else fail(`${manifest.zip.name}：线上 ${len} 字节，清单 ${manifest.zip.size}`)
    } catch (e) {
      fail(`${manifest.zip.name}：${e instanceof Error ? e.message : String(e)}`)
    }
  }
}

// 远端包索引
try {
  const idx = parseRemoteIndex(await fetchText(`${BASE}/${REMOTE_DIR_NAME}/index.json?t=${Date.now()}`), UPDATE_PUBKEY_SPKI_B64)
  ok(`remote/index.json 验签通过：bins ${idx.bins.map((b) => b.platform).join(', ')}，js ${idx.js.map((j) => j.file).join(', ')}`)
  for (const p of [...idx.bins, ...idx.js]) {
    const url = `${BASE}/${REMOTE_DIR_NAME}/${p.file}`
    try {
      if (REMOTE_FULL) {
        const h = await hashStream(url, false)
        if (h.hex === p.sha256 && h.raw === p.size) ok(`remote/${p.file} ${formatBytes(h.raw)}（${h.ms}ms）`)
        else fail(`remote/${p.file}：线上哈希/大小与索引不符`)
      } else {
        const res = await get(url)
        const len = Number(res.headers['content-length'])
        res.destroy()
        if (len === p.size) ok(`remote/${p.file} 存在，大小 ${formatBytes(len)}（--remote-full 才校验内容）`)
        else fail(`remote/${p.file}：线上 ${len} 字节，索引 ${p.size}`)
      }
    } catch (e) {
      fail(`remote/${p.file}：${e instanceof Error ? e.message : String(e)}`)
    }
  }
} catch (e) {
  const msg = `remote/index.json 不可用（${e instanceof Error ? e.message : String(e)}）`
  if (REMOTE_FULL || argv.includes('--require-remote')) fail(msg)
  else console.log(`--    ${msg}`)
}

console.log(bad ? `\n${bad} 项失败` : '\n全部通过')
process.exit(bad ? 1 : 0)
