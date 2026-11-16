# cc2desk — 设计文档

> 一个自研的 Claude Code 桌面 GUI：漂亮的前端 + 薄的后端，后端驱动 `claude` CLI 子进程。
> 目标平台：Windows，同时连接 **Windows 本体** 与 **WSL**（并可扩展到 **SSH 远程**）上的 Claude Code CLI。

---

## 0. 一句话定位

官方 Claude Code Desktop 难用，但它的**底层能力**（会话、工具、权限、resume）全都通过 CLI 暴露了。
所以本项目**不逆向官方 desktop**，而是：

> **一个漂亮的前端 + 一个薄的后端，后端去驱动 `claude` 进程。**

不碰模型、不碰工具执行——那些 CLI 全干了。前端只负责"把 JSON 流渲染得好看"和"把用户输入喂回去"。

**关键巧合**：实时流的 JSON 事件格式，和磁盘上存储的 `.jsonl` 是**同一套结构**。
所以"渲染历史会话"和"渲染实时对话"走**同一套渲染代码**。

---

## 1. 需求

| # | 需求 | 落地 |
|---|---|---|
| 1 | Windows 上使用，能连 WSL 和 Windows 本体的 cc cli | Host 抽象（启动模板 + IO 适配器），统一 stream-json 协议 |
| 2 | 界面上按文件目录管理会话（类似官方 desktop） | 两级树：host → workspace → session，复用 `~/.claude/projects/` 目录约定 |
| 3 | 有文件查看器 | Monaco（可编辑），走统一 IO 适配器 |
| 4 | 对话界面美观 | React + Tailwind + react-markdown + 工具调用卡片 + 深色主题 |

---

## 2. 技术栈（已定）

- **桌面壳**：Electron
- **前端**：React + TypeScript
- **后端**：Electron main 进程（Node），与 renderer 用 **Electron 原生 IPC** 通信（不起 HTTP 服务，不管端口）
- **文件查看器**：Monaco（VS Code 同款编辑器）
- **样式**：Tailwind CSS
- **会话协议**：`claude --input-format stream-json --output-format stream-json --verbose`

---

## 3. 架构总览

```
┌─────────────────────────── Electron (React + TS) ───────────────────────────┐
│  左侧: 两级树(host→workspace→session)   中间: 对话视图   右侧: 文件查看器(Monaco) │
└───────────────┬─────────────────────────────────────────────────────────────┘
                │  Electron IPC (统一事件流)
┌───────────────▼─────────────────────────────────────────────────────────────┐
│  main 进程 · SessionManager                                                    │
│   • 会话 ↔ (host, cwd) 映射、生命周期、idle-kill + resume                        │
│   • 统一事件流 (Windows / WSL / SSH 归一化成同一种事件)                          │
│   • readFile / listDir / writeFile(session, relPath) → 按 host 选 IO 适配器     │
└───────┬───────────────────────────────────────────────────┬─────────────────┘
        │ spawn                                              │ spawn
   ┌────▼─────────────┐                              ┌───────▼────────────────┐
   │ claude.exe (Win)  │   stream-json stdin/stdout   │ wsl -d kali -- bash -lc │
   │ cwd=D:\...        │◄────────────────────────────►│   "cd {cwd} && claude" │
   └──────────────────┘                              └────────────────────────┘
        (SSH: ssh user@host "cd {cwd} && claude ...")
```

**核心原则**：GUI 永远不关心会话跑在哪。它只跟后端说话。后端负责"这个会话是 Windows / WSL / SSH 的"，把三者的事件归一化。
这是"同时连多个宿主"能保持干净的根本。

---

## 4. Host 抽象（核心设计）

**一个 Host（宿主）= 一条"启动命令模板" + 两个适配器。**

```
Host 配置
  ├─ 启动模板:  怎么拉起 claude（含 cwd / resume / settings 的注入点）
  ├─ IO 适配器:  怎么读/列/写文件（本地 fs / UNC / wsl / ssh）
  └─ 会话协议:  永远是同一套 stream-json（三者完全相同）
```

三个内置宿主：

