import { resolve, basename } from 'node:path'
import { existsSync, mkdirSync } from 'node:fs'
import { modelEngines, chooseEngine, coreWindow, windows } from './host/model-engines.js'
import { realpath, stat } from 'node:fs/promises'
import { randomBytes, randomUUID } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import { race } from './host/core-race.js'
import { coreManager } from './host/cores.js'
import { coreServer } from './host/core-server.js'
import { sample } from './host/timings.js'
import { createBench } from './host/benchmark.js'
import { createEngines, validateSettings } from './host/engines.js'
import { sources, connect, discover, checkConnection } from './host/connections.js'
import { createPlanner } from './host/planner.js'
import { createRuntime } from './host/runtime.js'
import { openStore } from './host/store.js'
import { editProvider, providerIdOf } from './host/providers.js'
import { localContexts } from './host/context.js'
import { browse, findFreePort, probePort } from './host/system.js'
import { createMarket } from './host/market.js'

export const inject = ['webServer']
const DEFAULTS = {
  modelsDir: 'local-models',
  portStart: 8200,
  serverExe: '',
  backend: 'auto',
  device: '',
  gpuLayers: null,
  vramOverrideMiB: 0,
  extraArgs: [],
  speculativeDecode: true,
  speculativeContext: null,
  speculativeDrafts: 1,
  hfToken: '',
  threads: 8,
  startupTimeoutMs: 180000,
  attachProjector: true,
  autoStart: false,
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** Answer with JSON and no-store caching. */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function allowOwnerRequest(req) {
  const remote = req.socket?.remoteAddress
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) return false
  const { host, origin } = req.headers
  if (origin) {
    try {
      if (new URL(origin).host !== host) return false
    } catch {
      return false
    }
  }
  return (
    req.headers['x-local-models'] === '1' &&
    /^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')
  )
}
const pathKey = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p))
function lookup(state, id) {
  const model = state.models.find((m) => m.id === id)
  if (!model) throw Error('找不到这个模型')
  return model
}
function applySettings(model, values) {
  validateSettings(model, values)
  for (const key of ['disableThinking', 'attachProjector', 'speculative']) {
    if (key in values) {
      if (typeof values[key] !== 'boolean') throw Error('参数无效 ' + key)
      model[key] = values[key]
    }
  }
  if ('contextSize' in values) {
    if (values.contextSize === null) delete model.contextSize
    else if (Number.isSafeInteger(values.contextSize) && values.contextSize >= 512)
      model.contextSize = values.contextSize
    else throw Error('上下文至少为 512 tokens')
  }
  if ('kvType' in values) {
    if (!['q4_0', 'q8_0', 'f16', 'pq2_0m'].includes(values.kvType)) throw Error('未知 KV 精度')
    model.kvType = values.kvType
  }
  if (typeof values.label === 'string') model.archLabel = values.label.trim().slice(0, 60)
}
const changes = new Set([
  'setEngine',
  'setCoreWindow',
  'installCore',
  'rollbackCore',
  'switchNative',
  'compareCore',
  'convertCore',
  'startCore',
  'stopCore',
  'testCore',
  'benchmark',
  'attach',
  'detach',
  'checkExternal',
  'quickTest',
  'start',
  'stop',
  'select',
  'add',
  'remove',
  'configure',
  'setLan',
  'setThinking',
  'setContext',
  'setDownloadDir',
  'setProjector',
  'setSpeculative',
  'setArchLabel',
  'sync',
])
export function createService(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...config }
  if (!Number.isInteger(cfg.portStart) || cfg.portStart < 1 || cfg.portStart > 65535)
    throw Error('无效的起始端口')
  const dir = resolve(process.env.DSH_HOME ?? process.cwd(), cfg.modelsDir)
  mkdirSync(dir, { recursive: true })
  const store = openStore(dir)
  const engines = createEngines(cfg, dir)
  const planner = createPlanner(cfg, engines)
  const bench = createBench(planner, engines, cfg)
  const externalStop = new AbortController()
  const contexts = localContexts(ctx)
  let closed = false,
    tail = Promise.resolve()
  function queue(fn) {
    const result = tail.then(() => {
      if (closed) throw Error('插件已卸载')
      return fn()
    })
    tail = result.catch(() => {})
    return result
  }
  const runtime = createRuntime(cfg, dir, store, (id, pid) => {
    void queue(() => {
      const state = store.load()
      const m = state.models.find((m) => m.id === id)
      if (m?.runtime?.pid === pid) {
        delete m.runtime
        store.save(state)
      }
    }).catch((err) => ctx.logger?.warn?.(err.message))
  })
  const market = createMarket(cfg, dir, dispatch)
  const syncErrors = new Map()
  const cores = coreManager(cfg, dir)
  const server = coreServer(dir, (m) => {
    void queue(async () => {
      const state = store.load()
      if (state.coreSession?.token === m.token) await restoreCore(state)
    }).catch((e) => ctx.logger?.warn?.(e.message))
  })
  async function restoreCore(state) {
    const session = state.coreSession
    if (!session) return {}
    const base = state.models.find((m) => m.id === session.id)
    contexts.sync(providerIdOf(session), session.remoteId || session.token, null)
    const result = base?.launch ? await sync(state, base) : await sync(state, session, true)
    if (!result.warning) {
      delete state.coreSession
      store.save(state)
    }
    return result
  }
  async function sync(state, model, remove = false) {
    try {
      if (closed) throw Error('插件已卸载')
      const all = [...state.models, ...(state.connections ?? [])]
      if (!remove && model.core) {
        const ix = all.findIndex((m) => m.id === model.id)
        if (ix < 0) all.push(model)
        else all[ix] = model
      }
      await editProvider(ctx, model, remove, all)
      contexts.sync(
        providerIdOf(model),
        model.remoteId ?? model.id,
        remove ? null : model.launch.contextSize,
      )
      syncErrors.delete(model.id)
      return { registered: !remove }
    } catch (err) {
      syncErrors.set(model.id, err.message)
      return { registered: false, warning: err.message, registerError: err.message }
    }
  }
  async function assignPort(state, model) {
    if (model.port && !(await probePort(model.port))) return
    const taken = new Set([...state.models, ...(state.connections ?? [])].map((m) => m.port))
    model.port = await findFreePort(cfg.portStart, taken)
    if (!model.port) throw Error('没有可用端口')
  }
  async function plan(model, budget) {
    const { info, plan } = await planner.inspect(model, budget)
    if (plan.tandemOK) model.tandemOK = true
    if (!plan.contextSize) throw Error(plan.warnings.join(' '))
    Object.assign(model, {
      architecture: info.architecture,
      sizeBytes: info.sizeBytes,
      contextTrain: info.contextTrain,
      launch: plan,
    })
    return plan
  }
  async function start(state, model, restart = false) {
    const { id } = model
    const live = runtime.live
    if (live?.id === id && !restart) return { ok: true, ...runtime.snapshot()[0] }

    if (model.runtime && live?.id !== id) throw Error('上次服务仍有进程记录，请先确认进程状态')
    // Validate before displacing the active model. Its pre-launch sample
    // includes the memory that will be released on stop.
    let budget = live?.budget ?? (await planner.hardware(true))
    await plan(model, budget)
    if (!runtime.exe(model.launch.engine))
      throw Error('未找到对应的推理引擎，请前往「引擎」下载安装')
    if (live?.id !== id) await assignPort(state, model)
    if (live) {
      await runtime.stop(state, live.id)
      // Measure the baseline after the old process has released its allocation.
      budget = await planner.hardware(true)
      await plan(model, budget)
    }
    let result
    try {
      result = await runtime.launch(state, model, budget)
    } catch (err) {
      if (!model.launch.tuned || closed || runtime.live || /取消|端口/.test(err.message)) throw err
      const label = model.launch.tuned
      const failed = model.bench?.rows.find((x) => x.label === label)
      if (failed) {
        failed.ok = false
        failed.error = '启动失败，已排除'
      }
      const original = { ...model, mode: 'manual' }
      model.mode = 'manual'
      budget = await planner.hardware(true)
      model.launch = await plan(original, budget)
      result = await runtime.launch(state, model, budget)
      result.warning = '实测配置启动失败，本次已恢复原参数'
    }
    planner.invalidate()
    return { ...result, displaced: live && live.id !== id ? 1 : 0, ...(await sync(state, model)) }
  }
  function list(state) {
    return {
      ok: true,
      currentId: state.currentId,
      connections: state.connections ?? [],
      sources,
      models: state.models.map(({ apiKey, contextTrials, nativeProfiles, ...m }) => ({
        ...m,
        missing: !existsSync(m.path),
      })),
    }
  }
  async function status(state) {
    const phase = runtime.live?.phase
    const hw = await planner.hardware(false, phase === 'loading' ? 1000 : phase ? 2000 : 5000)
    await runtime.updateTiming()
    const running = runtime.snapshot()
    const serverExe = runtime.exe()
    const coreInfo = cores.snapshot(state.models)
    const available = coreInfo.error
      ? [
          { id: 'llama', name: 'llama.cpp', native: true, ready: !!serverExe },
          { id: 'tandem', name: 'tandem.cpp', native: true, ready: !!engines.exe('tandem') },
        ]
      : coreInfo.items
    const lanAddresses = Object.values(networkInterfaces())
      .flat()
      .filter((i) => i?.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.'))
      .map((i) => i.address)
    return {
      ok: true,
      running,
      serverExe,
      supportsPQ: !!(await engines.inspect('llama')).pq,
      serverExeFound: !!serverExe || !!engines.exe('tandem'),
      tandemExe: engines.exe('tandem'),
      coreInfo,
      modelEngines: Object.fromEntries(state.models.map((m) => [m.id, modelEngines(m, available)])),
      coreSession: server.snapshot(),
      benchmark: bench.snapshot(),
      modelsDir: dir,
      lanAddresses,
      stale: state.models
        .filter((m) => m.runtime && m.id !== runtime.live?.id)
        .map((m) => ({ id: m.id, ...m.runtime })),
      launchFailures: Object.fromEntries(runtime.failures),
      syncErrors: Object.fromEntries(syncErrors),
      apiKeys: Object.fromEntries(
        state.models.map((m) => [m.id, m.apiKey ? '…' + m.apiKey.slice(-4) : null]),
      ),
      hardware: hw,
    }
  }
  async function run({ op, ...args }) {
    if (
      [
        'market',
        'hfSearch',
        'hfFiles',
        'setDownloadDir',
        'downloadFile',
        'downloadCancel',
        'downloadResume',
      ].includes(op)
    )
      return market[op](args)
    if (op === 'engines')
      return {
        ok: true,
        llama: await engines.inspect('llama'),
        tandem: await engines.inspect('tandem'),
      }
    if (op === 'discover') return { ok: true, ids: await discover(args.port) }
    if (op === 'browse')
      return browse(
        args.path,
        args.directoriesOnly === true,
        args.models === true ? 'all' : args.basalt === true,
      )
    if (op === 'checkCores') {
      await cores.check(args.force === true)
      return { ok: true }
    }
    if (op === 'cancelCore') {
      cores.cancel()
      return { ok: true }
    }
    if (['installCore', 'rollbackCore', 'switchNative'].includes(op)) {
      if (
        server.live ||
        bench.snapshot() ||
        runtime.live ||
        store.load().models.some((m) => m.runtime)
      )
        throw Error('请先停止正在运行的模型和跑分')
      if (op === 'switchNative') cores.switchNative(args.core, args.external)
      else await cores.apply(args.core, args.key, op === 'rollbackCore')
      planner.invalidate()
      return { ok: true }
    }
    if (op === 'snapshot') await initialized
    const state = store.load()
    if (op === 'stop' && state.coreSession?.id === args.id) return run({ op: 'stopCore' })
    if (
      server.live &&
      (['start', 'benchmark'].includes(op) ||
        (changes.has(op) &&
          args.id === server.live.model.id &&
          !['stopCore', 'testCore'].includes(op)))
    )
      throw Error('请先停止正在运行的模型')
    switch (op) {
      case 'setEngine': {
        const model = lookup(state, args.id)
        await chooseEngine(model, args.engine, cores.snapshot(state.models).items, (m) =>
          plan(m, runtime.live?.budget),
        )
        store.save(state)
        runtime.failures.delete(model.id)
        return { ok: true, ...(!model.preferredCore ? await sync(state, model) : {}) }
      }
      case 'setCoreWindow': {
        const m = lookup(state, args.id)
        if (
          !m.preferredCore ||
          args.core !== m.preferredCore ||
          (args.contextSize !== null &&
            (!windows.includes(args.contextSize) ||
              (m.contextTrain && args.contextSize > m.contextTrain)))
        )
          throw Error('无效的上下文窗口')
        ;(m.coreWindows ??= {})[m.preferredCore] = args.contextSize
        store.save(state)
        return { ok: true }
      }
      case 'convertCore': {
        if (server.live || runtime.live || state.models.some((x) => x.runtime))
          throw Error('请先停止运行中的模型')
        await cores.prepare(lookup(state, args.modelId))
        return { ok: true }
      }
      case 'compareCore':
      case 'startCore': {
        if (cores.busy || runtime.live || server.live || state.models.some((x) => x.runtime))
          throw Error('请先等待安装完成并停止运行中的模型')
        if (state.coreSession && (await restoreCore(state)).warning) throw Error('请先恢复模型菜单')
        try {
          const saveSession = (m) => {
            state.coreSession = m
            store.save(state)
          }
          const model =
            op === 'compareCore'
              ? await cores.withTask((job) =>
                  race(
                    { dir, server, cores, planner, engines, runtime, cfg },
                    state,
                    args,
                    job,
                    saveSession,
                  ),
                )
              : await server.launch(args.core, cores.active(args.core), state, args, saveSession)
          const result = await sync(state, model)
          if (!result.registered || !server.live?.ready) throw Error(result.warning || '服务已退出')
          return { ok: true }
        } catch (e) {
          server.stop()
          if (state.coreSession && !closed) await restoreCore(state)
          throw e
        }
      }
      case 'stopCore': {
        server.stop()
        return { ok: true, ...(await restoreCore(state)) }
      }
      case 'testCore': {
        if (!server.live?.ready) throw Error('服务尚未就绪')
        const current = server.live
        current.measurement = await checkConnection(current.model, current.controller.signal)
        return { ok: true }
      }
      case 'attach': {
        const m = await connect(state, args)
        ;(state.connections ??= []).push(m)
        const result = await sync(state, m)
        if (!result.registered) throw Error(result.warning)
        store.save(state)
        return { ok: true, id: m.id }
      }
      case 'detach':
      case 'checkExternal': {
        const m = state.connections?.find((x) => x.id === args.id)
        if (!m) throw Error('外部服务记录不存在')
        if (op === 'detach') {
          const result = await sync(state, m, true)
          if (result.warning) throw Error(result.warning)
          state.connections = state.connections.filter((x) => x !== m)
        } else m.measurement = await checkConnection(m, externalStop.signal)
        store.save(state)
        return { ok: true }
      }
      case 'benchmark': {
        const m = lookup(state, args.id)
        if (runtime.live || state.models.some((x) => x.runtime))
          throw Error('请先停止插件管理的模型再跑分')
        const report = await bench.run(m)
        if (closed) throw Error('插件已卸载')
        m.bench = report
        let planned = true
        try {
          await plan(m, await planner.hardware(true))
        } catch (err) {
          planned = false
          runtime.failures.set(m.id, err.message)
        }
        store.save(state)
        if (planned) await sync(state, m)
        return {
          ok: true,
          report,
          warning: report.picks.smart ? '' : '本轮没有稳定通过的配置，请查看各项结果',
        }
      }
      case 'list':
        return list(state)
      case 'status':
        return status(state)
      case 'snapshot':
        return { ...list(state), ...(await status(state)), ...market.snapshot() }
      case 'preview': {
        const model = lookup(state, args.id)
        applySettings(model, args)
        return { ok: true, ...(await planner.inspect(model, runtime.live?.budget)) }
      }
      case 'inspect':
      case 'add': {
        if (typeof args.path !== 'string' || !args.path.trim()) throw Error('请提供文件路径')
        const path = await realpath(args.path.trim().replace(/^"|"$/g, ''))
        const existing = state.models.find((m) => pathKey(m.path) === pathKey(path))
        const model = { path, name: basename(path), addedAt: Date.now(), id: 'm_' + randomUUID() }
        if (/\.basalt$/i.test(path)) {
          const file = await stat(path)
          if (!file.isFile() || !file.size) throw Error('请选择有效的 .basalt 模型文件')
          const info = { architecture: 'Basalt-Ada', sizeBytes: file.size }
          if (op === 'inspect')
            return { ok: true, format: 'basalt', info, alreadyAdded: existing?.id ?? null }
          if (existing) throw Error('模型已在列表内')
          Object.assign(model, info, { format: 'basalt', preferredCore: 'basalt' })
          state.models.push(model)
          store.save(state)
          return { ok: true, id: model.id }
        }
        applySettings(model, args)
        const result = await planner.inspect(model, runtime.live?.budget)
        if (op === 'inspect') return { ok: true, ...result, alreadyAdded: existing?.id ?? null }
        if (existing) throw Error('模型已在列表内')
        const { info, plan } = result
        Object.assign(model, {
          architecture: info.architecture,
          sizeBytes: info.sizeBytes,
          contextTrain: info.contextTrain,
        })
        await assignPort(state, model)
        if (plan.tandemOK) model.tandemOK = true
        if (plan.contextSize) model.launch = plan
        else runtime.failures.set(model.id, plan.warnings.join(' '))
        state.models.push(model)
        store.save(state)
        return {
          ok: true,
          id: model.id,
          port: model.port,
          canStart: !!model.launch,
          ...(model.launch ? await sync(state, model) : { warning: plan.warnings.join(' ') }),
        }
      }
      case 'providers': {
        const llm = ctx.get('llm')
        if (!llm) throw Error('LLM 服务不可用')
        const summary = (x) => (typeof x === 'string' ? x : { id: x.id, name: x.name })
        return {
          ok: true,
          providers: ((await llm.listProviders?.()) ?? []).map(summary),
          models: ((await llm.listModels?.()) ?? []).map(summary),
        }
      }
      case 'reasoningProbe': {
        const llm = ctx.get('llm')
        if (!llm) return { ok: false, error: 'llm service unavailable' }

        const model = state.models.find((m) => m.id === args.id)
        if (!model) return { ok: false, error: '找不到这个模型' }
        const providerId = providerIdOf(model)
        const prompt = '9.11 和 9.9 哪个大？简短说明理由。'
        const efforts = [null, 'low', 'medium', 'high']
        const results = []

        for (const effort of efforts) {
          const started = Date.now()
          let textChars = 0
          let reasoningChars = 0
          let events = 0
          let error = null
          try {
            const options = {
              provider: providerId,
              model: model.id,
              messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
              maxTokens: 400,
            }
            if (effort) options.reasoningEffort = effort
            const stream = await llm.stream(options)
            for await (const event of stream) {
              events += 1
              // Harvest whatever text the adapter reports; the shape differs
              // between delta and final forms, so accept both.
              const walk = (value) => {
                if (!value || typeof value !== 'object') return
                for (const [key, inner] of Object.entries(value)) {
                  if (typeof inner === 'string') {
                    if (key === 'reasoning' || key === 'reasoningText' || key === 'thinking') {
                      reasoningChars += inner.length
                    } else if (key === 'text' || key === 'delta') {
                      textChars += inner.length
                    }
                  } else if (typeof inner === 'object') walk(inner)
                }
              }
              walk(event)
            }
          } catch (caught) {
            error = String(caught?.message ?? caught)
          }
          results.push({
            effort: effort ?? '(默认)',
            ms: Date.now() - started,
            events,
            textChars,
            reasoningChars,
            error,
          })
        }
        return { ok: true, results }
      }
    }
    const model = lookup(state, args.id)
    const { id } = model
    const active = runtime.live?.id === id
    if (
      model.format === 'basalt' &&
      !['start', 'stop', 'select', 'remove', 'setArchLabel'].includes(op)
    )
      throw Error('Basalt 模型由 Basalt-Ada 管理')
    switch (op) {
      case 'quickTest': {
        const child = runtime.live
        if (!active || child.phase !== 'ready') throw Error('请先启动当前模型')
        const r = await sample(
          {
            signal: child.probe.signal,
            alias: id,
            port: child.port,
            key: model.lanAccess ? model.apiKey : null,
            contextSize: model.launch.contextSize,
            small: model.launch.contextSize < 1536,
          },
          () => {},
        )
        if (runtime.live !== child) throw Error('模型已退出')
        child.test = r
        return { ok: true }
      }
      case 'logs':
        return { ok: true, text: await runtime.logs(model) }
      case 'select':
        state.currentId = id
        store.save(state)
        return { ok: true }
      case 'start': {
        if (
          args.engine &&
          args.engine !== modelEngines(model, cores.snapshot(state.models).items).selected
        )
          throw Error('引擎选择已变化，请重新启动')
        if (!model.preferredCore) return start(state, model)
        const core = model.preferredCore
        if (cores.busy || runtime.live || server.live || state.models.some((m) => m.runtime))
          throw Error('请先停止正在运行的模型')
        const items = cores.snapshot(state.models).items
        const choice = modelEngines(model, items).options.find((o) => o.id === core)
        if (!choice?.available || !choice.window) throw Error('当前引擎不可用，请切换或重新安装')
        if (core === 'ninfer' && !items.find((i) => i.id === core)?.copies?.[id]?.ready) {
          if (args.prepare !== true) throw Error('请在「已安装」中确认生成文本副本')
          await cores.prepare(model)
        }
        return run({ op: 'startCore', core, modelId: id, contextSize: coreWindow(model, core) })
      }
      case 'stop':
        await runtime.stop(state, id)
        planner.invalidate()
        return { ok: true }
      case 'sync':
        if (!model.launch) await plan(model, runtime.live?.budget)
        return { ok: true, ...(await sync(state, model)) }
      case 'remove': {
        await runtime.stop(state, id)
        const result = await sync(state, model, true)
        if (result.warning && model.launch) throw Error(result.warning)
        state.models = state.models.filter((m) => m.id !== id)
        if (state.currentId === id) state.currentId = null
        store.save(state)
        runtime.cleanKey(id)
        runtime.failures.delete(id)
        return { ok: true, removed: 1 }
      }
      case 'setArchLabel':
        applySettings(model, { label: args.label })
        store.save(state)
        return { ok: true, archLabel: model.archLabel }
      case 'setThinking':
        args = { disableThinking: args.disable }
        break
      case 'setProjector':
        args = { attachProjector: args.enable }
        break
      case 'setContext':
        // A panel may have observed a stopped model just before another client started it.
        if (active && args.onlyIfStopped) throw Error('模型已在运行。请重新选择上下文并确认重启。')
        args = { contextSize: args.contextSize, mode: 'manual' }
        break
      case 'setSpeculative':
        args = { speculative: args.enable }
        break
      case 'configure':
      case 'setLan':
        break
      default:
        throw Error('未知操作')
    }
    const previous = structuredClone(model)
    let generated = null
    if (op === 'setLan') {
      if (typeof args.enable !== 'boolean') throw Error('请指定局域网访问状态')
      model.lanAccess = args.enable
      if (args.apiKey) {
        if (typeof args.apiKey !== 'string' || !/^\S{12,256}$/.test(args.apiKey))
          throw Error('密钥至少需要 12 个非空白字符')
        model.apiKey = args.apiKey
      }
      if (args.regenerateKey || (args.enable && !model.apiKey))
        model.apiKey = generated = 'sk-' + randomBytes(24).toString('base64url')
    } else {
      applySettings(model, args)
      if (
        !args.mode &&
        [
          'kvType',
          'speculative',
          'disableThinking',
          'attachProjector',
          'engine',
          'threads',
          'batch',
          'drafts',
          'draftWindow',
        ].some((k) => k in args)
      )
        model.mode = 'manual'
    }
    if (
      op === 'configure' &&
      args.mode &&
      args.mode !== 'manual' &&
      !model.bench?.picks?.[args.mode]
    )
      throw Error('该模式暂无可用实测结果，请先跑分')
    const launch = await plan(model, runtime.live?.budget)
    if (args.mode && args.mode !== 'manual' && !launch.tuned)
      throw Error(launch.tuningNote || '配置不可用，请重新跑分')
    if (args.attachProjector && !launch.mmproj) throw Error('未找到匹配的视觉投影器')
    if (args.speculative && !launch.speculative)
      throw Error('该模型不支持 MTP 或上下文过长，请降低上下文再试')
    const detail = {
      lanAccess: !!model.lanAccess,
      generated,
      disableThinking: launch.disableThinking,
      contextSize: launch.contextSize,
      speculative: launch.speculative,
      enabled: !!launch.mmproj,
      needsRestart: false,
      restarted: active,
    }
    if (active) {
      try {
        const result = await start(state, model, true)
        return {
          ...result,
          ...detail,
          contextSize: model.launch.contextSize,
          speculative: model.launch.speculative,
        }
      } catch (err) {
        if (!closed && !runtime.live) {
          delete previous.runtime
          if (model.contextTrials) previous.contextTrials = model.contextTrials
          state.models[state.models.indexOf(model)] = previous
          store.save(state)
          runtime.cleanKey(id)
          return { ok: false, error: err.message + '。已恢复原设置，模型已停止。' }
        }
        return { ok: false, error: err.message }
      }
    }
    store.save(state)
    runtime.failures.delete(id)
    if (!model.lanAccess) runtime.cleanKey(id)
    return {
      ok: true,
      ...detail,
      warning: launch.warnings.join(' '),
      ...(await sync(state, model)),
    }
  }
  async function dispatch(req) {
    try {
      if (closed) throw Error('插件已卸载')
      if (
        (req.op === 'stopCore' || (req.op === 'stop' && server.live?.model.id === req.id)) &&
        server.live
      ) {
        cores.cancel()
        server.stop()
      }
      if (req.op === 'cancelBenchmark')
        return bench.cancel(req.id) ? { ok: true } : { ok: false, error: '没有对应的跑分任务' }
      if (bench.snapshot() && changes.has(req.op) && req.op !== 'add')
        throw Error('本机正在跑分，请等待完成或取消')
      if (req.op === 'stop') runtime.cancel(req.id)
      return await (changes.has(req.op) ? queue(() => run(req)) : run(req))
    } catch (err) {
      return { ok: false, error: err.message }
    }
  }
  const initialized = queue(async () => {
    const state = store.load()
    const before = JSON.stringify(state)
    await runtime.reclaim(state)
    if (state.coreSession) {
      await server.reclaim(state.coreSession)
      await restoreCore(state)
    }
    for (const m of state.connections ?? []) if (!closed) await sync(state, m)
    for (const model of state.models) {
      if (closed) return
      if (model.format === 'basalt') continue
      try {
        if (!model.port) await assignPort(state, model)
        await plan(model)
        await sync(state, model)
      } catch (err) {
        runtime.failures.set(model.id, err.message)
      }
    }
    if (closed) return
    if (before !== JSON.stringify(state)) store.save(state)
  }).catch((err) => ctx.logger?.warn?.(err.message))
  const ready = cfg.autoStart
    ? queue(async () => {
        const state = store.load()
        const target = state.models.find((m) => m.id === state.currentId) ?? state.models[0]
        if (target) await run({ op: 'start', id: target.id })
      }).catch((err) => ctx.logger?.warn?.(err.message))
    : initialized
  return {
    dispatch,
    ready,
    dispose() {
      closed = true
      contexts.dispose()
      market.dispose()
      cores.dispose()
      server.stop()
      bench.dispose()
      externalStop.abort()
      runtime.dispose()
    },
  }
}

export function apply(ctx, config) {
  const service = createService(ctx, config)
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/local-models/api',
        async handler(req, res) {
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' })
          if (!allowOwnerRequest(req))
            return sendJson(res, 403, { ok: false, error: '仅允许本机同源操作' })
          try {
            const request = JSON.parse(await readBody(req))
            sendJson(res, 200, await service.dispatch(request))
          } catch (err) {
            sendJson(res, 400, { ok: false, error: err.message })
          }
        },
      }),
    'dsh-local-models: bridge',
  )
  ctx.effect(() => service.dispose, 'dsh-local-models: lifetime')
}
