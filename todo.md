# cc2desk 功能开发清单（todo）· 第二轮

> 状态：**已确认，全部完成（S1–S6 均 typecheck 通过）**。S4/S6 涉及 main 进程，需重启 dev server 验证运行时。
> 本轮 4 个功能面：左侧会话框（搜索 / 关闭全部 / WSL 徽标）+ 会话任务状态监测（含 Windows 通知）。

## 已确认的决策

1. **任务状态 = 四态**：空闲 / 进行中 / 已完成 / 需确认（"已完成"= 跑完了但你还没看，"需确认"= 卡住等你确认权限/输入，"空闲"= 已看过）。
2. **监测范围 = 可视化 + TUI 都监测**（用 claude 的 Stop / UserPromptSubmit / Notification 钩子推送状态，两种模式都触发，通用）。
3. **Windows 通知 = 只看非前台会话**：你正盯着的会话完成/需确认时不弹（你已看到）；只有你没在看的那个会话完成/需确认才弹系统通知。前台会话靠左侧圆点提醒。
4. **文件轮询兜底 = 30s 频率 + 不静默**：回退到文件模式时弹提示让用户知道"WSL 回调走文件了（网络不通）"。

---

## 功能面 1：左侧会话框

### S1. "所有会话" 搜索框

在 `所有会话` tab 下加一个搜索输入框，按关键字过滤：

- 命中**目录**（`ws.label` 或 `ws.cwd` 含关键字）→ 显示该目录的**全部**会话。
- 命中**会话**（`s.title` 含关键字）→ 只显示命中的会话（目录头仍显示）。
- 大小写不敏感；空关键字 = 不过滤。
- 纯 renderer 侧对 `workspaces` 做变换，无需改 main。

改动：
- `src/renderer/src/Sidebar.tsx`：`所有会话` tab 下加搜索框（`<input>`），`viewWorkspaces` 增加 `query` 参数做过滤。
- `src/renderer/src/styles.css`：搜索框样式。

### S2. "打开的会话" 关闭全部

`打开的会话` tab 加一个「关闭全部」按钮：

- 点击 → `window.confirm` 确认 → 批量复用现有单关逻辑：对每个 `live` 会话 `api.stop(sessionId)` + `api.ptyStopBySession(sessionId)`，清空 `openTui`，清空当前选中，`refresh()`。
- 无打开会话时按钮禁用。

改动：
- `src/renderer/src/Sidebar.tsx`：`打开的会话` tab 加按钮，回调 `onCloseAll`。
- `src/renderer/src/App.tsx`：新增 `closeAllSessions()`（遍历 `workspaces` 里 `live` 的会话批量关）。
- `src/renderer/src/styles.css`：按钮样式。

### S3. "远程" 徽标 → 按 host 区分

现在 `isRemote(cwd)`（非 Windows 盘符）就标"远程"，和以后要加的 SSH 远程混淆。改成按 `host` 判断：

- `host === 'wsl'` → 徽标 **WSL**
- `host === 'ssh'` → 徽标 **SSH**
- `host === 'windows'` → 不显示

改动：
- `src/renderer/src/Sidebar.tsx`：`isRemote` 逻辑改为按 `ws.host`；徽标文案 `WSL` / `SSH`。
- `src/renderer/src/styles.css`：徽标样式（可复用现有 `.remote-badge`，加 host 变体）。

---

## 功能面 2：会话任务状态监测（钩子驱动，非轮询）

### 原理（已实测）

- **`result` 不在 jsonl 里**（是 stream-json 的 stdout 事件，jsonl 里 0 条）。所以"读 jsonl 末尾找 result"是错的。
- jsonl 里 assistant 消息带 `stop_reason`：`end_turn`（本轮结束）/ `tool_use`（中途调工具）。一个任务里 `tool_use` 出现多次、`end_turn` 只在最后——"调一次工具"不会误判成完成。
- **claude 有 Stop 钩子**：每完成一个任务（一轮结束）触发**一次**（不是每次调工具都触发），stdin 收到 `{session_id, transcript_path, cwd, ...}`。可视化（stream-json）和 TUI（交互）两种模式都触发（已实测）。
- **UserPromptSubmit 钩子**：用户提交一条 prompt 时触发一次 → 用来标"进行中"。
- **Notification 钩子**：cc **需要人参与**时触发（权限确认、等你输入/选择）。有**几秒延迟**（权限框渲染后几秒才触发，已实测）。可视化 + TUI 都触发。
- **PreToolUse 钩子**：每次调工具前都触发，太频繁，**不用**。
- **多个 `--settings` 标志不合并**（后者覆盖前者，已实测）。所以用户自带 `--settings` 文件时，不能简单追加我们的。
- **`--settings` 与自动加载的 settings 是合并的**（全局 `~/.claude/settings.json` + 项目 `.claude/settings.json`，已实测两边钩子都触发）。所以用户把钩子放全局/项目 settings 里时，我们直接 `--settings` 就共存，无需处理。
- **WSL 能经 vEthernet(WSL) IP 访问 Windows 的 HTTP 服务**（已实测：WSL `curl http://172.24.0.1:7799` 成功）。`172.24.0.1` 是 `vEthernet (WSL)` 适配器的 Windows 侧 IP，cc2desk 解析 `ipconfig` 即可拿到。

