import { useEffect, useState } from 'react'

// 外部接口的当前状态（main/extapi.ts extApiInfo）
export interface ExtapiInfo {
  enabled: boolean
  port: number
  urls: string[]
  file: string
  wslFile: string
  token: string
  fixedToken: boolean
  fixedPort: number
  fallback: boolean
  // 局域网模式（监听所有网卡，urls 里有局域网地址）
  lan?: boolean
}

// 设置弹窗「外部接口 → 详情」：给外部程序写调用方看的 API 使用说明。
// 盖在设置弹窗上面（自己的遮罩层，z-index 更高），关掉后设置弹窗原样还在。
// 例子里的地址 / 令牌用当前真正生效的值填好，可以直接复制了就跑；服务没在跑时用占位符。

const TARGET = '<会话 id 或名字>'
const ASK = '看一下 src/a.ts 有没有空指针'

function psExample(url: string, tok: string): string {
  return (
    `$url = "${url}"\n` +
    `$h = @{ Authorization = "Bearer ${tok}" }\n` +
    `# 有哪些会话可以发\n` +
    `Invoke-RestMethod "$url/v1/sessions" -Headers $h\n` +
    `# 发一条消息，最多等 2 分钟拿回答\n` +
    `$b = @{ to = "${TARGET}"; message = "${ASK}"; name = "ci"; wait = 120000 } | ConvertTo-Json\n` +
    `Invoke-RestMethod "$url/v1/send" -Method Post -Headers $h -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($b))`
  )
}

function shExample(url: string, tok: string): string {
  return (
    `URL="${url}"\n` +
    `TOK="${tok}"\n` +
    `# 有哪些会话可以发\n` +
    `curl -s "$URL/v1/sessions" -H "Authorization: Bearer $TOK"\n` +
    `# 发一条消息，最多等 2 分钟拿回答\n` +
    `curl -s "$URL/v1/send" -H "Authorization: Bearer $TOK" -H "Content-Type: application/json" \\\n` +
    `  -d '{"to":"${TARGET}","message":"${ASK}","name":"ci","wait":120000}'`
  )
}

function Code({ text, copied, onCopy }: { text: string; copied: boolean; onCopy: () => void }) {
  return (
    <div className="extapi-doc-code">
      <pre>{text}</pre>
      <button className="btn" onClick={onCopy}>
        {copied ? '已复制' : '复制'}
      </button>
    </div>
  )
}

