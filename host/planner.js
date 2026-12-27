import { best, isTandemModel, signature } from './engines.js'
import { createHash } from 'node:crypto'
import { dirname, basename, join } from 'node:path'
import { readdir, stat } from 'node:fs/promises'
import { readGguf, kvBytesPerToken } from '../gguf.js'
import { createDetector, detectHardware, isModelFile } from './system.js'
import { binding, selectHardware } from './devices.js'
import { fileRole, roleNames, projectorMatch } from './model-files.js'

const MiB = 1024 ** 2
const tiers = [
  1024, 2048, 4096, 8192, 16384, 32768, 49152, 65536, 98304, 131072, 262144, 524288, 1048576,
]

export function recommend(info, hardware, cfg, model, projector, capacity = Infinity) {
  if (hardware.error) throw Error(hardware.error)
  const kvType = model.kvType ?? 'q4_0'
  const kv = kvBytesPerToken(info, kvType)
  const native = info.contextTrain || 4096
  const weights = info.sizeBytes + (projector?.sizeBytes ?? 0)
  const budget = Math.min(
    hardware.vramMiB,
    hardware.freeMiB ?? Infinity,
    hardware.totalMiB ?? Infinity,
  )
  // NVIDIA reports the free pool *after* desktop and driver allocations.
  const reserve = hardware.source === 'nvidia-smi' ? 0 : Math.min(700, Math.round(budget * 0.2))
  const hybrid = model.engine === 'tandem' && info.isMoE
  // The expert cache is sized by tandem-server. Keep KV bounded on GPU.
  const room = hybrid
    ? Math.min(budget * MiB * 0.28, kv * 16384)
    : (budget - reserve) * MiB - weights
  const max = Math.max(0, Math.min(native, Math.floor(room / kv)))
  const cap = Math.min(
    native,
    cfg.speculativeContext >= 512 ? cfg.speculativeContext : Infinity,
    Math.floor((room * 0.95) / kv),
  )
  const warnings = []
  if (!kv || !info.layerCount || !Number.isFinite(max))
    return { warnings: ['该模型缺少可用的 KV 元数据，无法自动估算。'], fitsEntirely: false }
  if (max < 512)
    return {
      warnings: ['当前可用预算不足以容纳权重和最小上下文，请关闭视觉、释放显存或更换模型。'],
      fitsEntirely: false,
    }
  const wantDraft = !!(
    (model.speculative ?? (hybrid ? false : cfg.speculativeDecode)) &&
    info.hasDraftHead
  )
  const useDraft = wantDraft && cap >= 512
  const limit = useDraft ? cap : max
  const gpuLayers = hybrid
    ? null
    : hardware.backend === 'cpu' || cfg.backend === 'cpu'
      ? 0
      : (cfg.gpuLayers ?? info.layerCount + 1)
  const profile = createHash('sha256')
    .update(
      JSON.stringify([
        model.path,
        info.mtimeMs,
        weights,
        kvType,
        kv,
        projector?.path,
        projector?.mtimeMs,
        gpuLayers,
        useDraft,
        model.drafts || cfg.speculativeDrafts,
        ...(model.draftWindow || model.batch || model.threads || hybrid
          ? [model.draftWindow || 0, model.batch || 0, model.threads || cfg.threads, hybrid]
          : []),
        cfg.device,
        cfg.serverExe,
        cfg.extraArgs,
        hardware.backend,
        hardware.uuid ??
          (hardware.backend === 'cpu' ? hardware.name : (hardware.id ?? hardware.name)),
        hardware.totalMiB,
        cfg.vramOverrideMiB,
      ]),
    )
    .digest('hex')
  // A healthy HTTP endpoint says nothing about inference speed or residency.
  // Old successful launches must never extend the current memory limit.
  const failed = (model.contextTrials ?? []).filter(
    (r) =>
      r.profile === profile &&
      r.ok === false &&
      r.reason !== 'shared-memory' &&
      (r.reason !== 'slow-prefill' || Date.now() - r.at < 3600000) &&
      budget <= r.budgetMiB &&
      Number.isSafeInteger(r.size) &&
      r.size >= 512,
  )
  const ceiling = Math.min(capacity, limit, ...failed.map((r) => r.size - 1))
  const candidates = [512, ...tiers].filter((n) => n <= ceiling).reverse()
  const recommended = candidates[0]
  const size = model.contextSize ?? recommended
  if (size == null) return { warnings: ['可用内存不足，请释放空间后再试。'], fitsEntirely: false }
  if (!Number.isInteger(size) || size < 512 || size > native)
    throw Error('上下文范围为 512 至 ' + native + ' tokens')
  const speculative = wantDraft && size <= cap
  if (wantDraft && !speculative) warnings.push('当前上下文超出 MTP 预算，本次不启用投机解码。')
  return {
    kvType,
    hybrid,
    target: binding(hardware, hybrid ? 'tandem' : 'llama'),
    engine: hybrid ? 'tandem' : 'llama',
    drafts: model.drafts || cfg.speculativeDrafts || 1,
    draftWindow: model.draftWindow || 0,
    batch: model.batch || 0,
    threads: model.threads || cfg.threads,
    contextSize: size,
    recommended,
    candidates,
    profile: speculative === useDraft ? profile : null,
    gpuLayers,
    mmproj: projector?.path ?? null,
    disableThinking: model.disableThinking ?? model.launch?.disableThinking ?? false,
    tiers: tiers.filter((n) => n <= native),
    nativeContext: native,
    maxContext: max,
    automaticCeiling: ceiling,
    kvBytesPerToken: kv,
    hasDraftHead: info.hasDraftHead,
    speculative,
    speculativeCap: info.hasDraftHead ? Math.max(0, cap) : null,
    speculativeContext: speculative ? size : null,
    weightsBytes: weights,
    budgetMiB: budget,
    reserveMiB: reserve,
    estimatedVramBytes: hybrid ? null : weights + size * kv,
    fitsEntirely: hybrid ? null : size <= max,
    warnings,
  }
}

