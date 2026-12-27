import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from 'node:fs'
import { capacityLimit, identity, validationInfo } from '../host/validation.js'
import { coreWindow } from '../host/model-engines.js'
import { storage } from '../host/storage.js'
import { redact } from '../host/diagnostics.js'
import { createMarket } from '../host/market.js'
import { engineArgs } from '../host/engines.js'
import { measure } from '../host/timings.js'
const temp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lm-release-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
test('native auto capacity follows allocation evidence only under matching conditions', () => {
  const failed = { key: 'a', contextSize: 4096, budgetMiB: 4096, error: '显存不足', ok: false }
  assert.equal(capacityLimit([failed], 'a', 4000), 4095)
  assert.equal(capacityLimit([failed], 'a', 4097), Infinity)
  assert.equal(capacityLimit([failed], 'b', 3000), Infinity)
  assert.equal(capacityLimit([{ ...failed, error: 'HTTP 500' }], 'a', 4000), Infinity)
  assert.equal(capacityLimit([{ ...failed, ok: true }, failed], 'a', 4096), Infinity)
})
test('managed history cannot re-enable a window after a drop in free memory', () => {
  const m = {
    id: 'x',
    name: 'Qwen3.5',
    path: 'Qwen3.5.gguf',
    architecture: 'qwen35',
    tensorTypes: [1],
    sizeBytes: 5000 * 2 ** 20,
    contextTrain: 131072,
    launch: { engine: 'llama', kvBytesPerToken: 16384, kvType: 'q8_0' },
  }
  const item = { id: 'betelgeuse', ready: true, current: '1' }
  const hw = { id: 'gpu', backend: 'cuda', vramMiB: 8120 }
  const ctx = { cfg: {}, engines: {} }
  m.validations = [
    {
      run: 'r',
      ...identity(m, item, hw, ctx),
      core: item.id,
      ok: true,
      deep: true,
      verified: true,
      contextSize: 131072,
    },
  ]
  const window = (free) =>
    validationInfo(m, [item], { ...hw, vramMiB: free }, ctx).options[0].window
  assert.equal(window(8120), 131072)
  assert.equal(window(128), undefined)
  assert.equal(window(5850), 4096)
  m.coreWindows = { betelgeuse: 8192 }
  assert.equal(window(128), 8192)
})
test('NInfer auto is independent of the saved native window and respects explicit choices', () => {
  const m = { contextTrain: 131072, contextSize: 65536 }
  assert.equal(coreWindow(m, 'ninfer'), 32768)
  m.contextSize = 8192
  assert.equal(coreWindow(m, 'ninfer'), 32768)
  m.coreWindows = { ninfer: 65536 }
  assert.equal(coreWindow(m, 'ninfer'), 65536)
})
test('default parallelism matches verification but a custom override is preserved', () => {
  assert.deepEqual(engineArgs({}, {}), ['--parallel', '1'])
  for (const flag of ['--parallel=3', '-np', '--parallel'])
    assert(!engineArgs({ batch: 128 }, { extraArgs: [flag] }).includes('--parallel'))
})
test('probe distinguishes chat errors, OOM and valid single token streams', async (t) => {
  let mode = 0
  t.mock.method(globalThis, 'fetch', async () =>
    mode === 2
      ? new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n')
      : Response.json({ error: mode ? 'out of memory' : 'unavailable' }, { status: 500 }),
  )
  const run = () =>
    measure({ port: 8123, signal: new AbortController().signal, minOutput: 1, allowUnknown: true })
  await assert.rejects(run(), /500/)
  mode++
  await assert.rejects(run(), /显存不足/)
  mode++
  assert.equal((await run()).text, 'OK')
})
test('profile helper refuses damaged, repeated or non-owned configuration on install and uninstall', (t) => {
  const dir = temp(t),
    pkg = join(dir, 'package.json'),
    patch = join(dir, 'cordis.patch.yml')
  const run = (verb = 'install', pm = 'pnpm') =>
    execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL('../tools/profile.mjs', import.meta.url)),
        dir,
        verb,
        'write',
        dir,
        pm,
        '',
        '',
      ],
      { stdio: 'pipe' },
    )
  const header = '# >>> dsh-local-models installer <<<\n'
  const end = '# <<< dsh-local-models installer <<<\n'
  const own = '- id: dsh-local-models\n'
  writeFileSync(pkg, '{}')
  for (const config of [
    header + own + '- id: other',
    own,
    header + own + end + end,
    end + header,
    header + own + '- id: other\n' + end,
  ]) {
    writeFileSync(patch, config)
    for (const op of ['install', 'uninstall']) assert.throws(() => run(op))
    assert.equal(readFileSync(patch, 'utf8'), config)
    assert.equal(readFileSync(pkg, 'utf8'), '{}')
  }
  writeFileSync(patch, '- id: other\n')
  run('install', 'npm')
  assert(JSON.parse(readFileSync(pkg)).dependencies['dsh-local-models'].startsWith('file:'))
  writeFileSync(patch, readFileSync(patch, 'utf8').replace('threads: 8', 'threads: 14'))
  run('install', 'npm')
  assert.match(readFileSync(patch, 'utf8'), /threads: 14/)
  run('uninstall', 'npm')
  assert.equal(readFileSync(patch, 'utf8'), '- id: other\n')
})
test('short Windows paths do not bypass the directory link check', async (t) => {
  const root = temp(t)
  const linked = join(root, 'ALIAS~1')
  const source = temp(t)
  writeFileSync(join(source, 'one.basalt'), 'model')
  symlinkSync(source, linked, process.platform === 'win32' ? 'junction' : 'dir')
  const model = { id: 'a', path: join(linked, 'one.basalt') }
  await assert.rejects(storage().preview(model, { action: 'trash' }), /链接/)
  assert.equal(readFileSync(join(source, 'one.basalt'), 'utf8'), 'model')
})
test('move rolls back only its own copy after a failed registry write', async (t) => {
  const dir = temp(t),
    dest = temp(t),
    files = storage(),
    m = { id: 'a', path: join(dir, 'test.basalt') }
  writeFileSync(m.path, 'sample')
  const plan = () => files.preview(m, { action: 'move', dir: dest })
  const p = await plan()
  await assert.rejects(
    files.apply(m, p.token, () => {
      throw Error('disk')
    }),
    /disk/,
  )
  assert(!existsSync(p.dest))
  assert.equal(readFileSync(m.path, 'utf8'), 'sample')
  const again = await plan()
  writeFileSync(again.dest, 'other')
  await assert.rejects(files.apply(m, again.token, () => {}))
  assert.equal(readFileSync(again.dest, 'utf8'), 'other')
})
test('log exports mask multi-line request fragments and client secrets', () => {
  const text = redact(
    'messages: [\n "private message"\n]\nclient_secret=hidden\nCUDA out of memory\nAuthorization: Bearer test',
  )
  assert.doesNotMatch(text, /private|hidden|Bearer/)
  assert.match(text, /out of memory/)
})
test('market keeps search and ordering independent of category', async (t) => {
  const market = createMarket({}, temp(t), () => {})
  t.after(() => market.dispose())
  t.mock.method(globalThis, 'fetch', async (url) => {
    const params = new URL(url).searchParams
    assert.equal(params.get('search'), 'Bonsai')
    assert.equal(params.get('sort'), 'likes')
    return Response.json([{ id: 'test/Bonsai-Coder' }, { id: 'test/Bonsai-Chat' }])
  })
  const input = { query: 'Bonsai', sort: 'likes' }
  assert.equal((await market.hfSearch({ ...input, purpose: 'Coder' })).results.length, 1)
  assert.equal((await market.hfSearch(input)).results.length, 2)
})
