// cc2desk 部署脚本 —— 三个入口，对应三句口头指令：
//
//   打个包   npx tsx scripts/deploy.mts pack
//            构建 → 干净组包 → dist/cc2desk-win2.zip（平铺：解压出来就是 cc2desk.exe、resources\…）
//            → 解压到项目外的临时目录冒烟启动。不碰 dist/cc2desk-win2。
//            一开始就删掉旧 zip：中途失败不会留下一个"看起来是新"的旧包。
//            旁边写 dist/cc2desk-win2.zip.txt（版本、提交、时间、大小、sha256）。
//
//   部署     npx tsx scripts/deploy.mts deploy [--to <dir>]
//            把 zip 解压覆盖到 dist/cc2desk-win2（保留 data/）；resources\app 里 zip 没有的旧文件清掉。
//            有 cc2desk.exe 正从该目录运行 → 拒绝，先退出它。
//
//   发布     npx tsx scripts/deploy.mts release [--bump] [--notes-file <f>] [--channel stable]
//                                     [--allow-dirty] [--force] [--min-version <v>] [--min-updater <n>]
//            发到静态服务器（地址在 _pw/release-server.json，公钥登录，都不进 git）。步骤：
//            工作区必须干净 → 和服务器上的版本比一下（不比它高就用 --bump 自动升一个补丁号并提交
//            "chore: vX.Y.Z"）→ release.mts --upload → 只读校验线上 → 顺手用同一个包刷新
//            dist/cc2desk-win2.zip。发布说明：--notes-file，否则 _pw/release-notes.md，否则按提交记录生成。
//            --min-version / --min-updater 原样转给 release.mts（在线更新的版本门槛，见那边的头注释）。
import { execFileSync } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createRequire } from 'module'
import { fileURLToPath } from 'url'
import { packApp } from './pack-app.mts'
import { fetchText, type ReleaseServerCfg } from './release-server.mts'
import { cmpVersion, parseChannel } from '../src/main/pure/update'
import { UPDATE_PUBKEY_SPKI_B64 } from '../src/main/update-pubkey'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DIST = path.join(ROOT, 'dist')
const WORK = path.join(DIST, '_pack')
const ZIP = path.join(DIST, 'cc2desk-win2.zip')
const ZIPINFO = ZIP + '.txt'
const TARGET = path.join(DIST, 'cc2desk-win2')
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
const TSX = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
// 包必须自带这些（不靠向上解析到项目根的 node_modules），冒烟前先查
const REQUIRED = [
  'cc2desk.exe',
  'resources/app/out/main/index.js',
  'resources/app/package.json',
  'resources/app/updater/apply.cjs',
  'resources/app/resources/daemon/cc2desk-serve.mjs',
  'resources/app/node_modules/node-pty/prebuilds/win32-x64/conpty.node',
  'resources/app/node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe'
]

// ---- 参数 ----
const argv = process.argv.slice(2)
const flag = (n: string) => argv.includes(n)
const opt = (n: string): string | undefined => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : undefined
}
const CMD = argv[0]

