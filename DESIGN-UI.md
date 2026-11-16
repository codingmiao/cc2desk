# cc2desk — UI / 交互设计（借鉴 deepseek-harness）

> 目标：把 deepseek-harness 桌面端**好看、好用的交互与视觉**搬过来，但我们是 **claude code CLI 的薄 UI**，不是完整 agent。
> 原则：**抄"交互模式"和"视觉语言"，不抄"架构"**（Cordis / slots / DI / 50 个包那套一概不要）。
> 顺带把已知的 3 个体验问题一起修掉（见 §9）。
>
> 参考源码（都在 `_local/deepseek-harness-master/packages/client/` 下，可点开核对）：
> - 工具卡片：`ui-tool/src/client/tool/components/ToolRow.tsx`、`toolviews/GenericToolCard.tsx`、`components/ToolDetails.tsx`
> - Markdown：`ui-primitives/src/markdown/MarkdownText.tsx`、`render.tsx`
> - 权限卡片：`ui-approval/src/client/ApprovalCard.tsx`
> - 输入框：`ui-conversation/src/client/input/editor/DraftEditor.tsx`
> - 主题 token：`ui-theme/src/styles/base.css`、`shiki.css`
> - 会话操作：`ui-workspace/src/client/session-actions/`（SessionMenu / RenameSession / PinSession / ArchiveSession）
> - 轨迹视图：`ui-trajectory/src/client/TrajectoryView.tsx`

---

## 0. 一句话

harness 之所以"像 Claude Code 而不是普通聊天机器人"，靠的是**工具卡片**（可折叠行 + 状态配色 + 按工具类型专用渲染）和**文件可点击**。这两样是灵魂，其余（主题 token、权限卡片、会话菜单、输入框）是配套。我们全都要，但用**最薄的实现**（普通 React + props + CSS，不上任何框架级机制）。

---

## 1. 借鉴总览（抄什么 / 砍什么）

| harness 特性 | 抄？ | 说明 |
|---|---|---|
| 工具卡片（折叠行 + 状态机 + 专用结果渲染） | ✅ 核心 | 见 §3，签名元素 |
| 文件路径可点击 → 打开查看器 | ✅ 核心 | 见 §4，修 issue #3 |
| GFM 表格 / 代码块高亮 / 复制按钮 | ✅ | 见 §4，修 issue #1 |
| 权限内联卡片（拒绝/允许/始终允许 + 键盘） | ✅ Phase 2 | 见 §5 |
| 主题 token 体系（语义别名 + 圆角刻度 + 动效曲线 + shiki 配色） | ✅ | 见 §2 |
| 会话行右键菜单（重命名/置顶/归档/删除）+ 双击重命名 | ✅ | 见 §6 |
| 输入框（发送/停止、phase 占位符、`/` 命令、`@` 文件 mention） | ✅ 部分 | 见 §7/§7.1；`/` 补全 Phase 1.5，`@` mention Phase 2 |
| 运行中 shimmer / "思考中"动效 | ✅ | 见 §3.4 |
| **Cordis slots / DI / 模块图 / store 引擎** | ❌ 砍 | 我们是小应用，普通 React + props 就够 |
| **Lexical 富文本输入框** | ❌ 砍 | 太重；textarea + 少量 chip 足够 |
| **增量流式 Markdown 解析器（冻结块）** | ❌ 砍 | 我们直接重渲染即可，长会话再优化 |
| KaTeX 数学 / 脚注 | ❌ 砍 | Claude 很少产出，低优先级 |
| 轨迹表视图（TrajectoryView） | ⏳ Phase 3 | 可选，先不做 |
| i18n 本地化字典 | ❌ 砍 | 只做中文，文案硬编码 |
| 图片画廊 / web 块 / auto-review / compaction / quota | ❌ 砍 | deepseek 专属 agent 功能，CLI 用不上 |
| 50 包 monorepo 拆分 | ❌ 砍 | 我们是一个 app |

---

## 2. 视觉语言（design tokens）

