// 托管配置文件（claude --settings 文件）的管理面板 + 编辑器 + 会话选用下拉。
// 文件本体在 <数据目录>/settings-files/*.json（main 侧 settingsFiles.ts 管），
// 会话里选用时填入的是完整路径——和手填路径完全同一条链路（resolveSettingsPath 合并钩子）。
import { useEffect, useState } from 'react'
import { confirm } from './confirm'

const api = (window as any).cc2desk

export interface SettingsFileMeta {
  name: string
  path: string
}

// ---- 会话里选托管文件的下拉（新建会话 / 会话设置两个弹窗共用）----
// 选中 → 把完整路径回调出去（调用方填进 settingsPath，和手填等价）。
export function SettingsFilePicker({
  onPick,
  currentPath
}: {
  onPick: (path: string) => void
  currentPath?: string
}): JSX.Element | null {
  const [files, setFiles] = useState<SettingsFileMeta[] | null>(null)
  useEffect(() => {
    void api
      .settingsFilesList()
      .then((r: { files: SettingsFileMeta[] }) => setFiles(r.files))
      .catch(() => setFiles([]))
  }, [])
  if (!files || files.length === 0) return null // 没有托管文件就不显示，不打扰
  const cur = files.find((f) => f.path === currentPath)
  return (
    <select
      className="sfp-select"
      value={cur?.name ?? ''}
      onChange={(e) => {
        const f = files.find((x) => x.name === e.target.value)
        if (f) onPick(f.path)
      }}
    >
      <option value="">选择托管配置文件…</option>
      {files.map((f) => (
        <option key={f.name} value={f.name}>
          {f.name}
        </option>
      ))}
    </select>
  )
}

// ---- 编辑器（可视化 / JSON 双模式）----
// 数据源只有一份：raw（JSON 文本）。可视化页签是固定字段表单（用户常用的几个 env
// 变量，中文描述 + 合适的输入类型），改完序列化回 raw（保留这几个字段之外的所有
// 内容，包括 env 里其它变量）；JSON 页签直接编辑文本。保存时 main 侧再校验。
//
// 固定字段的 env 值统一存字符串（claude 的 env 就是 string→string）；勾选框 → "1"，
// 取消勾选 = 删除该变量；文本/数字留空 = 删除该变量（不写进 env）。
interface FormVals {
  token: string // ANTHROPIC_AUTH_TOKEN
  baseUrl: string // ANTHROPIC_BASE_URL
  timeoutMs: string // API_TIMEOUT_MS
  disableTraffic: boolean // CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC（"1" = 勾选）
  compactWindow: string // CLAUDE_CODE_AUTO_COMPACT_WINDOW
  maxOutputTokens: string // CLAUDE_CODE_MAX_OUTPUT_TOKENS
}

const FORM_KEYS: Record<keyof FormVals, string> = {
  token: 'ANTHROPIC_AUTH_TOKEN',
  baseUrl: 'ANTHROPIC_BASE_URL',
  timeoutMs: 'API_TIMEOUT_MS',
  disableTraffic: 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  compactWindow: 'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  maxOutputTokens: 'CLAUDE_CODE_MAX_OUTPUT_TOKENS'
}

const EMPTY_FORM: FormVals = { token: '', baseUrl: '', timeoutMs: '', disableTraffic: false, compactWindow: '', maxOutputTokens: '' }

function formFromRaw(raw: string): FormVals {
  try {
    const env = (JSON.parse(raw)?.env ?? {}) as Record<string, unknown>
    const s = (k: string): string => {
      const v = env[k]
      return v == null ? '' : String(v)
    }
    return {
      token: s(FORM_KEYS.token),
      baseUrl: s(FORM_KEYS.baseUrl),
      timeoutMs: s(FORM_KEYS.timeoutMs),
      disableTraffic: !!env[FORM_KEYS.disableTraffic] && env[FORM_KEYS.disableTraffic] !== '0',
      compactWindow: s(FORM_KEYS.compactWindow),
      maxOutputTokens: s(FORM_KEYS.maxOutputTokens)
    }
  } catch {
    return { ...EMPTY_FORM }
  }
}

