import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { sample } from './timings.js'
import { coreServer } from './core-server.js'
import { candidates } from './benchmark.js'
import { copyInfo } from './ninfer.js'

export function ranked(rows) {
  return rows
    .filter((r) => r.ok && !r.unstable && r.tps > 0 && Number.isFinite(r.tps))
    .sort((a, b) => b.tps - a.tps || a.firstMs - b.firstMs)
}
async function llamaOption(model, contextSize, { planner, engines, runtime, cfg }) {
  if (!engines.exe()) throw Error('未找到 llama.cpp')
  if (
    (cfg.extraArgs || []).some((x) =>
      /^(?:--host|--port|--api-key(?:-file)?|--path|--ssl-key-file|--ssl-cert-file|--alias|--model|-m|--ctx-size|-c)(?:=|$)/.test(
        String(x).trim(),
      ),
    )
  )
    throw Error('启动参数会覆盖本机测试配置')
  const m = {
    ...model,
    engine: 'llama',
    attachProjector: false,
    disableThinking: model.disableThinking === true,
    contextSize,
    mode: 'manual',
    batch: 512,
  }
  const { rows } = await candidates(planner, engines, m, await planner.hardware(true))
  const choices = rows.filter((x) => x.contextSize === contextSize && x.plan.engine === 'llama')
  const pick =
    choices.find((x) => x.label === 'MTP ×2') ||
    choices.find((x) => x.label === 'PQ2 · MTP ×2') ||
    choices[0]
  if (!pick) throw Error('该窗口暂无安全的 llama.cpp 配置')
  const exe = engines.exe()
  return {
    dir: dirname(exe),
    exe,
    argv: (model, port) => runtime.buildArgv({ path: model.path, id: model.id }, pick.plan, port),
    label: pick.label,
  }
}
// Keep trials off the provider menu. Only the final successful launch is registered.
export async function race(context, state, params, job, save) {
  const { server, dir, cores } = context
  const { modelId, contextSize } = params
  const model = state.models.find((m) => m.id === modelId)
  const entry = cores.active('ninfer')
  if (!model || !copyInfo(entry, model).ready) throw Error('请先转换 NInfer 文本副本')
  const trial = coreServer(dir, () => {})
  const { signal } = job
  const rows = []
  const entries = { ninfer: entry }
  const check = () => {
    if (signal.aborted) throw Error('已取消引擎对比')
  }
  for (const core of ['llama', 'ninfer']) {
    check()
    const row = { core, name: core === 'llama' ? 'llama.cpp' : 'NInfer' }
    const step = (s) => job.step('对比 · ' + row.name + ' · ' + s)
    step('检查参数')
    try {
      if (core === 'llama') {
        entries.llama = await llamaOption(model, contextSize, context)
        row.profile = entries.llama.label
      }
      check()
      step('加载模型')
      const m = await trial.launch(core, entries[core], state, params, () => {}, signal)
      const data = await sample(
        { port: m.port, alias: m.remoteId, signal, contextSize, wallOnly: true },
        step,
      )
      if (!trial.live?.ready) throw Error('引擎提前退出')
      Object.assign(row, data)
      if (data.unstable) row.error = '输入或生成过慢'
    } catch (err) {
      check()
      row.error = /reservation requires|out of memory|cudaMalloc/i.test(err.message)
        ? '显存不足'
        : err.message.slice(0, 125)
    } finally {
      const child = trial.live?.child
      trial.stop()
      if (child && child.exitCode === null)
        await new Promise((resolve) => {
          const timeout = setTimeout(resolve, 5000)
          child.once('exit', () => {
            clearTimeout(timeout)
            resolve()
          })
        })
    }
    rows.push(row)
    await delay(400)
  }
  check()
  for (const r of ranked(rows)) {
    job.step('启动 · ' + r.name)
    try {
      const m = await server.launch(r.core, entries[r.core], state, params, save, signal)
      check()
      server.live.comparison = rows
      return m
    } catch (err) {
      server.stop()
      check()
      r.error = '复测启动失败 · ' + err.message.slice(0, 80)
    }
  }
  throw Error(rows.map((r) => r.name + ' · ' + r.error).join(' / '))
}