export default function ExtapiDoc({ info, onClose }: { info: ExtapiInfo | null; onClose: () => void }): JSX.Element {
  const [copied, setCopied] = useState('')
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  const copy = (key: string, text: string): void => {
    navigator.clipboard?.writeText(text).catch(() => {})
    setCopied(key)
    setTimeout(() => setCopied((k) => (k === key ? '' : k)), 1500)
  }

  const live = info && info.enabled ? info : null
  const on = !!live
  const local = live ? live.urls[0] : 'http://127.0.0.1:<端口>'
  const wsl = live && live.urls.length > 1 ? live.urls[1] : 'http://<WSL 用的地址>:<端口>'
  const tok = live ? live.token : '<令牌>'
  const ps = psExample(local, tok)
  const sh = shExample(wsl, tok)

  return (
    <div className="modal-backdrop extapi-doc-backdrop" onClick={onClose} data-testid="extapi-doc">
      <div className="modal extapi-doc" onClick={(e) => e.stopPropagation()}>
        <h3>
          外部接口使用说明
          <button className="btn" onClick={onClose} data-testid="extapi-doc-close">
            关闭
          </button>
        </h3>
        <p className="extapi-doc-lead">让本机 / WSL 里的程序通过本地 HTTP 给内置会话发消息、取回答。</p>

        <h4>怎么连</h4>
        <ul>
          <li>
            地址：本机程序用 <code>{local}</code>
            ；WSL 里的程序用 <code>{wsl}</code>（WSL 里连不到 127.0.0.1）。
          </li>
          {live?.lan && (
            <li>局域网连接已开：列表里回环以外的地址，同一局域网里的设备（手机等）也能直接连。</li>
          )}
          <li>
            每个请求都带请求头 <code>Authorization: Bearer &lt;令牌&gt;</code>。
          </li>
          <li>
            端口和令牌没固定的话，每次启动 cc2desk 都会变。程序里别写死，每次去读配置文件（里面有 <code>urls</code> 和 <code>token</code>
            ）：Windows 上是 <code>{live ? live.file : '<数据目录>\\extapi.json'}</code>
            {live && live.wslFile !== live.file ? (
              <>
                ，WSL 里是 <code>{live.wslFile}</code>
              </>
            ) : null}
            。
          </li>
          <li>只能发给 cc2desk 里打开着的内置模式会话；终端模式打开的会话收不了。</li>
          <li>返回的都是 JSON。出错时是 {'{ '}<code>"error": {'{ "code", "message" }'}</code>{' }'}，<code>message</code> 是中文说明。</li>
        </ul>

        <h4>接口</h4>
        <table className="extapi-doc-table">
          <thead>
            <tr>
              <th>请求</th>
              <th>做什么</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <code>GET /v1/status</code>
              </td>
              <td>探活：{'{ '}<code>ok</code>、<code>pid</code>、<code>sessions</code>（打开着的内置会话数）{' }'}</td>
            </tr>
            <tr>
              <td>
                <code>GET /v1/sessions</code>
              </td>
              <td>
                列出能发的会话：<code>sessions[]</code>，每项有 <code>id</code>、<code>name</code>、<code>cwd</code>、<code>host</code>、<code>busy</code>
              </td>
            </tr>
            <tr>
              <td>
                <code>POST /v1/send</code>
              </td>
              <td>发消息，可以顺便等回答（见下）</td>
            </tr>
            <tr>
              <td>
                <code>GET /v1/replies/&lt;id&gt;</code>
              </td>
              <td>查一条消息的回执（<code>id</code> 是 <code>/v1/send</code> 返回的）</td>
            </tr>
            <tr>
              <td>
                <code>GET /v1/sessions/&lt;id&gt;/messages?after=N</code>
              </td>
              <td>拉会话历史：<code>messages[]</code>，每项有 <code>index</code>、<code>role</code>、<code>text</code>；带上 <code>after=N</code> 只取 <code>index &gt;= N</code> 的，用来增量拉</td>
            </tr>
          </tbody>
        </table>

        <h4>发消息：POST /v1/send</h4>
        <p>请求体是 JSON：</p>
        <ul>
          <li>
            <code>to</code>（必填）：目标会话的 id 或名字。
          </li>
          <li>
            <code>message</code>（必填）：正文。
          </li>
          <li>
            <code>name</code>（可选）：自己叫什么，显示在会话里的消息气泡上，默认 <code>external</code>。
          </li>
          <li>
            <code>wait</code>（可选）：最多等多少毫秒拿回答，默认 0（不等），上限 600000。
          </li>
        </ul>
        <p>返回：</p>
        <ul>
          <li>
            <code>state</code>：<code>current</code> 会话正在回这条，<code>pending</code> 排队中，<code>done</code> 结束了。
          </li>
          <li>
            <code>reply</code>：<code>done</code> 时才有，这一轮助手的回答。
          </li>
          <li>
            <code>wait</code> 到点还没完：<code>state</code> 是 <code>current</code> / <code>pending</code>，拿 <code>id</code> 去查 <code>/v1/replies/&lt;id&gt;</code>。
          </li>
          <li>
            <code>absorbed: true</code>：发过去时会话正在跑，这条消息被正在跑的那一轮顺手读了，<code>reply</code> 可能不完整。
          </li>
          <li>
            <code>interrupted: true</code>：会话被停掉了，这一轮没回完；<code>error: true</code>：这一轮出错。
          </li>
        </ul>
        <p>
          常见的错：<code>401</code> 令牌不对；<code>404</code> 没有这个会话（要先在 cc2desk 里打开）；<code>409 ambiguous</code> 有多个会话同名，改用 id；
          <code>409 not-builtin</code> 目标是终端模式打开的；<code>429</code> 同一个 <code>name</code> 一小时内最多 120 条。
        </p>

        <h4>例子（Windows PowerShell）</h4>
        <Code text={ps} copied={copied === 'ps'} onCopy={() => copy('ps', ps)} />
        <h4>例子（WSL 里的 bash）</h4>
        <Code text={sh} copied={copied === 'sh'} onCopy={() => copy('sh', sh)} />
        {!on && <p className="extapi-doc-off">外部接口现在没开，例子里的地址和令牌是占位符；到设置里打开后，这里会换成真正生效的。</p>}
      </div>
    </div>
  )
}
