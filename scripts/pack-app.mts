// 组包：把 out/ + 运行时依赖闭包装进一份干净的 Electron dist，得到可直接运行的便携目录。
//
// release.mts（发版）和 deploy.mts pack（打 zip 给用户解压）共用这一份，两条路产出的包一模一样。
//
//   await packApp({ version, outDir, updateServerUrl, channel })   // outDir 会先整个删掉重建
import fs from 'fs'
import path from 'path'
import { createRequire } from 'module'
import { fileURLToPath } from 'url'

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export interface PackOptions {
  version: string
  outDir: string
  // 写进包内 update-server.json：只有地址和通道，没有任何凭据。留空 = 用户要自己配更新服务器。
  updateServerUrl?: string
  channel?: string
}

export async function packApp(o: PackOptions): Promise<string> {
  const PKG = path.resolve(o.outDir)
  const APP = path.join(PKG, 'resources', 'app')
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

  for (const req of ['out/main/index.js', 'out/preload/index.js', 'out/renderer/index.html', 'resources/daemon/cc2desk-serve.mjs']) {
    if (!fs.existsSync(path.join(ROOT, req))) throw new Error(`缺少构建产物 ${req}，先 npm run build`)
  }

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
    JSON.stringify({ name: 'cc2desk', version: o.version, main: './out/main/index.js', author: pkg.author, license: pkg.license }, null, 2)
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
  console.log(`  node_modules：依赖闭包 ${copied}/${closure().length} 个包 + node-pty`)

  // 默认更新服务器（只有 baseUrl，没有任何凭据）
  fs.writeFileSync(
    path.join(APP, 'update-server.json'),
    JSON.stringify({ url: o.updateServerUrl || '', channel: o.channel || 'stable' }, null, 2)
  )
  if (!o.updateServerUrl) console.warn('  ！没有 _pw/release-server.json，包内默认更新地址为空（用户需自行配置）')

  for (const req of ['cc2desk.exe', 'resources/app/out/main/index.js', 'resources/app/updater/apply.cjs']) {
    if (!fs.existsSync(path.join(PKG, req))) throw new Error(`组包不完整，缺 ${req}`)
  }
  return PKG
}
