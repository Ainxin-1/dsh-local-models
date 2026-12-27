/**
 * Minimal GGUF header reader.
 *
 * Only the metadata block is read — never the tensor data — so inspecting a
 * 6 GB file costs a few hundred milliseconds.
 *
 * Field names matter more than they look:
 *   - `attention.key_length` is the real head dimension. Deriving it from
 *     `embedding_length / head_count` is a known trap: it yields 213.3 on a
 *     model whose true value is 256.
 *   - a hybrid model's KV cache lives only in the layers named by
 *     `full_attention_interval`, so `block_count` overstates it (64 vs 16 here).
 */

import { open } from 'node:fs/promises'

/** GGUF value type tags. */
const T = {
  UINT8: 0,
  INT8: 1,
  UINT16: 2,
  INT16: 3,
  UINT32: 4,
  INT32: 5,
  FLOAT32: 6,
  BOOL: 7,
  STRING: 8,
  ARRAY: 9,
  UINT64: 10,
  INT64: 11,
  FLOAT64: 12,
}

/** Architectures that are projectors rather than chat models. */
const PROJECTOR_ARCHS = new Set(['clip', 'mtmd', 'mmproj'])

/** Architectures that are embedding models rather than chat models. */
const EMBEDDING_ARCHS = new Set(['bert', 'nomic-bert', 'jina-bert-v2'])

/** Largest metadata string we will accept; guards against a corrupt length. */

const LIMIT = 128 * 1024 * 1024
const MORE = Symbol('need more header bytes')
const widths = [1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8]

// Parse in memory. Large tokenizer tables can contain hundreds of thousands
// of strings. Skip their payload without allocating strings or promises.
class Reader {
  constructor(buf) {
    this.buf = buf
    this.pos = 0
  }
  take(n) {
    const pos = this.pos
    if (!Number.isSafeInteger(n) || n < 0 || pos + n > LIMIT) throw Error('GGUF 文件头超出安全上限')
    if (pos + n > this.buf.length) throw MORE
    this.pos += n
    return pos
  }
  uint32() {
    return this.buf.readUInt32LE(this.take(4))
  }
  u64() {
    return Number(this.buf.readBigUInt64LE(this.take(8)))
  }
  string() {
    const n = this.u64()
    return this.buf.toString('utf8', this.take(n), this.pos)
  }
  value(type) {
    if (type === T.STRING) return this.string()
    if (type === T.ARRAY) {
      const elt = this.uint32(),
        count = this.u64()
      if (count > 8000000 || elt === T.ARRAY || elt >= widths.length) throw Error('GGUF 数组无效')
      let max = null
      if (elt === T.STRING) {
        for (let i = 0; i < count; i++) this.take(this.u64())
      } else if (count > 65536) this.take(count * widths[elt])
      else
        for (let i = 0; i < count; i++) {
          const v = this.value(elt)
          if (Number.isFinite(v) && (max === null || v > max)) max = v
        }
      return { kind: 'array', count, max }
    }
    if (type >= widths.length) throw Error('未知 GGUF 类型 ' + type)
    const at = this.take(widths[type])
    switch (type) {
      case T.BOOL:
        return !!this.buf[at]
      case T.FLOAT32:
        return this.buf.readFloatLE(at)
      case T.FLOAT64:
        return this.buf.readDoubleLE(at)
      case T.INT64:
        return Number(this.buf.readBigInt64LE(at))
      case T.UINT64:
        return Number(this.buf.readBigUInt64LE(at))
      default:
        return type % 2
          ? this.buf.readIntLE(at, widths[type])
          : this.buf.readUIntLE(at, widths[type])
    }
  }
}
function pick(meta, ...keys) {
  for (const key of keys) {
    if (meta[key] !== undefined) return meta[key]
  }
  return undefined
}

/** Read a numeric scalar, or the largest value of a per-layer numeric array. */
function pickNumber(meta, ...keys) {
  const value = pick(meta, ...keys)
  if (typeof value === 'number') return value
  if (value && typeof value === 'object' && value.kind === 'array' && Number.isFinite(value.max)) {
    return value.max
  }
  return null
}

/**
 * Classify a GGUF file by what it can do.
 * @param {string} arch - `general.architecture`.
 * @returns {'projector'|'embedding'|'chat'}
 */
export function classify(arch) {
  if (PROJECTOR_ARCHS.has(arch)) return 'projector'
  if (EMBEDDING_ARCHS.has(arch)) return 'embedding'
  return 'chat'
}

/**
 * Read and summarize one GGUF file.
 *
 * @param {string} path - Absolute file path.
 * @returns {Promise<object>} a summary, or `{ path, error }` so one bad file
 *   reports a message instead of aborting a directory scan.
 */

