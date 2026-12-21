// 自动回答（状态栏开关）：会话开着时，Claude 的 AskUserQuestion 不弹问题卡、不等用户，
// 每个问题一律回答 AUTO_ANSWER；权限类请求（Bash/Write… 以及完全放行模式下仍会拦的
// 安全确认 dangerousRemoval）也不弹卡、直接放行。人不在时任务不会卡在提问或确认上。
//
// 本地主进程（claude.ts）和远端 daemon（daemon/index.ts）的 canUseTool 都调这里：
// 在置 waiting-permission / 驱动状态机（needs-confirm + 系统通知）之前就放行，
// 所以自动答掉的提问 / 放行的确认不会闪蓝点、不会弹"需要确认"通知。

export const AUTO_ANSWER = '按你认为最佳的方式来'

export interface AutoAnswerDecision {
  behavior: 'allow'
  // 与问题卡"提交"同一形状：原入参全量带上 + 注入 answers（question 文本 → 答案串）
  updatedInput: Record<string, unknown>
}

// 入参不是带问题的 AskUserQuestion → 返回 null（调用方照常弹卡，别把人卡死在坏入参上）。
export function autoAnswerDecision(input: unknown): AutoAnswerDecision | null {
  const questions = (input as { questions?: unknown } | null | undefined)?.questions
  if (!Array.isArray(questions) || questions.length === 0) return null
  const answers: Record<string, string> = {}
  for (const q of questions) {
    if (q && typeof q === 'object' && typeof (q as { question?: unknown }).question === 'string') {
      answers[(q as { question: string }).question] = AUTO_ANSWER
    }
  }
  if (Object.keys(answers).length === 0) return null
  return { behavior: 'allow', updatedInput: { ...(input as Record<string, unknown>), answers } }
}
