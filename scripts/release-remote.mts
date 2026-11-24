// 只发布远端包（DESIGN-UPDATE.md §6 E 组）——不重新组 cc2desk 版本。
//
//   npx tsx scripts/release-remote.mts [--platforms linux-x64] [--upload]
//
//   默认只打 linux-x64；要 ARM / musl 用 --platforms 显式指定（每个平台首次要下 160MB+）。
//
//   无 --upload：只在本机生成/补齐 dist/release/site/remote/ 下的包并签出 index.json
//   --upload：    传到服务器（已有的包跳过），索引最后传并 HTTP 回读验签
//
// 平台二进制只随 SDK 版本变、本地已有的不重打；所以日常 cc2desk 发版用
// release.mts（默认顺带做这件事），这个脚本用于"只想补远端包"的场合。
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { REMOTE_PLATFORMS, DEFAULT_REMOTE_PLATFORMS, signManifest, parseRemoteIndex, type RemotePlatform } from '../src/main/pure/update'
import { UPDATE_PUBKEY_SPKI_B64 } from '../src/main/update-pubkey'
import { openServer, type ReleaseServerCfg } from './release-server.mts'
import { buildRemotePackages, uploadRemotePackages, REMOTE_DIR_NAME } from './remote-bundle.mts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DIST = path.join(ROOT, 'dist', 'release')
const argv = process.argv.slice(2)
const opt = (n: string): string | undefined => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : undefined
}
const UPLOAD = argv.includes('--upload')
const log = (s: string) => console.log(s)

function die(msg: string): never {
  console.error('\n[remote] 失败：' + msg)
  process.exit(1)
}

const sdkVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json'), 'utf8')).version
const platforms = (opt('--platforms') || DEFAULT_REMOTE_PLATFORMS.join(','))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean) as RemotePlatform[]
for (const p of platforms) if (!(REMOTE_PLATFORMS as readonly string[]).includes(p)) die(`不支持的平台：${p}`)

const serverCfgPath = path.join(ROOT, '_pw', 'release-server.json')
const serverCfg: ReleaseServerCfg = fs.existsSync(serverCfgPath) ? JSON.parse(fs.readFileSync(serverCfgPath, 'utf8')) : {}
const keyPath = path.join(ROOT, '_pw', 'update-signing-key.pem')
if (!fs.existsSync(keyPath)) die('没有签名私钥 _pw/update-signing-key.pem')
const privateKey = fs.readFileSync(keyPath, 'utf8')
if (UPLOAD && (!serverCfg.baseUrl || !serverCfg.host || !serverCfg.remoteDir)) die('上传需要 _pw/release-server.json（baseUrl/host/remoteDir）')

const outDir = path.join(DIST, 'site', REMOTE_DIR_NAME)
log(`[remote] SDK ${sdkVersion}，平台：${platforms.join(', ')}`)
const idx = await buildRemotePackages({
  outDir,
  workRoot: path.join(DIST, 'remote-work'),
  sdkVersion,
  platforms,
  log
})
const indexPath = path.join(outDir, 'index.json')
fs.writeFileSync(indexPath, JSON.stringify(signManifest(idx, privateKey)))
const back = parseRemoteIndex(fs.readFileSync(indexPath, 'utf8'), UPDATE_PUBKEY_SPKI_B64)
if (back.bins.length !== platforms.length) die('索引自检失败')
log(`[remote] 索引已签名：${indexPath}（bins ${back.bins.length}，js ${back.js.length}）`)

if (UPLOAD) {
  const base = String(serverCfg.baseUrl).replace(/\/+$/, '')
  const srv = await openServer(serverCfg)
  try {
    log(`[remote] 上传到 ${base}`)
    await uploadRemotePackages(idx, outDir, srv, String(serverCfg.remoteDir), base, log)
  } finally {
    srv.close()
  }
}
log('\n[remote] OK')
