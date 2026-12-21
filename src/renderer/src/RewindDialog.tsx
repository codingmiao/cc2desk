// /rewind（内置模式）：把代码和/或对话恢复到「发某条消息之前」，照终端里的 /rewind 做。
// 两屏：① 消息列表（用户亲手发过的每条消息一行，旧 → 新，末行是"现在"）② 确认页。
// HTML 弹窗（不用原生 confirm，见 confirm.tsx 的说明）。
//
// 数据来源：
//   列表与每行的 +/- 行数：会话 jsonl（main 的 pure/rewind.ts，不经过 SDK）。
//   确认页的文件数 / 行数、能否恢复代码：SDK 的 rewindFiles(dryRun)（文件快照在 CLI 进程里，
//   会话必须在线）。bash 里改的、手改的文件不在快照里 → 不会被恢复（与终端一致）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { HostKind, RewindFilesResult, RewindRow } from '../../shared/types'

export interface RewindSel {
  wsDir: string
  cwd: string
  sessionId: string
  host: HostKind
  wslUser?: string
  sshHost?: string
  extraArgs?: string[]
  settingsPath?: string
  fullPermissions?: boolean
  maxBudgetUsd?: number
}
// 弹窗收尾时交给 App 的结果。恢复对话 = 原地回退（对齐 CLI 的 /rewind）：App 杀掉本会话进程、
// 按 resumeAt 从回退点续起同一个会话（历史按主链重读，废弃分支不显示），被撤掉的那条消息放回输入框。
// newId = 例外：回退到第一条消息之前（没有父指针可续），开一个全新空会话并切过去。
export interface RewindOutcome {
  resumeAt?: string
  newId?: string
  draft?: string
  warn?: string
  error?: string
  // 被回退那条消息的 uuid（原地回退时 App 用它判断历史重读是否已过滤掉废弃分支）
  skipUuid?: string
}
type Kind = 'both' | 'conv' | 'code'
type Opt = Kind | 'never'
// preload 暴露的 API（见 preload/index.ts）
const api = (window as any).cc2desk

const errText = (e: unknown): string =>
  String((e && typeof e === 'object' && 'message' in e ? (e as { message?: unknown }).message : e) || e).replace(
    /^Error invoking remote method '[^']+': (Error: )?/,
    ''
  )

// 相对时间（终端里是 "25 minutes ago" 这类）
export function relTime(ts: number): string {
  if (!ts) return ''
  const d = new Date(ts)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const day = (x: Date): number => Math.floor((new Date(x).setHours(0, 0, 0, 0) as number) / 86400000)
  const diff = Math.floor((Date.now() - ts) / 1000)
  if (diff < 60) return '刚刚'
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`
  if (diff < 86400 && day(d) === day(new Date())) return `${Math.floor(diff / 3600)} 小时前`
  const dd = day(d) - day(new Date())
  if (dd === -1) return `昨天 ${hm}`
  if (dd > -7) return `${-dd} 天前`
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${hm}`
}

const baseName = (p: string): string => {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
  return i >= 0 ? p.slice(i + 1) : p
}
// "a.txt +12 −3" / "a.txt 和 b.txt +…" / "a.txt 等 3 个文件 +…"
export function diffHint(files: string[], ins: number, del: number): string {
  const n = ` +${ins} −${del}`
  if (files.length === 0) return `代码没有变化（不会恢复任何文件）`
  if (files.length === 1) return `${baseName(files[0])} ${n}`
  if (files.length === 2) return `${baseName(files[0])} 和 ${baseName(files[1])} ${n}`
  return `${baseName(files[0])} 等 ${files.length} 个文件 ${n}`
}

