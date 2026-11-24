// cc2desk 发布脚本（DESIGN-UPDATE.md §7）。
//
//   npx tsx scripts/release.mts [--version X] [--channel stable] [--notes "..."]
//                              [--skip-build] [--from-stage] [--stage-only]
//                              [--no-zip] [--upload] [--force]
//                              [--no-remote] [--remote-platforms linux-x64]
//
// 步骤：构建 → 干净组包 dist/release/pkg/<v>/ → 写 update-server.json + 本地清单 →
//       站点树 dist/release/site/（gzip 文件 + 签名 channel + zip + 远端包 remote/）→ 可选上传。
//
// 远端包（E 组，见 remote-bundle.mts）：SDK 的 linux 依赖闭包，按 SDK 版本 + 平台命名，
// 本地已有不重打、服务器已有不重传；--no-remote 跳过。只想补远端包用 release-remote.mts。
//
// 机密只从本地读，绝不进产物之外的任何地方：
//   _pw/release-server.json        发布机 SSH + baseUrl（写进包的 update-server.json 只有 baseUrl）
//   _pw/update-signing-key.pem     ed25519 签名私钥
import { execFileSync } from 'child_process'
import { createRequire } from 'module'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import zlib from 'zlib'
import {
  UPDATE_PLATFORM,
  UPDATER_VERSION,
  UPDATE_FORMAT,
  MANIFEST_NAME,
  REMOTE_PLATFORMS,
  DEFAULT_REMOTE_PLATFORMS,
  cmpVersion,
  emptyManifest,
  hashBuffer,
  hashFile,
  listFiles,
  parseChannel,
  parseRemoteIndex,
  signManifest,
  type ManifestFile,
  type RemotePlatform,
  type RemoteIndex,
  type UpdateManifest
} from '../src/main/pure/update'
import { UPDATE_PUBKEY_SPKI_B64 } from '../src/main/update-pubkey'
import { openServer, fetchText, shq, type ReleaseServerCfg } from './release-server.mts'
import { buildRemotePackages, uploadRemotePackages, REMOTE_DIR_NAME } from './remote-bundle.mts'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DIST = path.join(ROOT, 'dist', 'release')
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')

// ---- 参数 ----
const argv = process.argv.slice(2)
const flag = (n: string) => argv.includes(n)
const opt = (n: string): string | undefined => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : undefined
}
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const VERSION = opt('--version') || pkg.version
const CHANNEL = opt('--channel') || 'stable'
const NOTES = opt('--notes') || ''
const DO_BUILD = !flag('--skip-build') && !flag('--from-stage')
const FROM_STAGE = flag('--from-stage')
const STAGE_ONLY = flag('--stage-only')
const NO_ZIP = flag('--no-zip')
const UPLOAD = flag('--upload')
const FORCE = flag('--force')
const NO_REMOTE = flag('--no-remote')
const REMOTE_PLATFORM_LIST = (opt('--remote-platforms') || DEFAULT_REMOTE_PLATFORMS.join(','))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean) as RemotePlatform[]

if (!/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(VERSION)) die(`版本号非法：${VERSION}`)
for (const p of REMOTE_PLATFORM_LIST) if (!(REMOTE_PLATFORMS as readonly string[]).includes(p)) die(`不支持的远端平台：${p}`)

function die(msg: string): never {
  console.error('\n[release] 失败：' + msg)
  process.exit(1)
}
function step(s: string) {
  console.log('\n[release] ' + s)
}
function sh(cmd: string, args: string[], cwd = ROOT) {
  execFileSync(cmd, args, { cwd, stdio: 'inherit', windowsHide: true })
}

const serverCfgPath = path.join(ROOT, '_pw', 'release-server.json')
const keyPath = path.join(ROOT, '_pw', 'update-signing-key.pem')
const serverCfg: ReleaseServerCfg = fs.existsSync(serverCfgPath) ? JSON.parse(fs.readFileSync(serverCfgPath, 'utf8')) : {}
const privateKey = fs.existsSync(keyPath) ? fs.readFileSync(keyPath, 'utf8') : ''