harness 用 `--dsw-*` 语义 token（浅色在 `:root`，深色在 `body[data-ds-dark-theme]`），组件只消费语义别名、不写死颜色。我们照搬**这套结构**，但**具体色值用我们自己的**（GitHub dark 底 + Claude 暖橙），因为 harness 的色值在上游 deepsuite 里、本仓库看不到。

### 2.1 token 命名（`--c2d-*`）

```css
:root {
  /* 表面 */
  --c2d-bg:            #0d1117;   /* 主背景 */
  --c2d-bg-panel:      #161b22;   /* 侧栏/头部 */
  --c2d-bg-elev:       #1c2128;   /* 卡片/输入框 */
  --c2d-bg-hover:      #21262d;
  --c2d-bg-code:       #010409;   /* 代码块底 */
  /* 边框 */
  --c2d-border:        #30363d;
  --c2d-border-strong: #484f58;
  /* 文本 */
  --c2d-text:          #e6edf3;
  --c2d-text-dim:      #8b949e;
  --c2d-text-faint:    #6e7681;
  /* 强调（Claude 暖橙）*/
  --c2d-accent:        #d29922;
  --c2d-accent-soft:   rgba(210,153,34,.15);
  /* 语义状态 */
  --c2d-ok:            #3fb950;
  --c2d-err:           #f85149;
  --c2d-warn:          #d29922;
  --c2d-info:          #58a6ff;
  /* 圆角刻度（抄 harness base.css）*/
  --c2d-radius-xs: 4px;
  --c2d-radius-sm: 8px;
  --c2d-radius-md: 12px;
  --c2d-radius-lg: 16px;
  /* 动效（抄 harness）*/
  --c2d-ease:          cubic-bezier(.4,0,.2,1);
  --c2d-dur-fast:      .1s;
  --c2d-dur:           .2s;
  --c2d-dur-slow:      .3s;
  /* 字体栈（抄 harness，含 CJK 回退）*/
  --c2d-font-sans: -apple-system,'Segoe UI','PingFang SC','Microsoft YaHei',Inter,system-ui,sans-serif;
  --c2d-font-mono: 'JetBrains Mono','Fira Code','Cascadia Code',Consolas,'Microsoft YaHei',monospace;
}
```

> 现有 `styles.css` 的 `:root` 变量**重命名**成 `--c2d-*` 并补齐上面缺的（状态色、圆角刻度、动效曲线）。组件里把 `var(--bg)` 之类全换成 `var(--c2d-bg)`。

### 2.2 代码高亮（shiki 深色配色，直接抄 `shiki.css` 的 `body[data-ds-dark-theme]` 段）

```css
--c2d-code-fg:   #adb5bd;  /* 实际用 --c2d-text */
--c2d-code-const:  #4dabf7;
--c2d-code-string: #69db7c;
--c2d-code-comment:#adb5bd;
--c2d-code-keyword:#faa2c1;
--c2d-code-param:  #ffa94d;
--c2d-code-fn:     #b197fc;
--c2d-code-punct:  #ced4da;
--c2d-code-link:   #74c0fc;
```

高亮库用 **shiki**（harness 同款，输出 CSS 变量，和上面 token 天然对齐）。比现在 react-markdown 的裸 `<pre>` 强很多。

---

## 3. 工具卡片（签名元素）

这是"像 Claude Code"的关键。抄 `ToolRow.tsx` 的**交互**，用我们的数据模型实现。

### 3.1 结构：可折叠行（DisclosureRow）

每个工具调用 = 一行，**默认折叠**，点行展开。

```
折叠态（一行，始终可见）：
  [图标] 工具名   一行摘要（可点击的文件路径）        [状态]
  🔧  Bash     npm test                              ✓
  📖  Read     src/foo.ts:12                         ✓
  ✏️  Edit     src/foo.ts   +3 −1                    ✓
  🔍  Grep     pattern: foo                          12 处

展开态（点行后，懒挂载）：
  ┌─────────────────────────────────────────────┐
  │ 输入  { 格式化后的 args }                      │
  │ ─────────────────────────────────────────── │
  │ 输出  { 结果，按工具类型专用渲染 }              │
  └─────────────────────────────────────────────┘
```

