// Electron main 进程入口：建窗口 + 接 IPC。
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, shell } from 'electron'
import path from 'path'
import fs from 'fs'
import os from 'os'
import {
  listWorkspaces,
  listWorkspacesWsl,
  getWslIssue,
  readHistory,
  readUserInputs,
  encodeCwd,
  projectsRoot,
  listCommands,
  renameSession,
  deleteSession,
  copySession,
  saveMeta,
  type SessionMetaPatch,
  migrateWorkspace,
  migrateSessionUser
} from './storage'
import { readHistoryOmitted, resetHistory, readSessionMeta, readHeadText, parseHead } from './pure/projects'
import { readRewindList } from './pure/rewind'
import { listSkills } from './skills'
import { listMcpServers } from './mcp'
import { listAgents } from './agents'
import { listPeers, collabNotifySoon, deliverTo } from './peers'
import { startExtApi, stopExtApi, extApiTap, extApiInfo, extApiNeedsRestart, extApiRetoken } from './extapi'
import { getGroups, saveGroup, deleteGroup } from './collab'
import { mochiSendEvent, mochiTest, mochiForget } from './mochi'
import { wslProjectsRoot, wslHome, uncToLinux, wslExecAsUser, shQuote } from './wsl'
import { getSettings, loadSettings, updateSettings, type RemoteHostCfg } from './settings'
import {
  startSession,
  startSessionIdle,
  sendUserMessage,
  stopSession,
  killSession,
  stopAllSessions,
  liveSessionIds,
  isLive,
  isRunning,
  pendingResolver,
  getSessionSettings,
  setSessionModel,
  setSessionPermissionMode,
  setSessionEffort,
  setSessionAutoAnswer,
  stopBackgroundTask,
  getContextUsage,
  rewindFiles
} from './claude'
import {
  onRemoteProgress,
  remotePermRespond,
  remoteReadUserInputs,
  remoteListCommands,
  remoteReadHistory,
  remoteReadHistoryOmitted,
  remoteHistoryReset,
  remoteSaveImage,
  remoteListDir,
  remoteReadFile,
  remoteReadImage,
  remoteStatFile,
  remoteCompleteFiles,
  remoteIsDir,
  remoteWriteText,
  remoteConnKey,
  remoteSaveMeta,
  remoteRenameSession,
  remoteDeleteSession,
  remoteCopySession,
  remoteListSkills,
  remoteListMcp,
  remoteListAgents,
  remoteReadRewindList,
  remoteListWorkspaces
} from './remote'
import { startPty, writePty, resizePty, stopPty, stopPtyBySession, stopAllPty, isPtyLive, livePtyIds, ptySessionId, adoptPty, sweepOrphanConhosts, sweepDeadParentConhosts } from './pty'
import {
  readFile,
  readImage,
  statFile,
  isDir,
  completeFiles,
  writeFile,
  listDir,
  savePastedImage,
  listCommandsWsl,
  resolveWinPath,
  wslHomeUnc
} from './files'
import {
  initHooks,
  setForeground,
  markIdle,
  setFallbackHandler,
  setSessionIndex,
  setNotifyClickHandler,
  runningSessionIds,
  detectWinVethIP
} from './hooks'
import type { HostKind, StartSessionOpts, PermissionRespond } from '../shared/types'
import type { PermissionUpdate } from '@anthropic-ai/claude-agent-sdk'
import { listSettingsFiles, readSettingsFile, writeSettingsFile, deleteSettingsFile } from './settingsFiles'
import { persistSuggestions } from './permRules'
import { appLog, installAppLog, logsDir } from './applog'
import { checkSessionEnv, type PreflightInput } from './preflight'
import {
  initUpdater,
  getState,
  check,
  download,
  install,
  cancelInstall,
  onWillQuit,
  startupApply,
  setVerifyMarker,
  markRendererAlive,
  inVerifyMode,
  scheduleAutoCheck,
  onSettingsChanged
} from './updater'
import type { AppSettings } from './settings'

type SettingsPatch = Partial<Omit<AppSettings, 'wslUsers'>> & { wslUsers?: string[] }

// ---- 自更新验证模式（DESIGN-UPDATE.md §4）----
// 应用器替换完文件后拉起本程序：cc2desk.exe --cc2desk-update-verify=<marker> [--cc2desk-update-hidden]
// 渲染层挂载（发 update:get）= 新版能跑 → 写 marker。主脚本本身坏了（语法错误）走不到这里，
// Electron 弹错误对话框挂着 → 应用器 60s 超时回滚。
const VERIFY_PREFIX = '--cc2desk-update-verify='
const verifyMode = process.argv.some((a) => a.startsWith(VERIFY_PREFIX))
const hiddenVerify = process.argv.includes('--cc2desk-update-hidden')
if (verifyMode) {
  setVerifyMarker((process.argv.find((a) => a.startsWith(VERIFY_PREFIX)) as string).slice(VERIFY_PREFIX.length))
  // 验证实例里主进程异常 = 新版不能跑：直接退出（应用器看到进程退出且没有 marker → 回滚），
  // 不弹 "A JavaScript error occurred in the main process" 对话框干等 60s。
  for (const ev of ['uncaughtException', 'unhandledRejection'] as const) {
    process.on(ev, (e) => {
      try {
        console.error(`[update-verify] ${ev}:`, e)
      } catch {}
      app.exit(3)
    })
  }
  // 兜底看门狗：挂着不动（没崩也没挂载）45s 就退，比应用器的 60s 早。
  // 不能 unref：Electron 主进程里 unref 的定时器不会自己唤醒事件循环（实测 45s 看门狗从未触发）。
  setTimeout(() => {
    if (inVerifyMode()) app.exit(2)
  }, 45000)
}
import {
  loadScheduler,
  getTasks,
  getRuns,
  addTask,
  updateTask,
  removeTask,
  runNow,
  cancelRun,
  stopScheduler
} from './scheduler'

// 数据目录便携化：所有运行数据（应用设置 / 钩子脚本 / 托管配置文件 / Chromium 缓存
// GPU 缓存 / Local Storage / crash dumps…）都放软件目录下，不写 C 盘 AppData。
// 打包 = exe 旁 data/；dev = 项目根 dev-data/（避免写进 node_modules）。
// 必须在任何 userData 访问之前执行（app ready 前调 setPath 才生效）。
const portableDataDir = app.isPackaged
  ? path.join(path.dirname(process.execPath), 'data')
  : path.join(app.getAppPath(), 'dev-data')
