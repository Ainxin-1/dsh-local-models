import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { createService, apply } from '../index.js'
import { openStore } from '../host/store.js'
import { createMarket } from '../host/market.js'
import { readGguf, kvBytesPerToken } from '../gguf.js'
import { createPlanner } from '../host/planner.js'

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lm-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function u32(n) {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n)
  return b
}
function u64(n) {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(BigInt(n))
  return b
}
function str(s) {
  return Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)])
}
function gguf(extra = {}, mtp = false) {
  const values = {
    'general.architecture': 'qwen35',
    'qwen35.block_count': 64,
    'qwen35.full_attention_interval': 4,
    'qwen35.attention.head_count_kv': 4,
    'qwen35.attention.key_length': 256,
    'qwen35.attention.value_length': 256,
    'qwen35.context_length': 65536,
    ...extra,
  }
  return Buffer.concat([
    Buffer.from('GGUF'),
    u32(3),
    u64(mtp ? 1 : 0),
    u64(Object.keys(values).length),
    ...Object.entries(values).flatMap(([k, v]) => [
      str(k),
      ...(typeof v === 'number' ? [u32(4), u32(v)] : [u32(8), str(v)]),
    ]),
    ...(mtp
      ? [str('blk.64.nextn.eh_proj.weight'), u32(1), u64(1), u32(0), u64(0), Buffer.alloc(16)]
      : []),
  ])
}
function fixture(t, hooks = {}) {
  const dir = temp(t)
  const path = join(dir, 'test.gguf')
  writeFileSync(path, gguf({}, true))
  const config = { providers: { other: { models: [{ reasoningEfforts: { false: 'off' } }] } } }
  const editor = {
    entries: () => [{ options: { id: 'llm-pi-ai' } }],
    edit: (_, cb) => Object.assign(config, cb(config)),
  }
  const service = createService(
    { get: () => editor, ...hooks },
    { modelsDir: dir, backend: 'cpu', vramOverrideMiB: 8192, portStart: 18401 },
  )
  t.after(() => service.dispose())
  return { dir, path, config, call: (op, args = {}) => service.dispatch({ op, ...args }) }
}
test('hybrid KV, real MTP tensor and truncated metadata', async (t) => {
  const path = join(temp(t), 'test.gguf')
  writeFileSync(path, gguf({}, true))
  const info = await readGguf(path)
  assert.equal(info.draftHeadBlock, 64)
  assert.equal(info.kvLayerCount, 16)
  assert.equal(kvBytesPerToken(info, 'q4_0'), 18432)
  writeFileSync(path, gguf().subarray(0, 38))
  assert.ok((await readGguf(path)).error)
})
test('shards must be complete and count toward the memory budget', async (t) => {
  const dir = temp(t),
    path = join(dir, 'model-00001-of-00002.gguf')
  const shard = (i) => gguf({ 'split.count': 2, 'split.no': i })
  writeFileSync(path, shard(0))
  const planner = createPlanner({ backend: 'cpu', vramOverrideMiB: 8192 })
  await assert.rejects(planner.inspect({ path }), /分片/)
  writeFileSync(join(dir, 'model-00002-of-00002.gguf'), shard(1))
  const result = await planner.inspect({ path })
  assert.equal(result.plan.weightsBytes, shard(0).length + shard(1).length)
})
test('corrupt stores cannot be mistaken for empty stores', (t) => {
  const dir = temp(t),
    file = join(dir, 'models.json')
  writeFileSync(file, '{')
  assert.throws(() => openStore(dir).load(), /阻止覆盖/)
  assert.equal(readFileSync(file, 'utf8'), '{')
})
test('serialized concurrent adds, duplicate rejection and safe removal', async (t) => {
  const { path, dir, config, call } = fixture(t)
  const other = join(dir, 'other.gguf')
  writeFileSync(other, gguf())
  const [a, b, c] = await Promise.all([path, other, path].map((p) => call('add', { path: p })))
  assert.ok(a.ok && b.ok && !c.ok)
  assert.notEqual(a.port, b.port)
  assert.deepEqual(config.providers.other.models[0].reasoningEfforts, { false: 'off' })
  assert.equal((await call('remove', { id: a.id })).removed, 1)
  assert.ok(existsSync(path))
  assert.equal((await call('snapshot')).models.length, 1)
})
test('preview never writes, invalid settings rejected, combined settings survive', async (t) => {
  const { path, call } = fixture(t)
  const { id } = await call('add', { path })
  const options = {
    id,
    contextSize: 8192,
    disableThinking: true,
    speculative: false,
    kvType: 'q8_0',
  }
  const r = await call('preview', options)
  assert.equal(r.plan.contextSize, 8192)
  assert.equal(r.plan.gpuLayers, 0)
  assert.equal((await call('list')).models[0].contextSize, undefined)
  assert.equal((await call('configure', { ...options, contextSize: 999999 })).ok, false)
  assert.ok((await call('configure', options)).ok)
  const m = (await call('list')).models[0]
  assert.equal(m.launch.disableThinking, true)
  assert.equal(m.launch.speculative, false)
  assert.equal(m.launch.kvType, 'q8_0')
})
test('automatic context removes only the selected override before startup and persists on reload', async (t) => {
  const { path, dir, call } = fixture(t)
  const other = join(dir, 'other.gguf')
  writeFileSync(other, gguf())
  const a = await call('add', { path, contextSize: 49152 })
  const b = await call('add', { path: other, contextSize: 65536 })
  const saved = await call('setContext', { id: a.id, contextSize: null, onlyIfStopped: true })
  assert.ok(saved.ok)
  assert.equal(saved.restarted, false)
  const disk = openStore(dir).load()
  const model = disk.models.find((m) => m.id === a.id)
  assert.equal(Object.hasOwn(model, 'contextSize'), false)
  assert.equal(model.launch.contextSize, model.launch.recommended)
  assert.equal(disk.models.find((m) => m.id === b.id).contextSize, 65536)
  assert.deepEqual((await call('snapshot')).running, [])
})
test('LAN keys are shown once and omitted from snapshots', async (t) => {
  const { path, call } = fixture(t)
  const { id } = await call('add', { path })
  const { generated } = await call('setLan', { id, enable: true })
  assert.match(generated, /^sk-/)
  for (const op of ['list', 'snapshot', 'status'])
    assert.equal(JSON.stringify(await call(op)).includes(generated), false)
  assert.equal((await call('setLan', { id, enable: false })).generated, null)
})
test('bridge rejects foreign addresses, foreign origin and missing header', async (t) => {
  let handler
  const clean = []
  apply(
    {
      effect: (fn) => clean.push(fn()),
      webServer: {
        register: (opts) => {
          handler = opts.handler
        },
      },
    },
    { modelsDir: temp(t) },
  )
  t.after(() => clean.forEach((fn) => fn?.()))
  for (const [remoteAddress, origin, token] of [
    ['192.168.0.1', 'http://localhost', '1'],
    ['127.0.0.1', 'http://other', '1'],
    ['127.0.0.1', 'http://localhost', ''],
  ]) {
    let status
    await handler(
      {
        method: 'POST',
        socket: { remoteAddress },
        headers: {
          host: 'localhost',
          origin,
          'content-type': 'application/json',
          'x-local-models': token,
        },
      },
      { writeHead: (code) => (status = code), end() {} },
    )
    assert.equal(status, 403)
  }
})
test('market sorting keeps the search keyword and blank searches list GGUF repositories', async (t) => {
  const { call } = fixture(t)
  let params
  t.mock.method(globalThis, 'fetch', async (url) => {
    params = new URL(url).searchParams
    return Response.json([{ id: 'test/Qwen3-8B-GGUF', downloads: 10, likes: 3 }])
  })
  const initial = await call('hfSearch')
  assert.equal(initial.results[0].repo, 'test/Qwen3-8B-GGUF')
  assert.equal(params.get('sort'), 'downloads')
  assert.equal(params.has('search'), false)
  for (const sort of ['likes', 'lastModified', 'downloads']) {
    const reply = await call('hfSearch', { sort, query: ' Qwen3 8B ' })
    assert.equal(reply.ok, true)
    assert.equal(params.get('filter'), 'gguf')
    assert.equal(params.get('search'), 'Qwen3 8B')
    assert.equal(params.get('sort'), sort)
  }
})
test('mirror gets no token, invalid paths rejected, verified downloads register once', async (t) => {
  const bytes = gguf(),
    calls = [],
    added = []
  const market = createMarket({ hfToken: 'test-only' }, temp(t), async (r) => {
    added.push(r)
    return { ok: true }
  })
  t.after(() => market.dispose())
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls.push({ url, opts })
    if (url.includes('/api/')) return Response.json([])
    return new Response(bytes)
  })
  await market.hfSearch({ query: 'abc' })
  const params = {
    repo: 'owner/repo',
    file: 'file.gguf',
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
  assert.throws(() => market.downloadFile({ ...params, file: '../bad.gguf' }))
  market.downloadFile(params)
  for (
    let i = 0;
    i < 100 && ['running', 'registering'].includes(market.market().jobs[0].state);
    i++
  )
    await delay(10)
  assert.equal(market.market().jobs[0].state, 'done')
  assert.equal(added.length, 1)
  for (const c of calls)
    if (!c.url.startsWith('https://huggingface.co/'))
      assert.equal(c.opts.headers.authorization, undefined)
})
test('a new download inherits local compaction, follows context changes and unregisters', async (t) => {
  const handlers = new Map()
  const { call, config } = fixture(t, {
    on(name, fn) {
      handlers.set(name, fn)
      return () => handlers.delete(name)
    },
  })
  const other = config.providers.other
  const bytes = gguf({ 'qwen35.context_length': 16384 })
  t.mock.method(globalThis, 'fetch', async () => new Response(bytes))
  await call('downloadFile', {
    repo: 'owner/repo',
    file: 'future.gguf',
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  })
  for (let i = 0; i < 150; i++) {
    if (!['running', 'registering'].includes((await call('market')).jobs[0].state)) break
    await delay(10)
  }
  assert.equal((await call('market')).jobs[0].state, 'done')
  const [model] = (await call('list')).models
  assert.equal(model.contextSize, undefined)
  const provider = 'local-' + model.id.replace(/_/g, '-')
  const route = { provider, model: model.id }
  const original = { headroomTokens: 65536, modelPolicies: [] }
  const engine = { config: original }
  const agent = {
    model: { current: () => route },
    ctx: { get: (k) => (k === 'compaction' ? engine : undefined) },
  }
  handlers.get('agent/status')({ agent, status: 'running' })
  assert.equal(engine.config.modelPolicies[0].headroomTokens, model.launch.contextSize / 8)
  assert.ok((await call('setContext', { id: model.id, contextSize: 8192 })).ok)
  assert.equal(config.providers[provider].models[0].maxTokens, 2048)
  assert.equal(engine.config.modelPolicies[0].headroomTokens, 1024)
  assert.equal((await call('remove', { id: model.id })).removed, 1)
  assert.equal(engine.config, original)
  assert.equal(config.providers.other, other)
})
test('download cancellation aborts network and never registers', async (t) => {
  const market = createMarket({}, temp(t), () => assert.fail('unexpected registration'))
  t.mock.method(
    globalThis,
    'fetch',
    async (url, { signal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('abort')))),
  )
  market.downloadFile({ repo: 'owner/repo', file: 'file.gguf' })
  market.downloadCancel({ alias: 'owner/repo/file.gguf' })
  await delay(50)
  assert.equal(market.market().jobs[0].state, 'cancelled')
})

