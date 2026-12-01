# 多会话自动协作设计（A→B→C 跨项目改接口，不再人工传话）

> 状态：**L1 + L2 已实现并通过 E2E（见 §10）；L3 只有本文的流程模板，没有代码**。2026-11-27。本机实测结论见 §4，实验结论见 §7。
> 所有版本号、能力边界都来自官方文档与本机 `@anthropic-ai/claude-agent-sdk@0.3.x`（CLI 2.1.328）的类型声明，升级 SDK 后要复核。

## 0. 结论先行

1. **这事官方已经有原生机制了**：Claude Code 自 2.1.23x 起有跨会话消息（`ListAgents` / `SendMessage` 工具，每个会话在本机注册一个收件箱）。**cc2desk 开出来的内置（SDK）会话和终端（TUI）会话都已经自动注册**，本机实测确认。也就是说，只要 A / B / C 三个会话开在同一侧（都是 Windows，或都在同一个 WSL 发行版里），今天就能互相发消息，不用改一行代码——现在要靠人传话，只是因为没人告诉会话"对面是谁"。
2. **真正的缺口有四个**，才是 cc2desk 该做的：
   - **找不到人**：会话名默认按目录自动生成（`nameSource: "auto"`），模型不知道 A / B / C 分别对应哪个会话 → 需要按项目命名 + 一份可见的花名册。
   - **看不见**：来的消息在 cc2desk 里被画成普通的"你"气泡（带着一大段英文包装），发出去的 `SendMessage` 是一张普通工具卡；消息被扣住待批准时没有界面。
   - **跨不过去**：原生机制只覆盖"同一个文件系统 / 同一个 home"。**WSL 里的会话和 Windows 里的会话互相看不见**，SSH 上的更不行 → 需要 cc2desk 做中继。
   - **没规矩**：光有管道，三个会话还是会互相等、互相改、来回刷 → 需要一个很轻的"变更请求 / 确认 / 回执"流程 + 契约工件兜底。
3. **建议分期**：L0（今天，零代码，先把命名和习惯用起来）→ L1（cc2desk 把同侧体验做好）→ L2（跨 WSL / Windows / SSH 中继）→ L3（A→B→C 流程 + 契约校验）。L1 + L3 的规则文件就能解决用户描述的 80% 场景，L2 看项目是否真的跨侧分布再决定做不做。

## 1. 问题是什么

- A 依赖 B 的接口，B 依赖 C 的接口。A 需要改 B 的接口时，B 可能还要往下改 C。
- 现状：用户在 A 说一遍 → 复制要点去 B 说一遍 → B 的结论再带回 A → 如果涉及 C 再来一轮。人成了消息总线，还要自己记住每边的上下文。
- 本质是三件事叠在一起：
  1. **寻址**：A 的 Claude 不知道 B 的会话在哪、叫什么。
  2. **传递**：消息怎么从 A 的会话到 B 的会话（同机 / 跨 WSL / 跨 SSH）。
  3. **编排**：谁先动、改到什么程度算完、怎么验证没把下游弄坏。

传递这一层官方已经解决（同侧），所以方案的重点是 1 和 3，以及传递的跨侧补全。

## 2. 调研：现有方案一览

