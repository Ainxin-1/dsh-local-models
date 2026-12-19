import { createHash } from 'node:crypto'
import { dirname, basename, join } from 'node:path'
import { readdir, stat } from 'node:fs/promises'
import { readGguf, kvBytesPerToken } from '../gguf.js'
import { detectHardware, isModelFile } from './system.js'

const MiB = 1024 ** 2
const tiers = [
  1024, 2048, 4096, 8192, 16384, 32768, 49152, 65536, 98304, 131072, 262144, 524288, 1048576,
]

export function recommend(info, hardware, cfg, model, projector) {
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
  const room = (budget - reserve) * MiB - weights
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
  const wantDraft = !!((model.speculative ?? cfg.speculativeDecode) && info.hasDraftHead)
  const useDraft = wantDraft && cap >= 512
  const limit = useDraft ? cap : max
  const gpuLayers = cfg.backend === 'cpu' ? 0 : (cfg.gpuLayers ?? info.layerCount + 1)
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
        cfg.speculativeDrafts,
        cfg.device,
        cfg.serverExe,
        cfg.extraArgs,
        hardware.backend,
        hardware.uuid ?? hardware.name,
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
  const ceiling = Math.min(limit, ...failed.map((r) => r.size - 1))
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
    kvBytesPerToken: kv,
    hasDraftHead: info.hasDraftHead,
    speculative,
    speculativeCap: info.hasDraftHead ? Math.max(0, cap) : null,
    speculativeContext: speculative ? size : null,
    weightsBytes: weights,
    budgetMiB: budget,
    reserveMiB: reserve,
    estimatedVramBytes: weights + size * kv,
    fitsEntirely: size <= max,
    warnings,
  }
}

export function createPlanner(cfg) {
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
  let sampled = 0,
    pending
  function hardware(refresh = false, maxAge = 10000) {
    if (!pending || Date.now() - sampled > maxAge || refresh) {
      sampled = Date.now()
      pending = detectHardware(cfg.backend === 'cpu').then((h) => ({
        ...h,
        vramMiB: cfg.vramOverrideMiB > 0 ? Number(cfg.vramOverrideMiB) : h.vramMiB,
      }))
    }
    return pending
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

    /**
     * How many leading characters two filenames share.
     *
     * The embedding-width check cannot tell two projectors apart when both map
     * into the same hidden size — which is exactly what happens when a model
     * and its successor ship side by side (`…-2-27B-mmproj` against
     * `…-2.5-27B-mmproj`). Picking the alphabetically first attached the
     * previous generation's projector to the new weights: it loaded without
     * complaint and quietly used the older vision tower.
     */
    const nameAffinity = (a, b) => {
      const n = Math.min(a.length, b.length)
      let i = 0
      while (i < n && a[i].toLowerCase() === b[i].toLowerCase()) i += 1
      return i
    }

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
          // Ranked later: a projector whose filename tracks the model's own is
          // the one that shipped with it.
          affinity: nameAffinity(base, name),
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

    // Best first: a matching dimension beats one that does not, and among the
    // matches the closest filename wins. Callers take `projector[0]`, so the
    // ordering is what decides which tower gets attached.
    projector.sort((x, y) => {
      if (x.matches !== y.matches) return x.matches ? -1 : 1
      if (y.affinity !== x.affinity) return y.affinity - x.affinity
      return x.name.length - y.name.length
    })

    return { projector, shards, adapters, problems, shardsComplete }
  }

  /** Escape a literal string for use inside a RegExp. */
  const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  async function inspect(model, budget) {
    const { path } = model
    if (typeof path !== 'string' || !isModelFile(path)) throw Error('请选择 .gguf 文件')
    const info = { ...(await header(path)) }
    if (info.error) throw Error(info.error)
    if (info.role !== 'chat') throw Error('请选择主模型，视觉投影器、适配器和嵌入模型不能单独聊天')
    if (info.splitIndex > 0) throw Error('请从第一片文件添加模型')
    const companions = await companionFiles(path, info)
    if (!companions.shardsComplete) throw Error(companions.problems.join(' '))
    info.sizeBytes += companions.shards.reduce((n, item) => n + item.sizeBytes, 0)
    const available = companions.projector.find((p) => p.matches)
    const proj = (model.attachProjector ?? cfg.attachProjector) ? available : null
    const hw = budget ?? (await hardware())
    const plan = recommend(info, hw, cfg, model, proj)
    plan.mmprojAvailable = available?.path ?? null
    return { info, companions, plan, hardware: hw }
  }
  return {
    inspect,
    hardware,
    invalidate() {
      sampled = 0
    },
  }
}
