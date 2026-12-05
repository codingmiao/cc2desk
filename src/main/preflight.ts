// 新建会话前的环境预检：把"会话为什么建不起来"在点「启动」之前就讲清楚。
// 以前这些失败全是静默的：目录不可写 → claude 写不了 jsonl；没装 claude → 终端闪一行
// command not found 就退出；没登录 / 没配置 → claude 停在登录界面，侧栏永远不出现会话。
//
// 只探测、不修改任何东西（不建目录、不 chown）。探测结果里只有"有 / 没有"和路径 / 属主，
// 不带任何配置值（令牌一类的绝不读出来）。
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFile } from 'child_process'
import type { HostKind } from '../shared/types'
import { encodeCwd } from './storage'
import { wslDistro, wslExecAsUser, shQuote, toLinuxPath } from './wsl'
import { resolveWinPath } from './files'

export interface PreflightIssue {
  // 机器可读的类别：cwd_missing / cwd_notdir / no_distro / wsl_user / home / claude_missing /
  // session_dir / settings_missing / settings_invalid / no_config
  code: string
  // true = 一定会失败（界面禁用「启动」）；false = 提醒（可以照常启动）
  fatal: boolean
  message: string
  hint?: string
}

export interface PreflightResult {
  ok: boolean // 没有 fatal 问题
  issues: PreflightIssue[]
  checked: boolean // false = 不做预检（SSH 要连上远端才能查，失败由连接横幅负责；cwd 为空）
}

export interface PreflightInput {
  host: HostKind
  cwd: string
  wslUser?: string
  settingsPath?: string
  mode: 'tui' | 'visual'
}

const MARK = '__CC2DESK_PF__'
// settings 里出现这些键 = 配了认证 / 服务地址
const CFG_KEYS_RE = /ANTHROPIC_(AUTH_TOKEN|API_KEY|BASE_URL)|CLAUDE_CODE_OAUTH_TOKEN|apiKeyHelper|CLAUDE_CODE_USE_(BEDROCK|VERTEX)/
const CFG_KEYS_SH = `ANTHROPIC_(AUTH_TOKEN|API_KEY|BASE_URL)|CLAUDE_CODE_OAUTH_TOKEN|apiKeyHelper|CLAUDE_CODE_USE_(BEDROCK|VERTEX)`
const ENV_KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX']

const INSTALL_HINT =
  '在该用户下安装 Claude Code（npm install -g @anthropic-ai/claude-code），或把「设置 → 默认模式」改为内置——内置模式用 cc2desk 自带的引擎，不需要单独安装。'

function noConfigHint(wslUser?: string): string {
  const who = wslUser ? `用户 ${wslUser}` : '这个环境'
  return `claude 会停在登录引导界面，会话建立不起来。在上方「settings 文件路径」选一个托管配置，或先在 ${who}下运行一次 claude 完成登录。`
}

function who(wslUser?: string): string {
  return wslUser ? `用户 ${wslUser}` : '默认用户'
}

// 文件存在且（可读且）含有认证 / 服务地址键。读不到 = 不算。
function fileHasCfg(f: string): boolean {
  try {
    return fs.statSync(f).isFile() && CFG_KEYS_RE.test(fs.readFileSync(f, 'utf8'))
  } catch {
    return false
  }
}

// 登录凭据落盘（OAuth / API key 登录后 claude 自己写的）
function hasStoredLogin(home: string): boolean {
  try {
    if (fs.statSync(path.join(home, '.claude', '.credentials.json')).size > 0) return true
  } catch {
    /* ignore */
  }
  try {
    return /"(oauthAccount|primaryApiKey)"|"hasCompletedOnboarding"\s*:\s*true/.test(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'))
  } catch {
    return false
  }
}

function settingsIssues(exists: boolean, readableJson: boolean | undefined, shown: string): PreflightIssue[] {
  if (!exists)
    return [{ code: 'settings_missing', fatal: false, message: `settings 文件不存在：${shown}`, hint: '启动时会回落到 cc2desk 默认配置。留空该字段，或改正路径。' }]
  if (readableJson === false)
    return [{ code: 'settings_invalid', fatal: false, message: `settings 文件不是合法的 JSON：${shown}`, hint: '修正后再启动，否则 claude 会报错退出。' }]
  return []
}

function whereClaude(): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('where.exe', ['claude'], { timeout: 5000, windowsHide: true }, (_e, stdout) => {
      resolve((stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0])
    })
  })
}

