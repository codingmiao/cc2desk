// 网关模型列表：GET {ANTHROPIC_BASE_URL}/v1/models。
// CLI 的 init 只报它自己的模型阵容；网关（中转/代理）后面挂的模型它不知道，
// 但请求时模型名是原样透传的——所以 cc2desk 自己拉一份网关列表，追加进下拉框。
//
// 返回体两种都认（字段基本同构）：
//   OpenAI 式：  { data: [ { id, ... } ] }
//   Anthropic 式：{ data: [ { id, display_name, ... } ] }
//
// 纯模块（只用全局 fetch / AbortController，不依赖 electron / node 专有 API），
// main 和 daemon 都能 import。
export interface GatewayModel {
  value: string
  displayName?: string
}

// baseUrl → /v1/models 的完整地址。不合法（空 / 非 http(s)）返回 null。
// 已带版本后缀（…/v1、…/vbeta 之类 /vN）就不再叠 /v1。
export function gatewayModelsUrl(baseUrl: string | undefined | null): string | null {
  if (!baseUrl) return null
  const b = String(baseUrl).trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(b)) return null
  if (/\/v\d+($|\/)/.test(b + '/')) return `${b}/models`
  return `${b}/v1/models`
}

// 解析 /v1/models 返回体。只收有 id 的行；displayName 优先 display_name，再 displayName。
// 解析失败（非 JSON / 结构不对）返回空数组，不抛。
export function parseModelsJson(text: string): GatewayModel[] {
  let j: unknown
  try {
    j = JSON.parse(text)
  } catch {
    return []
  }
  const root = j as { data?: unknown; models?: unknown }
  const arr = Array.isArray(root?.data) ? root.data : Array.isArray(root?.models) ? root.models : []
  const out: GatewayModel[] = []
  const seen = new Set<string>()
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue
    const o = item as Record<string, unknown>
    const id = typeof o.id === 'string' ? o.id : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    const dn = typeof o.display_name === 'string' ? o.display_name : typeof o.displayName === 'string' ? o.displayName : undefined
    out.push(dn ? { value: id, displayName: dn } : { value: id })
  }
  return out
}

// 拉网关模型列表。任何失败（网络不通 / 非 200 / 结构不对 / 超时）都返回空数组，不抛——
// 下拉框只是少一组可选项，不能因为它影响会话。
export async function fetchGatewayModels(
  baseUrl: string | undefined | null,
  auth?: { token?: string; apiKey?: string },
  timeoutMs = 3000
): Promise<GatewayModel[]> {
  const url = gatewayModelsUrl(baseUrl)
  if (!url) return []
  const headers: Record<string, string> = { accept: 'application/json' }
  // ANTHROPIC_AUTH_TOKEN → Bearer；ANTHROPIC_API_KEY → x-api-key（CLI 自己对两者就是这么分的）
  if (auth?.token) headers.authorization = `Bearer ${auth.token}`
  else if (auth?.apiKey) headers['x-api-key'] = auth.apiKey
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const r = await fetch(url, { headers, signal: ctrl.signal })
    if (!r.ok) return []
    return parseModelsJson(await r.text())
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}

// env 段（settings 文件 / 进程环境）→ 网关连接信息。没配 ANTHROPIC_BASE_URL 返回 null
// （官方 API 不需要这套，CLI 自己的阵容就是全部）。
export function gatewayConnFromEnv(
  env: Record<string, unknown> | undefined | null
): { baseUrl: string; token?: string; apiKey?: string } | null {
  if (!env) return null
  const baseUrl = typeof env.ANTHROPIC_BASE_URL === 'string' ? env.ANTHROPIC_BASE_URL.trim() : ''
  if (!baseUrl) return null
  const token = typeof env.ANTHROPIC_AUTH_TOKEN === 'string' ? env.ANTHROPIC_AUTH_TOKEN : undefined
  const apiKey = typeof env.ANTHROPIC_API_KEY === 'string' ? env.ANTHROPIC_API_KEY : undefined
  return { baseUrl, token, apiKey }
}