// ---- 1. 构建 ----
if (DO_BUILD) {
  step('构建 main/preload/renderer + daemon')
  sh(process.execPath, [path.join(ROOT, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js'), 'build'])
  sh(process.execPath, [path.join(ROOT, 'scripts', 'build-daemon.mjs')])
}
for (const req of ['out/main/index.js', 'out/preload/index.js', 'out/renderer/index.html', 'resources/daemon/cc2desk-serve.mjs']) {
  if (!FROM_STAGE && !fs.existsSync(path.join(ROOT, req))) die(`缺少构建产物 ${req}，先 npm run build / npm run build:daemon`)
}
if (UPLOAD && (!privateKey || !serverCfg.baseUrl || !serverCfg.host)) {
  die('上传需要 _pw/update-signing-key.pem 与 _pw/release-server.json（baseUrl/host/…）')
}

// ---- 2. 组包 ----
const PKG = path.join(DIST, 'pkg', VERSION)
const APP = path.join(PKG, 'resources', 'app')
if (!FROM_STAGE) {
  step(`组包 → ${PKG}`)
  fs.rmSync(PKG, { recursive: true, force: true })
  fs.mkdirSync(PKG, { recursive: true })

  const electronDist = path.join(ROOT, 'node_modules', 'electron', 'dist')
  fs.cpSync(electronDist, PKG, {
    recursive: true,
    filter: (src) => !src.endsWith('electron.exe') && !src.endsWith('default_app.asar')
  })
  const exe = path.join(PKG, 'cc2desk.exe')
  fs.copyFileSync(path.join(electronDist, 'electron.exe'), exe)
  const { rcedit } = require('rcedit') as { rcedit: (exe: string, o: Record<string, unknown>) => Promise<void> }
  // 不往 exe 里写版本号：写了 = 每个版本的 cc2desk.exe（180MB，不可压缩）都不一样，
  // 增量更新就退化成每次重下 180MB。真实版本以 resources/app/package.json 为准（应用内显示的也是它）。
  await rcedit(exe, {
    icon: path.join(ROOT, 'build', 'icons', 'icon.ico'),
    'version-string': {
      FileDescription: 'cc2desk',
      ProductName: 'cc2desk',
      CompanyName: 'cc2desk',
      OriginalFilename: 'cc2desk.exe'
    }
  })

  fs.mkdirSync(APP, { recursive: true })
  fs.cpSync(path.join(ROOT, 'out'), path.join(APP, 'out'), { recursive: true })
  fs.writeFileSync(
    path.join(APP, 'package.json'),
    JSON.stringify({ name: 'cc2desk', version: VERSION, main: './out/main/index.js', author: pkg.author, license: pkg.license }, null, 2)
  )
  for (const ic of ['icon.ico', 'icon.png']) fs.copyFileSync(path.join(ROOT, 'build', 'icons', ic), path.join(APP, ic))
  fs.mkdirSync(path.join(APP, 'updater'), { recursive: true })
  fs.copyFileSync(path.join(ROOT, 'src', 'updater', 'apply.cjs'), path.join(APP, 'updater', 'apply.cjs'))
  fs.mkdirSync(path.join(APP, 'resources', 'daemon'), { recursive: true })
  fs.copyFileSync(path.join(ROOT, 'resources', 'daemon', 'cc2desk-serve.mjs'), path.join(APP, 'resources', 'daemon', 'cc2desk-serve.mjs'))

  // 运行时依赖闭包（SDK/ssh2…）+ node-pty 精简版
  const { copyClosure, closure } = require('./bundle-portable-deps.js') as {
    copyClosure: (dst: string) => { copied: number }
    closure: () => string[]
  }
  const NM = path.join(APP, 'node_modules')
  const { copied } = copyClosure(NM)
  const ptySrc = path.join(ROOT, 'node_modules', 'node-pty')
  const ptyDst = path.join(NM, 'node-pty')
  fs.mkdirSync(ptyDst, { recursive: true })
  for (const f of ['package.json', 'LICENSE']) if (fs.existsSync(path.join(ptySrc, f))) fs.copyFileSync(path.join(ptySrc, f), path.join(ptyDst, f))
  fs.cpSync(path.join(ptySrc, 'lib'), path.join(ptyDst, 'lib'), { recursive: true })
  fs.cpSync(path.join(ptySrc, 'prebuilds', 'win32-x64'), path.join(ptyDst, 'prebuilds', 'win32-x64'), {
    recursive: true,
    filter: (src) => !src.endsWith('.pdb')
  })
  console.log(`  node_modules：闭包 ${copied} 个包（${closure().length} 个顶层闭包项）+ node-pty`)

  // 默认更新服务器（只有 baseUrl，没有任何凭据）
  fs.writeFileSync(
    path.join(APP, 'update-server.json'),
    JSON.stringify({ url: serverCfg.baseUrl || '', channel: CHANNEL }, null, 2)
  )
  if (!serverCfg.baseUrl) console.warn('  ！没有 _pw/release-server.json，包内默认更新地址为空（用户需自行配置）')
}

for (const req of ['cc2desk.exe', 'resources/app/out/main/index.js', 'resources/app/updater/apply.cjs']) {
  if (!fs.existsSync(path.join(PKG, req))) die(`组包不完整，缺 ${req}`)
}
if (STAGE_ONLY) {
  console.log('\n[release] --stage-only：止于组包。')
  process.exit(0)
}

// ---- 3. 清单 ----
step('生成清单 ' + MANIFEST_NAME)
const manifestPathRel = `resources/app/${MANIFEST_NAME}`
const all = listFiles(PKG).filter((p) => p !== manifestPathRel)
if (all.some((p) => /^(\.cc2desk-update|data)\//i.test(p) || /\.(jsonl|bak)$/i.test(p))) die('包内混入运行期文件（data/ 或 *.jsonl/*.bak）')

const fileEntries: ManifestFile[] = []
for (const rel of all) {
  const abs = path.join(PKG, ...rel.split('/'))
  fileEntries.push({ path: rel, size: fs.statSync(abs).size, sha256: await hashFile(abs) })
}
const manifest: UpdateManifest = {
  ...emptyManifest(),
  version: VERSION,
  minUpdater: UPDATER_VERSION,
  publishedAt: new Date().toISOString(),
  notes: NOTES,
  files: fileEntries
}
// 包内本地清单（不含它自己）
fs.writeFileSync(
  path.join(APP, MANIFEST_NAME),
  JSON.stringify({ format: UPDATE_FORMAT, product: 'cc2desk', version: VERSION, platform: UPDATE_PLATFORM, files: fileEntries }, null, 1)
)
console.log(`  ${fileEntries.length} 个文件，共 ${(fileEntries.reduce((a, f) => a + f.size, 0) / 1048576).toFixed(1)}MB`)

// ---- 4. 站点树 ----
step('生成站点树 dist/release/site')
const SITE = path.join(DIST, 'site')
const RELDIR = path.join(SITE, 'releases', VERSION, UPDATE_PLATFORM)
fs.rmSync(RELDIR, { recursive: true, force: true })
fs.mkdirSync(path.join(RELDIR, 'files'), { recursive: true })
const INCOMPRESSIBLE = /\.(exe|dll|node|pak|dat|bin|zip|png|jpg|jpeg|gif|webp|woff2?|ttf|otf|ico|jar)$/i

let gzCount = 0
let rawBytes = 0
let servedBytes = 0
const t0 = Date.now()
for (const f of fileEntries) {
  const src = path.join(PKG, ...f.path.split('/'))
  rawBytes += f.size
  let gz = false
  if (!INCOMPRESSIBLE.test(f.path)) {
    const z = zlib.gzipSync(fs.readFileSync(src), { level: f.size < 1 << 20 ? 9 : 6 })
    if (z.length < f.size * 0.9) {
      const dst = path.join(RELDIR, 'files', ...f.path.split('/'))
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.writeFileSync(dst + '.gz', z)
      f.gz = true
      gz = true
      gzCount++
      servedBytes += z.length
    }
  }
  if (!gz) {
    const dst = path.join(RELDIR, 'files', ...f.path.split('/'))
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.copyFileSync(src, dst)
    servedBytes += f.size
  }
}
console.log(`  文件 ${fileEntries.length} 个（gzip ${gzCount} 个），原始 ${(rawBytes / 1048576).toFixed(1)}MB → 服务端 ${(servedBytes / 1048576).toFixed(1)}MB，${((Date.now() - t0) / 1000).toFixed(1)}s`)

if (!NO_ZIP) {
  step('打全量 zip')
  const zipName = `cc2desk-${VERSION}-${UPDATE_PLATFORM}.zip`
  const zipPath = path.join(RELDIR, zipName)
  fs.rmSync(zipPath, { force: true })
  sh(TAR, ['-a', '-c', '-f', zipPath, '-C', PKG, '.'])
  manifest.zip = { name: zipName, size: fs.statSync(zipPath).size, sha256: await hashFile(zipPath) }
  console.log(`  ${zipName} ${(manifest.zip.size / 1048576).toFixed(1)}MB`)
}

if (!privateKey) die('没有签名私钥 _pw/update-signing-key.pem，无法发布（--stage-only 可只组包）')

// ---- 4b. 远端包 ----
// SDK 版本取自 node_modules（与客户端 remote.ts 的 sdkVersion() 同源）。本地已有的包不重打，
// 所以只有"SDK 升级 / 新平台"才会真的跑 npm（几分钟）；index.json 每次按现存文件重签。
let remoteIndex: RemoteIndex | null = null
if (!NO_REMOTE) {
  step('远端包 dist/release/site/remote')
  const sdkVersion = (JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json'), 'utf8')) as { version?: string }).version
  if (!sdkVersion) die('读不到 @anthropic-ai/claude-agent-sdk 的版本')
  remoteIndex = await buildRemotePackages({
    outDir: path.join(SITE, REMOTE_DIR_NAME),
    workRoot: path.join(DIST, 'remote-work'),
    sdkVersion,
    platforms: REMOTE_PLATFORM_LIST,
    log: (s: string) => console.log('  ' + s)
  })
  const rp = path.join(SITE, REMOTE_DIR_NAME, 'index.json')
  fs.writeFileSync(rp, JSON.stringify(signManifest(remoteIndex, privateKey)))
  parseRemoteIndex(fs.readFileSync(rp, 'utf8'), UPDATE_PUBKEY_SPKI_B64)
  console.log(`  index.json 已签名（bins ${remoteIndex.bins.length}，js ${remoteIndex.js.length}）`)
}

const channel = signManifest(manifest, privateKey)
fs.mkdirSync(path.join(SITE, 'channels'), { recursive: true })
const channelPath = path.join(SITE, 'channels', `${CHANNEL}.json`)
fs.writeFileSync(channelPath, JSON.stringify(channel))
// 自检：用内置公钥验一遍
const back = parseChannel(fs.readFileSync(channelPath, 'utf8'), UPDATE_PUBKEY_SPKI_B64)
if (back.version !== VERSION || back.files.length !== fileEntries.length) die('签名自检失败')
console.log(`  channels/${CHANNEL}.json 已签名（${(fs.statSync(channelPath).size / 1024).toFixed(1)}KB，自检通过）`)

// ---- 5. 上传 ----
if (UPLOAD) {
  const base = String(serverCfg.baseUrl).replace(/\/+$/, '')
  const remoteDir = String(serverCfg.remoteDir)
  step(`上传到 ${base}`)
  // 防误覆盖：服务器上同通道已是同版或更高版 → 拒绝（--force 才覆盖）
  if (!FORCE) {
    try {
      const cur = parseChannel(await fetchText(`${base}/channels/${CHANNEL}.json?t=${Date.now()}`), UPDATE_PUBKEY_SPKI_B64)
      if (cmpVersion(cur.version, VERSION) >= 0) die(`服务器 ${CHANNEL} 通道已是 ${cur.version}，拒绝覆盖 ${VERSION}（用 --force）`)
      console.log(`  服务器当前 ${cur.version} → 发布 ${VERSION}`)
    } catch (e) {
      if (e instanceof Error && /签名|清单|格式|platform/.test(e.message)) die('服务器上的 channel 验签失败：' + e.message)
      console.log('  服务器上还没有可用的 ' + CHANNEL + ' channel')
    }
  }
  // 只打本次发布的版本目录（站点树里可能还留着本地测试过的其它版本）
  const tarPath = path.join(DIST, `upload-${VERSION}.tar.gz`)
  fs.rmSync(tarPath, { force: true })
  sh(TAR, ['-c', '-z', '-f', tarPath, '-C', path.join(SITE, 'releases'), VERSION])
  const srv = await openServer(serverCfg)
  try {
    // 远端包先传（已有的跳过）：新版本的客户端一连远端就要用，必须早于 channel 指针
    const ri = remoteIndex
    if (ri) await uploadRemotePackages(ri, path.join(SITE, REMOTE_DIR_NAME), srv, remoteDir, base, (s: string) => console.log('  ' + s))

    const remoteTar = `/tmp/cc2desk-release-${VERSION}-${Date.now()}.tar.gz`
    const t0 = Date.now()
    console.log(`  上传 ${(fs.statSync(tarPath).size / 1048576).toFixed(1)}MB …`)
    await srv.put(tarPath, remoteTar)
    console.log(`  上传完成 ${((Date.now() - t0) / 1000).toFixed(0)}s，服务器端解包…`)
    // 文件先落地（临时目录解包后改名，避免半截目录被看到）；channel 最后单独传，保证指针永远晚于内容
    const verDir = shq(remoteDir + '/releases/' + VERSION)
    const tmpDir = shq(remoteDir + '/.incoming-' + VERSION)
    console.log(
      (
        await srv.exec(
          `rm -rf ${tmpDir} ${verDir}.new && mkdir -p ${tmpDir} ${shq(remoteDir + '/channels')} ${shq(remoteDir + '/releases')} && ` +
            `tar -xzf ${shq(remoteTar)} -C ${tmpDir} && rm -f ${shq(remoteTar)} && ` +
            `mv ${tmpDir}/${shq(VERSION)} ${verDir}.new && rmdir ${tmpDir} && rm -rf ${verDir} && mv ${verDir}.new ${verDir} && ` +
            `du -sh ${verDir}`
        )
      ).trim()
    )
    await srv.putAtomic(channelPath, `${remoteDir}/channels/${CHANNEL}.json`)
    const live = parseChannel(await fetchText(`${base}/channels/${CHANNEL}.json?t=${Date.now()}`), UPDATE_PUBKEY_SPKI_B64)
    if (live.version !== VERSION) die(`上传后校验不符：服务器 ${live.version}`)
    console.log(`  完成：${base}/channels/${CHANNEL}.json → ${live.version}（${live.files.length} 个文件）`)
  } finally {
    srv.close()
    fs.rmSync(tarPath, { force: true })
  }
}

console.log(`\n[release] OK  v${VERSION}  pkg=${PKG}  site=${SITE}`)
