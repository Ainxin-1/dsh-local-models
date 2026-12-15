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
  UINT8: 0, INT8: 1, UINT16: 2, INT16: 3,
  UINT32: 4, INT32: 5, FLOAT32: 6, BOOL: 7,
  STRING: 8, ARRAY: 9, UINT64: 10, INT64: 11, FLOAT64: 12,
}

/** Architectures that are projectors rather than chat models. */
const PROJECTOR_ARCHS = new Set(['clip', 'mtmd', 'mmproj'])

/** Architectures that are embedding models rather than chat models. */
const EMBEDDING_ARCHS = new Set(['bert', 'nomic-bert', 'jina-bert-v2'])

/** Largest metadata string we will accept; guards against a corrupt length. */
const MAX_STRING = 64 * 1024 * 1024

/**
 * Buffered reader over a file handle.
 *
 * The tokenizer table holds hundreds of thousands of short strings, so reading
 * each one with its own syscall takes tens of seconds. This reads in large
 * chunks instead and parses from memory.
 */
class Reader {
  constructor(fh, chunkSize = 8 * 1024 * 1024) {
    this.fh = fh
    this.chunkSize = chunkSize
    this.buf = Buffer.alloc(0)
    this.pos = 0
    this.eof = false
  }

  /** Guarantee at least `n` bytes are buffered ahead of `pos`. */
  async ensure(n) {
    if (this.pos + n <= this.buf.length) return
    // Keep the unconsumed tail, then read until it is long enough.
    let tail = this.buf.subarray(this.pos)
    this.pos = 0
    while (tail.length < n) {
      const want = Math.max(this.chunkSize, n - tail.length)
      const chunk = Buffer.allocUnsafe(want)
      const { bytesRead } = await this.fh.read(chunk, 0, want, null)
      if (bytesRead === 0) {
        this.eof = true
        break
      }
      tail = tail.length === 0 ? chunk.subarray(0, bytesRead) : Buffer.concat([tail, chunk.subarray(0, bytesRead)])
    }
    if (tail.length < n) throw new Error('unexpected end of file')
    this.buf = tail
  }

  async uint8() {
    await this.ensure(1)
    return this.buf[this.pos++]
  }

  async int8() {
    await this.ensure(1)
    return this.buf.readInt8(this.pos++)
  }

  async uint32() {
    await this.ensure(4)
    const v = this.buf.readUInt32LE(this.pos)
    this.pos += 4
    return v
  }

  async int32() {
    await this.ensure(4)
    const v = this.buf.readInt32LE(this.pos)
    this.pos += 4
    return v
  }

  async u64() {
    await this.ensure(8)
    const v = Number(this.buf.readBigUInt64LE(this.pos))
    this.pos += 8
    return v
  }

  async bytes(n) {
    await this.ensure(n)
    const out = this.buf.subarray(this.pos, this.pos + n)
    this.pos += n
    return out
  }

  async string() {
    const len = await this.u64()
    if (len < 0 || len > MAX_STRING) throw new Error(`implausible string length ${len}`)
    return (await this.bytes(len)).toString('utf8')
  }
}

/**
 * Read one metadata value.
 *
 * Arrays report their length and only a short head: the caller needs scalars
 * and small vectors, never a 250k-entry vocabulary.
 */
async function readValue(r, type) {
  switch (type) {
    case T.UINT8: return r.uint8()
    case T.INT8: return r.int8()
    case T.UINT16: { const b = await r.bytes(2); return b.readUInt16LE(0) }
    case T.INT16: { const b = await r.bytes(2); return b.readInt16LE(0) }
    case T.UINT32: return r.uint32()
    case T.INT32: return r.int32()
    case T.FLOAT32: { const b = await r.bytes(4); return b.readFloatLE(0) }
    case T.BOOL: return (await r.uint8()) !== 0
    case T.UINT64: return r.u64()
    case T.INT64: { const b = await r.bytes(8); return Number(b.readBigInt64LE(0)) }
    case T.FLOAT64: { const b = await r.bytes(8); return b.readDoubleLE(0) }
    case T.STRING: return r.string()
    case T.ARRAY: {
      const elemType = await r.uint32()
      const count = await r.u64()
      if (!Number.isFinite(count) || count < 0 || count > 1e9) {
        throw new Error(`implausible array count ${count}`)
      }
      const head = []
      let max = null
      for (let i = 0; i < count; i += 1) {
        const value = await readValue(r, elemType)
        const numeric = typeof value === 'number'
          ? value
          : value && typeof value === 'object' && value.kind === 'array'
            ? value.max
            : null
        if (Number.isFinite(numeric) && (max === null || numeric > max)) max = numeric
        // Sampling the head keeps arrays of strings cheap to skip.
        if (i < 8 && (typeof value === 'number' || typeof value === 'boolean')) {
          head.push(value)
        }
      }
      return { kind: 'array', count, head, max }
    }
    default:
      throw new Error(`unknown GGUF value type ${type}`)
  }
}

