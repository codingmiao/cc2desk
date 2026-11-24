// cc2desk 自更新应用器（DESIGN-UPDATE.md §4）。纯 Node 脚本，由 cc2desk.exe 以
// ELECTRON_RUN_AS_NODE=1 运行：  cc2desk.exe .cc2desk-update/apply.cjs <安装目录>
//
// 不依赖任何 npm 包（只用内置 fs/path/child_process），这样旧版应用器坏了也能被新版
// 的 staged 副本顶替。运行目录固定是 <安装目录>/.cc2desk-update/。
//
// 输入（都由主进程 updater.ts 写好）：
//   job.json     { installDir, exePath, relaunch, version }
//   target.json  { manifest, replace: [path], remove: [path] }   （已验签）
//   staging/<path>  已下载并校验的文件
//
// 安全规则：
//   - 被替换/删除的旧文件一律 rename 进 old/，绝不 unlink——回滚必须能还原完整旧版。
//   - 只动 replace/remove 列出的文件；data/、*.jsonl 等用户数据不在清单里，永不触碰。
//   - 绝不杀别人的进程：只等本目录实例退出（最多 15 分钟），只 taskkill 自己拉起的验证进程。
//   - 替换完拉起新版验证；验证失败 → 按 journal 回滚 → state=rolledback。
'use strict'
const fs = require('fs')
const path = require('path')
const cp = require('child_process')

const U = __dirname
const LOG = path.join(U, 'apply.log')

function log(s) {
  const line = new Date().toISOString() + ' ' + s
  try {
    fs.appendFileSync(LOG, line + '\n')
  } catch {}
  try {
    console.log(line)
  } catch {}
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

function readJson(f, d) {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'))
  } catch {
    return d
  }
}

function writeJson(f, o) {
  fs.writeFileSync(f + '.tmp', JSON.stringify(o, null, 1))
  fs.renameSync(f + '.tmp', f)
}

function exists(p) {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

// 清单路径必须仍是安装根之下的普通相对路径（主进程验过，这里再挡一道）
function safeRel(p) {
  if (typeof p !== 'string' || !p || p.length > 500) return false
  if (p.includes('\\') || p.includes('\0') || p.includes(':') || p.startsWith('/')) return false
  return p.split('/').every((s) => s && s !== '.' && s !== '..' && !/[. ]$/.test(s) && !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s))
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

// ---------------------------------------------------------------- 状态
const STATE = path.join(U, 'state.json')

function setState(patch) {
  const s = readJson(STATE, {})
  writeJson(STATE, { ...s, ...patch, ts: Date.now() })
}

// ---------------------------------------------------------------- 锁
function acquireLock() {
  const f = path.join(U, 'apply.lock')
  const prev = readJson(f, null)
  if (prev && typeof prev.pid === 'number' && prev.pid !== process.pid && alive(prev.pid)) return false
  writeJson(f, { pid: process.pid, ts: Date.now() })
  const back = readJson(f, null)
  return !!(back && back.pid === process.pid)
}

// ---------------------------------------------------------------- 进程探测
// 本安装目录下所有 cc2desk.exe 进程（含 Electron 子进程，它们锁着 dll/pak），排除自己。
function listInstancePids(exePath, installDir) {
  const name = path.basename(exePath, '.exe').replace(/[^A-Za-z0-9_.-]/g, '')
  const ps =
    "Get-Process -Name '" + name + "' -ErrorAction SilentlyContinue | ForEach-Object { $_.Id.ToString() + '|' + $_.Path }"
  let r
  try {
    r = cp.spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000
    })
  } catch (e) {
    return null
  }
  if (!r || r.status !== 0) return null
  const prefix = installDir.toLowerCase() + path.sep
  const out = []
  for (const line of String(r.stdout || '').split(/\r?\n/)) {
    const i = line.indexOf('|')
    if (i < 0) continue
    const pid = Number(line.slice(0, i))
    const p = line.slice(i + 1).trim().toLowerCase()
    if (!pid || pid === process.pid) continue
    if (p === exePath.toLowerCase() || p.startsWith(prefix)) out.push(pid)
  }
  return out
}

// ---------------------------------------------------------------- 文件操作
const JOURNAL = path.join(U, 'journal.json')
const OLD = path.join(U, 'old')
const STAGING = path.join(U, 'staging')

function toTarget(rel) {
  return path.join(installDir, ...rel.split('/'))
}
function toOld(rel) {
  return path.join(OLD, ...rel.split('/'))
}
function toStaging(rel) {
  return path.join(STAGING, ...rel.split('/'))
}

