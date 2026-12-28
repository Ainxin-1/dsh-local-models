import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchAutomatic, chooseEngine, coreWindow, modelEngines } from '../host/model-engines.js'
import { signature } from '../host/engines.js'
import { createService } from '../index.js'

const available = ['llama', 'tandem', 'strata', 'poly', 'ninfer', 'basalt'].map((id) => ({
  id,
  name: id,
  native: ['llama', 'tandem'].includes(id),
  ready: true,
}))
const example = () => ({
  id: 'm_a',
  name: 'Bonsai',
  architecture: 'qwen35',
  path: 'Ternary-Bonsai-2.5-27B-Uncensored-PTQ1_0-mtp.gguf',
  launch: { engine: 'llama', tandemOK: false, contextSize: 65536 },
  contextTrain: 262144,
  contextSize: 65536,
  mode: 'speed',
  kvType: 'pq2_0m',
  speculative: true,
  bench: { key: 'untouched', rows: [{}] },
})
const ids = (m) => modelEngines(m, available).options.map((o) => o.id)
test('model picker filters incompatible, missing and blocked engines and remembers choice per model', async () => {
  const m = example(),
    before = structuredClone(m),
    other = example()
  assert.deepEqual(ids(m), ['llama', 'ninfer'])
  assert.deepEqual(ids({ ...m, path: 'Bonsai-2-9B-PQ2_0.gguf' }), ['llama'])
  assert.deepEqual(
    ids({ ...m, name: 'Qwen4-35B', architecture: 'qwen35moe', launch: { tandemOK: true } }),
    ['llama', 'tandem'],
  )
  assert.deepEqual(ids({ ...m, name: 'Qwen3.6-35B', architecture: 'qwen35moe' }), [
    'llama',
    'strata',
    'poly',
  ])
  await assert.rejects(chooseEngine(m, 'basalt', available))
  await assert.rejects(
    chooseEngine(
      m,
      'ninfer',
      available.map((v) => ({ ...v, ready: false })),
    ),
  )
  await assert.rejects(
    chooseEngine(
      m,
      'ninfer',
      available.map((v) => ({ ...v, blocked: 'driver' })),
    ),
  )
  await chooseEngine(m, 'ninfer', available)
  assert.equal(modelEngines(JSON.parse(JSON.stringify(m)), available).selected, 'ninfer')
  assert.equal(modelEngines(other, available).selected, 'llama')
  await chooseEngine(m, 'llama', available)
  assert.deepEqual(m, before)
})
test('managed windows are isolated and bounded, no promotion to 256K', () => {
  const m = example()
  assert.equal(coreWindow(m, 'ninfer'), 32768)
  m.contextSize = 262144
  assert.equal(coreWindow(m, 'ninfer'), 32768)
  m.coreWindows = { ninfer: 32768 }
  assert.equal(coreWindow(m, 'ninfer'), 32768)
  assert.equal(coreWindow(m, 'strata'), 8192)
  m.contextTrain = 4096
  assert.equal(coreWindow(m, 'ninfer'), 4096)
  assert.equal(m.contextSize, 262144)
})
test('native profiles restore tuning independently, failed switch leaves original untouched', async () => {
  const m = example()
  m.launch.tandemOK = true
  const orig = structuredClone(m)
  await assert.rejects(
    chooseEngine(m, 'tandem', available, async () => {
      throw Error('no memory')
    }),
  )
  assert.deepEqual(m, orig)
  const plan = async (x) => {
    x.launch = { engine: x.engine || 'llama', tandemOK: true, contextSize: x.contextSize ?? 16384 }
  }
  await chooseEngine(m, 'tandem', available, plan)
  assert.equal(m.engine, 'tandem')
  assert.equal(m.speculative, undefined)
  assert.equal(m.bench, undefined)
  m.contextSize = 8192
  await chooseEngine(m, 'llama', available, plan)
  assert.deepEqual(m.bench, orig.bench)
  assert.equal(m.contextSize, 65536)
  assert.equal(m.mode, 'speed')
  await chooseEngine(m, 'tandem', available, plan)
  assert.equal(m.contextSize, 8192)
  await assert.rejects(chooseEngine({ ...m, runtime: { pid: 1 } }, 'llama', available, plan))
})
test('switch preview uses released capacity, not the previous low-memory launch', async () => {
  const m = example()
  m.launch.budgetMiB = 128
  m.sizeBytes = 5 * 1024 ** 3
  await chooseEngine(m, 'ninfer', available, null, { vramMiB: 8000 })
  assert.equal(m.preferredCore, 'ninfer')
  assert.equal(m.contextSize, 65536)
})
test('managed auto retries only confirmed memory failures, after draining and without editing manual windows', async () => {
  const choice = { window: 32768, allowed: [2048, 4096, 8192, 16384, 32768, 65536] }
  const attempts = []
  const run = async (n) => {
    attempts.push(n)
    if (n > 8192) throw Object.assign(Error('memory'), { memoryFailure: true })
    return { ok: true }
  }
  const drain = async () => attempts.push('closed')
  const result = await launchAutomatic(choice, null, run, drain)
  assert.match(result.warning, /8K/)
  assert.deepEqual(attempts, [32768, 'closed', 16384, 'closed', 8192])
  attempts.length = 0
  await assert.rejects(launchAutomatic(choice, 32768, run, drain), /memory/)
  await assert.rejects(
    launchAutomatic(
      choice,
      null,
      async () => {
        throw Error('cancelled')
      },
      drain,
    ),
    /cancelled/,
  )
  assert.deepEqual(attempts, [32768])
  assert.equal(choice.window, 32768)
})
test('unrelated tandem installations do not invalidate Bonsai tuning', () => {
  const key = (path) =>
    signature(
      {},
      example(),
      {},
      {},
      { exe: (id) => (id === 'tandem' ? path : process.execPath) },
      null,
      [],
    )
  assert.equal(key(null), key(process.execPath))
})
test('Basalt models use normal import and per-model settings without GGUF parsing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-basalt-'))
  const path = join(dir, 'test.basalt')
  await writeFile(path, 'dummy model')
  const service = createService(
    { get: () => ({ entries: () => [{ options: { id: 'llm-pi-ai' } }], edit: () => {} }) },
    { modelsDir: dir },
  )
  t.after(async () => {
    service.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  await service.ready
  const run = (op, args) => service.dispatch({ op, ...args })
  const preview = await run('inspect', { path })
  assert.equal(preview.format, 'basalt')
  assert.equal(preview.info.architecture, 'Basalt')
  const add = await run('add', { path })
  assert(add.ok)
  const id = add.id
  assert.equal((await run('add', { path })).ok, false)
  assert.equal((await run('setEngine', { id, engine: 'llama' })).ok, false)
  assert.equal((await run('setCoreWindow', { id, core: 'basalt', contextSize: 4096 })).ok, true)
  assert.equal((await run('setCoreWindow', { id, core: 'basalt', contextSize: 7777 })).ok, false)
  const stored = JSON.parse(await readFile(join(dir, 'models.json')))
  assert.equal(stored.models[0].architecture, 'Basalt')
  assert.equal(stored.models[0].preferredCore, 'basalt')
  assert.equal(stored.models[0].coreWindows.basalt, 4096)
  assert.equal((await run('start', { id })).ok, false)
  const stale = await run('launchSelected', {
    id,
    engine: 'basalt',
    expected: { id, pid: 123, engine: 'llama' },
  })
  assert.match(stale.error, /运行状态已变化/)
  assert.equal((await run('launchSelected', { id, engine: 'llama', expected: null })).ok, false)
  assert.equal(
    JSON.parse(await readFile(join(dir, 'models.json'))).models[0].preferredCore,
    'basalt',
  )
  assert((await run('remove', { id })).ok)
  assert.equal(await readFile(path, 'utf8'), 'dummy model')
})
