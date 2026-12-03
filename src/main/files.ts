// 文件读取 / 补全：给文件查看器和 @ 文件引用用。
// 关键：路径可能是 Windows（D:\...）或 WSL（/mnt/d/...、/root/...）。
// WSL 路径从 Windows 侧读要走 UNC（//wsl.localhost/<distro>/...）。
import { promises as fs } from 'fs'
import path from 'path'
import { wslDistro, wslProjectsRoot, wslHome } from './wsl'
import { IMAGE_MIME, MAX_IMAGE_BYTES } from '../shared/types'

// 粘贴图片：存到磁盘，返回 claude 用 Read 能"看到"的路径。
// stream-json 的 user 消息只认纯文本，内嵌不了图片块，所以走"存文件 + 路径引用"。
// Windows 会话：存 <cwd>/.cc2desk-paste/<ts>.<ext>，返回该 Windows 路径。
// WSL 会话：cwd 是 linux 路径，存到 <cwd>/.cc2desk-paste/（经 UNC 写），返回 linux 路径
// （claude 在 WSL 里 Read 的就是这个 linux 路径）。
export async function savePastedImage(
  cwd: string,
  host: string,
  data: ArrayBuffer,
  mime: string
): Promise<{ path: string }> {
  const buf = Buffer.from(data)
  const ext =
    mime === 'image/jpeg' ? 'jpg' : mime === 'image/gif' ? 'gif' : mime === 'image/webp' ? 'webp' : 'png'
  const fname = `${Date.now()}.${ext}`
  const sub = '.cc2desk-paste'
  if (host === 'wsl') {
    // cwd 是 linux 路径。经 resolveWinPath 拿到 Windows 侧可写路径（/mnt→原生盘，其余→UNC）。
    const winDir = await resolveWinPath(cwd, sub)
    await fs.mkdir(winDir, { recursive: true })
    // 不能用 path.posix.join：UNC 路径 //wsl.localhost/... 的开头双斜杠会被 posix.join
    // 折叠成单斜杠 → /wsl.localhost/...，Windows fs 当成盘符相对路径 D:\wsl.localhost\...
    // 报 ENOENT（/mnt 走原生盘符不受影响，所以只有非 /mnt 的 WSL 路径坏）。手动拼 / 保留 UNC 前缀。
    await fs.writeFile(winDir + '/' + fname, buf)
    return { path: `${cwd}/${sub}/${fname}` }
  }
  const dir = path.join(cwd, sub)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, fname), buf)
  return { path: path.join(dir, fname) }
}

const MAX_READ = 1_000_000 // 1MB，超过不读内容（查看器提示过大）

// WSL 会话的斜杠命令（/ 补全菜单用）：项目级 <cwd>/.claude/commands + 该 wslUser 的
// ~/.claude/commands（同名项目级优先，对齐 pure/projects 的 listCommands）。
// cwd 是 linux 裸路径时直接 fs.readdir 会被 Windows 当成"当前盘符相对路径"（\home\...）→
// 项目命令永远列不出，用户级还列成了 Windows 用户的命令。这里经 resolveWinPath 读
// （/mnt → 原生盘符，其余 → UNC）。
export async function listCommandsWsl(cwd: string, wslUser?: string): Promise<string[]> {
  const dirs = [await resolveWinPath(cwd, '.claude/commands')]
  // 用户级：projects 根（//wsl.localhost/<distro>/<home>/.claude/projects）的同级 commands。
  // 不用 path.join/replace 成反斜杠：UNC 开头的 // 会被折成单斜杠。
  const projects = await wslProjectsRoot(wslUser)
  if (projects) dirs.push(projects.replace(/[\\/]projects$/, '/commands'))
  const names = new Set<string>()
  for (const dir of dirs) {
    let entries: string[]
    try {
      entries = await fs.readdir(dir)
    } catch {
      continue
    }
    for (const f of entries) if (f.toLowerCase().endsWith('.md')) names.add(f.slice(0, -3))
  }
  return [...names].sort()
}