// rename（同卷原子）。目标目录自动创建；被占用时重试。
function move(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  let last = ''
  for (let i = 0; i < 20; i++) {
    try {
      fs.renameSync(src, dst)
      return true
    } catch (e) {
      last = e.code || e.message
      sleep(250)
    }
  }
  log(`move failed ${src} -> ${dst}: ${last}`)
  return false
}

function journalAll(entries) {
  writeJson(JOURNAL, entries)
}

// 回滚：按 journal 逆序还原。restoreStaged=true 时把已就位的新文件挪回 staging（下次续用）。
function rollback(reason, restoreStaged) {
  const entries = readJson(JOURNAL, [])
  log(`rollback (${reason}), ${entries.length} entries`)
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    try {
      const t = toTarget(e.path)
      if (e.op === 'replace') {
        if (restoreStaged && exists(t)) {
          if (!move(t, toStaging(e.path))) log('rollback: cannot restage ' + e.path)
        } else if (exists(t)) {
          fs.rmSync(t, { force: true })
        }
        if (e.backup && exists(toOld(e.path))) move(toOld(e.path), t)
      } else if (e.op === 'delete') {
        if (e.backup && exists(toOld(e.path))) move(toOld(e.path), t)
      } else if (e.op === 'write') {
        if (e.backup && exists(toOld(e.path))) move(toOld(e.path), t)
        else if (exists(t)) fs.rmSync(t, { force: true })
      }
    } catch (err) {
      log(`rollback entry failed ${e.path}: ${err.message}`)
    }
  }
  journalAll([])
}

// ---------------------------------------------------------------- 主流程
if (path.basename(U) !== '.cc2desk-update') {
  log('refuse: not running from .cc2desk-update dir: ' + U)
  process.exit(2)
}

const job = readJson(path.join(U, 'job.json'), null)
const target = readJson(path.join(U, 'target.json'), null)
if (!job || typeof job.installDir !== 'string' || typeof job.exePath !== 'string' || !target || !Array.isArray(target.manifest?.files)) {
  log('refuse: job.json / target.json missing or malformed')
  process.exit(2)
}
const installDir = path.resolve(job.installDir)
const exePath = path.resolve(job.exePath)
const relaunch = job.relaunch === true
const version = String(target.manifest.version)

