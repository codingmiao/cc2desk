// 自更新端到端测试（DESIGN-UPDATE.md §8 D 组）。只针对测试安装目录 dist/_upd_test/cc2desk，
// 绝不碰别的目录下的 cc2desk.exe。
//
//   node scripts/e2e-update.mjs probe                         启动 → 打印 update:get → 正常退出
//   node scripts/e2e-update.mjs check [--install] [--no-wait] [--download]  启动 → update:check（等下载完）→ 打印 →
//          [--download] 再手动 update:download ｜ --install 重启安装 / 否则退出；等应用器出结果
//   node scripts/e2e-update.mjs hold <sec>                     起一个实例保持 <sec> 秒再退出（多实例场景）
//   node scripts/e2e-update.mjs wait <phase|none> <sec>        等 state.json 进入某阶段
//   node scripts/e2e-update.mjs set <key> <json>               改测试目录的 cc2desk-settings.json
//
// 前置：本地静态服务 node scripts/static-server.mjs dist/release/site 20080
import { _electron } from 'playwright-core'
import fs from 'fs'
import path from 'path'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
// E2E_INST 可指向别的测试目录（必须仍位于 dist/_upd_test/ 之下，防止误伤真实安装）
const INST = process.env.E2E_INST || path.join(ROOT, 'dist', '_upd_test', 'cc2desk')
if (!path.resolve(INST).toLowerCase().startsWith(path.join(ROOT, 'dist', '_upd_test').toLowerCase() + path.sep)) {
  console.error('refuse: test install must be under dist/_upd_test/')
  process.exit(2)
}
const EXE = path.join(INST, 'cc2desk.exe')
const UDIR = path.join(INST, '.cc2desk-update')
const STATE = path.join(UDIR, 'state.json')
const SETTINGS = path.join(INST, 'data', 'cc2desk-settings.json')
const SERVER = process.env.E2E_SERVER || 'http://127.0.0.1:20080'

const t0 = Date.now()
const log = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let proc = null // 主进程 ChildProcess 句柄（应用退出后 app.process() 会抛，所以启动时就拿好）

function readJson(f, d) {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'))
  } catch {
    return d
  }
}
function state() {
  return readJson(STATE, null)
}
function installedVersion() {
  return readJson(path.join(INST, 'resources', 'app', 'package.json'), {}).version ?? '?'
}
function brief(s) {
  if (!s) return 'null'
  return `enabled=${s.enabled} baseUrl=${s.baseUrl} phase=${s.phase} version=${s.version ?? '-'} files=${s.fileDone}/${s.fileCount} bytes=${s.downloaded}/${s.total} relaunch=${s.relaunch} others=${s.othersRunning} blocked=${s.blocked ?? '-'} err=${s.error ?? '-'}`
}
async function waitPhase(names, ms) {
  const end = Date.now() + ms
  let last = ''
  while (Date.now() < end) {
    const s = state()
    const cur = s ? s.phase : 'none'
    if (cur !== last) {
      last = cur
      log(`state: ${brief(s)}`)
    }
    if (names.includes(cur)) return s
    await sleep(500)
  }
  throw new Error(`timeout waiting for ${names.join('|')}`)
}

async function launch() {
  const app = await _electron.launch({ executablePath: EXE, timeout: 60000 })
  const win = await app.firstWindow({ timeout: 60000 })
  await win.waitForFunction(() => !!(window.cc2desk && window.cc2desk.updateGet), null, { timeout: 30000 })
  proc = app.process()
  return { app, win }
}

// 注意：应用自己退出（update:install → app.quit）后 playwright 的 close/close 事件不一定送达，
// 所以统一按主进程 exitCode 判定，并记录真实耗时。
async function gone(proc, ms = 20000) {
  const t = Date.now()
  while (proc.exitCode === null && Date.now() - t < ms) await sleep(100)
  return proc.exitCode === null ? -1 : ((Date.now() - t) / 1000).toFixed(1)
}
async function close(app) {
  app.close().catch(() => {})
  const s = await gone(proc)
  log(s < 0 ? 'app still running after 20s' : `app exited code=${proc.exitCode} after ${s}s`)
}

async function settle(win, ms = 300000) {
  const end = Date.now() + ms
  let last = ''
  while (Date.now() < end) {
    const s = await win.evaluate(() => window.cc2desk.updateGet())
    const key = `${s.phase}:${s.fileDone}:${s.downloaded}`
    if (key !== last) {
      last = key
      log(`view: ${brief(s)} (current=${s.currentVersion})`)
    }
    if (!['checking', 'downloading'].includes(s.phase)) return s
    await sleep(400)
  }
  throw new Error('timeout settling')
}

const argv = process.argv.slice(2)
const cmd = argv[0]