- **折叠态永远可见**（不是"消失"）——直接回应 issue #2："执行完只能看到最后回复"。工具步骤作为**始终可见的折叠行**列在助手回合下，扫一眼就知道跑了哪些工具、成没成功；要点开看细节就展开。
- 展开体**懒挂载**（`open` 才渲染），长输出不拖慢滚动。

### 3.2 状态机（抄 `ToolRowState`）

| state | 视觉 | 何时 |
|---|---|---|
| `preparing` | 图标 + 标题，无摘要 | 刚发起、还没参数 |
| `running` | 摘要带 **shimmer** 微光 + 转圈 | 工具执行中 |
| `ok` | 绿勾 `✓` | 成功 |
| `error` | 红 `✗` + 首行错误 | 失败 |
| `stopped` | 灰 `⏹` | 被用户停 |

状态色用 `--c2d-ok / --c2d-err / --c2d-warn`。

### 3.3 按工具类型专用渲染（抄 `GenericToolCard` 的 variant 分发）

不同工具展开后**不是**一律 `JSON.stringify`，而是各给一个好看的渲染：

| 工具 | variant 图标 | 折叠摘要 | 展开渲染 |
|---|---|---|---|
| `Bash` | 🔧 | `$ <command>` | **终端块**：命令 + 输出，**退出码徽章**（`exit 0` 绿 / `exit 1` 红） |
| `Read` | 📖 | `file_path:line`（可点击） | 文件内容（限 N 行，"显示更多"） |
| `Write`/`Edit` | ✏️ | `file_path` + **`+N −M` 差异计数** | **Diff 块**：before/after 红绿高亮 |
| `Grep`/`Glob` | 🔍 | `pattern` + 命中数 | 命中列表 |
| 其它 | ✨ | 首行 args | 格式化 args + 输出 |

- **`+N −M` 差异计数**直接显示在折叠摘要里（抄 harness 的 `diffTotals`），一眼看出改了多少行。
- 摘要里的**文件路径是可点击链接**（见 §4.2），点它 = 在右侧查看器打开该文件（带行号）。
- 长输出**截断**（`maxLines`），底部"显示更多"——对应 DESIGN.md §11 的"工具输出超长"风险。

### 3.4 运行中动效

- 摘要文字 **shimmer**（微光扫过）表示"进行中"（抄 `TextShimmer`）。
- 等待首 token 时，助手回合顶部一个"思考中"三点动效。
- 工具行**滑入**（`--c2d-dur` + `--c2d-ease`）。

> 实现：`shimmer` 用 CSS `background: linear-gradient(...)` + `@keyframes` 即可，不用引库。

---

## 4. Markdown 渲染

抄 `MarkdownText.tsx` 的**能力**，用 **react-markdown + 插件**实现（不重写 mdast 管线）。

### 4.1 修 issue #1：表格

react-markdown v9 **默认不渲染 GFM 表格**，必须挂 `remark-gfm`。

```tsx
import remarkGfm from 'remark-gfm'
<ReactMarkdown remarkPlugins={[remarkGfm]} components={{ code: CodeBlock, a: FileLink }}>
  {text}
</ReactMarkdown>
```

- 表格样式：`border-collapse`，宽表横向滚动、窄表撑满（抄 `render.tsx` 的 `md-table-wide` 思路）。

### 4.2 修 issue #3：文件路径可点击

harness 在**两个地方**让文件可点，我们都做：

1. **工具卡片摘要**里的路径（§3.3）——`Read`/`Edit` 等单文件工具，摘要本身就是链接。
2. **Markdown 行内 code**：如果 `` `src/foo.ts` `` 这种行内代码**解析成一个真实存在的文件**，就渲染成可点击链接（抄 `render.tsx` 的 `fileMentions`）。

点击行为统一走一个回调：

