// Betelgeuse 0.10 uses upstream GGML IDs through F8_E4M3 (43).
// PrismML PQ2 and PTQ1 tensors are incompatible even in renamed qwen35 files.
const types = new Set([
  0, 1, 2, 3, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27,
  28, 29, 30, 34, 35, 39, 40, 41, 42, 43,
])
export function compatible(m) {
  return !!(
    m &&
    !m.missing &&
    /\.gguf$/i.test(m.path) &&
    ['qwen35', 'qwen35moe', 'qwen4exp'].includes(m.architecture) &&
    !/bonsai|PTQ1_|PQ2_/i.test(m.name) &&
    Array.isArray(m.tensorTypes) &&
    m.tensorTypes.length &&
    m.tensorTypes.every((t) => types.has(t))
  )
}
export function belArgs(m, file) {
  const args = [
    '--model',
    file,
    '--alias',
    m.id,
    '--host',
    '127.0.0.1',
    '--port',
    String(m.port),
    '--ctx-size',
    String(m.launch.contextSize),
    '--parallel',
    '1',
    '--no-webui',
    '--cors-origins',
    'localhost',
    '--no-mmproj',
    '--jinja',
    '--cache-ram',
    '0',
    '--batch-size',
    '512',
    '--ubatch-size',
    '256',
    '--flash-attn',
    'on',
    '--fit',
    'on',
    '--fit-target',
    '512',
    '--no-warmup',
  ]
  if (m.launch.disableThinking)
    args.push('--reasoning', 'off', '--chat-template-kwargs', '{"enable_thinking":false}')
  if (m.architecture === 'qwen4exp') {
    args.push(
      '--load-mode',
      'none',
      '--lazy-mode',
      'on',
      '--moe-cache-mib',
      '1024',
      '--cache-type-k',
      'nvfp4',
      '--cache-type-v',
      'nvfp4',
      '--kv-host-mib',
      String(Math.max(256, Math.ceil(m.launch.contextSize / 16384) * 128)),
    )
    if (/-00001-of-00002\.gguf$/i.test(file))
      args.push('--ple', file.replace(/-00001-of-00002(\.gguf)$/i, '-00002-of-00002$1'))
  } else {
    args.push('--cache-type-k', 'q8_0', '--cache-type-v', 'q8_0')
  }
  return args
}

// Older GGUF NVFP4 quants store only block-wise scales. Supply the identity
// multiplier for each such tensor using a separate, ephemeral GGUF v3 shard.
export function scaleShard(info) {
  if (!info.nvfp4?.length) return null
  const names = info.nvfp4
  if (names.every((n) => info.scales.has(n))) return null
  if (
    info.architecture !== 'qwen35' ||
    info.splitCount > 1 ||
    !info.legacyQuant ||
    info.scales.size ||
    names.length > 4096 ||
    new Set(names).size !== names.length ||
    !names.every((n) => /^blk\.\d+\.[a-z0-9_]+\.scale$/.test(n) && n.length <= 63)
  )
    throw Error('NVFP4 缩放信息不完整，建议使用 llama.cpp')
  const head = Buffer.alloc(24)
  head.write('GGUF')
  head.writeUInt32LE(3, 4)
  head.writeBigUInt64LE(BigInt(names.length), 8)
  const desc = [head]
  const data = Buffer.alloc(32 * names.length)
  for (const [i, name] of names.entries()) {
    const t = Buffer.alloc(32 + name.length)
    t.writeBigUInt64LE(BigInt(name.length))
    t.write(name, 8)
    t.writeUInt32LE(1, 8 + name.length)
    t.writeBigUInt64LE(1n, 12 + name.length)
    // scalar F32 (type 0), 32-byte aligned
    t.writeBigUInt64LE(BigInt(i * 32), 24 + name.length)
    data.writeFloatLE(1, i * 32)
    desc.push(t)
  }
  const header = Buffer.concat(desc)
  return Buffer.concat([header, Buffer.alloc((32 - (header.length % 32)) % 32), data])
}
