# cc2desk

Claude Code 的桌面 GUI。每个会话可以在两种模式之间随时切换：**内置**（SDK 驱动的可视化对话，Markdown、diff、工具卡片）和**终端**（xterm.js + node-pty 跑 Claude Code 原生 TUI）。会话按项目目录归档，Windows、WSL、SSH 三种位置通吃，所有数据放在 exe 旁边的 `data/` 目录，拷目录即迁移。

![主界面](docs/img/main.png)

## 特性

### 双模式会话

- **内置模式**：通过 `@anthropic-ai/claude-agent-sdk` 驱动 Claude Code，消息渲染成 Markdown，工具调用显示为可折叠卡片，Edit / Write 带语法高亮的 diff。
- **终端模式**：真正的交互终端，跑 Claude Code 原生 TUI，快捷键、斜杠命令、`/config` 都和命令行里一样。
- 两种模式读写同一份 `~/.claude/projects` 下的 jsonl 会话，右上角一键切换，上下文不丢。
- 进程按会话常驻：切走不杀、切回不重启，终端滚动历史保留。

| 内置模式 | 终端模式 |
| --- | --- |
| ![内置模式](docs/img/diff.png) | ![终端模式](docs/img/terminal.png) |

### 会话管理

- **自动发现**：按项目目录列出 `~/.claude/projects` 里的历史会话，包括不是用 cc2desk 发起的。
- **状态一目了然**：每个会话有 空闲 / 运行中 / 待确认 / 出错 等状态，由 Claude Code 钩子驱动，不轮询；完成时发系统通知，点击切回会话。
- **消息排队**：会话还在跑的时候直接发消息，会排进队列，空闲后自动发队首；停止或出错时队列挂起，不会误发。

![消息排队](docs/img/queue.png)

- **多会话并行**：一个会话在后台跑，切到别的会话继续干活，绿点提示哪个还在运行。

![后台会话运行中](docs/img/main-running.png)

- **权限确认**：写文件、跑命令时弹出权限卡，可以 总是允许 / 记住 / 允许 / 拒绝 / 拒绝并附言。

![权限卡](docs/img/permission.png)

- **旁聊**：基于当前会话上下文开一个侧边分叉，问完即走，不污染主会话。

![旁聊](docs/img/sidechat.png)

- **右键菜单**：重命名、删除、复制会话。

### 会话洞察

会话头部有一排抽屉按钮：

| 按钮 | 内容 |
| --- | --- |
| 摘要 | 自动生成会话摘要 |
| 轨迹 | 按轮次列出每次工具调用，可展开看输入输出 |
| 技能 | 本会话用到的 Skill |
| MCP | 本会话加载的 MCP 服务器 |
| 子代理 | 本次运行派生的 subagent，可查看各自的消息 |
| 旁聊 | 侧边分叉对话 |

| 轨迹 | 技能 |
| --- | --- |
| ![轨迹](docs/img/trace.png) | ![技能](docs/img/skills.png) |

### 文件与代码

- **右侧文件树**：点文件用 Monaco 查看器打开，点对话里的文件路径也能跳转。
- **输入框**：`/` 呼出命令菜单，`@` 引用项目文件，Ctrl+V 直接贴图（自动存盘并引用路径），`↑` 翻历史输入。
- **本轮变更**：每轮回答后汇总这一轮改了哪些文件、增删行数，可展开看 diff。
- **diff 审阅**：在 diff 上加行评论，回传给 Claude 让它继续改。

| 本轮变更 | 文件查看器 |
| --- | --- |
| ![本轮变更](docs/img/changes.png) | ![文件查看器](docs/img/files.png) |

### WSL 与 SSH

- 新建会话时选 **WSL**，直接在 WSL 发行版里跑，可以指定用户；会话文件自动转换路径。
- **SSH** 远程主机走同一套远端机制（守护进程、技能 / MCP / 子代理 / 文件树与本地对等），当前版本还没有新建 SSH 会话的界面入口，只有内置模式、没有终端模式。
- cc2desk 会在远端装一个小守护进程（`~/.cc2desk`，WSL 下需要 Node 18+，没有会自动装），断线自动重连，重连期间显示横幅。

![新建会话](docs/img/new-session.png)

### 定时任务

每隔若干分钟在一个目录下自动发起一轮会话，可设预算上限。任务用独立的会话，标题就是任务名，在侧边栏里能看到运行结果。

| 新建任务 | 任务列表 |
| --- | --- |
| ![定时任务](docs/img/scheduler.png) | ![任务列表](docs/img/scheduler-list.png) |

### 配置文件

- 内置托管的 `--settings` 配置文件（存在 `data/settings-files/`），可视化表单编辑 API 地址、认证令牌、请求超时、自动压缩窗口、最大输出等常用变量，也可以直接编辑 JSON。
- 每个会话可以选用某个配置文件，cc2desk 的状态钩子会自动合并进去，不动你的文件。
- 每个会话还可以单独设置额外参数（如 `--model`）、settings 路径、是否完全权限、预算上限。