test('custom destination persists independently, rejects invalid paths and registers actual GGUF files there', async (t) => {
  const { dir, path, call } = fixture(t)
  const root = join(temp(t), '我的 GGUF', '模型')
  const original = await call('snapshot')
  assert.equal(original.downloadDir, join(dir, 'downloads'))
  const saved = await call('setDownloadDir', { path: '"' + root + '"' })
  assert.ok(saved.ok)
  assert.equal(saved.downloadDir, root)
  assert.equal((await call('snapshot')).downloadDir, root)
  assert.equal(
    (await call('browse', { path: dir, directoriesOnly: true })).entries.some(
      (x) => x.kind === 'file',
    ),
    false,
  )
  for (const invalid of ['', 'relative', path, null]) {
    assert.equal((await call('setDownloadDir', { path: invalid })).ok, false)
  }
  const reloaded = createMarket({}, dir, () => {})
  assert.equal(reloaded.market().downloadDir, root)
  reloaded.dispose()
  const bytes = gguf()
  t.mock.method(globalThis, 'fetch', async () => new Response(bytes))
  const target = join(root, 'owner', 'repo', 'nested', 'model.gguf')
  const result = await call('downloadFile', {
    repo: 'owner/repo',
    file: 'nested/model.gguf',
    bytes: bytes.length,
    target: path,
  })
  assert.equal(result.target, target)
  for (let i = 0; i < 150; i++) {
    if (!['running', 'registering'].includes((await call('market')).jobs[0].state)) break
    await delay(10)
  }
  assert.equal((await call('market')).jobs[0].state, 'done')
  assert.equal((await call('list')).models[0].path, realpathSync.native(target))
  assert.deepEqual(readFileSync(target), bytes)
  assert.equal(
    (await call('setDownloadDir', { path: original.defaultDownloadDir })).downloadDir,
    original.downloadDir,
  )
  assert.ok(existsSync(target))
  assert.ok(existsSync(join(dir, 'models.json')))
})

