import { cardMemory } from './memory.js'

const normalized = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '')
const single = (rows) => (rows.length === 1 ? rows[0] : null)
const backendNames = {
  cuda: 'cuda',
  hip: 'rocm',
  rocm: 'rocm',
  vulkan: 'vulkan',
  metal: 'metal',
  sycl: 'sycl',
  opencl: 'opencl',
  musa: 'musa',
  cann: 'cann',
}

export function engineDevices(text) {
  const rows = []
  for (const line of text.split(/\r?\n/)) {
    const match =
      /^\s*((CUDA|HIP|ROCm|Vulkan|Metal|SYCL|OpenCL|MUSA|CANN)\d*)\s*:\s*(.+?)\s*$/i.exec(line)
    if (!match) continue
    const [, token, type, desc] = match
    const mem = /\s*\((\d+) MiB,\s*(\d+) MiB free\)$/i.exec(desc)
    const memory = mem && cardMemory(+mem[1], null, +mem[2])
    rows.push({
      token,
      backend: backendNames[type.toLowerCase()],
      name: desc.slice(0, mem?.index).trim(),
      ...memory,
    })
  }
  return rows
}

// Engine ordinals are launch handles only. Never equate e.g. CUDA1 with SMI index 1.
export function inventory({
  ram,
  nvidia = [],
  amd = [],
  adapters = [],
  listed = [],
  tandem = [],
  hasLlama = false,
  hasTandem = false,
  unified = false,
}) {
  const ramBudget = Math.round(ram.freeMiB * 0.85)
  const cpu = {
    id: 'cpu',
    name: 'CPU',
    backend: 'cpu',
    source: 'system-ram',
    memoryKind: 'system',
    ...ram,
    vramMiB: ramBudget,
    token: 'none',
  }
  const matches = (a, b) => normalized(a.name) === normalized(b.name)
  const cuda = listed.filter((d) => d.backend === 'cuda')
  const devices = nvidia.map((card) => {
    const same = nvidia.filter((x) => matches(x, card))
    const handle = single(cuda.filter((x) => matches(x, card)))
    const visible = card.visible ?? (!!handle && same.length === 1)
    const tandemOK =
      card.tandemVisible ?? tandem.some((x) => x.backend === 'cuda' && matches(x, card))
    return {
      ...card,
      token: same.length === 1 ? handle?.token : undefined,
      llama: !hasLlama || visible,
      tandem: !hasTandem || tandemOK,
      blocked: card.restricted
        ? '已由环境变量限制'
        : !card.uuid
          ? '缺少 GPU UUID，无法安全绑定'
          : undefined,
    }
  })
  for (const d of listed) {
    if (d.backend === 'cuda' && nvidia.some((x) => matches(x, d))) continue
    const os = single(adapters.filter((x) => matches(x, d)))
    const stats = single(amd.filter((x) => matches(x, d) || (os?.bus && os.bus === x.bus)))
    const ambiguous = listed.filter((x) => x.backend === d.backend && matches(x, d)).length > 1
    const unifiedPool = unified && d.backend === 'metal'
    const shared = unifiedPool || os?.memoryKind === 'shared' || stats?.memoryKind === 'shared'
    const pool = shared ? stats?.shared : stats?.totalMiB ? stats : null
    const free = pool?.freeMiB ?? d.freeMiB
    const available = shared
      ? Math.min(ramBudget, free ?? ramBudget, pool?.totalMiB ?? d.totalMiB ?? Infinity)
      : free
    const id = d.backend + ':' + (stats?.bus || os?.id || normalized(d.name))
    devices.push({
      ...d,
      id: ambiguous ? id + ':' + d.token : id,
      source: pool ? 'rocm-smi' : 'engine',
      totalMiB: pool?.totalMiB ?? d.totalMiB,
      freeMiB: free ?? null,
      usedMiB: pool?.usedMiB ?? null,
      shared: stats?.shared,
      memoryKind: unifiedPool
        ? 'unified'
        : shared
          ? 'shared'
          : stats?.memoryKind || os?.memoryKind || 'unknown',
      vramMiB: available ?? null,
      llama: true,
      tandem: false,
      blocked: ambiguous ? '同名设备无法稳定区分，请使用 device 配置' : undefined,
    })
  }
  for (const d of [...amd, ...adapters]) {
    if (devices.some((x) => x.source !== d.source && (matches(x, d) || (x.bus && x.bus === d.bus))))
      continue
    devices.push({
      ...d,
      id: 'adapter:' + (d.id || d.bus || d.name),
      backend: 'unknown',
      memoryKind: d.memoryKind || 'unknown',
      blocked: '引擎未报告可用后端',
    })
  }
  devices.push(cpu)
  return { ram, devices }
}

