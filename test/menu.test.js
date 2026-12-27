import assert from 'node:assert/strict'
import test from 'node:test'
import { editProvider, providerIdOf } from '../host/providers.js'
import { randomUUID } from 'node:crypto'
import { localChats } from '../host/chat.js'
import { chatTimings } from '../host/timings.js'

function catalog() {
  const config = { providers: {} }
  const target = { options: { id: 'llm-pi-ai', config } }
  const inherited = { providers: {} }
  const editor = {
    entries: () => [target],
    edit: (_, change) => Object.assign(config, change(config, inherited)),
  }
  const ctx = { get: () => editor }
  return { ctx, config, inherited, editor }
}

test('empty library reconciles only orphaned native registrations and protects custom routes', async () => {
  const { ctx, config, inherited } = catalog()
  const model = () => ({
    id: 'm_' + randomUUID(),
    name: 'Qwen3.5-9B-NVFP4.gguf',
    port: 8601,
    launch: { contextSize: 4096 },
  })
  const orphan = model(),
    custom = model(),
    base = model(),
    remote = { ...model(), remoteId: 'user-gguf' }
  for (const m of [orphan, custom, base, remote]) await editProvider(ctx, m)
  const customKey = providerIdOf(custom)
  const baseKey = providerIdOf(base)
  config.providers[customKey].headers.Extra = 'preserve'
  inherited.providers[baseKey] = config.providers[baseKey]
  config.providers['local-m-manual'] = { displayName: '本地模型', models: [{ id: 'local' }] }
  const before = structuredClone(config.providers)
  delete before[providerIdOf(orphan)]
  await editProvider(ctx, null, false, [])
  assert.deepEqual(config.providers, before)
  await assert.rejects(editProvider(ctx, custom), /自定义服务/)
  await assert.rejects(editProvider(ctx, base, true), /自定义服务/)
  assert.deepEqual(config.providers, before)
})

test('managed chat checks the engine alias, refuses a mismatched server or stale catalog', async (t) => {
  const { editor, ctx } = catalog()
  const model = {
    id: 'm_' + randomUUID(),
    remoteId: 'local:qwen:abc',
    name: 'Qwen.gguf',
    core: 'magnitude',
    source: 'Magnitude',
    port: 8620,
    launch: { contextSize: 8192 },
  }
  await editProvider(ctx, model, false, [model], providerIdOf(model))
  let alias = 'other',
    catalogReady = false,
    count = 0,
    selected
  const state = { service: {}, pid: 123, model }
  const workspace = { path: 'work', sessionIds: [] }
  const services = {
    configEditor: editor,
    sessionController: {
      create: async () => {
        const sessionId = 's' + ++count
        workspace.sessionIds.push(sessionId)
        return { sessionId }
      },
    },
    agents: {
      get: () => ({
        model: {
          select: (route) => {
            selected = route
          },
          current: () => selected,
        },
      }),
    },
    workspaceRegistry: { get: () => workspace },
    llm: { isModelInCatalog: () => catalogReady, resolveCallConfig: async (route) => route },
  }
  const chats = localChats({ get: (k) => services[k], on() {} }, () => state)
  t.after(() => chats.dispose())
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, 'http://127.0.0.1:8620/inference/v1/models')
    return Response.json({ data: [{ id: alias }] })
  })
  const create = () => chats.create({ id: model.id, pid: 123, workspaceId: 'w' })
  await assert.rejects(create(), /没有提供/)
  alias = model.remoteId
  await assert.rejects(create(), /对话菜单/)
  assert.equal(count, 0)
  catalogReady = true
  const chat = await create()
  assert.equal(chat.sessionId, 's1')
  assert.deepEqual(selected, { provider: providerIdOf(model), model: model.remoteId })
  const other = { provider: 'manual', model: 'user-choice' }
  selected = other
  services.sessionController.create = async () => ({ sessionId: 's1' })
  await assert.rejects(create(), /保留原模型/)
  assert.equal(selected, other)
  services.sessionController.create = async () => ({ sessionId: 'detached' })
  await assert.rejects(create(), /未能加入工作区/)
  assert.equal(selected, other)
})