test('ongoing jobs and explicit resumes retain the original target after a folder change', async (t) => {
  const dir = temp(t),
    next = temp(t)
  const market = createMarket({}, dir, async () => ({ ok: true }))
  t.after(() => market.dispose())
  const bytes = gguf()
  let notify
  const started = new Promise((resolve) => {
    notify = resolve
  })
  let first = true
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    if (!first) return new Response(bytes)
    first = false
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(Error('abort')))
      notify()
    })
  })
  const args = { repo: 'owner/repo', file: 'model.gguf', bytes: bytes.length }
  const alias = args.repo + '/' + args.file
  const old = market.downloadFile(args).target
  await started
  await market.setDownloadDir({ path: next })
  assert.equal(market.market().jobs[0].target, old)
  market.downloadCancel({ alias })
  for (let i = 0; i < 100 && market.market().jobs[0].state === 'running'; i++) await delay(10)
  assert.equal(market.downloadResume({ alias, target: next }).target, old)
  assert.equal(
    market.downloadFile({ ...args, file: 'other.gguf' }).target,
    join(next, args.repo, 'other.gguf'),
  )
  for (let i = 0; i < 100 && market.market().jobs.some((j) => j.state !== 'done'); i++)
    await delay(10)
  assert.deepEqual(readFileSync(old), bytes)
  assert.deepEqual(readFileSync(join(next, args.repo, 'other.gguf')), bytes)
})

