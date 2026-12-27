import { providerIdOf } from './providers.js'

// Only processes started by the request hook are eligible for automatic stop.
// An agent holds its claim across tool calls, even between two model streams.
export function lifecycle(
  ctx,
  { state, queue, live, start, stop, busy, report = () => {}, verify, timings, now = Date.now },
) {
  const requests = new Map(),
    agents = new Map()
  let owned,
    last = 0,
    closed = false
  const active = (id) => !!id && (requests.has(id) || [...agents.values()].includes(id))
  const touch = () => {
    last = now()
  }
  function status(agent, running) {
    const wasLocal = agents.delete(agent)
    if (running) {
      const route = agent.model?.current?.()
      if (route?.provider?.startsWith('local-')) {
        const s = state()
        const found = [s.coreSession, ...s.models].find(
          (m) => m && providerIdOf(m) === route.provider,
        )
        if (found) agents.set(agent, found.id)
      }
    }
    if (wasLocal) touch()
  }
  function eligible(m) {
    return !m?.core && m?.wake && !m.lanAccess && !m.preferredCore && m.format !== 'basalt'
  }
  async function acquire(id, signal) {
    if (closed) throw Error('插件已卸载')
    signal?.throwIfAborted()
    const m = state().models.find((x) => x.id === id)
    if (!eligible(m) || live()?.id === id) return
    if (busy()) throw Error('本地引擎正在处理任务，请稍后再试')
    const old = live()
    if (old && (old !== owned || !m.switchIdle || active(old.id) || old.phase !== 'ready'))
      throw Error('已有模型运行，请先停止或等待空闲')
    await start(m)
    owned = live()
    touch()
  }
  const off = ctx.on?.(
    'llm/stream',
    (opts, next) => {
      if (!opts.provider?.startsWith('local-')) return next()
      const s = state()
      const m = [s.coreSession, ...s.models].find((x) => x && providerIdOf(x) === opts.provider)
      if (!m) return next()
      return (async function* () {
        const id = m.id
        requests.set(id, (requests.get(id) || 0) + 1)
        try {
          if (eligible(m) && opts.model === id && (live()?.id !== id || live()?.phase !== 'ready'))
            await queue(() => acquire(id, opts.signal))
          opts.signal?.throwIfAborted()
          if (opts.sessionId) verify?.(opts, id)
          const timer = timings?.begin(opts, id, m.core || m.launch?.engine)
          let failed = false,
            received = false
          for await (const chunk of next()) {
            received = true
            timer?.observe(chunk)
            if (chunk?.reason?.kind === 'aborted') failed = true
            if (chunk?.error || chunk?.type === 'error' || chunk?.reason?.kind === 'error') {
              failed = true
              report(id, chunk.error || chunk.reason?.failure || chunk)
            }
            yield chunk
          }
          if (received && !failed) {
            timer?.finish()
            report(id, null)
          }
        } catch (error) {
          report(id, error)
          throw error
        } finally {
          const n = requests.get(id) - 1
          if (n) requests.set(id, n)
          else requests.delete(id)
          touch()
        }
      })()
    },
    { global: true, prepend: true },
  )
  async function sweep() {
    if (!owned || closed || owned !== live() || active(owned.id) || busy()) return
    await queue(async () => {
      if (!owned || closed || owned !== live() || active(owned.id) || busy()) return
      const m = state().models.find((x) => x.id === owned.id)
      if (
        !eligible(m) ||
        !m.idleMinutes ||
        owned.phase !== 'ready' ||
        now() - last < m.idleMinutes * 60000
      )
        return
      await stop(m.id)
      owned = null
    })
  }
  const timer = setInterval(() => sweep().catch(() => {}), 15000)
  timer.unref?.()
  return {
    sweep,
    active,
    status,
    available: !!ctx.on,
    dispose() {
      closed = true
      clearInterval(timer)
      if (typeof off === 'function') off()
      agents.clear()
    },
  }
}