export async function readGguf(path, { includeScales = false } = {}) {
  const started = performance.now()
  let fh
  try {
    fh = await open(path, 'r')
    const info = await fh.stat()
    if (!info.isFile()) throw Error('请选择文件')
    let buf = Buffer.alloc(0)
    for (;;) {
      const len = Math.min(info.size, LIMIT, Math.max(256 * 1024, buf.length * 4))
      if (len <= buf.length) throw Error('GGUF 文件头不完整或超出 128 MiB')
      const next = Buffer.allocUnsafe(len)
      buf.copy(next)
      let at = buf.length
      while (at < len) {
        const { bytesRead } = await fh.read(next, at, len - at, at)
        if (!bytesRead) throw Error('文件读取中断')
        at += bytesRead
      }
      buf = next
      try {
        return parse(new Reader(buf), path, info, started, includeScales)
      } catch (err) {
        if (err !== MORE) throw err
      }
    }
  } catch (err) {
    return { path, error: err.message }
  } finally {
    await fh?.close().catch(() => {})
  }
}
function parse(r, path, info, started, includeScales) {
  if (r.uint32() !== 0x46554747) throw Error('不是 GGUF 文件')
  const version = r.uint32()
  if (version !== 2 && version !== 3) throw Error('不支持 GGUF v' + version)
  const tensorCount = r.u64(),
    kvCount = r.u64()
  if (kvCount > 100000 || tensorCount > 1000000) throw Error('GGUF 数据项数量异常')
  const meta = Object.create(null)
  for (let i = 0; i < kvCount; i++) {
    const key = r.string()
    meta[key] = r.value(r.uint32())
  }
  if (typeof meta['general.architecture'] !== 'string' && !(meta['split.no'] > 0))
    throw Error('缺少模型架构')
  const arch = meta['general.architecture'] ?? 'unknown'
  const layerCount = pick(meta, `${arch}.block_count`)
  const headCount = pickNumber(meta, `${arch}.attention.head_count`)
  const kvHeadsRaw = pick(meta, `${arch}.attention.head_count_kv`)
  const keyLength = pickNumber(meta, `${arch}.attention.key_length`)
  const valueLength = pickNumber(meta, `${arch}.attention.value_length`)
  const interval = pick(meta, `${arch}.full_attention_interval`)
  const experts = pick(meta, `${arch}.expert_count`)

  let kvHeadCount = kvHeadsRaw ?? headCount
  if (kvHeadCount && typeof kvHeadCount === 'object' && kvHeadCount.kind === 'array') {
    // Per-layer values: the largest keeps the estimate on the safe side.
    kvHeadCount = Number.isFinite(kvHeadCount.max) ? kvHeadCount.max : null
  }

  const kvLayerCount =
    interval && layerCount ? Math.ceil(layerCount / interval) : (layerCount ?? null)

  // A multi-token-prediction draft head lives in a block of its own and shows
  // up as `blk.<N>.nextn.*` (DeepSeek naming, what PrismML ships) or
  // `blk.<N>.mtp.*`. Only a file that has one can use speculative decoding —
  // enabling it on a plain model measured 5x slower, so the flag is gated on
  // this rather than applied to every model.
  //
  // Reading the tensor table costs names plus 32 bytes each; a 866-tensor file
  // is tens of milliseconds, against the ~400 ms the tensors themselves take.
  const tensorTypes = new Set()
  const nvfp4 = [],
    scales = new Set()
  let hasDraftHead = false
  let draftHeadBlock = null
  for (let i = 0; i < tensorCount; i += 1) {
    const name = r.string()
    const dims = r.uint32()
    if (dims > 4) throw new Error('张量维度异常')
    for (let d = 0; d < dims; d += 1) r.u64()
    const type = r.uint32()
    tensorTypes.add(type)
    if (includeScales) {
      if (type === 40 && name.endsWith('.weight')) nvfp4.push(name.slice(0, -7) + '.scale')
      if (name.endsWith('.scale')) scales.add(name)
    }
    r.u64() // offset within the data section
    if (!hasDraftHead) {
      const match = /^blk\.(\d+)\.(?:nextn|mtp)\./.exec(name)
      if (match) {
        hasDraftHead = true
        draftHeadBlock = Number(match[1])
      }
    }
  }

  return {
    path,
    ok: true,
    sizeBytes: info.size,
    version,
    tensorCount,
    tensorTypes: [...tensorTypes],
    ...(includeScales
      ? {
          nvfp4,
          scales,
          legacyQuant:
            meta['general.file_type'] === 15 &&
            meta['general.quantization_version'] === 2 &&
            meta['quantize.imatrix.entries_count'] > 0,
        }
      : {}),
    metadataCount: kvCount,
    architecture: arch,
    role: meta['general.type'] === 'adapter' ? 'adapter' : classify(arch),
    name: meta['general.name'] ?? null,
    layerCount: layerCount ?? null,
    kvLayerCount,
    kvStride: interval ?? null,
    // The extra block holding the draft head. Its presence means
    // `--n-gpu-layers` needs one more than `block_count`.
    hasDraftHead,
    draftHeadBlock,
    headCount: headCount ?? null,
    kvHeadCount: kvHeadCount ?? null,
    keyLength:
      keyLength ??
      (headCount && Number.isInteger(meta[`${arch}.embedding_length`] / headCount)
        ? meta[`${arch}.embedding_length`] / headCount
        : null),
    valueLength: valueLength ?? null,
    contextTrain: pick(meta, `${arch}.context_length`) ?? null,
    embeddingLength: pick(meta, `${arch}.embedding_length`) ?? null,
    isMoE: typeof experts === 'number' && experts > 0,
    splitCount: pick(meta, 'split.count') ?? null,
    splitIndex: pick(meta, 'split.no') ?? null,
    fileType: pick(meta, 'general.file_type') ?? null,
    parseMs: Math.round(performance.now() - started),
  }
}

/**
 * Estimate KV cache bytes per token.
 *
 * @param {object} info - a `readGguf` result.
 * @param {'f16'|'q8_0'|'q4_0'|'pq2_0m'} kvType
 * @returns {number|null} bytes per token, or null when fields are missing.
 */
export function kvBytesPerToken(info, kvType) {
  const perElement = { pq2_0m: 36 / 128, f16: 2, q8_0: 1.0625, q4_0: 0.5625 }[kvType]
  if (!perElement) return null
  const { kvLayerCount, kvHeadCount, keyLength, valueLength } = info
  if (!kvLayerCount || !kvHeadCount || !keyLength) return null
  // K and V are separate caches; an absent value_length mirrors key_length.
  const width = keyLength + (valueLength ?? keyLength)
  return kvLayerCount * kvHeadCount * width * perElement
}
