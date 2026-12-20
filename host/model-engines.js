import { fitsCore } from './cores.js'

export const windows = [2048, 4096, 8192, 16384, 32768, 65536, 131072]
export function coreWindow(m, id) {
  const manual = m.coreWindows?.[id]
  const allowed = windows.filter((n) => !m.contextTrain || n <= m.contextTrain)
  if (allowed.includes(manual)) return manual
  const limit = id === 'ninfer' ? Math.min(m.contextSize || 32768, 65536) : 8192
  return allowed.filter((n) => n <= limit).at(-1) || allowed[0]
}
export function selectedEngine(model) {
  return (
    model.preferredCore || (model.engine === 'tandem' ? 'tandem' : model.launch?.engine || 'llama')
  )
}
export function modelEngines(model, items) {
  const selected = selectedEngine(model)
  const options = []
  for (const item of items) {
    const { id, name } = item
    const compatible = item.native
      ? model.format !== 'basalt' && (id === 'llama' || (model.launch?.tandemOK ?? model.tandemOK))
      : fitsCore(id, model)
    const installed = !!(item.ready || item.usingOriginal)
    const available = !!(compatible && installed && (!item.blocked || item.usingOriginal))
    if (available || id === selected) {
      const window = item.native ? model.launch?.contextSize : coreWindow(model, id)
      options.push({
        id,
        name,
        available,
        window,
        reason: available ? '' : !compatible ? '不适用' : !installed ? '未安装' : item.blocked,
      })
    }
  }
  return { selected, options }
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
]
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
export async function chooseEngine(m, id, items, plan) {
  if (m.runtime) throw Error('请先停止这个模型再切换引擎')
  const opt = modelEngines(m, items).options.find((o) => o.id === id)
  if (!opt?.available) throw Error('请先安装与该模型兼容的推理引擎')
  if (id === 'llama' || id === 'tandem') {
    const next = structuredClone(m)
    delete next.preferredCore
    await switchNative(next, id, plan)
    for (const k of [...profileKeys, 'preferredCore']) delete m[k]
    Object.assign(m, next)
  } else {
    if (!opt.window) throw Error('所选引擎没有可用的上下文窗口')
    m.preferredCore = id
  }
}
