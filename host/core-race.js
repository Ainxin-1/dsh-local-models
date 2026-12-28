import { dirname, join } from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { sample } from './timings.js'
import { coreServer } from './core-server.js'
import { watchMemory } from './benchmark.js'
import { binding } from './devices.js'
import { nativeId } from './native.js'
import { modelEngines, nativeSettings, windows } from './model-engines.js'
import { verifyLong } from './long-input.js'
import { identity } from './validation.js'

export function ranked(rows) {
  return rows
    .filter((r) => r.ok && !r.error && !r.unstable && r.tps > 0 && Number.isFinite(r.tps))
    .sort((a, b) => b.tps - a.tps || a.firstMs - b.firstMs)
}

export async function trialEntry(ctx, model, core, contextSize, budget) {
  const { planner, engines, runtime, cfg, cores } = ctx
  if (!nativeId(core)) return cores.active(core, budget)
  if (
    (cfg.extraArgs || []).some((x) =>
      /^(?:--host|--port|--api-key(?:-file)?|--path|--ssl-key-file|--ssl-cert-file|--alias|--model|-m|--ctx-size|-c|--parallel|-np)(?:=|$)/.test(
        String(x).trim(),
      ),
    )
  )
    throw Error('自定义参数覆盖测试地址、模型或窗口，无法隔离测速')
  const exe = engines.exe(core)
  if (!exe) throw Error('找不到引擎')
  const input = {
    id: model.id,
    path: model.path,
    name: model.name,
    disableThinking: model.disableThinking,
    ...nativeSettings(model, core),
    engine: core,
    contextSize,
    mode: 'manual',
  }
  const { plan } = await planner.inspect(input, budget)
  if (
    !plan.contextSize ||
    (!plan.hybrid && (!plan.fitsEntirely || contextSize > plan.automaticCeiling))
  )
    throw Error('该窗口超出当前可用预算或已知安全上限')
  const argv = (m, port) => {
    const args = runtime.buildArgv({ path: m.path, id: m.id }, plan, port)
    if (!args.includes('--parallel')) args.push('--parallel', '1')
    return args
  }
  return { dir: dirname(exe), exe, argv }
}

export function failure(err) {
  if (err.name === 'TimeoutError' || /超时|timed out/i.test(err.message)) return '验证超时'
  if (/reservation requires|out of memory|cudaMalloc|显存不足|allocation failed/i.test(err.message))
    return '显存不足'
  return err.message
    .split(' · ')[0]
    .replace(/[\r\n].*/s, '')
    .slice(0, 120)
}
export function schedule(model, items, hw, { contextSize, deep, only }) {
  const tiers = [...windows, 262144]
  if (!tiers.includes(contextSize) || (model.contextTrain && contextSize > model.contextTrain))
    throw Error('请选择模型支持的上下文档位')
  const { checks } = modelEngines(model, items, hw)
  const choices = checks.filter((c) => !c.reason && (!only || c.id === only))
  if (!choices.length)
    throw Error(checks.find((c) => c.id === only)?.reason || '当前没有可验证的引擎')
  if (contextSize === 262144 && choices.some((c) => !nativeId(c.id)))
    throw Error('当前组合最大支持 128K，请单独选择本机引擎')
  return { choices, levels: deep ? tiers.filter((x) => x <= contextSize) : [contextSize] }
}

async function runTrial(ctx, state, m, row, hw, folder, job) {
  const { signal } = job
  const step = (stage) => job.step(row.name + ' · ' + row.contextSize / 1024 + 'K · ' + stage)
  step('准备模型')
  const entry = await trialEntry(ctx, m, row.core, row.contextSize, hw)
  const trial = (ctx.makeServer || coreServer)(folder, () => {})
  const monitor = watchMemory(ctx.planner, hw)
  const start = performance.now()
  try {
    signal.throwIfAborted()
    step('加载模型')
    const active = await trial.launch(
      row.core,
      entry,
      state,
      { modelId: m.id, contextSize: row.contextSize, trial: true },
      () => {},
      signal,
      binding(hw, row.core),
    )
    row.loadMs = Math.round(performance.now() - start)
    await monitor.read()
    const opts = {
      port: active.port,
      alias: active.remoteId,
      signal,
      contextSize: row.contextSize,
      wallOnly: true,
      allowUnknown: true,
    }
    const data = await (ctx.sample || sample)(opts, step)
    Object.assign(row, data, { short: true })
    if (data.unstable) throw Error('输入或生成过慢')
    if (row.deep) await (ctx.verifyLong || verifyLong)(opts, row, step)
    await monitor.read()
    if (!trial.live?.ready) throw Error('引擎提前退出')
  } finally {
    Object.assign(row, monitor.peaks)
    try {
      await trial.drain()
    } finally {
      await monitor.stop()
    }
  }
}

// Private trials do not share logs, session state or provider registration with
// normal launches. Always finish disposal before opening the next port.
export async function race(ctx, state, params, job) {
  const { planner, cores, dir } = ctx
  const { signal } = job
  const m = state.models.find((x) => x.id === params.modelId)
  if (!m) throw Error('找不到模型')
  job.id = 'compare'
  job.modelId = m.id
  const budget = await planner.hardware(true)
  if (budget.error) throw Error(budget.error)
  const items = cores.snapshot([m], budget).items
  const { choices, levels } = schedule(m, items, budget, params)
  const run = randomUUID(),
    rows = [],
    failed = new Set()
  const folder = await mkdtemp(join(dir, 'verify-'))
  try {
    for (const contextSize of levels) {
      for (const c of choices) {
        if (failed.has(c.id)) continue
        signal.throwIfAborted()
        const hw = await planner.hardware(true)
        if (hw.error || hw.id !== budget.id || hw.token !== budget.token)
          throw Error(hw.error || '验证设备已变化')
        const item = cores.snapshot([m], hw).items.find((x) => x.id === c.id)
        if (!item || item.runtimeIssue) throw Error(item?.runtimeIssue || '引擎已变化')
        const row = {
          run,
          at: Date.now(),
          budgetMiB: hw.vramMiB,
          core: c.id,
          name: c.name,
          contextSize,
          deep: !!params.deep,
          ok: false,
          ...identity(m, item, hw, ctx),
        }
        try {
          await runTrial(ctx, state, m, row, hw, folder, job)
        } catch (err) {
          signal.throwIfAborted()
          if (/未退出|设备已变化|设备已丢失/.test(err.message)) throw err
          row.ok = false
          row.error = failure(err)
          failed.add(c.id)
        }
        rows.push(row)
        await delay(350, null, { signal })
      }
    }
    signal.throwIfAborted()
    return { rows }
  } finally {
    planner.invalidate()
    await rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
  }
}