function checkWindows(p: PreflightInput): PreflightResult {
  const issues: PreflightIssue[] = []
  let cwdOk = false
  try {
    cwdOk = fs.statSync(p.cwd).isDirectory()
    if (!cwdOk) issues.push({ code: 'cwd_notdir', fatal: true, message: `工作目录不是一个文件夹：${p.cwd}` })
  } catch {
    issues.push({ code: 'cwd_missing', fatal: true, message: `工作目录不存在：${p.cwd}`, hint: '检查路径，或用「浏览…」选择。' })
  }
  const home = os.homedir()
  // 会话目录：存在就要可写；不存在时看最近一级存在的祖先可不可写（claude 会自己建）
  const sd = path.join(home, '.claude', 'projects', encodeCwd(p.cwd))
  let probe = sd
  while (!fs.existsSync(probe)) probe = path.dirname(probe)
  try {
    fs.accessSync(probe, fs.constants.W_OK)
  } catch {
    issues.push({ code: 'session_dir', fatal: true, message: `会话目录不可写：${sd}`, hint: 'claude 要在这里写会话文件。检查该目录 / 上级目录的权限。' })
  }
  const sp = p.settingsPath?.trim()
  let spExists = true
  let spJson: boolean | undefined
  if (sp) {
    try {
      spExists = fs.statSync(sp).isFile()
      if (spExists) {
        try {
          JSON.parse(fs.readFileSync(sp, 'utf8'))
        } catch {
          spJson = false
        }
      }
    } catch {
      spExists = false
    }
    issues.push(...settingsIssues(spExists, spJson, sp))
  }
  const files = [
    path.join(home, '.claude', 'settings.json'),
    path.join(home, '.claude', 'settings.local.json'),
    path.join(p.cwd, '.claude', 'settings.json'),
    path.join(p.cwd, '.claude', 'settings.local.json'),
    ...(spExists && sp ? [sp] : [])
  ]
  const configured = ENV_KEYS.some((k) => !!process.env[k]) || files.some(fileHasCfg) || hasStoredLogin(home)
  if (!configured) issues.push({ code: 'no_config', fatal: false, message: '没有检测到 Claude Code 的登录 / API 配置', hint: noConfigHint() })
  return { ok: issues.every((i) => !i.fatal) && cwdOk, issues, checked: true }
}

// WSL：一条登录 shell 脚本（和 TUI 启动用的 bash -lic 同一套环境：nvm 等写在 rc 里的 PATH
// 才看得到）把结果按 key=value 打在标记之间。rc 文件往 stdout 打的东西（profile 污染）不进标记区。
// 全部是 JS 单引号字符串：bash 的 $(...) / ${...} 原样保留。
function wslScript(cwd: string, settings: string): string {
  const q = shQuote(cwd)
  const sq = shQuote(settings)
  const cfgFiles = [
    '"$HOME/.claude/settings.json"',
    '"$HOME/.claude/settings.local.json"',
    `${q}/.claude/settings.json`,
    `${q}/.claude/settings.local.json`,
    '/etc/claude-code/managed-settings.json'
  ].join(' ')
  return [
    `echo "${MARK}BEGIN"`,
    'echo "home=$HOME"',
    'echo "shell=$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f7)"',
    '[ -d "$HOME" ] && [ -w "$HOME" ] && echo "homeok=1"',
    `if [ -d ${q} ]; then [ -x ${q} ] && echo "cwd=ok" || echo "cwd=noenter"`,
    `elif [ -e ${q} ]; then echo "cwd=notdir"`,
    'else echo "cwd=missing"; fi',
    'c=$(command -v claude 2>/dev/null) && echo "claude=$c"',
    'for k in ' + ENV_KEYS.join(' ') + '; do [ -n "$(printenv "$k")" ] && echo "cfgenv=1"; done',
    `for f in ${cfgFiles}; do [ -f "$f" ] && grep -qsE '${CFG_KEYS_SH}' "$f" && echo "cfgfile=1"; done`,
    '[ -s "$HOME/.claude/.credentials.json" ] && echo "cfgfile=1"',
    '[ -f "$HOME/.claude.json" ] && grep -qsE \'"(oauthAccount|primaryApiKey)"|"hasCompletedOnboarding"[[:space:]]*:[[:space:]]*true\' "$HOME/.claude.json" && echo "cfgfile=1"',
    `if [ -n ${sq} ]; then`,
    `  if [ -f ${sq} ]; then`,
    '    echo "settings=ok"',
    `    grep -qsE '${CFG_KEYS_SH}' ${sq} && echo "cfgfile=1"`,
    '  else',
    '    echo "settings=missing"',
    '  fi',
    'fi',
    'd="$HOME/.claude/projects/ENC"',
    'echo "sdpath=$d"',
    'p="$d"',
    'while [ ! -d "$p" ]; do p=$(dirname "$p"); done',
    '[ "$p" = "$d" ] && echo "sdexists=1"',
    'if [ -w "$p" ] && [ -x "$p" ]; then echo "sdir=ok"; else echo "sdir=unwritable"; echo "sdowner=$(stat -c \'%U %a\' "$p" 2>/dev/null)"; fi',
    'echo "sdprobe=$p"',
    `echo "${MARK}END"`
  ].join('\n').replace('$HOME/.claude/projects/ENC', () => '$HOME/.claude/projects/' + encodeCwd(cwd))
}

