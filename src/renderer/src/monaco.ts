// Monaco 初始化：Vite worker 配置（?worker 导入）+ 自定义深色主题（对齐 --c2d-*）。
// 只初始化一次（幂等），FileViewer 里 import 本模块即完成 worker 注册。
import * as monaco from 'monaco-editor'
// monaco 的 exports 映射是 "./*" → "./esm/vs/*.js"，所以 worker 路径要【去掉】 esm/vs/ 前缀。
// 带 .js 后缀走更具体的 "./*.js" 映射，?worker 才能稳定解析到真实文件（不带后缀会命中预打包）。
import editorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import jsonWorker from 'monaco-editor/language/json/json.worker.js?worker'
import cssWorker from 'monaco-editor/language/css/css.worker.js?worker'
import htmlWorker from 'monaco-editor/language/html/html.worker.js?worker'
import tsWorker from 'monaco-editor/language/typescript/ts.worker.js?worker'

let inited = false

export function initMonaco(): void {
  if (inited) return
  inited = true

  self.MonacoEnvironment = {
    getWorker(_id: string, label: string) {
      switch (label) {
        case 'json':
          return new jsonWorker()
        case 'css':
        case 'scss':
        case 'less':
          return new cssWorker()
        case 'html':
        case 'handlebars':
        case 'razor':
          return new htmlWorker()
        case 'typescript':
        case 'javascript':
          return new tsWorker()
        default:
          return new editorWorker()
      }
    }
  }

  // 深色主题，对齐 --c2d-* 变量
  monaco.editor.defineTheme('c2d-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': '#0d1117',
      'editor.foreground': '#e6edf3',
      'editor.lineHighlightBackground': '#161b22',
      'editorLineNumber.foreground': '#484f58',
      'editorLineNumber.activeForeground': '#8b949e',
      'editorCursor.foreground': '#d29922',
      'editor.selectionBackground': 'rgba(210, 153, 34, 0.3)',
      'editorIndentGuide.background1': '#21262d',
      'editorWidget.background': '#161b22',
      'editorWidget.border': '#30363d',
      'input.background': '#0d1117',
      'input.border': '#30363d'
    }
  })
}

export { monaco }
