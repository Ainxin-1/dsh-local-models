import { lifecycle } from '../host/lifecycle.js'
import { probeCapabilities } from '../host/capabilities.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { suggestions } from '../host/catalog.js'
import { connect, discover } from '../host/connections.js'
import { editProvider } from '../host/providers.js'
import { measure } from '../host/timings.js'
test('Magnitude uses the inference API for discovery, registration and streaming without touching other endpoints', async (t) => {
  const urls = []
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(url)
    if (url.endsWith('/models')) return Response.json({ data: [{ id: 'qwen3.5:gguf:q4' }] })
    return new Response(
      'data: {"choices":[{"delta":{"content":"The result is 43"}}],"usage":{"prompt_tokens":20,"completion_tokens":6}}\n\ndata: [DONE]\n\n',
    )
  })
  const port = 10100
  const m = await connect(
    { models: [] },
    { port, source: 'Magnitude', remoteId: 'qwen3.5:gguf:q4', contextSize: 8192 },
  )
  let base
  await editProvider(
    {
      get: () => ({
        entries: () => [{ options: { id: 'llm-pi-ai' } }],
        edit: (_, fn) => {
          base = Object.values(fn({}).providers)[0].baseURL
        },
      }),
    },
    m,
  )
  assert.equal(base, 'http://127.0.0.1:10100/inference/v1')
  await measure({
    alias: m.remoteId,
    port,
    prefix: '/inference/v1',
    signal: new AbortController().signal,
    prompt: 'test',
  })
  await discover(port)
  assert.deepEqual(urls, [
    base + '/models',
    base + '/chat/completions',
    'http://127.0.0.1:10100/v1/models',
  ])
})
test('market ranks complete quant groups against one pool and keeps partial and auxiliary files separate', () => {
  const rows = suggestions(
    'owner/Qwen3.5-Coder',
    [
      'Q4_K_M-00002-of-00002.gguf',
      'Q4_K_M-00001-of-00002.gguf',
      'Q2_K-00001-of-00004.gguf',
      'mmproj-f16.gguf',
      'Q8_0.gguf',
    ].map((file) => ({ file, bytes: (file.includes('Q8') ? 3000 : 400) * 2 ** 20 })),
    { vramMiB: 1200 },
  )
  assert.equal(rows[0].kind, '编程')
  assert.equal(rows[0].parts.length, 2)
  assert.equal(rows[0].recommended, true)
  assert(rows[0].engines.includes('betelgeuse'))
  assert.equal(rows[0].bytes, 800 * 2 ** 20)
  assert.equal(rows.filter((x) => x.fits).length, 1)
})
test('only hook-owned idle models may be switched and unloaded, never during tool steps or streams', async (t) => {
  const models = ['a', 'b', 'c'].map((id) => ({
    id,
    wake: true,
    idleMinutes: 1,
    switchIdle: true,
    lanAccess: id === 'c',
  }))
  let handler,
    live,
    time = 0
  const life = lifecycle(
    {
      on: (event, fn) => {
        handler = fn
      },
    },
    {
      state: () => ({ models }),
      queue: (fn) => fn(),
      now: () => time,
      busy: () => false,
      live: () => live,
      start: (m) => {
        live = { id: m.id, phase: 'ready' }
      },
      stop: () => {
        live = null
      },
    },
  )
  t.after(() => life.dispose())
  const call = (model, provider = 'local-' + model) =>
    handler({ provider, model }, async function* () {
      yield 1
    })
  await Array.fromAsync(call('a', 'cloud'))
  await Array.fromAsync(call('c'))
  assert(!live)
  const stream = call('a')
  await stream.next()
  assert.equal(live.id, 'a')
  time += 61000
  await life.sweep()
  await assert.rejects(call('b').next(), /空闲/)
  const agent = { model: { current: () => ({ provider: 'local-a', model: 'a' }) } }
  life.status(agent, true)
  await stream.return()
  time += 61000
  await life.sweep()
  assert(live)
  life.status(agent, false)
  await Array.fromAsync(call('b'))
  assert.equal(live.id, 'b')
  time += 61000
  await life.sweep()
  assert(!live)
  live = { id: 'b', phase: 'ready' }
  time += 61000
  await life.sweep()
  assert(live)
})
test('capability checks use synthetic images and keep malformed tool responses separate', async (t) => {
  let images = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const req = JSON.parse(init.body)
    const c = req.messages[0].content
    if (Array.isArray(c)) assert(c[0].image_url.url.startsWith('data:image/png;base64,iVBOR'))
    const content = Array.isArray(c)
      ? ['blue', 'red'][images++]
      : req.response_format
        ? '{"value":43}'
        : '43'
    return Response.json({ choices: [{ message: { content } }] })
  })
  const { at, ...checks } = await probeCapabilities({
    alias: 'a',
    port: 8765,
    signal: new AbortController().signal,
    vision: true,
  })
  assert.deepEqual(checks, { text: true, json: true, tools: false, thinking: false, image: true })
})