| Host | 启动模板 | cwd 注入 | IO 适配器 |
|---|---|---|---|
| **Windows** | `claude {flags}` | spawn 的 `cwd` 选项 | 本地 `fs` |
| **WSL** | `wsl -d kali -- bash -lc "cd {cwd} && claude {flags}"` | **拼进命令串** | UNC `\\wsl.localhost\...` / `wsl cat` |
| **SSH** | `ssh user@host "cd {cwd} && claude {flags}"` | **拼进命令串** | `ssh host "cat ..."` |

`{flags}` = `--input-format stream-json --output-format stream-json --verbose [--resume <id>] [--settings <path>]`

**为什么这样抽象**：会话协议（stream-json）三者**逐字节相同**，"对话"代码只写一遍；
真正因宿主而异的只有"怎么拉起"和"怎么读文件"。加 `--settings`、加 SSH 都只是**多一个配置**，不是多一套代码。

### 4.1 启动细节（已定）

- **WSL 用 `bash -lc`，不用 `-lic`**：
  - `-l`（login）加载 profile，让 `claude` 进 PATH。
  - `-i`（interactive）对管道子进程是隐患：交互式 bash 可能碰 `/dev/tty`、打印 job-control 警告，
    且会多 source profile 脚本——**只要 profile 里有任何东西往 stdout 打印，就会污染 JSON 流**。
  - 更稳的备选：直接用 claude 在 WSL 里的**绝对路径**（`/usr/local/bin/claude`），连 PATH/profile 都不依赖。
- **cwd 必须拼进命令串**，不能靠 spawn 的 `cwd` 选项（那设的是 Windows 侧工作目录，对 WSL/SSH 进程无效）。
- **`--settings` 路径是宿主相关的**：Windows 上 `D:\x\my.json`，WSL 上 `/home/.../my.json` 或 `/mnt/d/...`，SSH 上是远程路径。
  "选 settings 文件"这个动作要按当前宿主来（用对应宿主的文件选择器）。

### 4.2 SSH 扩展（红利 + 降级点）

`ssh user@server "cd /path && claude --input-format stream-json ..."` —— ssh 的 stdin/stdout 就是管道，
claude 在远程跑，stream-json 流原样传回来。**和 WSL 走同一条代码路径。**

**降级点**：文件查看器。本地/WSL 能走 `fs`/UNC 快速读文件，**SSH 会话的文件只能 `ssh host "cat ..."` 一个个拉**（慢，每次 spawn）。
能用，但体验差一截。SSH 会话里文件查看器是"可用但慢"，对话功能完全正常。UI 上要让用户有预期。

---

## 5. 数据模型

**真相源 = jsonl 文件**，GUI 不另存一份。

- **Workspace（工作区）** = 一个工作目录（cwd），对应 `~/.claude/projects/` 下的一个文件夹
- **Session（会话）** = 一个 `.jsonl` 文件 = 一段对话，有 `sessionId`（uuid）
- **Host（宿主）** = `windows` | `wsl:<distro>` | `ssh:<user@host>`

⚠️ **两个不同的存储根**：
- Windows 的 claude 写 `C:\Users\Administrator\.claude\projects\`
- WSL 的 claude 写 **WSL 文件系统内部**的 `~/.claude/projects/`（即 `\\wsl.localhost\kali-linux\home\<user>\.claude\projects\`）

所以"按目录管理会话"实际是**扫两个（或多个）根**。

### 5.1 左侧树（两级，已定）

```
📁 Windows
   📁 D:\work\...\cc2desk
      💬 重构 foo 函数        (live)
      💬 昨天的会话
   📁 E:\work\demo-bot
      💬 ...
📁 WSL · kali-linux
   📁 /home/user/proj1
      💬 ...
📁 SSH · user@server
   📁 /path/to/proj
      💬 ...
```

> 备选（平铺 workspace + host 徽标）被否：`D:\x` 和 WSL 的 `/mnt/d/x` 是同一份文件，平铺容易混。两级（host 优先）最干净。

---

## 6. 后端核心：SessionManager

```
SessionManager
  sessions: Map<sessionId, LiveSession>
  LiveSession { id, host, cwd, proc, status, pendingPermission }

  startSession({host, cwd, resumeId?, extraArgs?}) → sessionId
  sendUserMessage(sessionId, text)
  respondPermission(sessionId, requestId, decision)
  stopSession(sessionId)
  listWorkspaces()        // 扫各 host 的存储根
  listSessions(ws)         // 读 jsonl 列表
  readHistory(sessionId)   // 解析 jsonl
  listDir(session, relPath) / readFile(session, relPath) / writeFile(session, relPath, content)
