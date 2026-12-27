import test from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { magnitudeRelease, release, ids } from '../host/core-releases.js'
import {
  magnitudeCommand,
  checkMagnitudeService,
  magnitudePaths,
  magnitudeLocal,
  magnitudeBlocked,
  matchMagnitude,
} from '../host/magnitude.js'
import { chooseEngine, modelEngines } from '../host/model-engines.js'
import { fitsCore } from '../host/cores.js'
import { readFileSync } from 'node:fs'
const signal = new AbortController().signal
const folder = resolve('test')
const path = join(folder, 'Qwen.gguf')
const model = {
  id: 'm_test',
  architecture: 'qwen35',
  path,
  contextSize: 32768,
  launch: { engine: 'llama', contextSize: 32768 },
}
const row = {
  origin: { source: { _tag: 'Folder', path: folder } },
  modelId: 'local:qwen:abc',
  storageBytes: 300,
  servingState: {
    _tag: 'Assessed',
    metadata: { architecture: 'qwen35' },
    assessment: { _tag: 'Fits', served: { contextLength: 65536 } },
  },
}
test('Magnitude is a single catalog engine and the only add model button is in the page header', () => {
  assert.equal(ids.filter((id) => id === 'magnitude').length, 1)
  const ui = readFileSync(new URL('../ui/client.jsx', import.meta.url), 'utf8')
  assert.equal(ui.match(/^\s*添加模型\s*$/gm)?.length, 1)
  assert(!ui.includes('<MagnitudeRow'))
})
test('Magnitude official offer restricts host, build, digest and length', async () => {
  const offer = {
    download:
      'https://github.com/magnitudedev/magnitude/releases/download/%40magnitudedev/cli%400.4.0/magnitude-cli-only-windows-x64-msvc.tar.gz',
    release: {
      version: '0.4.0',
      sha256: 'a'.repeat(64),
      bytes: 450000,
      signature: Buffer.alloc(64).toString('base64'),
    },
  }
  const r = await release('magnitude', {}, signal, async () => offer)
  assert.equal(r.files[0].sha, r.key)
  assert.throws(() =>
    magnitudeRelease({ ...offer, download: offer.download.replace('github.com', 'example.org') }),
  )
  for (const bad of [{ bytes: 0 }, { version: '../bin' }, { signature: '' }, { sha256: 'abc' }])
    assert.throws(() => magnitudeRelease({ ...offer, release: { ...offer.release, ...bad } }))
  await assert.rejects(release('magnitude', {}, signal, async () => offer, { version: '1.0.0' }))
})
test('Magnitude respects Desktop, incomplete installs and malformed version pointers', async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'mag-cli-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const p = magnitudePaths(tmp, tmp)
  assert(!magnitudeBlocked(p))
  await mkdir(p.root, { recursive: true })
  await writeFile(p.current, '../outside')
  assert(!magnitudeLocal(p))
  assert(magnitudeBlocked(p))
  await mkdir(p.desktop, { recursive: true })
  assert(magnitudeBlocked(p))
})
test('Magnitude preflight leaves existing and network-enabled servers alone', async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'mag-net-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const paths = magnitudePaths(tmp, tmp)
  await assert.rejects(
    checkMagnitudeService(paths, async (port) => port === 10100),
    /占用/,
  )
  await mkdir(join(tmp, '.magnitude'))
  await writeFile(
    join(tmp, '.magnitude', 'config.json'),
    JSON.stringify({ network: { enabled: true } }),
  )
  await assert.rejects(
    checkMagnitudeService(paths, async () => false),
    /网络共享/,
  )
})
test('Magnitude automatic window stays unknown until measured and cannot leak native settings', async () => {
  const m = structuredClone(model),
    items = [
      { id: 'magnitude', name: 'Magnitude', ready: true },
      { id: 'llama', native: true, ready: true },
    ]
  for (const type of [142, 143]) assert(!fitsCore('magnitude', { ...m, tensorTypes: [type] }))
  assert(!fitsCore('magnitude', { ...m, path: 'Bonsai-2-9B-PQ2_0.gguf' }))
  assert(!fitsCore('magnitude', { ...m, format: 'basalt' }))
  await chooseEngine(m, 'magnitude', items)
  const info = modelEngines(m, items)
  assert.equal(info.options[0].window, null)
  assert(info.options[0].automatic)
  assert(info.checks[0].reason)
  m.coreWindows = { magnitude: 4096 }
  assert.equal(modelEngines(m, items).options[0].window, 4096)
  await chooseEngine(m, 'llama', items)
  assert.equal(m.contextSize, 32768)
})
test('Magnitude matches projector-inclusive sizes and rejects ambiguous, mismatched or unsupported models', () => {
  const match = (models, unsupported = []) =>
    matchMagnitude({ models, unsupported }, path, [240, 300], 'qwen35')
  assert.deepEqual(match([row]), { id: 'local:qwen:abc', contextSize: 65536 })
  assert.equal(match([{ ...row, storageBytes: 2400 }]), undefined)
  assert.equal(
    match([{ ...row, origin: { source: { _tag: 'Folder', path: folder + '2' } } }]),
    undefined,
  )
  assert.throws(() => match([row, row]), /多个/)
  assert.throws(() => match([row], [{ path }]), /不支持/)
  assert.throws(
    () =>
      match([{ ...row, servingState: { _tag: 'Assessed', assessment: { _tag: 'DoesNotFit' } } }]),
    /无法装入/,
  )
})

test('Magnitude automatically reconnects across a CLI update without replaying load commands', async () => {
  let calls = 0
  const current = { model: { port: 8620 } }
  const state = { current, check: () => {}, signal }
  const failure = Object.assign(Error('restart'), {
    stderr: JSON.stringify({ error: { code: 'service_unavailable' } }),
  })
  const run = async () => {
    calls++
    if (calls === 1) throw failure
    return { stdout: '{"models":[]}' }
  }
  const result = await magnitudeCommand(
    state,
    ['list', '--all'],
    run,
    async (port) => port === 8620,
  )
  assert.equal(calls, 2)
  assert.deepEqual(result.models, [])
  assert.match(current.stage, /等待服务恢复/)
  calls = 0
  await assert.rejects(magnitudeCommand(state, ['load', 'local:test'], run), /操作失败/)
  assert.equal(calls, 1)
})