### 机制

**回调走 HTTP（两 host 统一，文件仅兜底）**：主进程起一个本地 HTTP 服务（`0.0.0.0:<临时端口>`，端口启动时随机取、写进 settings）。钩子命令把 stdin 的 `{session_id, event}` POST 到它：

- **Windows**：`node -e "<读 stdin 后 POST 127.0.0.1:<port>/cc2desk-hook>"`
- **WSL**：`curl -s -X POST --data-binary @- http://<winVethIP>:<port>/cc2desk-hook`（`winVethIP` = `vEthernet (WSL)` 适配器的 Windows 侧 IP，cc2desk 解析 `ipconfig` 自动探测；会话设置里可手动覆盖）
- **兜底**：WSL→Windows HTTP 不通（IP 变了 / 防火墙）→ 回退文件 `cat >> ~/.cc2desk/hooks.log`，cc2desk 经 UNC **每 30s** 读一次。**不静默**：回退时弹提示让用户知道"WSL 回调走文件了（网络不通）"。

**settings 无感合并（不动用户文件）**：新建/设置会话加一个**「settings 文件路径」**独立选项（不再从 extraArgs 解析）。启动时：

- 填了路径 → 读该文件，查 `hooks.Stop` / `UserPromptSubmit` 里有没有我们的钩子（命令含 `cc2desk-hook` 标记）。
  - **没有** → 拷一份到 `<userData>/cc2desk-settings/<hash>.json`，加上我们的钩子，`--settings` 指向**拷贝**（用户原文件不动）。
  - **有** → 直接用原文件。
- 没填 → 直接 `--settings <我们的文件>`（和用户全局/项目 settings 自动合并，已实测共存）。

> 因为多个 `--settings` 标志不合并（后者覆盖前者），所以用户自带 `--settings` 文件时必须走"拷贝+合并"，不能简单追加。

### 状态机（main 进程，按 session_id）

| 事件 | 状态 |
|---|---|
| `UserPromptSubmit` | **进行中** |
| `Stop`（该会话是**前台**） | **空闲**（你看着它完成的，直接算已读） |
| `Stop`（该会话是**后台**） | **已完成** + 弹 Windows 通知 |
| `Notification`（该会话是**前台**） | **空闲**（你看着它要确认，算已读） |
| `Notification`（该会话是**后台**） | **需确认** + 弹 Windows 通知 |
| 用户切到该会话（前台） | **空闲**（清"未读"） |

> 非活会话（`live === false`）不判状态，圆点保持灰色。
> "需确认"是独立态（区别于"已完成"）：一个是"跑完了"，一个是"卡住等你"。

### S4. 主进程：HTTP 回调服务 + settings 合并 + 状态机

- `src/main/hooks.ts`（新）
  - 启动时起本地 HTTP 服务（`0.0.0.0:<随机端口>`），`POST /cc2desk-hook` 收 `{session_id, event}`。
  - 探测 `winVethIP`（解析 `ipconfig` 找 `vEthernet (WSL)` 的 IPv4）。
  - 写"我们的" settings 文件 `<userData>/cc2desk-hooks.json`（Stop + UserPromptSubmit + Notification 钩子，命令按 host 拼：Windows `node -e POST 127.0.0.1`、WSL `curl POST <winVethIP>`）。
  - 导出 `resolveSettingsPath(host, userSettingsPath?): string`：
    - 无 `userSettingsPath` → 返回我们的文件路径。
    - 有 → 读文件查 `cc2desk-hook` 标记；无则拷到 `<userData>/cc2desk-settings/<hash>.json` 加钩子后返回拷贝路径，有则返回原路径。
  - 状态机：`prompt`→running；`stop`→（前台? idle : completed+notify）；`notify`（Notification 钩子）→（前台? idle : needs-confirm+notify）；`setForeground`→idle。
  - 状态变化 → 通过 `session:event` 推 `{ type:'state', sessionId, state }` 给 renderer。
