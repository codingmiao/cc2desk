// TUI 模式：xterm.js 渲染 + node-pty 驱动的真交互 claude。
// 键盘输入 → pty:write；pty 输出 → term.write；尺寸变化 → pty:resize。
//
// 生命周期（关键）：pty 由主进程按 ptyId 常驻，跟"当前显示谁"解耦。
// 本组件挂载 = 订阅该 ptyId 的输出 + 幂等 startPty（已活着就复用）；
// 卸载【不】停 pty —— 切走只是把视图隐藏（display:none），进程继续跑，
// 切回时复用同一个 xterm，滚动历史保留，不会"重开"。
// 只有右键"关闭"才 ptyStop。
import { useEffect, useRef, useState } from 'react'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import type { HostKind } from '../../shared/types'
import { ContextMenu } from './ContextMenu'
import { copyText, pasteText } from './clipboard'

const api = (window as any).cc2desk

// 终端里识别"文件路径"并做成可点击链接（点击 → onOpenFile，Phase 2 接 Monaco 查看器）。
// 两种可点 token（与可视化 looksLikeFilePath 对齐，且更宽松，保证 TUI 能点的 ⊇ 可视化）：
//  1) 带分隔符的路径（a/b、D:\x\y、/mnt/d/x、/mydata/tmp/demo1）——有分隔符即视为路径，
//     末段扩展名可有可无（目录 /mydata/tmp/demo1 无扩展名也能点，与可视化一致）
//  2) 裸文件名（data.json、build_vs.bat、analyze_results.py）——带 2+ 字母扩展名即视为文件
//     （排除版本号 1.2.3 这类纯数字；首字符不含 '-'，避免把 "- foo.py" 的破折号吞进来）
// 排除 URL（前面有 ://）。
const PATH_RE =
  /(?:[A-Za-z]:[\\/]|[./]?\/)?[A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)+\b|(?<![A-Za-z0-9_.\/\\])[A-Za-z0-9_.][A-Za-z0-9_.-]*\.[A-Za-z]{2,}\b/g

// 按 cell 重建行字符串，并记录每个字符的起止 cell 列号（1-based，含）。
// 关键：宽字符（CJK）占 2 个 cell 但只发 1 个 JS 字符，所以字符串下标 ≠ cell 列号，
// 前面每个宽字符都会让链接整体左移。这里逐 cell 走，把字符下标映射到 cell 列号。
// 返回 { text, starts, ends }：text 与 translateToString(true) 一致（trim 尾部空格），
// starts[i]/ends[i] = 第 i 个字符的起始/结束 cell 列号（宽字符 ends = starts+1）。
function lineToCells(line: any): { text: string; starts: number[]; ends: number[] } {
  const starts: number[] = []
  const ends: number[] = []
  let text = ''
  const len = Math.min(line.length, 4096)
  for (let c = 0; c < len; c++) {
    const cell = line.getCell(c)
    if (!cell) break
    const w = cell.getWidth()
    if (w === 0) continue // 宽字符的 continuation cell，不产生字符
    const ch = cell.getChars()
    starts.push(c + 1) // 1-based 起始 cell
    ends.push(c + w) // 1-based 结束 cell（宽字符占 2 格）
    text += ch
  }
  // 对齐 translateToString(true)：trim 尾部空格
  let end = text.length
  while (end > 0 && text[end - 1] === ' ') end--
  return { text: text.slice(0, end), starts: starts.slice(0, end), ends: ends.slice(0, end) }
}

