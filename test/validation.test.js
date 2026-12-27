import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { race, ranked, schedule, trialEntry } from '../host/core-race.js'
import { identity, saveResults, stableWindow, validationInfo } from '../host/validation.js'
import { modelEngines } from '../host/model-engines.js'
import { verifyLong } from '../host/long-input.js'
const hw = {
  id: 'gpu-A',
  uuid: 'GPU-aaaa',
  backend: 'cuda',
  driver: 610,
  sm: 89,
  usedMiB: 345,
  ram: { usedMiB: 450 },
}
const model = {
  id: 'm_x',
  name: 'Qwen3.5 9B',
  path: 'Qwen3.5.gguf',
  architecture: 'qwen35',
  tensorTypes: [1],
  contextTrain: 262144,
  launch: { engine: 'llama' },
  contextSize: 65536,
  kvType: 'q8_0',
}
const items = ['llama', 'tandem', 'strata', 'poly', 'basalt', 'betelgeuse', 'ninfer'].map((id) => ({
  id,
  name: id,
  native: ['llama', 'tandem'].includes(id),
  ready: true,
  current: 'v1',
}))
const ctx = { engines: { exe: () => process.execPath }, cfg: {} }
const base = { modelId: 'm_x', contextSize: 8192 }
test('eligibility covers all seven engines, blocked builds and unconverted copies', () => {
  const ids = (m, it = items) => schedule(m, it, hw, base).choices.map((c) => c.id)
  assert.deepEqual(ids(model), ['llama', 'betelgeuse'])
  const bonsai = { ...model, name: 'Bonsai', path: 'Bonsai-2.5-27B-PTQ1_0.gguf' }
  assert.deepEqual(ids(bonsai), ['llama'])
  assert.match(modelEngines(bonsai, items).checks.at(-1).reason, /副本/)
  assert.deepEqual(
    ids(
      bonsai,
      items.map((i) => ({ ...i, copies: { m_x: { ready: true } } })),
    ),
    ['llama', 'ninfer'],
  )
  assert.deepEqual(ids({ ...model, path: 'x.basalt', format: 'basalt' }), ['basalt'])
  const moe = {
    ...model,
    name: 'Qwen3.6 35B',
    architecture: 'qwen35moe',
    launch: { tandemOK: true },
  }
  assert.deepEqual(ids(moe), ['llama', 'tandem', 'strata', 'poly', 'betelgeuse'])
  assert.deepEqual(
    ids(
      model,
      items.map((x) => (x.id === 'llama' ? { ...x, runtimeIssue: 'device' } : x)),
    ),
    ['betelgeuse'],
  )
  assert.throws(
    () =>
      schedule(
        model,
        items.map((i) => ({ ...i, ready: false })),
        hw,
        base,
      ),
    /可验证/,
  )
  assert.deepEqual(schedule(model, items, hw, { ...base, deep: true }).levels, [2048, 4096, 8192])
  assert.throws(() => schedule(model, items, hw, { ...base, only: 'ninfer' }), /不适用/)
  assert.throws(() => schedule({ ...model, contextTrain: 4096 }, items, hw, base), /档位/)
  assert.deepEqual(
    schedule(model, items, hw, { ...base, contextSize: 262144, only: 'llama' }).levels,
    [262144],
  )
})
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'verify-engine-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const ac = new AbortController()
  const job = { signal: ac.signal, step() {} }
  const calls = []
  let active = false
  const context = {
    ...ctx,
    dir,
    planner: {
      hardware: async () => hw,
      invalidate() {},
      inspect: async (m) => ({
        plan: { contextSize: m.contextSize, automaticCeiling: 65536, fitsEntirely: true },
      }),
    },
    cores: { snapshot: () => ({ items }), active: () => ({}) },
    makeServer: () => ({
      live: { ready: true },
      async launch(core, entry, state, p, save, signal, target) {
        assert(!active)
        assert.equal(target.uuid, hw.uuid)
        assert.equal(p.trial, true)
        active = true
        calls.push([core, p.contextSize])
        return { port: 1234, remoteId: core }
      },
      async drain() {
        active = false
        calls.push('exit')
      },
    }),
    sample: async (o) => ({
      ok: true,
      input: 550,
      firstMs: 420,
      tps: o.alias === 'llama' ? 15 : 20,
      pp: 400,
    }),
  }
  return { context, ac, job, calls }
}
test('trials are sequential, isolated and compare only equal tiers with real system peaks', async (t) => {
  const { context, job, calls } = setup(t)
  const state = { models: [structuredClone(model)] }
  const { rows } = await race(context, state, base, job)
  assert.deepEqual(state.models[0], model)
  assert.deepEqual(calls, [['llama', 8192], 'exit', ['betelgeuse', 8192], 'exit'])
  assert.equal(ranked(rows)[0].core, 'betelgeuse')
  assert(
    rows.every((r) => r.ok && r.short && !r.verified && r.peakGpu === 345 && r.peakRam === 450),
  )
  assert.deepEqual(readdirSync(context.dir), [])
})
test('cancellation drains the running server, discards partial rows and leaves settings intact', async (t) => {
  const { context, ac, job, calls } = setup(t)
  const state = { models: [structuredClone(model)] }
  context.sample = async () => {
    ac.abort()
    ac.signal.throwIfAborted()
  }
  await assert.rejects(race(context, state, base, job), { name: 'AbortError' })
  assert.deepEqual(calls, [['llama', 8192], 'exit'])
  assert.deepEqual(state.models[0], model)
  assert.deepEqual(readdirSync(context.dir), [])
})
test('timeouts and memory errors exclude failed engines and halt only their higher tiers', async (t) => {
  const { context, job, calls } = setup(t)
  context.sample = async (o) => {
    if (o.alias === 'llama') throw Error('CUDA out of memory')
    throw new DOMException('timeout', 'TimeoutError')
  }
  const { rows } = await race(context, { models: [model] }, { ...base, deep: true }, job)
  assert.deepEqual(
    rows.map((r) => r.error),
    ['显存不足', '验证超时'],
  )
  assert.equal(ranked(rows).length, 0)
  assert.equal(calls.length, 4)
})
test('custom endpoints are rejected, stale device identities stop a trial before launch', async (t) => {
  const { context, job, calls } = setup(t)
  context.cfg = { extraArgs: ['--port=8888'] }
  await assert.rejects(trialEntry(context, model, 'llama', 8192, hw), /隔离/)
  let n = 0
  context.planner.hardware = async () => (n++ ? { ...hw, id: 'B' } : hw)
  await assert.rejects(race(context, { models: [model] }, base, job), /设备已变化/)
  assert.equal(calls.length, 0)
})
const deep = { contextSize: 8192, signal: new AbortController().signal }
const fake = async (opts, messages, tools) => {
  const prompt = messages[0].content
  assert(
    prompt.includes('AX-473') &&
      prompt.indexOf('BY-816') > prompt.length * 0.4 &&
      prompt.indexOf('CZ-295') > prompt.length * 0.9,
  )
  return {
    input: 7800,
    message: tools
      ? { tool_calls: [{ function: { name: 'store_code', arguments: '{"code":"CZ-295"}' } }] }
      : { content: messages.length === 1 ? 'AX-473, BY-816, CZ-295' : 'BY-816' },
  }
}
test('deep verification requires measured input, three positions, follow-up and an actual tool call', async () => {
  const row = {}
  await verifyLong(deep, row, () => {}, fake)
  assert(row.verified && row.tools && row.followup && row.retrieval && row.longInput === 7800)
  for (const input of [null, 40, 8192]) {
    const bad = {}
    await assert.rejects(
      verifyLong(
        deep,
        bad,
        () => {},
        async (...args) => ({ ...(await fake(...args)), input }),
      ),
      /输入|余量/,
    )
    assert(!bad.verified)
  }
  for (const turn of [1, 3, 5]) {
    const bad = {}
    await assert.rejects(
      verifyLong(
        deep,
        bad,
        () => {},
        async (o, msgs, tools) =>
          msgs.length === turn
            ? { input: 7800, message: { content: 'wrong' } }
            : fake(o, msgs, tools),
      ),
      /未通过/,
    )
    assert(!bad.verified)
  }
})
test('record keys isolate file, settings, hardware and build, while rollback restores matching evidence', (t) => {
  const { context } = setup(t)
  const m = { ...model, path: join(context.dir, 'a.gguf') }
  writeFileSync(m.path, 'one')
  const v1 = identity(m, items[0], hw, ctx)
  const v2 = identity(m, { ...items[0], current: 'v2' }, hw, ctx)
  assert.notEqual(v1.key, v2.key)
  assert.notEqual(v1.key, identity(m, items[0], { ...hw, id: 'gpu-B' }, ctx).key)
  assert.notEqual(v1.key, identity({ ...m, threads: 12 }, items[0], hw, ctx).key)
  const row = {
    core: 'llama',
    contextSize: 8192,
    ok: true,
    deep: true,
    verified: true,
    run: 'one',
    tps: 40,
    ...v1,
  }
  saveResults(m, { rows: [row] })
  saveResults(m, { rows: [{ ...row, ...v2, run: 'two', tps: 30 }] })
  assert.equal(m.validations[0].change, -25)
  const info = validationInfo(m, items, hw, ctx)
  assert.equal(info.results[0].stale, true)
  assert.equal(info.checks[0].stable, 8192)
  assert.equal(m.contextSize, 65536)
  writeFileSync(m.path, 'updated')
  assert(!validationInfo(m, items, hw, ctx).checks[0].stable)
})
test('a quick pass never promotes a long tier, current capacity and later failures take precedence', () => {
  const ok = { ok: true, deep: true, contextSize: 8192, verified: true, key: 'k' }
  const rows = [
    { ...ok, deep: false, verified: false, contextSize: 65536 },
    ok,
    { ...ok, contextSize: 4096 },
  ]
  assert.equal(stableWindow(rows, 'k'), 8192)
  assert.equal(stableWindow(rows, 'k', 5000), 4096)
  assert.equal(stableWindow([{ ...ok, ok: false }, ...rows], 'k'), 4096)
  assert.equal(stableWindow(rows, 'other'), undefined)
})
