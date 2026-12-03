// MCP 状态投影（纯函数、零依赖）：SDK 的 system/init 与 mcpServerStatus() → McpLiveServer[]。
// 主进程（claude.ts）与远端 daemon（daemon/index.ts）共用同一份，两边 MCP 面板数据永不漂移。
//
// 为什么不用配置文件扫描（main/mcp.ts）当数据源：扫描只认 .mcp.json / ~/.claude.json，
// 看不到 settings.json、--settings 文件、插件带的、cc2desk 自己注册的内置 server，
// 也不知道有没有连上。这里取的是会话真正加载的那一份。
//
// 不投影的东西：env 的值、HTTP headers（可能带令牌）。env 只留变量名。
import type { McpLiveServer } from '../../shared/types'

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined
}

export function projectMcpStatus(list: unknown): McpLiveServer[] {
  if (!Array.isArray(list)) return []
  const out: McpLiveServer[] = []
  for (const x of list) {
    const r = (x ?? {}) as Record<string, unknown>
    const name = str(r.name)
    if (!name) continue
    const cfg = (r.config && typeof r.config === 'object' ? r.config : {}) as Record<string, unknown>
    const env = (cfg.env && typeof cfg.env === 'object' ? cfg.env : {}) as Record<string, unknown>
    const tools = Array.isArray(r.tools) ? r.tools.map((t) => str((t as Record<string, unknown> | null)?.name)).filter((n): n is string => !!n) : []
    out.push({
      name,
      status: str(r.status) ?? 'pending',
      source: str(r.source),
      error: str(r.error),
      tools: tools.length ? tools : undefined,
      type: str(cfg.type),
      command: str(cfg.command),
      args: Array.isArray(cfg.args) ? cfg.args.map(String) : undefined,
      url: str(cfg.url),
      envKeys: Object.keys(env)
    })
  }
  return out
}

// system/init 里的 mcp_servers（只有 name / status / source）+ skills
export function mcpFromInit(msg: unknown): { servers: McpLiveServer[]; skills: string[] } {
  const m = (msg ?? {}) as { mcp_servers?: unknown; skills?: unknown }
  return {
    servers: projectMcpStatus(m.mcp_servers),
    skills: Array.isArray(m.skills) ? m.skills.filter((x): x is string => typeof x === 'string' && !!x) : []
  }
}

// 两份状态是否一样（一样就不重复下发 settings 事件）
export function sameMcp(a: McpLiveServer[] | undefined, b: McpLiveServer[]): boolean {
  const sig = (l: McpLiveServer[] | undefined) => JSON.stringify((l ?? []).map((s) => [s.name, s.status, s.source ?? '', s.error ?? '', s.tools ?? [], s.type ?? '', s.command ?? '', s.args ?? [], s.url ?? '']))
  return sig(a) === sig(b)
}
