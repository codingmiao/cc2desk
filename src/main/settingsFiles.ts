// 托管配置文件（claude 的 --settings 文件）：存 <userData>/settings-files/*.json。
// 供设置界面管理（列表/新建/编辑/删除），会话里可以直接选一个托管文件当 settings。
// 会话拿到的是完整 Windows 路径——Windows 会话直接用；WSL 会话由 resolveSettingsPath
// 走"读 → 合并钩子 → 拷贝 → 转 /mnt/..."那套，天然兼容。
import { app } from 'electron'
import path from 'path'
import fs from 'fs'

// 文件名白名单：字母数字/中文/下划线/连字符/点。不含路径分隔符，防目录穿越。
const NAME_RE = /^[\w一-龥][\w一-龥.-]*$/

export function settingsFilesDir(): string {
  return path.join(app.getPath('userData'), 'settings-files')
}

// 名字安全检查 + 规范化（无扩展名补 .json）。非法返回 null。
function safeName(raw: string): string | null {
  let n = (raw ?? '').trim()
  if (!n) return null
  if (!n.toLowerCase().endsWith('.json')) n += '.json'
  if (!NAME_RE.test(n) || n === '.' || n === '..') return null
  return n
}

export interface SettingsFileMeta {
  name: string // 显示名（含 .json）
  path: string // 完整 Windows 路径（会话里选它就填这个）
}

export function listSettingsFiles(): { dir: string; files: SettingsFileMeta[] } {
  const dir = settingsFilesDir()
  const files: SettingsFileMeta[] = []
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.toLowerCase().endsWith('.json')) continue
      files.push({ name: f, path: path.join(dir, f) })
    }
  } catch {
    /* 目录不存在 = 空 */
  }
  files.sort((a, b) => a.name.localeCompare(b.name))
  return { dir, files }
}

// 读某个托管文件的原文。不存在 → null。
export function readSettingsFile(rawName: string): string | null {
  const n = safeName(rawName)
  if (!n) return null
  try {
    return fs.readFileSync(path.join(settingsFilesDir(), n), 'utf8')
  } catch {
    return null
  }
}

// 写（新建/保存都走这里）。内容必须是合法 JSON 对象（根是 {}）才落盘，
// 防止手滑存坏文件把会话起不来。返回 { ok, error? }。
export function writeSettingsFile(rawName: string, content: string): { ok: boolean; error?: string } {
  const n = safeName(rawName)
  if (!n) return { ok: false, error: `文件名不合法：${rawName}` }
  let obj: unknown
  try {
    obj = JSON.parse(content)
  } catch (e) {
    return { ok: false, error: `不是合法 JSON：${(e as Error).message}` }
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return { ok: false, error: 'JSON 根必须是对象 {}' }
  }
  const dir = settingsFilesDir()
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, n), JSON.stringify(obj, null, 2) + '\n', 'utf8')
    return { ok: true }
  } catch (e) {
    return { ok: false, error: `写盘失败：${(e as Error).message}` }
  }
}

export function deleteSettingsFile(rawName: string): void {
  const n = safeName(rawName)
  if (!n) return
  try {
    fs.unlinkSync(path.join(settingsFilesDir(), n))
  } catch {
    /* 不存在就忽略 */
  }
}