function parseMarked(out: string): Map<string, string> | null {
  const b = out.indexOf(`${MARK}BEGIN`)
  if (b < 0) return null
  const e = out.indexOf(`${MARK}END`, b)
  const body = out.slice(b + `${MARK}BEGIN`.length, e < 0 ? undefined : e)
  const m = new Map<string, string>()
  for (const line of body.split(/\r?\n/)) {
    const i = line.indexOf('=')
    if (i > 0) m.set(line.slice(0, i).trim(), line.slice(i + 1).trim())
  }
  return m
}

async function checkWsl(p: PreflightInput): Promise<PreflightResult> {
  const issues: PreflightIssue[] = []
  const distro = await wslDistro()
  if (!distro) {
    return {
      ok: false,
      checked: true,
      issues: [{ code: 'no_distro', fatal: true, message: 'WSL 不可用：没有找到默认发行版', hint: '执行 wsl -l -v 确认已安装并启动了发行版。' }]
    }
  }
  const user = (p.wslUser ?? '').trim()
  const cwd = toLinuxPath(p.cwd.trim())
  const settings = p.settingsPath ? toLinuxPath(p.settingsPath.trim()) : ''
  // 默认用户时 wslExecAsUser 不带 -u：和启动会话时的身份一致
  const r = await wslExecAsUser(user || undefined, `bash -lic ${shQuote(wslScript(cwd, settings))}`, undefined, 20000)
  const kv = parseMarked(r.stdout)
  if (!kv) {
    const err = r.stderr
      .trim()
      .split(/\r?\n/)
      .filter((l) => !/job control|terminal process group/i.test(l))
      .filter(Boolean)
      .slice(-2)
      .join(' | ')
      .slice(0, 200)
    return {
      ok: false,
      checked: true,
      issues: [
        {
          code: 'wsl_user',
          fatal: true,
          message: `无法以 WSL ${who(user || undefined)}身份执行命令`,
          hint: err ? `${err}。确认该用户存在：wsl -d ${distro}${user ? ` -u ${user}` : ''} -- id` : `确认该用户存在：wsl -d ${distro}${user ? ` -u ${user}` : ''} -- id`
        }
      ]
    }
  }
  if (!kv.has('homeok')) issues.push({ code: 'home', fatal: true, message: `${who(user || undefined)}没有可写的 home 目录（${kv.get('home') || '空'}）：claude 无法写配置和会话文件`, hint: `确认该用户的 home 目录存在且属于它：wsl -d ${distro}${user ? ` -u ${user}` : ''} -- sh -c 'echo $HOME; ls -ld $HOME'` })
  // 登录 shell 是 nologin：终端模式（wsl -- bash）会先过用户的默认 shell，被它挡下；内置模式的 daemon 也起不来
  const shell = kv.get('shell') ?? ''
  if (/nologin|\/false$/.test(shell))
    return {
      ok: false,
      checked: true,
      issues: [
        ...issues,
        {
          code: 'wsl_user',
          fatal: true,
          message: `WSL ${who(user || undefined)}禁止登录（登录 shell 是 ${shell}），没法在里面运行 claude`,
          hint: '换一个 WSL 用户，或把「WSL 用户」留空用默认用户。'
        }
      ]
    }
  const cwdState = kv.get('cwd') ?? 'missing'
  if (cwdState === 'missing') issues.push({ code: 'cwd_missing', fatal: true, message: `工作目录不存在：${cwd}`, hint: '检查路径，或用「浏览…」选择。' })
  else if (cwdState !== 'ok')
    issues.push({ code: 'cwd_notdir', fatal: true, message: cwdState === 'notdir' ? `工作目录不是一个文件夹：${cwd}` : `没有权限进入工作目录：${cwd}` })
  if (p.mode === 'tui' && !kv.get('claude'))
    issues.push({ code: 'claude_missing', fatal: true, message: `${who(user || undefined)}的登录环境里找不到 claude 命令（没有安装 Claude Code，或不在 PATH 里）`, hint: INSTALL_HINT })
  // home 都不可写时不查会话目录（上面的 home 问题已经说清）：否则一路往上找到 / ，
  // 给出"chown -R /"这种照做就出事的办法。
  const homeOk = kv.has('homeok')
  if (homeOk && kv.get('sdir') !== 'ok') {
    const sd = kv.get('sdpath') ?? ''
    const probe = kv.get('sdprobe') ?? sd
    const owner = kv.get('sdowner')
    const name = user || '<用户名>'
    // 只对 home 里的目录给 chown 办法；/ 、/mnt/*（Windows 盘）不给——那不是属主问题，改了也白改
    const inHome = homeOk && /^\/(home|root)\//.test(probe) && probe !== '/'
    issues.push({
      code: 'session_dir',
      fatal: true,
      message: kv.has('sdexists')
        ? `会话目录不可写：${sd}${owner ? `（属主 ${owner}）` : ''}`
        : `会话目录建不出来：${probe} 不可写${owner ? `（属主 ${owner}）` : ''}`,
      hint: inHome
        ? `这个目录不是 ${name} 的（多半是 root 建的）。修复属主：wsl -d ${distro} -u root -- chown -R ${name}:${name} ${probe}`
        : 'claude 要在这里写会话文件。检查该目录 / 上级目录的权限。'
    })
  }
  const st = kv.get('settings')
  if (st && p.settingsPath?.trim()) issues.push(...settingsIssues(st !== 'missing', undefined, p.settingsPath.trim()))
  // JSON 校验只认"读到了内容但解析失败"：读不到（UNC 共享故障、无权限）不下结论。
  // 路径是 Windows 盘上的文件（cc2desk 管理的配置文件、或 /mnt/<盘>/...）时直接读原生路径：
  // 经 UNC 走 //wsl.localhost/<distro>/mnt/<盘>/... 会 EPERM（drvfs 不许经 9P 访问），
  // 以前这个 EPERM 被当成"不是合法的 JSON"报出来。
  const shownSettings = p.settingsPath?.trim() ?? ''
  if (st === 'ok' && shownSettings) {
    let text = ''
    try {
      text = fs.readFileSync(await resolveWinPath(cwd, shownSettings), 'utf8')
    } catch {
      /* 读不到：不下结论 */
    }
    if (text) {
      try {
        JSON.parse(text)
      } catch {
        issues.push({ code: 'settings_invalid', fatal: false, message: `settings 文件不是合法的 JSON：${p.settingsPath}`, hint: '修正后再启动，否则 claude 会报错退出。' })
      }
    }
  }
  if (!kv.has('cfgenv') && !kv.has('cfgfile'))
    issues.push({ code: 'no_config', fatal: false, message: `没有检测到 Claude Code 的登录 / API 配置（${who(user || undefined)}）`, hint: noConfigHint(user || undefined) })
  return { ok: issues.every((i) => !i.fatal), checked: true, issues }
}

export async function checkSessionEnv(p: PreflightInput): Promise<PreflightResult> {
  if (p.host === 'ssh') return { ok: true, issues: [], checked: false }
  // 调用方传了不像输入的东西（渲染层出错 / IPC 被乱调）：当作没查，不抛
  if (!p || typeof p.cwd !== 'string' || !p.cwd.trim()) return { ok: true, issues: [], checked: false }
  if (p.host === 'wsl') return checkWsl(p)
  const res = checkWindows(p)
  if (p.mode === 'tui' && res.ok) {
    const c = await whereClaude()
    if (!c) res.issues.push({ code: 'claude_missing', fatal: true, message: 'PATH 里找不到 claude 命令（没有安装 Claude Code）', hint: INSTALL_HINT.replace('在该用户下', '') })
    res.ok = res.issues.every((i) => !i.fatal)
  }
  return res
}
