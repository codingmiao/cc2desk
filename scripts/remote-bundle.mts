// 远端包（DESIGN-UPDATE.md §6 E 组）：把 cc2desk-serve daemon 在远端（WSL / Linux SSH）运行
// 所需的依赖闭包预编译成 tar.gz，放到与自更新同一个静态服务器：
//
//   <site>/remote/bin-<platform>-<sdkVersion>.tgz   node_modules/@anthropic-ai/claude-agent-sdk-<platform>/…
//   <site>/remote/js-<sdkVersion>.tgz               其余纯 JS 依赖（node_modules/…，不含平台二进制）
//   <site>/remote/index.json                        签名索引 {format, product, generatedAt, bins[], js[]}
//
// 两个包都按内容命名：SDK 版本不变就跨 cc2desk 版本复用（平台二进制 350MB 级，是体积大头），
// 本地已有就不重打、服务器已有（sha256 相同）就不重传。
//
// 在 Windows 上产出 linux 闭包：npm 11 的 --os/--cpu/--libc（npm 10 不认）。
import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { emptyRemoteIndex, hashFile, signManifest, parseRemoteIndex, type RemoteIndex, type RemoteJsPackage, type RemotePlatform } from '../src/main/pure/update'
import { UPDATE_PUBKEY_SPKI_B64 } from '../src/main/update-pubkey'
import { fetchText, shq, type ReleaseServer } from './release-server.mts'
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
export const REMOTE_DIR_NAME = 'remote'

export interface BuildOptions {
  outDir: string // <site>/remote
  workRoot: string // 临时 npm 安装目录（用完即删）
  sdkVersion: string
  platforms: RemotePlatform[]
  log?: (s: string) => void
}

function npmArgs(platform: RemotePlatform): string[] {
  const cpu = platform.includes('arm64') ? 'arm64' : 'x64'
  const libc = platform.endsWith('-musl') ? 'musl' : 'glibc'
  return ['install', '--omit=dev', '--no-audit', '--no-fund', '--os=linux', `--cpu=${cpu}`, `--libc=${libc}`]
}

function tgz(file: string, cwd: string, entries: string[]): void {
  const tmp = file + '.tmp'
  fs.rmSync(tmp, { force: true })
  execFileSync(TAR, ['-c', '-z', '-f', tmp, '-C', cwd, ...entries], { stdio: 'inherit', windowsHide: true })
  fs.renameSync(tmp, file)
}

// 已经打过（本地留着的）就直接复用：算一遍 sha256 即可
async function reuse(file: string, dir: string, sdkVersion: string): Promise<RemoteJsPackage | null> {
  const p = path.join(dir, file)
  if (!fs.existsSync(p)) return null
  return { sdkVersion, file, size: fs.statSync(p).size, sha256: await hashFile(p) }
}

