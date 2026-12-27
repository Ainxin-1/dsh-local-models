import test from 'node:test'
import assert from 'node:assert/strict'
import { compatible, scaleShard } from '../host/betelgeuse.js'
import { release } from '../host/core-releases.js'
import { pinned } from '../host/native-assets.js'
import { coreWindow, chooseEngine, modelEngines } from '../host/model-engines.js'
import { unsupported } from '../host/cores.js'
import { serverSpec } from '../host/core-server.js'
import { layout } from '../host/core-install.js'

const id = 'betelgeuse'
const gpu = { sm: 89, driver: 621.24 }
const model = {
  id: 'm_q',
  path: 'E:\\Qwen & 3.5.gguf',
  name: 'Qwen3.5',
  architecture: 'qwen35',
  tensorTypes: [0, 8, 40],
  contextTrain: 262144,
  sizeBytes: 6346731072,
  contextSize: 65536,
  launch: {
    engine: 'llama',
    contextSize: 65536,
    kvType: 'q4_0',
    kvBytesPerToken: 10368,
    budgetMiB: 7800,
  },
}
const items = [
  { id: 'llama', native: true, ready: true },
  { id, ready: true },
]
test('selects the verified single Windows bundle through the mirror for supported GPUs', async (t) => {
  const hits = []
  t.mock.method(globalThis, 'fetch', async (u) => {
    hits.push(u.href)
    return Response.json(pinned.betelgeuse)
  })
  const sig = new AbortController().signal
  const cuda13 = await release(id, gpu, sig)
  const cuda12 = await release(id, { driver: 577, sm: 86 }, sig)
  assert.equal(hits.length, 2)
  assert(
    hits.every(
      (u) =>
        u ===
        'https://gh-proxy.com/https://api.github.com/repos/Betelgeuse-AI/Betelgeuse/releases/latest',
    ),
  )
  assert.equal(cuda13.files.length, 1)
  assert.match(cuda13.files[0].name, /cuda13.zip$/)
  assert.match(cuda12.files[0].name, /cuda12.zip$/)
  assert.notEqual(cuda13.key, cuda12.key)
  assert(unsupported(id, { ...gpu, sm: 75 }))
  assert(unsupported(id, { ...gpu, sm: 120 }))
  assert(unsupported(id, { ...gpu, driver: 510 }))
  assert(!unsupported(id, gpu))
  assert.match(layout('dir', id).exe, /bel-server\.exe$/)
})
test('renamed PrismML GGUFs and other architectures are excluded from the picker', () => {
  for (const patch of [
    { tensorTypes: [0, 8, 143] },
    { tensorTypes: [142] },
    { name: 'Bonsai' },
    { missing: true },
    { architecture: 'inkling2' },
    { tensorTypes: [] },
    { path: 'E:\\file.basalt' },
  ]) {
    const m = { ...model, ...patch }
    assert(!compatible(m))
    assert.deepEqual(
      modelEngines(m, items).options.map((x) => x.id),
      ['llama'],
    )
  }
  assert(compatible(model))
  assert(compatible({ ...model, architecture: 'qwen4exp', tensorTypes: [0, 23] }))
})
test('selecting Betelgeuse leaves the native window and custom measurements intact', async () => {
  const m = structuredClone({ ...model, bench: { rows: [{ tps: 12 }] } })
  const before = structuredClone(m)
  await chooseEngine(m, id, items)
  assert.equal(modelEngines(m, items).selected, id)
  assert.equal(coreWindow(m, id), 32768)
  m.coreWindows = { betelgeuse: 8192 }
  assert.equal(coreWindow(m, id), 8192)
  await chooseEngine(m, 'llama', items)
  assert.deepEqual(m, { ...before, coreWindows: { betelgeuse: 8192 } })
})
test('only Qwen4 gets host KV, lazy experts and the matching PLE shard', () => {
  const port = 8630
  const spec = (m) => serverSpec(id, {}, [], 'folder', { ...m, port }, m.path, 'token')
  const { args, config } = spec(model)
  assert.equal(config, undefined)
  assert.equal(args[args.indexOf('--model') + 1], model.path)
  for (const [k, v] of [
    ['--alias', 'm_q'],
    ['--host', '127.0.0.1'],
    ['--port', '8630'],
    ['--parallel', '1'],
    ['--ctx-size', '65536'],
    ['--cors-origins', 'localhost'],
  ])
    assert.equal(args[args.indexOf(k) + 1], v)
  assert(args.includes('--no-webui') && !args.includes('--kv-host-mib'))
  const four = spec({ ...model, architecture: 'qwen4exp', path: 'x-00001-of-00002.gguf' }).args
  assert(four.includes('nvfp4') && four.includes('--moe-cache-mib'))
  assert.equal(four[four.indexOf('--ple') + 1], 'x-00002-of-00002.gguf')
})
test('the compatibility shard contains only unit scalars and never overrides native scales', () => {
  const names = ['blk.0.attn_qkv.scale', 'blk.1.ffn_down.scale']
  const info = { architecture: 'qwen35', legacyQuant: true, nvfp4: names, scales: new Set() }
  const data = scaleShard(info)
  assert.equal(data.toString('ascii', 0, 4), 'GGUF')
  assert.equal(data.readBigUInt64LE(8), 2n)
  assert.equal(data.length % 32, 0)
  assert.equal(data.readFloatLE(data.length - 64), 1)
  assert.equal(data.readFloatLE(data.length - 32), 1)
  assert.equal(scaleShard({ ...info, scales: new Set(names) }), null)
  assert.equal(scaleShard({ ...info, nvfp4: [] }), null)
  for (const patch of [
    { scales: new Set([names[1]]) },
    { legacyQuant: false },
    { splitCount: 2 },
    { nvfp4: ['../bad.scale'] },
    { architecture: 'qwen4exp' },
  ])
    assert.throws(() => scaleShard({ ...info, ...patch }), /缩放/)
})