app.setPath('userData', portableDataDir)
app.setPath('crashDumps', path.join(portableDataDir, 'logs'))
// 目录先建好：hooks 脚本 / 应用设置的首次写盘不等 Chromium 建缓存目录
fs.mkdirSync(portableDataDir, { recursive: true })
// 应用日志（<数据目录>/logs/cc2desk.log）：越早接管越好，后面所有 console.* 都进日志。
installAppLog()
appLog('app', `start v${app.getVersion()} electron ${process.versions.electron} node ${process.versions.node}`, { packaged: app.isPackaged })

let win: BrowserWindow | null = null

// 安全推送给 renderer：窗口已销毁（退出时 will-quit 杀 pty 会冲出一批 data/exit 事件，
// 回调里再 send 就抛 "Object has been destroyed"）时静默丢弃，不让它崩掉主进程。
function sendToWin(channel: string, ...args: unknown[]): void {
  // 外部接口靠同一条事件流配对回答（窗口没了也要喂给它）
  if (channel === 'session:event') extApiTap(args[0])
  // 这类只给外部接口用，渲染层不认识
  if (channel === 'session:event' && (args[0] as { type?: string } | undefined)?.type === 'queued-absorbed') return
  if (!win || win.isDestroyed()) return
  try {
    win.webContents.send(channel, ...args)
  } catch {
    /* 窗口销毁竞态，忽略 */
  }
}

// 外部接口（main/extapi.ts）：设置开着才起。验证实例 / 隐藏验证实例不起（几秒就退的临时进程，
// 不能盖掉真正实例的 extapi.json）。
async function applyExtApi(): Promise<void> {
  if (verifyMode || hiddenVerify) return
  const s = getSettings()
  const want = { port: s.extapiPort, token: s.extapiToken, lan: s.extapiLan }
  if (s.extapi) {
    // 固定端口变了 / 令牌在固定和随机之间切换 → 重启服务；只是换了一个固定令牌 → 直接换
    if (extApiNeedsRestart(want)) stopExtApi()
    if (extApiInfo().enabled) {
      extApiRetoken(want.token)
      return
    }
    try {
      await startExtApi(
        {
          listSessions: () => listPeers(),
          // 会话显示名 = 侧栏标题同一套规则：sidecar 自定义标题 → jsonl 头推导 → 回落花名册名字。
          // 之前 ExtAPI 直接暴露目录名，改过名的会话和界面对不上（cc移动端反馈）。
          // SSH 无 UNC 桥 → 让 daemon 列工作区（实现同源）；任何一步读不到都回落 p.name。
          displayName: async (p) => {
            try {
              if (p.host === 'ssh') {
                const wss = await remoteListWorkspaces(p.sshHost, [p.id])
                for (const ws of wss ?? []) {
                  const hit = ws.sessions.find((s) => s.sessionId === p.id)
                  if (hit?.title && hit.title !== '(无标题)') return hit.title
                }
                return p.name
              }
              const dir = await sessionDir(encodeCwd(p.cwd), p.host, p.wslUser)
              const meta = await readSessionMeta(dir, p.id)
              if (meta.title) return meta.title
              const t = parseHead(await readHeadText(path.join(dir, `${p.id}.jsonl`))).title
              return t && t !== '(无标题)' ? t : p.name
            } catch {
              return p.name
            }
          },
          deliver: (hostLabel, sessionId, payload) => deliverTo(hostLabel, sessionId, payload),
          readHistory: async (p) => {
            const dirName = encodeCwd(p.cwd)
            if (p.host === 'ssh') return remoteReadHistory(p.sshHost, dirName, p.id)
            return readHistory(p.id, await sessionDir(dirName, p.host, p.wslUser))
          },
          log: (msg, data) => appLog('extapi', msg, data),
          wslIpAddress: () => detectWinVethIP(),
          dataDir: () => app.getPath('userData')
        },
        want
      )
    } catch (e) {
      appLog('extapi', 'cannot start', { error: e instanceof Error ? e.message : String(e) })
    }
  } else if (extApiInfo().enabled) {
    stopExtApi()
  }
}

// 把窗口提到前台（点系统通知时用）：后台/最小化都恢复并聚焦。
function focusWindow(): void {
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

// 会话文件目录：windows 用本地 projects 根，wsl 用 UNC 根（//wsl.localhost/<distro>/...）。
// workspaceDir 是编码后的目录名（如 D--IDEA-me-... 或 -mnt-d-IDEA-me-...）。
// wsl 按会话自己的 wslUser 定位（空 = 默认用户），不再用全局单值。
async function sessionDir(workspaceDir: string, host: string, wslUser?: string): Promise<string> {
  const root = host === 'wsl' ? (await wslProjectsRoot(wslUser)) ?? projectsRoot() : projectsRoot()
  // 空 / 相对逃逸的名字直接拒绝：以前 wsDir 为空时 path.join 落到 projects 根，sidecar 写成了根目录下的散文件
  // （实测 /home/ai/.claude/projects/<sessionId>.cc2desk.json）。
  if (!workspaceDir || workspaceDir === '.' || workspaceDir === '..' || path.isAbsolute(workspaceDir) || /[\\/]/.test(workspaceDir))
    throw new Error(`会话目录名不合法：${workspaceDir}`)
  return path.join(root, workspaceDir)
}

// WSL：新 cwd 的会话目录必须以目标用户身份建。UNC（9P）建的目录属主固定是 root、755，claude 以普通用户
// 跑时在里面建不了 jsonl → 这个项目永远建不了会话（只有 root 用户不受影响）。全新 cwd 的目录在首条消息
// 之前还不存在，而新建会话时 saveMeta 先落 sidecar，所以要在写之前先按用户 mkdir -p。
// 已存在的目录（哪怕是以前被 UNC 建成 root 属主的坏目录）mkdir -p 是空操作，不改动属主。
async function ensureSessionDir(dir: string, host: string, wslUser?: string): Promise<void> {
  if (host !== 'wsl') return
  const linux = uncToLinux(dir)
  if (!linux) return
  // mkdir -p 之后顺带验一下该用户能不能写（已有目录属主不对时 mkdir 是空操作、不报错，
  // 真正的问题要到 claude 建 jsonl 时才暴露）。写不了记日志。
  const r = await wslExecAsUser(wslUser ?? '', `mkdir -p ${shQuote(linux)} 2>/dev/null && test -w ${shQuote(linux)} && test -x ${shQuote(linux)}`, undefined, 15000)
  if (r.code !== 0) appLog('session-dir', 'session dir not writable by the session user', { dir: linux, wslUser: wslUser ?? '', code: r.code })
}


// 当前活着的 sessionId 集合（可视化进程 + TUI pty）。迁移前用它做 live 守卫。
function liveIdSet(): Set<string> {
  const live = new Set(liveSessionIds())
  for (const pid of livePtyIds()) {
    if (pid.startsWith('tui-')) live.add(ptySessionId(pid))
  }
  return live
}

// 应用图标：放项目根（app.getAppPath() 下），dev 与打包后都能解析到。
function appIcon(): string {
  return path.join(app.getAppPath(), 'icon.png')
}

// show=false：自更新的隐藏验证模式（DESIGN-UPDATE.md §4）——只验证新版能起、渲染层能挂载。
function createWindow(show = true): void {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    show,
    title: 'cc2desk',
    icon: appIcon(),
    backgroundColor: '#0d1117',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'])
    // dev 下 F12 开/关 devtools。Menu.setApplicationMenu(null) 把默认菜单连同
    // "切换开发者工具"的 F12 加速器一起删了，这里用 before-input-event 补回来（仅 dev）。
    win.webContents.on('before-input-event', (event, input) => {
      if (input.key === 'F12') {
        win!.webContents.toggleDevTools()
        event.preventDefault()
      }
    })
  } else {
    win.loadFile(path.join(__dirname, '../renderer/index.html'))
  }
}

