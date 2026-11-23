// P3 定时任务：到点用 headless query（不占 LiveSession）跑一次 prompt，记运行历史。
// 安全：每次运行带 maxBudgetUsd 上限（防失控烧钱）；运行中可取消（q.close()）。
// 持久化：<userData>/cc2desk-scheduler.json（任务 + 最近运行历史）。
// 调度：每个任务一个 setTimeout（到 nextRunAt 触发），触发后跑一次再排下一次；
// 应用退出时清掉所有 timer（不杀正在跑的 query——让它自然结束，避免半截写盘）。
import { app } from 'electron'
import path from 'path'
import fs from 'fs'
import type { Query } from '@anthropic-ai/claude-agent-sdk'
import type { ScheduledTask, ScheduledRun } from '../shared/types'

let sdk: typeof import('@anthropic-ai/claude-agent-sdk') | null = null
async function loadSdk(): Promise<typeof import('@anthropic-ai/claude-agent-sdk')> {
  if (!sdk) sdk = await import('@anthropic-ai/claude-agent-sdk')
  return sdk
}

const MIN_INTERVAL_MS = 60_000 // 最小间隔 60s（防误设 1s 烧钱）
const MAX_RUNS_KEPT = 50 // 运行历史最多保留条数

interface Store {
  tasks: ScheduledTask[]
  runs: ScheduledRun[]
}

let store: Store = { tasks: [], runs: [] }
// 正在运行的 query 句柄（taskId → Query），取消用
const running = new Map<string, Query>()
// 每个任务的 timer（taskId → NodeJS.Timeout）
const timers = new Map<string, NodeJS.Timeout>()
// 运行中标志（taskId → true），防同一任务并发触发
const inFlight = new Set<string>()
// 被显式取消的运行（taskId → true）。cancelRun / removeTask 关掉 query 时置位，
// execute 的 catch / finally 据此区分"用户取消"（cancelled）和"真出错"（error）——
// 不能靠 running.has 判（真出错的 query 也还在 running 里，只有 removeTask 才删）。
const cancelled = new Set<string>()

function storeFile(): string {
  return path.join(app.getPath('userData'), 'cc2desk-scheduler.json')
}

function persist(): void {
  try {
    fs.mkdirSync(path.dirname(storeFile()), { recursive: true })
    fs.writeFileSync(storeFile(), JSON.stringify(store, null, 2), 'utf8')
  } catch {
    /* 写失败不致命，本次运行仍生效 */
  }
}

// 启动时读盘。文件不存在 / 损坏 → 空。
export function loadScheduler(): void {
  try {
    const raw = fs.readFileSync(storeFile(), 'utf8')
    const j = JSON.parse(raw)
    if (Array.isArray(j.tasks)) {
      store.tasks = j.tasks.filter((t: unknown): t is ScheduledTask => {
        const x = t as ScheduledTask
        return typeof x?.id === 'string' && typeof x?.prompt === 'string' && typeof x?.cwd === 'string'
      })
    }
    if (Array.isArray(j.runs)) store.runs = j.runs as ScheduledRun[]
  } catch {
    /* 文件不存在 / 损坏 → 空 */
  }
  // 上次退出/崩溃时正在跑的运行（status 停在 'running'、无 finishedAt）→ 补记 cancelled。
  // 退出即杀 query（stopScheduler），finally 未必来得及跑，不补的话 UI 永远显示"运行中"。
  for (const r of store.runs) {
    if (r.status === 'running') {
      r.status = 'cancelled'
      r.finishedAt = r.finishedAt ?? Date.now()
    }
  }
  // 重启后：enabled 任务按 nextRunAt 重排（nextRunAt 已过 → 立即补跑一次）
  for (const t of store.tasks) {
    if (t.enabled) scheduleNext(t)
  }
}

export function getTasks(): ScheduledTask[] {
  return store.tasks
}

export function getRuns(): ScheduledRun[] {
  return store.runs
}

