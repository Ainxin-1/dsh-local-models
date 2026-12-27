import { createHash } from 'node:crypto'
import { dirname, join, basename } from 'node:path'
import { readdirSync } from 'node:fs'
import { stamp } from './engines.js'
import { nativeId } from './native.js'
import { layout } from './core-install.js'
import { nativeSettings, modelEngines } from './model-engines.js'

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function files(path) {
  const file = basename(path)
  const prefix = file.match(/^(.*)-00001-of-(\d{5})\.gguf$/i)
  if (!prefix) return [stamp(path)]
  try {
    return readdirSync(dirname(path))
      .filter((x) => x.startsWith(prefix[1] + '-') && x.endsWith('-of-' + prefix[2] + '.gguf'))
      .sort()
      .map((x) => stamp(join(dirname(path), x)))
  } catch {
    return []
  }
}
export function identity(m, item, hw, { engines, cfg }) {
  const { id } = item
  const native = nativeId(id)
  const exe = native ? engines.exe(id) : item.dir && layout(item.dir, id).exe
  const settings = native ? nativeSettings(m, id) : {}
  const options = [
    'kvType',
    'speculative',
    'drafts',
    'draftWindow',
    'batch',
    'threads',
    'attachProjector',
  ].map((k) => settings[k])
  const copy = item.copies?.[m.id]
  const base = hash([
    2,
    files(m.path),
    id,
    hw.id,
    hw.backend,
    hw.driver,
    hw.sm,
    hw.totalMiB,
    hw.ram?.totalMiB,
    cfg.backend,
    cfg.device,
    cfg.gpuLayers,
    cfg.threads,
    cfg.extraArgs,
    cfg.vramOverrideMiB,
    cfg.speculativeDrafts,
    cfg.speculativeDecode,
    cfg.speculativeContext,
    cfg.attachProjector,
    !!m.disableThinking,
    options,
    native ? stamp(m.launch?.mmproj) : null,
    copy?.ready ? stamp(copy.file) : null,
  ])
  const version = item.usingOriginal ? '本机版' : item.current
  const key = hash([base, version, item.usingOriginal ? null : item.installedKey, stamp(exe)])
  return { key, base, version }
}

// Rows are newest first. A newer failure supersedes a previous success at
// that tier. A short pass alone cannot promote a tier to long-input verified.
export function capacityLimit(history, key, free, ceiling = Infinity) {
  // Only explicit allocation failures constrain auto, never HTTP or quality failures.
  let passed = 0
  for (const r of history || []) {
    if (r.key !== key || !Number.isSafeInteger(r.contextSize)) continue
    if (r.ok && !r.unstable && (r.budgetMiB == null || free >= r.budgetMiB))
      passed = Math.max(passed, r.contextSize)
    if (
      !r.ok &&
      r.contextSize > passed &&
      /显存不足|内存不足|out of (?:device |gpu |host )?memory|cudaMalloc|allocation failed/i.test(
        r.error,
      ) &&
      (r.budgetMiB == null || free <= r.budgetMiB)
    )
      ceiling = Math.min(ceiling, r.contextSize - 1)
  }
  return ceiling
}
export function stableWindow(history, key, ceiling = Infinity) {
  const seen = new Set()
  let best = 0
  for (const row of history || []) {
    if (row.key !== key || seen.has(row.contextSize) || row.contextSize > ceiling) continue
    if (row.ok && !row.deep && !row.unstable) continue
    seen.add(row.contextSize)
    if (row.ok && !row.unstable && row.verified) best = Math.max(best, row.contextSize)
  }
  return best || undefined
}
export function saveResults(m, report) {
  const past = m.validations || []
  for (const row of report.rows) {
    const prev = past.find(
      (r) =>
        r.base === row.base &&
        r.contextSize === row.contextSize &&
        r.deep === row.deep &&
        r.key !== row.key &&
        r.ok &&
        !r.unstable &&
        r.tps > 0,
    )
    if (prev && row.ok && row.tps > 0) {
      row.change = Math.round(1000 * (row.tps / prev.tps - 1)) / 10
      row.previous = prev.version
    }
  }
  m.validations = [...report.rows, ...past].slice(0, 96)
}
export function validationInfo(m, items, hw, ctx) {
  const info = modelEngines(m, items, hw)
  const probe = m.probe
  if (probe) {
    const item = items.find((x) => x.id === probe.core)
    if (item && identity(m, item, hw, ctx).key === probe.key) info.probe = probe
  }
  const latest = m.validations?.[0]?.run
  if (!latest) return info
  const keys = new Map()
  for (const check of info.checks) {
    const item = items.find((x) => x.id === check.id)
    if (check.reason) continue
    const { key } = identity(m, item, hw, ctx)
    keys.set(check.id, key)
    const option = info.options.find((x) => x.id === check.id)
    const ceiling = capacityLimit(
      m.validations,
      key,
      hw.vramMiB,
      item.native ? m.launch?.automaticCeiling : option?.ceiling,
    )
    check.stable = stableWindow(m.validations, key, ceiling)
    if (option && !item.native && !m.coreWindows?.[item.id]) {
      option.window =
        check.stable || option.allowed.filter((n) => n <= ceiling && n <= option.window).at(-1)
      if (!option.window) option.reason = '当前容量下暂无可用自动档'
    }
  }
  info.results = m.validations
    .filter((r) => r.run === latest)
    .map((row) => ({ ...row, stale: keys.get(row.core) !== row.key }))
  return info
}