function die(msg: string): never {
  console.error('\n[deploy] 失败：' + msg)
  process.exit(1)
}
function step(s: string) {
  console.log('\n[deploy] ' + s)
}
// 跑子进程，stdout 收回来（trim）；stderr 直接透出
function sh(cmd: string, args: string[], cwd = ROOT): string {
  return execFileSync(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', windowsHide: true }).trim()
}
// 跑子进程，输出全部透出（构建、发布这种要看进度的）
function run(cmd: string, args: string[], cwd = ROOT): void {
  execFileSync(cmd, args, { cwd, stdio: 'inherit', windowsHide: true })
}
const git = (args: string[]): string => sh('git', args)

function pkgVersion(): string {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
}
function rel(dir: string): string {
  return path.relative(ROOT, dir) || '.'
}
function fmtMB(n: number): string {
  return (n / 1048576).toFixed(1) + 'MB'
}
function walk(dir: string, base = dir, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name)
    if (e.isDirectory()) walk(abs, base, out)
    else if (e.isFile()) out.push(path.relative(base, abs).split(path.sep).join('/'))
  }
  return out
}
function isRuntimeFile(p: string): boolean {
  return /^(\.cc2desk-update|data)\//i.test(p) || /\.(jsonl|bak)$/i.test(p)
}
function stamp(): string {
  const d = new Date()
  const p = (x: number) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const serverCfgPath = path.join(ROOT, '_pw', 'release-server.json')
const serverCfg: ReleaseServerCfg = fs.existsSync(serverCfgPath) ? JSON.parse(fs.readFileSync(serverCfgPath, 'utf8')) : {}

// ---- 通用：压 zip / 冒烟 ----

// 平铺 zip：条目就是 cc2desk.exe、resources/…（不带 .\ 或多套一层目录）。先写临时文件，校验过了再改名。
function makeZip(srcDir: string, zipPath: string): number {
  // 临时文件名必须以 .zip 结尾：tar -a 按扩展名定格式，认不出来就静默输出不压缩的包
  const tmp = zipPath.replace(/\.zip$/i, '.new.zip')
  fs.rmSync(tmp, { force: true })
  const top = fs.readdirSync(srcDir)
  sh(TAR, ['-a', '-c', '-f', tmp, '-C', srcDir, ...top])
  // zip 文件头 "PK"；条目里存的是压缩后的大小，加起来远小于原包才说明真压了
  const head = Buffer.alloc(2)
  const fd = fs.openSync(tmp, 'r')
  fs.readSync(fd, head, 0, 2, 0)
  fs.closeSync(fd)
  const zipMB = fs.statSync(tmp).size
  const rawMB = walk(srcDir).reduce((a, r) => a + fs.statSync(path.join(srcDir, ...r.split('/'))).size, 0)
  if (head.toString('latin1') !== 'PK') throw new Error(`压出来的不是 zip 格式（文件头 ${JSON.stringify(head.toString('latin1'))}）`)
  if (zipMB > rawMB * 0.85) throw new Error(`zip 几乎没压缩：${fmtMB(zipMB)}，原包 ${fmtMB(rawMB)}`)
  const entries = sh(TAR, ['-t', '-f', tmp])
    .split(/\r?\n/)
    .map((s) => s.replace(/\\/g, '/').replace(/\/$/, ''))
    .filter(Boolean)
  if (!entries.includes('cc2desk.exe')) throw new Error('zip 根下没有 cc2desk.exe')
  for (const r of REQUIRED) if (!entries.includes(r)) throw new Error(`zip 里缺 ${r}`)
  const leak = entries.filter(isRuntimeFile)
  if (leak.length) throw new Error(`zip 里混入运行期文件：${leak.slice(0, 3).join('，')}`)
  fs.rmSync(zipPath, { force: true })
  fs.renameSync(tmp, zipPath)
  console.log(`  ${rel(zipPath)}  ${fmtMB(fs.statSync(zipPath).size)}  ${entries.length} 个条目`)
  return entries.length
}

function writeZipInfo(zipPath: string, version: string, source: string): void {
  fs.writeFileSync(
    zipPath + '.txt',
    [
      `file:   ${path.basename(zipPath)}`,
      `version: ${version}`,
      `commit: ${git(['rev-parse', '--short', 'HEAD'])}${git(['status', '--porcelain']) ? ' (with uncommitted changes)' : ''}`,
      `built:  ${stamp()}`,
      `size:   ${fmtMB(fs.statSync(zipPath).size)}`,
      `sha256: ${hashFileSync(zipPath)}`,
      `source: ${source}`,
      ''
    ].join('\n')
  )
}
function hashFileSync(f: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')
}

// 解压到项目外的临时目录启动一次（放在项目外：包内缺了依赖时不会向上解析到项目根 node_modules 而蒙混过关）。
// 数据目录在 exe 旁边，所以不碰用户的实例；关掉时临时目录整个删除。
async function smoke(zipPath: string, version: string): Promise<void> {
  const dir = path.join(os.tmpdir(), 'cc2desk-deploy-smoke')
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true })
  try {
    sh(TAR, ['-x', '-f', zipPath, '-C', dir])
    for (const r of REQUIRED) if (!fs.existsSync(path.join(dir, ...r.split('/')))) throw new Error(`解压后缺 ${r}`)
    // 关掉自动检查更新：冒烟只验证包能起、界面能加载，不去连更新服务器
    fs.writeFileSync(
      path.join(dir, 'data', 'cc2desk-settings.json'),
      JSON.stringify({ updateAutoCheck: false, updateAutoDownload: false })
    )
    const { _electron } = require('playwright-core') as typeof import('playwright-core')
    const app = await _electron.launch({ executablePath: path.join(dir, 'cc2desk.exe'), args: [], cwd: dir, timeout: 60000 })
    try {
      const win = await app.firstWindow()
      await win.waitForLoadState('domcontentloaded')
      const ver = (await app.evaluate(({ app: a }) => a.getVersion())) as string
      await win.waitForTimeout(4000)
      const ui = await win.evaluate(() => ({
        hasNew: [...document.querySelectorAll('button')].some((b) => (b.textContent || '').includes('新建会话')),
        len: (document.body.innerText || '').length
      }))
      if (ver !== version) throw new Error(`冒烟实例报的版本是 ${ver}，应为 ${version}`)
      if (!ui.hasNew || ui.len < 20) throw new Error(`界面没加载出来（hasNew=${ui.hasNew}，文本长度 ${ui.len}）`)
      console.log(`[deploy]   冒烟通过：在 ${dir} 启动，版本 ${ver}，界面已加载`)
    } finally {
      await app.close().catch(() => {})
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 })
  }
}

