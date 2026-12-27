// Filenames are hints for remote files. Local GGUF metadata takes precedence.
export function fileRole(name, info) {
  if (info?.error) return 'invalid'
  if (info?.splitIndex > 0 || /-(?!00001)\d{5}-of-\d{5}\.gguf$/i.test(name)) return 'shard'
  // https://huggingface.co/prism-ml/Ternary-Bonsai-2-9B-gguf#files
  // The DFlash2 drafter is separate. The PQ2_0-MTP pack contains a full model.
  if (/(?:^|[/\\])Ternary-Bonsai-2-9B-DFlash2-Q8_0\.gguf$/i.test(name)) return 'draft'
  if (info?.role) return info.role
  if (/mmproj|projector/i.test(name)) return 'projector'
  if (/(?:^|[-_. /])(?:lora|adapter)(?:[-_. /]|$)/i.test(name)) return 'adapter'
  if (/embed|rerank/i.test(name)) return 'embedding'
  return 'chat'
}

export const roleNames = {
  draft: 'DFlash2 草稿模型，需搭配主模型',
  projector: '视觉投影器',
  adapter: '适配器',
  embedding: '嵌入或排序模型',
  shard: '后续分片，请从首片添加',
  invalid: '无法读取模型头',
}

function parts(fileName) {
  const stem = fileName.replace(/\.(gguf|basalt)$/i, '').replace(/-\d{5}-of-\d{5}$/i, '')
  const plain = stem.replace(/[-_. ]mtp(?:[-_. ]Q\d[\w.]*)?$/i, '')
  const quant = plain.match(/[-_. ]((?:PTQ|IQ|TQ|PQ|Q)\d[\w.]*|NVFP4|MXFP4|BF16|F16|F32)$/i)
  const base =
    plain
      .slice(0, quant?.index)
      .replace(/^ternary[-_ ]+(?=bonsai\b)/i, '')
      .replace(/[-_ ]+(?:uncensored|abliterated)(?:[-_ ]+v[\d.]+)?$/i, '')
      .replace(/[-_ ]+/g, ' ')
      .trim() || stem
  return { base, quant: quant?.[1] }
}

export function menuName(fileName) {
  const { base, quant } = parts(fileName)
  const family = base.match(/^(.+?\b\d+(?:\.\d+)?[BM](?: A\d+B)?)(?: |$)/i)?.[1]
  const short = Array.from(base.length > 22 && family ? family : base)
  return {
    name: short.length > 22 ? short.slice(0, 21).join('').trimEnd() + '…' : short.join(''),
    quant,
  }
}

// Match whole model/version tokens before shortening the display name. A
// shared filename prefix alone cannot distinguish Bonsai 2 from Bonsai 2.5.
export function projectorMatch(main, name, onlyMain) {
  const key = parts(name)
    .base.replace(/\b(?:mmproj|projector)\b/gi, ' ')
    .trim()
    .replace(/^ternary +(?=bonsai\b)/i, '')
    .toLowerCase()
  if (!key) return onlyMain
  const model = parts(main).base.toLowerCase()
  return model === key || (model.startsWith(key + ' ') && /\d+(?:\.\d+)?b\b/.test(key))
}