export function createPlanner(
  cfg,
  engines,
  preference = 'auto',
  detect = createDetector(engines),
  verified,
) {
  const cache = new Map()
  async function header(path) {
    const st = await stat(path)
    const key = path + '|' + st.size + '|' + st.mtimeMs
    if (!cache.has(key)) {
      if (cache.size >= 128) cache.delete(cache.keys().next().value)
      cache.set(key, readGguf(path))
    }
    const info = await cache.get(key)
    if (info.error) cache.delete(key)
    return { ...info, mtimeMs: st.mtimeMs }
  }
  // Keep the effective device stable across pressure changes, restarts of a model,
  // benchmark trials and status polls. Only a deliberate selection releases it.
  let sampled = 0,
    pending,
    pinned,
    latest,
    revision = 0
  function hardware(refresh = false, maxAge = 10000) {
    if (!pending || Date.now() - sampled > maxAge || refresh) {
      sampled = Date.now()
      const generation = ++revision
      pending = (cfg.backend === 'cpu' ? detectHardware(true) : detect(refresh)).then(
        async (data) => {
          if (generation !== revision) return pending
          let hw = selectHardware(data, cfg, preference, pinned)
          // The first driver probe can time out before llama.cpp sees CUDA.
          // Retry once before pinning a fallback CPU, never after a selection.
          if (
            !pinned &&
            preference === 'auto' &&
            !hw.locked &&
            hw.id === 'cpu' &&
            engines?.exe?.()
          ) {
            const refreshed = await detect(true)
            if (generation !== revision) return pending
            hw = selectHardware(refreshed, cfg, preference)
          }
          if (!hw.error) pinned = hw.id
          latest = hw
          return hw
        },
      )
    }
    return pending
  }
  async function select(id, expected) {
    const data = await hardware(true)
    if (data.locked) throw Error('设备由启动配置指定，请先修改配置')
    if (id !== 'auto' && !data.devices.some((d) => d.id === id && !d.blocked))
      throw Error('设备不存在或不可用')
    const hw = selectHardware(data, cfg, id)
    if (hw.error) throw Error(hw.error)
    if (expected && expected !== hw.id) throw Error('推荐设备已变化，请确认后再应用')
    preference = id
    pinned = hw.id
    latest = hw
    revision++
    pending = Promise.resolve(hw)
    return hw
  }
  const companionFiles = async (mainPath, mainInfo) => {
    const dir = dirname(mainPath)
    const base = basename(mainPath)
    let names
    try {
      names = await readdir(dir)
    } catch {
      return {
        projector: [],
        shards: [],
        adapters: [],
        problems: [],
        shardsComplete: !(mainInfo.splitCount > 1),
      }
    }

    const projector = []
    const shards = []
    const adapters = []
    const problems = []

    // Same model name without the `-0000N-of-0000M` suffix, for shard pairing.
    const stem = base.replace(/-\d{5}-of-\d{5}\.gguf$/i, '')

    const onlyMain = !names.some(
      (name) => name !== base && isModelFile(name) && fileRole(name) === 'chat',
    )

    for (const name of names) {
      if (!isModelFile(name) || name === base) continue
      const full = join(dir, name)
      const looksProjector = /mmproj|projector/i.test(name)
      const shardMatch = new RegExp(
        `^${escapeRegExp(stem)}-(\\d{5})-of-(\\d{5})\\.gguf$`,
        'i',
      ).exec(name)
      const looksShard = shardMatch && Number(shardMatch[2]) === mainInfo.splitCount
      const looksAdapter = /lora|adapter/i.test(name)
      if (!looksProjector && !looksShard && !looksAdapter) continue

      const info = await header(full).catch(() => ({ error: true }))
      if (info.error) continue

      if (info.role === 'projector') {
        // A projector only fits a model whose embedding width it can map into.
        const matches =
          mainInfo.embeddingLength && info.embeddingLength
            ? info.embeddingLength === mainInfo.embeddingLength
            : true
        projector.push({
          path: full,
          name,
          sizeBytes: info.sizeBytes,
          mtimeMs: info.mtimeMs,
          embeddingLength: info.embeddingLength ?? null,
          matches,
          paired: projectorMatch(base, name, onlyMain),
        })
        if (!matches) {
          problems.push(
            `视觉投影器 ${name} 的维度 (${info.embeddingLength}) 与主模型 (${mainInfo.embeddingLength}) 不一致，已排除。`,
          )
        }
      } else if (looksAdapter && !looksShard) {
        adapters.push({ path: full, name, sizeBytes: info.sizeBytes })
      } else if (
        looksShard &&
        Number(shardMatch[1]) === info.splitIndex + 1 &&
        info.splitCount === mainInfo.splitCount &&
        info.splitIndex > 0 &&
        info.splitIndex < mainInfo.splitCount
      ) {
        shards.push({ path: full, name, sizeBytes: info.sizeBytes, index: info.splitIndex })
      }
    }

    // Shard completeness: a declared split must be fully present.
    const declared = mainInfo.splitCount
    const shardsComplete = !declared || new Set(shards.map((s) => s.index)).size + 1 === declared
    if (!shardsComplete) {
      problems.push(
        `这是 ${declared} 分片的模型，目前只找到 ${shards.length + 1} 个文件，缺片无法启动。`,
      )
    }

    return { projector, shards, adapters, problems, shardsComplete }
  }

  /** Escape a literal string for use inside a RegExp. */
  const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  async function inspect(model, budget) {
    const { path } = model
    if (typeof path !== 'string' || !isModelFile(path)) throw Error('请选择 .gguf 文件')
    const info = { ...(await header(path)) }
    if (info.error) throw Error(info.error)
    const role = fileRole(basename(path), info)
    if (role === 'shard' || role === 'draft') throw Error(roleNames[role])
    if (role !== 'chat') throw Error(roleNames[role] + '不能单独聊天，请选择主模型')
    const companions = await companionFiles(path, info)
    if (!companions.shardsComplete) throw Error(companions.problems.join(' '))
    info.sizeBytes += companions.shards.reduce((n, item) => n + item.sizeBytes, 0)
    const matches = companions.projector.filter((p) => p.matches)
    const chosen = matches.find((p) => p.name === model.projectorName)
    if (model.projectorName && !chosen && model.attachProjector)
      throw Error('所选视觉投影器已移走或维度不匹配，请重新选择')
    const paired = matches.filter((p) => p.paired)
    const available = chosen || (paired.length === 1 ? paired[0] : null)
    if (!available && matches.length)
      companions.problems.push('无法确定配套的视觉投影器，请手动选择。也可先使用纯文本。')
    const proj = (model.attachProjector ?? cfg.attachProjector) ? available : null
    const hw = budget ?? (await hardware())
    const tandemOK =
      isTandemModel(info, model) && hw.backend === 'cuda' && hw.tandem !== false && !hw.custom
    const key = engines ? signature(info, model, hw, cfg, engines, proj, companions.shards) : null
    const choose = (m) => {
      const actual = { ...m }
      if (hw.error) throw Error(hw.error)
      if (m.engine === 'tandem' && (!tandemOK || !engines?.exe('tandem')))
        throw Error('请在「引擎」页安装 tandem.cpp，并选择支持的 MoE 模型和 CUDA 显卡')
      if (!m.engine || m.engine === 'auto') actual.engine = 'llama'
      const estimate = (spec) => {
        const ceiling = spec.validations?.length
          ? verified?.(spec, hw, spec.engine, Infinity)?.ceiling
          : undefined
        return recommend(info, hw, cfg, spec, proj, ceiling)
      }
      let p = estimate(actual)
      if (
        (!p.contextSize || !engines?.exe()) &&
        tandemOK &&
        (!m.engine || m.engine === 'auto') &&
        engines?.exe('tandem')
      )
        p = estimate({ ...m, engine: 'tandem' })
      return p
    }
    const mode = model.mode || 'manual'
    const report = model.bench
    let plan, selected
    if (mode !== 'manual' && report && key && report.key === key) {
      const valid = []
      for (const row of report.rows) {
        if (
          !row.ok ||
          !row.options ||
          !engines.exe(row.options.engine) ||
          (row.options.engine === 'tandem' && !tandemOK)
        )
          continue
        if (model.contextSize != null && row.contextSize !== model.contextSize) continue
        const trial = choose({ ...model, ...row.options, contextSize: null })
        if (
          !trial.contextSize ||
          row.contextSize > trial.automaticCeiling ||
          (model.contextSize == null && !trial.candidates?.includes(row.contextSize)) ||
          trial.speculative !== row.options.speculative
        )
          continue
        valid.push(row)
      }
      selected = best(valid, mode)
      if (selected) {
        plan = choose({ ...model, ...selected.options, contextSize: selected.contextSize })
        plan.candidates = [selected.contextSize]
        plan.tuned = selected.label
        plan.recommended = selected.contextSize
      }
    }
    plan ??= choose(model)
    if (model.contextSize == null && !selected && plan.contextSize && model.validations?.length) {
      const size = verified?.(model, hw, plan.engine, plan.automaticCeiling)?.size
      if (size && plan.candidates.includes(size)) {
        plan = choose({ ...model, engine: plan.engine, contextSize: size })
        plan.recommended = size
        plan.candidates = plan.candidates.filter((n) => n <= size)
        plan.verified = true
      }
    }
    if (mode !== 'manual' && !selected)
      plan.tuningNote =
        report?.key === key
          ? '当前容量下没有通过测试的配置，沿用手动参数'
          : '请先跑分，当前沿用手动参数'
    plan.manualSpeculative = !!(
      info.hasDraftHead &&
      (model.speculative ?? (plan.hybrid ? false : cfg.speculativeDecode))
    )
    plan.tandemOK = tandemOK
    plan.benchKey = key
    if (plan.hybrid && plan.speculative)
      throw Error('当前串联引擎由 tandem-server 自行管理草稿，请关闭手动 MTP')
    if (plan.kvType === 'pq2_0m' || (plan.speculative && plan.draftWindow)) {
      const caps = await engines?.inspect(plan.engine)
      if (plan.kvType === 'pq2_0m' && (!caps?.pq || (plan.speculative && !caps.draftKV)))
        throw Error('当前引擎未声明支持 PQ2_0M 缓存')
      if (plan.speculative && plan.draftWindow && !caps?.window)
        throw Error('当前引擎不支持独立草稿窗口')
    }
    plan.mmprojAvailable = available?.path ?? null
    plan.projectors = matches.map((p) => p.name)
    return { info, companions, plan, hardware: hw }
  }
  return {
    header,
    inspect,
    hardware,
    select,
    get current() {
      return latest
    },
    invalidate() {
      sampled = 0
    },
  }
}