// WSL 的 /mnt/<drive>/... 是 Windows 盘的 drvfs 挂载。Windows 侧经 UNC
// （//wsl.localhost/<distro>/mnt/<drive>/...）scandir 会 EPERM（drvfs 不允许枚举），
// 但直接读原生 Windows 路径（<DRIVE>:\...）没问题。命中则返回原生路径，否则 null。
function mntToWinPath(p: string): string | null {
  const m = /^\/mnt\/([a-z])(\/.*)?$/i.exec(p)
  if (!m) return null
  const drive = m[1].toUpperCase()
  const rest = (m[2] ?? '').replace(/\//g, '\\')
  return `${drive}:${rest || '\\'}`
}

// 把 (cwd, filePath) 解析成 Windows 侧可读的绝对路径。
// - filePath 绝对 Windows（D:\...）→ 原样
// - filePath 相对 → 拼到 cwd
// - 结果是 linux 绝对路径（/mnt/... 或 /root/...）→ /mnt 转原生 Windows 路径，其余转 UNC
export async function resolveWinPath(cwd: string, filePath: string): Promise<string> {
  let p = filePath
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(p)
  if (!isWinAbs && !p.startsWith('/')) {
    // 相对路径：拼 cwd（cwd 是 linux 用 posix，Windows 用 path.join）
    p = cwd.startsWith('/') ? path.posix.join(cwd, filePath) : path.join(cwd, filePath)
  }
  if (/^[A-Za-z]:[\\/]/.test(p)) return p // Windows 绝对
  // linux 绝对路径（p 以 / 开头）
  const mnt = mntToWinPath(p)
  if (mnt) return mnt // /mnt/<drive> → 原生 Windows 路径（UNC scandir 会 EPERM）
  const distro = (await wslDistro()) ?? ''
  return `//wsl.localhost/${distro}${p}`
}

export interface FileReadResult {
  content: string | null
  mtime: number
  size: number
  tooLarge: boolean
  binary: boolean
}

// 读文件（带大小上限 + 二进制检测）。
export async function readFile(cwd: string, filePath: string): Promise<FileReadResult> {
  const p = await resolveWinPath(cwd, filePath)
  const st = await fs.stat(p)
  if (st.size > MAX_READ) return { content: null, mtime: st.mtimeMs, size: st.size, tooLarge: true, binary: false }
  const content = await fs.readFile(p, 'utf8')
  // 含 NUL 字节 → 当二进制
  const binary = content.slice(0, 8000).includes('\u0000')
  return { content: binary ? null : content, mtime: st.mtimeMs, size: st.size, tooLarge: false, binary }
}

// 读图片 → data URL（查看器直接显示；WSL 路径经 resolveWinPath）。与 pure/files.ts readImagePure 同逻辑。
export async function readImage(cwd: string, filePath: string): Promise<{ dataUrl: string; mtime: number; size: number }> {
  const p = await resolveWinPath(cwd, filePath)
  const st = await fs.stat(p)
  const mime = IMAGE_MIME[path.extname(p).slice(1).toLowerCase()]
  if (!mime) throw new Error('不是支持的图片类型')
  if (st.size > MAX_IMAGE_BYTES) throw new Error(`图片过大（${(st.size / 1048576).toFixed(1)} MB，上限 20 MB）`)
  const dataUrl = `data:${mime};base64,${(await fs.readFile(p)).toString('base64')}`
  return { dataUrl, mtime: st.mtimeMs, size: st.size }
}

// 文件 stat（查看器轮询用，判断是否被外部修改）。
export async function statFile(cwd: string, filePath: string): Promise<{ mtime: number; size: number }> {
  const p = await resolveWinPath(cwd, filePath)
  const st = await fs.stat(p)
  return { mtime: st.mtimeMs, size: st.size }
}

// 是否目录（点对话/工具卡片里的路径时判"目录→展开树" vs "文件→开 tab"）。
// 目录直接 readFile 会 EISDIR 报错，所以先判这个。
export async function isDir(cwd: string, filePath: string): Promise<boolean> {
  const p = await resolveWinPath(cwd, filePath)
  try {
    return (await fs.stat(p)).isDirectory()
  } catch {
    return false
  }
}

// 写文件（Monaco 编辑器保存用）。WSL 路径经 UNC 可写。
export async function writeFile(cwd: string, filePath: string, content: string): Promise<void> {
  const p = await resolveWinPath(cwd, filePath)
  await fs.writeFile(p, content, 'utf8')
}

// 列某目录的直接子项（文件树 / WSL 目录导航器共用）。
// subpath 相对 cwd（'' = cwd 本身）。跳过 node_modules/.git 等重目录，目录在前、按名排序。
export interface DirEntry {
  name: string
  isDir: boolean
}

export async function listDir(cwd: string, subpath: string): Promise<DirEntry[]> {
  const base = subpath ? await resolveWinPath(cwd, subpath) : await resolveWinPath(cwd, '.')
  let entries
  try {
    entries = await fs.readdir(base, { withFileTypes: true })
  } catch {
    return []
  }
  const out: DirEntry[] = []
  for (const e of entries) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue
      out.push({ name: e.name, isDir: true })
    } else if (e.isFile()) {
      out.push({ name: e.name, isDir: false })
    }
  }
  // 目录在前，其次按名（不区分大小写）
  out.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1))
  return out
}

// @ 文件补全：在 cwd 下递归找匹配 query 的文件，返回相对路径（最多 50 个）。
// 跳过 node_modules/.git 等重目录，限深 4 层，避免大项目卡住。
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'out', 'build', 'target', '__pycache__', '.next', 'coverage'])

export async function completeFiles(cwd: string, query: string): Promise<string[]> {
  const base = await resolveWinPath(cwd, '.')
  const results: string[] = []
  const q = query.toLowerCase()

  async function walk(dir: string, rel: string, depth: number): Promise<void> {
    if (depth > 4 || results.length >= 50) return
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (results.length >= 50) return
      const eRel = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue
        if (e.name.startsWith('.') && e.name !== '.claude') continue
        // 目录名不匹配也要往下走（文件可能匹配），靠深度上限 + skip 列表兜底
        await walk(path.join(dir, e.name), eRel, depth + 1)
      } else {
        if (e.name.startsWith('.')) continue
        if (!q || e.name.toLowerCase().includes(q) || eRel.toLowerCase().includes(q)) results.push(eRel)
      }
    }
  }

  await walk(base, '', 0)
  // 排序：文件名命中 query 的优先，其次路径短的（更靠近根，更可能是想要的）
  results.sort((a, b) => {
    const ab = a.split('/').pop()!.toLowerCase().includes(q)
    const bb = b.split('/').pop()!.toLowerCase().includes(q)
    if (ab !== bb) return ab ? -1 : 1
    return a.length - b.length
  })
  return results.slice(0, 50)
}

// WSL 用户的 home，Windows 侧 UNC 形式（//wsl.localhost/<distro><home>）。skills / mcp / agents
// 的用户级目录在 WSL 里，listSkills(cwd, homeDir) 需要一个 Windows 能读的 homeDir。
// 拿不到（wsl 未起 / 查不到 home）→ undefined，调用方回落到 Windows home。
export async function wslHomeUnc(wslUser?: string): Promise<string | undefined> {
  const distro = await wslDistro()
  const home = await wslHome(wslUser)
  if (!distro || !home) return undefined
  return `//wsl.localhost/${distro}${home}`
}
