// settings 路径参数清洗（从 hooks.ts 抽出）：纯字符串处理，零依赖。
// hooks.ts re-export 保兼容；远端 daemon（cc2desk-serve）import 同一份，
// 保证两端对 extraArgs 里 --settings 的抽取行为永不漂移。
// 见 DESIGN-REMOTE.md §3.3。

// 用户常把整个 flag 粘进"settings 路径"输入框（"--settings /root/x.json"，有时还带引号），
// 直接当路径读必失败 → 静默回落、用户设置被丢。这里剥掉前缀和成对外引号，只留路径。
export function normalizeSettingsPathValue(v: string): string {
  const t = v.trim()
  const m = t.match(/^--settings[=\s]+(.+)$/)
  return (m ? m[1] : t).trim().replace(/^["'](.*)["']$/, '$1')
}

// 从"额外参数"里抽出 --settings <path>。用户习惯把 --settings 放额外参数里（和老版
// cc2desk 一样），而我们会自动追加自己的 --settings（钩子文件）——两个 --settings 会
// 重复/相互覆盖（实测后者生效、用户的被丢）。抽出来交给 resolveSettingsPath 统一合并，
// 最终只保留一个 --settings。
export function extractSettingsArg(
  extraArgs?: string[]
): { rest: string[]; settingsPath?: string } {
  const rest: string[] = []
  let settingsPath: string | undefined
  const src = extraArgs ?? []
  for (let i = 0; i < src.length; i++) {
    const a = src[i]
    // 值本身是 flag（"--settings --settings /x"）说明当前这个是悬空的，丢掉让下一轮处理
    if (a === '--settings' && i + 1 < src.length && !src[i + 1].startsWith('--')) {
      settingsPath = normalizeSettingsPathValue(src[i + 1])
      i++
    } else if (a.startsWith('--settings=')) {
      const v = normalizeSettingsPathValue(a.slice('--settings='.length))
      if (v) settingsPath = v
    } else if (a === '--settings') {
      // 悬空的 --settings（末尾没跟值）：丢掉。留着会和后面自动追加的 --settings
      // 连成 "--settings --settings <ours>"，claude 把第二个 flag 当路径用。
    } else {
      rest.push(a)
    }
  }
  return { rest, settingsPath }
}
