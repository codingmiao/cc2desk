// "总是允许"跨重启持久化：纯 node（fs/path），可单测。
//
// 背景：内置模式的"总是允许"（canUseTool 回传 updatedPermissions）只更新**本会话进程内**
// 的权限规则，进程一关就没了。本模块把 SDK 给的 suggestions 抽出来，合并写进
// <cwd>/.claude/settings.local.json（项目级、gitignore，最安全的落点）——下次起 claude 时
// 已生效，同类调用不再弹卡。
//
// SDK 的"总是允许"建议有两种形态（PermissionUpdate[]）：
//   1. addRules / replaceRules（behavior=allow）→ 细粒度工具规则，如 Bash(git status)
//      → 落 permissions.allow
//   2. setMode（如 acceptEdits）→ 对文件编辑类工具（Write/Edit），SDK 给的"总是允许"
//      就是切到 acceptEdits 模式（没有细粒度规则）→ 落 permissions.defaultMode
// 两种都持久化，才覆盖"总是允许"的全部真实形态（否则 Write 的总是允许落不了盘）。
//
// 为什么落 settings.local.json 而非用户级 settings.json：
//   - 项目级、随项目走，不污染全局（DESIGN-DETAIL §6 标"谨慎"）；
//   - .claude/settings.local.json 是 Claude Code 默认 gitignore 的本地配置，
//     不会把"我允许了 X"提交进仓库。
import { promises as fs } from 'fs'
import path from 'path'

// SDK 的 PermissionUpdate 结构（只取我们关心的字段，避免依赖 SDK 类型）。
type Suggestion = {
  type?: string
  rules?: { toolName?: string; ruleContent?: string }[]
  behavior?: string
  mode?: string
}

export type AllowRule = { toolName: string; ruleContent?: string }

// 合法的权限模式（setMode 落 defaultMode 时校验，挡掉未知值）。
const VALID_MODES = new Set(['default', 'acceptEdits', 'plan', 'bypassPermissions'])

// 从 suggestions（PermissionUpdate[]）里抽出"允许"的细粒度规则。
// 只认 addRules / replaceRules 且 behavior 不是 deny/ask 的（权限卡的 suggestions 本就是"如何允许"，
// 这里再挡一道 deny/ask，避免误把拒绝规则写进 allow）。
export function extractAllowRules(suggestions: unknown): AllowRule[] {
  if (!Array.isArray(suggestions)) return []
  const out: AllowRule[] = []
  for (const s of suggestions) {
    if (!s || typeof s !== 'object') continue
    const o = s as Suggestion
    if (o.type !== 'addRules' && o.type !== 'replaceRules') continue
    if (o.behavior === 'deny' || o.behavior === 'ask') continue
    if (!Array.isArray(o.rules)) continue
    for (const r of o.rules) {
      if (!r || typeof r !== 'object') continue
      const toolName = typeof r.toolName === 'string' ? r.toolName : ''
      if (!toolName) continue
      const ruleContent = typeof r.ruleContent === 'string' && r.ruleContent ? r.ruleContent : undefined
      out.push(ruleContent ? { toolName, ruleContent } : { toolName })
    }
  }
  return out
}

// 从 suggestions 里抽出 setMode 的 mode（"总是允许"对文件编辑类工具给的是 acceptEdits）。
// 只认合法模式值；未知/缺失 → undefined（不落盘）。
export function extractMode(suggestions: unknown): string | undefined {
  if (!Array.isArray(suggestions)) return undefined
  for (const s of suggestions) {
    if (!s || typeof s !== 'object') continue
    const o = s as Suggestion
    if (o.type === 'setMode' && typeof o.mode === 'string' && VALID_MODES.has(o.mode)) return o.mode
  }
  return undefined
}

// 规则 → settings.local.json 的 permissions.allow 元素格式：
//   有 ruleContent → "Bash(git status)"；无 → "Bash"。
export function formatRule(rule: AllowRule): string {
  return rule.ruleContent ? `${rule.toolName}(${rule.ruleContent})` : rule.toolName
}