- `src/main/claude.ts`：`buildSpawn` 的 flags 加 `--settings <resolveSettingsPath(host, opts.settingsPath)>`。
- `src/main/pty.ts`：`buildCmd` 的 args 加 `--settings <resolveSettingsPath(host, opts.settingsPath)>`。
- `src/main/index.ts`：启动时初始化 hooks（起 HTTP 服务 + 写 settings）；新增 `session:setForeground` handler。
- `src/preload/index.ts`：暴露 `setForeground(sessionId: string | null)`。
- `src/shared/types.ts`：`LiveEvent` 加 `{ type: 'state'; sessionId: string; state: 'idle' | 'running' | 'completed' | 'needs-confirm' }`；`StartSessionOpts` 加 `settingsPath?: string`。
- 新建/设置会话 UI：加「settings 文件路径」选项（存 sidecar，随 `extraArgs` 一起持久化）。

### S5. 渲染端：四态圆点 + 前台跟踪

- `src/renderer/src/App.tsx`
  - 记每会话状态：`sessionState: Record<sessionId, 'idle'|'running'|'completed'|'needs-confirm'>`（由 `state` 事件更新）。
  - 选中会话变化时 → `api.setForeground(selection?.sessionId ?? null)`。
  - 把 `sessionState` 传给 `Sidebar`。
- `src/renderer/src/Sidebar.tsx`
  - 圆点按状态上色：**进行中 = 绿色脉冲**、**已完成 = 橙色**、**需确认 = 黄色**、**空闲 = 绿色**、非活 = 灰。
- `src/renderer/src/styles.css`：`.dot.running`（脉冲动画）、`.dot.done`（橙色）、`.dot.confirm`（黄色）。

### S6. Windows 系统通知（仅后台会话）

- `src/main/hooks.ts`：后台会话
  - `stop` → `new Notification({ title: '任务完成', body: 会话标题 }).show()`
  - `notify`（Notification 钩子）→ `new Notification({ title: '需要确认', body: 会话标题 }).show()`
  - （会话标题从 main 缓存的 workspaces 查，查不到用 cwd 末段）
- 前台会话不弹（你已看到）。
- （可选）点通知 → 切到该会话（Electron `Notification` 的 click 回调 → IPC → renderer 切会话）。

### 可选加固（非默认，待你拍板）

- **一次性 seed**：打开会话时读一次 jsonl 末尾的 `stop_reason`（`tool_use`→进行中 / `end_turn`→已完成），处理"cc2desk 重启时任务正在跑"的边界。非轮询，只读一次。要不要做你定。

---

## 开发顺序（逐项）

1. **S3** "远程" → WSL/SSH 徽标（最小，先做）
2. **S1** "所有会话" 搜索框
3. **S2** "打开的会话" 关闭全部
4. **S4** 主进程 HTTP 回调服务 + settings 合并 + 状态机（数据层，S5/S6 依赖它）
5. **S5** 渲染端四态判定 + 圆点
6. **S6** Windows 系统通知

> 每完成一项：`npm run typecheck` 通过；涉及 main 的改动（S4/S6）需重启 dev server 验证。

---

## 风险 / 待你拍板的小点

- **状态由钩子事件驱动**（`UserPromptSubmit`→进行中、`Stop`→完成、`Notification`→需确认），不依赖进程内 `status`、不轮询 jsonl。好处是 TUI 也覆盖、即时、开销低；代价是"进行中"持续到 `Stop`/`Notification` 才结束。
- **`Notification` 钩子有几秒延迟**（权限框渲染后几秒才触发，已实测），"需确认"态会比实际晚几秒出现。
- **"已看"只在"切到前台"时更新**（`setForeground`），不随滚动/停留刷新。即：你切走再切回，会重置"已看"。若你想要"停留 N 秒才算已看"，告诉我。
- **通知只在后台会话 `Stop`/`Notification` 时弹**，前台会话不弹（你已看到）。
- **WSL 钩子默认走 HTTP**（POST 到 `vEthernet (WSL)` IP），文件轮询只是兜底（30s 频率 + 不静默，回退时弹提示）。`winVethIP` 自动探测，会话设置里可手动覆盖。
- **用户自带 `--settings` 文件时走"拷贝+合并"**（不动原文件）；没填或填的是全局/项目 settings 时直接 `--settings`（自动合并，已实测共存）。
