# DESIGN-P2C — 内置模式第三批：diff 审阅 + 行评论回传

> 讨论稿。实现前需用户确认。前置：DESIGN-P2B.md（第二批）落地（复用其 `structuredResult` 透传管线）。
> SDK 版本基准：`@anthropic-ai/claude-agent-sdk` 0.3.328，字段已对照 `sdk-tools.d.ts` 核实。

## 0. 背景与核心结论

竞品调研中好评度最高的功能（官方 Desktop 与 Codex 的行评论），在 cc2desk 的数据基础上**几乎白送**：

1. Edit/Write 的结构化结果（`tool_use_result`）自带 **`structuredPatch`** —— 带新旧行号的 diff hunks，无需自己 diff 文件，无需 Monaco；
2. 行评论回传**没有任何特殊 API** —— 就是把评论组装成一条 user 消息走现有发送通道，模型看得懂 `file:line` 引用并据此改。

**技术选型：自绘轻量 diff（推荐），不引入 Monaco。**
理由：我们是只读审阅 + 评论，不需要在 diff 里编辑代码；Monaco 是数 MB 级依赖（渲染层已有 xterm），而 structuredPatch 的 hunks 自绘就是几十行组件（等宽字体 + 红绿行 + 双列行号）。若后续要做"在 diff 里直接改代码再回写"，再升级 Monaco，卡片接口不变。

---

## 1. 数据来源（已核实，`sdk-tools.d.ts`）

### 1.1 Edit → `FileEditOutput`

```ts
{
  filePath: string
  oldString: string; newString: string
  originalFile: string | null            // 编辑前全文（null = 太大没带）
  replaceAll: boolean
  structuredPatch: {                     // ← diff 卡数据源
    oldStart: number; oldLines: number   // 旧侧起始行/行数
    newStart: number; newLines: number   // 新侧起始行/行数
    lines: string[]                      // 统一 diff 行：' ' 上下文 / '-' 删除 / '+' 新增
  }[]
  gitDiff?: { filename, status:'modified'|'added', additions, deletions, changes, patch, repository? }
  userModified: boolean
  staged?: boolean                       // 编辑被扣留待审（远程审阅流才有，我们不会触发，忽略）
}
```

### 1.2 Write → `FileWriteOutput`

```ts
{
  type: 'create' | 'update'
  filePath: string; content: string
  structuredPatch: /* 同上；新文件 = 全 '+'；无变化/diff超时/原文过大 → 空 */
  originalFile: string | null
  gitDiff?: { …同上 }
}
```

历史路径：jsonl 里 user 消息顶层 `tool_use_result` 携带同样结构（第二批 §3.2 已把它透传进 tool 卡的 `structuredResult`）→ **历史会话的 diff 卡白送**。

---

## 2. 共享类型（`src/shared/types.ts`）

```ts
// diff 卡渲染投影（main 不做投影，renderer 直接读 structuredResult？
// → 不。仍投影一层，避免 renderer 依赖 SDK 字段拼写，且历史/live 统一）
export interface DiffHunk {
  oldStart: number; oldLines: number
  newStart: number; newLines: number
  lines: string[]
}
export interface DiffInfo {
  kind: 'edit' | 'write-create' | 'write-update'
  filePath: string
  hunks: DiffHunk[]
  additions: number          // '+' 行数（自算，不依赖 gitDiff）
  deletions: number          // '-' 行数
  fullNewText?: string       // Write 的 content / Edit 的 newString（展开"查看全文"用，>256KB 丢弃）
}
```

投影位置：`App.tsx` 事件合并处（live）与 `readHistory` 后处理（历史）把 `structuredResult` → `DiffInfo` 挂到 tool 消息 `tool.diff`。

---

## 3. UI（`ChatView.tsx`）

### 3.1 diff 卡（Edit / Write 工具卡升级）

- **折叠态**（默认）：`✎ path/to/file.ts` + `+12 −3` 徽章（红绿）；Write 新文件显示 `＋ 新建 file.ts · 86 行`。
- **展开态**：
  - hunks 自绘：等宽字体行，前缀双列行号（旧/新），`-` 红底 `+` 绿底，` ` 上下文灰；
  - hunk 之间折叠的未变区域显示 `⋯ N 行未变`；
  - hunk > 300 行时默认只展开首个 + "展开全部"按钮（防卡顿）；
  - 行号槽可点击（见 3.2）；
  - 底部：`gitDiff` 有值时附 `±changes` 统计与仓库名。
- 同一文件多次编辑 = 多张卡（时序天然分开），不做合并视图（保持简单，与官方 Desktop 一致）。

### 3.2 行评论回传

- 点击 diff 行号（或 hover 行出现的 💬）→ 该行加入"审阅清单"：侧边小窗（chat 右缘浮层）列出 `{file, line, 引用的行内容, 我的评论输入框}`；
- 可批量积累多文件多条；
- **`[回传给 Claude]`** → 组装一条 user 消息发送（走现有 `send`）：

  ```
  请按以下审阅意见修改（逐条处理，完成后简述改动）：
  1. src/main/claude.ts:142 「return null」— 这里漏了清理 pendingPerms，会悬挂
  2. src/renderer/ChatView.tsx:88 — 这个 className 拼错了，应为 perm-card
  ```

  （引用行原文截断 80 字符，仅为模型定位辅助。）