function findFileLinks(line: any, row: number, onOpenFile?: (p: string) => void): any[] {
  const { text, starts, ends } = lineToCells(line)
  const links: any[] = []
  PATH_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = PATH_RE.exec(text)) !== null) {
    const path = m[0]
    // 跳过 URL：匹配前是 ':'（:// 的尾巴，如 https://x/y.ts）或前面窗口里有 ://
    if (text[m.index - 1] === ':' || text.slice(Math.max(0, m.index - 8), m.index).includes('://')) continue
    // xterm 6.x 新 ILink API：range 是 {start:{x,y},end:{x,y}}（x/y 都 1-based cell 列号，含）。
    // 用 starts/ends 把字符下标换算成 cell 列号（宽字符会占多列）。
    const startCell = starts[m.index]
    if (!startCell) continue
    const endCell = ends[m.index + path.length - 1] // 匹配最后一个字符的结束 cell
    links.push({
      range: {
        start: { x: startCell, y: row },
        end: { x: endCell, y: row }
      },
      text: path,
      activate: () => onOpenFile?.(path),
      decorations: { pointerCursor: true, underline: true }
    })
  }
  return links
}

interface Props {
  ptyId: string
  cwd: string
  resumeId?: string
  host: HostKind
  visible: boolean
  extraArgs?: string[]
  settingsPath?: string
  wslUser?: string
  fullPermissions?: boolean
  // detail：没起来时的人话原因（见 shared/start-fail classifyPtyTail），正常退出不带
  onExit?: (code: number, detail?: string) => void
  onOpenFile?: (path: string) => void
}