function registerIpc(): void {
  // 列工作区（左侧树）。"激活"= 可视化进程活着 或 TUI pty 活着。
  // ptyId 形如 `tui-<sessionId>`，映射回 sessionId 后并入 live 集合。
  // poll=true（自动轮询）→ 死会话吃缓存（0 IO），只重读 live；poll=false（手动刷新/变更）→ 全量重读。
  ipcMain.handle('ws:list', async (_e, poll: boolean) => {
    const live = liveIdSet()
    // Windows + WSL 工作区合并（WSL 无发行版时返回空，不影响 Windows）
    const [win, wsl] = await Promise.all([listWorkspaces(live, poll), listWorkspacesWsl(live, poll)])
    const all = [...win, ...wsl]
    // 喂会话索引给 hooks（通知弹标题用）：sessionId → { title, cwd }
    const idx: Record<string, { title: string; cwd: string }> = {}
    for (const ws of all) for (const s of ws.sessions) idx[s.sessionId] = { title: s.title, cwd: ws.cwd }
    setSessionIndex(idx)
    return all
  })
  // WSL 目录读不到时的降级提示（listWorkspacesWsl 每轮更新）。渲染层每次刷新列表后取一次。
  ipcMain.handle('ws:wslIssue', () => getWslIssue())

  // 迁移目录（Windows + WSL）：整工作区挪到新路径编码目录 + 改写 jsonl 里的 cwd。
  ipcMain.handle(
    'ws:migrate',
    async (_e, host: string, dir: string, wslUser: string | undefined, oldCwd: string, newCwd: string) => {
      return migrateWorkspace({
        host: host as HostKind,
        dir,
        wslUser,
        oldCwd,
        newCwd,
        liveIds: liveIdSet()
      })
    }
  )

  // 迁移用户（仅 WSL，会话级）：把某会话挪到目标用户的 projects 根。
  ipcMain.handle(
    'session:migrateUser',
    async (_e, dir: string, fromUser: string, toUser: string, sessionId: string) => {
      return migrateSessionUser({ dir, fromUser, toUser, sessionId, liveIds: liveIdSet() })
    }
  )

  // 读某会话历史。tail = 只渲染最近 N 条（防大会话卡死）；undefined = 全量。
  // ssh 无 UNC 桥 → 走远端 daemon（dir 用 encodeCwd 后的目录名，daemon 侧拼 projectsRoot）。
  // lazyTotal：顶部「更早的 N 条」的数字没数出来时先返回（几百 MB 的会话数一遍要一两秒，
  // 不该挡住切会话），渲染层随后用 session:historyOmitted 取。
  ipcMain.handle(
    'session:history',
    async (_e, workspaceDir: string, sessionId: string, host: string, wslUser?: string, tail?: number, sshHost?: string) => {
      if (host === 'ssh') return remoteReadHistory(sshHost, workspaceDir, sessionId, tail)
      const dir = await sessionDir(workspaceDir, host, wslUser)
      return readHistory(sessionId, dir, tail, tail ? { lazyTotal: true } : undefined)
    }
  )

  // 原地 /rewind 后作废尾读缓存：下次读整份重扫（重扫按主链过滤，不显示废弃分支）。
  // CLI 新进程从回退点续写的字节可能还没落盘，续读检测兜不住，得主动丢缓存。
  ipcMain.handle(
    'session:historyReset',
    async (_e, workspaceDir: string, sessionId: string, host: string, wslUser?: string, sshHost?: string) => {
      if (host === 'ssh') return remoteHistoryReset(sshHost, workspaceDir, sessionId)
      resetHistory(sessionId, await sessionDir(workspaceDir, host, wslUser))
      return true
    }
  )

  // 历史横幅上的数字（见上）。没有更早的消息 → null。
  ipcMain.handle(
    'session:historyOmitted',
    async (_e, workspaceDir: string, sessionId: string, host: string, wslUser?: string, sshHost?: string) => {
      if (host === 'ssh') return remoteReadHistoryOmitted(sshHost, workspaceDir, sessionId)
      const dir = await sessionDir(workspaceDir, host, wslUser)
      return readHistoryOmitted(sessionId, dir)
    }
  )

  // ↑ 输入历史：当前会话（sessionId）自己的输入排最前，其后才是本工作区其它会话的（都新的在前）。
  // cwd 是原始路径，先编码成 claude 的 projects 目录名再定位。
  ipcMain.handle(
    'session:inputHistory',
    async (_e, cwd: string, host: string, wslUser?: string, sshHost?: string, sessionId?: string) => {
      if (host === 'ssh') return remoteReadUserInputs(sshHost, encodeCwd(cwd), sessionId)
      const dir = await sessionDir(encodeCwd(cwd), host, wslUser)
      return readUserInputs(dir, undefined, undefined, sessionId)
    }
  )

  // 远端（WSL/SSH）会话起进程期间，把连接准备进度（检查 → 下载远端包 → 推送 → 解压 →
  // 启动）转给 renderer。进度按连接 key 上报：onRemoteProgress 是全局订阅，多条连接
  // 同时冷启动（如旁聊 + 主会话分属 wsl / ssh）时会串台 → 只转发本次 start 所等的那条连接。
  const withRemoteProgress = <T>(opts: StartSessionOpts, fn: () => Promise<T>): Promise<T> => {
    if (opts.host !== 'wsl' && opts.host !== 'ssh') return fn()
    const key = remoteConnKey(opts)
    const off = onRemoteProgress((k, progress) => {
      if (k !== key) return
      sendToWin('session:event', { type: 'remote-progress', progress })
    })
    return fn().finally(off)
  }

  // 新建 / resume 会话（带第一条消息，等 init 拿到真实 session_id）
  ipcMain.handle('session:start', async (_e, opts: StartSessionOpts, firstMessage: string) => {
    console.log('[cc2desk] startSession', JSON.stringify(opts))
    try {
      return await withRemoteProgress(opts, () =>
        startSession(opts, firstMessage, (ev) => {
          if (ev.type === 'error') appLog('session-start', 'error event', { host: opts.host, cwd: opts.cwd, wslUser: opts.wslUser, sessionId: ev.sessionId }, ev.message)
          sendToWin('session:event', ev)
        })
      )
    } catch (e: any) {
      appLog('session-start', 'startSession REJECT', { host: opts.host, cwd: opts.cwd, wslUser: opts.wslUser }, e)
      throw e
    }
  })

  // 点开即起：resume 已有会话或全新会话（priming /model，不落 jsonl）。
  // 返回 session id：resume 立即回，新会话在 init 回填后回（renderer 拿它回填 selection）。
  ipcMain.handle('session:startIdle', (_e, opts: StartSessionOpts) =>
    withRemoteProgress(opts, () =>
      startSessionIdle(opts, (ev) => {
        if (ev.type === 'error') appLog('session-start', 'idle error event', { host: opts.host, cwd: opts.cwd, wslUser: opts.wslUser, sessionId: ev.sessionId }, ev.message)
        sendToWin('session:event', ev)
      })
    ).catch((e: any) => {
      appLog('session-start', 'startIdle REJECT', { host: opts.host, cwd: opts.cwd, wslUser: opts.wslUser }, e)
      throw e
    })
  )

  // 发送消息
  ipcMain.on('session:send', (_e, sessionId: string, text: string) => {
    sendUserMessage(sessionId, text)
  })

  // 停止会话 = 中止当前回合（不杀进程，绿圆保持不闪绿）。
  ipcMain.on('session:stop', (_e, sessionId: string) => {
    stopSession(sessionId)
    markIdle(sessionId) // 中止 → 状态机置 idle（绿圆不闪），不等 Stop 钩子
  })

  // 关闭会话 = 真杀进程（右键"关闭" / 关闭全部 / 切到 TUI 前释放）。
  // 杀完会话不再 live → 绿圆变灰。
  ipcMain.on('session:kill', (_e, sessionId: string) => {
    killSession(sessionId)
  })

  // 权限卡片答复（内置模式）：renderer 点 允许/拒绝/总是允许 → 解 canUseTool 的挂起。
  // 远端（daemon）会话本地无 resolver → 整包转发 remote.ts（persist 落盘在远端做）。
  // 幂等：resolver 取出即删，重复提交（双击）第二次返回 false，不炸。
  ipcMain.handle('session:permRespond', async (_e, r: PermissionRespond) => {
    const resolve = pendingResolver(r.sessionId, r.toolUseID)
    if (!resolve) return remotePermRespond(r) // 远端会话（permission-resolved 由 daemon 回推）
    resolve(
      r.behavior === 'allow'
        ? {
            behavior: 'allow',
            updatedPermissions: r.updatedPermissions as PermissionUpdate[] | undefined,
            // AskUserQuestion：把用户答案并进工具入参（{ ...input, answers }），CLI 据此执行、不再弹卡
            updatedInput: r.updatedInput
          }
        : { behavior: 'deny', message: r.message ?? '用户在 cc2desk 中拒绝了此操作' }
    )
    // "记住（跨重启）"：把 suggestions 写进 <cwd>/.claude/settings.local.json。
    // 进程内 updatedPermissions 只活到本进程；这里落盘让下次起 claude 时已生效。
    //   - addRules/replaceRules → permissions.allow（细粒度工具规则）
    //   - setMode（如 acceptEdits，文件编辑类工具的"总是允许"）→ permissions.defaultMode
    // 尽力而为（fire-and-forget）：写失败不影响本次允许，只少一条持久化规则。
    if (r.persist && r.behavior === 'allow' && r.cwd && r.updatedPermissions?.length) {
      void persistSuggestions(r.cwd, r.updatedPermissions).catch(() => {})
    }
    sendToWin('session:event', { type: 'permission-resolved', sessionId: r.sessionId, toolUseID: r.toolUseID })
    return true
  })

  // 查询是否 live
  ipcMain.handle('session:isLive', (_e, sessionId: string) => isLive(sessionId))

  // ---- P2：状态栏三切换器 + 上下文用量（仅内置 live 会话，非 live 返回 null / 抛错）----
  ipcMain.handle('session:getSettings', (_e, sessionId: string) => getSessionSettings(sessionId))

  // 切换失败（SDK reject）→ error 事件上抛（弹现有 error-banner），settings 不更新（UI 回弹）
  const settingSetters: Record<string, (id: string, v: any) => Promise<void>> = {
    'session:setModel': setSessionModel,
    'session:setPermissionMode': setSessionPermissionMode,
    'session:setEffort': setSessionEffort,
    // 自动回答：value 是 boolean，这里只是类型标成 string，原样透传
    'session:setAutoAnswer': setSessionAutoAnswer
  }
  for (const [channel, fn] of Object.entries(settingSetters)) {
    ipcMain.handle(channel, async (_e, sessionId: string, value: string | null) => {
      try {
        await fn(sessionId, value as string)
        return true
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        // 模型被 CLI 运行时拒绝（"Model … not found"）：网关模型只认启动时的 --model，
        // 不弹错误横幅，改回 {ok:false, restartable:true}，由渲染层落盘 --model 并重启会话兜底。
        const restartable = channel === 'session:setModel' && /not found/i.test(msg)
        if (!restartable) {
          sendToWin('session:event', {
            type: 'error',
            sessionId,
            message: `切换设置失败：${msg}`
          })
        }
        return channel === 'session:setModel' ? { ok: false, restartable } : false
      }
    })
  }

  // P3 后台任务面板：停掉某个后台任务。失败（会话不在线 / 任务已不在）→ 返回 false，
  // 不弹 error-banner（停一个已消失的任务不算错误，面板会随 background_tasks_changed 自动收敛）。
  ipcMain.handle('session:stopBackgroundTask', async (_e, sessionId: string, taskId: string) => {
    try {
      await stopBackgroundTask(sessionId, taskId)
      return true
    } catch {
      return false
    }
  })

  // 上下文用量（full → summary 降级 → null）
  ipcMain.handle('session:getContextUsage', (_e, sessionId: string) => getContextUsage(sessionId))

  // /rewind（内置模式）：列表读会话文件（windows/wsl 直接读，ssh 走 daemon）；恢复代码走会话的 SDK 句柄。
  ipcMain.handle(
    'session:rewindList',
    async (_e, workspaceDir: string, sessionId: string, host: string, wslUser?: string, sshHost?: string) => {
      if (host === 'ssh') return remoteReadRewindList({ host, wslUser, sshHost }, workspaceDir, sessionId)
      const dir = await sessionDir(workspaceDir, host, wslUser)
      return readRewindList(path.join(dir, sessionId + '.jsonl'))
    }
  )
  ipcMain.handle('session:rewindDryRun', (_e, sessionId: string, uuid: string) => rewindFiles(sessionId, uuid, true))
  ipcMain.handle('session:rewindFiles', (_e, sessionId: string, uuid: string) => rewindFiles(sessionId, uuid, false))

  // 前台切换：renderer 选中会话变化时调（null = 无选中）。驱动状态机"已读"。
  ipcMain.on('session:setForeground', (_e, sessionId: string | null) => setForeground(sessionId))

  // 重命名会话（写 sidecar，不动 jsonl）
  ipcMain.handle(
    'session:rename',
    async (
      _e,
      workspaceDir: string,
      sessionId: string,
      title: string,
      host: string,
      wslUser?: string,
      sshHost?: string
    ) => {
      // ssh 无 UNC 桥：sidecar 在远端，交 daemon 写（实现同源 pure/session-meta.ts）。
      // 否则会落到 Windows 的 ~/.claude/projects —— 改了个不存在的文件，UI 上名字却"改了"。
      if (host === 'ssh') return remoteRenameSession(sshHost, workspaceDir, sessionId, title)
      const dir = await sessionDir(workspaceDir, host, wslUser)
      await ensureSessionDir(dir, host, wslUser)
      await renameSession(dir, sessionId, title).catch((e: any) => {
        appLog('session-meta', 'rename failed', { workspaceDir, sessionId, host, wslUser }, e)
        throw e
      })
    }
  )

  // 保存会话元信息（名称 + 额外参数 + settings 文件路径，合并写 sidecar）
  ipcMain.handle(
    'session:saveMeta',
    async (
      _e,
      workspaceDir: string,
      sessionId: string,
      meta: SessionMetaPatch,
      host: string,
      wslUser?: string,
      sshHost?: string
    ) => {
      if (host === 'ssh') return remoteSaveMeta(sshHost, workspaceDir, sessionId, meta)
      const dir = await sessionDir(workspaceDir, host, wslUser)
      await ensureSessionDir(dir, host, wslUser)
      await saveMeta(dir, sessionId, meta).catch((e: any) => {
        appLog('session-meta', 'saveMeta failed', { workspaceDir, sessionId, host, wslUser }, e)
        throw e
      })
    }
  )

  // 删除会话（删 jsonl + sidecar）
  ipcMain.handle(
    'session:delete',
    async (_e, workspaceDir: string, sessionId: string, host: string, wslUser?: string, sshHost?: string) => {
      if (host === 'ssh') return remoteDeleteSession(sshHost, workspaceDir, sessionId)
      const dir = await sessionDir(workspaceDir, host, wslUser)
      await deleteSession(dir, sessionId)
    }
  )

  // 复制会话（保留上下文，返回新 sessionId）。WSL 侧新 jsonl 以目标用户身份在 WSL 内落盘
  // （9P 写会成 root 属主 → claude 写不了 → /compact EACCES），所以把 host/wslUser 传下去。
  ipcMain.handle(
    'session:copy',
    async (_e, workspaceDir: string, sessionId: string, host: string, wslUser?: string, sshHost?: string) => {
      if (host === 'ssh') return remoteCopySession(sshHost, workspaceDir, sessionId)
      const dir = await sessionDir(workspaceDir, host, wslUser)
      return await copySession(dir, sessionId, host as HostKind, wslUser)
    }
  )

  // 用户主目录（新建会话弹窗的默认 cwd）
  ipcMain.handle('app:home', () => app.getPath('home'))

  // 新建会话前的环境预检（只探测不修改）。结果进日志，方便事后对得上"当时为什么起不来"。
  ipcMain.handle('session:preflight', async (_e, input: PreflightInput) => {
    try {
      const r = await checkSessionEnv(input)
      if (r.issues.length)
        appLog('preflight', r.ok ? 'warnings' : 'blocked', {
          host: input.host,
          cwd: input.cwd,
          wslUser: input.wslUser,
          mode: input.mode,
          issues: r.issues.map((i) => `${i.fatal ? 'FATAL ' : 'warn  '}${i.code}: ${i.message}`)
        })
      return r
    } catch (e: any) {
      // 预检自己出错不能挡住新建会话：当作"没查"
      appLog('preflight', 'check failed', e)
      return { ok: true, issues: [], checked: false }
    }
  })

  // 打开日志目录（启动失败横幅上的链接）
  ipcMain.handle('app:openLogs', async () => {
    const dir = logsDir()
    fs.mkdirSync(dir, { recursive: true })
    return shell.openPath(dir)
  })

  // 用系统默认程序打开 http(s) 链接（手动更新时下载 zip）。其它协议一律拒绝。
  ipcMain.handle('shell:openExternal', (_e, url: string) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) return shell.openExternal(url)
  })

  // 原生文件夹选择器（新建会话选 Windows 目录用）。取消 → null。
  ipcMain.handle('dialog:pickDir', async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory'] })
    return r.canceled ? null : (r.filePaths[0] ?? null)
  })

  // WSL 某用户的 $HOME（WSL 目录导航器起点）。user 空 = 默认用户。无 WSL/发行版 → null。
  ipcMain.handle('wsl:home', async (_e, user?: string) => (await wslHome(user)) ?? null)

  // 应用设置：读（refreshMs + wslUsers）。
  ipcMain.handle('settings:get', () => getSettings())
  // 托管配置文件（settings-files）：列表/读/写（含新建，校验 JSON）/删
  ipcMain.handle('settingsFiles:list', () => listSettingsFiles())
  ipcMain.handle('settingsFiles:read', (_e, name: string) => readSettingsFile(name))
  ipcMain.handle('settingsFiles:write', (_e, name: string, content: string) =>
    writeSettingsFile(name, content)
  )
  ipcMain.handle('settingsFiles:delete', (_e, name: string) => deleteSettingsFile(name))
  // 应用设置：改（合并写 + 落盘 + 应用）。返回新设置（供 UI 回显）+ 外部接口的设置有没有变。
  function applySettings(patch: SettingsPatch): { r: ReturnType<typeof getSettings>; extChanged: boolean } {
    const before = getSettings()
    const key = (s: typeof before) => `${s.updateServer}|${s.updateChannel}`
    const prevKey = key(before)
    const prevAuto = before.updateAutoCheck
    const prevExtApi = before.extapi
    const prevExtPort = before.extapiPort
    const prevExtToken = before.extapiToken
    const prevExtLan = before.extapiLan
    const r = updateSettings(patch)
    if (patch.mochi) mochiForget()
    // 更新服务器/通道变了 → 旧结论作废并重查；只是把自动检查打开 → 排一次延迟检查
    onSettingsChanged(key(r) !== prevKey || (r.updateAutoCheck && !prevAuto))
    return { r, extChanged: r.extapi !== prevExtApi || r.extapiPort !== prevExtPort || r.extapiToken !== prevExtToken || r.extapiLan !== prevExtLan }
  }

  // 外部接口的开关 / 固定端口 / 令牌变了 → 即时起 / 停 / 重启，等它做完再回渲染层
  // （设置弹窗保存完立刻能读到新端口）。
  ipcMain.handle('settings:set', async (e, patch: SettingsPatch) => {
    const { r, extChanged } = applySettings(patch)
    if (extChanged) await Promise.race([applyExtApi(), new Promise((res) => setTimeout(res, 8000))])
    return r
  })

  // ClawdMochi 桌面状态灯（shared/mochi.ts + main/mochi.ts）：发事件 / 测连接。
  // 都是 1 秒超时快速失败，永不抛到渲染层。
  ipcMain.handle('mochi:event', (_e, state: string) => mochiSendEvent(state))
  ipcMain.handle('mochi:test', (_e, url: string) => mochiTest(url))
  // 外部接口状态（设置弹窗显示端口 / 地址 / 当前令牌用）
  ipcMain.handle('extapi:info', () => extApiInfo())

  // 自更新（DESIGN-UPDATE.md §5）。
  // update:get 兼作"验证信号"：应用器拉起的验证实例里，renderer 挂载后发来这条 = 新版能跑。
  ipcMain.handle('update:get', () => {
    const wasVerifying = inVerifyMode()
    markRendererAlive()
    // 隐藏验证模式：marker 已写，收工退出
    if (hiddenVerify && wasVerifying) setTimeout(() => app.exit(0), 500)
    return getState()
  })
  ipcMain.handle('update:check', () => check())
  ipcMain.handle('update:download', () => download(true))
  ipcMain.handle('update:install', () => install())

  // 列项目自定义斜杠命令（/ 补全菜单用）。ssh 无 UNC 桥 → 远端 daemon；wsl 的 cwd 是
  // linux 路径，直接 listCommands 会在 Windows 侧读 \home\... → 全部落空（项目命令永远
  // 列不出来，只剩 Windows 用户的命令）→ 经 UNC/原生盘读。
  ipcMain.handle('commands:list', (_e, cwd: string, host?: string, sshHost?: string, wslUser?: string) => {
    if (host === 'ssh') return remoteListCommands(sshHost, cwd)
    if (host === 'wsl') return listCommandsWsl(cwd, wslUser)
    return listCommands(cwd)
  })

  // P3 三个浏览器（技能 / MCP / 子代理）。按 host 路由，与 commands:list 同理：
  //   ssh  → 远端 daemon（无 UNC 桥；实现与本地同源 skills.ts / mcp.ts / agents.ts）
  //   wsl  → Windows 侧经原生盘 / UNC 读：cwd 换成 Windows 可读路径，homeDir 换成 WSL home 的
  //          UNC；~/.claude.json 的 projects 键仍是 linux cwd（projectKey）
  //   其它 → 本地
  const browserHome = async (host?: string, wslUser?: string) =>
    host === 'wsl' ? ((await wslHomeUnc(wslUser)) ?? os.homedir()) : os.homedir()
  ipcMain.handle('skills:list', async (_e, cwd: string, host?: string, sshHost?: string, wslUser?: string) => {
    if (host === 'ssh') return remoteListSkills(sshHost, cwd)
    if (host === 'wsl') return listSkills(await resolveWinPath(cwd, '.'), await browserHome(host, wslUser))
    return listSkills(cwd)
  })

  // P3 MCP 面板：列当前会话能用的 MCP server（三处合并，只读）
  ipcMain.handle('mcp:list', async (_e, cwd: string, host?: string, sshHost?: string, wslUser?: string) => {
    if (host === 'ssh') return remoteListMcp(sshHost, cwd)
    if (host === 'wsl') {
      return listMcpServers(await resolveWinPath(cwd, '.'), await browserHome(host, wslUser), cwd)
    }
    return listMcpServers(cwd)
  })

  // P3 子代理浏览器：列项目级 + 用户级自定义子代理（含 .md 全文）
  ipcMain.handle('agents:list', async (_e, cwd: string, host?: string, sshHost?: string, wslUser?: string) => {
    if (host === 'ssh') return remoteListAgents(sshHost, cwd)
    if (host === 'wsl') return listAgents(await resolveWinPath(cwd, '.'), await browserHome(host, wslUser))
    return listAgents(cwd)
  })
  // 多会话协作：全局花名册（Windows + 各远端侧），渲染层"协作"面板用
  ipcMain.handle('peers:list', async () => listPeers())
  // 协作组管理（docs/DESIGN-COLLAB.md §12）：数据在 <userData>/collab-groups.json；保存 / 删除后通知在线成员
  ipcMain.handle('collab:list', async () => getGroups())
  ipcMain.handle('collab:save', (_e, input: unknown) => {
    const r = saveGroup(input)
    if (r.ok) collabNotifySoon()
    return r
  })
  ipcMain.handle('collab:delete', (_e, id: string) => {
    const r = deleteGroup(id)
    collabNotifySoon()
    return r
  })

  // P3 定时任务：列任务 + 运行历史
  ipcMain.handle('scheduler:list', () => ({ tasks: getTasks(), runs: getRuns() }))
  // 新增任务
  ipcMain.handle(
    'scheduler:add',
    (_e, input: { name: string; prompt: string; cwd: string; intervalMs: number; maxBudgetUsd: number; enabled: boolean }) =>
      addTask(input)
  )
  // 更新任务（改间隔/启用状态会重排 timer）
  ipcMain.handle(
    'scheduler:update',
    (
      _e,
      id: string,
      patch: Partial<{ name: string; prompt: string; cwd: string; intervalMs: number; maxBudgetUsd: number; enabled: boolean }>
    ) => updateTask(id, patch)
  )
  // 删除任务（运行中的 query 一并取消）
  ipcMain.handle('scheduler:remove', (_e, id: string) => {
    removeTask(id)
  })
  // 立即跑一次（不等 nextRunAt）
  ipcMain.handle('scheduler:runNow', (_e, id: string) => {
    runNow(id)
  })
  // 取消某任务正在运行的 query
  ipcMain.handle('scheduler:cancel', (_e, id: string) => {
    cancelRun(id)
  })

  // 文件查看器：读文件（带大小上限 + 二进制检测）。ssh 无 UNC 桥 → 走远端 daemon。
  ipcMain.handle('files:read', (_e, cwd: string, filePath: string, host?: string, sshHost?: string) =>
    host === 'ssh' ? remoteReadFile(sshHost, cwd, filePath) : readFile(cwd, filePath)
  )

  // 文件查看器：读图片（png/jpg/gif/webp/bmp/ico/avif → data URL 直接显示）
  ipcMain.handle('files:readImage', (_e, cwd: string, filePath: string, host?: string, sshHost?: string) =>
    host === 'ssh' ? remoteReadImage(sshHost, cwd, filePath) : readImage(cwd, filePath)
  )

  // 文件查看器：stat（轮询判断是否被外部修改）
  ipcMain.handle('files:stat', (_e, cwd: string, filePath: string, host?: string, sshHost?: string) =>
    host === 'ssh' ? remoteStatFile(sshHost, cwd, filePath) : statFile(cwd, filePath)
  )

  // 是否目录（点路径时判"目录→展开树" vs "文件→开 tab"，避免目录 readFile 报 EISDIR）
  ipcMain.handle('files:isDir', (_e, cwd: string, filePath: string, host?: string, sshHost?: string) =>
    host === 'ssh' ? remoteIsDir(sshHost, cwd, filePath) : isDir(cwd, filePath)
  )

  // @ 文件补全：在 cwd 下递归找匹配 query 的文件
  ipcMain.handle('files:complete', (_e, cwd: string, query: string, host?: string, sshHost?: string) =>
    host === 'ssh' ? remoteCompleteFiles(sshHost, cwd, query) : completeFiles(cwd, query)
  )

  // 文件树 / WSL 目录导航器：列某目录直接子项
  ipcMain.handle('files:listDir', (_e, cwd: string, subpath: string, host?: string, sshHost?: string) =>
    host === 'ssh' ? remoteListDir(sshHost, cwd, subpath) : listDir(cwd, subpath)
  )

  // 文件编辑器：写文件（Monaco 保存）。ssh 无 UNC 桥 → 远端 daemon（否则 linux 路径会被
  // 当本地路径写：报错，或更糟——写进 WSL 的同名路径）。
  ipcMain.handle(
    'files:write',
    (_e, cwd: string, filePath: string, content: string, host?: string, sshHost?: string) =>
      host === 'ssh' ? remoteWriteText(sshHost, cwd, filePath, content) : writeFile(cwd, filePath, content)
  )
  // 粘贴图片：存到磁盘，返回 claude 能 Read 到的路径（stream-json 内嵌不了图片块）。
  // ssh 无 UNC 桥 → 走远端 daemon（fname/ext 逻辑同 savePastedImage）。
  ipcMain.handle(
    'files:saveImage',
    async (_e, cwd: string, host: string, data: ArrayBuffer, mime: string, sshHost?: string) => {
      if (host === 'ssh') {
        const ext =
          mime === 'image/jpeg' ? 'jpg' : mime === 'image/gif' ? 'gif' : mime === 'image/webp' ? 'webp' : 'png'
        return remoteSaveImage(sshHost, cwd, `${Date.now()}.${ext}`, Buffer.from(data).toString('base64'))
      }
      return savePastedImage(cwd, host, data, mime)
    }
  )

  // 剪贴板读图（DOM paste 事件的兜底）：DOM 的 paste 事件只暴露 PNG/JPEG/GIF/WebP，
  // Windows 原生位图（CF_BITMAP，部分截图工具）不出现 → 走 Electron 原生 clipboard.readImage()
  // 读任意格式。无图 → null。
  ipcMain.handle('clipboard:readImage', () => {
    const img = clipboard.readImage()
    if (!img || img.isEmpty()) return null
    return { data: img.toPNG(), mime: 'image/png' }
  })

  // 剪贴板状态（右键菜单按内容显示"粘贴"/"粘贴图片"）：有图 / 有文本。
  // 有图 = readImage 非空（覆盖 CF_BITMAP/CF_DIB/PNG 等任意格式）；有文本 = 任一 text/* 格式。
  ipcMain.handle('clipboard:state', () => {
    const img = clipboard.readImage()
    const hasImage = !!(img && !img.isEmpty())
    const hasText = clipboard.availableFormats().some((f) => f.toLowerCase().startsWith('text'))
    return { hasImage, hasText }
  })

  // TUI 模式：起一个真交互的 claude（node-pty / ConPTY）。host 决定起法（windows=cmd /c claude，wsl=wsl.exe）。
  // extraArgs 是用户为该会话设置的额外参数（sidecar 持久化），拼进 claude 命令行。
  ipcMain.handle(
    'pty:start',
    async (
      _e,
      ptyId: string,
      cwd: string,
      resumeId: string | undefined,
      host: string,
      extraArgs?: string[],
      settingsPath?: string,
      wslUser?: string,
      fullPermissions?: boolean
    ) => {
      await startPty(ptyId, cwd, resumeId, host as HostKind, (ev) => {
        sendToWin('pty:event', ev)
      }, extraArgs, settingsPath, wslUser, fullPermissions).catch((e: any) => {
        appLog('pty', 'start failed', { ptyId, host, cwd, wslUser, resumeId }, e)
        throw e
      })
    }
  )

  // TUI 模式：往终端写（键盘输入）
  ipcMain.on('pty:write', (_e, ptyId: string, data: string) => writePty(ptyId, data))

  // TUI 模式：终端尺寸变化
  ipcMain.on('pty:resize', (_e, ptyId: string, cols: number, rows: number) => resizePty(ptyId, cols, rows))

  // TUI 模式：关闭终端
  ipcMain.on('pty:stop', (_e, ptyId: string) => stopPty(ptyId))

  // TUI 模式：按 sessionId 关闭终端（新建会话回填后 ptyId 是 tui-new-<tok>，
  // renderer 侧只知道 sessionId，用这条按 id 停，避免 ptyId 不匹配关不掉）
  ipcMain.on('pty:stopBySession', (_e, sessionId: string) => stopPtyBySession(sessionId))

  // TUI 模式：是否还活着
  ipcMain.handle('pty:isLive', (_e, ptyId: string) => isPtyLive(ptyId))

  // TUI 模式：新会话回填真实 sessionId 后登记（点亮绿圆 / 「打开的会话」）
  ipcMain.on('pty:adopt', (_e, ptyId: string, sessionId: string) => adoptPty(ptyId, sessionId))
}