```ts
onOpenFile(path: string, line?: number)  // → 右侧 Monaco 查看器打开，定位到 line
```

- 解析规则：相对路径按会话 `cwd` 拼；支持 `#L24` / `:24` 行号后缀（抄 harness 的 URL 分类）。
- **Phase 1 无查看器**：点击先 no-op 或 toast"文件查看器 Phase 2 上线"；Phase 2 接上 Monaco。

### 4.3 代码块

- **shiki** 高亮（§2.2 配色）+ **语言标签** + **复制按钮**（复制后变"已复制"）。
- 流式中代码块**增量高亮**（fence 增长时只重染追加部分）——简化版：直接重染，长会话再优化。

### 4.4 安全

- **raw HTML 不渲染**（`rehype-raw` 不挂，或 `omitHtml`）——抄 harness"raw HTML never renders"。
- 外链只放行 `http(s)`，禁 `javascript:` 等。

### 4.5 流式（简化）

harness 用增量解析器冻结已定型块。我们**先不做**：直接对累积文本重渲染。长会话（几百条）出现卡顿再上"冻结块"优化（记入 Phase 3）。

---

## 5. 权限卡片（Phase 2，抄 `ApprovalCard.tsx`）

DESIGN.md §7 已定"内联卡片非 modal"。harness 的具体交互，照搬：

```
┌─────────────────────────────────────────────┐
│ ● 等待你的决定                                 │  ← StateDot（等待=黄，已答=灰）
│  🔧 Bash 需要你的许可                          │
│  $ npm test                                   │  ← detail：命令 / diff
│  [ 拒绝 ]        [ 允许一次 ]  [ 始终允许 ]     │
└─────────────────────────────────────────────┘
```

- **三按钮**：`拒绝`（outline）/ `允许一次`（primary）/ `始终允许`（primary，可选）。
- **键盘**：`Enter` = 允许，`Esc` = 拒绝（带 IME 组合守卫，中文输入不误触）。
- **answered 态**：点完按钮禁用、防重复提交（`canAnswer()` 守卫）。
- 出现时**流暂停**（CLI 本就在等），答完恢复。
- 顶部**权限模式**下拉（`--permission-mode`）：默认询问 / 接受编辑 / 计划(只读) / 跳过询问。
- `control_request`/`control_response` 精确字段 → Phase 2 实测钉死（DESIGN.md §13.6）。

---

## 6. 会话列表（左侧，抄 `ui-workspace/session-actions`）

现有两级树（host → workspace → session）保留，补交互：

- **会话行**：`live dot`（绿=活跃，带光晕）+ 标题 + 时间。远程会话保留"远程"徽标。
- **右键菜单**（`SessionMenu`）：重命名 / 置顶 / 归档 / 删除。
  - **重命名**：弹小对话框（抄 `RenameSession`：草稿 + 提交中 + 错误态 + IME 守卫）。**双击标题**也能触发重命名。
  - **置顶**：置顶的会话排最上。
  - **归档/删除**：删除 = 删 jsonl（二次确认）。
- **新建会话**：保留现有"+ 新建会话"弹窗。
- 菜单用轻量自研（绝对定位 div + 点击外部关闭），不引组件库。

> 数据层：重命名/置顶/归档需要**写回**（jsonl 无这些字段）。方案：在 `~/.claude/projects/<ws>/` 旁存一个 `.cc2desk-meta.json`（`{sessionId: {pinned, archived, titleOverride}}`），不污染 claude 自己的 jsonl。

---

## 7. 输入框（composer，抄 `DraftEditor` + `ui-input-trigger` 的交互，不上 Lexical）

保留现有 `textarea`，补：

- **发送 / 停止**：运行中按钮变"⏹ 停止"（调 `stopSession`），空闲是"发送"。
- **phase 占位符**：按状态变文案（空闲"输入消息…" / 运行中"正在生成，可点停止…" / 只读"远程会话仅可查看"）。
- **快捷键**：`Enter` 发送、`Shift+Enter` 换行（已有）。
- **`/` 命令 + `@` 文件 mention 触发菜单**（见 §7.1，抄 `ui-input-trigger`）。
- 只读（远程）会话：禁用 + 提示（已有）。