| 方案 | 思路 | 适用 / 不适用 | 来源 |
|---|---|---|---|
| **官方跨会话消息** | 每个会话启动时在本机注册（`~/.claude/sessions/<pid>.json` + 一个收件箱 socket / 命名管道），模型用 `ListAgents` 看到别的会话、用 `SendMessage` 投递。 | ✅ 已开着的、同机同侧的独立会话。❌ WSL↔Windows、跨机器（跨机器要 Remote Control + claude.ai 登录，API key / 网关用不了）。 | [官方文档](https://code.claude.com/docs/en/cross-session-messaging)、[settings](https://code.claude.com/docs/en/settings-reference#crosssessioninbound)、[cli-reference](https://code.claude.com/docs/en/cli-reference#cli-flags) |
| **Agent Teams** | 一次 spawn 出一组队友，共享任务列表和结构化协议（TeamCreate / TaskCreate / SendMessage…）。 | ✅ 同一个项目里拆活干。❌ 几个**已经存在、各自独立仓库**的会话——它管的是自己派生的队友，目前没有"把现成会话拉进队"的入口（issue #24294 在要这个）。 | [agent-teams](https://code.claude.com/docs/en/agent-teams)、[alexop.dev](https://alexop.dev/posts/from-tasks-to-swarms-agent-teams-in-claude-code)、[#24294](https://github.com/anthropics/claude-code/issues/24294) |
| **session-bridge** | 文件邮箱（每个会话一个 inbox / outbox 目录，消息带 pending / read 状态），`/bridge listen` 让会话自己进"听消息"循环；`ask` 是请求 / 应答。作者踩坑总结很有价值（见下）。 | 原生机制出来前的替代品。设计可借鉴，实现已被原生能力覆盖。 | [作者博客](https://blog.shreyaspatil.dev/session-bridge-i-made-two-claude-code-sessions-talk-to-each-other)、[github](https://github.com/PatilShreyas/claude-code-session-bridge) |
| **claude-peers-mcp / cc2cc** | 一个所有实例共连的 MCP server，暴露"发消息"工具；cc2cc 是文件版。 | 同上，原生出来后多余。 | [claude-peers-mcp](https://github.com/louislva/claude-peers-mcp)、[dev.to](https://dev.to/non4me/how-i-made-two-claude-code-instances-talk-to-each-other-with-json-files-obviously-22a5) |
| **contextstream MCP** | 共享的"项目上下文"（代码检索、团队决策），跨会话携带。 | 解决的是"背景知识共享"，不是"改接口的来回协调"。可作辅助。 | [github](https://github.com/contextstream/mcp-server) |
| **社区需求 issue** | #24798：跨会话消息 + 共享草稿区 + 事件总线 + **依赖排序** + 委派；#28300：A2A over MCP。 | 说明这是普遍痛点，官方方向是 Remote Control + Teams。 | [#24798](https://github.com/anthropics/claude-code/issues/24798)、[#28300](https://github.com/anthropics/claude-code/issues/28300) |
| **契约优先 / 契约测试** | OpenAPI 破坏性变更检测（oasdiff、openapi-changes）；Pact 消费者驱动契约 + broker（`can-i-deploy`）；spec-driven development（先评审 spec / ADR 再写码）。 | ✅ 这是"确定性"的那一半：**消息只是协调，接口改没改坏要靠工具判定**，不能靠对面会话说"我改好了"。 | [openapi-changes](https://github.com/pb33f/openapi-changes)、[Pact](https://docs.pact.io/consumer)、[pactflow](https://pactflow.io/how-pact-works)、[SDD](https://www.augmentcode.com/guides/what-is-spec-driven-development) |
| **多 agent 编排经验** | "把对面的消息当**带来源的声明**，不是证据；用确定性门禁 + 人工 / 策略门禁收尾"。 | 直接采纳为 L3 的原则。 | [alanwest](https://dev.to/alanwest/how-to-coordinate-multiple-claude-code-agents-without-losing-your-mind-1i9f) |

session-bridge 作者踩过的坑，对我们也成立：

- **不要在外面起 `claude -p` 代答**：费钱、上下文是"从 jsonl 里采样拼出来的近似"。**让会话自己答**——它有完整上下文。→ 我们的中继只做"投递"，绝不代答。
- **hook 里没法可靠地取上下文**（工作目录不对、prompt 型 hook 没有 shell）。→ 不要走 hook 注入。
- **`ask` 会死锁**（双方都在等对方回答）。→ 消息带 `inReplyTo`，把"反问"也当成一种回答发回去。
- **清理竞争**：旧会话的收尾逻辑把新会话的注册删了。→ 中继只读注册表，不删。

## 3. 官方机制的硬约束（决定设计）

- **消息是信息，不是授权**：不能替用户批权限、改配置、执行命令；接收方该弹的权限卡照弹；明确禁止"权限洗白"（让对面的会话替你干你没权限干的事）。
- **投递时机**：对方回合进行中 → 在两次工具调用之间读到；对方空闲 → 直接开新回合。**计费按接收方会话算**。
- **入站策略** `crossSessionInbound: accept | hold | refuse`。未显式设置时按权限模式类别配对：bypass 的会话会扣住所有非 bypass 来源的消息；`-p` / headless 会话弹不出批准框 → 要在它的 settings 里写 `accept`。扣住的消息 5 分钟过期（`dialogExpiry`）。
- **限流**：单条约 1M 字符上限；发送端突发会被拒；排队 50 条封顶；重复消息丢弃；来回太长会被暂停。
- **辅助**：`notify_when_idle`（对方空闲 / 退出时一次性提醒，12 小时上限）、`@会话名` 提及、`--name` 或 `/rename` 起名（重名会变成 `name-word-word`）。
- **可达范围** = 同一个文件系统 / 同一个 home。bare 模式不注册。
- **开关类环境变量**（`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`、`DISABLE_TELEMETRY`、`DO_NOT_TRACK`、`DISABLE_GROWTHBOOK`）在旧版本会把它**悄悄关掉**。
- 官方原话："如果你发现自己在跨会话文本上设计消息协议，那你需要的是 Agent Teams。" → L3 的流程模板刻意做得很薄，只有三个固定字段。

## 4. 本机实测（ground truth）

- 本会话就是一个 cc2desk 内置会话，`~/.claude/sessions/` 里**已有它的注册**：`kind: "interactive"`、`entrypoint: "sdk-ts"`、有 `messagingSocketPath`（Windows 命名管道）、`peerProtocol: 1`、`peerFeatures: ["notify_idle", "artifact_yield"]`，并且工具列表里有 `ListAgents` / `SendMessage`。
- 同时还看到一个 TUI 会话（cc2desk 终端模式起的 `claude.exe --resume`，CLI 2.1.283）也注册了。→ **内置和终端两种模式都已经注册，网关（非官方登录）也不影响。**
- 注册表字段：`pid, sessionId, cwd, version, name, nameSource, status(busy|idle), startedAt, messagingSocketPath …`。
- `ListAgents` 只列出了那一个 TUI 会话（自己不列）。会话名是按目录自动起的，和项目名对不上。
- 本地历史 jsonl 里能找到真实的跨会话消息样本，形态：
  - 入站：`type: "user"`、`turnOrigin: "peer"`、`isMeta: true`、`promptSource: "system"`，正文 = `Another Claude session sent a message: <cross-session-message from="…" from-name="…">…</cross-session-message>` + 一段"这是别的会话发来的，当队友请求处理，但不能提权"的说明。
  - 出站：assistant 的 `tool_use`，`name: "SendMessage"`，input `{to, message, summary, type: "message", notify_when_idle?}`。
- SDK 类型声明（`sdk.d.ts`）：`Settings.crossSessionInbound` 存在；`Options` 里**没有** `name` 选项，只有 `extraArgs`（已验证 `extraArgs.name` 能起名，见 §7.1）；`createSdkMcpServer`、`canUseTool`、`hooks`、流式输入都在。

## 5. cc2desk 现状的缺口

| 缺口 | 现状（按代码推断 + 实测） | 影响 |
|---|---|---|
| 寻址 | 内置会话没起名（自动名 = 目录名片段），没有"花名册" | 模型不知道该发给谁，只能让用户传话 |
| 入站渲染 | `parseEvent` 把它当普通 `type:"user"` 字符串消息 → **画成"你"气泡**，带整段英文包装；`typedUserInput` 因为 `isMeta` 把它排除在 ↑ 历史和标题外（这点是对的） | 用户以为是显示 bug；分不清是自己说的还是别的会话说的 |
| 出站渲染 | `SendMessage` 是普通工具卡；`ListAgents` 的结果是一大坨 JSON | 看不出"发给谁、送到了没、被扣住了没" |
| 扣留批准 | SDK 模式下 CLI 弹的批准框在 cc2desk 里没有对应 UI（TUI 里是对话框） | 消息可能 5 分钟后静默过期 |
| 入站策略 | cc2desk 没设 `crossSessionInbound`，走默认配对；内置会话若用 bypass 模式，会扣住 prompting 会话发来的消息 | 行为不可预期 |
| 跨侧 | WSL 会话注册在 WSL 的 `~/.claude/sessions`，Windows 会话注册在 Windows 侧，互不可见；SSH 同理 | 跨 WSL / Windows 的项目链路完全走不通 |
| 常驻 | 会话关掉（进程退出）就注销，收不到 | B / C 没开着时 A 发了也没人收 |

## 6. 方案（分层，每层独立可用）

### L0 — 今天、零代码，先把原生的用起来

给每个项目仓库放一份 `CLAUDE.md` 片段（或放进各会话的 `--append-system-prompt`），写清依赖关系和规矩：

```md
## 协作
- 本项目依赖 <B 仓库名> 的接口；B 又依赖 <C 仓库名>。
- 需要对方改接口时：先 ListAgents 找对应对话，用 SendMessage 发"变更请求"，不要让我复制粘贴。
  对方会话名：<约定名>（找不到就告诉我去 cc2desk 开哪个会话）。
- 变更请求固定三段：【需要什么】接口 + 期望签名 / 返回结构 + 原因；【我这边】调用点 / 报错；【验证】对方改完我跑什么。
- 对方回 ACK 才算接单；对方说"做完了"不等于做对了，以我这边的 tsc / 测试 / 契约检查为准。
```

TUI 会话用 `/rename <项目名>` 起名；内置会话在 cc2desk 里已按目录名自动起名（L1）。适用于三个项目在同一侧的情况。

### L1 — cc2desk 把同侧体验做对（纯产品化，不碰协议）

1. **按项目命名**：内置会话启动时带 `--name <项目名>`（经 `extraArgs`，待验证 §7.1）；同一项目开多个时用 `<项目名>-<序号>` 或用户自定义的"协作名"。终端会话在新建时自动敲一次 `/rename`。
2. **花名册面板**：主进程读 `~/.claude/sessions/*.json`（同侧，只读，带 pid 存活检测），显示名称 / 目录 / busy-idle / 所属 cc2desk 会话；一键"在输入框插入 @名字"。顺带解决"对面到底开没开"。
3. **入站气泡**：`parseEvent` 识别 `turnOrigin === "peer"` 或 `<cross-session-message>` 包装 → 新的 `peerInbound` 消息类型，画成"来自 <名字>"的独立样式，只显示内层正文，包装说明折叠；不进 ↑ 历史（已有）、不当标题（已有）。
4. **出站卡片**：`SendMessage` / `ListAgents` 的工具卡专门渲染：发给谁、摘要、投递结果（已送达 / 对方忙稍后读 / 被扣留 / 被拒 / 限流）。
5. **入站策略显式化**：cc2desk 启动内置会话时写死 `crossSessionInbound`（按会话的权限模式：prompting → `accept`；bypass → `hold`，见 §7.3），并在会话菜单里可改。扣留批准：若 SDK 模式下能通过 `canUseTool` / 控制请求接到（待验证），就画成和权限卡一样的"接受 / 拒绝"卡；接不到就退回 `accept` + 靠接收方自己的权限卡兜底，并在界面提示"来自 X 的消息已进入上下文"。
6. **提示词**：内置会话的 `appendSystemPrompt` 里加一句"同侧的其他会话可以用 SendMessage 直接联系；需要别的项目改接口时先发变更请求，不要让用户传话"。各仓库的依赖关系仍放仓库自己的 `CLAUDE.md`（随仓库走，不绑 cc2desk）。

### L2 — 跨 WSL / Windows / SSH 中继（cc2desk 当总线）

原生到不了的地方，cc2desk 两端都有进程（Windows 主进程、WSL / SSH 上的 daemon），正好做中继。

- **花名册聚合**：每个 host 侧的 daemon 各读自己的 `~/.claude/sessions`，主进程合并成一张跨侧花名册（带 `host` 标签）。WSL 侧读注册表走 UNC，读不到用刚做的 `wsl -e` 降级。
- **寻址统一**：给每个 cc2desk 内置会话挂一个进程内 SDK MCP server（`createSdkMcpServer`），提供两个工具：
  - `peers_list`：返回**全部 host** 的会话（名字、host、目录、busy / idle）。
  - `peer_send(to, message, summary)`：同侧且对方已注册 → 直接转发给原生 `SendMessage`（保留官方的入站策略和限流）；跨侧 → 走中继。
- **跨侧投递 = 往目标会话的 SDK 流式输入写一条"程序写入"的 user 消息**，正文沿用官方包装（`<cross-session-message from="…" from-host="wsl" relayed-by="cc2desk">`），让模型的理解和原生一致。规则：
  - 目标 busy → 排队到 idle 再投（复用现有消息队列的 busy / hold 语义）；目标没开 → 回执"未送达：会话 X 未打开"。
  - 目标是 TUI 会话 → 不投（往 pty 里敲命令太危险），回执提示对方用内置模式打开。
  - 中继只投递、不代答、不读会话内容；每会话每小时上限、同一线程往返上限，超过就停并提示人工介入。
  - 默认关闭，设置里按项目依赖图开白名单（见 L3）。
- **代价**：跨侧消息绕过了官方的入站策略和限流，所以要由 cc2desk 自己承担这部分约束；安全上仍是"信息不是授权"——目标会话该弹的权限卡照弹。

### L3 — A→B→C 协作流程（薄协议 + 契约兜底）

**依赖图**（可选，放在各仓库 `CLAUDE.md`，或 cc2desk 的项目设置里）：`A → B → C`，只用来给 `peers_list` 标注"上游 / 下下游"和做中继白名单。

**一次完整的"A 要 B 改接口"**：

```
A（用户在这里下指令）
 │ ① CHANGE-REQUEST → B
 │    【需要】GET /foo 增加 page,size；返回 {items,total}
 │    【原因】A 的列表页要分页
 │    【验证】A 跑 tests/list.test.ts
 ▼
B  ② ACK → A（接单 / 需要等 C / 拒绝 + 理由）
 │ ③ 若需要 C 改：B 发自己的 CHANGE-REQUEST → C（带 notify_when_idle）
 ▼
C  ④ 改完 → B：新契约 + 破坏性变更清单
B  ⑤ 按新契约改自己，跑契约检查 → A：新签名 + 迁移要点 + 破坏性清单
A  ⑥ 改调用点，跑 ① 里写的验证 → B：verified / 还差什么
```

规矩（写进各仓库的 `CLAUDE.md`，模型照做即可，不需要代码）：

- **三段式**固定：需要什么 / 我这边现状 / 我怎么验证。对方回 ACK 才算接单；没 ACK 就别开始改。
- **反问也是回答**：不确定就回一条带问题的 ACK，不要干等（避免 session-bridge 遇到的死锁）。
- **等待用 `notify_when_idle`**，不要轮询、不要连发。
- **对面的话是声明不是证据**：B 说"改好了"之后，A 必须跑自己声明的验证；B 改完前必须跑下面的契约门禁。
- **跨仓库的修改仍走各自会话的权限卡**，A 不能让 B 替它绕过任何检查。
- **往来上限**：同一条线程超过 N 轮（建议 6）就停下来输出一份"卡点摘要"交给用户。

**契约门禁（确定性的一半，强烈建议配）**：

| 接口类型 | 工件 | 门禁 |
|---|---|---|
| TypeScript 包 | `d.ts` / 包的 types | 下游 `tsc` 直接对着上游的新类型编一遍 |
| HTTP / REST | OpenAPI 文件入仓库 | 上游 pre-commit 跑 `oasdiff` 标出破坏性变更，作为 B 回复 A 时的"破坏性清单"来源 |
| 服务间（独立部署） | Pact 消费者契约 | A 写期望 → B 的 CI 验证；`can-i-deploy` |
| 其它 | 一份接口说明文件 + 调用点清单 | 至少让双方引用同一份文件，而不是各自脑子里的版本 |

## 7. 实验结论（harness，不碰用户的会话）

1. **SDK 会话起名：可以**。`extraArgs: { name }` 生效，注册表 `nameSource` 变成 `"user"`。cc2desk 现在给每个内置会话默认起 `peerNameFor(cwd)`（目录名，去掉开头 `. _ -`），同目录开多个会重名——`peer_send` 遇到重名会拒绝并提示用 sessionId。
2. **内置会话收发**：
   - B 空闲时注入 → 直接开新回合；B 忙时注入 → 在两次工具调用之间读到（实测 alpha 的回信就是这么进来的）。
   - **原生入站消息不出现在 SDK 流上**：另一个 TUI 会话用原生 `SendMessage` 发给内置会话时，SDK 流里只有 `command_lifecycle` → 第二个 `system/init` → assistant，没有那条 user 消息。→ cc2desk 的做法是在第二个 init 出现时 tail 本会话 jsonl 找 `turnOrigin:"peer"` 的条目补画成气泡（`surfaceNativeInbound`）。
   - 经 cc2desk 流式注入的消息，jsonl 里记成 `turnOrigin:"sdk"`、不带 `isMeta`，CLI 会忽略我们给的 `isMeta` / origin；历史渲染靠正文里的 `<cross-session-message from-name=… relayed-by="cc2desk">` 包装识别。
3. **扣留批准**：未做实验、未实现。cc2desk 中继的做法是对齐官方配对规则的**子集**：目标是 bypass 会话而发送方不是 → 直接不投并回执说明（`peerSend`）。TUI 给 bypass 内置会话发原生消息的扣留界面没有做。
4. **`crossSessionInbound` 显式值**：未实验、未设置（走默认配对）。
5. **跨侧中继：可行，已实现**。Windows → WSL：主进程经连接 `relaySend` 让 daemon 往目标会话的流写消息；WSL → Windows：daemon 的 `peer_send` 发反向请求到主进程 hub，hub 本地注入。重载后历史里仍是"来自 X"气泡，不进 ↑ 历史、不当标题。
6. **`notify_when_idle`**：未实验；cc2desk 的 `peer_send` 没有这个参数。

## 8. 风险

- **费用**：每条消息在接收方开一个回合；A→B→C 一次协调可能 6–10 个回合。靠 ACK 门槛 + 往返上限 + `notify_when_idle` 控制。
- **上下文污染**：别的会话的消息进了本会话历史，久了占窗口。→ 消息模板要求短；cc2desk 可以给 peer 消息单独做"折叠 / 清理"。
- **提示注入面变大**：对面会话输出的文本会进入本会话上下文。官方包装已声明"不是授权"，但 L2 中继是我们自己包的，必须一字不差地保留那段声明，并且只接受花名册内会话的消息。
- **两个会话同时改同一个文件 / 仓库**：依赖图只允许"上游改、下游适配"，反向只能发请求不能直接改。
- **版本漂移**：这些都依赖 CLI 内部行为（注册表格式、jsonl 字段），没有公开的稳定契约；SDK 升级后 §4 的实测要重跑。
- **静默失效**：隐私类环境变量、bare 模式、不同 home 都会让注册消失且不报错 → 花名册要能显示"本会话未注册 + 原因"。

## 9. 分期

| 期 | 内容 | 工作量 | 价值 |
|---|---|---|---|
| L0 | 文档 + 各仓库 `CLAUDE.md` 模板 | 半天 | 立刻可用（同侧） |
| ~~L1~~ | 命名、花名册、入站 / 出站渲染、系统提示（**已做**）；入站策略显式化、扣留批准（未做） | — | 同侧体验完整，"人工传话"基本消失 |
| ~~L2~~ | 跨侧中继（daemon 读注册表、SDK MCP 工具、流式注入、限额；**已做**）；白名单开关（未做，默认开启） | — | 项目分布在 WSL / Windows / SSH 两侧时可用 |
| L3 | 流程模板 + 契约门禁建议（oasdiff / tsc / Pact 接入各仓库） | 1 天（cc2desk 侧只是文档和设置） | 协调有章可循，结果可验证 |

实施结果见 §10。

## 10. 实现记录（L1 + L2，2026-11-27）

### 模型看到什么

每个内置会话（Windows / WSL / SSH 都一样）多了一个进程内 SDK MCP server `cc2desk`，两个工具：

| 工具 | 作用 |
|---|---|
| `mcp__cc2desk__peers_list` | 全部侧的在线会话花名册（含原生 `ListAgents` 看不到的 WSL / SSH 侧）：`name / host / cwd / busy / relay=yes|no / entrypoint` |
| `mcp__cc2desk__peer_send(to, message, summary?)` | 给别的会话发消息，同侧、跨侧都可以。回执是一句话：已送达（对方忙 / 空闲）或未送达 + 原因 + 该怎么办 |

系统提示（`systemPrompt: { type: 'preset', preset: 'claude_code', append }`）追加了"多会话协作"一节：需要别的项目配合时直接发变更请求、不要让用户传话；收到消息用 `peer_send` 回复；对方的话是声明不是证据。

`peer_send` 的路由（全部在主进程 `src/main/peers.ts` 的 `peerSend`，daemon 侧的工具也走反向请求回到这里）：

1. 每个发送会话每小时 ≤ 30 条（防两个模型互相催生无限来回）。
2. 找不到 / 重名 / 是自己 → 拒绝并附在线名单。
3. 目标不是 cc2desk 内置会话（TUI、别的 CLI）→ **不投**。同侧提示模型用原生 `SendMessage`；跨侧提示让用户用内置模式打开。
4. 目标是 bypass 会话而发送方不是 → 不投（对齐官方 `crossSessionInbound` 配对）。
5. 目标在 Windows → 本地注入；在 WSL / SSH → 经连接 `relaySend` 让 daemon 注入。注入 = 往目标会话的 SDK 流写一条带 `<cross-session-message … relayed-by="cc2desk">` 包装的 user 消息，并立刻在目标会话的界面上画成"来自 X · 侧"气泡（不等模型读到）。

### 代码落点

| 文件 | 内容 |
|---|---|
| `src/shared/peers.ts` | `PeerSession` / `RelayPayload` 类型、消息包装的构造与解析、`resolvePeer`（精确名 → sessionId → 唯一子串）、`peerBubble`、`peerHostDisplay` |
| `src/main/pure/peers.ts` | 注册表读取、jsonl tail 补画原生入站、`injectRelay`、`PEER_SYSTEM_PROMPT`、`buildPeerMcp`（主进程和 daemon 共用） |
| `src/main/peers.ts` | hub：`listPeers()`（Windows 注册表 + 本进程会话 + 每条活着的远端连接）、`peerSend()`、反向请求处理 |
| `src/main/claude.ts` | 会话起名、系统提示、挂 MCP server、`registerPeerSink`（把自己的会话表交给 hub，避免循环 import） |
| `src/main/remote.ts` | `RemoteOp` 加 `listPeers` / `relaySend`；daemon → 主进程的反向请求（id 从 `REVERSE_ID_BASE` 起）；`remotePeerConns()` / `remotePeerCall()` |
| `src/daemon/index.ts` | 同一套 MCP 工具（`peers_list` / `peer_send` 走反向请求）、`listPeers` / `relaySend` 两个 op |
| `src/main/pure/parse.ts` | 历史里的 peer 消息（原生 + 中继）识别成 `peerBubble`，不进 ↑ 历史 |
| `src/renderer/src/ChatView.tsx` | 标题栏"↔ 协作 N"按钮 → `PeersPanel`（按侧分组、可中继 / 外部标签、点击把 `@名字` 插进输入框）；"来自 X"气泡 |
| `src/renderer/src/ToolCard.tsx` | `peers_list` / `peer_send` 工具卡（发给谁 + 正文 + 回执），`mcp__cc2desk__*` 显示成 `cc2desk:<tool>` |

`hostLabel` 恒等于连接键：`windows` / `wsl:`（默认用户）/ `wsl:<user>` / `ssh:<name>`，hub 靠它找回连接；给人看时经 `peerHostDisplay` 变成 Windows / WSL / WSL ai / SSH kali。

### 验证

`_pw/peers_e2e.cjs`（`--wsl` 加跨侧段）：38 项全过，约 90 秒。覆盖花名册 IPC、面板（隐藏自己 / 分组 / 标签）、同侧双向、发给自己被拒、Windows ↔ WSL 双向、重载后历史。只碰 `_pw/_peers/peer-alpha|beta` 和 WSL root 的 `/root/.cc2desk-peers-e2e`。

### 和 §6 原方案的差异 / 没做的

- 同侧投递**没有**转给原生 `SendMessage`，而是和跨侧一样走注入。原因：SDK `Options` 没有调用原生发送的入口，而注入两边行为一致、回执可控。
- 目标忙时是"两次工具调用之间读到"（CLI 自己的语义），没有做成"排队到 idle"。
- 入站策略显式化、扣留批准界面、白名单开关（默认开启）、`notify_when_idle`、L3 的流程模板落代码：都没做。
- SSH 侧：daemon 代码路径和 WSL 完全相同，但没有 SSH 主机可测，未实测。

## 11. 否决 / 降权的方案

- **Agent Teams**：不是给现成独立会话用的；且会把 B、C 变成 A 派生的子进程，失去各自独立的上下文和权限边界。等官方提供"加入现有会话"的入口再评估。
- **文件邮箱 / 第三方 MCP 桥**：原生已覆盖同侧；再叠一层只会多一份要维护的注册表，还有清理竞争这类坑。
- **Remote Control（claude.ai）**：跨机器唯一官方途径，但需要 claude.ai 登录，当前走网关，用不上；且本机同侧 / 跨 WSL 也不需要它。
- **让 watcher 进程用 `claude -p` 代答**：贵且上下文是近似的（session-bridge 作者自己删掉了）。
- **合并成 monorepo**：能消掉跨仓库传话，但不是本问题的答案，也不现实。
- **Hook 注入**：hook 里取不到可靠上下文，session-bridge 试过放弃。

## 12. 协作组改造：由 cc2desk 托管（2026-11-28）

§10 的做法是"每个内置会话都带协作提示词 + 协作工具"，用户不想要这个：不协作的会话被提示词和工具"污染"，协作细则也没地方统一管。改成 cc2desk 托管的**协作组**：

> cc2desk 顶栏一个「↔ 协作组」入口，里面管理协作组；每个组选参与协作的会话，并给每个会话写职责。组外的会话干净地独立干活。

用户定的边界：一个会话最多属一个组；组外会话互相不可见（没有"跨组"）；不设负责人；会话不随协作组自动启动，发给没开的成员得到"离线"回执。（第一版"不做一键启动"，2026-11-30 改成按组手动「全部打开 / 全部关闭」，见下面「一键打开 / 关闭全组」。）

### 数据

`<userData>/collab-groups.json`（dev 下是项目根 `dev-data/`；不写进任何仓库）：

```ts
interface CollabMember { sessionId; host; wslUser?; sshHost?; cwd; title; alias; role }
interface CollabGroup  { id; name; brief; createdAt; members: CollabMember[] }
```

- 成员键 = `hostLabel|sessionId`（`hostLabel` 就是连接键 `windows` / `wsl:` / `wsl:<user>` / `ssh:<name>`，和 §10 一致）。`cwd` / `title` 只是给人看的快照。
- `alias`（组内名）：1–24 个文字 / 数字 / `_ - .`，组内不分大小写唯一；会话之间用它互相称呼（`to="alpha"`）。
- `brief`（协作说明，≤ 8000 字）：全组共享；`role`（职责，≤ 2000 字）：写给那个会话的模型看。
- 上限：20 个组。校验在 `src/shared/collab.ts`（`validateGroup` / `normalizeGroup`），主进程 `src/main/collab.ts` 再校验一遍后才落盘。

### 模型看到什么（这是改造的核心）

| | 成员会话 | 非成员会话 |
|---|---|---|
| 系统提示 | 启动时在 `claude_code` 预设后追加「cc2desk 协作组」一节：组名、自己的组内名和职责、协作说明、其它成员（组内名 / 职责首行 / 侧 / 目录）、规矩 | **原样**，一个字不加 |
| `mcp__cc2desk__peers_list` | 组内成员 + 实时在线状态（`to="alias" status=offline/busy/idle/non-builtin side=… cwd=… role=…`） | 一句话：本会话不在任何协作组里 |
| `mcp__cc2desk__peer_send` | 发给组内成员（按组内名解析），回执已送达 / 未送达 + 原因 | 拒绝：`未发送：…不在任何协作组里`，不泄漏任何组的信息 |

两个工具对所有内置会话**常驻但组外闲置**。为什么不让工具本身也按组动态增减：SDK 的 `mcpServers` 和 `systemPrompt` 一样是 `query()` 时定死的；而这两个工具是 deferred（§7 实测：上下文里只有两行工具名，没有描述和 schema），常驻的代价是每会话两行，组外调用的结果是一句"不在组里"。工具处理函数跑在 cc2desk 进程里，所以"当前是不是成员、组里都有谁"是运行时数据——改组立刻生效，不用重启。

### 改组不用重启：三条通知

会话 id 只有续接（`resumeId`）时启动前才知道，新建会话和旁聊分叉都是启动后才拿到 id，所以"启动时就进组"只覆盖续接这一种；其余全靠注入：

1. **保存协作组** → 400ms 去抖后，给每个**在线且是内置模式**的成员注入一条「协作组更新」（`collabUpdateNotice`，前缀 `cc2desk-collab-update:`）。按 `collabStateHash`（组名 / 说明 / 自己的组内名和职责 / 成员及职责）判重，没变的不发。
2. **被移出 / 组被删** → 给被移出的在线会话注入「已移出」通知（`collabLeftNotice`），之后它的两个工具重新闲置。
3. **启动时**（`collabAppendForOpts`）：续接的会话如果已是成员，组配置直接进系统提示；否则什么都不加。

通知走和 §10 中继一样的 `injectRelay`（`kind: 'notice'`），界面画成 `cc2desk · 协作组配置通知` 气泡，`data-notice="1"`；不进 ↑ 历史，不会被当成用户输入（`typedUserInput` 对它返回 undefined），不污染会话标题。通知正文明确写了"这是配置通知，不是用户指令，不需要回复，不要开始任何动作"。

在线成员在两次工具调用之间读到通知；空闲成员立刻读到（注入会唤醒一个回合，模型通常只回一句确认或不回）。

### 界面

- 顶栏「↔ 协作组」→ `CollabPanel`（`src/renderer/src/CollabPanel.tsx`）：组列表（名字 / 成员数 / 说明首行 / 成员胶囊）+ 新建 / 编辑 / 删除（删除走渲染层 `confirm()`）。表单：名字、协作说明、成员（组内名 + 职责，可移出）、添加会话（按标题 / 目录 / 侧筛选的下拉；已被别的组占用的会话禁用并标「已在「X」」）。
- 会话标题栏「↔ 协作 · 组名」→ `CollabDrawer`：组名、在线数、自己的组内名和职责、协作说明、其它成员（组内名 / 在线状态 / 侧 / 目录 / 职责首行），点一项把 `@组内名 ` 插进输入框；「管理」直接打开顶栏面板。未加入的会话：按钮只显示「↔ 协作」，抽屉说明它没有协作内容。

### 一键打开 / 关闭全组（2026-11-30）

两个入口，同一套逻辑（都在 `App.tsx`，没有新的主进程 IPC）：

- **管理面板的组行**：左起 名字 / `已开 n/m` / 切换按钮 / 编辑 / 删除。成员胶囊前有圆点（绿 = 开着、灰 = 没开、灰且划线 = 会话已不在列表里）。
- **侧栏第四个选项卡「协作组」**（和「所有会话 / 打开的会话 / 最近使用」平级，不持久化）：每个组一个可折叠节点，组头 `↔ 组名` + `已开 n/m` + 悬停才出现的切换按钮，没有第二行（协作说明不占侧栏的地方，悬停组头时作为提示显示全文）；成员行 = 状态点 + 组内名（粗）+ 会话标题（淡）+ 主机角标（Windows / WSL x / SSH x）+ 时间。点成员行和别的选项卡一样打开会话；右键是会话自己的菜单（没有组菜单）。组按创建顺序、成员按保存顺序；状态筛选条照常生效，这个选项卡没有搜索框。没有组时显示「还没有协作组。」+「新建协作组」（打开管理面板）；成员的会话被删了显示成灰的「找不到会话」（不可点）。

**全部打开**：只给**没开着的**成员起内置（SDK）进程，已经开着的一个不动，也不切换当前选中的会话，纯后台；并发上限 3（每个成员一个 claude 进程）。按钮文字：没全开 →「全部打开（已开 2/5）」，全开 →「全部关闭」，进行中 →「打开中…」（禁用）。结束后一条汇总 toast：`协作组「X」：已打开 4/5 个；失败：beta（原因）`。

- 成了没：Windows 上 `startSessionIdle(resumeId)` 立刻 resolve，起不起得来要看后面的事件 → 等每个起过的会话的 `settings` 事件（init 到达）或 `error` 事件，最多 30s；都没有且进程已经不在 →「启动后没有响应」。WSL / SSH 的启动 promise 会 reject，走同一条失败分支。
- **终端里开着的成员不动**，toast 里点名（`a、b 在终端里开着，收不到协作消息`）。
- **存成终端模式的会话被它起起来后**，点开时跟着活着的内置进程走（显示内置视图），不去挂终端——同一会话内置 / 终端互斥，挂终端得先杀掉它。保存的显示模式不改，进程关掉后再点开照旧回终端（`openSession` 的 `followSdk`）。
- 会话已不在列表里的成员跳过，toast 里报个数。

**全部关闭**：停掉组里所有开着的（内置进程 + 终端 pty）；当前看的会话在组里 → 取消选中（面板不关）。只有存在**正在运行 / 等确认**的成员时才弹确认框（`协作组「X」里有 N 个会话正在运行，关闭会中断它们。`），全都空闲直接关。

没做：「一键打开所有协作组」。抽屉（`CollabDrawer`）仍只读。

### 路由与回执（`src/main/peers.ts`）

`peer_send` 的检查顺序：不是成员 → 没有叫这个名字的成员（附组内名单）→ 目标离线（`未送达：X 离线（这个会话现在没有在 cc2desk 里打开）`）→ 目标不是内置模式 → bypass 配对 → 每会话 30 条/小时 → 投递。成功回执 `已送达 alias（侧，忙/空闲）`。气泡上的发送者显示组内名：`来自 alpha · Windows`。

WSL / SSH 侧：daemon 起会话时用 `StartSessionOpts.collabAppend` 带上系统提示追加段（新字段，随 `StartSessionOpts` 整体传过去）；daemon 里的工具经反向请求回主进程（新增 op `peerContext`，`peerSend` 带上 `sessionId / bypass`），组判断全在主进程一处。

### 代码落点（在 §10 基础上）

| 文件 | 内容 |
|---|---|
| `src/shared/collab.ts` | 类型、上限、`validateGroup`、`collabSystemPrompt`、三条通知的正文、`collabStateHash`、`resolveAlias` |
| `src/main/collab.ts` | 读写 `collab-groups.json`：`getGroups` / `groupOf` / `saveGroup` / `deleteGroup` |
| `src/main/peers.ts` | 重写：`peerContext`、按组路由的 `peerSend`、`collabAppendForOpts`、`collabNotifySoon / Now`、反向请求 |
| `src/main/pure/peers.ts` | `buildPeerMcp` 改成吃 `PeerToolDeps`（context / send），`injectRelay` 支持 `notice`；`PEER_SYSTEM_PROMPT` 删除 |
| `src/main/claude.ts` | 只有成员才 `append` 系统提示；MCP server 的 deps 接到 hub |
| `src/daemon/index.ts` | 系统提示取 `opts.collabAppend`；工具走 `peerContext` / `peerSend` 反向请求 |
| `src/main/pure/parse.ts` | 历史里把通知画成 `cc2desk` 气泡 |
| `src/preload/index.ts`、`src/main/index.ts` | `collabList` / `collabSave` / `collabDelete` |
| `src/main/pure/stream.ts` | `noteQueued` / `onPromptStarted` / `holdIfQueued`：回合结束但 CLI 还排着消息时保持 running（见下节） |
| `src/main/claude.ts`、`src/daemon/index.ts` | 会话句柄加 `queued`，`injectRelay` 前记账，`result` 时 `holdIfQueued` |
| `src/renderer/src/App.tsx` | `status` 事件驱动忙闲；非选中会话的协作气泡攒进 `peerBacklogRef`，切过去补 |
| `src/renderer/src/CollabPanel.tsx`、`ChatView.tsx` | 面板、抽屉、气泡、标题栏按钮 |
| `src/renderer/src/collabView.ts` | 视图模型（纯函数）：`findMemberSession`（成员对回会话）、`collabGroupViews`（每组 `present / live / allOpen`）；面板和侧栏共用，两边的「已开 n/m」出自同一处 |
| `src/renderer/src/App.tsx` | `reloadCollab`（列表）、`openCollabGroup`（全部打开：分类 → 3 并发起 → 等 init / error → 汇总 toast）、`closeCollabGroup`（全部关闭：只在有成员在跑时确认）；`openSession` 的 `followSdk` |
| `src/renderer/src/Sidebar.tsx` | 「协作组」选项卡：`Tab = 'all' \| 'open' \| 'recent' \| 'collab'`，节点统一成 `TreeNode`（目录 / 协作组两种），成员行、缺失行、空状态 |

### 验证

`_pw/peers_e2e.cjs`（`--wsl` 加跨侧段），三个测试会话 `_pw/_peers/peer-alpha|beta|gamma`。覆盖：没有组时工具闲置且组外不可见；面板建组 / 校验（空成员、组内名重复）/ 一组独占；保存后在线成员收到通知；抽屉；同侧双向投递与回执；发给自己被拒；组外 gamma 被拒且不泄漏组信息；成员离线回执与重开（续接后系统提示带组、不用工具也能答出自己的职责）；改组内名 / 移出 / 中途加入的通知与工具可用性；Windows ↔ WSL 双向；重载后历史里中继和通知仍是气泡、标题不被污染。

结果（2026-11-28）：同侧 70/70，`--wsl` 81/81；随后全量回归 `_pw/regress_run.cjs --tag collab` 33/33（含 queue / builtin / perm / panel / p2 / crud / remote 各组）。期间修掉的第四个 bug：「添加会话」下拉原先只渲染前 200 个候选，本机会话数超过后刚开的 WSL 会话不在列表里（E2E W2–W8 连锁失败）→ 候选先按活着的排序，上限 `PICK_MAX = 300`，超限给一行"还有 N 个没列出，用筛选"。

第二轮（2026-11-29，定时任务的测试轮）：E2E 加了 D 段 22 条——空名字 / 组内名非法字符的表单校验；第二个组与第一个组并存（同一个人的组内名可以和别的组重名；gamma 在 tmp-group 里 `peers_list` 只看到自己、给 alpha 发被拒"没有叫 alpha 的成员"，alpha 的花名册里没有 gamma）；删除协作组要先过确认框（取消 → 列表不变；确认 → 被移出的会话收到"已移出"气泡、`peers_list` 回到"不在任何协作组里"、抽屉显示不在组内、标题栏按钮回到不带角标的「↔ 协作」）；删光后列表空提示回来；删除后重载，"已移出"通知在历史里仍是气泡不是用户消息。结果：同侧 92/92，`--wsl` 103/103。顺手补的两处健壮性：`collabNotifyNow` 里投递失败（回执非空或连接异常）时把指纹退回去，下次保存协作组还会补发这份配置（原先失败也记成"已告知"，成员就永远收不到更新）；面板列表页删除失败原先没有任何反馈，现在显示"删除失败：原因"（`collab-list-error`）。同轮全量回归 `_pw/regress_run.cjs --tag collab2` 32/33：唯一的 TIMEOUT 是 `verify-p3-permrules` 脚本自身的问题（日志 6/6 全 PASS，但放行权限后回合还在跑就 `app.close()`，撞上"有会话任务在运行"的退出确认框没退出），脚本改成关之前等空闲、按结果给退出码后单独复跑通过。

第三轮（2026-11-30，「全部打开 / 全部关闭」+ 侧栏「协作组」页）：E2E 加了 K 段 36 条（`--wsl` 下 37 条，多一个 WSL 成员）——侧栏四个页签；空状态（无搜索框、"0 个协作组"、按钮打开面板列表而不是表单）；面板建组后按钮是「全部打开（已开 1/N）」、成员圆点；点下去按钮禁用并显示「打开中…」；全部起来后按钮翻成「全部关闭」、提示是"已打开 N/N 个"；期间不切走当前选中的会话、面板不关；alpha 问花名册答"N 人在线"、每个成员 `idle`、没有 `offline`；侧栏组节点 / 计数 / 成员行（别名、标题、Windows / WSL 标记）/ 简介；点成员行切过去；折叠；空闲时「全部关闭」不弹确认框、全部停掉、选中的会话被取消选择、计数回到 0/N；状态筛选对协作组页也生效；从侧栏也能全部打开；有成员在运行时关闭要先过确认框（文案带"1 个会话正在运行"），取消都会话还活着，确认后全停；成员会话已不在列表里的组：灰掉的"找不到会话"行、按创建顺序排在后面、面板里成员划掉且按钮禁用；页签不持久化，重载后回到原来的页签；结束后协作组删干净。结果：同侧 131/131，`--wsl` 143/143。没有 E2E 覆盖、只过了类型和代码走读的：全部打开的失败路径（启动报错 / 30 秒没响应）、成员在终端里开着时的提示、终端模式的会话被后台拉起后再点进去跟着内置视图走、SSH 成员。期间注意到一个原有的限制：「添加会话」候选上限 300 且活着的优先，会话多的机器上刚停掉的会话会掉出列表，要用筛选框才找得到（脚本里给 `formAdd` 加了筛选参数绕开，产品没改）。同轮回归子集 `_pw/regress_run.cjs --tag collab3` 8/8（queue / multiturn / crosstalk / sidechat_statusbar / bgtasks / p2c / crud / wsl_builtin）。

发布 0.2.6 后用户反馈的两处（同日）：第四个页签被右边遮住一点——样式表后面还有一条给聊天区页签用的通用 `.tab`（内边距 `5px 8px 5px 12px`），同样套在侧栏页签上，四个页签合计比 280px 的侧栏宽 11px（三个时刚好没超）；加了一条 `.sidebar .tab { padding: 5px 4px; justify-content: center }` 收回来（实测最右页签到 271px）。协作说明占地方——侧栏组节点不再画说明那一行，改成组头的悬停提示。E2E 相应改了 K16，加了 K2b（四个页签的文字都在侧栏内、页签行不溢出）。

### 回合状态与入站气泡的收尾（E2E 修出来的三个 bug）

**忙闲跟 `status` 走，不跟"谁发的消息"走。** 通知 / 中继是 cc2desk 从主进程推进泵的，渲染层的"忙"原本只在用户自己发送时置位 → 目标会话被通知唤醒、跑了整整一个回合，界面却一直是空闲（亮不出"停止"，下一轮消息排在空闲态）。现在渲染层收到 `status/running | waiting-permission` 一律置忙，`stopped | idle` 置闲并清流式气泡；视图级状态切换入口重 derive（同 `view-global-state-redesign`）。

**回合结束但 CLI 那边还排着消息：保持 running**（`src/main/pure/stream.ts` 尾部，本地 `claude.ts` 与 `daemon` 共用）。一条消息在回合进行中被推进泵，SDK 立刻转给 CLI，CLI 自己排队（jsonl `queue-operation enqueue`），之后两种去向，泵 / SDK 流上都看不出来：

- a) 回合收尾前被 CLI 吸收：下一次 API 请求里塞一句 "The user sent a new message while you were working"，jsonl 记 `queue-operation remove reason=absorbed_mid_turn`，**流上没有任何消息**；
- b) 一直排到回合结束：`result` 之后 CLI 拿它开新回合，流上回放一条 `user` 提示（jsonl `dequeue` + `user`）。

`result` 到达时泵队列早已是空的，只能自己数：`noteQueued` 在 push 时记下正文（按内容匹配，不按个数——本回合那条提示自己的 `user` 回放会比中途推进去的先到）；流上出现同一正文的 `user` 提示 = b，`onPromptStarted` 销掉；`result` 时若还有记着的 → `holdIfQueued` 保持 running，同时读一次 jsonl 尾部把 a) 的销掉，销空立刻按 idle 收尾，否则等那条 `user`（最多 10s，被中断丢掉等不会卡成永久忙）。

**非选中会话的入站气泡先攒着。** 渲染层的事件处理有选中守卫（非当前会话的事件直接丢），别的会话的输出靠切过去时 `readHistory` 重读。但 CLI 写 jsonl 有延迟：通知推进去 ~100ms 内切过去，文件里还没那一行 → 气泡永久丢失（E2E M1 偶发失败的根因）。现在守卫丢事件前把 `kind === 'user' && peerFrom` 的 cc2desk 侧气泡存进 `peerBacklogRef`（每会话最多 50 条），`openSession` 读完历史后按（来源 + 正文前 80 字）去重补到列表尾。

### 已知限制 / 没做

- **新建会话的 id 启动前未知** → 新会话被加进组时只能走注入通知，没有系统提示那一份；下次续接才进系统提示。实际效果一致（模型两种情况都能答出组和职责），只是位置不同。
- 改组通知是注入的 user 消息，模型会看到一个回合；空闲成员可能回一句"收到"。
- 目标忙时：CLI 在两次工具调用之间读到中继（可能被"吸收"进当前回合，流上不单独出现，jsonl 里能看到 `absorbed_mid_turn`），或排到回合结束再开新回合；两种情况 cc2desk 都保持"忙"直到 CLI 真正空闲。
- SSH 侧代码路径和 WSL 相同，没有 SSH 主机可测，未实测。
- 原生 `SendMessage` / `ListAgents` 仍能跨组联系同侧会话（那是 CLI 自己的能力，cc2desk 不拦）；系统提示里要求成员不要这么做。
