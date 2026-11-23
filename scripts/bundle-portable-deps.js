// 把内置模式（SDK 路径）运行时需要的依赖闭包，从项目根 node_modules 拷进便携包
// resources/app/node_modules，让包真正自包含（不依赖项目根 node_modules 的向上解析）。
//
// 背景：SDK 是 external 的（electron-vite externalizeDepsPlugin），main 进程运行时
//   import('@anthropic-ai/claude-agent-sdk') 从 node_modules 解析。便携包原本只拷了
//   node-pty，SDK 靠 Node 向上走到项目根 node_modules 才解析成功——包拷到别处就挂。
// 本脚本按 package.json dependencies 递归算出闭包，逐个拷进包内（幂等，可重复跑）。
//
// 用法：node scripts/bundle-portable-deps.js [目标node_modules目录]
//   默认目标 = dist/cc2desk-win2/resources/app/node_modules
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const SRC_NM = path.join(ROOT, 'node_modules')
const DST_NM = process.argv[2] || path.join(ROOT, 'dist', 'cc2desk-win2', 'resources', 'app', 'node_modules')

// 内置模式（SDK 路径）main 进程运行时真正 import 的顶层包。
// node-pty 是 TUI 路径，已单独拷进包，这里不重复。
const TOP = [
  '@anthropic-ai/claude-agent-sdk',
  '@anthropic-ai/sdk',
  '@modelcontextprotocol/sdk',
  'zod',
  'ajv',
  'ajv-formats'
]

function depsOf(name) {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(SRC_NM, name, 'package.json'), 'utf8'))
    return Object.keys(p.dependencies || {})
  } catch {
    return []
  }
}

// 递归算闭包（BFS）
const seen = new Set()
const queue = [...TOP]
while (queue.length) {
  const n = queue.shift()
  if (seen.has(n)) continue
  seen.add(n)
  for (const d of depsOf(n)) if (!seen.has(d)) queue.push(d)
}

// 拷贝：scoped 包要建 @scope 父目录
let copied = 0
let totalBytes = 0
for (const name of [...seen].sort()) {
  const src = path.join(SRC_NM, name)
  const dst = path.join(DST_NM, name)
  if (!fs.existsSync(src)) {
    console.warn('  跳过（源不存在）:', name)
    continue
  }
  if (fs.existsSync(dst)) {
    fs.rmSync(dst, { recursive: true, force: true })
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  fs.cpSync(src, dst, { recursive: true, dereference: false })
  copied++
  totalBytes += dirSize(dst)
}

function dirSize(dir) {
  let s = 0
  for (const f of fs.readdirSync(dir, { recursive: true })) {
    try {
      const st = fs.lstatSync(path.join(dir, f))
      if (st.isFile()) s += st.size
    } catch {}
  }
  return s
}

console.log(`已拷 ${copied} 个包 → ${DST_NM}`)
console.log(`合计 ${(totalBytes / 1048576).toFixed(1)}MB`)
console.log('顶层:', TOP.join(', '))