test('malformed directory setting cannot silently fall back to the system disk', async (t) => {
  const dir = temp(t)
  writeFileSync(join(dir, 'download-settings.json'), '{')
  const market = createMarket({}, dir, () => {})
  assert.equal(market.market().downloadDir, null)
  assert.throws(() => market.downloadFile({ repo: 'owner/repo', file: 'm.gguf' }), /下载目录/)
  await market.setDownloadDir({ path: dir })
  assert.equal(market.market().downloadDir, dir)
  market.dispose()
})

test('cached measurements preserve custom windows, become stale on changes and respect a smaller budget', async (t) => {
  const path = join(temp(t), 'valid.gguf')
  writeFileSync(path, gguf({}, true))
  const fake = {
    exe: (k) => (k === 'tandem' ? null : process.execPath),
    inspect: async () => ({ mtp: true, window: true, pq: true, draftKV: true }),
  }
  const cfg = { backend: 'auto', threads: 8, speculativeDecode: true }
  const h = {
    freeMiB: 8192,
    totalMiB: 8192,
    vramMiB: 8192,
    backend: 'cuda',
    source: 'nvidia-smi',
    uuid: 'card',
  }
  const planner = createPlanner(cfg, fake)
  const model = {
    path,
    id: 'a',
    mode: 'speed',
    contextSize: 15360,
    kvType: 'q4_0',
    speculative: false,
  }
  const base = await planner.inspect(model, h)
  model.bench = {
    key: base.plan.benchKey,
    rows: [
      {
        ok: true,
        pp: 220,
        tps: 25,
        firstMs: 50,
        label: 'faster',
        contextSize: 15360,
        options: {
          engine: 'llama',
          kvType: 'pq2_0m',
          speculative: true,
          draftWindow: 8192,
          drafts: 2,
          threads: 8,
          batch: 512,
        },
      },
    ],
  }
  const tuned = (await planner.inspect(model, h)).plan
  assert.equal(tuned.tuned, 'faster')
  assert.equal(tuned.contextSize, 15360)
  assert.equal(tuned.drafts, 2)
  assert.equal(model.speculative, false)
  assert.equal((await planner.inspect({ ...model, contextSize: 8192 }, h)).plan.tuned, undefined)
  assert.equal((await planner.inspect(model, { ...h, freeMiB: 50 })).plan.tuned, undefined)
  assert.equal((await planner.inspect({ ...model, mode: 'manual' }, h)).plan.kvType, 'q4_0')
  assert.equal((await planner.inspect(model, { ...h, uuid: 'replacement' })).plan.tuned, undefined)
})
test('tandem-server is only considered for a supported CUDA MoE and the trusted host executable', async (t) => {
  const path = join(temp(t), 'Qwen4-35B-A3B-Q4_K_M.gguf')
  writeFileSync(path, gguf({ 'qwen35.expert_count': 64 }))
  const e = { exe: (k) => (k === 'tandem' ? process.execPath : null), inspect: async () => ({}) }
  const planner = createPlanner({ backend: 'auto' }, e)
  const h = {
    freeMiB: 8192,
    totalMiB: 8192,
    vramMiB: 8192,
    backend: 'cuda',
    source: 'nvidia-smi',
    name: 'fake',
  }
  const { plan } = await planner.inspect({ path }, h)
  assert.equal(plan.engine, 'tandem')
  assert.equal(plan.fitsEntirely, null)
  assert.equal(plan.contextSize, 16384)
  await assert.rejects(
    planner.inspect({ path, engine: 'tandem' }, { ...h, backend: 'cpu' }),
    /tandem/,
  )
  await assert.rejects(planner.inspect({ path, kvType: 'pq2_0m' }, h), /PQ2_0M/)
})
