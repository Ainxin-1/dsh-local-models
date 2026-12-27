// Completion and summary output share a context window with the input. Keep
// positive space even for the smallest configurable context (512 tokens).
export function limits(window) {
  if (!Number.isSafeInteger(window) || window < 512) throw Error('无效的本地上下文长度')
  const completion = Math.min(8192, Math.floor(window / 4))
  const headroom = Math.min(65536, Math.floor(window / 8))
  return { completion, headroom, summary: Math.min(8192, headroom) }
}

const key = (route) => JSON.stringify([route?.provider, route?.model])

// BasicCompactionEngine resolves exact (provider, model) pairs. Construct a
// new policy list, leaving the immutable original and all other routes intact.
export function withLocalPolicies(base, routes) {
  if (!routes.size) return base
  const policies = base.modelPolicies.filter((p) => !routes.has(key(p)))
  for (const [id, route] of routes) {
    const prior = base.modelPolicies.find((p) => key(p) === id)
    const { headroom, summary } = limits(route.window)
    const policy = {
      ...prior,
      provider: route.provider,
      model: route.model,
      headroomTokens: headroom,
      maxTokens: summary,
    }
    // A previously configured fixed retention can exceed a newly smaller window.
    const fixed = policy.retainTokens ?? base.retainTokens
    if (fixed != null && fixed >= Math.floor(route.window / 2)) {
      delete policy.retainTokens
      policy.retainRatio = 0.16
    }
    policies.push(Object.freeze(policy))
  }
  return Object.freeze({ ...base, modelPolicies: Object.freeze(policies) })
}

// More context should leave more space for conversation, not add hundreds
// of tools to the cold prompt. Scale down for small windows only.
const promptWindow = (window) => Math.min(window, 65536)
// Estimate just the serialized declarations, never the implementation objects.
// Prefer built-in tools. Keep ordering and the unmodified schemas of survivors.
export function fitTools(tools, window, preferred = []) {
  const pins = new Set(preferred)
  if (!tools?.length) return tools
  const budget = Math.floor(promptWindow(window) * 0.675)
  let bytes = 0
  const costs = tools.map(({ name, description, parameters }) => {
    const size = Buffer.byteLength(JSON.stringify({ name, description, parameters })) + 48
    bytes += size
    return { name, size, external: name.startsWith('mcp__') }
  })
  if (bytes <= budget) return tools
  const exclude = new Set()
  for (const row of costs.sort(
    (a, b) =>
      Number(pins.has(a.name)) - Number(pins.has(b.name)) ||
      Number(b.external) - Number(a.external) ||
      b.size - a.size,
  )) {
    if (bytes <= budget) break
    if (row.name === 'run_code' && row.size <= budget) continue
    exclude.add(row.name)
    bytes -= row.size
  }
  return tools.filter((tool) => !exclude.has(tool.name))
}