export function Terminal({
  ptyId,
  cwd,
  resumeId,
  host,
  visible,
  extraArgs,
  settingsPath,
  wslUser,
  fullPermissions,
  onExit,
  onOpenFile
}: Props): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<XTerm | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  // fit + resize 的闭包（读 visibleRef），供挂载 effect 和 ptyStart 完成后复用
  const doFitRef = useRef<() => void>(() => {})
  const onExitRef = useRef(onExit)
  onExitRef.current = onExit
  const onOpenFileRef = useRef(onOpenFile)
  onOpenFileRef.current = onOpenFile
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  // extraArgs / settingsPath 每会话稳定（来自 selection），用 ref 读，避免进 effect deps 导致每次渲染重建 xterm
  const extraArgsRef = useRef(extraArgs)
  extraArgsRef.current = extraArgs
  const settingsPathRef = useRef(settingsPath)
  settingsPathRef.current = settingsPath
  const wslUserRef = useRef(wslUser)
  wslUserRef.current = wslUser
  const fullPermissionsRef = useRef(fullPermissions)
  fullPermissionsRef.current = fullPermissions
  // 右键菜单（复制选区 / 粘贴进 pty）
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  // 剪贴板状态（右键菜单按内容显示"粘贴"/"粘贴图片"）：打开菜单时探测一次。
  const [clipState, setClipState] = useState<{ hasImage: boolean; hasText: boolean }>({
    hasImage: false,
    hasText: false
  })
  const [clipReady, setClipReady] = useState(false)

  // 把一段文本 bracketed-paste 进 TUI 输入框（和右键"粘贴"同一套 LF/转义处理）。
  // 贴图走"存盘 + 路径引用"：stream-json 之外，TUI 里 claude 也是用 Read 看图，
  // 所以把图片存到 cwd 下、把路径打进输入框，claude 就能 Read 到。
  const pastePathToPty = (p: string) => {
    const term = termRef.current
    const safe = p.replace(/\r\n?/g, '\n').replace(/\x1b/g, '␛')
    const bp = (term as any)?._core?.coreService?.decPrivateModes?.bracketedPasteMode
    if (bp) api.ptyWrite(ptyId, '\x1b[200~' + safe + '\x1b[201~')
    else api.ptyWrite(ptyId, safe)
  }
  // 从剪贴板读图（Electron 原生，任意格式）→ 存盘 → 路径打进输入框。
  const pasteImageFromClipboard = async () => {
    try {
      const img = await api.readClipboardImage()
      if (!img?.data) return
      const res = await api.savePastedImage(cwd, host, img.data, img.mime)
      if (res?.path) pastePathToPty(res.path)
    } catch (err) {
      console.error('[cc2desk] TUI 粘贴图片失败', err)
    }
  }

  // 重绘：TUI 偶尔字符错位（xterm 显示与 pty 实际状态失步，如 resize 中途 / 宽字符 / 漏转义）。
  // 给 claude 发一次 SIGWINCH（resize 事件）让它全屏重画。先缩 1 列再恢复，确保 ConPTY 触发
  // resize（同尺寸 resize 可能不广播）；claude(ink) 收到 SIGWINCH 会重画整个界面，错位即恢复。
  // 两次 resize 之间留 60ms：太快（rAF ~16ms）会被 ConPTY/ink 合并成"净零变化"而跳过重画
  // （实测偶发失效；拖窗口之所以总有效，是因为尺寸是持续变化、分多次广播的）。
  const redraw = () => {
    const term = termRef.current
    if (!term) return
    api.ptyResize(ptyId, Math.max(1, term.cols - 1), term.rows)
    // 恢复时重读当前尺寸：60ms 窗口内窗口可能被拖动，用点击时的旧值会 resize 错
    setTimeout(() => {
      const t = termRef.current
      if (t) api.ptyResize(ptyId, t.cols, t.rows)
    }, 60)
  }

  useEffect(() => {
    const hostEl = hostRef.current
    if (!hostEl) return

    const term = new XTerm({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: "'JetBrains Mono', 'Cascadia Code', Consolas, 'Microsoft YaHei', monospace",
      theme: {
        background: '#0d1117',
        foreground: '#e6edf3',
        cursor: '#d29922',
        selectionBackground: 'rgba(210, 153, 34, 0.3)'
      },
      // 5000 → 1000：每个挂载终端的 scrollback 缓冲常驻内存（canvas + 行缓冲），
      // 多开终端时是内存大头。claude 全屏 TUI 本无 scrollback（滚轮已特判发 PageUp/Down），
      // 1000 行对"回看"足够，且切走保留 scrollback 的语义不变。
      scrollback: 1000
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(hostEl)
    termRef.current = term
    fitRef.current = fit

    // 滚轮翻页：全屏 TUI（claude）没有 scrollback，xterm 默认把滚轮翻译成 ↑/↓ 方向键
    // 发给 pty，而 claude 的 TUI 只认 PageUp/PageDown，于是滚轮"没反应"（PageUp/PageDown
    // 键能翻、滚轮不能）。这里接管滚轮：无 scrollback 时直接发 PageUp/PageDown
    // （\x1b[5~ / \x1b[6~），返回 false 让 xterm 别再发方向键；有 scrollback 返回 true，
    // 走 xterm 默认滚动。hasScrollback 是 xterm 内部判断滚轮行为的同一依据。
    term.attachCustomWheelEventHandler((ev) => {
      // hasScrollback 是 xterm 运行时 getter（typings 没暴露），按 any 读
      if (!(term.buffer.active as any).hasScrollback) {
        if (ev.deltaY === 0) return false
        api.ptyWrite(ptyId, ev.deltaY < 0 ? '\x1b[5~' : '\x1b[6~')
        return false
      }
      return true
    })

    // 文件路径 → 可点击链接（点击走 onOpenFile，与可视化模式同一入口）
    term.registerLinkProvider({
      provideLinks: (row, cb) => {
        // row 是 1-based buffer 行号（xterm 传 e.y）；getLine 要 0-based
        const line = term.buffer.active.getLine(row - 1)
        if (!line) return cb([])
        const links = findFileLinks(line, row, (p) => onOpenFileRef.current?.(p))
        cb(links)
      }
    })

    // 贴图（Ctrl+V 图片）：xterm 的 paste 只读文本，图片到不了 pty。在 host 上
    // 用捕获阶段拦 paste（xterm 自己的 paste 监听在它内部隐藏 textarea 上，捕获先跑），
    // 剪贴板有图就存盘 + 把路径 bracketed-paste 进输入框（claude 用 Read 看图）。
    // 有文本 = 用户在粘文本，不拦，走 xterm 默认文本粘贴。
    const onPasteCapture = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items
      const list = items ? Array.from(items) : []
      const hasImage = list.some((it) => it.type.startsWith('image/'))
      const hasText = list.some((it) => it.type.startsWith('text/'))
      if (hasImage || !hasText) {
        e.preventDefault()
        e.stopPropagation()
        void pasteImageFromClipboard()
      }
    }
    hostEl.addEventListener('paste', onPasteCapture, true)

    // 中文输入卡白块（xterm 特有的 CJK 渲染残留；原生终端干净，已确认非 claude 问题）。
    // 打中文停顿 ~300ms 后调 term.refresh() 重画 xterm 自己的 buffer——不碰 claude、不改尺寸、
    // 不闪。若白块是 buffer 层脏 cell（refresh 清不掉），再退回 SIGWINCH 全屏重画（见 redraw）。
    let cjkRefreshTimer: ReturnType<typeof setTimeout> | undefined
    const scheduleCjkRefresh = (data: string) => {
      // 只关心 CJK（基本区 + 扩展 A + CJK 标点 + 全角），英文/命令输入不触发
      if (!/[⺀-⿿一-鿿　-〿＀-￯]/.test(data)) return
      if (cjkRefreshTimer) clearTimeout(cjkRefreshTimer)
      cjkRefreshTimer = setTimeout(() => {
        cjkRefreshTimer = undefined
        const t = termRef.current
        if (!t || !visibleRef.current) return
        t.refresh(0, t.rows - 1)
      }, 300)
    }
    // 键盘 → pty
    const dataSub = term.onData((data) => {
      api.ptyWrite(ptyId, data)
      scheduleCjkRefresh(data)
    })
    // 尺寸 → pty。隐藏时（display:none）fit 会算出 0 尺寸，不能 resize 到 0，
    // 否则切回时 claude 全屏 TUI 不会重绘（它空闲时不主动重画）。
    const doResize = () => {
      if (!visibleRef.current) return
      try {
        fit.fit()
        api.ptyResize(ptyId, term.cols, term.rows)
      } catch {
        /* ignore */
      }
    }
    doFitRef.current = doResize
    const ro = new ResizeObserver(doResize)
    ro.observe(hostEl)

    // pty 输出 → 终端（按稳定 ptyId 匹配；同一 ptyId 只有一个挂载实例）
    const offPty = api.onPtyEvent((ev: any) => {
      if (ev.ptyId !== ptyId) return
      if (ev.type === 'pty:data') term.write(ev.data)
      else if (ev.type === 'pty:exit') onExitRef.current?.(ev.code, ev.detail)
    })

    // 起 pty（幂等：已活着就复用）。host 决定起法：windows=cmd /c claude，wsl=wsl.exe 驱动。
    // pty 按默认 100×30 spawn，claude 会先按 100 列画界面；挂载时的 rAF fit 跑在 spawn 完成
    // 之前，resize 落空（main 里还没有这个 session）→ 非最大化时显示区 <100 列，横线折行，
    // 要拖一下窗口触发 re-fit 才恢复。这里等 ptyStart resolve（spawn 完成）后再 fit 一次，
    // 把 pty 尺寸对齐到真实显示宽度。
    void api
      .ptyStart(
        ptyId,
        cwd,
        resumeId,
        host,
        extraArgsRef.current,
        settingsPathRef.current,
        wslUserRef.current,
        fullPermissionsRef.current
      )
      .then(() => doFitRef.current())

    // 可见时聚焦
    if (visibleRef.current) term.focus()

    return () => {
      if (cjkRefreshTimer) clearTimeout(cjkRefreshTimer)
      hostEl.removeEventListener('paste', onPasteCapture, true)
      dataSub.dispose()
      ro.disconnect()
      offPty()
      term.dispose()
      termRef.current = null
      fitRef.current = null
      // 注意：这里【不】调 api.ptyStop —— pty 由主进程常驻，切走不杀进程
    }
  }, [ptyId, cwd, resumeId, host])

  // 切回可见时重新 fit + 聚焦（隐藏期间尺寸可能变了）
  useEffect(() => {
    if (!visible) return
    const term = termRef.current
    const fit = fitRef.current
    if (!term || !fit) return
    // 下一帧再 fit，等 display 从 none 恢复、拿到真实尺寸
    const raf = requestAnimationFrame(() => {
      try {
        fit.fit()
        api.ptyResize(ptyId, term.cols, term.rows)
        term.focus()
      } catch {
        /* ignore */
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [visible, ptyId])

  return (
    <>
      <div
        className="tui-host"
        ref={hostRef}
        onContextMenu={(e) => {
          e.preventDefault()
          setMenu({ x: e.clientX, y: e.clientY })
          // 探测剪贴板（有图/有文本），菜单据此显示"粘贴"/"粘贴图片"
          setClipReady(false)
          void api
            .clipboardState()
            .then((s: { hasImage: boolean; hasText: boolean }) => {
              setClipState(s)
              setClipReady(true)
            })
            .catch(() => setClipReady(true))
        }}
      />
      {/* 底部 42px 占位：给输入法候选框留空间。真实 flex 兄弟（flex-shrink:0），
          把 .tui-host 的 flex:1 可用高度实打实压掉 42px → FitAddon 行数减少。
          右下角放「重绘」按钮：TUI 偶发字符错位时点一下，全屏重画恢复。 */}
      <div className="tui-im-space">
        <button className="tui-redraw-btn" onClick={redraw} title="终端字符错位时点一下全屏重画">
          重绘
        </button>
      </div>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={(() => {
            const items: { label: string; disabled?: boolean; onClick: () => void }[] = [
              {
                label: '复制',
                disabled: !termRef.current?.getSelection(),
                onClick: () => copyText(termRef.current?.getSelection() ?? '')
              }
            ]
            // 按剪贴板内容显示粘贴项：有文本→"粘贴"，有图→"粘贴图片"，都有→两个都显示。
            // 探测没完成前（clipReady=false）不显示，避免闪现上一次的旧项。
            if (clipReady) {
              if (clipState.hasText) {
                items.push({
                  label: '粘贴',
                  onClick: async () => {
                    // 习惯：选中了文字就直接粘选区（省掉"复制"那一步）；没选区才读剪贴板。
                    const t = termRef.current?.getSelection() || (await pasteText())
                    if (t) {
                      // 自己拼 bracketed paste，不用 term.paste()：xterm 的 paste() 会把换行
                      // 归一成 \r（CR），而真实终端在 bracketed paste 里发的是 \n（LF）。
                      // pty 里 CR 就是"回车"，claude TUI 即使看到 \x1b[200~ 包裹，遇到第一个
                      // CR 也会当回车执行第一行。这里统一用 LF，多行文本才整段进输入框。
                      const bp = (termRef.current as any)?._core?.coreService
                        ?.decPrivateModes?.bracketedPasteMode
                      if (bp) {
                        // \r\n / \r → \n；\x1b → ␛ 防止粘贴内容里的转义序列提前闭合 bracket
                        const safe = t.replace(/\r\n?/g, '\n').replace(/\x1b/g, '␛')
                        const payload = '\x1b[200~' + safe + '\x1b[201~'
                        api.ptyWrite(ptyId, payload)
                      } else {
                        api.ptyWrite(ptyId, t)
                      }
                    }
                    // 右键菜单项是终端外的 div，点它会抢走 xterm 隐藏 textarea 的焦点；
                    // 粘完不 focus 回去就得再点一下终端才能敲字/回车。等菜单关闭后再 focus。
                    requestAnimationFrame(() => termRef.current?.focus())
                  }
                })
              }
              if (clipState.hasImage) {
                items.push({
                  label: '粘贴图片',
                  onClick: () => {
                    void pasteImageFromClipboard()
                    requestAnimationFrame(() => termRef.current?.focus())
                  }
                })
              }
            }
            return items
          })()}
        />
      )}
    </>
  )
}
