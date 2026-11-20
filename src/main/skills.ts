// P3 技能浏览器：扫描 <cwd>/.claude/skills + ~/.claude/skills 下的 SKILL.md，
// 解析 frontmatter（name/description），列可用技能（含全文）。
// 纯 node（fs/os/path），不依赖 electron → 可在 tsx 里单测。
// 同名技能项目级优先（覆盖用户级），对齐 listCommands 的语义。
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import type { SkillInfo } from '../shared/types'

// 解析 SKILL.md 的 YAML frontmatter（--- 包裹的 name/description 等）。
// 只取 name / description 两个标量字段（够用即可，不引 YAML 库）；无 frontmatter → 空对象。
export function parseSkillFrontmatter(text: string): { name?: string; description?: string } {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!m) return {}
  const out: { name?: string; description?: string } = {}
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/)
    if (!kv) continue
    const key = kv[1]
    let val = kv[2].trim()
    // 去成对引号
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (key === 'name' && val) out.name = val
    else if (key === 'description' && val) out.description = val
  }
  return out
}

// 列技能：项目级 <cwd>/.claude/skills/<name>/SKILL.md + 用户级 <home>/.claude/skills/<name>/SKILL.md。
// 两级合并去重（同名以项目级优先）。返回 SkillInfo[]（含全文），按 name 排序。
// homeDir 可注入（默认 os.homedir()）→ 纯 node 单测能控制用户级目录。
export async function listSkills(cwd: string, homeDir: string = os.homedir()): Promise<SkillInfo[]> {
  const dirs: { dir: string; source: 'project' | 'user' }[] = [
    { dir: path.join(cwd, '.claude', 'skills'), source: 'project' },
    { dir: path.join(homeDir, '.claude', 'skills'), source: 'user' }
  ]
  const byName = new Map<string, SkillInfo>()
  // 用户级先放（后写覆盖），项目级后放（覆盖用户级）→ 同名项目级优先
  for (const { dir, source } of [dirs[1]!, dirs[0]!]) {
    let entries: string[]
    try {
      entries = await fs.readdir(dir)
    } catch {
      continue
    }
    for (const name of entries) {
      const skillFile = path.join(dir, name, 'SKILL.md')
      let text: string
      try {
        text = await fs.readFile(skillFile, 'utf8')
      } catch {
        continue // 不是技能目录（无 SKILL.md）
      }
      const fm = parseSkillFrontmatter(text)
      const info: SkillInfo = {
        name: fm.name || name,
        description: fm.description || '',
        source,
        path: skillFile,
        content: text
      }
      byName.set(info.name, info)
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}
