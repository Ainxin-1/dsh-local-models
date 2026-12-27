import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  engineArgs,
  parseHelp,
  validateSettings,
  isTandemModel,
  signature,
  best,
} from '../host/engines.js'
import { discover } from '../host/connections.js'
import { latestTiming, measure, sample } from '../host/timings.js'
import { kvBytesPerToken } from '../gguf.js'
import { recommend } from '../host/planner.js'
import { createService } from '../index.js'
import { createBench, candidates } from '../host/benchmark.js'
import { setTimeout as wait } from 'node:timers/promises'
const info = {
  sizeBytes: 4096,
  kvLayerCount: 17,
  kvHeadCount: 4,
  keyLength: 256,
  layerCount: 65,
  contextTrain: 262144,
  hasDraftHead: true,
}
const hw = {
  totalMiB: 8192,
  freeMiB: 7200,
  vramMiB: 7200,
  backend: 'cuda',
  uuid: 'a',
  ram: { totalMiB: 16384 },
}
test('PQ2_0M is 36 bytes per 128 elements. Draft window is bounded by actual context', () => {
  assert.equal(kvBytesPerToken(info, 'pq2_0m'), 9792)
  const opt = {
    kvType: 'pq2_0m',
    draftWindow: 16384,
    drafts: 2,
    contextSize: 8192,
    hasDraftHead: true,
    speculative: true,
    batch: 512,
  }
  const argv = engineArgs(opt, {})
  assert.equal(argv[argv.indexOf('--spec-draft-window') + 1], '8192')
  assert.equal(argv[argv.indexOf('--spec-draft-type-v') + 1], 'pq2_0m')
  assert.equal(argv[argv.indexOf('--spec-draft-n-max') + 1], '2')
  assert.equal(argv.includes('draft-mtp'), true)
  assert.equal(engineArgs({ ...opt, hasDraftHead: false }, {}).includes('--spec-type'), false)
  assert.deepEqual(
    engineArgs({ speculative: true, hasDraftHead: true }, { speculativeDrafts: 1 }),
    ['--parallel', '1', '--spec-type', 'draft-mtp,ngram-mod', '--spec-draft-n-max', '1'],
  )
  assert(!parseHelp('draft-mtp q4_0').pq)
  assert(parseHelp(' --spec-draft-window N\n pq2_0m').pq)
})
test('expert inputs cannot become arbitrary flags or executables', () => {
  for (const bad of [
    { mode: 'other' },
    { engine: 'file.exe' },
    { batch: 5000 },
    { drafts: 55 },
    { threads: '8' },
    { draftWindow: 1 },
  ])
    assert.throws(() => validateSettings({}, bad))
  const m = {}
  validateSettings(m, { engine: 'auto', drafts: 2, mode: 'light', threads: 8 })
  assert.equal(m.threads, 8)
})
test('only supported expert models opt into hybrid planning, which does not claim all weights fit in VRAM', () => {
  const m = { engine: 'tandem', name: 'Qwen4-35B-A3B-GGUF.gguf' }
  const large = { ...info, isMoE: true, sizeBytes: 30000 * 2 ** 20 }
  assert(isTandemModel(large, m))
  assert(!isTandemModel(info, m))
  assert(!isTandemModel(large, { name: 'Bonsai 2.5 27B' }))
  assert.equal(recommend(large, hw, {}, {}).contextSize, undefined)
  const p = recommend(large, hw, {}, m)
  assert.equal(p.contextSize, 16384)
  assert.equal(p.estimatedVramBytes, null)
  assert.equal(p.engine, 'tandem')
  assert.equal(p.gpuLayers, null)
})
test('rankings reject invalid answers, slow runs and missing data', () => {
  const base = { ok: true, tps: 27, pp: 650, firstMs: 500, contextSize: 8192, peakGpu: 7300 }
  const fast = { ...base, tps: 58, pp: 110, firstMs: 4100 }
  const light = { ...base, tps: 17, peakGpu: 5000 }
  const long = { ...base, tps: 12, contextSize: 65536 }
  const rows = [
    { ...fast, ok: false, tps: 99 },
    { ...fast, tps: 80, unstable: true },
    base,
    fast,
    light,
    long,
  ]
  assert.equal(best(rows, 'smart'), base)
  assert.equal(best(rows, 'speed'), fast)
  assert.equal(best(rows, 'long'), long)
  assert.equal(best(rows, 'light'), light)
  assert.equal(best(rows, 'manual'), undefined)
  assert.equal(best([{ tps: 504, ok: true }], 'speed'), undefined)
})
test('signature changes with hardware, model, settings and runtime; mode alone preserves it', () => {
  const f = (m = {}, h = hw, exe = process.execPath) =>
    signature(info, { path: 'a', ...m }, h, {}, { exe: () => exe }, null, [])
  assert.equal(f(), f({ mode: 'speed' }))
  assert.notEqual(f(), f({ path: 'b' }))
  assert.notEqual(f(), f({ contextSize: 1234 }))
  assert.notEqual(f(), f({}, { ...hw, uuid: 'b' }))
  assert.notEqual(f(), f({}, hw, 'missing-file'))
})
test('current log only returns aggregate metrics and avoids crossing tasks', () => {
  const a =
    'slot print_timing: id  0 | task 8 | prompt processing, n_tokens = 6748, progress = 0.68, t =  10.94 s / 616.77 tokens per second'
  assert.deepEqual(latestTiming(a), { pp: 616.77, progress: 0.68 })
  const b =
    'task 8 | prompt eval time = 145.00 ms / 44 tokens (3.29 ms per token, 303.45 tokens per second)'
  const c =
    'task 3 | eval time = 1200.00 ms / 48 tokens (25.00 ms per token, 40.00 tokens per second)'
  assert.deepEqual(latestTiming([a, b, c].join('\n')), { output: 48, tps: 40 })
  assert.deepEqual(
    latestTiming([b, c.replace('task 3', 'task 8'), 'Private input text'].join('\n')),
    { pp: 303.45, promptMs: 145, input: 44, output: 48, tps: 40 },
  )
})
async function api(t) {
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.end(JSON.stringify({ data: [{ id: 'org/gguf-1' }] }))
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const { model, messages } = JSON.parse(Buffer.concat(chunks))
    const prompt = messages[0].content
    const text =
      model === 'wrong'
        ? 'No'
        : prompt.includes('17 plus')
          ? 'The result is 43'
          : prompt.includes('Python')
            ? 'def dedupe(items): return list(dict.fromkeys(items))'
            : 'RIVER-731 is the requested code.'
    const part = JSON.stringify({ choices: [{ delta: { content: text } }] })
    res.write('data: ' + part.slice(0, 7))
    await wait(6)
    res.end(
      part.slice(7) +
        '\r\n\r\ndata: ' +
        JSON.stringify({
          choices: [],
          usage: { completion_tokens: 70, prompt_tokens: 18 },
          timings: {
            prompt_per_second: 910,
            predicted_per_second: 47.8,
            predicted_n: 70,
            prompt_n: 18,
          },
        }) +
        '\n\ndata: [DONE]\n\n',
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return server.address().port
}
test('loopback streams survive split SSE events; failed checks do not qualify', async (t) => {
  const port = await api(t),
    signal = new AbortController().signal
  for (const bad of [-1, 80, 65536, '1245', 'localhost:80']) await assert.rejects(discover(bad))
  const r = await sample({ port, signal, alias: 'org/gguf-1', contextSize: 8192 }, () => {})
  assert.equal(r.tps, 47.8)
  assert.equal(r.quality, 3)
  assert(!('text' in r))
  await assert.rejects(
    sample({ port, signal, alias: 'wrong' }, () => {}),
    /算术/,
  )
  await assert.rejects(measure({ port, signal: AbortSignal.abort(), alias: 'a', prompt: 'x' }))
})
test('external service connects with its own API ID and detaches without stopping it or touching cloud', async (t) => {
  const port = await api(t),
    dir = mkdtempSync(join(tmpdir(), 'connections-'))
  const cloud = { models: [{ id: 'cloud' }] }
  let state = { providers: { cloud } }
  const editor = {
    entries: () => [{ options: { id: 'llm-pi-ai' } }],
    edit: (_, fn) => (state = fn(state)),
  }
  const service = createService({ get: () => editor }, { modelsDir: dir, backend: 'cpu' })
  t.after(() => {
    service.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  await service.ready
  const args = { op: 'attach', port, source: 'Strata', remoteId: 'org/gguf-1', contextSize: 8192 }
  assert.equal((await service.dispatch({ ...args, remoteId: 'other' })).ok, false)
  const { ok, id } = await service.dispatch(args)
  assert(ok)
  const provider = state.providers['local-' + id.replaceAll('_', '-')]
  assert.equal(provider.models[0].id, args.remoteId)
  assert.equal(provider.baseURL, 'http://127.0.0.1:' + port + '/v1')
  assert.equal(provider.models[0].contextWindow, 8192)
  assert.equal((await service.dispatch(args)).ok, false)
  assert((await service.dispatch({ op: 'checkExternal', id })).ok)
  assert((await service.dispatch({ op: 'detach', id })).ok)
  assert.deepEqual(state.providers, { cloud })
  assert.deepEqual(await discover(port), ['org/gguf-1'])
})
test('bench respects manual context and cancellation before first launch', async () => {
  const planner = {
    inspect: async (m) => ({ plan: { ...recommend(info, hw, {}, m), benchKey: 'k' } }),
    hardware: async () => hw,
    invalidate() {},
  }
  const engine = {
    exe: () => process.execPath,
    inspect: async () => ({ available: true, mtp: true, pq: true, window: true, draftKV: true }),
  }
  const model = { id: 'm_1', contextSize: 65536 }
  const result = await candidates(planner, engine, model, hw)
  assert(result.rows.length >= 4 && result.rows.every((r) => r.contextSize === 65536))
  const bench = createBench(planner, engine, {})
  const job = bench.run(model)
  assert(!bench.cancel('other'))
  assert(bench.cancel('m_1'))
  await assert.rejects(job, /已取消/)
  assert.equal(bench.snapshot(), null)
})