```

关键决策：

- **一个会话 = 一个 claude 进程**（CLI 天生一进程一对话）。
- **进程生命周期（已定）**：会话"活跃"时才活着。空闲超过宽限期（**5-10 分钟**）就 kill，
  下次发消息用 `--resume <id>` 重新拉起。**内存有上限**，不会开 20 个会话就爆。
- **事件归一化**：Windows / WSL / SSH 吐的是同一套 stream-json。后端把每行解析成统一事件再发给前端。
  **前端永远看不到原始 JSON，也不知道会话跑在哪。**
- **历史 vs 实时**：打开会话时，后端先读 jsonl（历史）打底，若它还活着就继续流式追加。前端合并渲染。

---

## 7. 权限弹窗（灵魂功能）

Claude Code 会问"允许执行 `npm test` 吗？"。GUI 里做成**内联卡片**（非阻塞 modal），用户决策时还能看到上下文：

```
  [claude] 我先跑一下测试看看…
  ┌─────────────────────────────────────────┐
  │  🔧 Bash  需要你的许可                    │
  │  $ npm test                               │
  │  [允许]  [拒绝]  [始终允许此命令]          │
  └─────────────────────────────────────────┘
```

- 出现时**流暂停**（CLI 本来就在等答案），用户点完，流恢复。
- 顶部一个**权限模式**下拉（对应 CLI 的 `--permission-mode`）：`默认(询问)` / `接受编辑` / `计划(只读)` / `跳过询问(yolo)`。
- "始终允许"的存储范围（按宿主 / 按会话 / 全局）待 Phase 0 后定。
- 具体 `control_request` / `control_response` 字段形状 → **Phase 0 实测钉死**。

---

## 8. 文件查看器（Monaco，可编辑）

- 右侧面板，Monaco。
- **可编辑**（已定）：偶尔的冲突 < 不能编辑。
- **陈旧缓冲区检测（必须做）**：Claude 也在改文件。打开 `foo.ts` 编辑时若 Claude 在后台改了它，
  直接保存会**无声覆盖** Claude 的改动。所以监听文件 mtime（或内容 hash），
  发现"磁盘上的文件变了"就弹：`文件已被外部修改 [重新加载] [仍要覆盖]`。
- **保存走同一个 IO 适配器**（本地 `fs` / WSL UNC / SSH `cat >`），三种宿主统一可用。SSH 下保存慢（网络往返）。
- **git 是安全网**：项目是 git 仓库时，误覆盖可 `git diff` / `git checkout` 找回。UI 可显示"该文件有未提交改动"。
- **两个杀手级功能**：
  1. 聊天里点文件路径 → 在查看器打开（把对话和代码连起来）。
  2. **Diff 视图**：Claude 改文件时显示 before/after。"before" 可从 jsonl 的 `file-history-snapshot` 事件拿，或从 git 拿。Monaco 自带 diff editor。

---

## 9. UI 布局 + 美观方向

```
┌──────────────────────────────────────────────────────────────────────┐
│  ◆ cc2desk        [D:\...\cc2desk]              [权限:默认]  [⚙][─][□][✕]│
├───────────────┬───────────────────────────────────┬───────────────────┤
│ 📁 Windows    │  💬 重构 foo 函数          [⏸][⏹]  │  📄 查看器         │
│  📁 cc2desk   │───────────────────────────────────│  ┌───────────────┐ │
│   💬 重构 foo │  [你] 帮我重构这个函数            │  │ 文件树         │ │
│   💬 昨天     │  [Claude] 好的，我先看下…         │  │  src/          │ │
│  📁 demo-bot │   🔧 Read  src/foo.ts      ✓      │  │  foo.ts   ●   │ │
│ 📁 WSL·kali   │   🔧 Edit  src/foo.ts      ✓      │  ├───────────────┤ │
│  📁 proj1     │  [Claude] 我改了第 12 行…         │  │ Monaco(可编辑) │ │
│               │  ┌──────────────────────────────┐ │  └───────────────┘ │
│               │  │ > 输入…              [⏎ 发送] │ │                    │
└───────────────┴───────────────────────────────────┴───────────────────┘
```

三栏可拖拽分隔，文件查看器可折叠。

**美观方向**：
- **字体**：UI 用 Inter / 系统字体；代码用 JetBrains Mono 或 Fira Code。
- **主题**：默认深色，**别用纯黑**——深炭/深海军（GitHub dark `#0d1117` 系），配**一个**强调色（Claude 暖橙/珊瑚，或冷静青）。
- **消息渲染**：
  - 用户消息：右对齐或独立气泡，低调。
  - Claude 消息：通栏 markdown，代码块带语法高亮 + 复制按钮 + 语言标签。
  - **工具卡片**（签名元素）：可折叠行——图标 + 工具名 + 一行摘要（"Read `src/foo.ts`" / "Bash: `npm test`"），
    点开看完整输入/输出，**按状态配色**（运行中=转圈，成功=绿勾，失败=红）。**这是它"像 Claude Code 而不是普通聊天机器人"的关键。**
  - **流式**：token 带光标出现，工具卡片动画滑入，等待首 token 时一个"思考中"动效点。