export async function buildRemotePackages(o: BuildOptions): Promise<RemoteIndex> {
  const log = o.log ?? ((s: string) => console.log(s))
  const idx = emptyRemoteIndex()
  fs.mkdirSync(o.outDir, { recursive: true })
  let js: RemoteJsPackage | null = await reuse(`js-${o.sdkVersion}.tgz`, o.outDir, o.sdkVersion)
  for (const platform of o.platforms) {
    const binFile = `bin-${platform}-${o.sdkVersion}.tgz`
    const have = await reuse(binFile, o.outDir, o.sdkVersion)
    if (have && (js || platform !== o.platforms[0])) {
      idx.bins.push({ platform, ...have })
      log(`  ${binFile} 已有，复用`)
      continue
    }
    const work = path.join(o.workRoot, platform)
    fs.rmSync(work, { recursive: true, force: true })
    fs.mkdirSync(work, { recursive: true })
    fs.writeFileSync(
      path.join(work, 'package.json'),
      JSON.stringify(
        { name: 'cc2desk-serve', private: true, type: 'module', dependencies: { '@anthropic-ai/claude-agent-sdk': o.sdkVersion } },
        null,
        2
      )
    )
    log(`  ${platform}: npm install（linux 闭包，首次要下平台二进制，较慢）…`)
    const t0 = Date.now()
    execFileSync('cmd.exe', ['/d', '/c', 'npx', '-y', 'npm@11', ...npmArgs(platform)], { cwd: work, stdio: 'inherit', windowsHide: true })
    log(`  ${platform}: npm install 完成 ${Math.round((Date.now() - t0) / 1000)}s`)

    const nm = path.join(work, 'node_modules')
    const platDirName = `@anthropic-ai/claude-agent-sdk-${platform}`
    const platDir = path.join(nm, ...platDirName.split('/'))
    if (!fs.existsSync(path.join(platDir, 'claude'))) throw new Error(`${platform}: 平台二进制包没装上（${platDirName}/claude 不存在）`)
    // 条目名必须带 ./：bsdtar 会把开头的 @ 当成自己的参数前缀吃掉
    tgz(path.join(o.outDir, binFile), nm, ['./' + platDirName])
    idx.bins.push({ platform, sdkVersion: o.sdkVersion, file: binFile, size: fs.statSync(path.join(o.outDir, binFile)).size, sha256: await hashFile(path.join(o.outDir, binFile)) })
    log(`  ${binFile} ${(idx.bins[idx.bins.length - 1].size / 1048576).toFixed(1)}MB`)

    if (!js) {
      // 纯 JS 闭包与平台无关（闭包里只有 SDK 平台包是平台相关的），从第一个平台的树里剔掉它再打
      fs.rmSync(platDir, { recursive: true, force: true })
      for (const d of fs.readdirSync(path.join(nm, '@anthropic-ai'))) {
        if (d.startsWith('claude-agent-sdk-')) fs.rmSync(path.join(nm, '@anthropic-ai', d), { recursive: true, force: true })
      }
      const jsFile = `js-${o.sdkVersion}.tgz`
      tgz(path.join(o.outDir, jsFile), nm, ['.'])
      js = { sdkVersion: o.sdkVersion, file: jsFile, size: fs.statSync(path.join(o.outDir, jsFile)).size, sha256: await hashFile(path.join(o.outDir, jsFile)) }
      log(`  ${jsFile} ${(js.size / 1048576).toFixed(1)}MB`)
    }
    fs.rmSync(work, { recursive: true, force: true })
  }
  idx.js = js ? [js] : []
  return idx
}

// 上传到 <remoteDir>/remote/：服务器上已有且 sha256 相同的包跳过；索引最后传并用 HTTP 回读验签。
export async function uploadRemotePackages(idx: RemoteIndex, outDir: string, srv: ReleaseServer, remoteDir: string, baseUrl: string, log: (s: string) => void): Promise<void> {
  const rdir = `${remoteDir}/${REMOTE_DIR_NAME}`
  await srv.exec(`mkdir -p ${shq(rdir)}`)
  for (const f of [...idx.bins, ...idx.js]) {
    const remote = `${rdir}/${f.file}`
    let have = false
    try {
      const r = await srv.exec(`[ -f ${shq(remote)} ] && echo ${shq(`${f.sha256}  ${remote}`)} | sha256sum -c - >/dev/null 2>&1 && echo SAME || echo NO`)
      have = r.includes('SAME')
    } catch {
      have = false
    }
    if (have) {
      log(`  ${f.file} 服务器上已有，跳过`)
      continue
    }
    log(`  上传 ${f.file}（${(f.size / 1048576).toFixed(1)}MB）…`)
    const t0 = Date.now()
    await srv.putAtomic(path.join(outDir, f.file), remote)
    log(`    完成 ${Math.round((Date.now() - t0) / 1000)}s`)
  }
  const channel = signManifest(idx, privateKey())
  const local = path.join(outDir, 'index.json')
  fs.writeFileSync(local, JSON.stringify(channel))
  await srv.putAtomic(local, `${rdir}/index.json`)
  const live = parseRemoteIndex(await fetchText(`${baseUrl}/${REMOTE_DIR_NAME}/index.json?t=${Date.now()}`), UPDATE_PUBKEY_SPKI_B64)
  if (live.bins.length !== idx.bins.length || live.js.length !== idx.js.length) throw new Error('上传后远端包索引与本地不一致')
  log(`  完成：${baseUrl}/${REMOTE_DIR_NAME}/index.json（${live.bins.map((b) => b.platform).join(', ')}，js ${live.js[0]?.file ?? '-'}）`)
}

function privateKey(): string {
  const p = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '_pw', 'update-signing-key.pem')
  if (!fs.existsSync(p)) throw new Error('没有签名私钥 _pw/update-signing-key.pem')
  return fs.readFileSync(p, 'utf8')
}