if (cmd === 'wait') {
  const s = await waitPhase([argv[1]], Number(argv[2] || 180) * 1000)
  console.log(JSON.stringify(s, null, 1))
} else if (cmd === 'set') {
  const j = readJson(SETTINGS, {})
  j[argv[1]] = JSON.parse(argv.slice(2).join(' '))
  fs.mkdirSync(path.dirname(SETTINGS), { recursive: true })
  fs.writeFileSync(SETTINGS, JSON.stringify(j, null, 2))
  log(`settings.${argv[1]} = ${JSON.stringify(j[argv[1]])}`)
} else if (cmd === 'hold') {
  const { app } = await launch()
  log(`instance up, main pid=${proc.pid}, installed=${installedVersion()}`)
  await sleep(Number(argv[1] || 30) * 1000)
  await close(app)
  log('instance closed')
} else {
  const { app, win } = await launch()
  log(`launched, main pid=${proc.pid}, installed=${installedVersion()}, state: ${brief(state())}`)
  if (cmd === 'dlx') {
    // 下载卡顿排查：在应用主进程里跑不同的下载管线变体
    const r = await app.evaluate(async (_e, a) => {
      
      
      const gm = (m) => process.getBuiltinModule(m)
      const http = gm('http')
      const fs = gm('fs')
      const path = gm('path')
      const { pipeline, Transform } = gm('stream')
      const out = []
      const run = (name, dest, opts) => {
        const t0 = Date.now()
        return new Promise((resolve) => {
          let n = 0
          let stalls = 0
          let lastAt = Date.now()
          const counter = new Transform({
            transform(chunk, _enc, cb) {
              const now = Date.now()
              if (now - lastAt > 1000) stalls++
              lastAt = now
              n += chunk.length
              if (opts.syncWrite) fs.writeFileSync(path.join(path.dirname(process.execPath), '.cc2desk-update', '_x.json'), '{"a":1}')
              cb(null, chunk)
            }
          })
          const req = http.get(a.url, { headers: { 'cache-control': 'no-cache', 'user-agent': 'cc2desk-updater/1' } }, (res) => {
            pipeline(res, counter, fs.createWriteStream(dest), (err) => {
              out.push(`${name}: ${err ? String(err) : 'ok'} n=${n} ${Date.now() - t0}ms stalls=${stalls}`)
              resolve()
            })
          })
          req.on('error', (e) => {
            out.push(`${name}: req error ${String(e)} n=${n} ${Date.now() - t0}ms`)
            resolve()
          })
          req.setTimeout(8000, () => req.destroy(new Error('timeout')))
          setTimeout(() => {
            out.push(`${name}: GAVE UP n=${n} ${Date.now() - t0}ms`)
            try { req.destroy() } catch {}
            resolve()
          }, 20000)
        })
      }
      const udir = path.join(path.dirname(process.execPath), '.cc2desk-update')
      await run('staging-exe', path.join(udir, 'staging', 'x.exe.part'), {})
      await run('staging-bin', path.join(udir, 'staging', 'x.bin.part'), {})
      await run('tmp-part', path.join(gm('os').tmpdir(), 'x.part'), {})
      await run('staging-sync', path.join(udir, 'staging', 'x2.bin.part'), { syncWrite: true })
      return out
    }, { url: `${SERVER}/releases/0.2.1/win32-x64/files/cc2desk.exe` })
    log(r.join('\n'))
    await close(app)
  } else if (cmd === 'probe') {
    log('update:get ' + brief(await win.evaluate(() => window.cc2desk.updateGet())))
    if (!argv.includes('--with-check')) { await close(app); process.exit(0) }
    const fromRenderer = win.evaluate(() => window.cc2desk.updateCheck())
    const t1 = Date.now()
    const r = await fromRenderer
    log(`renderer updateCheck resolved in ${Date.now() - t1}ms: ${JSON.stringify(r)}`)
    const m = await app.evaluate(async ({ ipcMain }) => {
      const h = ipcMain._invokeHandlers && ipcMain._invokeHandlers.get('update:check')
      if (!h) return 'no handler'
      return await h({})
    })
    log('main update:check: ' + JSON.stringify(m))
    await close(app)
  } else if (cmd === 'check') {
    const doInstall = argv.includes('--install')
    await win.evaluate(() => window.cc2desk.updateGet())
    win.evaluate(() => window.cc2desk.updateCheck()).catch(() => {})
    let s = await settle(win)
    log('after check: ' + brief(s))
    if (argv.includes('--download')) {
      // 手动点"下载"（被回滚过的版本只有这样才能重试）
      win.evaluate(() => window.cc2desk.updateDownload()).catch(() => {})
      s = await settle(win)
      log('after download: ' + brief(s))
    }
    if (doInstall) {
      log('update:install …')
      win.evaluate(() => window.cc2desk.updateInstall()).catch(() => {})
      const s = await gone(proc, 30000)
      log(s < 0 ? 'app still running after 30s !' : `app exited code=${proc.exitCode} ${s}s after update:install`)
    } else {
      await close(app)
    }
    log(`app gone; waiting for applier (installed=${installedVersion()}) …`)
    if (!argv.includes('--no-wait')) {
      const fin = await waitPhase(['done', 'rolledback'], Number(process.env.E2E_WAIT || 150) * 1000)
      log(`FINAL ${fin.phase}: installed=${installedVersion()} apply.log:`)
      log(fs.readFileSync(path.join(UDIR, 'apply.log'), 'utf8').trim().split('\n').slice(-14).join('\n'))
      log(`dirs: old=${fs.existsSync(path.join(UDIR, 'old'))} staging=${fs.existsSync(path.join(UDIR, 'staging'))} target=${fs.existsSync(path.join(UDIR, 'target.json'))} journal=${fs.existsSync(path.join(UDIR, 'journal.json'))}`)
    }
  }
}
process.exit(0)
