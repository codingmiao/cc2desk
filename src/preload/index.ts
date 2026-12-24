// Preload：在 main 与 renderer 之间架一座桥。
// 用 contextBridge 暴露最小 API，renderer 不直接碰 Node。
import { contextBridge, ipcRenderer } from 'electron'
import type { PeerSession } from '../shared/peers'
import type { CollabGroup } from '../shared/collab'
import type { GroupSaveResult } from '../main/collab'

// 把 main 的能力暴露成 window.cc2desk
contextBridge.exposeInMainWorld('cc2desk', {
  // poll=true（自动轮询）→ 死会话吃缓存；poll=false（手动刷新/变更）→ 全量重读。
  listWorkspaces: (poll: boolean) => ipcRenderer.invoke('ws:list', poll),
  // WSL 目录读不到时的降级提示（string；null = 正常或本机没有 WSL）。
  wslIssue: () => ipcRenderer.invoke('ws:wslIssue'),
  // tail = 只渲染最近 N 条（防大会话卡死）；不传 = 全量（输入历史等内部用途）。
  // sshHost：ssh 会话走远端 daemon 时定位连接用（wsl/windows 忽略）。
  readHistory: (wsDir: string, sessionId: string, host: string, wslUser?: string, tail?: number, sshHost?: string) =>
    ipcRenderer.invoke('session:history', wsDir, sessionId, host, wslUser, tail, sshHost),
  // ↑ 输入历史：本工作区所有会话的用户输入（跨会话聚合，最近在前）。
  // historyOmitted：readHistory(tail) 顶部横幅的数字还没数出来时用它取（null = 没有更早的消息）。
  historyOmitted: (wsDir: string, sessionId: string, host: string, wslUser?: string, sshHost?: string) =>
    ipcRenderer.invoke('session:historyOmitted', wsDir, sessionId, host, wslUser, sshHost),
  // historyReset：原地 /rewind 后作废尾读缓存，下次 readHistory 整份重扫（按主链过滤，不显示废弃分支）。
  historyReset: (wsDir: string, sessionId: string, host: string, wslUser?: string, sshHost?: string) =>
    ipcRenderer.invoke('session:historyReset', wsDir, sessionId, host, wslUser, sshHost),
  // sessionId：当前会话，它自己的输入排在最前。
  inputHistory: (cwd: string, host: string, wslUser?: string, sshHost?: string, sessionId?: string) =>
    ipcRenderer.invoke('session:inputHistory', cwd, host, wslUser, sshHost, sessionId),
  startSession: (opts: unknown, firstMessage: string) =>
    ipcRenderer.invoke('session:start', opts, firstMessage),
  startSessionIdle: (opts: unknown) => ipcRenderer.invoke('session:startIdle', opts),
  send: (sessionId: string, text: string) => ipcRenderer.send('session:send', sessionId, text),
  stop: (sessionId: string) => ipcRenderer.send('session:stop', sessionId),
  // 关闭会话 = 真杀进程（区别于 stop 的中止）。右键关闭 / 关闭全部 / 切 TUI 前用。
  kill: (sessionId: string) => ipcRenderer.send('session:kill', sessionId),
  // 权限卡片答复（内置模式）：renderer 点 允许/拒绝/总是允许 → main 解 canUseTool 的挂起。
  permRespond: (r: unknown) => ipcRenderer.invoke('session:permRespond', r),
  isLive: (sessionId: string) => ipcRenderer.invoke('session:isLive', sessionId),
  // P2：状态栏三切换器 + 上下文用量（仅内置 live 会话；非 live 返回 null）
  getSessionSettings: (sessionId: string) => ipcRenderer.invoke('session:getSettings', sessionId),
  setSessionModel: (sessionId: string, model: string) =>
    ipcRenderer.invoke('session:setModel', sessionId, model),
  setSessionPermissionMode: (sessionId: string, mode: string) =>
    ipcRenderer.invoke('session:setPermissionMode', sessionId, mode),
  setSessionEffort: (sessionId: string, effort: string | null) =>
    ipcRenderer.invoke('session:setEffort', sessionId, effort),
  setSessionAutoAnswer: (sessionId: string, on: boolean) =>
    ipcRenderer.invoke('session:setAutoAnswer', sessionId, on),
  // P3 后台任务面板：停掉某个后台任务（进程内控制，不杀会话）。
  stopBackgroundTask: (sessionId: string, taskId: string) =>
    ipcRenderer.invoke('session:stopBackgroundTask', sessionId, taskId),
  getContextUsage: (sessionId: string) => ipcRenderer.invoke('session:getContextUsage', sessionId),
  // /rewind（内置模式）：列表（按会话文件）；试算 / 真正恢复代码（会话必须在线）。
  rewindList: (wsDir: string, sessionId: string, host: string, wslUser?: string, sshHost?: string) =>
    ipcRenderer.invoke('session:rewindList', wsDir, sessionId, host, wslUser, sshHost),
  rewindDryRun: (sessionId: string, uuid: string) => ipcRenderer.invoke('session:rewindDryRun', sessionId, uuid),
  rewindFiles: (sessionId: string, uuid: string) => ipcRenderer.invoke('session:rewindFiles', sessionId, uuid),
  setForeground: (sessionId: string | null) => ipcRenderer.send('session:setForeground', sessionId),
  // 会话元信息四件套：ssh 会话多带 sshHost（sidecar 在远端，交 daemon 写）。
  renameSession: (wsDir: string, sessionId: string, title: string, host: string, wslUser?: string, sshHost?: string) =>
    ipcRenderer.invoke('session:rename', wsDir, sessionId, title, host, wslUser, sshHost),
  saveMeta: (
    wsDir: string,
    sessionId: string,
    meta: {
      title?: string
      extraArgs?: string[]
      settingsPath?: string
      fullPermissions?: boolean
      maxBudgetUsd?: number
      mode?: 'tui' | 'visual'
      side?: boolean
    },
    host: string,
    wslUser?: string,
    sshHost?: string
  ) => ipcRenderer.invoke('session:saveMeta', wsDir, sessionId, meta, host, wslUser, sshHost),
  deleteSession: (wsDir: string, sessionId: string, host: string, wslUser?: string, sshHost?: string) =>
    ipcRenderer.invoke('session:delete', wsDir, sessionId, host, wslUser, sshHost),
  copySession: (wsDir: string, sessionId: string, host: string, wslUser?: string, sshHost?: string) =>
    ipcRenderer.invoke('session:copy', wsDir, sessionId, host, wslUser, sshHost),
  // 迁移目录（Windows + WSL）：整工作区挪到新路径编码目录 + 改写 jsonl 里的 cwd。
  migrateWorkspace: (host: string, dir: string, wslUser: string | undefined, oldCwd: string, newCwd: string) =>
    ipcRenderer.invoke('ws:migrate', host, dir, wslUser, oldCwd, newCwd),
  // 迁移用户（仅 WSL，会话级）：把某会话挪到目标用户的 projects 根。
  migrateSessionUser: (dir: string, fromUser: string, toUser: string, sessionId: string) =>
    ipcRenderer.invoke('session:migrateUser', dir, fromUser, toUser, sessionId),
  home: () => ipcRenderer.invoke('app:home'),
  pickDir: () => ipcRenderer.invoke('dialog:pickDir'),
  // WSL 某用户的 $HOME（目录导航器起点）。user 空 = 默认用户。
  wslHome: (user?: string) => ipcRenderer.invoke('wsl:home', user),
  // 应用设置：读（refreshMs + wslUsers）/ 改（合并写 + 落盘 + 应用）。
  settingsGet: () => ipcRenderer.invoke('settings:get'),
  settingsSet: (patch: {
    refreshMs?: number
    wslUsers?: string[]
    defaultMode?: 'tui' | 'visual'
    updateServer?: string
    updateChannel?: string
    updateAutoCheck?: boolean
    updateAutoDownload?: boolean
    mochi?: { enabled: boolean; url: string }
    extapi?: boolean
    // 固定端口（0 = 每次启动随机）、固定令牌（'' = 每次启动随机）
    extapiPort?: number
    extapiToken?: string
    // 允许局域网连接（绑 0.0.0.0，局域网设备凭令牌直连；缺省 false）
    extapiLan?: boolean
  }) => ipcRenderer.invoke('settings:set', patch),
  // 外部接口状态：{ enabled, port, urls, file, token, fixedToken, fixedPort, fallback, lan }
  extapiInfo: () => ipcRenderer.invoke('extapi:info'),
  // ClawdMochi 桌面状态灯：发事件（设备 GET /event?s=）/ 测连接（读 /state）。
  mochiEvent: (state: string) => ipcRenderer.invoke('mochi:event', state),
  mochiTest: (url: string) => ipcRenderer.invoke('mochi:test', url),
  // 自更新（DESIGN-UPDATE.md §5）：状态 / 检查 / 下载 / 重启并安装；状态变化由 main 推送。
  // updateGet 在"验证实例"里兼作新版的存活信号（渲染层挂载了才会调到）。
  updateGet: () => ipcRenderer.invoke('update:get'),
  updateCheck: () => ipcRenderer.invoke('update:check'),
  updateDownload: () => ipcRenderer.invoke('update:download'),
  updateInstall: () => ipcRenderer.invoke('update:install'),
  onUpdateState: (cb: (s: unknown) => void) => {
    const listener = (_e: unknown, s: unknown) => cb(s)
    ipcRenderer.on('update:state', listener)
    return () => ipcRenderer.removeListener('update:state', listener)
  },
  // 用系统默认程序打开链接（手动更新时下载 zip）
  openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', url),
  // 新建会话前的环境预检（目录 / claude 命令 / 配置 / 会话目录可写），只探测不修改
  sessionPreflight: (input: unknown) => ipcRenderer.invoke('session:preflight', input),
  // 用资源管理器打开数据目录下的 logs（cc2desk.log 在里面）
  openLogs: () => ipcRenderer.invoke('app:openLogs'),
  // 托管配置文件（<data>/settings-files/*.json）：会话可直接选一个当 settings
  settingsFilesList: () => ipcRenderer.invoke('settingsFiles:list'),
  settingsFilesRead: (name: string) => ipcRenderer.invoke('settingsFiles:read', name),
  settingsFilesWrite: (name: string, content: string) =>
    ipcRenderer.invoke('settingsFiles:write', name, content),
  settingsFilesDelete: (name: string) => ipcRenderer.invoke('settingsFiles:delete', name),
  // host/sshHost/wslUser：ssh 会话走远端 daemon；wsl 经 UNC 读（见 files.ts listCommandsWsl）
  listCommands: (cwd: string, host?: string, sshHost?: string, wslUser?: string) =>
    ipcRenderer.invoke('commands:list', cwd, host, sshHost, wslUser),
  // P3 技能浏览器：列项目级 + 用户级技能（含 SKILL.md 全文）
  listSkills: (cwd: string, host?: string, sshHost?: string, wslUser?: string) =>
    ipcRenderer.invoke('skills:list', cwd, host, sshHost, wslUser),
  // P3 MCP 面板：列当前会话能用的 MCP server（三处合并，只读）
  listMcp: (cwd: string, host?: string, sshHost?: string, wslUser?: string) =>
    ipcRenderer.invoke('mcp:list', cwd, host, sshHost, wslUser),
  // P3 子代理浏览器：列项目级 + 用户级自定义子代理（含 .md 全文）
  listAgents: (cwd: string, host?: string, sshHost?: string, wslUser?: string) =>
    ipcRenderer.invoke('agents:list', cwd, host, sshHost, wslUser),
  // 多会话协作：花名册（Windows / WSL / SSH 各侧在线会话）
  listPeers: (): Promise<PeerSession[]> => ipcRenderer.invoke('peers:list'),
  // 协作组：列 / 保存（新建或修改，返回 ok 或错误文案）/ 删除
  collabList: (): Promise<CollabGroup[]> => ipcRenderer.invoke('collab:list'),
  collabSave: (input: unknown): Promise<GroupSaveResult> => ipcRenderer.invoke('collab:save', input),
  collabDelete: (id: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('collab:delete', id),
  // P3 定时任务：列任务 + 运行历史
  schedulerList: () => ipcRenderer.invoke('scheduler:list'),
  schedulerAdd: (input: {
    name: string
    prompt: string
    cwd: string
    intervalMs: number
    maxBudgetUsd: number
    enabled: boolean
  }) => ipcRenderer.invoke('scheduler:add', input),
  schedulerUpdate: (
    id: string,
    patch: { name?: string; prompt?: string; cwd?: string; intervalMs?: number; maxBudgetUsd?: number; enabled?: boolean }
  ) => ipcRenderer.invoke('scheduler:update', id, patch),
  schedulerRemove: (id: string) => ipcRenderer.invoke('scheduler:remove', id),
  schedulerRunNow: (id: string) => ipcRenderer.invoke('scheduler:runNow', id),
  schedulerCancel: (id: string) => ipcRenderer.invoke('scheduler:cancel', id),
  // 文件查看器 + @ 文件补全。host/sshHost：ssh 会话走远端 daemon（wsl/windows 忽略，走 UNC/本地）。
  readFile: (cwd: string, filePath: string, host?: string, sshHost?: string) =>
    ipcRenderer.invoke('files:read', cwd, filePath, host, sshHost),
  readImage: (cwd: string, filePath: string, host?: string, sshHost?: string) =>
    ipcRenderer.invoke('files:readImage', cwd, filePath, host, sshHost),
  statFile: (cwd: string, filePath: string, host?: string, sshHost?: string) =>
    ipcRenderer.invoke('files:stat', cwd, filePath, host, sshHost),
  isDir: (cwd: string, filePath: string, host?: string, sshHost?: string) =>
    ipcRenderer.invoke('files:isDir', cwd, filePath, host, sshHost),
  completeFiles: (cwd: string, query: string, host?: string, sshHost?: string) =>
    ipcRenderer.invoke('files:complete', cwd, query, host, sshHost),
  // 粘贴图片：存到磁盘，返回 claude 能 Read 到的路径（stream-json 内嵌不了图片块）。
  // sshHost：ssh 会话走远端 daemon（wsl/windows 忽略）。
  savePastedImage: (cwd: string, host: string, data: ArrayBuffer, mime: string, sshHost?: string) =>
    ipcRenderer.invoke('files:saveImage', cwd, host, data, mime, sshHost),
  // 剪贴板读图（DOM paste 兜底）：返回 { data: ArrayBuffer, mime } 或 null
  readClipboardImage: () => ipcRenderer.invoke('clipboard:readImage'),
  // 剪贴板状态（右键菜单按内容显示"粘贴"/"粘贴图片"）：{ hasImage, hasText }
  clipboardState: () => ipcRenderer.invoke('clipboard:state'),
  listDir: (cwd: string, subpath: string, host?: string, sshHost?: string) =>
    ipcRenderer.invoke('files:listDir', cwd, subpath, host, sshHost),
  // host/sshHost：ssh 会话走远端 daemon 保存（wsl/windows 走本地/UNC）
  writeFile: (cwd: string, filePath: string, content: string, host?: string, sshHost?: string) =>
    ipcRenderer.invoke('files:write', cwd, filePath, content, host, sshHost),
  onEvent: (cb: (e: unknown) => void) => {
    const listener = (_e: unknown, ev: unknown) => cb(ev)
    ipcRenderer.on('session:event', listener)
    return () => ipcRenderer.removeListener('session:event', listener)
  },
  // WSL 回调走文件兜底时通知（不静默）
  onFallback: (cb: (msg: string) => void) => {
    const listener = (_e: unknown, msg: string) => cb(msg)
    ipcRenderer.on('hooks:fallback', listener)
    return () => ipcRenderer.removeListener('hooks:fallback', listener)
  },
  // 点系统通知 → 切到该会话
  onNotifyClick: (cb: (sessionId: string) => void) => {
    const listener = (_e: unknown, sessionId: string) => cb(sessionId)
    ipcRenderer.on('hooks:notifyClick', listener)
    return () => ipcRenderer.removeListener('hooks:notifyClick', listener)
  },
  // TUI 模式（node-pty 终端）
  ptyStart: (
    ptyId: string,
    cwd: string,
    resumeId?: string,
    host?: string,
    extraArgs?: string[],
    settingsPath?: string,
    wslUser?: string,
    fullPermissions?: boolean
  ) =>
    ipcRenderer.invoke('pty:start', ptyId, cwd, resumeId, host, extraArgs, settingsPath, wslUser, fullPermissions),
  ptyWrite: (ptyId: string, data: string) => ipcRenderer.send('pty:write', ptyId, data),
  ptyResize: (ptyId: string, cols: number, rows: number) =>
    ipcRenderer.send('pty:resize', ptyId, cols, rows),
  ptyStop: (ptyId: string) => ipcRenderer.send('pty:stop', ptyId),
  ptyStopBySession: (sessionId: string) => ipcRenderer.send('pty:stopBySession', sessionId),
  ptyIsLive: (ptyId: string) => ipcRenderer.invoke('pty:isLive', ptyId),
  ptyAdopt: (ptyId: string, sessionId: string) => ipcRenderer.send('pty:adopt', ptyId, sessionId),
  onPtyEvent: (cb: (e: unknown) => void) => {
    const listener = (_e: unknown, ev: unknown) => cb(ev)
    ipcRenderer.on('pty:event', listener)
    return () => ipcRenderer.removeListener('pty:event', listener)
  }
})
