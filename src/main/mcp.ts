// P3 MCP 面板：只读浏览当前会话能用的 MCP server（不管理、不写配置）。
// 数据源 = 三处合并：
//   1. <cwd>/.mcp.json                       → 项目级（source: project）
//   2. ~/.claude.json projects[<cwd>].mcpServers → 按项目（source: project）
//   3. ~/.claude.json 顶层 mcpServers          → 用户级（source: user）
// 同名 server 项目级优先（覆盖用户级）。纯 node（fs/path/os），不依赖 electron → 可单测。
import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import type { McpServerInfo } from '../shared/types'

// 一个 server 配置对象 → McpServerInfo（只取展示需要的字段）。
function toInfo(name: string, cfg: unknown, source: 'project' | 'user'): McpServerInfo {
  const o = (cfg && typeof cfg === 'object' ? cfg : {}) as Record<string, unknown>
  const info: McpServerInfo = { name, type: typeof o.type === 'string' ? o.type : '', source }
  if (typeof o.command === 'string') info.command = o.command
  if (Array.isArray(o.args)) info.args = o.args.map((x) => String(x))
  if (typeof o.url === 'string') info.url = o.url
  if (o.env && typeof o.env === 'object' && !Array.isArray(o.env)) {
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(o.env as Record<string, unknown>)) env[k] = String(v)
    info.env = env
  }
  return info
}

// 取一个 mcpServers 对象（{ name: cfg }）→ McpServerInfo[]。
function fromServers(servers: unknown, source: 'project' | 'user'): McpServerInfo[] {
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return []
  const out: McpServerInfo[] = []
  for (const [name, cfg] of Object.entries(servers as Record<string, unknown>)) {
    out.push(toInfo(name, cfg, source))
  }
  return out
}

// 路径归一化（Windows 大小写不敏感 + 反斜杠）→ 小写正斜杠，用于 ~/.claude.json 的 projects key 匹配。
function normPath(p: string): string {
  return p.replace(/\\/g, '/').toLowerCase()
}

// 列当前 cwd 能用的 MCP server（三处合并，同名项目级优先）。
// homeDir 可注入（默认 os.homedir()）→ 纯 node 单测能控制用户级配置。
// projectKey：~/.claude.json 里 projects[<key>] 的键（默认 = cwd）。WSL 会话的 cwd 传的是
// Windows 侧可读路径（原生盘 / UNC），而 json 里记的是 linux 路径 → 需单独传 linux cwd 来匹配。
export async function listMcpServers(
  cwd: string,
  homeDir: string = os.homedir(),
  projectKey: string = cwd
): Promise<McpServerInfo[]> {
  const byName = new Map<string, McpServerInfo>()
  const put = (list: McpServerInfo[]) => {
    for (const s of list) byName.set(s.name, s) // 后写覆盖 → 项目级优先
  }

  // 1) 用户级：~/.claude.json 顶层 mcpServers（先放，后被项目级覆盖）
  // 2) 按项目：~/.claude.json projects[<cwd>].mcpServers
  // 3) 项目级：<cwd>/.mcp.json（最后放，最高优先）
  let claudeJson: Record<string, unknown> = {}
  try {
    claudeJson = JSON.parse(await fs.readFile(path.join(homeDir, '.claude.json'), 'utf8'))
  } catch {
    claudeJson = {}
  }
  put(fromServers(claudeJson['mcpServers'], 'user'))

  const projects = (claudeJson['projects'] && typeof claudeJson['projects'] === 'object'
    ? claudeJson['projects']
    : {}) as Record<string, unknown>
  const cwdKey = normPath(projectKey)
  for (const [key, val] of Object.entries(projects)) {
    if (normPath(key) !== cwdKey) continue
    const proj = (val && typeof val === 'object' ? val : {}) as Record<string, unknown>
    put(fromServers(proj['mcpServers'], 'project'))
  }

  try {
    const mcpJson = JSON.parse(await fs.readFile(path.join(cwd, '.mcp.json'), 'utf8')) as Record<string, unknown>
    put(fromServers(mcpJson['mcpServers'], 'project'))
  } catch {
    // 无 .mcp.json → 跳过
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}
