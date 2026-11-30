// 协作组管理面板（全局，顶栏「↔ 协作组」打开）：管理 cc2desk 托管的会话协作组。
//   协作组 = 名字 + 协作说明（全组共享）+ 成员（{会话, 组内名, 职责}）；一个会话最多属一个组。
//   只有成员会话的系统提示里会带"协作组"一节、peers_list / peer_send 才有内容；组外会话完全不受影响。
// 保存后主进程把变更通知在线成员（注入一条配置通知），不用重启会话。见 docs/DESIGN-COLLAB.md §12。
import { useMemo, useState } from 'react'
import type { SessionMeta, Workspace } from '../../shared/types'
import {
  GROUP_NAME_MAX,
  BRIEF_MAX,
  ROLE_MAX,
  ALIAS_MAX,
  aliasValid,
  collabHostDisplay,
  type CollabGroup,
  type CollabMember
} from '../../shared/collab'
import { collabGroupViews, type CollabGroupView } from './collabView'
import { confirm } from './confirm'

const api = (window as any).cc2desk
// 「添加会话」下拉最多渲染这么多项（再多用筛选）；候选先按活着的排序，见下
const PICK_MAX = 300

interface DraftMember {
  sessionId: string
  host: SessionMeta['host']
  wslUser?: string
  sshHost?: string
  cwd: string
  title: string
  alias: string
  role: string
}
interface Draft {
  id: string // '' = 新建
  createdAt: number
  name: string
  brief: string
  members: DraftMember[]
}

function emptyDraft(): Draft {
  return { id: '', createdAt: Date.now(), name: '', brief: '', members: [] }
}

// 侧栏里的全部会话（旁聊已由 listWorkspaces 过滤掉）
function allSessions(workspaces: Workspace[]): Array<{ ws: Workspace; s: SessionMeta }> {
  const out: Array<{ ws: Workspace; s: SessionMeta }> = []
  for (const ws of workspaces) {
    for (const s of ws.sessions ?? []) {
      if (s.side) continue
      out.push({ ws, s })
    }
  }
  return out
}

function hostOf(s: { host: SessionMeta['host']; wslUser?: string; sshHost?: string }): string {
  return collabHostDisplay({ host: s.host, wslUser: s.wslUser, sshHost: s.sshHost })
}

// 从会话标题猜一个组内名：留文字 / 数字，截 12 字；不行就用序号
function guessAlias(title: string, n: number): string {
  const t = (title || '')
    .replace(/[^\p{L}\p{N}_\-.]+/gu, '')
    .replace(/^[._-]+/, '')
    .slice(0, 12)
  return t || `m${n}`
}

interface PanelProps {
  workspaces: Workspace[]
  groups: CollabGroup[] // 协作组列表（App 持有；侧栏「协作组」选项卡用的是同一份）
  opening: Set<string> // 正在「全部打开」的组 id
  onChanged: () => void // 保存 / 删除后让 App 重读列表
  onOpenAll: (g: CollabGroup) => void
  onCloseAll: (g: CollabGroup) => void
  onClose: () => void
}

// 组行的那个按钮：没全开 →「全部打开（已开 n/m）」；全开了 →「全部关闭」；正在打开 → 禁用
export function collabToggleLabel(v: CollabGroupView, busy: boolean): string {
  if (busy) return '打开中…'
  if (v.allOpen) return '全部关闭'
  return `全部打开（已开 ${v.live}/${v.total}）`
}