test('dialogue timings isolate turns and exclude prompts, reasoning and auxiliary calls', () => {
  let time = 0
  const metrics = chatTimings(() => time)
  const opts = {
    sessionId: 'private-id',
    tools: [{ name: 'secret' }],
    messages: [{ role: 'system', content: 'secret' }],
  }
  metrics.event(opts.sessionId, { type: 'turn/start', data: { turn: 1 } })
  assert.equal(metrics.begin({ ...opts, purpose: 'auxiliary' }, 'a'), undefined)
  time = 5
  const call = metrics.begin(opts, 'a', 'llama')
  call.observe({ type: 'reasoning-delta', text: 'secret' })
  time = 12
  call.observe({ type: 'text-delta', text: 'secret' })
  time = 31
  call.observe({ type: 'text-delta', text: 'secret' })
  call.observe({ type: 'usage', usage: { inputTokens: 100, cacheReadTokens: 10, outputTokens: 2 } })
  call.finish()
  assert.deepEqual(metrics.recent('a'), [
    {
      turn: 1,
      engine: 'llama',
      prepareMs: 5,
      tools: 1,
      systemChars: 6,
      input: 110,
      cached: 10,
      output: 2,
      firstMs: 7,
      generationMs: 19,
      at: 31,
    },
  ])
  assert.equal(metrics.begin(opts, 'a'), undefined)
  for (let turn = 2; turn < 8; turn++) {
    metrics.event(opts.sessionId, { type: 'turn/start', data: { turn } })
    const call = metrics.begin(opts, 'a', 'llama')
    call.observe({ type: 'text-delta', text: 'secret' })
    call.finish()
  }
  assert.deepEqual(
    metrics.recent('a').map((row) => row.turn),
    [7, 6, 5, 4],
  )
  assert.doesNotMatch(JSON.stringify(metrics.recent('a')), /secret|private/)
})

test('local entries stay together, retain routes and disambiguate duplicate short names', async () => {
  const library = [
    'Ternary-Bonsai-2.5-27B-Uncensored-PTQ1_0-mtp.gguf',
    'Ternary-Bonsai-2-27B-Abliterated-v2-PTQ1_0.gguf',
    'Qwen3-8B-Q4_K_M-00001-of-00003.gguf',
    'Qwen3-8B-Q8_0.gguf',
    'Qwen3-8B-Q8_0-mtp.gguf',
  ].map((name, i) => ({
    name,
    id: 'm_' + i,
    port: 8200 + i,
    launch: { contextSize: i ? 65536 : 262144 },
  }))
  const cloud = { displayName: 'Cloud', models: [{ id: 'remote' }] }
  let config = { providers: { cloud } }
  const editor = {
    entries: () => [{ options: { id: 'llm-pi-ai' } }],
    edit: (_, change) => {
      config = change(config)
    },
  }
  const sync = (i, remove = false) =>
    editProvider({ get: () => editor }, library[i], remove, library)
  const entries = () =>
    library
      .map(providerIdOf)
      .map((id) => config.providers[id])
      .filter(Boolean)
  await sync(0)
  config.providers.another = cloud
  for (const i of [1, 2, 3, 4]) await sync(i)
  assert.deepEqual(Object.keys(config.providers), [
    'cloud',
    ...library.map(providerIdOf),
    'another',
  ])
  assert.equal(config.providers.another, cloud)
  assert.deepEqual(
    entries().map((p) => p.models[0].name),
    [
      'Bonsai 2.5 27B',
      'Bonsai 2 27B',
      'Qwen3 8B · Q4_K_M',
      'Qwen3 8B · Q8_0',
      'Qwen3 8B · Q8_0 · 2',
    ],
  )
  for (const [i, provider] of entries().entries()) {
    assert.equal(provider.models[0].id, library[i].id)
    assert.equal(provider.baseURL, 'http://127.0.0.1:' + library[i].port + '/v1')
    assert.equal(provider.models[0].contextWindow, library[i].launch.contextSize)
  }
  const before = config
  await sync(1)
  assert.equal(config, before)
  await sync(3, true)
  await sync(4, true)
  assert.equal(entries()[2].models[0].name, 'Qwen3 8B')
})
