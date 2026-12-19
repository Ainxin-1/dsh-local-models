import assert from 'node:assert/strict'
import test from 'node:test'
import { fitTools, limits, localCatalog, localContexts } from '../host/context.js'
import { editProvider, providerIdOf } from '../host/providers.js'

test('local completion and headroom leave a positive input budget at every size', async () => {
  let settings = { providers: { cloud: { models: [{ id: 'abc', maxTokens: 65536 }] } } }
  const cloud = settings.providers.cloud
  const editor = {
    entries: () => [{ options: { id: 'llm-pi-ai' } }],
    edit: (_, change) => {
      settings = change(settings)
    },
  }
  const model = { id: 'm_a', name: 'foo.gguf', port: 8200 }
  for (const contextSize of [
    512, 1024, 2048, 4096, 8192, 16384, 32768, 49152, 65536, 98304, 131072, 262144, 1048576,
  ]) {
    model.launch = { contextSize, fitsEntirely: contextSize !== 262144 }
    await editProvider({ get: () => editor }, model)
    const { completion, headroom, summary } = limits(contextSize)
    assert.equal(settings.providers[providerIdOf(model)].models[0].maxTokens, completion)
    assert.equal(
      settings.providers[providerIdOf(model)].streamIdleTimeoutMs,
      contextSize === 262144 ? 900000 : undefined,
    )
    assert.ok(summary > 0 && summary <= completion)
    assert.ok(contextSize - completion - headroom >= contextSize / 2)
    assert.equal(settings.providers.cloud, cloud)
  }
  assert.equal(limits(65536).headroom, 8192)
  assert.equal(limits(16384).headroom, 2048)
})
const catalog = {
  source: {
    kind: 'skill-catalog',
    form: 'catalog',
    entries: [{ name: 'one', description: 'desc'.repeat(1500) }],
  },
  content: [
    {
      type: 'text',
      text: 'prefix<available_skills>\n' + 'desc'.repeat(1500) + '\n</available_skills>suffix',
    },
  ],
}
test('local catalog shortening keeps user content and avoids repeated updates', () => {
  const user = { ...catalog, source: { kind: 'user' } }
  const decision = { kind: 'enter', messages: [user, catalog] }
  const first = localCatalog(decision, {}, 8192)
  assert.equal(first.messages[0], user)
  assert.ok(first.messages[1].content[0].text.includes('one'))
  assert.ok(first.messages[1].content[0].text.endsWith('suffix'))
  const session = {
    surface: { nodes: [1] },
    eventAt: () => ({ type: 'user/message', data: first.messages[1] }),
  }
  assert.deepEqual(localCatalog(decision, session, 8192).messages, [user])
  assert.equal(localCatalog(decision, {}, 65536).messages[1], catalog)
})
test('isolated preset overlay follows local model changes and releases per-agent masks', async () => {
  const local = { provider: 'local-m-a', model: 'm_a' }
  const cloud = { provider: 'cloud', model: 'm_a' }
  const original = Object.freeze({
    headroomTokens: 65536,
    modelPolicies: Object.freeze([{ ...cloud, headroomTokens: 300 }]),
  })
  const engine = { config: original, compactPressure: (_, h) => h }
  const check = engine.compactPressure
  const handlers = new Map()
  const ctx = {
    get: () => ({ serviceFor: () => engine }),
    on: (k, f) => {
      handlers.set(k, f)
      return () => handlers.delete(k)
    },
  }
  const plugin = localContexts(ctx)
  const all = [
    { name: 'read', description: 'abc' },
    { name: 'mcp__test', description: 'abc'.repeat(25000) },
  ]
  let deny = []
  const tools = {
    getAll: () => all,
    restrict: (c) => {
      deny = c.deny
      return () => {
        deny = []
      }
    },
  }
  let selected = local
  const agent = { ctx: { get: () => tools }, model: { current: () => selected } }
  const status = (status) => handlers.get('agent/status')({ agent, status })
  plugin.sync(local.provider, local.model, 65536)
  status('running')
  assert.equal(engine.config.headroomTokens, 65536)
  assert.deepEqual(
    engine.config.modelPolicies.map((p) => p.headroomTokens),
    [300, 8192],
  )
  assert.equal(engine.config.modelPolicies[0], original.modelPolicies[0])
  assert.deepEqual(deny, ['mcp__test'])
  const full = { config: cloud, tools: all }
  assert.equal(engine.compactPressure(agent, full), full)
  assert.equal(engine.compactPressure(agent, { ...full, config: local }).tools.length, 1)
  assert.equal(full.tools.length, 2)
  plugin.sync(local.provider, local.model, 4096)
  assert.equal(engine.config.modelPolicies[1].headroomTokens, 512)
  status('idle')
  assert.deepEqual(deny, [])
  selected = cloud
  status('running')
  assert.deepEqual(deny, [])
  const decision = { kind: 'enter', messages: [catalog] }
  assert.equal(
    await handlers.get('agent/pre-step')({ agent, modelSelection: cloud }, async () => decision),
    decision,
  )
  plugin.sync(local.provider, local.model, null)
  assert.equal(engine.config, original)
  plugin.dispose()
  assert.equal(engine.compactPressure, check)
  assert.equal(handlers.size, 0)
  assert.deepEqual(fitTools(all, 262144), [all[0]])
  assert.deepEqual(fitTools(all, 1048576), fitTools(all, 65536))
})
