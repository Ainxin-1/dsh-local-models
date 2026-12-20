import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { findFreePort } from './system.js'
import { sample } from './timings.js'
import { createRuntime } from './runtime.js'
import { best, modes } from './engines.js'

export async function candidates(planner, engines, model, budget) {
  const base = { ...model, mode: 'manual' }
  const { plan, info } = await planner.inspect(base, budget)
  const key = plan.benchKey,
    rows = []
  const requested = model.engine || 'auto'
  const cap = requested === 'tandem' ? {} : await engines.inspect('llama')
  const seen = new Set()
  async function add(label, options = {}, limit = Infinity) {
    const m = { ...base, ...options }
    let p
    try {
      p = (await planner.inspect(m, budget)).plan
    } catch {
      return
    }
    if (
      !p.contextSize ||
      !engines.exe(p.engine) ||
      (!p.hybrid && (!p.fitsEntirely || p.contextSize > p.automaticCeiling))
    )
      return
    if (options.speculative && !p.speculative) return
    if (m.contextSize == null && p.contextSize > limit) {
      m.contextSize = p.candidates?.find((n) => n <= limit)
      if (!m.contextSize) return
      p = (await planner.inspect(m, budget)).plan
    }
    const { contextSize, engine, kvType, speculative, drafts, draftWindow, batch, threads } = p
    const opt = { engine, kvType, speculative, drafts, draftWindow, batch, threads }
    const id = [
      contextSize,
      engine,
      kvType,
      speculative,
      speculative && drafts,
      speculative && draftWindow,
      batch,
      threads,
    ].join('/')
    if (seen.has(id)) return
    seen.add(id)
    rows.push({ label, options: opt, contextSize, plan: p })
  }
  await add('原参数')
  if (requested !== 'tandem' && cap.available) {
    const lean = { engine: 'llama', batch: 512, speculative: false, draftWindow: 0 }
    await add('单会话', lean, 32768)
    if ((plan.hasDraftHead || info?.hasDraftHead) && cap.mtp) {
      const fast = { ...lean, speculative: true, drafts: 2, draftWindow: cap.window ? 16384 : 0 }
      await add('MTP ×2', fast, 32768)
      if (cap.pq && cap.window && cap.draftKV && budget.backend === 'cuda') {
        await add('PQ2 · MTP ×2', { ...fast, kvType: 'pq2_0m' }, 65536)
        await add('PQ2 · MTP ×3', { ...fast, drafts: 3, kvType: 'pq2_0m' }, 49152)
      }
    }
  }
  if (requested !== 'llama' && plan.tandemOK && engines.exe('tandem'))
    await add('tandem.cpp', { engine: 'tandem', speculative: false }, 16384)
  if (!rows.length) throw Error('没有合适的测试配置，请检查引擎、上下文或剩余显存')
  return { key, rows }
}

// Run a private server on a spare port. No edits to DSH providers or launch state.
export function createBench(planner, engines, cfg) {
  let active = null
  function snapshot() {
    if (!active) return null
    const { id, index, total, label, stage, rows } = active
    return { id, index, total, label, stage, rows }
  }
  function cancel(id) {
    if (!active || active.id !== id) return false
    active.controller.abort(Error('跑分已取消'))
    active.runtime?.cancel(id)
    return true
  }
  async function run(model) {
    if (active) throw Error('已有任务正在测速')
    if (
      (cfg.extraArgs || []).some((x) =>
        /^(?:--host|--port|--api-key(?:-file)?|--path|--ssl-key-file|--ssl-cert-file|--alias|--model|-m)(?:=|$)/.test(
          String(x).trim(),
        ),
      )
    )
      throw Error('自定义参数覆盖测试地址或模型，无法隔离测速')
    const job = (active = {
      id: model.id,
      controller: new AbortController(),
      rows: [],
      stage: '检测本机引擎',
    })
    const { signal } = job.controller
    let folder
    try {
      const budget = await planner.hardware(true)
      const { key, rows } = await candidates(planner, engines, model, budget)
      signal.throwIfAborted()
      job.total = rows.length
      folder = await mkdtemp(join(tmpdir(), 'dsh-bench-'))
      const localCfg = {
        ...cfg,
        cancelSignal: signal,
        serverExe: engines.exe(),
        tandemExe: engines.exe('tandem'),
      }
      const rt = (job.runtime = createRuntime(localCfg, folder, { save() {} }, () => {}))
      for (const [i, { plan, ...row }] of rows.entries()) {
        signal.throwIfAborted()
        Object.assign(job, { index: i + 1, label: row.label, stage: '加载模型' })
        const m = {
          id: model.id,
          path: model.path,
          port: await findFreePort(23512),
          launch: structuredClone(plan),
          contextSize: row.contextSize,
          lanAccess: false,
        }
        if (!m.port) throw Error('无可用的本地测速端口')
        const state = { models: [m] }
        let peakGpu, peakRam, pending
        function read() {
          if (!pending)
            pending = planner
              .hardware(true)
              .then((h) => {
                if (h.backend !== 'cpu' && Number.isFinite(h.usedMiB))
                  peakGpu = Math.max(peakGpu || 0, h.usedMiB)
                if (Number.isFinite(h.ram?.usedMiB)) peakRam = Math.max(peakRam || 0, h.ram.usedMiB)
              })
              .catch(() => {})
              .finally(() => (pending = null))
          return pending
        }
        const timer = setInterval(read, 1050)
        try {
          signal.throwIfAborted()
          const start = await rt.launch(state, m, budget)
          signal.throwIfAborted()
          if (!rt.live || (!m.launch.fitsEntirely && !plan.hybrid))
            throw Error('启动检测发现共享显存下的输入速度过慢')
          row.loadMs = start.readyAt - start.since
          signal.throwIfAborted()
          const data = await sample(
            {
              alias: m.id,
              port: m.port,
              signal,
              contextSize: m.contextSize,
              small: m.contextSize < 1536,
            },
            (s) => (job.stage = s),
          )
          await read()
          if (!rt.live) throw Error('引擎已退出')
          Object.assign(row, data, { peakGpu, peakRam })
        } catch (e) {
          signal.throwIfAborted()
          row.ok = false
          row.error = e.name === 'TimeoutError' ? '测速超时' : e.message.slice(0, 145)
        } finally {
          clearInterval(timer)
          await rt.stop(state, m.id)
          await pending
        }
        job.rows.push(row)
      }
      signal.throwIfAborted()
      const picks = {}
      for (const mode of modes) {
        const choice = best(job.rows, mode)
        if (choice) picks[mode] = choice.label
      }
      return { key, at: Date.now(), picks, rows: job.rows }
    } finally {
      job.runtime?.dispose()
      if (folder) await rm(folder, { force: true, recursive: true, maxRetries: 3 }).catch(() => {})
      active = null
      planner.invalidate()
    }
  }
  return {
    snapshot,
    run,
    cancel,
    dispose() {
      if (active) cancel(active.id)
    },
  }
}