// 新增任务。返回新任务（含生成的 id / nextRunAt）。
export function addTask(input: {
  name: string
  prompt: string
  cwd: string
  intervalMs: number
  maxBudgetUsd: number
  enabled: boolean
}): ScheduledTask {
  const id = `sched-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const intervalMs = Math.max(MIN_INTERVAL_MS, Math.floor(input.intervalMs))
  const now = Date.now()
  const t: ScheduledTask = {
    id,
    name: input.name.trim() || '定时任务',
    prompt: input.prompt,
    cwd: input.cwd,
    intervalMs,
    maxBudgetUsd: input.maxBudgetUsd > 0 ? input.maxBudgetUsd : 5,
    enabled: input.enabled,
    nextRunAt: now + intervalMs,
    runCount: 0
  }
  store.tasks.push(t)
  if (t.enabled) scheduleNext(t)
  persist()
  return t
}

// 更新任务（只动传入字段）。改 intervalMs / enabled 会重排 timer。
export function updateTask(
  id: string,
  patch: Partial<Pick<ScheduledTask, 'name' | 'prompt' | 'cwd' | 'intervalMs' | 'maxBudgetUsd' | 'enabled'>>
): ScheduledTask | null {
  const t = store.tasks.find((x) => x.id === id)
  if (!t) return null
  if (patch.name !== undefined) t.name = patch.name.trim() || t.name
  if (patch.prompt !== undefined) t.prompt = patch.prompt
  if (patch.cwd !== undefined) t.cwd = patch.cwd
  if (patch.intervalMs !== undefined) t.intervalMs = Math.max(MIN_INTERVAL_MS, Math.floor(patch.intervalMs))
  if (patch.maxBudgetUsd !== undefined && patch.maxBudgetUsd > 0) t.maxBudgetUsd = patch.maxBudgetUsd
  const wasEnabled = t.enabled
  if (patch.enabled !== undefined) t.enabled = patch.enabled
  // 启用状态或间隔变了 → 重排
  if (t.enabled && (!wasEnabled || patch.intervalMs !== undefined)) {
    t.nextRunAt = Date.now() + t.intervalMs
    scheduleNext(t)
  } else if (!t.enabled) {
    clearTimer(t.id)
  }
  persist()
  return t
}

export function removeTask(id: string): void {
  clearTimer(id)
  // 运行中的 query 取消（避免删了任务还继续烧钱）
  const q = running.get(id)
  if (q) {
    cancelled.add(id) // 标记：这是"用户删任务"导致的取消，execute 的 catch 据此记 cancelled
    try {
      void q.close()
    } catch {
      /* ignore */
    }
    running.delete(id)
  }
  inFlight.delete(id)
  store.tasks = store.tasks.filter((t) => t.id !== id)
  persist()
}

// 立即跑一次（不等 nextRunAt）。运行中则忽略。
export function runNow(id: string): void {
  const t = store.tasks.find((x) => x.id === id)
  if (!t) return
  void execute(t)
}

// 取消某任务正在运行的 query。
export function cancelRun(id: string): void {
  const q = running.get(id)
  if (q) {
    cancelled.add(id) // 标记：用户主动取消，execute 的 catch 据此记 cancelled（而非 error）
    try {
      void q.close()
    } catch {
      /* ignore */
    }
  }
}

// 排下一次：清旧 timer，按 nextRunAt 设新 timer（已过 → 立即触发）。
function scheduleNext(t: ScheduledTask): void {
  clearTimer(t.id)
  const now = Date.now()
  const delay = Math.max(0, (t.nextRunAt ?? now + t.intervalMs) - now)
  const timer = setTimeout(() => {
    void execute(t)
  }, delay)
  // 不阻塞进程退出
  timer.unref?.()
  timers.set(t.id, timer)
}

function clearTimer(id: string): void {
  const timer = timers.get(id)
  if (timer) {
    clearTimeout(timer)
    timers.delete(id)
  }
}

// 跑一次：headless query（string prompt + bypassPermissions + 预算上限）。
// 不占 LiveSession（不进 sessions Map、不 emit 到会话事件流），独立记运行历史。
async function execute(t: ScheduledTask): Promise<void> {
  if (inFlight.has(t.id)) return // 防并发
  inFlight.add(t.id)
  t.lastRunAt = Date.now()
  t.runCount += 1
  const run: ScheduledRun = {
    taskId: t.id,
    taskName: t.name,
    startedAt: Date.now(),
    status: 'running'
  }
  store.runs.unshift(run)
  persist()

  let q: Query | null = null
  try {
    const sdkMod = await loadSdk()
    q = sdkMod.query({
      prompt: t.prompt,
      options: {
        cwd: t.cwd,
        maxBudgetUsd: t.maxBudgetUsd,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true
      }
    })
    running.set(t.id, q)
    for await (const msg of q) {
      if (msg.type === 'result') {
        const subtype = msg.subtype as string
        const isError = msg.is_error as boolean
        const status: ScheduledRun['status'] =
          subtype === 'error_max_budget_usd' ? 'budget' : isError ? 'error' : 'success'
        run.status = status
        run.costUsd = msg.total_cost_usd as number | undefined
        run.numTurns = msg.num_turns as number | undefined
        run.durationMs = msg.duration_ms as number | undefined
        // result 文本只在 success 变体上有（error 变体无 result 字段）
        run.text = msg.subtype === 'success' ? ((msg as { result?: string }).result?.slice(0, 500) ?? undefined) : undefined
        run.error = isError && subtype !== 'error_max_budget_usd' ? (msg.subtype as string) : undefined
        t.lastStatus = status
        t.lastCostUsd = run.costUsd
        t.lastError = run.error
        break
      }
    }
  } catch (e) {
    // 区分"用户取消"（cancelRun / removeTask 显式置 cancelled）和"真出错"（query 抛异常）。
    // 不能靠 running.has 判：真出错的 query 也还在 running 里（只有 removeTask 才删），
    // 否则坏 cwd 等真错误会被误标成"已取消"。
    const m = e instanceof Error ? e.message : String(e)
    if (cancelled.has(t.id)) {
      run.status = 'cancelled'
      t.lastStatus = 'cancelled'
    } else {
      run.status = 'error'
      run.error = m
      t.lastStatus = 'error'
      t.lastError = m
    }
  } finally {
    running.delete(t.id)
    inFlight.delete(t.id)
    const wasCancelled = cancelled.has(t.id)
    cancelled.delete(t.id)
    run.finishedAt = Date.now()
    // 迭代器干净结束却没收到 result（q.close() 取消 / 子进程异常退出）→ 补状态。
    // 否则 run 永远停在 'running'：UI 的"取消"按钮卡死、运行历史永远显示"运行中"。
    if (run.status === 'running') {
      if (wasCancelled) {
        run.status = 'cancelled'
        t.lastStatus = 'cancelled'
      } else {
        run.status = 'error'
        run.error = 'query 结束但未返回 result'
        t.lastStatus = 'error'
        t.lastError = run.error
      }
    }
    // 排下一次。任务在运行中被删（removeTask）→ 不再排（否则删了还继续烧钱）。
    t.nextRunAt = Date.now() + t.intervalMs
    if (t.enabled && store.tasks.some((x) => x.id === t.id)) scheduleNext(t)
    // 运行历史裁剪
    if (store.runs.length > MAX_RUNS_KEPT) store.runs.length = MAX_RUNS_KEPT
    persist()
  }
}

// 应用退出：清所有 timer + 关掉正在跑的 headless query。
// 不能"让它自然结束"——进程退出后 SDK 起的 claude CLI 子进程会变孤儿（Windows 不自动杀），
// 继续烧钱。与 stopAllSessions 一致：退出即杀，防 CLI 子进程漏网。
export function stopScheduler(): void {
  for (const id of [...timers.keys()]) clearTimer(id)
  for (const id of [...running.keys()]) {
    cancelled.add(id) // 退出导致的关闭记 cancelled（execute 的 catch 据此，不记 error）
    try {
      void running.get(id)?.close()
    } catch {
      /* ignore */
    }
  }
  running.clear()
}
