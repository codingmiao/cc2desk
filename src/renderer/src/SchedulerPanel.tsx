// P3 定时任务面板：管理 headless 定时任务（到点跑一次 prompt，不占 LiveSession）。
// 全局功能（非会话级）→ 标题栏按钮打开，仿 NewSessionModal 的 modal 结构。
// 运行在 main 进程（scheduler.ts），这里轮询 schedulerList 刷新任务 + 运行历史。
import { useEffect, useState } from 'react'
import type { ScheduledTask, ScheduledRun } from '../../shared/types'
import { confirm } from './confirm'

const api = (window as any).cc2desk

// 间隔输入用"分钟"（更直观），存盘用毫秒。最小 1 分钟。
function fmtInterval(ms: number): string {
  const m = Math.round(ms / 60000)
  if (m < 60) return `${m} 分钟`
  const h = Math.floor(m / 60)
  const rm = m % 60
  return rm ? `${h} 小时 ${rm} 分` : `${h} 小时`
}

function fmtTime(ts?: number): string {
  if (!ts) return '—'
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

const STATUS_LABEL: Record<ScheduledRun['status'], string> = {
  running: '运行中',
  success: '成功',
  error: '失败',
  budget: '超预算',
  cancelled: '已取消'
}

export function SchedulerPanel({ onClose }: { onClose: () => void }): JSX.Element {
  const [tasks, setTasks] = useState<ScheduledTask[]>([])
  const [runs, setRuns] = useState<ScheduledRun[]>([])
  // 新建表单
  const [showForm, setShowForm] = useState(false)
  const [name, setName] = useState('')
  const [prompt, setPrompt] = useState('')
  const [cwd, setCwd] = useState('')
  const [minutes, setMinutes] = useState('10')
  const [budget, setBudget] = useState('5')
  const [enabled, setEnabled] = useState(true)
  const [formErr, setFormErr] = useState('')

  // 打开时取默认 cwd（用户主目录）
  useEffect(() => {
    api.home().then((h: string) => setCwd(h))
  }, [])

  // 轮询刷新（运行在 main，这里拉最新任务 + 历史）
  useEffect(() => {
    const load = () => {
      api.schedulerList().then((r: { tasks: ScheduledTask[]; runs: ScheduledRun[] }) => {
        setTasks(r.tasks ?? [])
        setRuns(r.runs ?? [])
      })
    }
    load()
    const t = setInterval(load, 3000)
    return () => clearInterval(t)
  }, [])

  const pickDir = async () => {
    const p = await api.pickDir()
    if (p) setCwd(p)
  }

  const submit = async () => {
    setFormErr('')
    const m = parseInt(minutes, 10)
    const b = parseFloat(budget)
    if (!prompt.trim()) return setFormErr('请填写要执行的指令（prompt）。')
    if (!cwd.trim()) return setFormErr('请填写运行目录（cwd）。')
    if (!Number.isFinite(m) || m < 1) return setFormErr('间隔至少 1 分钟。')
    if (!Number.isFinite(b) || b <= 0) return setFormErr('预算上限需为正数（USD）。')
    await api.schedulerAdd({
      name: name.trim() || '定时任务',
      prompt: prompt.trim(),
      cwd: cwd.trim(),
      intervalMs: m * 60000,
      maxBudgetUsd: b,
      enabled
    })
    // 重置表单
    setName('')
    setPrompt('')
    setMinutes('10')
    setBudget('5')
    setEnabled(true)
    setShowForm(false)
  }

  const toggleEnabled = (t: ScheduledTask) => {
    void api.schedulerUpdate(t.id, { enabled: !t.enabled })
  }
  const runNow = (t: ScheduledTask) => {
    void api.schedulerRunNow(t.id)
  }
  const cancel = (t: ScheduledTask) => {
    void api.schedulerCancel(t.id)
  }
  const remove = async (t: ScheduledTask) => {
    if (await confirm(`删除定时任务「${t.name}」？`)) void api.schedulerRemove(t.id)
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal scheduler-modal" onClick={(e) => e.stopPropagation()}>
        <div className="sched-head">
          <h3>定时任务</h3>
          <button className="btn" onClick={() => setShowForm((s) => !s)}>
            {showForm ? '收起' : '+ 新建'}
          </button>
        </div>

        {showForm && (
          <div className="sched-form">
            <label>名称</label>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="如 每日构建检查" />
            <label>指令（prompt，到点发给 headless query）</label>
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="如 检查 src 下是否有 TODO，列出前 10 条"
              rows={3}
            />
            <label>运行目录（cwd）</label>
            <div className="sched-cwd-row">
              <input value={cwd} onChange={(e) => setCwd(e.target.value)} />
              <button className="btn" onClick={pickDir}>
                浏览
              </button>
            </div>
            <div className="sched-row">
              <div>
                <label>间隔（分钟）</label>
                <input value={minutes} onChange={(e) => setMinutes(e.target.value)} inputMode="numeric" />
              </div>
              <div>
                <label>单次预算上限（USD）</label>
                <input value={budget} onChange={(e) => setBudget(e.target.value)} inputMode="decimal" />
              </div>
            </div>
            <label className="sched-check">
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
              创建后立即启用
            </label>
            {formErr && <div className="sched-err">{formErr}</div>}
            <div className="actions">
              <button className="btn" onClick={() => setShowForm(false)}>
                取消
              </button>
              <button className="btn primary" onClick={submit}>
                创建
              </button>
            </div>
          </div>
        )}

        <div className="sched-list">
          {tasks.length === 0 && !showForm && <div className="sched-empty">暂无定时任务。</div>}
          {tasks.map((t) => {
            const running = runs.some((r) => r.taskId === t.id && r.status === 'running')
            return (
              <div key={t.id} className={`sched-task ${t.enabled ? '' : 'disabled'}`}>
                <div className="sched-task-top">
                  <span className="sched-task-name">{t.name}</span>
                  <label className="sched-check">
                    <input type="checkbox" checked={t.enabled} onChange={() => toggleEnabled(t)} />
                    启用
                  </label>
                </div>
                <div className="sched-task-meta">
                  每 {fmtInterval(t.intervalMs)} · 预算 ${t.maxBudgetUsd} · 已跑 {t.runCount} 次
                </div>
                <div className="sched-task-meta" title={t.cwd}>
                  {t.cwd}
                </div>
                <div className="sched-task-meta">
                  上次：
                  {t.lastStatus ? (
                    <span className={`sched-status sched-status-${t.lastStatus}`}>
                      {STATUS_LABEL[t.lastStatus]}
                      {t.lastCostUsd != null ? ` · $${t.lastCostUsd.toFixed(4)}` : ''}
                    </span>
                  ) : (
                    '—'
                  )}
                  {t.lastError ? ` · ${t.lastError.slice(0, 40)}` : ''}
                </div>
                <div className="sched-task-meta">
                  下次：{t.enabled ? fmtTime(t.nextRunAt) : '已停用'}
                </div>
                <div className="sched-task-actions">
                  {running ? (
                    <button className="btn" onClick={() => cancel(t)}>
                      取消
                    </button>
                  ) : (
                    <button className="btn" onClick={() => runNow(t)}>
                      立即运行
                    </button>
                  )}
                  <button className="btn danger" onClick={() => remove(t)}>
                    删除
                  </button>
                </div>
              </div>
            )
          })}
        </div>

        {runs.length > 0 && (
          <div className="sched-runs">
            <div className="sched-runs-title">运行历史（最近 {runs.length}）</div>
            {runs.slice(0, 20).map((r, i) => (
              <div key={i} className="sched-run">
                <span className={`sched-status sched-status-${r.status}`}>{STATUS_LABEL[r.status]}</span>
                <span className="sched-run-name">{r.taskName}</span>
                <span className="sched-run-time">{fmtTime(r.startedAt)}</span>
                {r.costUsd != null && <span className="sched-run-cost">${r.costUsd.toFixed(4)}</span>}
                {r.error && <span className="sched-run-err" title={r.error}>{r.error.slice(0, 30)}</span>}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