function EditorImpl({
  name,
  initialRaw,
  onClose,
  onSaved
}: {
  name: string
  initialRaw: string
  onClose: () => void
  onSaved: () => void
}): JSX.Element {
  const [tab, setTab] = useState<'form' | 'json'>('form')
  const [raw, setRaw] = useState(initialRaw)
  const [err, setErr] = useState('')
  const [form, setForm] = useState<FormVals>(() => formFromRaw(initialRaw))

  // 切到可视化页签时，把 JSON 页签的手改内容同步进表单
  useEffect(() => {
    if (tab === 'form') {
      setForm(formFromRaw(raw))
      try {
        JSON.parse(raw)
        setErr('')
      } catch (e) {
        setErr(`JSON 解析失败（请切回 JSON 页签修复）：${(e as Error).message}`)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab])

  // 表单 → raw：只动这几个固定字段（env 里合并、留空/取消勾选删除），其余原样保留
  const applyForm = (next: FormVals) => {
    let obj: Record<string, unknown> = {}
    try {
      const p = JSON.parse(raw)
      if (typeof p === 'object' && p !== null) obj = p
    } catch {
      obj = {}
    }
    const env: Record<string, string> = {}
    const envObj = obj.env
    if (envObj && typeof envObj === 'object' && !Array.isArray(envObj)) {
      for (const [k, v] of Object.entries(envObj as Record<string, unknown>)) {
        if (!Object.values(FORM_KEYS).includes(k)) env[k] = v == null ? '' : String(v)
      }
    }
    const setK = (key: keyof FormVals, v: string) => {
      if (v.trim()) env[FORM_KEYS[key]] = v.trim()
    }
    setK('token', next.token)
    setK('baseUrl', next.baseUrl)
    setK('timeoutMs', next.timeoutMs)
    setK('compactWindow', next.compactWindow)
    setK('maxOutputTokens', next.maxOutputTokens)
    if (next.disableTraffic) env[FORM_KEYS.disableTraffic] = '1'
    if (Object.keys(env).length) obj.env = env
    else delete obj.env
    setRaw(JSON.stringify(obj, null, 2))
  }

  const save = async () => {
    // 保存前以 raw 为准（form 页签下 raw 已随编辑同步）
    const res = await api.settingsFilesWrite(name, raw)
    if (res?.ok) {
      onSaved()
      onClose()
    } else {
      setErr(res?.error ?? '保存失败')
    }
  }

  // 数字字段只许数字（超时是毫秒；压缩窗口/最大输出是 token 数）
  const num = (v: string): string => v.replace(/[^\d]/g, '')

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal sfe-modal" onClick={(e) => e.stopPropagation()}>
        <h3>编辑配置文件：{name}</h3>
        <div className="sfe-tabs">
          <button className={`btn small ${tab === 'form' ? 'primary' : ''}`} onClick={() => setTab('form')}>
            可视化
          </button>
          <button className={`btn small ${tab === 'json' ? 'primary' : ''}`} onClick={() => setTab('json')}>
            JSON
          </button>
        </div>
        {tab === 'form' ? (
          <div className="sfe-form">
            <label>API 地址（ANTHROPIC_BASE_URL，留空 = 官方；填中转/代理地址）</label>
            <input
              value={form.baseUrl}
              placeholder="http://win10:43250/anthropic"
              onChange={(e) => { const f = { ...form, baseUrl: e.target.value }; setForm(f); applyForm(f) }}
            />
            <label>认证令牌（ANTHROPIC_AUTH_TOKEN，中转服务的 key）</label>
            <input
              type="password"
              value={form.token}
              placeholder="sk-…"
              onChange={(e) => { const f = { ...form, token: e.target.value }; setForm(f); applyForm(f) }}
            />
            <label>请求超时（API_TIMEOUT_MS，毫秒；长任务建议调大）</label>
            <input
              type="number"
              min={0}
              value={form.timeoutMs}
              placeholder="3600000"
              onChange={(e) => { const f = { ...form, timeoutMs: num(e.target.value) }; setForm(f); applyForm(f) }}
            />
            <label>自动压缩窗口（CLAUDE_CODE_AUTO_COMPACT_WINDOW，token 数；上下文达到该值即自动压缩，0 = 自动）</label>
            <input
              type="number"
              min={0}
              value={form.compactWindow}
              placeholder="131072"
              onChange={(e) => { const f = { ...form, compactWindow: num(e.target.value) }; setForm(f); applyForm(f) }}
            />
            <label>最大输出 token（CLAUDE_CODE_MAX_OUTPUT_TOKENS，单次回复上限；调小可避免 输入+输出 超过模型上下文上限）</label>
            <input
              type="number"
              min={0}
              value={form.maxOutputTokens}
              placeholder="32768"
              onChange={(e) => { const f = { ...form, maxOutputTokens: num(e.target.value) }; setForm(f); applyForm(f) }}
            />
            <label className="check-row">
              <input
                type="checkbox"
                checked={form.disableTraffic}
                onChange={(e) => { const f = { ...form, disableTraffic: e.target.checked }; setForm(f); applyForm(f) }}
              />
              关闭非必要网络请求（CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC，中转环境建议勾选）
            </label>
            <div className="form-hint">这里只列常用字段；env 里其它变量和 model / permissions 等请切到 JSON 页签编辑，保存时自动保留。</div>
          </div>
        ) : (
          <textarea
            className="sfe-json"
            spellCheck={false}
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
          />
        )}
        {err && <div className="form-err">{err}</div>}
        <div className="actions">
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn primary" onClick={() => void save()}>保存</button>
        </div>
      </div>
    </div>
  )
}

// ---- 管理面板（放应用设置弹窗里）----
export function SettingsFilesPanel(): JSX.Element {
  const [files, setFiles] = useState<SettingsFileMeta[] | null>(null)
  const [dir, setDir] = useState('')
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [editing, setEditing] = useState<{ name: string; raw: string } | null>(null)
  const [nameErr, setNameErr] = useState('')

  const refresh = () => {
    void api
      .settingsFilesList()
      .then((r: { dir: string; files: SettingsFileMeta[] }) => {
        setFiles(r.files)
        setDir(r.dir)
      })
      .catch(() => setFiles([]))
  }
  useEffect(refresh, [])

  const openEdit = (f: SettingsFileMeta) => {
    void api.settingsFilesRead(f.name).then((raw: string | null) => {
      if (raw !== null) setEditing({ name: f.name, raw })
    })
  }

  const createNew = () => {
    const n = newName.trim()
    if (!n) return
    const name = n.toLowerCase().endsWith('.json') ? n : n + '.json'
    if (files?.some((f) => f.name === name)) {
      setNameErr('同名文件已存在')
      return
    }
    setNameErr('')
    setNewName('')
    setCreating(false)
    // 新建自带两个默认值（压缩窗口 / 最大输出）；可视化页签里清空即删除，改别的值即覆盖
    setEditing({ name, raw: JSON.stringify({ env: { [FORM_KEYS.compactWindow]: '131072', [FORM_KEYS.maxOutputTokens]: '32768' } }, null, 2) + '\n' })
  }

  return (
    <div className="sfp-panel set-group">
      <div className="set-title">会话配置文件</div>
      <div className="form-hint">新建会话时 --settings 可以直接选用；存在 {dir || '数据目录/settings-files'}</div>
      <div className="sfp-list">
        {files === null ? (
          <span className="sfp-empty">读取中…</span>
        ) : files.length === 0 ? (
          <span className="sfp-empty">（还没有配置文件，点「新建」创建）</span>
        ) : (
          files.map((f) => (
            <div key={f.name} className="sfp-row">
              <span className="sfp-name">{f.name}</span>
              <button className="btn small" onClick={() => openEdit(f)}>编辑</button>
              <button
                className="btn small"
                onClick={async () => {
                  if (await confirm(`删除配置文件 ${f.name}？`)) {
                    void api.settingsFilesDelete(f.name).then(refresh)
                  }
                }}
              >
                删除
              </button>
            </div>
          ))
        )}
      </div>
      {creating ? (
        <div className="sfp-new">
          <input
            autoFocus
            value={newName}
            placeholder="文件名，如 glm（自动补 .json）"
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && createNew()}
          />
          <button className="btn" onClick={createNew} disabled={!newName.trim()}>创建</button>
          <button className="btn" onClick={() => { setCreating(false); setNewName(''); setNameErr('') }}>取消</button>
          {nameErr && <div className="form-err">{nameErr}</div>}
        </div>
      ) : (
        <button className="btn small" onClick={() => setCreating(true)}>+ 新建配置文件</button>
      )}
      {editing && (
        <EditorImpl
          name={editing.name}
          initialRaw={editing.raw}
          onClose={() => setEditing(null)}
          onSaved={refresh}
        />
      )}
    </div>
  )
}