- **技术**：Tailwind CSS + 少量自定义组件；微动画可选 Framer Motion。

---

## 10. 性能（已评估，无硬伤）

**结论**：UI 本身不吃资源，唯一变量是**同时"活着"的 claude 进程数**，已被 idle-kill 管住。

**关键认知**：树里的会话数 ≈ 免费（只是磁盘文件列表，不解析全文）。
真正吃资源的是"活着的 claude 进程"。

| 项 | 占用 | 说明 |
|---|---|---|
| Electron 壳（main + renderer） | ~250-350MB | 固定成本，跟会话数无关 |
| 每个**活跃** claude 进程 | ~200-400MB | 唯一随"活跃会话数"涨的部分 |
| 每个打开的文件标签（Monaco） | ~30-50MB | Monaco 是完整编辑器 |
| 树里挂着的会话 | ≈ 0 | 只是文件列表 |

典型场景：省 ~630MB；重（3 活跃会话 + 4 标签）~1.4GB。对 8-16GB 开发机无压力。

**保持轻的杠杆**：
1. **idle-kill 是头号杠杆**（已定，宽限期 5-10 分钟）。
2. **只把"当前会话"的聊天挂在 DOM 里**，切走时销毁 React 树（jsonl 是真相源，切回来重新解析，便宜）。
3. **长会话虚拟化**（react-virtuoso），只渲染可见的几十条。
4. **Monaco 标签设上限**（3-5 个，LRU 淘汰）。
5. **别把所有 jsonl 都解析进内存**，只缓存当前活跃会话。

**tradeoff**：idle-kill 的代价是 resume 冷启动（重读 jsonl 重建上下文，首 token 慢 1-2 秒）。
觉得"切回来太慢"就把宽限期调长，或给最近用过的会话单独放宽。

---

## 11. 风险清单

| 风险 | 应对 |
|---|---|
| 同一会话在官方 CLI 和 GUI 里**同时**开 → 两进程写同一 jsonl → 损坏 | 文档提示"别在两地开同一会话"；或加文件锁 |
| WSL 发行版没在跑 | `wsl -d kali` 会拉起它（首次慢），处理"启动中"状态 |
| 工具输出超长（Bash 吐 1 万行） | 卡片里截断，可展开 |
| claude 进程中途崩 | 标记 error，提供"resume" |
| 内存（多会话多进程） | 宽限期 kill + resume |
| 文件编辑冲突（Claude 与用户同时改） | 陈旧缓冲区检测 + git 安全网 |
| 成本/用量 | `result` 事件带 `total_cost_usd`/`usage`，会话底部显示"$0.42 · 12k tokens" |

---

## 12. 推进节奏

- **Phase 0（去风险）✅ 完成**：`phase0/verify.js` 验证 Windows + WSL 两条 stream-json 管道，
  协议细节（stdin 消息形状、事件流、resume 行为）已钉死（见 §13）。
- **Phase 1（MVP）✅ 完成**：Electron 壳 + 两级目录树（读 jsonl 存储）+ 对话视图（渲染 jsonl）+ 输入框（spawn 实时会话）。**只做 Windows。**
  - 验证：`phase0/test-storage.ts`（真实数据解析）、`phase0/test-live.ts`（实时会话链路）、typecheck、build、应用启动无崩溃。