// 清单条目必须都落在安装目录内，且不碰用户数据/更新目录
const replace = (target.replace || []).filter((p) => safeRel(p) && !/^(data|\.cc2desk-update)\//i.test(p))
const remove = (target.remove || []).filter((p) => safeRel(p) && !/^(data|\.cc2desk-update)\//i.test(p))

log(`=== apply v${version} relaunch=${relaunch} install=${installDir} replace=${replace.length} remove=${remove.length}`)

// 上次中断留下的 journal → 先还原到干净旧版
if (readJson(JOURNAL, []).length) rollback('interrupted previous run', true)

if (!acquireLock()) {
  log('another applier is running, exit')
  process.exit(0)
}

try {
  // 1) 等本目录所有实例退出
  setState({ phase: 'applying', error: null })
  const deadline = Date.now() + 15 * 60 * 1000
  let fails = 0
  for (;;) {
    const pids = listInstancePids(exePath, installDir)
    if (pids === null) {
      if (++fails > 20) {
        log('cannot list processes, giving up')
        setState({ phase: 'ready', error: '无法确认应用是否已退出，更新未应用' })
        process.exit(3)
      }
    } else if (pids.length === 0) {
      break
    } else {
      fails = 0
      if (Date.now() > deadline) {
        log('instances still running after 15min: ' + pids.join(','))
        setState({ phase: 'ready', error: '其它实例长时间未退出，更新未应用' })
        process.exit(3)
      }
    }
    sleep(500)
  }
  log('no running instances')

  // 2) staged 文件必须齐全（不碰任何目标文件之前先检查）
  const missing = replace.filter((p) => !exists(toStaging(p)))
  if (missing.length) {
    log('staging incomplete: ' + missing.join(', '))
    setState({ phase: 'ready', error: `更新文件不完整（缺 ${missing.length} 个），请重新下载` })
    process.exit(3)
  }

  // 3) 逐文件替换 / 删除（旧文件进 old/，记 journal）
  const entries = []
  journalAll(entries)
  let failed = null
  for (const rel of [...replace, ...remove]) {
    const op = replace.includes(rel) ? 'replace' : 'delete'
    const t = toTarget(rel)
    const backup = exists(t)
    if (backup && !move(t, toOld(rel))) {
      failed = rel
      break
    }
    entries.push({ op, path: rel, backup })
    journalAll(entries)
    if (op === 'replace') {
      if (!move(toStaging(rel), t)) {
        failed = rel
        break
      }
    }
  }
  if (failed) {
    log('apply failed at ' + failed)
    rollback('apply failed: ' + failed, true)
    setState({ phase: 'ready', error: `应用更新失败（${failed}），已还原，可重试` })
    process.exit(4)
  }
  log('files applied: ' + entries.length)

  // 4) 验证：拉起新版，等 marker。
  //    relaunch=true：就是用户看到的那个窗口，加载完成后写 marker 继续运行。
  //    relaunch=false：隐藏窗口验证模式，写 marker 后自行退出。
  const marker = path.join(U, 'verify.ok')
  fs.rmSync(marker, { force: true })
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const args = ['--cc2desk-update-verify=' + marker]
  if (!relaunch) args.push('--cc2desk-update-hidden')
  const child = cp.spawn(exePath, args, { detached: true, stdio: 'ignore', env, windowsHide: !relaunch })
  const childPid = child.pid
  child.on('error', (e) => log('spawn error: ' + e.message))
  let exited = null
  child.on('exit', (code) => {
    exited = code
  })
  child.unref()
  log('verify spawned pid=' + childPid + ' hidden=' + !relaunch)

  // 注意：下面的等待循环用 Atomics.wait 同步阻塞，从不回到事件循环，所以 child 的 'exit'
  // 事件在这里根本送不到（实测：验证实例 45s 看门狗退出了，应用器仍傻等到 60s 死线）。
  // 判断子进程是否还活着必须用同步的 process.kill(pid, 0)。
  const vDeadline = Date.now() + 60 * 1000
  let ok = false
  let goneAt = 0
  while (Date.now() < vDeadline) {
    if (exists(marker)) {
      ok = true
      break
    }
    if (exited !== null || !alive(childPid)) {
      // 进程已退出：marker 可能刚好在退出前写下，宽限 1.5s 再判
      if (!goneAt) goneAt = Date.now()
      else if (Date.now() - goneAt > 1500) break
    }
    sleep(250)
  }
  if (exists(marker)) ok = true

  if (!ok) {
    log('verify FAILED (marker not written), killing pid ' + childPid)
    try {
      cp.spawnSync('taskkill', ['/PID', String(childPid), '/T', '/F'], { windowsHide: true, timeout: 15000 })
    } catch {}
    sleep(1000)
    rollback('verify failed', false)
    setState({ phase: 'rolledback', blocked: version, error: `新版本 ${version} 启动失败，已自动回滚到当前版本`, relaunch: false })
    log('=== rolled back')
    if (relaunch) {
      // 用户是要用应用的：把旧版窗口还给他（普通启动，不带验证参数）
      try {
        const c = cp.spawn(exePath, [], { detached: true, stdio: 'ignore', env, windowsHide: false })
        c.on('error', () => {})
        c.unref()
        log('relaunched old version pid=' + c.pid)
      } catch (e) {
        log('relaunch old failed: ' + e.message)
      }
    }
    process.exit(5)
  }
  log('verify OK')

  // 5) 成功：清 old/ 与 staging，刷新应用器自身，写 done
  try {
    fs.rmSync(OLD, { recursive: true, force: true })
  } catch (e) {
    log('cleanup old/: ' + e.message)
  }
  try {
    fs.rmSync(STAGING, { recursive: true, force: true })
  } catch (e) {
    log('cleanup staging/: ' + e.message)
  }
  journalAll([])
  try {
    fs.rmSync(JOURNAL, { force: true })
  } catch {}
  fs.rmSync(marker, { force: true })
  try {
    fs.rmSync(path.join(U, 'target.json'), { force: true })
  } catch (e) {
    log('cleanup target.json: ' + e.message)
  }
  const self = toTarget('resources/app/updater/apply.cjs')
  try {
    if (exists(self)) {
      fs.copyFileSync(self, path.join(U, 'apply.cjs.tmp'))
      fs.renameSync(path.join(U, 'apply.cjs.tmp'), path.join(U, 'apply.cjs'))
    }
  } catch (e) {
    log('refresh apply.cjs: ' + e.message)
  }
  setState({ phase: 'done', version, error: null, relaunch: false, blocked: null })
  log('=== done')
} catch (e) {
  log('unexpected: ' + (e && e.stack ? e.stack : e))
  setState({ phase: 'ready', error: '应用更新时出错：' + (e && e.message) })
}
process.exit(0)