// Presets own isolated compaction services, including retained revisions of an
// existing conversation. The desktop's top-level configEditor entry is inactive.
// Adapt each live instance only, without persisting or replacing any preset.
export function localContexts(ctx, onStatus = () => {}, policy = () => []) {
  const routes = new Map()
  const engines = new Map()
  const masks = new Map()
  const off = []
  let disposed = false
  function attach(engine) {
    if (!engine || engines.has(engine) || !Array.isArray(engine.config?.modelPolicies)) return
    const base = engine.config
    const record = { base, applied: withLocalPolicies(base, routes) }
    engine.config = record.applied
    engines.set(engine, record)
    // On a model switch DSH prices the *previous* header before assembling the
    // new request. Project its old tool list into the local budget for pricing
    // only. Never edit the session, its messages or the persisted header.
    const check = engine.compactPressure
    if (typeof check === 'function') {
      const own = Object.hasOwn(engine, 'compactPressure')
      const project = function (agent, header, ...args) {
        const route = routes.get(key(header?.config))
        if (route && header?.tools) {
          const tools = fitTools(header.tools, route.window, policy(route))
          if (tools !== header.tools) header = { ...header, tools }
        }
        return check.call(this, agent, header, ...args)
      }
      engine.compactPressure = project
      record.undo = () => {
        if (engine.compactPressure !== project) return
        if (own) engine.compactPressure = check
        else delete engine.compactPressure
      }
    }
  }

  function sync(provider, model, window) {
    if (disposed) return
    const id = key({ provider, model })
    if (window == null) routes.delete(id)
    else {
      if (routes.get(id)?.window === window) return
      limits(window)
      routes.set(id, { provider, model, window })
    }
    for (const [engine, record] of engines) {
      if (engine.config !== record.applied) continue
      record.applied = withLocalPolicies(record.base, routes)
      engine.config = record.applied
    }
  }
  function clear(agent) {
    const mask = masks.get(agent)
    masks.delete(agent)
    mask?.remove()
  }
  function prepare(agent, selection = agent.model?.current?.()) {
    if (disposed) return
    const route = routes.get(key(selection))
    if (!route) return clear(agent)
    const registry = ctx.get('agentPresets')
    const engine = registry?.serviceFor?.(agent, 'compaction') ?? agent.ctx?.get?.('compaction')
    attach(engine)
    if (masks.get(agent)?.route === route) return
    clear(agent)
    const tools = agent.ctx?.get?.('tools')
    if (!tools?.getAll || !tools.restrict) return
    const all = tools.getAll(agent)
    const keep = fitTools(all, route.window, policy(route))
    if (keep === all) return
    const kept = new Set(keep.map((row) => row.name))
    const deny = all.map((row) => row.name).filter((name) => !kept.has(name))
    if (!deny.length) return
    const remove = tools.restrict({ deny })
    masks.set(agent, { route, remove })
  }
  function listen(name, fn) {
    if (!ctx.on) return
    const remove = ctx.on(
      name,
      (event) => {
        try {
          fn(event)
        } catch (err) {
          ctx.logger?.warn?.('本地模型上下文适配失败：' + err.message)
        }
      },
      { global: true, prepend: true },
    )
    if (typeof remove === 'function') off.push(remove)
  }
  // Both events precede ToolStep.capture. Restrictions are scoped to this
  // agent and released between turns and before it moves to a cloud model.
  listen('agent/status', ({ agent, status }) => {
    onStatus(agent, status === 'running')
    return status === 'running' ? prepare(agent) : clear(agent)
  })
  listen('agent/inbox/claimed', ({ agent }) => prepare(agent))
  listen('agent/disposed', ({ agent }) => {
    onStatus(agent, false)
    clear(agent)
  })
  if (ctx.on) {
    const remove = ctx.on(
      'agent/pre-step',
      async ({ agent, modelSelection }, next) => {
        if (modelSelection?.provider) prepare(agent, modelSelection)
        const decision = await next()
        const route = routes.get(key(modelSelection))
        return route ? localCatalog(decision, agent.session, route.window) : decision
      },
      { global: true, prepend: true },
    )
    if (typeof remove === 'function') off.push(remove)
  }
  function dispose() {
    disposed = true
    for (const remove of off) remove()
    for (const agent of masks.keys()) clear(agent)
    for (const [engine, record] of engines) {
      record.undo?.()
      if (engine.config === record.applied) engine.config = record.base
    }
    routes.clear()
    engines.clear()
  }
  return { sync, dispose }
}

// Large skill catalogs are generated context, not the user's input. Keep
// every name, the wrapper and the instructions; limit only the descriptions.
// Keep the shortened digest in source so a subsequent cloud step can publish
// the full catalog. Suppress identical local refreshes while it stays visible.
export function localCatalog(decision, session, window) {
  if (decision.kind !== 'enter') return decision
  const messages = decision.messages.flatMap((message) => {
    const { source, content } = message
    if (
      source?.kind !== 'skill-catalog' ||
      source.form !== 'catalog' ||
      !Array.isArray(source.entries) ||
      !source.entries.length ||
      !source.entries.every(
        (e) => typeof e?.name === 'string' && typeof e.description === 'string',
      ) ||
      content?.length !== 1 ||
      content[0].type !== 'text'
    )
      return [message]
    const text = content[0].text
    const section = /<available_skills>\n[\s\S]*?\n<\/available_skills>/
    if (text.length <= promptWindow(window) / 3 || !section.test(text)) return [message]
    const entries = source.entries.map(({ name, description }) => ({
      name,
      description:
        description.length > 36 ? Array.from(description).slice(0, 33).join('') + '…' : description,
    }))
    const compact = { ...source, entries }
    for (let i = (session?.surface?.nodes?.length ?? 0) - 1; i >= 0; i--) {
      const event = session.eventAt(session.surface.nodes[i])
      if (event?.type !== 'user/message' || event.data.source?.kind !== 'skill-catalog') continue
      const prior = event.data.source
      if (
        prior.incomplete === source.incomplete &&
        JSON.stringify(prior.entries) === JSON.stringify(entries)
      )
        return []
      break
    }
    const lines = entries.map(
      ({ name, description }) =>
        '- `' +
        name +
        '`: ' +
        description.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
    )
    const body = text.replace(section, () =>
      ['<available_skills>', ...lines, '</available_skills>'].join('\n'),
    )
    return [{ ...message, source: compact, content: [{ type: 'text', text: body }] }]
  })
  return { ...decision, messages }
}