function configured(cfg) {
  const args = (Array.isArray(cfg.extraArgs) ? cfg.extraArgs : []).map((x) => String(x).trim())
  let token = (typeof cfg.device === 'string' && cfg.device.trim()) || process.env.LLAMA_ARG_DEVICE,
    layers = cfg.gpuLayers,
    custom = false
  for (const [i, arg] of args.entries()) {
    const [key, val = args[i + 1]] = arg.split('=')
    if (['--device', '-dev'].includes(key)) token = val
    if (['--n-gpu-layers', '--gpu-layers', '-ngl'].includes(key)) layers = val
    if (
      /^(?:--(?:tensor-split|split-mode|main-gpu|device-draft|spec-draft-device|mmproj-device)|-ts|-sm|-mg|-devd|-mmdev)$/.test(
        key,
      )
    )
      custom = true
  }
  const backend = cfg.backend || 'auto'
  const cpu = backend === 'cpu' || token === 'none' || (layers != null && Number(layers) === 0)
  return { backend, token, cpu, custom, locked: !!(cpu || token || custom || backend !== 'auto') }
}

export function selectHardware({ ram, devices }, cfg = {}, preference = 'auto', pinned) {
  const config = configured(cfg)
  const cpu = devices.find((x) => x.id === 'cpu')
  const choices = devices
    .filter((x) => !x.blocked && x.id !== 'cpu')
    .sort(
      (a, b) =>
        Number(b.llama) - Number(a.llama) ||
        (b.vramMiB ?? -1) - (a.vramMiB ?? -1) ||
        a.id.localeCompare(b.id),
    )
  const recommended =
    choices.find((d) => d.llama && (d.vramMiB > 0 || cfg.vramOverrideMiB > 0)) || cpu
  const base = { ram, devices, recommended: recommended.id, preference, locked: config.locked }
  const failure = (msg) => ({
    ...base,
    id: pinned || preference,
    name: '设备不可用',
    backend: 'unknown',
    error: msg,
    vramMiB: 0,
  })
  let card
  if (config.cpu) card = cpu
  else if (config.token || config.custom) {
    // The engine owns expert split settings. Never rewrite their ordinals or sum pools.
    const requested = config.token?.split(',').map((x) => x.trim().toLowerCase())
    const rows = requested
      ? requested.map((t) => single(devices.filter((d) => d.token?.toLowerCase() === t)))
      : choices.filter((d) => d.llama)
    if (rows.some((x) => !x) || !rows.length) {
      if (!cfg.vramOverrideMiB)
        return failure('无法核对配置中的设备，请检查 device、extraArgs 或设置手动预算')
      card = { id: 'custom', name: '自定义设备', backend: 'custom', vramMiB: cfg.vramOverrideMiB }
    } else if (rows.length === 1) card = rows[0]
    else
      card = {
        id: 'custom:' + rows.map((d) => d.id).join(','),
        name: '自定义多卡',
        backend: 'custom',
        vramMiB: Math.min(...rows.map((d) => d.vramMiB ?? 0)),
      }
  } else if (config.backend !== 'auto')
    card = choices.find((d) => d.backend === config.backend && (!pinned || d.id === pinned))
  else
    card = devices.find(
      (d) => d.id === (pinned || (preference === 'auto' ? recommended.id : preference)),
    )
  if (!card || card.restricted || (card.blocked && !config.token))
    return failure(
      config.locked
        ? '配置指定的设备不可用，请检查后端和驱动'
        : '所选设备已丢失或不可用，请重新选择设备',
    )
  if (pinned && pinned !== card.id) return failure('设备已变化，请停止任务后重新选择')
  const override = Number(cfg.vramOverrideMiB)
  const systemPool = ['shared', 'unified', 'system'].includes(card.memoryKind)
  const vramMiB =
    override > 0
      ? Math.min(
          override,
          card.freeMiB ?? Infinity,
          card.totalMiB ?? Infinity,
          systemPool ? cpu.vramMiB : Infinity,
        )
      : card.vramMiB
  const custom = !!(config.token || config.custom)
  return {
    ...base,
    ...card,
    vramMiB,
    custom,
    split: config.custom,
    ...(!Number.isFinite(vramMiB)
      ? { error: '可用容量未知，请设置 vramOverrideMiB 或选择其他设备' }
      : {}),
  }
}

export function binding(hw, engine = 'llama') {
  if (hw.error) throw Error(hw.error)
  if (hw.custom && (engine === 'llama' || hw.split)) return { id: hw.id }
  if (hw.backend === 'cpu') return { id: hw.id, device: 'none' }
  if (hw.backend === 'cuda' && hw.uuid)
    return { id: hw.id, uuid: hw.uuid, device: engine === 'llama' ? 'CUDA0' : undefined }
  return { id: hw.id, device: hw.token }
}

export function deviceEnv(target, env = process.env) {
  if (!target?.uuid && target?.device !== 'none') return env
  return { ...env, CUDA_VISIBLE_DEVICES: target.uuid || '-1' }
}