// 把新规则合并进现有 allow 列表（去重，保留原顺序）。
export function mergeAllowRules(existing: string[], rules: AllowRule[]): string[] {
  const out = [...existing]
  const seen = new Set(out)
  for (const r of rules) {
    const s = formatRule(r)
    if (!seen.has(s)) {
      seen.add(s)
      out.push(s)
    }
  }
  return out
}

// 读 <cwd>/.claude/settings.local.json 的 permissions.allow（不存在/损坏 → []）。
export async function readAllowRules(cwd: string): Promise<string[]> {
  try {
    const text = await fs.readFile(path.join(cwd, '.claude', 'settings.local.json'), 'utf8')
    const obj = JSON.parse(text)
    const allow = obj?.permissions?.allow
    return Array.isArray(allow) ? allow.filter((x: unknown) => typeof x === 'string') : []
  } catch {
    return []
  }
}

// 读 <cwd>/.claude/settings.local.json 的 permissions.defaultMode（不存在/损坏 → undefined）。
export async function readDefaultMode(cwd: string): Promise<string | undefined> {
  try {
    const text = await fs.readFile(path.join(cwd, '.claude', 'settings.local.json'), 'utf8')
    const obj = JSON.parse(text)
    const m = obj?.permissions?.defaultMode
    return typeof m === 'string' ? m : undefined
  } catch {
    return undefined
  }
}

// 内部：读现有 settings.local.json 对象（不存在/损坏 → {}）。
async function readSettingsObj(file: string): Promise<Record<string, unknown>> {
  try {
    const text = await fs.readFile(file, 'utf8')
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    // 不存在或坏 JSON → 空对象
  }
  return {}
}

// 把细粒度规则持久化到 permissions.allow（合并去重）。保留文件里其它字段。
// 返回写入后的 allow 列表。
export async function persistAllowRules(cwd: string, rules: AllowRule[]): Promise<string[]> {
  const file = path.join(cwd, '.claude', 'settings.local.json')
  const obj = await readSettingsObj(file)
  const perms = (obj.permissions && typeof obj.permissions === 'object' && !Array.isArray(obj.permissions)
    ? obj.permissions
    : {}) as Record<string, unknown>
  const existing = Array.isArray(perms.allow) ? perms.allow.filter((x: unknown) => typeof x === 'string') : []
  const merged = mergeAllowRules(existing, rules)
  if (rules.length || existing.length) perms.allow = merged
  obj.permissions = perms
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(obj, null, 2) + '\n', 'utf8')
  return merged
}

// 把 suggestions（细粒度规则 + 可能的 setMode）持久化到 settings.local.json：
//   - addRules/replaceRules → permissions.allow（合并去重）
//   - setMode（合法值）→ permissions.defaultMode
// 保留文件里其它字段。返回写入后的 { allow, defaultMode }。
export async function persistSuggestions(
  cwd: string,
  suggestions: unknown
): Promise<{ allow: string[]; defaultMode?: string }> {
  const rules = extractAllowRules(suggestions)
  const mode = extractMode(suggestions)
  const file = path.join(cwd, '.claude', 'settings.local.json')
  const obj = await readSettingsObj(file)
  const perms = (obj.permissions && typeof obj.permissions === 'object' && !Array.isArray(obj.permissions)
    ? obj.permissions
    : {}) as Record<string, unknown>
  const existing = Array.isArray(perms.allow) ? perms.allow.filter((x: unknown) => typeof x === 'string') : []
  const merged = mergeAllowRules(existing, rules)
  if (rules.length || existing.length) perms.allow = merged
  if (mode) perms.defaultMode = mode
  obj.permissions = perms
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(obj, null, 2) + '\n', 'utf8')
  return { allow: merged, defaultMode: mode }
}
