// "会话建不起来 / 起不来"的统一解释。
// 引擎（claude.ts / daemon / remote）抛出来的原始报错和终端输出尾巴对人不够友好，
// 这里把它们翻成：一句原因 + 一条能照着做的办法。渲染层的启动失败横幅和主进程日志共用。

export interface StartFailExplain {
  // 一句人话原因
  title: string
  // 怎么办（空 = 没有专门的办法，只有通用的"看日志"）
  hint?: string
}

const LOG_HINT = '详情见数据目录 logs/cc2desk.log'

// 之前已经翻过（cc2desk 自己拼的中文文案）就直接当原因用。
function friendly(msg: string): string | undefined {
  if (/[一-龥]/.test(msg)) return msg
  return undefined
}

// msg：原始报错文本（Error.message）。ctx：排错时用得上的上下文（host / cwd 等，已脱敏）。
export function explainStartError(msgRaw: string, ctx?: { host?: string; cwd?: string; wslUser?: string }): StartFailExplain {
  // SDK 的外包装对人没用，剥掉再认：
  //   "Claude Code returned an error result: Error: <CLI 的话>"
  //   "Claude Code process exited with code 1. stderr: Error: <CLI 的话>"
  // 顺带砍掉 CLI 用法说明（"Usage: claude -p --resume …"）。
  const msg = (msgRaw || '')
    .trim()
    .replace(/^claude code returned an error result:\s*/i, '')
    .replace(/^claude code process exited with code \d+\.\s*/i, '')
    .replace(/^(stderr:\s*)?(error|cli|notreadyerror):\s*/i, '')
    .replace(/\s+Usage:[\s\S]*$/i, '')
    .trim()
  const m = msg.toLowerCase()
  const host = ctx?.host === 'wsl' ? 'WSL' : ctx?.host === 'ssh' ? 'SSH 远端' : 'Windows'
  if (!msg) return { title: '会话进程启动失败（没有返回原因）', hint: LOG_HINT }

  // ---- 网络 / 认证 ----
  if (/econnrefused|enotfound|etimedout|econnreset|ehostunreach|enetunreach|eai_again|fetch failed|unable to connect|connection refused|socket hang up|network (error|request failed)/.test(m))
    return { title: '连不上模型服务（网络不通或服务地址不可达）', hint: `检查 settings 里的 API 地址（ANTHROPIC_BASE_URL）是否正确、服务是否在跑。${LOG_HINT}` }
  if (/invalid api key|invalid_api_key|authentication_error|not logged in|unauthorized|\b401\b|\b403\b|oauth|credentials|login|sign in|logged out/.test(m))
    return { title: '认证失败：Claude Code 没有可用的登录或 API 令牌', hint: `在「新建会话」里选一个 settings 配置，或在 ${host} 下用该用户执行 claude 登录。${LOG_HINT}` }
  if (/\b429\b|rate limit|quota|overloaded|\b5\d\d\b/.test(m))
    return { title: '模型服务暂时不可用（限流 / 过载）', hint: `稍后重试。${LOG_HINT}` }

  // ---- 本机环境 ----
  if (/eacces|eperm|permission denied|拒绝访问/.test(m))
    return { title: '没有权限（目录不可写或程序不可执行）', hint: ctx?.wslUser ? `以用户 ${ctx.wslUser} 检查工作目录和 ~/.claude 的属主，必要时 chown。${LOG_HINT}` : `检查工作目录和 ~/.claude 的权限。${LOG_HINT}` }
  if (/enoent|no such file|not recognized|command not found|找不到|不存在/.test(m)) {
    if (/settings/.test(m)) return { title: 'settings 文件不存在', hint: `检查 settings 路径，或留空用 cc2desk 默认配置。${LOG_HINT}` }
    if (/工作目录|cwd|directory|chdir|cd /.test(m)) return { title: '工作目录不存在或进不去', hint: `检查「工作目录」路径。${LOG_HINT}` }
  }
  if (/settings file.*(not found|invalid|parse)|failed to parse settings|invalid settings/i.test(msg))
    return { title: 'settings 文件不存在或不是合法的 JSON', hint: `检查 settings 路径和内容。${LOG_HINT}` }
  // SDK 把 spawn 起不来（cwd 不存在 / exe 被拦）一律报成"libc 不匹配"：报错里带着安装路径
  if (/native binary .*failed to launch/i.test(msg))
    return { title: '内置引擎起不来（cc2desk 自带的 claude 程序无法启动）', hint: `多半是工作目录不存在或进不去，或 claude.exe 被安全软件拦截。${LOG_HINT}` }
  // 只认"模块找不到"的说法：安装路径里本来就有 @anthropic-ai/claude-agent-sdk，不能见词就判
  if (/sdk (load|加载)/i.test(msg) || /(cannot find module|dynamic import of|failed to import|importing) ['"]?@anthropic-ai\//i.test(msg))
    return { title: '内置引擎加载失败（cc2desk 自带的 Claude Agent SDK 不可用）', hint: `重新解压 / 安装 cc2desk。${LOG_HINT}` }
  if (/node\.js|node 版本|npm install/.test(msg)) return { title: msg, hint: LOG_HINT }

  // ---- 续接不上（点开已有会话再发消息 / 即起）----
  if (/requires a valid session|not a uuid|does not match any session title|no session found|no conversation found|invalid session id/i.test(m))
    return {
      title: '要续接的会话恢复不了（会话记录不存在，或会话 id 不合法）',
      hint: `会话记录文件（jsonl）可能已被删除或损坏。还在的话重启 cc2desk 再试；不在就新建会话。${LOG_HINT}`
    }

  // ---- 超时 / 进程退出 ----
  if (/15s 超时|timed? ?out|timeout/.test(m))
    return { title: `claude 启动后 ${/15s/.test(msg) ? '15 秒内' : ''}没有返回会话 id`, hint: `通常是 claude 停在了登录 / 初始化界面：检查该用户是否已配置 Claude Code，或选一个 settings 配置。${LOG_HINT}` }
  if (/会话进程已退出|进程已退出|exited|exit code|退出码/.test(msg)) return { title: `claude 进程启动后立即退出了`, hint: LOG_HINT }

  if (friendly(msg)) {
    // 已经是中文文案：带上上下文原样显示
    return { title: msg, hint: LOG_HINT }
  }
  return { title: msg.slice(0, 300), hint: LOG_HINT }
}

const NO_CLAUDE =
  '找不到 claude 命令：这个宿主 / 用户还没有安装 Claude Code，或者它不在 PATH 里。安装：npm install -g @anthropic-ai/claude-code；或把「设置 → 默认模式」改为内置（用 cc2desk 自带的引擎，不用单独安装）'

// 终端（TUI）模式启动失败：进程退出时把最后一段输出翻成原因。
// tail：去掉 ANSI 转义后的终端输出尾巴；code：退出码。认不出来返回 undefined。
export function classifyPtyTail(tail: string, code: number): string | undefined {
  const t = (tail || '').replace(/\s+/g, ' ')
  // WSL 用户的登录 shell 是 nologin：wsl -- bash 这条路会先过该用户的默认 shell，被它挡下
  if (/This account is currently not available|Account disabled|操作无法完成，因为登录失败/.test(t))
    return '该 WSL 用户禁止登录（登录 shell 是 nologin），没法在里面运行 claude — 换一个 WSL 用户，或把「WSL 用户」留空用默认用户'
  // command not found 在 bash 里是 127
  if (/command not found|not recognized as an internal or external command|不是内部或外部命令|无法将.*?当作命令/.test(t) || code === 127)
    return NO_CLAUDE
  if (/\bcd: .*: (No such file or directory|Permission denied)|系统找不到指定的路径|目录名称无效/.test(t))
    return '工作目录不存在或进不去 — 检查路径是否写对、该用户能否访问'
  if (/Settings file .*not found/i.test(t)) return 'settings 文件不存在 — 改正「settings 文件路径」，或留空用 cc2desk 默认配置'
  if (/Permission denied|EACCES|拒绝访问|Operation not permitted/.test(t))
    return '没有权限：目录不可写，或 claude 无法读写自己的文件'
  if (/invalid api key|not logged in|Invalid API key|NotReadyError|Unable to connect|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed|API Error/i.test(t))
    return '认证失败或连不上模型服务'
  if (/No session found|No conversation found/i.test(t)) return '要续接的会话不存在（jsonl 已被删除）'
  if (/WSL 不可用/.test(t)) return 'WSL 不可用：没有找到默认发行版'
  if (code !== 0) return `claude 进程异常退出（退出码 ${code}）。常见原因：没有登录 / API 配置，或在「是否信任此目录」里选了退出`
  return undefined
}

// 渲染层横幅文案：原因 + 办法
export function startFailText(msgRaw: string, ctx?: { host?: string; cwd?: string; wslUser?: string }): string {
  const e = explainStartError(msgRaw, ctx)
  return e.hint ? `${e.title} — ${e.hint}` : e.title
}

// TUI 终端退出后的横幅文案。detail = classifyPtyTail 的结果（认不出为 undefined）。
// neverStarted = 新会话在拿到会话 id 之前就退出了。
export function ptyExitText(detail: string | undefined, code: number, neverStarted: boolean): string {
  if (detail) return neverStarted ? `会话没有建立：${detail}` : `claude 已退出：${detail}`
  if (neverStarted)
    return `会话没有建立：claude 还没生成会话就退出了（退出码 ${code}）。常见原因：没有安装 Claude Code、没有登录 / API 配置，或在「是否信任此目录」里选了退出。详情见数据目录 logs/cc2desk.log`
  return `claude 已异常退出（退出码 ${code}）。详情见数据目录 logs/cc2desk.log`
}
