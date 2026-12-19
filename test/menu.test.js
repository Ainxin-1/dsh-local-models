import assert from 'node:assert/strict'
import test from 'node:test'
import { editProvider, providerIdOf } from '../host/providers.js'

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
