# cc2desk 自更新 + 远端包更新

> 目标：cc2desk 能从一个**静态 web 服务**增量更新自己（配置服务器地址，启动时自动或手动
> 触发，只拉变化的文件）；远端包（cc2desk-serve）随 cc2desk 版本自动推到 WSL / SSH 主机。
>
> 约束：凭据/服务器信息/签名私钥只放本地（`_pw/`，gitignored），绝不进 git。本文不含任何
> 机密。发布机配置：`_pw/release-server.json`（host/port/user/key/remoteDir/baseUrl，不含密码）；
> 登录只用公钥（私钥 `~/.ssh/cc2desk-release`，公钥在服务器 authorized_keys 里）；签名私钥：`_pw/update-signing-key.pem`。

## 0. 结论

- 打包形态不变（无 electron-builder：Electron 运行时 + `resources/app/`）。更新 = **按文件
  清单逐文件替换**，不引入安装器。
- 增量分两层：**文件级**（默认，比对 sha256，只下变化的文件）+ **二进制级**（后置，只在
  SDK / Electron 大文件变化时才有收益）。
- 更新的完整性由 **ed25519 签名 + 逐文件 sha256** 保证，与服务器是否 HTTPS 无关：服务器
  被篡改/劫持最多导致更新失败，装不进未签名的包。用户可自定义服务器地址，但只接受同一
  把公钥签过的包。
- 应用更新必须等**本安装目录的全部实例退出**（运行中的实例锁着 `.pak`/`.dll`/包内
  `claude.exe`）。规则：**最后退出的实例负责应用，绝不自动杀窗口**。
- **`cc2desk.exe` 不写版本号资源**（rcedit 只写图标 + 版本字符串里的产品名）。写了 =
  每个版本的 180MB exe 都不一样，增量更新退化成每次重下 180MB。真实版本以
  `resources/app/package.json` 为准（应用内显示的也是它）。

## 1. 静态服务器布局

```
<baseUrl>/
  channels/<channel>.json          ← 签名清单（见 §2），必须禁缓存
  releases/<version>/<platform>/
    files/<包内相对路径>[.gz]       ← 与包内目录结构一一对应
    cc2desk-<version>-<platform>.zip   ← 新用户全量安装
  remote/                            ← 预编译远端包（见 §6），与 cc2desk 版本无关、按内容命名
    index.json                       ← 签名索引
    bin-<platform>-<sdkVersion>.tgz
    js-<sdkVersion>.tgz
```

- 任何静态服务都行（nginx / caddy / `python -m http.server` / OSS）。下载在主进程做，
  不需要 CORS / Range。release 目录内容不可变（可永久缓存），只有 channel 文件要 `no-cache`
  （客户端请求带 `cache: 'no-store'` + 时间戳 query）。
- 文件在服务器上以 gzip **预压缩文件**的形式存放（`.gz` 后缀，由发布脚本生成，清单里
  `gz: true`），客户端下载后流式解压再校验 sha256。服务器 nginx 不需要开 gzip 动态压缩。
  exe/dll/node/pak 这类压不动的直接原样存。
- 本地调试：`node scripts/static-server.mjs dist/release/site 20080`（带正确 MIME、
  `channels/` 禁缓存的极简静态服务）。

## 2. 清单与签名

channel 文件：

```jsonc
{ "payload": "<base64(JSON 清单)>", "sig": "<ed25519 签名 hex，对 base64 解码后的原始字节签名>" }
```

清单（payload）：

```jsonc
{
  "format": 1, "product": "cc2desk",
  "version": "0.2.0", "platform": "win32-x64", "minUpdater": 1,
  "publishedAt": "…", "notes": "…",
  "files": [ { "path": "resources/app/out/main/index.js", "size": 123, "sha256": "…", "gz": true } ],
  "zip": { "name": "cc2desk-0.2.0-win32-x64.zip", "size": 1, "sha256": "…" }
}
```

