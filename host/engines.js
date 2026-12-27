import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { nativePath } from './native.js'
import { existsSync, statSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { resolveServerExe } from './system.js'

export const modes = ['manual', 'smart', 'speed', 'long', 'light']
export const engines = ['auto', 'llama', 'tandem']
const caps = new Map()
export function stamp(path) {
  try {
    const s = statSync(path)
    return [path, s.size, s.mtimeMs]
  } catch {
    return null
  }
}
export function createEngines(cfg, dir) {
  function external(engine = 'llama') {
    const llama = resolveServerExe(cfg, dir)
    if (engine !== 'tandem') return llama
    const file = process.platform === 'win32' ? 'tandem-server.exe' : 'tandem-server'
    return (
      [
        cfg.tandemExe,
        process.env.TANDEM_SERVER,
        join(dir, 'bin', file),
        llama && join(dirname(llama), file),
      ].find((p) => p && existsSync(p) && statSync(p).isFile()) || null
    )
  }
  function exe(engine = 'llama') {
    const id = engine === 'tandem' ? 'tandem' : 'llama'
    try {
      const record = JSON.parse(readFileSync(join(dir, 'engine-versions.json'), 'utf8'))[id]
      const managed = nativePath(id, record?.current)
      if (managed) return record.external ? external(id) || managed : managed
    } catch {}
    return external(id)
  }
  async function inspect(engine) {
    const path = exe(engine),
      key = JSON.stringify(stamp(path))
    if (!path) return { available: false }
    if (!caps.has(key)) {
      if (caps.size > 16) caps.clear()
      caps.set(
        key,
        promisify(execFile)(path, ['--help'], {
          windowsHide: true,
          timeout: 7000,
          maxBuffer: 1024 * 1024,
        })
          .then(({ stdout, stderr }) => parseHelp(stdout + '\n' + stderr))
          .catch(() => ({})),
      )
    }
    return { available: true, path, ...(await caps.get(key)) }
  }
  return { exe, inspect, external }
}
export function parseHelp(text) {
  return {
    pq: /\bpq2_0m\b/.test(text),
    window: text.includes('--spec-draft-window'),
    mtp: text.includes('draft-mtp'),
    draftKV: text.includes('--spec-draft-type-k') && text.includes('--spec-draft-type-v'),
  }
}
export function validateSettings(model, v) {
  for (const [key, choices] of Object.entries({ mode: modes, engine: engines }))
    if (key in v) {
      if (!choices.includes(v[key])) throw Error('未知选项 ' + key)
      model[key] = v[key]
    }
  for (const [key, values] of Object.entries({
    drafts: [1, 2, 3, 4],
    draftWindow: [0, 4096, 8192, 16384, 32768],
    batch: [0, 128, 256, 512, 1024, 2048],
    threads: [0, 2, 4, 6, 8, 12, 16, 24, 32],
  })) {
    if (!(key in v)) continue
    if (!values.includes(v[key])) throw Error('参数无效 ' + key)
    model[key] = v[key]
  }
}
export function isTandemModel(info, model) {
  return (
    !!info.isMoE &&
    /qwen[-_. ]?(4|3[._]8).*?(35b|flash)|deepseek[-_. ]?v4[._]1.*flash/i.test(
      model.name || model.path,
    )
  )
}
export function signature(info, model, hw, cfg, engine, projector, shards) {
  const key = [
    model.path,
    info.mtimeMs,
    info.sizeBytes,
    shards.map((s) => stamp(s.path)),
    stamp(projector?.path),
    hw.uuid || (hw.backend === 'cpu' ? hw.name : hw.id || hw.name),
    hw.totalMiB,
    hw.ram?.totalMiB,
    cfg.backend,
    cfg.device,
    cfg.gpuLayers,
    cfg.threads,
    cfg.vramOverrideMiB,
    cfg.speculativeDrafts,
    cfg.speculativeDecode,
    cfg.speculativeContext,
    cfg.extraArgs,
    cfg.attachProjector,
    stamp(engine.exe()),
    isTandemModel(info, model) ? stamp(engine.exe('tandem')) : null,
    model.engine || 'auto',
    model.contextSize,
    model.disableThinking,
    model.speculative,
    model.kvType,
    model.batch,
    model.threads,
    model.drafts,
    model.draftWindow,
  ]
  return createHash('sha256').update(JSON.stringify(key)).digest('hex')
}
export function best(rows, mode) {
  const valid = rows.filter((x) => x.ok && x.tps > 0 && x.firstMs > 0 && x.pp > 0 && !x.unstable)
  if (!valid.length || mode === 'manual') return
  const cost = (x) => x.firstMs / 1000 + 128 / x.tps + Math.max(0, 2048 - (x.input || 0)) / x.pp
  return valid.sort((a, b) => {
    if (mode === 'speed') return b.tps - a.tps || a.firstMs - b.firstMs
    if (mode === 'long') return b.contextSize - a.contextSize || cost(a) - cost(b)
    if (mode === 'light')
      return (
        (a.peakGpu ?? a.peakRam ?? Infinity) - (b.peakGpu ?? b.peakRam ?? Infinity) ||
        cost(a) - cost(b)
      )
    return cost(a) - cost(b)
  })[0]
}
export function engineArgs(launch, cfg) {
  const args = []
  if (launch.batch)
    args.push(
      '--batch-size',
      String(launch.batch),
      '--ubatch-size',
      String(Math.min(launch.batch, 128)),
    )
  if (!(cfg.extraArgs || []).some((x) => /^(--parallel|-np)(=|$)/.test(String(x).trim())))
    args.push('--parallel', '1')
  if (launch.speculative && launch.hasDraftHead) {
    args.push(
      '--spec-type',
      launch.draftWindow ? 'draft-mtp' : 'draft-mtp,ngram-mod',
      '--spec-draft-n-max',
      String(launch.drafts || cfg.speculativeDrafts || 1),
    )
    if (launch.draftWindow)
      args.push('--spec-draft-window', String(Math.min(launch.contextSize, launch.draftWindow)))
    if (launch.kvType === 'pq2_0m')
      args.push('--spec-draft-type-k', launch.kvType, '--spec-draft-type-v', launch.kvType)
  }
  return args
}