/** Return the first defined key from the candidates. */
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
  return value && typeof value === 'object' && value.kind === 'array' && value.head?.length
    ? Math.max(...value.head)
    : null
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
export async function readGguf(path) {
  let fh
  try {
    fh = await open(path, 'r')
    const info = await fh.stat()
    const r = new Reader(fh)

    const magic = await r.bytes(4)
    if (magic.toString('ascii') !== 'GGUF') {
      return { path, error: '不是 GGUF 文件（文件头不是 GGUF）' }
    }

    const version = await r.uint32()
    const tensorCount = await r.u64()
    const kvCount = await r.u64()
    if (!Number.isFinite(kvCount) || kvCount < 0 || kvCount > 1e6) {
      return { path, error: `元数据项数量异常 (${kvCount})，文件可能损坏` }
    }

    const meta = {}
    for (let i = 0; i < kvCount; i += 1) {
      const key = await r.string()
      const type = await r.uint32()
      meta[key] = await readValue(r, type)
    }

    const arch = meta['general.architecture'] ?? 'unknown'
    const layerCount = pick(meta, `${arch}.block_count`)
    const headCount = pickNumber(meta, `${arch}.attention.head_count`)
    const kvHeadsRaw = pick(meta, `${arch}.attention.head_count_kv`)
    const keyLength = pickNumber(meta, `${arch}.attention.key_length`)
    const valueLength = pickNumber(meta, `${arch}.attention.value_length`)
    const interval = pick(meta, `${arch}.full_attention_interval`)
    const experts = pick(meta, `${arch}.expert_count`)

    let kvHeadCount = kvHeadsRaw
    if (kvHeadCount && typeof kvHeadCount === 'object' && kvHeadCount.kind === 'array') {
      // Per-layer values: the largest keeps the estimate on the safe side.
      kvHeadCount = Number.isFinite(kvHeadCount.max)
        ? kvHeadCount.max
        : kvHeadCount.head.length ? Math.max(...kvHeadCount.head) : null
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
    let hasDraftHead = false
    let draftHeadBlock = null
    for (let i = 0; i < tensorCount; i += 1) {
      const name = await r.string()
      const dims = await r.uint32()
      for (let d = 0; d < dims; d += 1) await r.u64()
      await r.uint32() // element type
      await r.u64() // offset within the data section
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
      metadataCount: kvCount,
      architecture: arch,
      role: classify(arch),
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
      keyLength: keyLength ?? null,
      valueLength: valueLength ?? null,
      contextTrain: pick(meta, `${arch}.context_length`) ?? null,
      embeddingLength: pick(meta, `${arch}.embedding_length`) ?? null,
      isMoE: typeof experts === 'number' && experts > 0,
      splitCount: pick(meta, 'split.count') ?? null,
      splitIndex: pick(meta, 'split.no') ?? null,
      fileType: pick(meta, 'general.file_type') ?? null,
      parseMs: null,
    }
  } catch (error) {
    return { path, error: String(error?.message ?? error) }
  } finally {
    await fh?.close().catch(() => {})
  }
}

/**
 * Estimate KV cache bytes per token.
 *
 * @param {object} info - a `readGguf` result.
 * @param {'f16'|'q8_0'|'q4_0'} kvType
 * @returns {number|null} bytes per token, or null when fields are missing.
 */
export function kvBytesPerToken(info, kvType) {
  const perElement = { f16: 2, q8_0: 1.0625, q4_0: 0.5625 }[kvType]
  if (!perElement) return null
  const { kvLayerCount, kvHeadCount, keyLength, valueLength } = info
  if (!kvLayerCount || !kvHeadCount || !keyLength) return null
  // K and V are separate caches; an absent value_length mirrors key_length.
  const width = keyLength + (valueLength ?? keyLength)
  return kvLayerCount * kvHeadCount * width * perElement
}
