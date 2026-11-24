// 极简静态文件服务：用来在本地/局域网托管更新站点树（dist/release/site），或任意目录。
// 设计上任何静态服务都行（nginx / caddy / python -m http.server）；这个只是零依赖的兜底，
// 方便自测和内网发布。channel 文件必须不被缓存 → 统一发 no-cache（客户端自己还带 no-store）。
//
//   node scripts/static-server.mjs [目录=dist/release/site] [端口=20080]
import http from 'http'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const ROOT = path.resolve(process.argv[2] || 'dist/release/site')
const PORT = Number(process.argv[3] || 20080)
const TYPES = {
  '.json': 'application/json',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.gz': 'application/gzip',
  '.html': 'text/html',
  '.zip': 'application/zip',
  '.exe': 'application/octet-stream',
  '.dll': 'application/octet-stream',
  '.node': 'application/octet-stream'
}

export function startStaticServer(root = ROOT, port = PORT) {
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(String(req.url || '/').split('?')[0])
    const file = path.resolve(root, '.' + url)
    if (!file.startsWith(root + path.sep) && file !== root) {
      res.writeHead(403)
      return res.end()
    }
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) {
        res.writeHead(404)
        return res.end('not found')
      }
      res.writeHead(200, {
        'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
        'Content-Length': st.size,
        'Cache-Control': 'no-cache'
      })
      fs.createReadStream(file).pipe(res)
    })
  })
  return new Promise((resolve) => server.listen(port, () => resolve(server)))
}

// fileURLToPath 比较（Windows 上 file:///D:/... 与反斜杠路径拼字符串对不上，会导致直接运行时不启动）
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startStaticServer().then(() => {
    console.log(`static server: ${ROOT} on http://127.0.0.1:${PORT}`)
  })
}
