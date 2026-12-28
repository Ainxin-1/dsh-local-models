import { resolve, basename } from 'node:path'
import { existsSync, mkdirSync } from 'node:fs'
import {
  modelEngines,
  chooseEngine,
  selectedEngine,
  launchAutomatic,
  windows,
} from './host/model-engines.js'
import { realpath, stat } from 'node:fs/promises'
import { randomBytes, randomUUID } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import { race, trialEntry } from './host/core-race.js'
import {
  identity,
  capacityLimit,
  stableWindow,
  validationInfo,
  saveResults,
} from './host/validation.js'
import { checkMagnitudeService } from './host/magnitude.js'
import { nativeId } from './host/native.js'
import { binding } from './host/devices.js'
import { coreManager, gpuProfile, runtimeIssue } from './host/cores.js'
import { coreServer } from './host/core-server.js'
import { sample } from './host/timings.js'
import { createBench } from './host/benchmark.js'
import { createEngines, validateSettings } from './host/engines.js'
import { sources, sourceName, connect, discover, checkConnection } from './host/connections.js'
import { createPlanner } from './host/planner.js'
import { createRuntime } from './host/runtime.js'
import { openStore } from './host/store.js'
import { checkProvider, editProvider, modelNames, providerIdOf } from './host/providers.js'
import { localChats } from './host/chat.js'
import { localContexts } from './host/context.js'
import { browse, findFreePort, probePort } from './host/system.js'
import { lifecycle } from './host/lifecycle.js'
import { probeCapabilities } from './host/capabilities.js'
import { suggestions } from './host/catalog.js'
import { diagnose, redact } from './host/diagnostics.js'
import { storage, scan } from './host/storage.js'
import { transfers } from './host/transfers.js'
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
  if ('projectorName' in values) {
    const name = values.projectorName
    if (name === null) delete model.projectorName
    else if (typeof name === 'string' && !/[/\\]/.test(name) && /\.gguf$/i.test(name))
      model.projectorName = name
    else throw Error('请选择同目录的视觉投影器')
  }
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
  'beginChat',
  'repairPort',
  'toolPolicy',
  'applyStorage',
  'lifecycle',
  'capabilities',
  'setDevice',
  'setEngine',
  'launchSelected',
  'setCoreWindow',
  'installCore',
  'rollbackCore',
  'switchNative',
  'compareCore',
  'useComparison',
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
export function createService(ctx, config = {}, { detect, spawnServer } = {}) {
  const cfg = { ...DEFAULTS, ...config, transfers: transfers() }
  const files = storage()
  let installing
  if (!Number.isInteger(cfg.portStart) || cfg.portStart < 1 || cfg.portStart > 65535)
    throw Error('无效的起始端口')
  const dir = resolve(process.env.DSH_HOME ?? process.cwd(), cfg.modelsDir)
  mkdirSync(dir, { recursive: true })
  const store = openStore(dir)
  const engines = createEngines(cfg, dir)
  const planner = createPlanner(
    cfg,
    engines,
    store.load().devicePreference,
    detect,
    (m, hw, id, limit) => {
      const item = cores.snapshot([], hw).items.find((x) => x.id === id)
      if (!item || item.runtimeIssue) return
      const key = identity(m, item, hw, { engines, cfg }).key
      const ceiling = capacityLimit(m.validations, key, hw.vramMiB, limit)
      return { ceiling, size: stableWindow(m.validations, key, ceiling) }
    },
  )
  const bench = createBench(planner, engines, cfg)
  const externalStop = new AbortController()
  const recentIssues = new Map()
  const contexts = localContexts(
    ctx,
    (a, r) => life.status(a, r),
    (route) =>
      store.load().models.find((m) => providerIdOf(m) === route.provider)?.preferredTools || [],
  )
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
  const runtime = createRuntime(
    cfg,
    dir,
    store,
    (id, pid) => {
      void queue(async () => {
        const state = store.load()
        const m = state.models.find((m) => m.id === id)
        if (m?.runtime?.pid === pid) {
          delete m.runtime
          store.save(state)
          if (m.launch) await sync(state, m)
        }
      }).catch((err) => ctx.logger?.warn?.(err.message))
    },
    spawnServer,
  )
  const market = createMarket(cfg, dir, dispatch)
  const syncErrors = new Map()
  const cores = coreManager(cfg, dir, {
    detectGPU: async () => gpuProfile(await planner.hardware(true)),
  })
  const trials = { dir, planner, cfg, engines, runtime, cores }
  const coreItems = (state) => cores.snapshot(state.models, planner.current).items
  const server = coreServer(dir, (m) => {
    void queue(async () => {
      const state = store.load()
      if (state.coreSession?.token === m.token) await restoreCore(state)
    }).catch((e) => ctx.logger?.warn?.(e.message))
  })
  function chatService() {
    if (closed) return
    if (server.live?.ready) {
      const { model } = server.live
      return { service: server.live, model, pid: model.pid }
    }
    const live = runtime.live
    if (live?.phase === 'ready') {
      const model = lookup(store.load(), live.id)
      if (model.port === live.port && model.runtime?.pid === live.proc.pid)
        return { service: live, model, pid: live.proc.pid }
    }
  }
  const chats = localChats(ctx, chatService)
  let probing
  const life = lifecycle(ctx, {
    state: store.load,
    timings: chats.timings,
    verify: (opts, id) => {
      const active = chatService()
      if (active?.model.id !== id) throw Error('本地模型未就绪，请先启动选定的模型')
      const route = checkProvider(ctx, active.model)
      if (route.model !== opts.model || route.provider !== opts.provider)
        throw Error('本地模型服务已变化，请重新选择会话模型')
    },
    queue,
    live: () => runtime.live,
    report: (id, err) => {
      if (!err) {
        const managed = server.live?.model.id === id
        recentIssues.set(id, {
          managed,
          at: Date.now(),
          cleared: true,
          baseline: runtime.logSize(id, managed),
        })
        return
      }
      const issue = diagnose(err.message || err)
      if (!issue.title.startsWith('未识别'))
        recentIssues.set(id, { issue, managed: server.live?.model.id === id, at: Date.now() })
    },
    start: (m) => run({ op: 'start', id: m.id }),
    stop: (id) => run({ op: 'stop', id }),
    busy: () => !!(server.live || bench.snapshot() || cores.busy || probing),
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
      const active = server.live?.ready ? server.live.model : null
      if (active) {
        const ix = all.findIndex((m) => m.id === active.id)
        if (ix < 0) all.push(active)
        else all[ix] = active
      }
      const running = active || (runtime.live?.phase === 'ready' && runtime.live)
      await editProvider(ctx, model, remove, all, running ? providerIdOf(running) : undefined)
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
    model.tensorTypes = info.tensorTypes
    model.tandemOK = plan.tandemOK
    if (!plan.contextSize) {
      const error = Error(plan.warnings.join(' '))
      error.noWindow = true
      throw error
    }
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
    recentIssues.delete(id)
    const live = runtime.live
    if (live?.id === id && !restart) return { ok: true, ...runtime.snapshot()[0] }

    if (model.runtime && live?.id !== id) throw Error('上次服务仍有进程记录，请先确认进程状态')
    // Validate before displacing the active model. Its pre-launch sample
    // includes the memory that will be released on stop.
    let budget = live?.budget ?? (await planner.hardware(true))
    await plan(model, budget)
    const issue = runtimeIssue(model.launch.engine, budget)
    if (issue) throw Error(issue)
    if (!runtime.exe(model.launch.engine))
      throw Error('未找到对应的推理引擎，请前往「引擎」下载安装')
    if (live?.id !== id) await assignPort(state, model)
    if (live) {
      if (life.active(live.id)) throw Error('模型仍在处理请求，暂不能切换')
      await runtime.stop(state, live.id)
      if (live.id !== id) await sync(state, lookup(state, live.id))
      // Measure the baseline after the old process has released its allocation.
      budget = await planner.hardware(true)
      await plan(model, budget)
    }
    let result
    try {
      result = await runtime.launch(state, model, budget)
    } catch (err) {
      if (
        err.memoryFailure &&
        !closed &&
        !runtime.live &&
        !model.contextSize &&
        !model.launch.tuned &&
        !restart &&
        !model.launch.candidates?.length
      ) {
        delete model.launch
        store.save(state)
        await sync(state, model, true)
        throw err
      }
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
  // Never present a previous device's tuning as the current launch plan when
  // re-planning failed. Its saved parameters still belong to the model.
  function displayModel(m, hw) {
    if (m.format === 'basalt') return { ...m, architecture: 'Basalt' }
    if (!hw || !m.launch || m.runtime || (!hw.error && m.launch.target?.id === hw.id)) return m
    return {
      ...m,
      launch: {
        engine: m.launch.engine,
        gpuLayers: hw.backend === 'cpu' ? 0 : undefined,
        disableThinking: m.launch.disableThinking,
        mmproj: m.launch.mmproj,
        kvBytesPerToken: m.launch.kvBytesPerToken,
        kvType: m.launch.kvType,
      },
    }
  }
  function list(state, hw = planner.current) {
    const names = modelNames([...state.models, ...(state.connections ?? [])])
    return {
      ok: true,
      currentId: state.currentId,
      connections: (state.connections ?? []).map((c) => ({ ...c, source: sourceName(c.source) })),
      sources,
      models: state.models.map(({ apiKey, contextTrials, nativeProfiles, validations, ...m }) => ({
        ...displayModel(m, hw),
        display: names.get(providerIdOf(m)),
        chatTimings: chats.timings.recent(m.id),
        missing: !existsSync(m.path),
      })),
    }
  }

  // The currently loaded weights will be released by the switch. Keep the live
  // hardware meters separate from the budget used to preview another engine.
  function previewBudget(hw) {
    const baseline = runtime.live?.budget ?? server.live?.budget
    return baseline && !hw?.error && baseline.id === hw?.id ? baseline : hw
  }

  // A panel may have been left open while another window restarted the server.
  // Never displace a process other than the one the user saw and confirmed.
  function checkSession(expected) {
    const active = server.snapshot() || runtime.snapshot()[0]
    if (!active && expected === null) return
    if (
      !active ||
      !active.pid ||
      expected?.pid !== active.pid ||
      expected.id !== active.id ||
      expected.engine !== (active.core || active.engine)
    )
      throw Error('运行状态已变化，请确认当前模型后再启动')
    if (!(active.core ? active.ready : active.phase === 'ready') || life.active(active.id))
      throw Error('模型正在启动或处理请求，请稍后再切换')
    return active
  }

  let pendingCoreLaunch
  async function launchSelected(state, args) {
    const { id, engine, expected, prepare } = args
    const active = checkSession(expected)
    const original = lookup(state, id)
    if (!existsSync(original.path)) throw Error('找不到模型文件')
    if (
      state.models.some(
        (m) => m.runtime && (m.id !== runtime.live?.id || m.runtime.pid !== runtime.live?.proc.pid),
      )
    )
      throw Error('上次服务仍有进程记录，请先确认进程状态')
    const hw = previewBudget(await planner.hardware(true))
    const items = coreItems(state)
    const candidate = structuredClone(original)
    delete candidate.runtime
    const changed = selectedEngine(original) !== engine
    const option = validationInfo(candidate, items, hw, trials).options.find((o) => o.id === engine)
    if (!option?.available) throw Error(option?.reason || '该模型或设备不支持所选引擎')
    if (!nativeId(engine) && !option.automatic && !option.window)
      throw Error(option.reason || '可用容量不足')
    if (
      engine === 'ninfer' &&
      !items.find((i) => i.id === engine)?.copies?.[id]?.ready &&
      prepare !== true
    )
      throw Error('请先确认生成 NInfer 文本副本')
    if (engine === 'magnitude') await checkMagnitudeService()
    if (changed) await chooseEngine(candidate, engine, items, (m) => plan(m, hw), hw)
    if (active && nativeId(engine)) {
      await plan(candidate, hw)
      if (candidate.launch.engine !== engine || !runtime.exe(engine))
        throw Error('所选引擎当前不可用')
    }
    if (closed) throw Error('插件已卸载')
    checkSession(expected)
    if (active) {
      const stopped = await run({ op: 'stop', id: active.id })
      if (stopped.warning) throw Error(stopped.warning)
      planner.invalidate()
    }
    const next = store.load()
    const previous = lookup(next, id)
    if (changed) {
      next.models[next.models.indexOf(previous)] = candidate
      store.save(next)
      runtime.failures.delete(id)
    }
    try {
      // Normal startup re-samples capacity after exit and applies the engine's
      // own profile, including any settings explicitly saved for that engine.
      return await run({ op: 'start', id, engine, prepare, allowFolder: args.allowFolder === true })
    } catch (e) {
      if (changed && !runtime.live && !server.live) {
        const failed = store.load()
        const target = lookup(failed, id)
        if (!target.runtime && !failed.coreSession) {
          failed.models[failed.models.indexOf(target)] = previous
          store.save(failed)
          if (!closed) await sync(failed, previous, !previous.launch)
        }
      }
      throw e
    }
  }
  async function status(state) {
    const phase = runtime.live?.phase
    const hw = await planner.hardware(false, phase === 'loading' ? 1000 : phase ? 2000 : 5000)
    await runtime.updateTiming()
    const running = runtime.snapshot()
    const serverExe = runtime.exe()
    const coreInfo = cores.snapshot(state.models, hw)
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
      modelEngines: Object.fromEntries(
        state.models.map((m) => [
          m.id,
          validationInfo(
            { ...m, missing: !existsSync(m.path) },
            available,
            previewBudget(hw),
            trials,
          ),
        ]),
      ),
      coreSession: server.snapshot(),
      benchmark: bench.snapshot(),
      streamHook: life.available,
      probing: probing?.id,
      activeRequests: state.models.filter((m) => life.active(m.id)).map((m) => m.id),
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
      hardware: {
        ...hw,
        busy: !!(
          runtime.live ||
          server.live ||
          cores.busy ||
          cores.checking ||
          bench.snapshot() ||
          state.models.some((m) => m.runtime)
        ),
      },
    }
  }
  async function run({ op, ...args }) {
    if (op === 'hfFiles') {
      const result = await market.hfFiles(args)
      if (result.ok) {
        const hw = await planner.hardware()
        result.variants = suggestions(result.repo, result.files, hw)
        result.deviceId = hw.id
      }
      return result
    }
    if (
      [
        'market',
        'hfSearch',
        'setDownloadDir',
        'downloadFile',
        'downloadCancel',
        'downloadResume',
        'retryVerification',
      ].includes(op)
    )
      return market[op](args)
    if (op === 'deploy') {
      const hw = await planner.hardware(true)
      const core = cores.snapshot([], hw).items.find((x) => x.id === args.engine)
      if (args.deviceId !== hw.id) throw Error('推理设备已变化，请重新打开仓库')
      if (hw.error || !core || !(core.ready || core.usingOriginal) || core.runtimeIssue)
        throw Error('请先安装与设备匹配的引擎')
      if (args.dir !== market.snapshot().downloadDir) throw Error('下载目录已变化，请重新确认')
      return market.deploy(args)
    }
    if (op === 'engines')
      return {
        ok: true,
        llama: await engines.inspect('llama'),
        tandem: await engines.inspect('tandem'),
      }
    if (op === 'discover') return { ok: true, ids: await discover(args.port, args.source) }
    if (op === 'browse')
      return browse(
        args.path,
        args.directoriesOnly === true,
        args.models === true ? 'all' : args.basalt === true,
        args.models === true ? planner.header : undefined,
      )
    if (op === 'checkCores') {
      await cores.check(args.force === true)
      return { ok: true }
    }
    if (op === 'transferSettings') return cfg.transfers.set(args)
    if (op === 'cancelCore') {
      installing?.abort()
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
      if (op === 'installCore' && args.verifyModelId) {
        try {
          const result = await run({
            op: 'compareCore',
            modelId: args.verifyModelId,
            only: args.core,
            contextSize: args.verifySize || 2048,
          })
          const row = result.report.rows[0]
          return {
            ok: true,
            warning: !row.ok
              ? '新版验证失败，可在引擎详情回退 · ' + row.error
              : row.change < 0
                ? '新版生成速度下降 ' + Math.abs(row.change) + '%，可在引擎详情回退'
                : '新版加载及短对话通过',
          }
        } catch (e) {
          return { ok: true, warning: '已安装，验证未完成，可在引擎详情回退 · ' + e.message }
        }
      }
      return { ok: true }
    }
    if (op === 'snapshot') await initialized
    const state = store.load()
    if (op === 'launchSelected') return launchSelected(state, args)
    if (op === 'stop' && state.coreSession?.id === args.id) return run({ op: 'stopCore' })
    if (
      server.live &&
      (['start', 'benchmark'].includes(op) ||
        (changes.has(op) &&
          args.id === server.live.model.id &&
          !['stopCore', 'testCore', 'capabilities', 'toolPolicy', 'beginChat'].includes(op)))
    )
      throw Error('请先停止正在运行的模型')
    switch (op) {
      case 'beginChat':
        return chats.create(args)
      case 'toolPolicy': {
        const m = lookup(state, args.id)
        const names = args.names
        if (
          !Array.isArray(names) ||
          names.length > 32 ||
          names.some((n) => typeof n !== 'string' || !/^[-.\w]{1,160}$/.test(n))
        )
          throw Error('请输入最多 32 个工具名')
        m.preferredTools = [...new Set(names)]
        store.save(state)
        return { ok: true }
      }
      case 'diagnose': {
        const m = lookup(state, args.id)
        const managed = !!m.preferredCore || server.live?.model.id === m.id
        const previous = recentIssues.get(m.id)
        const since = previous?.cleared && previous.managed === managed ? previous.baseline : 0
        const text = await runtime.logs(m, since, managed).catch(() => '')
        const failure = managed ? null : runtime.failures.get(m.id)
        const last = previous?.cleared ? null : previous
        const issue =
          last &&
          last.managed === managed &&
          Date.now() - last.at < 300000 &&
          last.at > runtime.logTime(m.id, managed) &&
          !failure
            ? last.issue
            : diagnose(text + '\n' + (failure || ''))
        return { ok: true, issue, text: redact(text) }
      }
      case 'scan':
        return scan(args, state.models)
      case 'previewStorage':
      case 'applyStorage': {
        const m = lookup(state, args.id)
        if (
          m.runtime ||
          runtime.live?.id === m.id ||
          server.live?.model.id === m.id ||
          state.coreSession?.id === m.id ||
          life.active(m.id)
        )
          throw Error('请先停止模型')
        if (state.models.some((x) => x !== m && pathKey(x.path) === pathKey(m.path)))
          throw Error('其他模型仍引用此文件')
        if (op === 'previewStorage') return files.preview(m, args)
        return files.apply(m, args.token, async (action, dest) => {
          if (life.active(m.id) || closed) throw Error('模型正在使用或插件已关闭，保留原文件')
          if (action === 'trash') return run({ op: 'remove', id: m.id })
          m.path = dest
          if (m.format !== 'basalt') await plan(m, runtime.live?.budget)
          store.save(state)
        })
      }
      case 'lifecycle': {
        const m = lookup(state, args.id)
        if (
          !life.available ||
          typeof args.wake !== 'boolean' ||
          ![0, 1, 5, 10, 15, 30, 60].includes(args.idleMinutes)
        )
          throw Error('请求钩子不可用或配置错误')
        if (args.wake && (m.lanAccess || m.preferredCore || m.format === 'basalt'))
          throw Error('按需唤醒适用于本机独占的 llama.cpp 或 tandem.cpp')
        Object.assign(m, {
          wake: args.wake,
          idleMinutes: args.idleMinutes,
          switchIdle: args.switchIdle === true,
        })
        store.save(state)
        return { ok: true }
      }
      case 'capabilities': {
        const m = lookup(state, args.id)
        const session = server.live?.model
        const proc = session || runtime.live
        if (
          proc?.id !== m.id ||
          !(session ? server.live.ready : proc.phase === 'ready') ||
          life.active(m.id)
        )
          throw Error('请先启动模型并等待当前请求完成')
        const ac = new AbortController()
        probing = { id: m.id, ac }
        try {
          const result = await probeCapabilities({
            port: proc.port,
            alias: session?.remoteId || m.id,
            key: !session && m.lanAccess ? m.apiKey : null,
            vision: !session && !!m.launch?.mmproj,
            signal: ac.signal,
          })
          if ((server.live?.model || runtime.live) !== proc) throw Error('模型已停止')
          const core = session?.core || m.launch.engine
          const item = coreItems(state).find((x) => x.id === core)
          if (!item) throw Error('引擎版本信息不可用')
          m.probe = {
            ...result,
            core,
            key: identity(m, item, planner.current, trials).key,
            contextSize: proc.launch.contextSize,
          }
          store.save(state)
          return { ok: true }
        } finally {
          probing = null
        }
      }
      case 'setDevice': {
        if (
          runtime.live ||
          server.live ||
          state.coreSession ||
          cores.busy ||
          cores.checking ||
          bench.snapshot() ||
          state.models.some((m) => m.runtime)
        )
          throw Error('请先停止模型并等待引擎任务结束')
        const previous = state.devicePreference || 'auto'
        const hw = await planner.select(args.deviceId, args.expected)
        state.devicePreference = args.deviceId
        try {
          store.save(state)
        } catch (e) {
          await planner.select(previous)
          throw e
        }
        cores.invalidate()
        for (const m of state.models) {
          if (m.format === 'basalt') continue
          try {
            await plan(m, hw)
            runtime.failures.delete(m.id)
            if (!m.preferredCore) await sync(state, m)
          } catch (e) {
            runtime.failures.set(m.id, e.message)
          }
        }
        store.save(state)
        return { ok: true }
      }
      case 'setEngine': {
        const target = await planner.hardware()
        if (args.deviceId && target.id !== args.deviceId) throw Error('设备已更换，请手动选择引擎')
        const model = lookup(state, args.id)
        await chooseEngine(
          model,
          args.engine,
          coreItems(state),
          (m) => plan(m, previewBudget(target)),
          previewBudget(target),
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
      case 'compareCore': {
        if (
          cores.busy ||
          runtime.live ||
          server.live ||
          state.coreSession ||
          state.models.some((m) => m.runtime)
        )
          throw Error('请先停止模型并等待任务完成')
        if (args.deviceId && (await planner.hardware(true)).id !== args.deviceId)
          throw Error('设备已更换，请在已安装页重新验证')
        const m = lookup(state, args.modelId)
        if (!existsSync(m.path)) throw Error('找不到模型文件')
        const report = await cores.withTask(async (job) => {
          try {
            const result = await race(trials, state, args, job)
            job.signal.throwIfAborted()
            return result
          } catch (e) {
            if (job.signal.aborted) throw Error('验证已取消，保留原设置和记录')
            throw e
          }
        })
        if (closed) throw Error('插件已卸载')
        saveResults(m, report)
        let warning
        if (!m.contextSize && !m.preferredCore && m.format !== 'basalt') {
          try {
            await plan(m, await planner.hardware(true))
            runtime.failures.delete(m.id)
            store.save(state)
            warning = (await sync(state, m)).warning
          } catch (e) {
            if (e.noWindow) {
              delete m.launch
              store.save(state)
              await sync(state, m, true)
            }
            runtime.failures.set(m.id, e.message)
            warning = e.message
          }
        }
        store.save(state)
        return {
          ok: true,
          report,
          warning:
            warning || (report.rows.some((r) => r.ok) ? '' : '没有通过验证的引擎，请查看各项结果'),
        }
      }
      case 'useComparison':
      case 'startCore': {
        if (cores.busy || runtime.live || server.live || state.models.some((x) => x.runtime))
          throw Error('请先等待安装完成并停止运行中的模型')
        if (state.coreSession && (await restoreCore(state)).warning) throw Error('请先恢复模型菜单')
        const budget = await planner.hardware(true)
        const { core, contextSize, modelId } = args
        let entry
        if (op === 'useComparison') {
          const m = lookup(state, modelId)
          const items = cores.snapshot([m], budget).items
          const info = validationInfo(m, items, budget, trials)
          const row = info.results?.find(
            (x) => x.run === args.run && x.core === core && x.contextSize === contextSize,
          )
          if (!row?.ok || row.stale || row.unstable || !existsSync(m.path))
            throw Error('验证结果已失效，请重新验证')
          if (args.scope === 'default') {
            await chooseEngine(m, core, items, (model) => plan(model, budget))
            if (nativeId(core)) await plan(m, budget)
            store.save(state)
            return { ok: true, ...(nativeId(core) ? await sync(state, m) : {}) }
          }
          if (args.scope !== 'once') throw Error('请选择使用方式')
          entry = await trialEntry(trials, m, core, contextSize, budget)
        } else {
          if (nativeId(core)) throw Error('请从模型页启动本机引擎')
          entry = cores.active(core, budget)
        }
        if (core === 'magnitude') await checkMagnitudeService()
        const issue = runtimeIssue(core, budget, entry)
        if (issue) throw Error(issue)
        try {
          const saveSession = (m) => {
            state.coreSession = m
            store.save(state)
          }
          recentIssues.delete(modelId)
          const model = await server.launch(
            core,
            entry,
            state,
            { modelId, contextSize, path: args.path, allowFolder: args.allowFolder === true },
            saveSession,
            undefined,
            binding(budget, core),
          )
          if (server.live) server.live.budget = budget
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
        await server.drain()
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
      case 'snapshot': {
        const result = await status(state)
        return {
          ...list(state, result.hardware),
          ...result,
          ...market.snapshot(),
          transfers: cfg.transfers.snapshot(),
        }
      }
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
          const info = { architecture: 'Basalt', sizeBytes: file.size }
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
          tensorTypes: info.tensorTypes,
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
        const providers = ((await llm.listProviders?.()) ?? []).map(summary)
        const models = []
        for (const item of providers) {
          const provider = typeof item === 'string' ? item : item.id
          if (!provider?.startsWith('local-m-')) continue
          for (const row of (await llm.listModels?.(provider)) || [])
            models.push({ provider, id: row.id, name: row.name })
        }
        return { ok: true, providers, models }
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
      throw Error('请在 Basalt 的模型卡片中调整设置')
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
        return { ok: true, text: redact(await runtime.logs(model)) }
      case 'repairPort': {
        if (active || model.runtime || model.preferredCore || !model.launch)
          throw Error('请先停止本机引擎')
        const taken = new Set([...state.models, ...(state.connections || [])].map((x) => x.port))
        const port = await findFreePort(cfg.portStart, taken)
        if (!port) throw Error('没有可用端口')
        model.port = port
        store.save(state)
        recentIssues.delete(id)
        return { ok: true, port, ...(await sync(state, model)) }
      }
      case 'select':
        state.currentId = id
        store.save(state)
        return { ok: true }
      case 'start': {
        await planner.hardware()
        if (args.engine && args.engine !== modelEngines(model, coreItems(state)).selected)
          throw Error('引擎选择已变化，请重新启动')
        if (!model.preferredCore) return start(state, model)
        const core = model.preferredCore
        if (cores.busy || runtime.live || server.live || state.models.some((m) => m.runtime))
          throw Error('请先停止正在运行的模型')
        const hw = await planner.hardware(true)
        const items = coreItems(state)
        const choice = validationInfo(model, items, hw, trials).options.find((o) => o.id === core)
        if (!choice?.available || (!choice.automatic && !choice.window))
          throw Error(choice?.reason || '当前引擎不可用，请切换或重新安装')
        if (core === 'ninfer' && !items.find((i) => i.id === core)?.copies?.[id]?.ready) {
          if (args.prepare !== true) throw Error('请在「已安装」中确认生成文本副本')
          await cores.prepare(model)
        }
        const controller = (pendingCoreLaunch = new AbortController())
        try {
          return await launchAutomatic(
            choice,
            model.coreWindows?.[core],
            (contextSize) => {
              controller.signal.throwIfAborted()
              if (closed) throw Error('插件已卸载')
              return run({
                op: 'startCore',
                core,
                modelId: id,
                contextSize,
                allowFolder: args.allowFolder === true,
              })
            },
            async () => {
              await server.drain()
              if (store.load().coreSession) throw Error('请先恢复模型菜单')
            },
          )
        } finally {
          pendingCoreLaunch = null
        }
      }
      case 'stop':
        await runtime.stop(state, id)
        planner.invalidate()
        return { ok: true, ...(active && model.launch ? await sync(state, model) : {}) }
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
        chats.timings.remove(id)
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
          if (previous.launch) await sync(state, previous)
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
  function guardRequest(req) {
    const activeId = server.live?.model.id || runtime.live?.id
    if (
      activeId &&
      life.active(activeId) &&
      (['start', 'launchSelected', 'stopCore'].includes(req.op) ||
        (req.id === activeId && changes.has(req.op)))
    )
      throw Error('模型仍在处理请求，请等待结束')
  }
  async function dispatch(req) {
    try {
      if (closed) throw Error('插件已卸载')
      if (req.op === 'cancelProbe') {
        probing?.ac.abort(Error('已取消能力检测'))
        return { ok: true }
      }
      guardRequest(req)
      if (req.op === 'stopCore') pendingCoreLaunch?.abort(Error('已取消启动'))
      if (
        req.op === 'compareCore' &&
        req.deployment &&
        (runtime.live || server.live || probing || bench.snapshot() || cores.busy)
      )
        return { ok: false, busy: true }
      if (probing && changes.has(req.op)) throw Error('请先等待能力检测完成或取消')
      if (
        (req.op === 'stopCore' || (req.op === 'stop' && server.live?.model.id === req.id)) &&
        server.live
      ) {
        cores.cancel()
        server.stop()
      }
      if (
        req.op === 'setDevice' &&
        (runtime.live || server.live || cores.busy || cores.checking || bench.snapshot())
      )
        throw Error('请先停止模型并等待任务结束')
      if (cores.busy && changes.has(req.op) && !['stop', 'stopCore'].includes(req.op))
        throw Error('正在执行引擎任务，请先等待完成或取消')
      if (req.op === 'cancelBenchmark')
        return bench.cancel(req.id) ? { ok: true } : { ok: false, error: '没有对应的跑分任务' }
      if (bench.snapshot() && changes.has(req.op) && req.op !== 'add')
        throw Error('本机正在跑分，请等待完成或取消')
      if (req.op === 'stop') runtime.cancel(req.id)
      if (req.op === 'installCore') {
        if (installing) throw Error('已有引擎安装任务')
        const ac = (installing = new AbortController())
        try {
          return await cfg.transfers.use('引擎和依赖', req.core, ac.signal, () =>
            queue(() => {
              ac.signal.throwIfAborted()
              return run(req)
            }),
          )
        } finally {
          installing = null
        }
      }
      return await (changes.has(req.op)
        ? queue(() => {
            guardRequest(req)
            return run(req)
          })
        : run(req))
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
    if (!closed) {
      try {
        await editProvider(ctx, null, false, [...state.models, ...(state.connections ?? [])])
      } catch (err) {
        ctx.logger?.warn?.(err.message)
      }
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
      chats.dispose()
      life.dispose()
      probing?.ac.abort()
      contexts.dispose()
      installing?.abort()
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
