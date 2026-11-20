// P3 子代理浏览器：只读浏览当前会话能用的自定义子代理（不管理、不写配置）。
// 数据源 = 两处合并：<cwd>/.claude/agents/*.md（项目级）+ ~/.claude/agents/*.md（用户级）。
// 同名子代理项目级优先（覆盖用户级）。纯 node（fs/path/os），不依赖 electron → 可单测。
// 子代理 .md 格式：YAML frontmatter（name/description/tools）+ markdown 正文（系统提示词）。
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import type { AgentInfo } from '../shared/types'

// 解析 .md 的 YAML frontmatter（只取 name/description/tools；多余字段忽略）。
// 与 skills 的 frontmatter 解析同构（简单 key: value，支持引号包裹）。
export function parseAgentFrontmatter(text: string): { name?: string; description?: string; tools?: string } {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!m) return {}
  const out: { name?: string; description?: string; tools?: string } = {}
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/)
    if (!kv) continue
    const key = kv[1]
    let val = kv[2].trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (key === 'name' && val) out.name = val
    else if (key === 'description' && val) out.description = val
    else if (key === 'tools' && val) out.tools = val
  }
  return out
}

// 列当前 cwd 能用的自定义子代理（项目级 + 用户级合并，同名项目级优先）。
// homeDir 可注入（默认 os.homedir()）→ 纯 node 单测能控制用户级配置。
export async function listAgents(cwd: string, homeDir: string = os.homedir()): Promise<AgentInfo[]> {
  const dirs: { dir: string; source: 'project' | 'user' }[] = [
    { dir: path.join(cwd, '.claude', 'agents'), source: 'project' },
    { dir: path.join(homeDir, '.claude', 'agents'), source: 'user' }
  ]
  const byName = new Map<string, AgentInfo>()
  for (const { dir, source } of [dirs[1]!, dirs[0]!]) {
    // user 先放，project 后放 → 同名项目级覆盖
    let entries: string[]
    try {
      entries = await fs.readdir(dir)
    } catch {
      continue
    }
    for (const file of entries) {
      if (!file.toLowerCase().endsWith('.md')) continue
      const mdPath = path.join(dir, file)
      let text: string
      try {
        text = await fs.readFile(mdPath, 'utf8')
      } catch {
        continue
      }
      const fm = parseAgentFrontmatter(text)
      const name = fm.name || file.replace(/\.md$/i, '')
      const info: AgentInfo = {
        name,
        description: fm.description || '',
        source,
        path: mdPath,
        content: text
      }
      if (fm.tools) info.tools = fm.tools
      byName.set(name, info)
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}