- 签名对 base64 解码后的**原始字节**做（不依赖任何一方重新序列化 JSON）。
- 公钥（SPKI DER base64）编进程序 `src/main/update-pubkey.ts`；私钥只在发布机。
- 清单里不放绝对 URL：文件地址 = `<baseUrl>/releases/<version>/<platform>/files/<path>[.gz]`，
  所以换镜像/换域名不用重签。
- 防降级：清单版本 ≤ 当前版本 → 不更新（`uptodate`）。
- `minUpdater`：清单需要的最低 updater 协议版本；客户端低于它 → `manual`（提示手动下载 zip）。
  协议版本：`1` = 0.2.1–0.2.4（不认 `minVersion`），`2` = 0.2.5 起。
- `minVersion`（可选）：还能在线更新到这一版的最低当前版本；客户端当前版本低于它 → `manual`，
  状态里 `tooOld=true`，文案是「当前版本 X 过低，不能在线更新到 Y，请下载安装包手动安装」。
  和服务器上还留没留旧版本无关：增量是按客户端**本地文件清单**算的，中间版本从来不需要
  （0.2.1 能一步到最新）。这个字段是"跨太多版本不想让它在线升"时的人为门槛。
  协议 1 的客户端不认这个字段，所以 `release.mts --min-version` 一旦指定，`minUpdater` 自动
  提到 2（它们一律走手动下载）。没装更新器的版本（< 0.2.1）无从提示。

## 3. 增量策略

- **本地清单**：包内 `resources/app/cc2desk-manifest.json`（发布时生成，列全量文件 +
  sha256）。没有本地清单的老包（首次更新）→ 对远端清单列出的文件现场算 hash。
- 文件级 diff：远端条目的 sha256 == 本地清单 且 本地文件 size 一致 → 跳过；否则下载。
  本地清单有、远端清单没有的文件 → 应用时删除（清理旧 chunk）。
- 暂存：`<安装目录>/.cc2desk-update/staging/<path>`（同卷，应用时 rename）。已暂存且
  hash 正确的文件跳过（断点续传）。
- 二进制级（阶段 2，未实现）：发布时预计算 from→to 分块配方，客户端按配方从旧文件拷贝。

## 4. 应用更新（Windows）

目录 `<安装目录>/.cc2desk-update/`：

```
state.json      阶段机状态（见下）
target.json     已校验的目标清单（manifest + replace/remove 列表）
staging/…       下载好的文件
apply.cjs       应用器脚本（下载完成时复制：优先 staged 的新版，没有则用当前版）
job.json        本次应用参数 { installDir, exePath, relaunch, version }
journal.json    已完成的移动记录（回滚/中断恢复用）
old/…           被替换/删除的旧文件（验证成功后才清）
dl.lock         下载锁（活 pid 持有）
apply.lock      应用器互斥锁
apply.log       应用器日志
verify.ok       验证标记（新版渲染层挂载后写）
```

阶段：`idle / checking / uptodate / available / downloading / ready / applying / done /
rolledback / manual`。

流程：

1. **检查**：拉 channel → 验签 → 比版本/平台 → `minUpdater` 高于本客户端或当前版本低于
   `minVersion` → `manual`（只记目标清单，不算 diff）→ 否则算 diff → `available`。
2. **下载**：并发拉取变化的文件到 staging（流式 sha256 校验，失败重试）→ `ready`。
   `dl.lock` 保证多实例时只有一个在下，其余从 state.json 读进度。
3. **触发**（三处，最终都是 detached 起应用器）：
   - 用户点「重启以更新」→ `relaunch=true` + 正常退出（走 before-quit 的运行中会话确认）。
   - 普通退出 → `will-quit` 里起应用器（`relaunch=false`）。**will-quit 要等应用器进程
     确认 spawn（最多 3s）再放行退出**，否则主进程可能先死、应用器起不来。
   - 启动时发现 `ready` 且本目录无其它实例 → 起应用器后自己立即退出（`relaunch=true`）。
