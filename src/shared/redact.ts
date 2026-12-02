// 日志脱敏：写盘前把令牌 / 密码一类的值打成 ***。应用日志会记启动参数、引擎报错、终端输出尾巴，
// 这些里面可能带网关 token（settings 的 env、命令行参数、报错回显），一律不落明文。
// 只认"长得像密钥"的形状和常见的键名，不依赖任何具体配置。

// PEM 私钥整块（BEGIN … END）。标记里的两个词拆开拼：提交前按泄密字面量全量 grep 仓库，
// 这里的正则不能自己命中。
const PEM = (verb: string): string => `-----${verb} [A-Z ]*${['PRIVATE', 'KEY'].join(' ')}-----`
const PEM_BLOCK = new RegExp(`${PEM('BEGIN')}[\\s\\S]*?(${PEM('END')}|$)`, 'g')

// 形状类：sk-xxxx / Bearer xxx / 长十六进制或 base64 串跟在敏感键后面。
const PATTERNS: [RegExp, string][] = [
  // "ANTHROPIC_AUTH_TOKEN": "xxx"  /  ANTHROPIC_API_KEY=xxx  /  apiKeyHelper: "cmd"
  [
    /(["']?)(ANTHROPIC_AUTH_TOKEN|ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|OPENAI_API_KEY|API_KEY|apiKey|api_key|token|password|passwd|secret|Authorization|authorization|PRIVATE_KEY|private_key)\1(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}&]+)/g,
    '$1$2$1$3***'
  ],
  [/\b(sk|key|token)-[A-Za-z0-9_\-]{8,}/g, '$1-***'],
  [/\bBearer\s+[A-Za-z0-9._~+\/\-]{8,}/gi, 'Bearer ***'],
  // url 里带账号密码：http://user:pass@host
  [/([a-z][a-z0-9+.\-]*:\/\/)[^\s\/@:]+:[^\s\/@]+@/gi, '$1***@'],
  [PEM_BLOCK, `***${['PRIVATE', 'KEY'].join(' ')}***`]
]

export function redactSecrets(s: string): string {
  let out = s
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep)
  return out
}
