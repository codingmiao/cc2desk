// A 组验收：清单/签名/版本比较/diff/路径安全的单元测试。
// 用法：npx tsx scripts/test-update.ts   （签名用 _pw/update-signing-key.pem，仅发布机有）
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import {
  emptyManifest,
  parseChannel,
  signManifest,
  UpdateVerifyError,
  cmpVersion,
  safeRelPath,
  protectedPath,
  versionTooLow,
  planFiles,
  hashBuffer,
  emptyRemoteIndex,
  parseRemoteIndex,
  signManifest as signAny,
  type ManifestFile,
  type RemoteIndex
} from '../src/main/pure/update'
import { UPDATE_PUBKEY_SPKI_B64 } from '../src/main/update-pubkey'

const KEY = path.join(process.cwd(), '_pw', 'update-signing-key.pem')
const ROOT = path.join(process.cwd(), 'dist', '_upd_test', 'unit')

let pass = 0
let fail = 0
function t(name: string, fn: () => void) {
  try {
    fn()
    pass++
    console.log(`ok   ${name}`)
  } catch (e) {
    fail++
    console.log(`FAIL ${name}: ${(e as Error).message}`)
  }
}
function eq(a: unknown, b: unknown, msg = '') {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg} expected ${JSON.stringify(b)} got ${JSON.stringify(a)}`)
}
function throws(fn: () => unknown, re: RegExp) {
  try {
    fn()
  } catch (e) {
    if (e instanceof UpdateVerifyError && re.test(e.message)) return
    throw new Error(`wrong error: ${(e as Error).message}`)
  }
  throw new Error('expected UpdateVerifyError')
}

function sample(version = '0.2.0', files: ManifestFile[] = sampleFiles()) {
  const m = emptyManifest()
  m.version = version
  m.notes = 'test'
  m.files = files
  return m
}
function sampleFiles(): ManifestFile[] {
  return [
    { path: 'cc2desk.exe', size: 3, sha256: hashBuffer(Buffer.from('abc')) },
    { path: 'resources/app/out/main/index.js', size: 4, sha256: hashBuffer(Buffer.from('main')), gz: true }
  ]
}

// 私钥没有（非发布机）→ 临时生成一对，公钥用生成的，只测逻辑
let priv = ''
let pub = UPDATE_PUBKEY_SPKI_B64
if (fs.existsSync(KEY)) {
  priv = fs.readFileSync(KEY, 'utf8')
} else {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
  priv = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
}
const sign = (m: unknown) => JSON.stringify(signManifest(m, priv))

console.log(priv && pub === UPDATE_PUBKEY_SPKI_B64 ? 'using release key' : 'using temp key')

t('签名 + 验签通过', () => {
  const m = parseChannel(sign(sample()), pub)
  eq(m.version, '0.2.0')
  eq(m.files.length, 2)
})
t('内置公钥能验发布私钥的签名（仅发布机）', () => {
  if (pub !== UPDATE_PUBKEY_SPKI_B64) return
  parseChannel(sign(sample()), UPDATE_PUBKEY_SPKI_B64)
})
t('篡改 payload → 拒绝', () => {
  const ch = JSON.parse(sign(sample())) as { payload: string }
  const m = JSON.parse(Buffer.from(ch.payload, 'base64').toString('utf8'))
  m.version = '9.9.9'
  ch.payload = Buffer.from(JSON.stringify(m)).toString('base64')
  throws(() => parseChannel(JSON.stringify(ch), pub), /签名无效/)
})
t('篡改 sig → 拒绝', () => {
  const ch = JSON.parse(sign(sample())) as { sig: string }
  ch.sig = (ch.sig[0] === '0' ? '1' : '0') + ch.sig.slice(1)
  throws(() => parseChannel(JSON.stringify(ch), pub), /签名无效/)
})
t('另一把私钥签的 → 拒绝', () => {
  const k = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  throws(() => parseChannel(JSON.stringify(signManifest(sample(), k)), pub), /签名无效/)
})
t('非 JSON / 缺字段 → 拒绝', () => {
  throws(() => parseChannel('<html>404</html>', pub), /不是合法 JSON/)
  throws(() => parseChannel('{"a":1}', pub), /缺少 payload/)
})
t('签名对原始字节，不依赖序列化（空格差异仍通过）', () => {
  const bytes = Buffer.from(JSON.stringify(sample(), null, 2), 'utf8')
  const sig = crypto.sign(null, bytes, crypto.createPrivateKey(priv)).toString('hex')
  const m = parseChannel(JSON.stringify({ payload: bytes.toString('base64'), sig }), pub)
  eq(m.version, '0.2.0')
})
t('格式版本 / 产品 / 平台缺省 → 拒绝', () => {
  const a = sample() as unknown as Record<string, unknown>
  a.format = 2
  throws(() => parseChannel(sign(a), pub), /格式版本/)
  const b = sample() as unknown as Record<string, unknown>
  b.product = 'evil'
  throws(() => parseChannel(sign(b), pub), /不是 cc2desk/)
  b.product = 'cc2desk'
  delete b.platform
  throws(() => parseChannel(sign(b), pub), /platform/)
})
t('非法路径 → 拒绝', () => {
  for (const p of ['../x', 'a/../../x', '/abs', 'C:/x', 'a\\b', 'a//b', 'a/./b', 'a/', 'data/x', '.cc2desk-update/job.json']) {
    const m = sample('0.2.0', [{ path: p, size: 1, sha256: 'a'.repeat(64) }])
    throws(() => parseChannel(sign(m), pub), /路径/)
  }
})
t('重复路径 / 坏 sha256 → 拒绝', () => {
  const f = sampleFiles()
  throws(() => parseChannel(sign(sample('0.2.0', [f[0], f[0]])), pub), /重复/)
  throws(() => parseChannel(sign(sample('0.2.0', [{ path: 'a', size: 1, sha256: 'zz' }])), pub), /sha256/)
})

t('semver 比较', () => {
  eq(cmpVersion('0.2.1', '0.2.0'), 1)
  eq(cmpVersion('0.2.0', '0.2.0'), 0)
  eq(cmpVersion('0.2.0', '0.10.0'), -1)
  eq(cmpVersion('1.0.0', '0.9.9'), 1)
  eq(cmpVersion('0.3.0-rc.1', '0.3.0'), -1)
  eq(cmpVersion('0.3.0-rc.2', '0.3.0-rc.10'), -1)
  eq(cmpVersion('0.3.0-rc.1', '0.3.0-rc.1'), 0)
  eq(cmpVersion(' 0.3.0-beta', '0.3.0-alpha.1'), 1)
})

t('路径安全', () => {
  for (const p of ['cc2desk.exe', 'resources/app/out/main/index.js', 'a.b/c-d_e.js']) {
    if (!safeRelPath(p)) throw new Error(`should accept ${p}`)
  }
  for (const p of ['', '..', 'a/../b', 'a/..', '/a', 'C:x', 'a:b', 'a\\b', 'a//b', 'a/CON', 'a/com1', 'a/x.', 'a/x ', 'x\0y']) {
    if (safeRelPath(p)) throw new Error(`should reject ${JSON.stringify(p)}`)
  }
  if (!protectedPath('data/settings.json') || !protectedPath('.CC2DESK-UPDATE/state.json')) throw new Error('protected')
  if (protectedPath('resources/app/data.js')) throw new Error('not protected')
})

t('minVersion：可选，校验 + 保留', () => {
  const plain = parseChannel(sign(sample()), pub)
  eq(plain.minVersion, undefined)
  if (versionTooLow(plain, '0.0.1')) throw new Error('no minVersion must never be too low')
  const m = sample('0.2.9')
  ;(m as unknown as Record<string, unknown>).minVersion = '0.2.5'
  const p = parseChannel(sign(m), pub)
  eq(p.minVersion, '0.2.5')
  if (!versionTooLow(p, '0.2.1') || !versionTooLow(p, '0.2.4') || versionTooLow(p, '0.2.5') || versionTooLow(p, '0.2.9')) {
    throw new Error('threshold is wrong')
  }
  if (!versionTooLow(p, '0.2.5-rc.1')) throw new Error('prerelease below the threshold')
})
t('minVersion 非法 → 拒绝', () => {
  for (const bad of ['abc', '0.2', '0.2.x', 'v0.2.5', 5, null]) {
    const m = sample('0.2.9') as unknown as Record<string, unknown>
    m.minVersion = bad
    throws(() => parseChannel(sign(m), pub), /minVersion/)
  }
})

function mf(p: string, sha: string, size = 1): ManifestFile {
  return { path: p, sha256: sha, size }
}
t('diff：只下变化的文件，旧文件进删除列表', () => {
  const local = new Map([
    ['cc2desk.exe', { sha256: 'a', size: 1 }],
    ['resources/app/out/renderer/old.js', { sha256: 'o', size: 1 }],
    ['resources/app/out/main/index.js', { sha256: 'm', size: 1 }]
  ])
  const remote = [
    mf('cc2desk.exe', 'a'),
    mf('resources/app/out/main/index.js', 'm2', 5),
    mf('resources/app/out/renderer/new.js', 'n', 3)
  ]
  const plan = planFiles(remote, local, () => false)
  eq(plan.need.map((f) => f.path), ['resources/app/out/main/index.js', 'resources/app/out/renderer/new.js'])
  eq(plan.remove, ['resources/app/out/renderer/old.js'])
  eq(plan.bytes, 8)
})
t('diff：size 不同即使 sha 相同也重下；已暂存正确则跳过', () => {
  const local = new Map([['a', { sha256: 'a', size: 2 }]])
  eq(planFiles([mf('a', 'a', 1)], local, () => false).need.length, 1)
  const plan = planFiles([mf('a', 'x', 1), mf('b', 'y', 1)], null, (f) => f.path === 'a')
  eq(plan.need.map((f) => f.path), ['b'])
  eq(plan.remove, [])
})
t('diff：没有本地清单 → 全量下载', () => {
  eq(planFiles(sampleFiles(), null, () => false).need.length, 2)
})

// ---- E 组：远端包索引 ----
const SHA = 'a'.repeat(64)
function remoteIdx(patch: Record<string, unknown> = {}): RemoteIndex {
  return {
    ...emptyRemoteIndex(),
    bins: [{ platform: 'linux-x64', sdkVersion: '1.0.0', file: 'bin-linux-x64-1.0.0.tgz', size: 10, sha256: SHA }],
    js: [{ sdkVersion: '1.0.0', file: 'js-1.0.0.tgz', size: 10, sha256: SHA }],
    ...patch
  } as RemoteIndex
}
t('远端包索引：签名后可验签解析', () => {
  const back = parseRemoteIndex(JSON.stringify(signAny(remoteIdx(), priv)), pub)
  eq(back.bins.length, 1)
  eq(back.js[0].file, 'js-1.0.0.tgz')
  eq(back.bins[0].platform, 'linux-x64')
})
t('远端包索引：篡改 payload / sig / 未知平台 / 路径穿越 都拒', () => {
  const good = JSON.stringify(signAny(remoteIdx(), priv))
  const j = JSON.parse(good)
  const bad = [
    JSON.stringify({ ...j, payload: Buffer.from(JSON.stringify(remoteIdx({ bins: [] }))).toString('base64') }),
    JSON.stringify({ ...j, sig: '00'.repeat(64) }),
    JSON.stringify(signAny(remoteIdx({ format: 2 }), priv)),
    JSON.stringify(signAny(remoteIdx({ product: 'x' }), priv)),
    JSON.stringify(signAny(remoteIdx({ bins: [{ platform: 'sunos', sdkVersion: '1', file: 'a.tgz', size: 1, sha256: SHA }] }), priv)),
    JSON.stringify(signAny(remoteIdx({ js: [{ sdkVersion: '1', file: '../x.tgz', size: 1, sha256: SHA }] }), priv)),
    JSON.stringify(signAny(remoteIdx({ js: [{ sdkVersion: '1', file: 'a.tgz', size: 0, sha256: 'zz' }] }), priv)),
    JSON.stringify(signAny(remoteIdx({ bins: 'nope' }), priv)),
    'not json'
  ]
  for (const s of bad) {
    try {
      parseRemoteIndex(s, pub)
      throw new Error('should reject')
    } catch (e) {
      if (!(e instanceof UpdateVerifyError)) throw e
    }
  }
})

fs.rmSync(ROOT, { recursive: true, force: true })
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