4. **应用器**（`cc2desk.exe` 以 `ELECTRON_RUN_AS_NODE=1` 跑纯 Node 脚本，不依赖 npm 包）：
   - 抢 `apply.lock`（活 pid 持有则退出）；轮询等本目录所有 cc2desk.exe 进程退出（含
     Electron 子进程，它们锁着 dll/pak），最多 15 分钟。
   - 逐文件：旧文件 **rename 进 `old/`**（绝不 unlink），记 journal；staging 文件 rename
     到位。删除项同理。只动 `replace/remove` 列表，`data/`、`*.jsonl` 永不触碰。
   - **验证**：拉起新版 `cc2desk.exe --cc2desk-update-verify=<marker> [--cc2desk-update-hidden]`
     （去掉 `ELECTRON_RUN_AS_NODE`）。新版渲染层挂载 → 发 `update:get` → 主进程写 marker。
     - `relaunch=true`：这个窗口就是用户看到的窗口，写完 marker 继续运行。
     - 隐藏模式：写完 marker 500ms 后自己退出；另设 45s 看门狗（没崩但没挂载也退）。
   - 应用器等 marker，上限 60s；**子进程退出再给 1.5s 宽限**（marker 可能刚好在退出前写下）。
     失败 → 只 taskkill 自己拉起的那个 PID 树 → 按 journal 逆序回滚 → `rolledback` +
     `blocked=<version>`；`relaunch=true` 时把旧版窗口还给用户。
   - 成功：清 `old/`、staging、journal → `done`；刷新应用器自身。
5. **`blocked`**：被回滚过的版本不再自动下载/应用（否则每次退出都是 60s 的失败循环）。
   检查仍显示 `available` + 「上次启动失败已被回滚，不再自动更新；点"下载"可重试」；
   用户手动点下载才解除拉黑重试一次。
6. **多实例**：「别的实例数」用 CIM 查同名进程的父子关系，只数父进程不在集合里的
   （= 各实例主进程），Electron 的 GPU/渲染子进程不算。自动检查/启动时应用都在有别的
   实例时跳过。
7. dev 模式（`app.isPackaged === false`）整个更新模块禁用。

**实现教训**（改这块前先看）：

- 应用器的等待循环用 `Atomics.wait` 同步阻塞，**从不回到事件循环**，子进程的 `exit` 事件
  送不到；判断子进程是否还活着必须用同步的 `process.kill(pid, 0)`。
- Electron 主进程里 **`.unref()` 的定时器不会唤醒事件循环**（实测 45s 看门狗从未触发）：
  看门狗、退出延迟、等应用器 spawn 这些定时器都不能 unref。

## 5. 设置与界面

设置（便携目录 `data/cc2desk-settings.json`）：`updateServer`（空 = 用包内
`resources/app/update-server.json` 的默认地址，由发布脚本按发布机配置写入，**只有 baseUrl +
channel，没有任何凭据**）、`updateChannel`（默认 stable）、`updateAutoCheck`（默认开，启动后
15s 检查，24 小时内不重复，有别的实例时跳过）、`updateAutoDownload`（默认开）。

设置页「更新」面板：当前版本、服务器地址、通道、自动检查/自动下载、「检查更新」、
下载进度（文件数/字节）、「重启以更新」/「退出时更新」、更新说明、错误信息。发现新版 /
下载完成 / 更新完成 / 已回滚 都有 toast。**应用始终由用户触发或随正常退出发生**（会等全部
实例退出，绝不杀窗口）。

IPC：`update:get` / `update:check` / `update:download` / `update:install`，推送 `update:state`。

## 6. 远端包更新

- cc2desk 自更新后必然重启，下次连远端时安装器按指纹（protocolVersion + bundleHash +
  sdkVersion）自动重推，无需专门推送通道。