### 7.1 触发菜单（`/` 命令、`@` 文件）

抄 `ui-input-trigger` 的**检测 + 菜单**交互（`core/detect.ts` + `core/menu.ts`），用普通 React 实现。

**触发检测**（`detectTrigger` 的规则，照搬）：
- 从光标**向前**扫，找"活的"触发字符 `/` 或 `@`。
- **词边界规则**：触发符只在**行首 / 空白后 / 标点之后**才激活；前面是字母数字下划线则不激活。
- **URL 豁免**：`/` 在 URL 里不激活（`https:/…` 的 scheme 斜杠、`//` 的第二个斜杠都判死）——避免 `https://x` 误弹菜单。
- `query` = 触发符到光标之间的文本（用户已敲的过滤词）；`position` = `leading`（行首）/ `inline`（句中）。
- 光标离开触发 token（敲了空白 / 删掉触发符）→ 菜单关闭。

**菜单**（`menu.ts` 的交互，照搬）：
- 弹在输入框**上方**（向上展开，不挡输入）。
- **分组**：`/` 一组（命令）、`@` 一组（文件）。
- **stale-while-revalidate**：query 变化时**保留旧结果在屏**，新结果就绪再替换（文件列表异步拉取时不闪空）。
- **全空自动关**：所有分组都 ready 且 0 项 → 自动关菜单。
- **键盘**：`↑↓` 移动高亮、`Enter` 选中、`Esc` 关闭、`Tab` 也可选中。
- 鼠标：hover 高亮、点击选中。

**两个触发源**：

| 触发符 | 数据源 | 选中后 | 用途 |
|---|---|---|---|
| `/` | **Claude Code 斜杠命令**列表（内置 + 项目 `.claude/commands/`） | 把 `/xxx` 填进输入框（光标移到末尾），用户可继续补参再发送 | 补全命令，如 `/compact`、`/clear`、`/review` |
| `@` | **cwd 下的文件**（走 IO 适配器列目录，按 `query` 过滤，限 N 条） | 插入 `@相对路径`（渲染成 chip，可删） | 引用文件，claude 原生支持 `@file` 读取 |

- **`/` 命令列表来源**：内置命令硬编码一份（`/help` `/clear` `/compact` `/review` `/init` …）；项目自定义命令扫 `<cwd>/.claude/commands/*.md` 的文件名。选中后**不直接发送**，只补全到输入框（命令常带参数，让用户自己敲完再发）。
- **`@` 文件列表**：新增 IPC `files:complete(cwd, query)` → 主进程按 host 的 IO 适配器列目录、过滤、返回相对路径（限 50 条）。远程（WSL/SSH）会话 Phase 1 只读，不弹 `@` 菜单。
- **chip 渲染**：`@src/foo.ts` 在输入框里显示成带底色的 chip（可点删除）。发送时序列化成 `@src/foo.ts` 文本喂给 claude（claude 自己解析 `@` 引用）。
- **实现**：textarea 之上叠一个绝对定位的菜单 div；检测逻辑是纯函数（抄 `detect.ts`），菜单状态机抄 `menu.ts` 的 reduce。不引 Lexical。

> 分期：`/` 命令补全**便宜且高价值**，放 **Phase 1.5**；`@` 文件 mention 依赖文件列目录 IPC，放 **Phase 2**（和文件查看器一起做）。

---

## 8. 布局

保留现有三栏（左树 / 中对话 / 右查看器），补：

- **可拖拽分隔**：左、右栏宽度可调（mousedown 拖分隔条，记到 localStorage）。
- **右栏可折叠**：查看器一个按钮收起/展开（Phase 2 有内容后才有意义）。
- **顶部标题栏**：logo + 当前 cwd + 权限模式下拉（Phase 2）+ 新建/刷新。
- 中栏对话区**只挂当前会话**（切走销毁 React 树，jsonl 是真相源）——DESIGN.md §10 已定。