app.whenReady().then(async () => {
  // 隐藏左上角默认应用菜单（File / Edit / View…），目前用不上
  Menu.setApplicationMenu(null)
  registerIpc()
  // 恢复应用设置（WSL 监听用户 + 轮询间隔 + 更新设置）。setMonitoredUsers 在这里应用。
  loadSettings()
  // 自更新客户端。dev 模式（未打包）内部自动禁用。
  initUpdater((s) => sendToWin('update:state', s))
  if (hiddenVerify) {
    // 隐藏验证：只起一个不显示的窗口，等渲染层挂载（update:get）写 marker 后退出。
    // 不起钩子服务 / 定时任务 / 清扫——这个进程只活几秒，不能和真正的实例抢端口。
    createWindow(false)
    return
  }
  // 上次退出时没来得及应用的更新：本目录没有别的实例 → 交给应用器（它会拉起新版）后自己退出。
  if (!verifyMode && (await startupApply())) {
    app.exit(0)
    return
  }
  createWindow()
  // 恢复定时任务（读盘 + 重排 enabled 任务的 timer）。
  loadScheduler()
  // 状态监测钩子：起 HTTP 服务 + 写 settings + 起 WSL 日志兜底轮询
  initHooks((ev) => sendToWin('session:event', ev))
  // 外部接口（设置开着时）：另一个只听本机 + WSL 网卡的本地 HTTP 服务
  await applyExtApi()
  // 启动清扫：上次运行残留的 conhost（父进程=本进程、无对应活 pty）。
  // 此刻还没有活 pty，本进程名下的 conhost 全是孤儿，安全。
  void sweepOrphanConhosts()
  // 跨实例清扫：杀掉"父进程已死"的 headless conhost（上个实例崩溃/强杀残留，
  // 对 sweepOrphanConhosts 不可见，会跨重启累积）。父进程死了 = ConPTY 已死 = 僵尸，安全。
  void sweepDeadParentConhosts()
  // WSL 回调走文件兜底时，通知用户（不静默）
  setFallbackHandler((msg) => sendToWin('hooks:fallback', msg))
  // 点系统通知 → 让 renderer 切到该会话
  // 点通知：先把窗口提到前台（后台/最小化都恢复），再切到该会话。
  setNotifyClickHandler((sessionId) => {
    focusWindow()
    sendToWin('hooks:notifyClick', sessionId)
  })
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
  // 启动 15s 后自动检查更新（≤ 24h 一次；设置里可关）
  scheduleAutoCheck()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// 退出警告（G 组 / P1-9）：有会话任务在跑时，关窗/Ctrl+Q 先确认。
// quitting 标志：用户点"退出"后置 true，before-quit 二次进入直接放行（无死循环）。
// 无任务在跑 → 直接 return，退出路径与现状完全一致（G3）。
let quitting = false
app.on('before-quit', (e) => {
  if (quitting) return
  // 在跑 = 状态机 running/needs-confirm（两模式共用）∩ 仍 live（滤掉已关闭会话的陈旧状态）。
  const running = runningSessionIds()
  const live = liveIdSet()
  let n = 0
  for (const id of running) if (live.has(id)) n++
  if (n === 0) return
  e.preventDefault()
  const r = dialog.showMessageBoxSync(win!, {
    type: 'warning',
    title: 'cc2desk',
    message: `有 ${n} 个会话任务在运行，退出会中断。仍要退出？`,
    buttons: ['退出', '取消'],
    defaultId: 1,
    cancelId: 1
  })
  if (r === 0) {
    quitting = true
    app.quit() // 二次进入 before-quit 时 quitting=true → 放行 → will-quit 杀进程
  } else {
    cancelInstall() // "重启以更新"被取消：撤销 relaunch 标记，更新留着下次
  }
})

// 退出前同步销毁所有子进程，避免 ConPTY 控制台宿主（conhost.exe）/ wsl.exe 残留。
// node-pty 的 _ptyNative.kill 是同步的，will-quit 里来得及；不显式 kill 的话
// Windows 不会自动杀 electron 的子进程，conhost 就变孤儿（已实测累积到几十个）。
app.on('will-quit', (e) => {
  stopAllPty()
  stopAllSessions()
  // 定时任务：清掉所有 timer（不再触发新运行）。正在跑的 headless query 随进程退出被杀。
  stopScheduler()
  // 外部接口：关服务、清掉令牌文件
  stopExtApi()
  // 有就绪的更新 → detached 拉起应用器（等本进程退出后替换文件、隐藏验证、不重启）。
  // 返回 Promise = 应用器还没确认启动：先挡住退出，确认后再 app.exit（不再走 will-quit）。
  const pending = onWillQuit()
  if (pending) {
    e.preventDefault()
    void pending.then(() => app.exit(0))
  }
})