- daemon 脚本（`serve.mjs`，几十 KB）仍然由 cc2desk 每次连远端时经传输通道推过去。**重的部分
  ——SDK 的 linux 依赖闭包（平台二进制 350MB 级）——不再让远端跑 `npm install`**（远端往往
  不出网、npm 源慢、还要装编译工具）：发布时预编译好放在同一个静态服务器，cc2desk 自己下载、
  校验，再经传输通道（WSL stdin / SSH stdin）推给远端。远端只需要 node ≥ 18，**不需要出网**。

### 6.1 服务器上的包

| 文件 | 内容 | 体积 |
|---|---|---|
| `remote/bin-<platform>-<sdkVersion>.tgz` | `@anthropic-ai/claude-agent-sdk-<platform>/`（含 `claude` 二进制） | ≈160MB |
| `remote/js-<sdkVersion>.tgz` | 其余纯 JS 依赖（`node_modules/`，不含任何平台二进制包） | ≈8MB |
| `remote/index.json` | 签名信封，payload = `{format:1, product:'cc2desk', generatedAt, bins[], js[]}`，每项 `{platform?, sdkVersion, file, size, sha256}`（`sha256` 是 **tgz 文件本身**的） | — |

- 平台 = SDK 平台包后缀。**目前只做 `linux-x64`**（x86-64 Linux，含 WSL）；`linux-arm64` /
  `linux-x64-musl` / `linux-arm64-musl` 以后有需要再加——客户端和索引格式已支持，届时发布时用
  `--platforms` / `--remote-platforms` 显式指定补打上传即可，不用改代码。
- **按内容命名**：cc2desk 发新版不会让远端重装（指纹不变，安装器根本不跑）；只有 SDK 升级或
  新增平台才产生新文件。本地已有的包不重打，服务器上 sha256 相同的不重传。`index.json` 每次
  发布按现存文件重签。
- JS 闭包与平台无关（闭包里只有 SDK 的平台包是平台相关的），从第一个平台的安装树里剔掉
  `claude-agent-sdk-*` 后打包。
- 体积与 `npm install` 相当（linux-x64 实测 ≈420MB；个别 npm 版本在 glibc 主机上还会把 musl 的
  二进制包一起装上，变成两份 350MB，预编译只带当前平台那一份）。
- 速度：WSL 实测从"远端什么都没装"到会话可用 ≈10 秒（170MB 本机下载 + stdin 推送 + 解压 4 秒）；
  `npm install` 路径要分钟级，且要求远端能出网访问 npm 源。

### 6.2 客户端安装流程（`src/main/remote.ts` `installFromServer`）

1. 没有更新服务器地址（设置里没配、包内 `update-server.json` 也没有）→ 直接走 npm。
2. 拉 `remote/index.json`，用内置公钥验签、校验结构（`parseRemoteIndex`）。
3. 远端探平台：远端 `node -e` 输出 `linux-<process.arch>[-musl]`，libc 判据与 SDK 选包的判据
   **完全一致**（`process.report` 的 `glibcVersionRuntime === undefined` → musl），避免装错包。
4. 索引里没有该平台 / SDK 版本的包 → 回落 npm。
5. cc2desk **下到内存**（`fetchVerified`：大小 + sha256 都对才继续），按 1MB 分块经传输通道
   写到远端 `~/.cc2desk/.dl/<file>.part`（背压：远端读不过来就等），远端再 `sha256sum -c` 一遍。
6. 远端：解压 js、bin 到 `node_modules.new` → `chmod +x` 二进制 → **探针**：从
   `node_modules.new` 的绝对路径 `import` `sdk.mjs`（= 真实走一遍 SDK 定位平台包的逻辑；
   此时按包名解析只会命中旧树，所以不能按包名）→ `claude --version` 试跑（架构 / libc 不对
   会直接 exec 失败）→ `rm -rf node_modules && mv node_modules.new node_modules`。
7. `version.json` 记 `installMode: 'server' | 'npm'`。
8. 以上任何一步失败：从往远端写的第一个字节起（`.dl/` 一出现）就由同一个出口清掉 `.dl` / `node_modules.new`，主进程打一行 warn，**回落 `npm install`**。
   所以服务器挂了、索引被伪造、包损坏、平台没覆盖到，最坏结果也只是和以前一样慢，不会更糟。

