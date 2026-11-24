// 打包远端 daemon（cc2desk-serve）为单文件 ESM bundle（DESIGN-REMOTE.md §3.1）。
//
//   入口  src/daemon/index.ts
//   产物  resources/daemon/cc2desk-serve.mjs
//
// 要点：
//   - format=esm：SDK 是 ESM-only（package.json "type":"module"），CJS 里动态 import
//     它也能跑，但 SDK 内部 top-level await / import.meta 在 CJS interop 下有坑；
//     daemon 是独立 node 进程，直接 ESM 最稳。
//   - SDK external：运行时 `await import('@anthropic-ai/claude-agent-sdk')` 由 Node
//     解析 —— 远端从 ~/.cc2desk/node_modules，本地测试时 bundle 在 resources/daemon/
//     下、向上走即项目根 node_modules。
//   - 共享纯代码（pure/*、remote-protocol、permRules）全部内联进 bundle，远端无需 TS。
//   - __DAEMON_VERSION__ 由 define 注入（读 package.json），hello 握手回给 client。
import { build } from 'esbuild'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))

const result = await build({
  entryPoints: [path.join(root, 'src/daemon/index.ts')],
  outfile: path.join(root, 'resources/daemon/cc2desk-serve.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node18',
  // SDK external：保持 `await import('@anthropic-ai/claude-agent-sdk')` 原样输出
  external: ['@anthropic-ai/claude-agent-sdk'],
  define: { __DAEMON_VERSION__: JSON.stringify(pkg.version) },
  sourcemap: false,
  logLevel: 'info',
  metafile: true
})

const bytes = Object.values(result.metafile.outputs).reduce((a, o) => a + o.bytes, 0)
console.log(`daemon bundle: resources/daemon/cc2desk-serve.mjs (${(bytes / 1024).toFixed(1)} kB, version ${pkg.version})`)