export function RewindDialog({
  sel,
  onClose,
  onDone
}: {
  sel: RewindSel
  onClose: () => void
  onDone: (r: RewindOutcome) => void
}) {
  const [rows, setRows] = useState<RewindRow[] | null>(null) // null = 正在读
  const [loadErr, setLoadErr] = useState('')
  const [idx, setIdx] = useState(-1) // 列表里选中第几行（含末尾的"现在"）
  const [confirming, setConfirming] = useState(false)
  const [dry, setDry] = useState<{ state: 'pending' } | { state: 'ok'; r: RewindFilesResult } | { state: 'failed'; msg: string }>({ state: 'pending' })
  const [working, setWorking] = useState(false)
  const [err, setErr] = useState('')
  // 确认页的默认/悬停项：决定提示区显示什么
  const [opt, setOpt] = useState<Opt>('both')
  const listRef = useRef<HTMLDivElement>(null)
  const optRef = useRef<HTMLDivElement>(null)
  const reqSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++reqSeq.current
    setRows(null)
    setLoadErr('')
    try {
      const rs = (await api.rewindList(sel.wsDir, sel.sessionId, sel.host, sel.wslUser, sel.sshHost)) as RewindRow[]
      if (seq !== reqSeq.current) return
      setRows(rs)
    } catch (e) {
      if (seq !== reqSeq.current) return
      setLoadErr(errText(e))
      setRows([])
    }
  }, [sel])
  useEffect(() => {
    void load()
  }, [load])

  // 总行数 = 消息行 + 末尾的"现在"
  const total = (rows?.length ?? 0) + 1
  useEffect(() => {
    if (rows) setIdx(total - 1) // 默认停在"现在"（与终端一致）
  }, [rows, total])
  // 列表里选中行滚到可见
  useEffect(() => {
    if (confirming) return
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${idx}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [idx, confirming])
  // 确认页：焦点落到默认项上
  // 试算结果出来时默认项可能变（没有可恢复的代码 → 只有"恢复对话"）→ 那一刻重新把焦点放到默认项上
  useEffect(() => {
    if (confirming) optRef.current?.querySelector<HTMLElement>('[data-default="1"]')?.focus()
  }, [confirming, dry.state === 'ok'])

  const row = idx >= 0 && rows ? rows[idx] : undefined
  // 能恢复代码 = 试算通过且有文件要动（没有代码改动的消息只给"恢复对话"，与终端一致）
  const canCode = dry.state === 'ok' && dry.r.canRewind && (dry.r.filesChanged?.length ?? 0) > 0

  const openConfirm = useCallback(() => {
    if (!row) return // "现在"：已经在最新处，没什么可回退
    setConfirming(true)
    setDry({ state: 'pending' })
    setErr('')
    setOpt('both')
    api
      .rewindDryRun(sel.sessionId, row.uuid)
      .then((r: RewindFilesResult) => setDry({ state: 'ok', r }))
      .catch((e: unknown) => setDry({ state: 'failed', msg: errText(e) }))
  }, [row, sel.sessionId])

  const back = useCallback(() => {
    setConfirming(false)
    setErr('')
    reqSeq.current++ // 试算晚到的结果作废
  }, [])

  const run = useCallback(
    async (kind: Kind) => {
      if (!row) return
      setWorking(true)
      setErr('')
      let warn = ''
      try {
        if (kind !== 'conv') {
          const r = (await api.rewindFiles(sel.sessionId, row.uuid)) as RewindFilesResult
          if (!r.canRewind) throw new Error(r.error || '没有找到这条消息的文件快照')
          if (r.skippedLinks) warn = `代码已恢复，但有 ${r.skippedLinks} 个文件因为是符号链接或硬链接被跳过（保持原样）。`
        }
        if (kind === 'code') {
          onDone(warn ? { warn } : {})
          return
        }
        // 恢复对话：原地回退，同一个会话从回退点继续（对齐 CLI 的 /rewind）。jsonl 不截断，
        // 旧尾巴成为废弃分支；App 负责杀进程、按 resumeAt 续起、重读历史（主链过滤后不显示废弃分支）。
        // 上一条为空（所选是第一条消息）没有父指针可续 → 例外：开一个全新空会话。
        if (row.parentUuid) {
          onDone({ resumeAt: row.parentUuid, draft: row.text, warn: warn || undefined, skipUuid: row.uuid })
        } else {
          try {
            const newId = (await api.startSessionIdle({
              host: sel.host,
              cwd: sel.cwd,
              extraArgs: sel.extraArgs,
              settingsPath: sel.settingsPath,
              wslUser: sel.wslUser,
              sshHost: sel.sshHost,
              fullPermissions: sel.fullPermissions,
              maxBudgetUsd: sel.maxBudgetUsd
            })) as string
            onDone({ newId, draft: row.text, warn: warn || undefined })
          } catch (e) {
            onDone({ error: `${kind === 'both' ? '代码已恢复，但恢复对话失败' : '恢复对话失败'}：${errText(e)}` })
          }
        }
      } catch (e) {
        setErr(errText(e))
        setWorking(false)
      }
    },
    [row, sel, onDone]
  )

  // 键盘（捕获阶段，只在本弹窗打开期间生效，并拦住主应用的全局快捷键）：
  //   列表：↑↓ 换行、Enter 进确认页、Esc 关闭；确认页：↑↓ 换项、Enter 执行、Esc 回列表
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (working) {
        if (e.key === 'Escape' || e.key === 'Enter') e.preventDefault()
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        if (confirming) back()
        else onClose()
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault()
        e.stopImmediatePropagation()
        const d = e.key === 'ArrowUp' ? -1 : 1
        if (confirming) {
          // ↑↓ 只在几个恢复项之间转（「算了」= Esc / 点它）
          const order: Opt[] = canCode ? ['both', 'conv', 'code'] : ['conv']
          setOpt((o) => order[(order.indexOf(o) + d + order.length) % order.length])
        } else {
          setIdx((i) => Math.min(total - 1, Math.max(0, i + d)))
        }
      } else if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault()
        e.stopImmediatePropagation()
        if (confirming) {
          if (opt === 'never') back()
          else void run(opt as Kind)
        } else if (loadErr) {
          void load()
        } else openConfirm()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [working, confirming, canCode, opt, total, loadErr, back, onClose, load, run, openConfirm])

  // 关闭时焦点还给打开前的元素（通常是输入框）
  const prevFocus = useRef<HTMLElement | null>(null)
  useEffect(() => {
    prevFocus.current = document.activeElement as HTMLElement | null
    return () => prevFocus.current?.focus?.()
  }, [])

  // 确认页的提示区
  const files = dry.state === 'ok' ? dry.r.filesChanged ?? [] : []
  const hint = useMemo((): string[] => {
    const out: string[] = []
    if (opt === 'never' || opt === 'code') out.push('对话保持不变。')
    if (opt === 'never') return out
    if (opt === 'both' || opt === 'conv') out.push('对话回退到这条消息之前，从这里重新开始（会话还是同一个）。')
    if (opt === 'both' || opt === 'code') {
      if (canCode) out.push(`代码将恢复：${diffHint(files, dry.r.insertions ?? 0, dry.r.deletions ?? 0)}`)
      else out.push('代码保持不变。')
    } else out.push('代码保持不变。')
    return out
  }, [opt, canCode, files, dry])

  const opts: { k: Kind | 'never'; label: string; dft?: boolean }[] = [
    ...(canCode ? [{ k: 'both' as Kind, label: '恢复代码和对话', dft: true }] : []),
    { k: 'conv' as Kind, label: '恢复对话', dft: !canCode },
    ...(canCode ? [{ k: 'code' as Kind, label: '仅恢复代码' }] : []),
    { k: 'never' as const, label: '算了' }
  ]

  return (
    <div
      className="modal-backdrop rewind-backdrop"
      data-testid="rewind-dialog"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !working) onClose()
      }}
    >
      <div className="modal rewind-modal" role="dialog" aria-modal="true" aria-label="回退">
        {confirming && row ? (
          <>
            <h3>确认要把代码和/或对话恢复到你发这条消息之前：</h3>
            <div className="rewind-msg" data-testid="rewind-msg">
              <div className="rewind-msg-time">{relTime(row.ts)}</div>
              <div className="rewind-msg-text">{row.text}</div>
            </div>
            {dry.state === 'pending' && <div className="rewind-note">正在确认代码能否恢复…</div>}
            {dry.state === 'failed' && (
              <div className="rewind-note rewind-warn">
                ⚠ 代码无法恢复（{dry.msg || '会话不在线'}），这里只能恢复对话。
              </div>
            )}
            <div className="rewind-opts" ref={optRef}>
              {opts.map((o) => (
                <button
                  key={o.k}
                  className={`btn rewind-opt${o.k === opt ? ' focused' : ''}${o.k === 'never' ? ' rewind-never' : o.dft ? ' primary' : ''}`}
                  data-k={o.k}
                  data-default={o.dft ? 1 : undefined}
                  disabled={working}
                  onMouseEnter={() => setOpt(o.k as Opt)}
                  onFocus={() => setOpt(o.k as Opt)}
                  onClick={() => (o.k === 'never' ? back() : void run(o.k))}
                >
                  {o.label}
                </button>
              ))}
            </div>
            <div className="rewind-hints" data-testid="rewind-hints">
              {hint.map((h, i) => (
                <div key={i}>{h}</div>
              ))}
            </div>
          </>
        ) : (
          <>
            <h3>回退</h3>
            <div className="rewind-sub">把代码和/或对话恢复到你发某条消息之前的状态。</div>
            {rows === null ? (
              <div className="rewind-note">正在读取会话…</div>
            ) : loadErr ? (
              <div className="rewind-note">
                <div className="rewind-warn">读取会话失败：{loadErr}</div>
                <div className="rewind-retry">按 Enter 重试</div>
              </div>
            ) : rows.length === 0 ? (
              <div className="rewind-note">还没有可以回退的消息。</div>
            ) : (
              <div className="rewind-list" ref={listRef}>
                {rows.map((r, i) => (
                  <div
                    key={r.uuid}
                    className={`rewind-row${i === idx ? ' focused' : ''}`}
                    data-idx={i}
                    data-testid="rewind-row"
                    onMouseEnter={() => setIdx(i)}
                    onClick={() => {
                      setIdx(i)
                      if (i === idx) openConfirm()
                    }}
                  >
                    <div className="rewind-row-text">{r.text}</div>
                    <div className="rewind-row-stat">
                      {r.files === 0 ? '无代码改动' : `${baseName(r.file ?? '')}${r.files > 1 ? ` 等 ${r.files} 个文件` : ''}  +${r.insertions} −${r.deletions}`}
                      <span className="rewind-row-time"> · {relTime(r.ts)}</span>
                    </div>
                  </div>
                ))}
                <div
                  className={`rewind-row rewind-row-now${idx === rows.length ? ' focused' : ''}`}
                  data-idx={rows.length}
                  data-testid="rewind-row-now"
                  onMouseEnter={() => setIdx(rows.length)}
                  onClick={() => setIdx(rows.length)}
                >
                  <div className="rewind-row-text">现在</div>
                  <div className="rewind-row-stat">已经在最新处</div>
                </div>
              </div>
            )}
            <div className="rewind-hints">
              <div>↑↓ 选择，Enter 查看，Esc 关闭。回退不影响手动编辑或通过 bash 修改的文件。</div>
            </div>
          </>
        )}
        {err && (
          <div className="rewind-note rewind-warn" data-testid="rewind-err">
            恢复失败：{err}
          </div>
        )}
        {confirming && (
          <div className="actions">
            <button className="btn" disabled={working} onClick={back}>
              返回
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
