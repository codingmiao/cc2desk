// 把内置模式（SDK 路径）/ SSH 远端运行时需要的依赖闭包，从项目根 node_modules 拷进
// 便携包 resources/app/node_modules，让包真正自包含（不依赖项目根 node_modules 的向上解析）。
//
// 背景：SDK 是 external 的（electron-vite externalizeDepsPlugin），main 进程运行时
//   import('@anthropic-ai/claude-agent-sdk') 从 node_modules 解析。便携包原本只拷了
//   node-pty，SDK 靠 Node 向上走到项目根 node_modules 才解析成功——包拷到别处就挂。
// 本脚本按 package.json dependencies 递归算出闭包，逐个拷进包内（幂等，可重复跑）。
//
// 用法：node scripts/bundle-portable-deps.js [目标node_modules目录]
//   默认目标 = dist/cc2desk-win2/resources/app/node_modules
// 也被 scripts/release.ts 复用：const { copyClosure, TOP, closure } = require(此文件)
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const SRC_NM = path.join(ROOT, 'node_modules')

// 内置模式（SDK 路径）与 SSH 远端 main 进程运行时真正 import 的顶层包。
// node-pty 是 TUI 路径，已单独拷进包，这里不重复。
const TOP = [
  '@anthropic-ai/claude-agent-sdk',
  '@anthropic-ai/sdk',
  '@modelcontextprotocol/sdk',
  'zod',
  'ajv',
  'ajv-formats',
  'ssh2'
]

function depsOf(name) {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(SRC_NM, name, 'package.json'), 'utf8'))
    // 平台二进制（如 @anthropic-ai/claude-agent-sdk-win32-x64 里的 claude.exe）在
    // optionalDependencies 里，必须一并纳入闭包——否则包拷到别处（无项目根 node_modules
    // 可向上解析）时 SDK 的 createRequire(sdk.mjs).resolve('…-win32-x64/claude.exe') 找不到，
    // 内置模式 session:start 报 "Native CLI binary for win32-x64 not found"。
    // npm 只装当前平台的包，其它平台的 optionalDeps 磁盘上不存在，下方拷贝循环按 existsSync 跳过。
    return [...Object.keys(p.dependencies || {}), ...Object.keys(p.optionalDependencies || {})]
  } catch {
    return []
  }
}

// 递归算闭包（BFS），返回排序后的包名列表。
function closure(top = TOP) {
  const seen = new Set()
  const queue = [...top]
  while (queue.length) {
    const n = queue.shift()
    if (seen.has(n)) continue
    seen.add(n)
    for (const d of depsOf(n)) if (!seen.has(d)) queue.push(d)
  }
  return [...seen].sort()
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

// 把闭包拷进目标 node_modules（逐包先删后拷，幂等）。返回统计。
function copyClosure(dstNm, top = TOP) {
  let copied = 0
  let totalBytes = 0
  for (const name of closure(top)) {
    const src = path.join(SRC_NM, name)
    const dst = path.join(dstNm, name)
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
  return { copied, totalBytes }
}

module.exports = { ROOT, SRC_NM, TOP, closure, copyClosure }

// 直接运行（node scripts/bundle-portable-deps.js [目标]）：拷进便携包。
if (require.main === module) {
  const DST_NM = process.argv[2] || path.join(ROOT, 'dist', 'cc2desk-win2', 'resources', 'app', 'node_modules')
  const { copied, totalBytes } = copyClosure(DST_NM)
  console.log(`已拷 ${copied} 个包 → ${DST_NM}`)
  console.log(`合计 ${(totalBytes / 1048576).toFixed(1)}MB`)
  console.log('顶层:', TOP.join(', '))
}