function build(): void {
  step('构建 main/preload/renderer + daemon')
  run(process.execPath, [path.join(ROOT, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js'), 'build'])
  run(process.execPath, [path.join(ROOT, 'scripts', 'build-daemon.mjs')])
}

// ---- pack：打个包 ----
async function cmdPack(): Promise<void> {
  const version = pkgVersion()
  // 先删旧包：之后任何一步失败，都不会留下一个被当成新包的旧 zip
  fs.rmSync(ZIP, { force: true })
  fs.rmSync(ZIP.replace(/\.zip$/i, '.new.zip'), { force: true })
  fs.rmSync(ZIPINFO, { force: true })
  fs.rmSync(WORK, { recursive: true, force: true })
  fs.mkdirSync(WORK, { recursive: true })
  try {
    build()
    step('组包')
    const pkgDir = await packApp({ version, outDir: path.join(WORK, 'pkg'), updateServerUrl: serverCfg.baseUrl, channel: 'stable' })
    const files = walk(pkgDir)
    const leak = files.filter(isRuntimeFile)
    if (leak.length) throw new Error(`组包混入运行期文件：${leak.slice(0, 3).join('，')}`)
    step(`压 ${rel(ZIP)}`)
    makeZip(pkgDir, ZIP)
    step('冒烟：解压到项目外的临时目录启动一次')
    await smoke(ZIP, version)
    writeZipInfo(ZIP, version, 'deploy.mts pack')
    console.log(`\n[deploy] OK  ${rel(ZIP)}  v${version}  提交 ${git(['rev-parse', '--short', 'HEAD'])}`)
    console.log('[deploy] 部署到 dist/cc2desk-win2：先退出 cc2desk，再解压覆盖，或跑 deploy。')
  } finally {
    fs.rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  }
}

// ---- deploy：解压覆盖到 cc2desk-win2 ----
function runningFrom(dir: string): string[] {
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const out = sh(ps, [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    "Get-Process cc2desk -ErrorAction SilentlyContinue | ForEach-Object { $_.Path }"
  ])
  const prefix = path.resolve(dir).toLowerCase() + path.sep
  return out
    .split(/\r?\n/)
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s && (s + path.sep).startsWith(prefix))
}

function removeEmptyDirs(dir: string): void {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) removeEmptyDirs(path.join(dir, e.name))
  }
  if (dir !== TARGET && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
}

function cmdDeploy(to: string): void {
  if (!fs.existsSync(ZIP)) die(`没有 ${rel(ZIP)}，先跑 pack`)
  if (fs.existsSync(ZIPINFO)) console.log(fs.readFileSync(ZIPINFO, 'utf8').trimEnd())
  const hadExe = fs.existsSync(path.join(to, 'cc2desk.exe'))
  if (!hadExe && to === TARGET) console.log(`  ！${rel(to)} 里没有 cc2desk.exe，按全新安装处理`)
  const running = runningFrom(to)
  if (running.length) die(`有 ${running.length} 个 cc2desk.exe 正从 ${rel(to)} 运行，先退出它再部署`)

  step(`解压 ${rel(ZIP)} → ${rel(to)}`)
  const ex = path.join(WORK, 'extract')
  fs.rmSync(WORK, { recursive: true, force: true })
  fs.mkdirSync(ex, { recursive: true })
  try {
    sh(TAR, ['-x', '-f', ZIP, '-C', ex])
    const src = new Set(walk(ex))
    let copied = 0
    for (const r of src) {
      const dst = path.join(to, ...r.split('/'))
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      try {
        fs.copyFileSync(path.join(ex, ...r.split('/')), dst)
      } catch (e) {
        throw new Error(`写 ${r} 失败（文件被占用？还有进程没退出）：${e instanceof Error ? e.message : String(e)}`)
      }
      copied++
    }
    // resources\app 里 zip 没有的文件是上一版留下的（旧的前端资源等），清掉；data/ 等运行期目录不动
    const APP = 'resources/app/'
    let removed = 0
    const appDir = path.join(to, ...APP.split('/'))
    for (const r of walk(appDir)) {
      if (!src.has(APP + r)) {
        fs.rmSync(path.join(appDir, ...r.split('/')))
        removed++
      }
    }
    removeEmptyDirs(appDir)
    const version = JSON.parse(fs.readFileSync(path.join(to, ...'resources/app/package.json'.split('/')), 'utf8')).version
    console.log(`  覆盖 ${copied} 个文件，清掉 ${removed} 个旧文件；data/ 没动`)
    console.log(`\n[deploy] OK  ${rel(to)}  v${version}`)
    const upd = path.join(to, '.cc2desk-update')
    if (fs.existsSync(upd)) console.log('[deploy] 提示：目录里有 .cc2desk-update\\（应用内更新留下的状态/暂存文件），部署后可以删掉。')
    const baks = fs.readdirSync(to).filter((n) => /(_\d+\.bak|\.\d{6,})$/.test(n))
    if (baks.length) console.log(`[deploy] 提示：根目录有 ${baks.length} 个应用内更新留下的备份文件（*.bak 等），可以删掉。`)
  } finally {
    fs.rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  }
}

// ---- release：发布 ----
function bumpPatch(v: string): string {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v)
  if (!m) die(`版本号不是 x.y.z，不自动升：${v}`)
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`
}
function setVersion(newV: string): void {
  // 两个文件都是标准的 2 空格 JSON；先确认原样往返不变，再改，免得顺手把格式改了
  for (const f of ['package.json', 'package-lock.json']) {
    const abs = path.join(ROOT, f)
    const raw = fs.readFileSync(abs, 'utf8')
    const j = JSON.parse(raw)
    if (JSON.stringify(j, null, 2) + '\n' !== raw) die(`${f} 不是标准的 2 空格 JSON，不自动改版本号`)
    j.version = newV
    if (f === 'package-lock.json' && j.packages && j.packages['']) j.packages[''].version = newV
    fs.writeFileSync(abs, JSON.stringify(j, null, 2) + '\n')
  }
}
async function serverVersion(channel: string): Promise<string | null> {
  const base = String(serverCfg.baseUrl).replace(/\/+$/, '')
  try {
    return parseChannel(await fetchText(`${base}/channels/${channel}.json?t=${Date.now()}`), UPDATE_PUBKEY_SPKI_B64).version
  } catch (e) {
    if (e instanceof Error && /签名|清单|格式|platform/.test(e.message)) die(`服务器上的 ${channel} channel 验签失败：${e.message}`)
    return null
  }
}
function autoNotes(): string {
  // 上一个 "chore: vX" 提交之后的所有提交（去掉提交类型前缀）。HEAD 自己就是升版本提交时，
  // --bump 刚提交的那个不算，从再上一个算起。
  const headIsBump = /^chore: v\d/.test(git(['log', '-1', '--format=%s']))
  const bumps = git(['log', '--grep=^chore: v[0-9]', '-n', '2', '--format=%H']).split(/\r?\n/).filter(Boolean)
  const from = headIsBump ? bumps[1] : bumps[0]
  const range = from ? `${from}..HEAD` : 'HEAD'
  const subjects = git(['log', '--format=%s', range])
    .split(/\r?\n/)
    .filter((s) => s && !/^chore: v\d/.test(s))
    .map((s) => '- ' + s.replace(/^[a-z]+(\([^)]*\))?!?:\s*/, ''))
  return ['修复与改进：', ...subjects].join('\n')
}

async function cmdRelease(): Promise<void> {
  const channel = opt('--channel') || 'stable'
  const keyPath = path.join(ROOT, '_pw', 'update-signing-key.pem')
  if (!fs.existsSync(keyPath) || !serverCfg.baseUrl || !serverCfg.host) {
    die('发布需要 _pw/update-signing-key.pem 与 _pw/release-server.json（baseUrl/host/…）')
  }
  if (git(['status', '--porcelain', '--untracked-files=no']) && !flag('--allow-dirty')) {
    die('工作区有未提交的改动，先提交再发布（--allow-dirty 可强行发布）')
  }

  // 先和服务器比版本：不比它高就白构建十分钟，所以放在最前面
  let version = pkgVersion()
  const live = await serverVersion(channel)
  step(`版本：本地 ${version}，服务器 ${channel} ${live ?? '（没有可用的 channel）'}`)
  const needBump = live !== null && cmpVersion(live, version) >= 0
  if (needBump && !flag('--bump')) die(`服务器 ${channel} 已是 ${live}，不比它高。要发就加 --bump（自动升到 ${bumpPatch(version)} 并提交）`)
  if (flag('--bump')) {
    version = bumpPatch(version)
    setVersion(version)
    git(['add', 'package.json', 'package-lock.json'])
    git(['commit', '-m', `chore: v${version}\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`])
    console.log(`  升到 ${version}，已提交 ${git(['rev-parse', '--short', 'HEAD'])}`)
  }

  const notesFile = opt('--notes-file') || path.join(ROOT, '_pw', 'release-notes.md')
  const notes = fs.existsSync(notesFile) ? fs.readFileSync(notesFile, 'utf8').trim() : autoNotes()
  console.log(`\n发布说明（${fs.existsSync(notesFile) ? rel(notesFile) : '按提交记录生成'}）：\n${notes}\n`)

  step('release.mts --upload')
  const args = [TSX, 'scripts/release.mts', '--channel', channel, '--notes', notes, '--upload']
  if (flag('--force')) args.push('--force')
  const minVersion = opt('--min-version')
  if (minVersion) args.push('--min-version', minVersion)
  const minUpdater = opt('--min-updater')
  if (minUpdater) args.push('--min-updater', minUpdater)
  run(process.execPath, args)

  // 到这里线上已经是新版本了，后面的步骤失败都不算发布失败，单独报出来
  let warnings = 0
  try {
    step('只读校验线上')
    run(process.execPath, [TSX, 'scripts/verify-site.mts', String(serverCfg.baseUrl).replace(/\/+$/, ''), '--require-remote'])
  } catch (e) {
    warnings++
    console.error(`\n[deploy] ！线上校验没通过（v${version} 已经发布了）：${e instanceof Error ? e.message.split('\n')[0] : String(e)}`)
  }

  // 刚发出去的那个包顺手做成 zip：dist/cc2desk-win2.zip 永远不会比线上旧
  step(`刷新 ${rel(ZIP)}（与线上 v${version} 同一个包）`)
  const pkgDir = path.join(DIST, 'release', 'pkg', version)
  fs.rmSync(ZIP, { force: true })
  try {
    makeZip(pkgDir, ZIP)
    smoke(ZIP, version)
    writeZipInfo(ZIP, version, `release v${version}`)
  } catch (e) {
    warnings++
    fs.rmSync(ZIP, { force: true })
    console.error(`\n[deploy] ！刷新 zip 失败（v${version} 已经发布了，跑 pack 可以重新打）：${e instanceof Error ? e.message : String(e)}`)
  }

  console.log(`\n[deploy] ${warnings ? '完成（有提示）' : 'OK'}  v${version} 已发布到 ${serverCfg.baseUrl}（${channel}）`)
  if (!warnings) console.log(`[deploy] ${rel(ZIP)} 已刷新为同一个包；要装进 dist/cc2desk-win2，先退出 cc2desk 再跑 deploy。`)
  if (warnings) process.exit(2)
}

// ---- 入口 ----
try {
  if (CMD === 'pack') await cmdPack()
  else if (CMD === 'deploy') cmdDeploy(path.resolve(opt('--to') || TARGET))
  else if (CMD === 'release') await cmdRelease()
  else {
    console.log('用法：npx tsx scripts/deploy.mts pack | deploy [--to <dir>] | release [--bump] [--notes-file <f>] [--channel <c>] [--allow-dirty] [--force] [--min-version <v>] [--min-updater <n>]')
    process.exit(CMD ? 1 : 0)
  }
} catch (e) {
  die(e instanceof Error ? e.message : String(e))
}
