// 协作组存储（仅主进程）：<userData>/collab-groups.json。与 settings.ts 同一套路：读时清洗、写时合并。
// 协作规则由 cc2desk 统一管理，不写进任何仓库（docs/DESIGN-COLLAB.md §12）。
import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeGroup, validateGroup, memberKey, memberHostLabel, type CollabGroup, type CollabMember } from '../shared/collab'

let cache: CollabGroup[] | null = null
let file: string | null = null

function groupsFile(): string {
  if (!file) file = path.join(app.getPath('userData'), 'collab-groups.json')
  return file
}

export function loadGroups(): CollabGroup[] {
  if (cache) return cache
  const out: CollabGroup[] = []
  try {
    const raw = JSON.parse(fs.readFileSync(groupsFile(), 'utf8'))
    for (const g of Array.isArray(raw) ? raw : Array.isArray(raw?.groups) ? raw.groups : []) {
      const n = normalizeGroup(g)
      if (n) out.push(n)
    }
  } catch {
    /* 没有文件 / 坏了 → 空列表（下次保存时重建） */
  }
  cache = out
  return out
}

export function getGroups(): CollabGroup[] {
  return loadGroups().map((g) => ({ ...g, members: g.members.map((m) => ({ ...m })) }))
}

function persist(groups: CollabGroup[]): void {
  cache = groups
  fs.mkdirSync(path.dirname(groupsFile()), { recursive: true })
  fs.writeFileSync(groupsFile(), JSON.stringify(groups, null, 2), 'utf8')
}

// 会话所属的协作组 + 成员项；不在任何组 → null
export function groupOf(
  sessionId: string,
  hostLabel: string
): { group: CollabGroup; member: CollabMember; others: CollabMember[] } | null {
  if (!sessionId || !hostLabel) return null
  for (const g of loadGroups()) {
    const m = g.members.find((x) => x.sessionId === sessionId && memberHostLabel(x) === hostLabel)
    if (m) return { group: g, member: m, others: g.members.filter((x) => x !== m) }
  }
  return null
}

export type GroupSaveResult = { ok: true; group: CollabGroup } | { ok: false; error: string }

// 新建 / 修改一个协作组。约束：组内名唯一、一个会话最多属一个组。
export function saveGroup(input: unknown): GroupSaveResult {
  const g = normalizeGroup(input as Partial<CollabGroup>)
  if (!g) return { ok: false, error: '协作组数据不完整' }
  const err = validateGroup(g)
  if (err) return { ok: false, error: err }
  const groups = loadGroups()
  if (groups.length >= 50 && !groups.some((x) => x.id === g.id)) return { ok: false, error: '协作组太多了（上限 50 个）' }
  for (const other of groups) {
    if (other.id === g.id) continue
    for (const m of g.members) {
      const hit = other.members.find((x) => x.sessionId === m.sessionId && memberHostLabel(x) === memberHostLabel(m))
      if (hit) return { ok: false, error: `「${m.title || m.alias}」已经在协作组「${other.name}」里了，一个会话只能属一个协作组` }
    }
  }
  const idx = groups.findIndex((x) => x.id === g.id)
  if (idx >= 0) groups[idx] = g
  else groups.push(g)
  persist(groups.map((x) => x))
  return { ok: true, group: g }
}

export function deleteGroup(id: string): { ok: boolean } {
  persist(loadGroups().filter((g) => g.id !== id))
  return { ok: true }
}
