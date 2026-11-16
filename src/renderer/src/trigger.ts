// 输入框触发检测（/ 命令、@ 文件）。抄 harness ui-input-trigger/core/detect.ts 的规则。
// 纯函数，无 React/DOM。
export interface TriggerHit {
  trigger: '/' | '@'
  query: string // 触发符到光标之间的文本
  start: number // 触发符在 draft 里的下标
  position: 'leading' | 'inline'
}

const WORD_CHAR = /[\p{L}\p{N}_]/u
const WHITESPACE = /\s/u

// 触发符是否"活"：只在行首 / 空白后 / 标点之后激活；前面是字母数字下划线则不激活。
// URL 豁免：/ 在 https:/ 的 scheme 斜杠、// 的第二个斜杠都判死。
function boundaryOk(draft: string, i: number, trigger: '/' | '@'): boolean {
  if (i === 0) return true
  const prev = draft[i - 1]
  if (WHITESPACE.test(prev)) return true
  if (WORD_CHAR.test(prev)) return false
  // 标点之后允许
  if (trigger === '/') {
    // scheme 斜杠：prev 是 ':' 且再往前是字母（https:）
    if (prev === ':') {
      const before = i >= 2 ? draft[i - 2] : ''
      if (/[A-Za-z]/.test(before)) return false
    }
    // 第二个斜杠：prev 是 '/'
    if (prev === '/') return false
  }
  return true
}

// 从光标向前扫，找活的 / 或 @
export function detectTrigger(draft: string, caret: number): TriggerHit | null {
  for (let i = caret - 1; i >= 0; i--) {
    const ch = draft[i]
    if (ch === '/' || ch === '@') {
      if (!boundaryOk(draft, i, ch)) continue
      // 触发符到光标之间不能有空格（否则 token 已结束）
      const query = draft.slice(i + 1, caret)
      if (/\s/.test(query)) continue
      return { trigger: ch, query, start: i, position: i === 0 ? 'leading' : 'inline' }
    }
    // 遇到空白就停（token 边界）
    if (WHITESPACE.test(ch)) break
  }
  return null
}
