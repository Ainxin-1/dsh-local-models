import { menuName } from './model-files.js'
import { apiPath } from './connections.js'
import { limits } from './context.js'
import { isDeepStrictEqual } from 'node:util'
export const providerIdOf = (m) => 'local-' + m.id.replace(/_/g, '-')

// One visual group, independent endpoints. Keep the same provider/model IDs
// for saved sessions, and only qualify short names that would otherwise collide.
export function modelNames(library) {
  const locals = new Map()
  const counts = new Map()
  for (const model of library) {
    const id = providerIdOf(model)
    const label = menuName(model.name)
    locals.set(id, label)
    counts.set(label.name, (counts.get(label.name) ?? 0) + 1)
  }
  const used = new Set()
  for (const [id, { name, quant }] of locals) {
    const base = counts.get(name) > 1 && quant ? name + ' · ' + quant : name
    let label = base
    for (let n = 2; used.has(label); n++) label = base + ' · ' + n
    used.add(label)
    locals.set(id, { name, quant, label })
  }
  return locals
}

function groupLocalModels(providers, library, running, inherited) {
  const locals = modelNames(
    library.filter((m) => {
      const provider = providers[providerIdOf(m)]
      return (
        !inherited?.[providerIdOf(m)] &&
        generated(provider) &&
        provider.models[0].id === (m.remoteId ?? m.id)
      )
    }),
  )
  for (const [id, { label: name }] of locals) {
    const label = (id === running ? '运行中 · ' : '') + name
    const provider = providers[id]
    const [entry] = provider.models
    if (entry.name !== label) providers[id] = { ...provider, models: [{ ...entry, name: label }] }
  }
  const ordered = []
  let inserted = false
  for (const row of Object.entries(providers)) {
    if (!locals.has(row[0])) ordered.push(row)
    else if (!inserted) {
      for (const id of locals.keys()) ordered.push([id, providers[id]])
      inserted = true
    }
  }
  return Object.fromEntries(ordered)
}

function profile(model) {
  const { launch, port } = model
  const key = model.lanAccess ? model.apiKey : 'local'
  if (!key) throw Error('请先生成局域网密钥')
  return {
    displayName: '本地模型',
    api: 'openai-completions',
    baseURL: 'http://127.0.0.1:' + port + apiPath(model.source),
    // Slow manual configurations can take minutes to prefill a cold prompt.
    ...(launch.fitsEntirely === false ||
    (['llama', 'ninfer', 'betelgeuse'].includes(model.core) && launch.contextSize >= 32768)
      ? { streamIdleTimeoutMs: 15 * 60 * 1000 }
      : {}),
    headers: { Authorization: 'Bearer ' + key },
    compat: model.remoteId
      ? { supportsDeveloperRole: false, maxTokensField: 'max_tokens' }
      : {
          supportsDeveloperRole: false,
          maxTokensField: 'max_tokens',
          thinkingFormat: 'chat-template',
          chatTemplateKwargs: { reasoning_effort: { $var: 'thinking.effort' } },
        },
    models: [
      {
        id: model.remoteId ?? model.id,
        name: menuName(model.name).name,
        contextWindow: launch.contextSize,
        maxTokens: limits(launch.contextSize).completion,
        input: launch.mmproj ? ['text', 'image'] : ['text'],
        ...(model.remoteId
          ? {}
          : { reasoningEfforts: { low: 'low', medium: 'medium', high: 'xhigh' } }),
      },
    ],
  }
}

// Only claim the exact single-model template we write. A prefix, display name
// or loopback URL alone is never evidence of ownership.
function generated(p) {
  const entry = p?.models?.[0]
  const url = /^http:\/\/127\.0\.0\.1:(\d+)(\/inference)?\/v1$/.exec(p?.baseURL)
  if (
    !entry?.id ||
    !url ||
    typeof entry.name !== 'string' ||
    !Number.isSafeInteger(entry.contextWindow) ||
    entry.contextWindow < 512 ||
    !/^Bearer \S+$/.test(p.headers?.Authorization)
  )
    return false
  const expected = profile({
    id: entry.id,
    name: entry.name,
    port: Number(url[1]),
    remoteId: entry.reasoningEfforts ? undefined : entry.id,
    source: url[2] ? 'Magnitude' : undefined,
    lanAccess: true,
    apiKey: p.headers.Authorization.slice(7),
    launch: {
      contextSize: entry.contextWindow,
      mmproj: entry.input?.includes?.('image'),
      fitsEntirely: !p.streamIdleTimeoutMs,
    },
  })
  expected.models[0].name = entry.name
  return isDeepStrictEqual(expected, p)
}

function providerEntry(ctx) {
  const editor = ctx.get('configEditor')
  const target = editor?.entries?.().find((entry) => entry.options?.id === 'llm-pi-ai')
  if (!target) throw Error('无法同步模型菜单，请检查 llm-pi-ai 和 configEditor')
  return { editor, target }
}

export function checkProvider(ctx, model) {
  const id = providerIdOf(model)
  const p = providerEntry(ctx).target.options.config?.providers?.[id]
  const expected = profile(model)
  expected.models[0].name = p?.models?.[0]?.name
  if (!isDeepStrictEqual(expected, p)) throw Error('本地模型菜单与服务不一致，请先同步模型菜单')
  return { provider: id, model: model.remoteId ?? model.id }
}

// On startup, also reconcile an empty library. Never prune external services,
// inherited profiles or a custom provider even when its ID resembles ours.
export async function editProvider(ctx, model, remove = false, library = [model], running) {
  const { editor, target } = providerEntry(ctx)
  const id = model && providerIdOf(model)
  let changed
  await editor.edit(target, (current, inherited) => {
    const providers = { ...current?.providers }
    if (!model) {
      const keep = new Set(library.map(providerIdOf))
      for (const [key, p] of Object.entries(providers)) {
        const entry = p?.models?.[0]
        if (
          keep.has(key) ||
          inherited?.providers?.[key] ||
          !/^m_[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(entry?.id) ||
          key !== providerIdOf(entry) ||
          !entry.reasoningEfforts ||
          !generated(p)
        )
          continue
        delete providers[key]
        changed = key
      }
      if (!changed && !Object.keys(providers).length) return current
    } else {
      if (providers[id] && (!generated(providers[id]) || inherited?.providers?.[id]))
        throw Error('同一标识已被自定义服务占用，已保留原配置')
      if (remove) delete providers[id]
      else providers[id] = profile(model)
    }
    const grouped = groupLocalModels(providers, library, running, inherited?.providers)
    if (JSON.stringify(grouped) === JSON.stringify(current?.providers)) return current
    changed ||= id || Object.keys(grouped).find((key) => grouped[key] !== current.providers[key])
    return { ...current, providers: grouped }
  })
  if (changed) ctx.emit?.('llm/models-updated', changed)
}