---

## 9. 三个已知问题的修复映射

| # | 问题 | 根因 | 修复 | 章节 |
|---|---|---|---|---|
| 1 | 表格渲染错误 | react-markdown v9 无 `remark-gfm` | 挂 `remark-gfm` 插件 + 表格样式 | §4.1 |
| 2 | 执行完只见最后回复 | 工具步骤被折叠/淹没，视觉层级弱 | 工具步骤做成**始终可见的折叠行**（图标+名+摘要+状态），可展开看细节 | §3 |
| 3 | 目录/文件不可点 | 无 file-mention 机制 | 工具摘要路径 + Markdown 行内 code 均可点 → `onOpenFile` 打开查看器 | §4.2 |

> issue #2 数据已确认在（`readHistory` 与实时流都带 tool 步骤），是**渲染/层级**问题，不是丢数据。

---

## 10. 砍掉的东西（deepseek 专属，明确不做）

- **Cordis slots / DI / 模块图 / store 引擎**：我们是单 app，普通 React + props + 少量 context 足够。
- **Lexical 富文本输入框**：textarea + 少量 chip 足够，不上富文本引擎。
- **增量流式 Markdown 解析器**：先直接重渲染，长会话再优化。
- **KaTeX / 脚注 / 图片画廊 / web 块**：CLI 场景用不上。
- **轨迹表视图（TrajectoryView）**：Phase 3 可选，先不做。
- **i18n 本地化字典**：只做中文，文案硬编码。
- **auto-review / compaction / quota 卡片**：deepseek agent 专属。
- **50 包 monorepo**：我们是一个 app，`src/{main,renderer,shared}` 三块。

---

## 11. 分阶段落地

**Phase 1.5（现在，纯前端，不碰协议）**
1. 主题 token 重命名 + 补齐（§2）
2. 工具卡片：折叠行 + 状态机 + 按类型专用渲染 + 差异计数 + 退出码徽章（§3）
3. Markdown：`remark-gfm`（表格）+ shiki 代码块 + 复制按钮（§4.1/4.3）
4. 文件可点击：`onOpenFile` 回调 + 工具摘要/行内 code 链接（Phase 1 点击 toast 提示，Phase 2 接查看器）（§4.2）
5. 输入框：发送/停止按钮 + phase 占位符 + **`/` 命令补全菜单**（§7/§7.1）

**Phase 2**
6. 权限内联卡片 + 权限模式下拉（§5）
7. 文件查看器（Monaco 可编辑 + 陈旧检测）+ `onOpenFile` 真正接上 + **`@` 文件 mention 菜单**（`files:complete` IPC）（§4.2/§7.1/§8）
8. 会话右键菜单（重命名/置顶/归档/删除）+ `.cc2desk-meta.json`（§6）
9. WSL 会话驱动

**Phase 3**
10. 轨迹视图、流式冻结块优化、动画打磨、多会话、SSH
11. `/` 命令菜单的内置命令改为动态发现（现在 `ChatView.tsx` 的 `BUILTIN_COMMANDS` 是写死的 12 个：help/clear/compact/review/init/config/model/cost/doctor/memory/permissions/status；项目命令 `.claude/commands/*.md` 已是动态加载。后续可跑 `claude --help` 或读 CLI 命令注册表自动发现，免手动维护）

---

## 12. 待你确认的点

1. **工具步骤默认折叠**（§3.1）——你之前说"折叠但能展开"，我按**默认折叠、始终可见一行**做，对吗？还是希望**默认展开**？
2. **文件可点击**在 Phase 1 无查看器时，点击行为：(a) toast 提示"Phase 2 上线"，还是 (b) 直接 no-op？
3. **主题色**：保留现在的 GitHub dark + Claude 暖橙，还是想换（比如更冷的青/蓝强调色）？
4. **会话重命名/置顶/归档**要写 `.cc2desk-meta.json`（不碰 claude 的 jsonl）——这个方案 OK 吗？
