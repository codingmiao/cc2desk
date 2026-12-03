// 文件读取 / 补全的纯 linux 版：给远端 daemon（SSH 无 UNC 桥）用。
// 与 src/main/files.ts 同逻辑，但路径解析只认 linux 绝对/相对路径（无 UNC / mntToWinPath /
// wslDistro 依赖）——daemon 跑在远端 linux 上，cwd 与 filePath 都是 linux 路径。
// Windows/WSL-UNC 路径仍走 src/main/files.ts 的 resolveWinPath。
import { promises as fs } from 'fs'
import path from 'path'
import { IMAGE_MIME, MAX_IMAGE_BYTES } from '../../shared/types'

const MAX_READ = 1_000_000 // 1MB，超过不读内容（查看器提示过大）

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'out', 'build', 'target', '__pycache__', '.next', 'coverage'])

// (cwd, filePath) → linux 绝对路径。filePath 绝对（/...）原样；相对 → 拼 cwd。
// cwd 必须是绝对路径：空串/相对 cwd 会解析到 daemon 的进程 cwd（远端 home），
// 文件树就会莫名列出 home 目录——不如直接报清楚。
function needAbsCwd(cwd: string): string {
  if (typeof cwd !== 'string' || !cwd.startsWith('/')) throw new Error(`cwd 必须是绝对路径：${cwd || '(空)'}`)
  return cwd
}
function resolvePath(cwd: string, filePath: string): string {
  needAbsCwd(cwd)
  return filePath.startsWith('/') ? filePath : path.posix.join(cwd, filePath)
}

export interface FileReadResult {
  content: string | null
  mtime: number
  size: number
  tooLarge: boolean
  binary: boolean
}

// 读文件（带大小上限 + 二进制检测）。
export async function readFilePure(cwd: string, filePath: string): Promise<FileReadResult> {
  const p = resolvePath(cwd, filePath)
  const st = await fs.stat(p)
  if (st.size > MAX_READ) return { content: null, mtime: st.mtimeMs, size: st.size, tooLarge: true, binary: false }
  const content = await fs.readFile(p, 'utf8')
  // 含 NUL 字节 → 当二进制
  const binary = content.slice(0, 8000).includes('\u0000')
  return { content: binary ? null : content, mtime: st.mtimeMs, size: st.size, tooLarge: false, binary }
}

// 读图片 → data URL（查看器直接显示）。types.ts IMAGE_MIME 里的扩展名才读，超过 MAX_IMAGE_BYTES 报错。
export async function readImagePure(cwd: string, filePath: string): Promise<{ dataUrl: string; mtime: number; size: number }> {
  const p = resolvePath(cwd, filePath)
  const st = await fs.stat(p)
  const mime = IMAGE_MIME[path.posix.extname(p).slice(1).toLowerCase()]
  if (!mime) throw new Error('不是支持的图片类型')
  if (st.size > MAX_IMAGE_BYTES) throw new Error(`图片过大（${(st.size / 1048576).toFixed(1)} MB，上限 20 MB）`)
  const dataUrl = `data:${mime};base64,${(await fs.readFile(p)).toString('base64')}`
  return { dataUrl, mtime: st.mtimeMs, size: st.size }
}

// 文件 stat（查看器轮询用，判断是否被外部修改）。
export async function statFilePure(cwd: string, filePath: string): Promise<{ mtime: number; size: number }> {
  const p = resolvePath(cwd, filePath)
  const st = await fs.stat(p)
  return { mtime: st.mtimeMs, size: st.size }
}

// 是否目录（点路径时判"目录→展开树" vs "文件→开 tab"）。
export async function isDirPure(cwd: string, filePath: string): Promise<boolean> {
  const p = resolvePath(cwd, filePath)
  try {
    return (await fs.stat(p)).isDirectory()
  } catch {
    return false
  }
}

export interface DirEntry {
  name: string
  isDir: boolean
}

// 写文本文件（查看器保存用）。
export async function writeFilePure(cwd: string, filePath: string, content: string): Promise<void> {
  if (!filePath) throw new Error('writeText 缺少 filePath')
  await fs.writeFile(resolvePath(cwd, filePath), content, 'utf8')
}

// 列某目录直接子项（文件树用）。subpath 相对 cwd（'' = cwd 本身）。
// 跳过 node_modules/.git 等重目录，目录在前、按名排序。
export async function listDirPure(cwd: string, subpath: string): Promise<DirEntry[]> {
  const base = subpath ? resolvePath(cwd, subpath) : needAbsCwd(cwd)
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
export async function completeFilesPure(cwd: string, query: string): Promise<string[]> {
  const base = needAbsCwd(cwd)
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
        await walk(path.posix.join(dir, e.name), eRel, depth + 1)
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