目录形状与 `npm install` 完全一致，daemon 启动命令不变（`exec node ~/.cc2desk/serve.mjs`）。
已经用 npm 装好的主机指纹命中，不会重装。

**实现教训**（改这块前先看）：

- `wsl -d X -u U -- bash -c '<脚本>'` 会先过发行版的默认 shell，脚本里的 `$var` / `cmd` 被外层先展开
  （平台探测因此拿到空串）。`wslExecAsUser` 必须用 `-e`（`--exec`），且 `-e` 后面不能再跟额外参数。
- 换目录之前做的"探针"要指向**新解压的树**：此时按包名解析只会命中旧的 `node_modules`。
- 清理远端临时目录的出口要覆盖"从往远端写第一个字节起"的全部步骤，不只是最后解压那一步。

### 6.3 未做

- 主机管理页的「更新远端包」按钮：暂不需要——指纹变化时自动重装，手动删远端
  `~/.cc2desk/version.json` 也可以强制重装。
- daemon 脚本按 hash 命名：一台主机上多版本共用 `~/.cc2desk` 时后连的版本会覆盖前一个的
  `serve.mjs`。目前单用户自用够用，留待 DESIGN-REMOTE F/G。

## 7. 发布

```
npx tsx scripts/release.mts [--version X] [--channel stable] [--notes "..."]
                            [--skip-build] [--from-stage] [--stage-only]
                            [--no-zip] [--upload] [--force]
                            [--no-remote] [--remote-platforms linux-x64,…]
                            [--min-version X.Y.Z] [--min-updater 1|2]

npx tsx scripts/release-remote.mts [--platforms …] [--upload]     只补远端包，不重发版本
npx tsx scripts/verify-site.mts <baseUrl> [--full] [--remote-full]  只读校验线上站点
```

（`package.json` 里是 `npm run release -- …`。）

文件分工：`release.mts`（主流程）+ `release-server.mts`（系统 ssh 公钥登录连服务器 / 上传 / 原子改名）
+ `remote-bundle.mts`（远端包构建与上传）。

1. **构建**：`electron-vite build` + `build-daemon.mjs`（`--skip-build` 用现成 `out/`）。
2. **组包** `dist/release/pkg/<version>/`：Electron 运行时（exe 改名 + rcedit 写图标）+
   `resources/app/`（`out/`、精简 `package.json`、图标、`updater/apply.cjs`、daemon bundle、
   `update-server.json`、node_modules 闭包 = node-pty + ssh2 + SDK 依赖闭包）。
   不碰 `dist/cc2desk-win2`。`--stage-only` 止于此。
3. **清单**：全量文件 sha256 → 写包内 `cc2desk-manifest.json`。
4. **站点树** `dist/release/site/`：`files/`（gzip 或原样）+ 全量 zip + 签名 channel
   （发布机用内置公钥自检一遍）。`--from-stage` = 跳过组包，从现成 pkg 重新生成清单和站点。
5. **`--upload`**：读 `_pw/release-server.json`，系统 ssh 公钥登录连发布机（`BatchMode`，密钥不通直接失败，不会卡在密码提示）。
   - 防误覆盖：服务器同通道已是同版或更高版 → 拒绝（`--force` 才覆盖）；服务器上的
     channel 验签失败也拒绝。
   - 只打本次发布的版本目录成 tar 上传到 `/tmp`，远端在 `.incoming-<version>` 解包后
     **原子改名**到位（`rm -rf 旧版本目录 && mv`）；channel 文件**最后**单独传，保证指针
     永远晚于内容。传完通过 HTTP 重新拉 channel 验签核对版本。

**在线更新门槛**（`deploy.mts release` 原样转传同样两个参数）：

- 默认不设门槛：发布过的任何版本都能在线更新到这一版（`minUpdater: 1`，不带 `minVersion`）。
- `--min-version X.Y.Z`：当前版本 < X 的客户端提示「版本过低」+ 全量包地址。
  不能高于要发布的版本。