import { transfers, room } from '../host/transfers.js'
import { storage, scan } from '../host/storage.js'
import { mkdtemp, writeFile, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
test('queue serializes assets, pauses and advances past aborted entries', async () => {
  const q = transfers(),
    order = [],
    a = new AbortController(),
    b = new AbortController()
  q.set({ paused: true, rate: 2 })
  const one = q.use('model', 'a', a.signal, () => order.push(1))
  const two = q.use('engine', 'b', b.signal, () => order.push(2))
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(order, [])
  assert.equal(q.snapshot().tasks.length, 2)
  const cancelled = assert.rejects(two)
  b.abort()
  await cancelled
  q.set({ paused: false })
  await one
  await q.use('engine', 'c', a.signal, async () => {
    await q.pace(1024, a.signal)
    order.push(3)
  })
  assert.deepEqual(order, [1, 3])
  assert.throws(() => q.set({ rate: -1 }))
  assert.equal(q.snapshot().tasks.length, 0)
})
test('explicit scan checks content, previews expire on replacement, verified move and reversible trash', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lm-scan-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dest = join(dir, 'new')
  await mkdir(dest)
  const m = { id: 'a', path: join(dir, 'one.basalt') }
  await writeFile(m.path, 'data')
  await writeFile(join(dir, 'two.basalt'), 'data')
  await writeFile(join(dir, 'three.basalt'), 'else')
  const list = await scan({ path: dir, duplicates: true }, [m])
  assert.deepEqual(
    list.rows.filter((x) => x.duplicate).map((x) => x.duplicate.toLowerCase()),
    [m.path.toLowerCase()],
  )
  await assert.rejects(room(dir, Number.MAX_SAFE_INTEGER), /磁盘/)
  const files = storage()
  const preview = () => files.preview(m, { dir: dest, action: 'move' })
  const r = await preview()
  await assert.rejects(
    files.apply(m, 'wrong', () => {}),
    /无效/,
  )
  await writeFile(m.path, 'changed')
  await assert.rejects(
    files.apply(m, r.token, () => {}),
    /变化/,
  )
  const p = await preview()
  await files.apply(m, p.token, (_, path) => {
    m.path = path
  })
  await assert.rejects(readFile(r.from), { code: 'ENOENT' })
  assert.equal(await readFile(m.path, 'utf8'), 'changed')
  const del = await files.preview(m, { action: 'trash' })
  await files.apply(m, del.token, () => {})
  assert.equal(await readFile(del.dest, 'utf8'), 'changed')
  await assert.rejects(readFile(m.path), { code: 'ENOENT' })
  await assert.rejects(files.apply(m, del.token, () => {}))
})

import { redact, diagnose } from '../host/diagnostics.js'
import { fitTools } from '../host/context.js'
test('context overflow reproduction 160148 > 65536, prioritized tools fit without modifying source', () => {
  const issue = diagnose('request rejected: 160148 tokens > 65536')
  assert.equal(issue.title, '上下文超限')
  assert.equal(issue.detail, '160148 > 65536 tokens')
  const list = ['read', 'mcp__dev', 'mcp__web', 'irrelevant'].map((name, i) => ({
    name,
    description: 'x'.repeat(i === 3 ? 160148 : 21000),
  }))
  const selected = fitTools(list, 65536, ['mcp__web'])
  assert.deepEqual(selected, [list[0], list[2]])
  assert.equal(list.length, 4)
  assert(Buffer.byteLength(JSON.stringify(selected)) < 65536 * 0.675)
})
test('diagnostics distinguish common failures and mask local secrets and prompts', () => {
  for (const [text, expected] of [
    ['failed to bind', '端口冲突'],
    ['CUDA driver version is insufficient', '驱动或运行库不兼容'],
    ['invalid GGUF', '模型文件异常'],
    ['CUDA out of memory', '显存或内存不足'],
  ]) {
    assert.equal(diagnose(text).title, expected)
  }
  const log = [
    '--api-key private-1',
    'Authorization: Bearer private-2',
    'hf_private',
    'C:\\Users\\private\\m.gguf',
    '/home/private/model',
    'https://site/?signature=private',
    '"messages": "private"',
    'private@example.org',
    '127.0.0.1',
    'CUDA out of memory',
  ].join('\n')
  assert.doesNotMatch(redact(log), /private|127\.0/)
  assert.match(redact(log), /out of memory/)
})
import { gpuProfile, unsupported } from '../host/cores.js'
test('platform matrix limits bundled installs to Windows x64 without assuming GPU support', () => {
  for (const [os, arch] of [
    ['darwin', 'arm64'],
    ['linux', 'x64'],
    ['linux', 'arm64'],
    ['win32', 'arm64'],
    ['darwin', 'x64'],
  ]) {
    const profile = gpuProfile({ backend: 'cpu' }, os, arch)
    for (const id of ['llama', 'ninfer', 'tandem', 'basalt', 'poly', 'strata', 'betelgeuse'])
      assert.match(unsupported(id, profile), /Windows x64/)
  }
  const cpu = gpuProfile({ backend: 'cpu' }, 'win32', 'x64')
  assert.equal(unsupported('llama', cpu), undefined)
  assert(unsupported('tandem', cpu))
})
