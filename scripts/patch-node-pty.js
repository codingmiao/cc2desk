// 给 node-pty 的 conpty_console_list_agent 打补丁（幂等）。
//
// 背景：Windows ConPTY 竞态下 getConsoleProcessList 会偶发抛 "AttachConsole failed"。
// 原生调用抛错时，这个 fork 出来的子进程会以未捕获异常崩溃，把整段堆栈打到继承的
// stderr（看着像主进程崩了），父进程还得等 5s 超时才兜底。补丁把原生调用包进
// try/catch，失败时兜底成 [shellPid]（与父进程超时兜底一致）并干净退出。
//
// node_modules 会被 npm install / npm ci 清掉，所以用 postinstall 重新打。
// 幂等：已打过（含标记注释）就跳过。
const fs = require('fs')
const path = require('path')

const file = path.join(__dirname, '..', 'node_modules', 'node-pty', 'lib', 'conpty_console_list_agent.js')

try {
  const src = fs.readFileSync(file, 'utf8')
  if (src.includes('AttachConsole 在 ConPTY 竞态下')) {
    console.log('[patch-node-pty] 已打过补丁，跳过')
    return
  }
  const old =
    'var shellPid = parseInt(process.argv[2], 10);\n' +
    'var consoleProcessList = getConsoleProcessList(shellPid);\n' +
    'process.send({ consoleProcessList: consoleProcessList });\n' +
    'process.exit(0);'
  const next =
    'var shellPid = parseInt(process.argv[2], 10);\n' +
    '// AttachConsole 在 ConPTY 竞态下会偶发失败（"AttachConsole failed"）。\n' +
    '// 原生调用抛错时若放任不管，这个 fork 出来的子进程会以未捕获异常崩溃，\n' +
    '// 把整段堆栈打到继承的 stderr（看着像主进程崩了），父进程还得等 5s 超时兜底。\n' +
    '// 这里兜底成 [shellPid]（与父进程超时兜底一致）并干净退出。\n' +
    'var consoleProcessList;\n' +
    'try {\n' +
    '    consoleProcessList = getConsoleProcessList(shellPid);\n' +
    '}\n' +
    'catch (e) {\n' +
    '    consoleProcessList = [shellPid];\n' +
    '}\n' +
    'process.send({ consoleProcessList: consoleProcessList });\n' +
    'process.exit(0);'
  if (!src.includes(old)) {
    console.warn('[patch-node-pty] 未找到预期源码（node-pty 版本可能变了），跳过。请手动检查 conpty_console_list_agent.js')
    return
  }
  fs.writeFileSync(file, src.replace(old, next), 'utf8')
  console.log('[patch-node-pty] 补丁已应用')
} catch (e) {
  // 找不到文件（node-pty 未装 / 平台不同）不致命，postinstall 不该因此失败
  console.warn('[patch-node-pty] 跳过：' + e.message)
}