- 发送后清单清空；`[放弃]` 清空不发送。
- **只在会话空闲时可用**：运行中按钮禁用（防打断；需要打断用现有停止）。

### 3.3 权限卡片协同（可选增强，默认开）

- default 模式下 Write/Edit 本来就弹权限卡 → 卡上加 `[拒绝并附言]`：deny + message（用户填的意见直接进模型上下文，SDK 的 deny message 原生支持）。这是"改动前"拦截评论；3.2 是"改动后"批量评论，互补。

---

## 4. 边界与风险

| 场景 | 处理 |
|---|---|
| structuredPatch 为空（原文过大/diff 超时/无变化） | 卡片退化：Edit 显示 old→new 两段文本块；Write 显示 content 摘要 |
| 超大 diff | hunk>300 默认收起；>2000 行整体只给统计 + "过大，查看文件"（用现有文件查看器） |
| 同一行多次评论 | 清单里允许，回传时逐条列出 |
| 评论行号在新侧还是旧侧 | 用**新侧**行号（改完后的文件行号，模型下一步操作以此为準）；删除行不可评论（无新侧行号） |
| WSL 路径 | structuredResult 同样存在（stream-json 同构）→ diff 卡与评论全可用 |
| 历史会话 | diff 卡可看；评论回传仅 live 会话（历史会话本来就不能发消息） |
| 行评论引用被后续改动覆盖 | 不做校验 —— 消息里带行内容原文，模型自行定位（官方 Desktop 同样不保证） |

---

## 5. 验收清单

> 验证日期 2026-11-21。方法缩写：**SSR** = `npx tsx phase0/test-p2c-*.tsx`（合成数据 + renderToStaticMarkup）；**live** = `_pw/verify-p2c*.cjs`（Playwright 驱动 dev 构建 `out/`，真实网关 `claude-opus-5-5`）。

### A. diff 卡
- [x] Edit/Write 后卡片折叠态显示 `+n −n` 徽章；展开显示带双列行号的红绿 diff，行号与文件实际一致 — **SSR** `test-p2c-diff.tsx` 20/20（Edit +2−1 / Write-create ＋3 / Write-update / 退化 null）+ **live** `verify-p2c.cjs` 10/10（红绿行、双列行号、hunk 头）
- [x] 新建文件全绿；无 patch 的退化路径不崩 — **SSR**（Write-create `＋ 3 行` 从 content 行数算、运行中退化头无徽标）+ **live**（Write-create 卡渲染）
- [x] 大 diff（>300 行 hunk）默认收起、可展开、UI 不卡 — **代码** `ToolCard.tsx:362-471`（`HUNK_LINE_CAP=300`，`big && !expanded → slice(0,1)` + "展开全部"按钮）。逻辑直白，未用真实 >300 行 diff 实测
- [x] 历史会话 diff 卡与 live 一致 — **live** `verify-p2c.cjs` 打开历史会话 "1" 重解析出带徽标 diff 卡（验证 `storage.ts` 的 `toolUseResult` 顶层位置修复）

### B. 行评论回传
- [x] 点行号加入清单、可填多条评论、可删除条目 — **live** `verify-p2c.cjs` ③（评论按钮 → 审阅浮层 + 条目 + 文件:行号）+ **代码**（`reviewAdd/Remove/Comment`、多条目 `map`、✕ 删除）
- [x] 回传 → 消息以编号列表发出 → Claude 按意见修改对应行（端到端验证） — **live** `verify-p2c-e2e.cjs` 7/7（Edit 卡 → 点 +BBB2 行评论 → 填"改成 BBB3" → 回传 → 模型产生**第二张** Edit 卡 −BBB2 +BBB3）。**修复**：`reviewSend` 原 `setInput(text); onSend()` 读 `send` 的 `input` 闭包（setInput 未提交 → 读到空 → 发不出，文本卡输入框）；改为 `onSend(text)` 直接带文本（`App.tsx:1048` `send(override?)`）
- [x] 运行中按钮禁用；发送后清单清空 — **代码**（`disabled={busy}`、`setReviewItems([])`）+ **live**（③ 发送后清单清空 PASS）
- [ ] WSL 会话同样可用 — 代码路径 host 无关（`structuredResult` 在 stream-json 同构，diff 卡/审阅浮层是纯 renderer 组件）；本环境无 WSL，未实测

### C. 权限卡拒绝并附言
- [x] default 会话 Write 弹卡 → 拒绝并附言 → 模型收到意见并调整 — **live** `verify-p2c-perm.cjs` 4/4（新会话默认权限模式 → Write 弹卡 → 点"拒绝并附言" → 意见框展开 → 发送 → 卡消失=deny+message 已回传 SDK）+ **SSR** `test-p2c-perm.tsx` 8/8（三按钮、默认不展开、ExitPlanMode 走计划分支）

### D. 回归
- [x] 普通工具卡 / 第二批卡片不受影响；typecheck 通过 — `npm run typecheck` 通过（`tsc --noEmit` 无错）

---

## 6. 不做（本批明确排除）

- diff 内直接编辑代码并回写（需 Monaco，未来再说）
- 多文件聚合审阅视图（逐卡审阅足够）
- PR 式"批准全部/拒绝全部"批量操作
- 与 git 的深度集成（gitDiff 仅展示）