| 设置 | 配置文件编辑 |
| --- | --- |
| ![设置](docs/img/settings-general.png) | ![配置文件](docs/img/config-editor.png) |

### 其它

- **自更新**：启动时检查更新（每天最多一次），只下载有变化的文件，安装前旧文件全部备份，新版本启动失败自动回滚。
- **便携**：设置、缓存、钩子、配置文件全在 exe 旁的 `data/`，不写 C 盘 AppData。
- **ClawdMochi 桌面状态灯**：有会话在跑就点亮局域网里的小组件，可配地址，可关闭。

## 快速开始

### 直接使用

1. 解压到任意目录，例如 `D:\cc2desk\`。
2. 双击 `cc2desk.exe`。
3. 终端模式需要本机已安装 Claude Code CLI 并在 PATH 里（`npm i -g @anthropic-ai/claude-code`），并且已经配置好 API 地址或登录。内置模式随包自带 SDK，凭据读 `~/.claude/settings.json` 或 cc2desk 的配置文件。
4. 点右上角 **+ 新建会话**，选目录，启动。

![首次启动](docs/img/first-launch.png)

### 从源码运行

要求：Node 18+（开发用的是 22）、Windows 10/11、WSL 可选。

```bash
npm install        # postinstall 会给 node-pty 打 ConPTY 补丁
npm run dev        # 开发模式，数据在项目根 dev-data/
npm run typecheck
npm run build      # 产出 out/ 和 resources/daemon/
npm run deploy -- pack   # 打免 electron-builder 的便携包
```

## 架构

```
src/
├─ main/            # Electron 主进程
│  ├─ index.ts      #   入口：窗口 + IPC；数据目录便携化（exe 旁 data/）
│  ├─ claude.ts     #   内置模式：claude-agent-sdk 驱动；按会话常驻
│  ├─ pty.ts        #   终端模式：node-pty 起 cmd / wsl.exe；conhost 回收
│  ├─ hooks.ts      #   状态钩子：本地 HTTP 服务收 Claude Code 钩子事件，驱动状态机
│  ├─ storage.ts    #   会话发现 / jsonl 解析 / sidecar 元数据
│  ├─ files.ts      #   文件树 / 读取 / @ 补全（WSL 经 \\wsl.localhost UNC）
│  ├─ wsl.ts ssh.ts remote.ts   # WSL / SSH 连接与远端 RPC
│  ├─ scheduler.ts  #   定时任务
│  ├─ settingsFiles.ts         # 托管配置文件
│  ├─ agents.ts skills.ts mcp.ts permRules.ts mochi.ts
│  └─ pure/         #   无副作用的纯函数（供 daemon 复用）
├─ daemon/          # 远端守护进程（WSL / SSH 里跑，打包成 resources/daemon）
├─ updater/         # 自更新（增量下载 / 备份 / 回滚）
├─ preload/         # contextBridge 暴露最小 API（window.cc2desk）
├─ renderer/        # React 18 应用
│  ├─ App.tsx       #   布局 / 会话切换 / 双模式切换 / 各设置弹窗
│  ├─ ChatView.tsx  #   内置模式对话视图
│  ├─ Terminal.tsx  #   xterm 终端（链接识别 / 粘贴 / 重绘）
│  ├─ FileTree.tsx FileViewer.tsx   # 文件树 + Monaco 查看器
│  ├─ SideChat.tsx SchedulerPanel.tsx SettingsFiles.tsx UpdatePanel.tsx
│  └─ ...
└─ shared/          # 类型与远端协议
```

技术栈：Electron 31 · React 18 · electron-vite · TypeScript · xterm.js 6 · node-pty · Monaco · shiki · claude-agent-sdk · ssh2。

## 数据目录

```
data/
├─ settings-files/       # 托管配置文件
├─ cc2desk-settings/     # 与状态钩子合并后的 settings 副本（按路径 hash）
├─ cc2desk-settings.json # 应用设置
├─ cc2desk-hook.js       # 钩子回调脚本（自动生成）
├─ cc2desk-scheduler.json
├─ logs/                 # 钩子兜底日志 / crash dumps
└─ …                     # Chromium 缓存等
```

配置文件和 `cc2desk-settings.json` 可能含令牌，整个 `data/` 目录不要提交或随意外发。

## 文档

- [DESIGN.md](DESIGN.md) · [DESIGN-UI.md](DESIGN-UI.md) — 总体设计
- [DESIGN-SDK.md](DESIGN-SDK.md) · [DESIGN-P2.md](DESIGN-P2.md) · [DESIGN-P2B.md](DESIGN-P2B.md) · [DESIGN-P2C.md](DESIGN-P2C.md) — 内置模式设计与迭代
- [DESIGN-DETAIL.md](DESIGN-DETAIL.md) — 实现细节
- [DESIGN-UPDATE.md](DESIGN-UPDATE.md) — 自更新与远端包

## License

MIT