- **Phase 2**：WSL 会话 + 文件查看器（Monaco 可编辑 + 陈旧检测）+ 权限对话框。
- **Phase 3**：打磨（流式动画、工具卡片、主题、多会话、resume、设置、SSH）。

---

## 14. Phase 1 实现笔记

### 14.1 关键 bug：stream-json 的 init 事件要等第一条输入才发
`startSession` 若只 spawn 不发任何消息就等 `system/init`，会**死锁**——init 事件要等第一条
user 消息才出现（`phase0/debug-nomsg.ts` 已证实：不发消息 8s 内 0 行输出）。
**修复**：`startSession(opts, firstMessage, emit)` 必须带第一条消息，spawn 后立刻发，init 必来。

### 14.2 交互模型（消息驱动）
- **打开会话** = 只读 jsonl 历史，不启动进程。
- **发消息** = 进程活着就 `send`；不活着就 `startSession({cwd, resumeId}, 第一条消息)`
  （新建 / resume 统一走这条）。
- **新建会话** = 只设 cwd，等第一条消息才启动、才拿到真实 session_id。
- **竞态**：新会话的事件（带真实 id）会在 `startSession` resolve 前到达，
  事件处理器在"sessionId 未回填"时采纳第一个带 id 的事件。

### 14.3 Windows spawn 三坑（已解决）
1. `claude` 是 npm shim，无扩展名版本 Node spawn 找不到 → 用 `claude.cmd`。
2. spawn `.cmd` 批处理必须 `shell: true`，否则 `EINVAL`。
3. Electron 二进制下载：GitHub 被墙，用 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`。

### 14.4 运行
```
npm run dev      # 开发（热重载）
npm run build    # 打包到 out/
npm start        # 跑打包产物
npm run test:storage   # 真实数据解析测试
npx tsx phase0/test-live.ts   # 实时会话链路测试
```

---

## 13. 协议细节（Phase 0 已实测钉死 ✅）

验证脚本：`phase0/verify.js`（`node verify.js <windows|wsl> "<prompt>" [--resume <id>]`）。
Windows 2.1.283 / WSL kali 2.1.303 均跑通。

### 13.1 stdin 输入（user 消息）
```json
{"type":"user","message":{"role":"user","content":"..."}}
```
一个长进程可连续收多条（多轮）。

### 13.2 stdout 事件流（实测顺序）
| 事件 | 关键字段 | 说明 |
|---|---|---|
| `system/init` | `session_id`（**首次出现**）、`model` | 会话开始 |
| `system/thinking_tokens` | `session_id` | **思考 token 流**（设计时未预料，前端要处理/可折叠） |
| `assistant` | `message.content`（数组：thinking 块 + text 块） | 模型输出 |
| `result` | `subtype`、`session_id`、`total_cost_usd`、`num_turns`、`usage` | 一轮结束，`usage` 含 input/output tokens |

### 13.3 resume（实测确认）
- `--resume <id>` 在 stream-json 下**保持同一 session_id**，**追加到同一 jsonl**。
- prompt cache 命中（`cache_read_input_tokens` 大），确实重建了上下文。

### 13.4 两个 Windows spawn 坑（Phase 1 必踩）
1. `claude` 是 npm shim：无扩展名的 `claude` 是给 git-bash 的 shell 脚本，Node `spawn` 找不到 → **用 `claude.cmd`**。
2. spawn `.cmd`/`.bat` 批处理**必须 `shell: true`**，否则 `EINVAL`。

### 13.5 WSL 路径翻译（实测确认）
- cwd 拼进命令串，且**必须是 WSL 侧路径**：`D:\a\b` → `/mnt/d/a/b`。
- WSL 会话存到 **WSL 自己的** `~/.claude/projects/`（与 Windows 根不同）→ 印证"扫两个根"。

### 13.6 仍待验证（用到工具时）
- 权限请求的 `control_request`/`control_response` **精确字段**（allow/deny 形状）——纯文本回复不触发，需跑一个会调工具（如 Bash）的会话才能看到。Phase 2 做权限对话框时实测。
