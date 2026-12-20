import { limits } from './context.js'
export const providerIdOf = (m) => 'local-' + m.id.replace(/_/g, '-')

function menuName(fileName) {
  const stem = fileName.replace(/\.gguf$/i, '').replace(/-\d{5}-of-\d{5}$/i, '')
  const plain = stem.replace(/[-_. ]mtp$/i, '')
  const quant = plain.match(/[-_. ]((?:PTQ|IQ|Q)\d[\w.]*|BF16|F16|F32)$/i)
  const base =
    plain
      .slice(0, quant?.index)
      .replace(/^ternary[-_ ]+(?=bonsai\b)/i, '')
      .replace(/[-_ ]+(?:uncensored|abliterated)(?:[-_ ]+v[\d.]+)?$/i, '')
      .replace(/[-_ ]+/g, ' ')
      .trim() || stem
  const short = Array.from(base)
  return {
    name: short.length > 22 ? short.slice(0, 21).join('').trimEnd() + '…' : base,
    quant: quant?.[1],
  }
}

// One visual group, independent endpoints. Keep the same provider/model IDs
// for saved sessions, and only qualify short names that would otherwise collide.
function groupLocalModels(providers, library) {
  const locals = new Map()
  const counts = new Map()
  for (const model of library) {
    const id = providerIdOf(model)
    if (providers[id]?.models?.[0]?.id !== (model.remoteId ?? model.id)) continue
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

export async function editProvider(ctx, model, remove = false, library = [model]) {
  const editor = ctx.get('configEditor')
  const target = editor?.entries().find((entry) => entry.options?.id === 'llm-pi-ai')
  if (!target) throw Error('无法同步模型菜单，请检查 llm-pi-ai 和 configEditor')
  const id = providerIdOf(model)
  await editor.edit(target, (current) => {
    const providers = { ...current?.providers }
    if (remove) {
      if (!providers[id]) return current
      delete providers[id]
    } else {
      const { launch, port } = model
      const key = model.lanAccess ? model.apiKey : 'local'
      if (!key) throw Error('请先生成局域网密钥')
      const next = {
        displayName: '本地模型',
        api: 'openai-completions',
        baseURL: 'http://127.0.0.1:' + port + '/v1',
        // Slow manual configurations can take minutes to prefill a cold prompt.
        ...(launch.fitsEntirely === false ||
        (['llama', 'ninfer'].includes(model.core) && launch.contextSize >= 32768)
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
      providers[id] = next
    }
    const grouped = groupLocalModels(providers, library)
    if (JSON.stringify(grouped) === JSON.stringify(current?.providers)) return current
    return { ...current, providers: grouped }
  })
}