export function CollabPanel({ workspaces, groups, opening, onChanged, onOpenAll, onCloseAll, onClose }: PanelProps): JSX.Element {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [error, setError] = useState('')
  const [listError, setListError] = useState('') // 列表页的错误（删除失败）
  const [saving, setSaving] = useState(false)
  const [pick, setPick] = useState('') // 添加会话：选中的 sessionId（按 hostLabel|sessionId 键）
  const [filter, setFilter] = useState('')

  const load = onChanged
  const views = useMemo(() => collabGroupViews(groups, workspaces), [groups, workspaces])

  const sessions = useMemo(() => allSessions(workspaces), [workspaces])
  // 某会话（hostLabel|sessionId）现在属于哪个组
  const ownerOf = useMemo(() => {
    const m = new Map<string, string>()
    for (const g of groups) for (const x of g.members) m.set(`${x.host}|${x.wslUser ?? ''}|${x.sshHost ?? ''}|${x.sessionId}`, g.id)
    return m
  }, [groups])
  const keyOf = (s: SessionMeta): string => `${s.host}|${s.wslUser ?? ''}|${s.sshHost ?? ''}|${s.sessionId}`

  const startNew = () => {
    setDraft(emptyDraft())
    setError('')
    setFilter('')
  }
  const startEdit = (g: CollabGroup) => {
    setDraft({
      id: g.id,
      createdAt: g.createdAt,
      name: g.name,
      brief: g.brief,
      members: g.members.map((m) => ({ ...m }))
    })
    setError('')
    setFilter('')
  }
  const setMember = (i: number, patch: Partial<DraftMember>) =>
    setDraft((d) => (d ? { ...d, members: d.members.map((m, j) => (j === i ? { ...m, ...patch } : m)) } : d))
  const removeMember = (i: number) => setDraft((d) => (d ? { ...d, members: d.members.filter((_, j) => j !== i) } : d))
  const addMember = () => {
    if (!draft || !pick) return
    const hit = sessions.find((x) => keyOf(x.s) === pick)
    if (!hit) return
    const used = new Set(draft.members.map((m) => m.alias.toLowerCase()))
    let alias = guessAlias(hit.s.title, draft.members.length + 1)
    let k = 2
    const base = alias
    while (used.has(alias.toLowerCase())) alias = `${base}${k++}`
    setDraft({ ...draft, members: [...draft.members, { ...hit.s, cwd: hit.s.cwd ?? hit.ws.cwd, title: hit.s.title, alias, role: '' }] })
    setPick('')
  }

  const remove = async (g: CollabGroup) => {
    if (!(await confirm(`删除协作组「${g.name}」？\n组里的会话会收到"已移出协作组"的通知，之后不能再互相发消息。`, { okText: '删除' }))) return
    try {
      await api.collabDelete(g.id)
      setListError('')
    } catch (e) {
      // 列表页没有表单错误区，单独显示（不然点了删除没任何反应）
      setListError(`删除失败：${e instanceof Error ? e.message : String(e)}`)
    }
    load()
  }

  const save = async () => {
    if (!draft) return
    setError('')
    const name = draft.name.trim()
    if (!name) return setError('给协作组起个名字')
    if (draft.members.length === 0) return setError('至少加一个会话')
    for (let i = 0; i < draft.members.length; i++) {
      const m = draft.members[i]
      if (!aliasValid(m.alias)) return setError(`第 ${i + 1} 个成员的组内名「${m.alias}」不合法：1-${ALIAS_MAX} 个字符，只能是文字、数字和 _ - .`)
      if (draft.members.some((x, j) => j !== i && x.alias.toLowerCase() === m.alias.toLowerCase())) return setError(`组内名「${m.alias}」重复了`)
    }
    setSaving(true)
    try {
      const r = await api.collabSave({
        id: draft.id || `g_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        brief: draft.brief,
        createdAt: draft.createdAt,
        members: draft.members.map((m) => ({
          sessionId: m.sessionId,
          host: m.host,
          wslUser: m.wslUser,
          sshHost: m.sshHost,
          cwd: m.cwd,
          title: m.title,
          alias: m.alias.trim(),
          role: m.role
        }))
      })
      if (!r?.ok) return setError(r?.error || '保存失败')
      setDraft(null)
      load()
    } catch (e) {
      setError(`保存失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setSaving(false)
    }
  }

  const q = filter.trim().toLowerCase()
  // 活着的会话排前面：下拉有渲染上限（PICK_MAX），会话多的机器上刚开的那个不能被挤到看不见
  const candidates = sessions
    .filter((x) => {
      if (draft?.members.some((m) => m.sessionId === x.s.sessionId && m.host === x.s.host && (m.wslUser ?? '') === (x.s.wslUser ?? '') && (m.sshHost ?? '') === (x.s.sshHost ?? ''))) return false
      if (!q) return true
      return `${x.s.title} ${x.s.cwd ?? ''} ${x.ws.label} ${hostOf(x.s)}`.toLowerCase().includes(q)
    })
    .sort((a, b) => Number(!!b.s.live) - Number(!!a.s.live))

  return (
    <div className="modal-backdrop" onClick={onClose} data-testid="collab-modal">
      <div className="modal collab-modal" onClick={(e) => e.stopPropagation()}>
        <div className="sched-head">
          <h3>{draft ? (draft.id ? '编辑协作组' : '新建协作组') : '协作组'}</h3>
          <div className="collab-head-btns">
            {!draft && (
              <button className="btn" onClick={startNew} data-testid="collab-new">
                ＋ 新建协作组
              </button>
            )}
            <button className="btn" onClick={onClose} title="关闭">
              ×
            </button>
          </div>
        </div>

        {!draft && (
          <div className="collab-list" data-testid="collab-list">
            {groups.length === 0 && (
              <div className="ag-empty">
                还没有协作组。新建一个，把要一起干活的会话加进去、写上各自的职责和协作说明；只有组里的会话会收到协作提示词和协作工具。
              </div>
            )}
            {views.map((v) => {
              const g = v.g
              const busy = opening.has(g.id)
              return (
                <div key={g.id} className="collab-item" data-testid="collab-item" data-group={g.name}>
                  <div className="collab-item-head">
                    <span className="collab-item-name">{g.name}</span>
                    <span className="collab-item-count" title="开着的成员数 / 成员总数">
                      {v.live}/{v.total} 已开
                    </span>
                    <span className="spacer" />
                    <button
                      className="btn small collab-toggle"
                      onClick={() => (v.allOpen ? onCloseAll(g) : onOpenAll(g))}
                      disabled={busy || v.present === 0}
                      title={
                        v.allOpen
                          ? '关闭组里所有开着的会话'
                          : '在后台把组里没开着的会话按内置模式打开（已经开着的不动；只有内置模式收得到协作消息）'
                      }
                      data-testid="collab-toggle"
                      data-mode={v.allOpen ? 'close' : 'open'}
                    >
                      {collabToggleLabel(v, busy)}
                    </button>
                    <button className="btn small" onClick={() => startEdit(g)} data-testid="collab-edit">
                      编辑
                    </button>
                    <button className="btn small" onClick={() => remove(g)} data-testid="collab-delete">
                      删除
                    </button>
                  </div>
                  {g.brief.trim() && <div className="collab-item-brief">{g.brief.trim().split('\n')[0]}</div>}
                  <div className="collab-item-members">
                    {v.members.map((x) => {
                      const m = x.m
                      // 成员圆点：开着=绿、没开=灰、会话找不到了=划线
                      const dot = !x.s ? 'off missing' : x.s.live ? 'on' : 'off'
                      return (
                        <span key={`${m.sessionId}|${m.host}|${m.wslUser ?? ''}|${m.sshHost ?? ''}`} className="collab-chip" title={`${m.title} · ${collabHostDisplay(m)} · ${m.cwd}`}>
                          <i className={`collab-chip-dot ${dot}`} />
                          <b>{m.alias}</b>
                          {m.role.trim() ? ` ${m.role.trim().split('\n')[0]}` : ''}
                        </span>
                      )
                    })}
                  </div>
                </div>
              )
            })}
            {listError && (
              <div className="form-err" data-testid="collab-list-error">
                {listError}
              </div>
            )}
          </div>
        )}

        {draft && (
          <div className="collab-form" data-testid="collab-form">
            <label>协作组名字</label>
            <input value={draft.name} maxLength={GROUP_NAME_MAX} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="例如：接口联调" data-testid="collab-name" />
            <label>协作说明（全组共享，每个成员的系统提示里都会带上）</label>
            <textarea
              className="collab-brief"
              value={draft.brief}
              maxLength={BRIEF_MAX}
              onChange={(e) => setDraft({ ...draft, brief: e.target.value })}
              placeholder="要一起做成什么、各自的边界、接口约定、怎么算完成…"
              data-testid="collab-brief"
            />
            <div className="form-hint">
              成员会话启动时这一节进系统提示；保存后在线成员会立刻收到一条"协作组更新"通知（不用重启）。
            </div>

            <label>成员（组内名是会话之间互相称呼用的；职责写给那个会话的模型看）</label>
            {draft.members.length === 0 && <div className="ag-empty">还没有成员。</div>}
            {draft.members.map((m, i) => (
              <div key={`${m.host}|${m.wslUser ?? ''}|${m.sshHost ?? ''}|${m.sessionId}`} className="collab-member" data-testid="collab-member">
                <div className="collab-member-row">
                  <input
                    className="collab-alias"
                    value={m.alias}
                    maxLength={ALIAS_MAX}
                    onChange={(e) => setMember(i, { alias: e.target.value })}
                    title="组内名（文字 / 数字 / _ - .，组内唯一）"
                    placeholder="组内名"
                    data-testid="collab-alias"
                  />
                  <span className="collab-member-sess" title={m.cwd}>
                    {m.title || m.sessionId.slice(-6)} <span className="peer-host-name">{hostOf(m)}</span>
                  </span>
                  <button className="btn small" onClick={() => removeMember(i)} title="移出协作组" data-testid="collab-member-remove">
                    ×
                  </button>
                </div>
                <textarea
                  className="collab-role"
                  value={m.role}
                  maxLength={ROLE_MAX}
                  onChange={(e) => setMember(i, { role: e.target.value })}
                  placeholder="职责：这个会话负责什么、要配合什么、不许做什么"
                  data-testid="collab-role"
                />
              </div>
            ))}

            <label>添加会话</label>
            <div className="collab-add">
              <input
                className="collab-filter"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="按标题 / 目录筛选…"
                data-testid="collab-filter"
              />
              <select value={pick} onChange={(e) => setPick(e.target.value)} data-testid="collab-pick">
                <option value="">选择要加入的会话…</option>
                {candidates.slice(0, PICK_MAX).map((x) => {
                  const owner = ownerOf.get(keyOf(x.s))
                  const disabled = !!owner && owner !== draft.id
                  return (
                    <option key={keyOf(x.s)} value={keyOf(x.s)} disabled={disabled}>
                      {x.s.title || x.s.sessionId.slice(-6)} · {hostOf(x.s)} · {x.s.cwd ?? x.ws.cwd}
                      {disabled ? `（已在「${groups.find((g) => g.id === owner)?.name ?? ''}」）` : ''}
                    </option>
                  )
                })}
                {candidates.length > PICK_MAX && (
                  <option value="" disabled>
                    还有 {candidates.length - PICK_MAX} 个会话没列出（活着的排在前面）· 用上面的筛选缩小范围
                  </option>
                )}
              </select>
              <button className="btn" onClick={addMember} disabled={!pick} data-testid="collab-add">
                添加
              </button>
            </div>
            <div className="form-hint">一个会话只能属一个协作组；被别的组占用的会话不能选。成员不会跟着协作组自动打开——要一起干活时用组上的「全部打开」一键起起来；没开着的成员收不到消息，发送方会得到"离线"回执。</div>

            {error && <div className="form-err" data-testid="collab-error">{error}</div>}
            <div className="actions">
              <button className="btn" onClick={() => setDraft(null)} disabled={saving}>
                取消
              </button>
              <button className="btn primary" onClick={save} disabled={saving} data-testid="collab-save">
                {saving ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