- `--min-updater N`（1..当前协议版本）：一般不用单独给；给了 `--min-version` 就是 2。

**远端包**（默认随发布一起做，`--no-remote` 跳过；`--remote-platforms` 默认只有 `linux-x64`，
其它平台显式指定）：

- 在 Windows 上产出 linux 闭包靠 **npm 11** 的 `--os/--cpu/--libc`（npm 10 不认这些参数，
  会静默装出一个没有二进制的 55MB 闭包——构建脚本因此显式用 `npx -y npm@11`，并校验
  `<platform>/claude` 确实存在）。
- `bin-*.tgz` 在 `dist/release/site/remote/` 已存在就复用；否则临时目录
  `dist/release/remote-work/<platform>/` 里 `npm install` → tar → 删临时目录。首次每个平台
  要下 160MB+，几分钟。
- 上传：服务器上 `sha256sum -c` 相同的跳过；每个文件先传 `.incoming` 再 `mv -f`；`index.json`
  最后传并用 HTTP 回读验签。**远端包先于 channel 指针上传**——新版本客户端一连远端就要用。
- `--upload` 时**服务器端 nginx 不需要 gzip**（tgz / `.gz` 已是压缩的，开 gzip 只白烧 CPU）。

测试工具：

- `npx tsx scripts/test-update.ts`：清单/签名/semver/diff/路径安全单测。
- `node scripts/e2e-update.mjs …`：只针对 `dist/_upd_test/cc2desk` 的端到端测试
  （`probe` / `check [--install] [--download]` / `hold` / `wait` / `set`）。结束/清理用
  `_pw/kill_upd_test.ps1`（只杀测试目录下的 cc2desk.exe，不碰用户在跑的实例）。
- 远端包 E2E：`node _pw/wsl_remote_pkg_e2e.cjs [A..H]`（WSL / SSH 上从零安装与各种失败回落；
  会备份并还原 WSL 的 `~/.cc2desk`，有 daemon 在跑时拒绝执行）。

## 8. 实施清单与验收（逐组自验后勾选）

- [x] **A. 清单/签名/纯逻辑**：`src/main/update-pubkey.ts`、`src/main/pure/update.ts`
  （验签、semver、diff、路径安全、远端包索引）。**验收**：单测脚本（签名/篡改/降级/diff）17/17。
- [x] **B. 发布脚本**：`scripts/release.mts`（组包 + 清单 + 签名 + 上传）。**验收**：
  0.2.0 已发布到 线上服务器；`verify-site.mts` 经 nginx 验签通过、抽样文件哈希一致；zip 解压后可独立启动
  （包内默认地址指向 线上服务器，检查结果 `uptodate`）。
- [x] **C. 客户端 updater**：`src/main/updater.ts` + IPC + preload + 设置面板。**验收**：
  0.2.0 副本指向本地静态服务，检查到 0.2.1 → 只下载变化文件 → ready。
- [x] **D. 应用器**：`src/updater/apply.cjs` + 启动/退出接入。**验收**：
  ①单实例重启更新成功 ②双实例：A 退出后应用器等 B，B 退出后应用并拉起
  ③坏版本（主进程启动即抛 / 渲染层坏）→ 验证失败 → 自动回滚 ④篡改签名/文件 → 拒绝
  ⑤指向 线上服务器 显示已是最新。
- [x] **E. 远端包预编译**：见 §6。**验收**（`_pw/wsl_remote_pkg_e2e.cjs`，A–H 全过）：
  WSL / SSH 走服务器包安装（只装 x64 平台包、422MB、无残留、对话可用）；包损坏 / 索引签名被改 /
  缺平台 / js 包损坏 / 没有服务器地址 五种情况都回落 npm，远端不留临时文件；
  对线上服务器实测从零到会话可用 ≈80 秒（本机静态服务 ≈10 秒，差在下载带宽）；
  线上 `remote/` 两个包完整内容哈希校验通过。
