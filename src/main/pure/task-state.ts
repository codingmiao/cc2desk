// 四态任务状态机（从 hooks.ts 抽出）：纯逻辑，唯一副作用是 console.log（两端都可用）。
// hooks.ts（Electron，HTTP 钩子驱动）与远端 daemon（消息流驱动）各建一个 tracker 实例，
// import 同一份转移表，防双实现漂移（DESIGN-REMOTE.md §9 风险表）。
//
// 四态：
//   idle          空闲（已看过 / 你正盯着它完成）
//   running       进行中（提交了 prompt，还没 Stop）
//   completed     已完成（后台跑完了，你还没看）
//   needs-confirm 需确认（后台卡住等你确认权限/输入）
//
// 乱序守卫：ts = 事件发生时间戳。按 sessionId 记录已应用事件的最大 ts，丢弃更旧的，
// 防"延迟到达的 UserPromptSubmit 把已 Stop 的会话又翻回 running"。
// settled 守卫：Stop 之后、下一个 UserPromptSubmit 之前的 PreToolUse 一律视为陈旧、
// 忽略（回合末尾的 PreToolUse ts 可能比 Stop 更新但实为陈旧，会把 completed 翻回 running）。
import type { TaskState } from '../../shared/types'

export interface StateTransition {
  next: TaskState
  changed: boolean // 与当前态不同才有意义（调用方决定是否推送/通知）
  notifyKind: 'completed' | 'needs-confirm' | null // 通知交给调用方（本地 Electron 弹系统通知；daemon 不发）
}

export class TaskStateTracker {
  private state = new Map<string, TaskState>()
  private lastEventTs = new Map<string, number>()
  private settled = new Map<string, boolean>()
  private foregroundId: string | null = null

  // 按事件 + 前后台判定下一态。返回 null = 事件被守卫丢弃 / 无转移。
  apply(sessionId: string, event: string, ts?: number, notificationType?: string): StateTransition | null {
    if (!sessionId) return null
    if (typeof ts === 'number' && Number.isFinite(ts)) {
      const last = this.lastEventTs.get(sessionId)
      if (last !== undefined && ts < last) {
        console.log(`[task-state] DROP ${sessionId} ${event} ts=${ts} (last=${last})`)
        return null // 更旧的事件，丢弃
      }
      this.lastEventTs.set(sessionId, ts)
    }
    const isFg = sessionId === this.foregroundId
    let next: TaskState | null = null
    let notifyKind: 'completed' | 'needs-confirm' | null = null
    if (event === 'UserPromptSubmit') {
      // 新一轮 prompt 开始 → 回合未结束，清掉 settled（此后 PreToolUse 正常生效）。
      this.settled.delete(sessionId)
      next = 'running'
    } else if (event === 'PreToolUse') {
      // 工具开始执行 = 回合在推进。批准权限后回合恢复但不再触发 UserPromptSubmit，
      // 靠它把状态从 idle/needs-confirm 拉回 running。settled 后迟到的是陈旧的 → 忽略。
      if (this.settled.get(sessionId)) {
        console.log(`[task-state] DROP ${sessionId} PreToolUse ts=${ts} (settled)`)
        return null
      }
      next = 'running'
    } else if (event === 'Stop') {
      // 回合结束 → 置 settled；前台直接 idle，后台 completed + 通知。
      this.settled.set(sessionId, true)
      if (isFg) next = 'idle'
      else {
        next = 'completed'
        notifyKind = 'completed'
      }
    } else if (event === 'Notification') {
      // 只有"真需要确认"的通知才变蓝：permission_prompt / elicitation。
      // idle_prompt（空闲等输入）不算——否则任务跑完（橙 completed）空闲通知一来被翻蓝。
      // 黑名单只挡 idle_prompt；未知/缺失的 notification_type 默认当确认（宁可蓝，别漏）。
      const isIdle = notificationType === 'idle_prompt'
      if (!isIdle) {
        next = 'needs-confirm'
        notifyKind = 'needs-confirm'
      }
    }
    if (next === null) return null
    console.log(
      `[task-state] ${sessionId} ${event} ts=${ts} isFg=${isFg} ntype=${notificationType ?? ''} ${this.state.get(sessionId) ?? '∅'}→${next}`
    )
    const changed = this.state.get(sessionId) !== next
    if (changed) this.state.set(sessionId, next)
    return { next, changed, notifyKind }
  }

  // 显式置 idle：用户中止时调。中止不一定触发 Stop，状态机会卡在 running；
  // 同时把 lastEventTs 顶到 now，让中止后迟到的旧事件被乱序守卫丢弃。
  // 返回是否发生变化（变化才推送）。
  markIdle(sessionId: string): boolean {
    if (!sessionId) return false
    this.lastEventTs.set(sessionId, Date.now())
    // 中止后用户会发新 prompt：清掉 settled，否则新回合的 PreToolUse 会被误判为陈旧。
    this.settled.delete(sessionId)
    if (this.state.get(sessionId) === 'idle') return false
    console.log(`[task-state] markIdle ${sessionId} ${this.state.get(sessionId) ?? '∅'}→idle`)
    this.state.set(sessionId, 'idle')
    return true
  }

  // 前台切换：切到某会话 → 清它的"未读"（completed/needs-confirm → idle）。
  // running 保持。返回被清成 idle 的 sessionId 列表（调用方逐个推送）。
  setForeground(sessionId: string | null): string[] {
    this.foregroundId = sessionId
    if (!sessionId) return []
    const cur = this.state.get(sessionId)
    if (cur === 'completed' || cur === 'needs-confirm') {
      this.state.set(sessionId, 'idle')
      return [sessionId]
    }
    return []
  }

  // 退出警告用：当前处于 running / needs-confirm 的会话 id 集合。
  runningIds(): Set<string> {
    const out = new Set<string>()
    for (const [id, st] of this.state) {
      if (st === 'running' || st === 'needs-confirm') out.add(id)
    }
    return out
  }
}
