# cc2desk

Claude Code 的桌面 GUI——把 `claude` CLI 包成好看、好管的 Windows 桌面应用：多会话管理、原生 TUI 终端、可视化对话双模式，Windows 与 WSL 会话通吃。

## 特性

**双模式会话**（每个会话独立切换，进程常驻）
- **TUI 模式**：xterm.js + node-pty（ConPTY）驱动的真交互终端，跑 claude 原生 TUI；切走会话进程不杀、切回滚动历史保留
- **可视化模式**：stream-json 协议驱动，Markdown 渲染、代码高亮（shiki）、文件查看器（Monaco）、@ 文件补全、贴图（存盘 + 路径引用）

**会话管理**
- 按 workspace（项目目录）自动发现历史会话（读 `~/.claude/projects` 的 jsonl），Windows + WSL（可配监听用户）双侧列表
- 每会话独立配置：标题、额外参数、settings 配置文件、完全权限（`--dangerously-skip-permissions`），sidecar 持久化、下次开启自动带上
- 四态任务状态（空闲 / 运行中 / 完成 / 出错）：claude 钩子驱动，非轮询；系统通知 + 点击切回会话
- 复制 / 删除会话、TUI 字符错位一键重绘

**WSL 支持**
- 直接驱动 WSL 里的 claude（默认用户或指定用户），WSL 侧会话文件经 `\\wsl.localhost` UNC 直读
- 钩子回调经 vEthernet IP 回传 Windows，断网自动落文件兜底

**配置文件管理**
- 内置托管配置文件（`data/settings-files/*.json`）：可视化编辑常用参数（API 地址 / 认证令牌 / 请求超时 / 自动压缩窗口 / 关闭非必要流量）或直接编辑 JSON
- 会话可手填路径，也可下拉选用托管配置文件；cc2desk 的状态钩子自动合并进去，不动你的文件
- 兼容老习惯：额外参数里写 `--settings xxx.json` 也能被正确识别合并

**便携、干净**
- 所有运行数据（设置 / 缓存 / 钩子 / 配置文件）都在 exe 旁的 `data/` 目录，不写 C 盘 AppData，拷目录即迁移
- conhost 泄漏回收、跨实例僵尸清扫，长跑不留垃圾进程

## 快速开始

```bash
git clone git@github.com:codingmiao/cc2desk.git
cd cc2desk
npm install        # postinstall 会自动给 node-pty 打 ConPTY 补丁
npm run dev
```

要求：Node 18+、Windows 10/11（WSL 可选）。`claude` CLI 需已安装并在 PATH。

```bash
npm run build      # 产出 out/（main / preload / renderer）
npm run typecheck  # 类型检查
```

## 打包（免 electron-builder 的便携包）

见 `package.sh`：复用 `node_modules/electron/dist` + `node-pty` 的 prebuild（仅 win32-x64，~119MB zip），产出可直接运行的绿色目录。图标经 rcedit 写入 exe。

## 架构

```
src/
├─ main/        # Electron 主进程
│  ├─ index.ts  #   入口：窗口 + IPC；数据目录便携化（exe 旁 data/）
│  ├─ claude.ts #   可视化模式：spawn claude（stream-json）
│  ├─ pty.ts    #   TUI 模式：node-pty 起 cmd / wsl.exe；conhost 回收
│  ├─ hooks.ts  #   状态监测：本地 HTTP 服务收 claude 钩子事件，驱动状态机
│  ├─ storage.ts#   会话发现 / jsonl 解析 / sidecar 元数据
│  ├─ wsl.ts    #   WSL 发行版 / 用户 / 路径转换
│  └─ settingsFiles.ts # 托管配置文件 CRUD
├─ preload/     # contextBridge 暴露最小 API（window.cc2desk）
├─ renderer/    # React 18 应用
│  ├─ App.tsx   #   布局 / 会话切换 / 双模式切换 / 各设置弹窗
│  ├─ Terminal.tsx # xterm 终端（链接识别 / 粘贴 / 重绘）
│  ├─ ChatView.tsx # 可视化对话视图
│  └─ ...
└─ shared/      # 类型定义
```

技术栈：Electron 31 · React 18 · electron-vite · TypeScript · xterm.js 6 · node-pty · Monaco · shiki。

## 数据目录

运行数据全在软件目录下（dev 是项目根 `dev-data/`，打包是 exe 旁 `data/`）：

```
data/
├─ settings-files/      # 托管配置文件
├─ cc2desk-settings/    # 与状态钩子合并后的 settings 副本（按路径 hash）
├─ cc2desk-hook.js      # 钩子回调脚本（自动生成）
├─ logs/                # 钩子兜底日志 / crash dumps
└─ …                    # Chromium 缓存等
```

## 文档

- [DESIGN.md](DESIGN.md) · [DESIGN-UI.md](DESIGN-UI.md) — 设计文档
- [todo.md](todo.md) — 待办

## License

MIT
