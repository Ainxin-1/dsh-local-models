import { fitsCore } from './cores.js'

export const windows = [2048, 4096, 8192, 16384, 32768, 65536, 131072]
function managedWindow(m, id, hw, copy) {
  const allowed = windows.filter((n) => !m.contextTrain || n <= m.contextTrain)
  const manual = m.coreWindows?.[id]
  const preferred =
    id === 'ninfer' || (id === 'betelgeuse' && m.architecture === 'qwen35') ? 32768 : 8192
  let ceiling = allowed.at(-1) || 0
  const free = hw?.vramMiB ?? m.launch?.budgetMiB
  // Strata and PolyStrata can page experts. Do not require all their weights to fit on the GPU.
  if (Number.isFinite(free) && ['betelgeuse', 'ninfer', 'basalt'].includes(id)) {
    const bytes = (copy?.ready && copy.bytes) || m.sizeBytes
    const kv = m.launch?.kvBytesPerToken
    const perToken =
      id === 'betelgeuse' && kv
        ? (kv * 1.0625) /
          ({ q4_0: 0.5625, q8_0: 1.0625, f16: 2, pq2_0m: 0.28125 }[m.launch?.kvType] || 1.0625)
        : kv
    const room = (free - 768) * 1048576 - (bytes || 0)
    if (room <= 0) ceiling = 0
    else if (perToken > 0) ceiling = Math.min(ceiling, Math.floor(room / perToken))
    else ceiling = Math.min(ceiling, preferred)
  } else if (!Number.isFinite(free)) ceiling = Math.min(ceiling, preferred)
  else if (['strata', 'poly'].includes(id)) {
    const perToken = m.launch?.kvBytesPerToken
    if (free <= 0) ceiling = 0
    else if (perToken > 0)
      ceiling = Math.min(ceiling, Math.floor((free * 1048576 * 0.28) / perToken))
    else ceiling = Math.min(ceiling, preferred)
  }
  const window = allowed.includes(manual)
    ? manual
    : allowed.filter((n) => n <= Math.min(preferred, ceiling)).at(-1)
  return { allowed, ceiling, window }
}
export function coreWindow(m, id, hw) {
  return managedWindow(m, id, hw).window
}
// Only retry confirmed capacity failures. Never alter an explicit window or
// use an automatic fallback during benchmarks and verification.
export async function launchAutomatic(choice, manual, start, drain) {
  let size = choice.window
  for (;;) {
    try {
      const result = await start(size)
      if (size !== choice.window)
        result.warning = '显存不足，本次已自动调整到 ' + size / 1024 + 'K 并启动'
      return result
    } catch (error) {
      const lower = choice.allowed?.filter((n) => n < size).at(-1)
      if (!error.memoryFailure || manual || !lower) throw error
      await drain()
      size = lower
    }
  }
}
export function selectedEngine(model) {
  return (
    model.preferredCore || (model.engine === 'tandem' ? 'tandem' : model.launch?.engine || 'llama')
  )
}
export function modelEngines(model, items, hw) {
  const selected = selectedEngine(model)
  const options = [],
    checks = []
  for (const item of items) {
    const { id, name } = item
    const compatible = item.native
      ? model.format !== 'basalt' && (id === 'llama' || (model.launch?.tandemOK ?? model.tandemOK))
      : fitsCore(id, model)
    const installed = !!(item.ready || item.usingOriginal)
    const issue = Object.hasOwn(item, 'runtimeIssue')
      ? item.runtimeIssue
      : item.usingOriginal
        ? null
        : item.blocked
    const available = !!(compatible && installed && !issue)
    const missing =
      id === 'basalt'
        ? issue || (item.variant ? '请安装 ' + item.variant + ' 版本' : '未安装')
        : '未安装'
    const reason = model.missing
      ? '文件缺失'
      : !compatible
        ? '模型格式或架构不适用'
        : !installed
          ? missing
          : issue || (id === 'ninfer' && !item.copies?.[model.id]?.ready ? '缺少文本副本' : '')
    checks.push({
      id,
      name,
      reason: reason || (id === 'magnitude' ? '由 Magnitude 独立评估设备和窗口' : ''),
      version: item.usingOriginal ? '本机版' : item.current,
    })
    if (available || id === selected) {
      const config = item.native
        ? { window: model.launch?.contextSize }
        : id === 'magnitude'
          ? {
              automatic: !model.coreWindows?.magnitude,
              window: model.coreWindows?.magnitude || null,
            }
          : managedWindow(model, id, hw, item.copies?.[model.id])
      options.push({
        id,
        name,
        ...(item.variant && { variant: item.variant }),
        available,
        ...config,
        reason:
          available && !item.native && !config.automatic && !config.window
            ? '可用容量不足，请释放内存或手动选择窗口'
            : available
              ? ''
              : !compatible
                ? '不适用'
                : !installed
                  ? missing
                  : issue,
      })
    }
  }
  return { selected, options, checks }
}
const profileKeys = [
  'mode',
  'engine',
  'kvType',
  'contextSize',
  'speculative',
  'drafts',
  'draftWindow',
  'batch',
  'threads',
  'bench',
  'contextTrials',
  'attachProjector',
  'projectorName',
]
// Build trials from the saved settings of the requested engine, without
// transferring its profile or changing the current selection.
export function nativeSettings(m, id) {
  const previous = m.launch?.engine || (m.engine === 'tandem' ? 'tandem' : 'llama')
  const props = previous === id ? m : m.nativeProfiles?.[id] || {}
  return Object.fromEntries(
    profileKeys.filter((k) => Object.hasOwn(props, k)).map((k) => [k, props[k]]),
  )
}
async function switchNative(m, id, plan) {
  const previous = m.launch?.engine || (m.engine === 'tandem' ? 'tandem' : 'llama')
  if (previous === id && m.launch?.contextSize) return
  if (previous !== id) {
    const saved = (m.nativeProfiles ??= {})
    const profile = {}
    for (const k of profileKeys) {
      if (Object.hasOwn(m, k)) profile[k] = m[k]
      delete m[k]
    }
    saved[previous] = profile
    const restore = saved[id]
    delete saved[id]
    if (restore) {
      for (const k of profileKeys) if (Object.hasOwn(restore, k)) m[k] = restore[k]
    } else m.engine = id
  } else m.engine = id
  await plan(m)
  if (m.launch?.engine !== id) throw Error('当前显存不足或引擎不适用，已保留原设置')
}
export async function chooseEngine(m, id, items, plan, hw) {
  if (m.runtime) throw Error('请先停止这个模型再切换引擎')
  const opt = modelEngines(m, items, hw).options.find((o) => o.id === id)
  if (!opt?.available) throw Error('请先安装与该模型兼容的推理引擎')
  if (id === 'llama' || id === 'tandem') {
    const next = structuredClone(m)
    delete next.preferredCore
    await switchNative(next, id, plan)
    for (const k of [...profileKeys, 'preferredCore']) delete m[k]
    Object.assign(m, next)
  } else {
    if (!opt.automatic && !opt.window) throw Error('所选引擎没有可用的上下文窗口')
    m.preferredCore = id
  }
}
