// 文件 model 缓存（按 filePath）+ 脏标记。独立成 monaco-free 小模块：
// App 的 disposeFileModel 只依赖它、不 import monaco —— 这样 FileViewer（连同
// monaco 编辑器核心，~4MB）能 React.lazy 懒加载，打开文件 tab 前不加载 monaco，
// 省启动内存 + 首屏解析。
// 类型用 any：model 实为 monaco.editor.ITextModel，但本模块不引 monaco 类型。
export const modelCache = new Map<string, any>()
export const dirtySet = new Set<string>()

// 关闭 tab 时释放 model（App 调）
export function disposeFileModel(path: string): void {
  const m = modelCache.get(path)
  if (m) {
    m.dispose()
    modelCache.delete(path)
  }
  dirtySet.delete(path)
}
