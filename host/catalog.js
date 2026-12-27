import { fileRole, roleNames } from './model-files.js'

export function purpose(name) {
  if (/coder|code[-_.]|starcoder|编程/i.test(name)) return '编程'
  if (/vision|[-_.]vl[-_.]|multimodal|llava/i.test(name)) return '视觉'
  if (/reason|think|math|r1[-_.]/i.test(name)) return '推理'
  if (/embed|rerank/i.test(name)) return '嵌入与排序'
  return '通用'
}
export function suggestions(repo, files, hw) {
  const groups = new Map()
  for (const f of files) {
    const match = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i.exec(f.file)
    const key = match ? match[1] + '-*-of-' + match[3] : f.file
    const g = groups.get(key) || { parts: [], count: match ? +match[3] : 1 }
    g.parts.push(f)
    groups.set(key, g)
  }
  const result = []
  for (const { parts, count } of groups.values()) {
    parts.sort((a, b) => a.file.localeCompare(b.file))
    const file = parts[0].file
    const name = repo + '/' + file
    const bytes = parts.every((f) => f.bytes > 0) ? parts.reduce((n, f) => n + f.bytes, 0) : 0
    const role = fileRole(file)
    const uncertain = /(?:^|[-_. /])dflash\d*(?:[-_. /]|$)/i.test(file)
    const kind = roleNames[role] || (uncertain ? 'DFlash · 独立运行能力待确认' : purpose(name))
    const quant =
      file
        .match(/(?:^|[-.\/_])((?:I?Q|PTQ|TQ|PQ)\d[\w-]*|BF16|F16|NVFP4)(?=[.-]|$)/i)?.[1]
        ?.replace(/-\d{5}-of-\d{5}$/, '') || '量化未知'
    const addon = role !== 'chat'
    const complete =
      parts.length === count &&
      (count === 1 ||
        parts.every((p, i) =>
          p.file.endsWith(
            '-' +
              String(i + 1).padStart(5, '0') +
              '-of-' +
              String(count).padStart(5, '0') +
              '.gguf',
          ),
        ))
    const fits = bytes > 0 && bytes <= (hw?.vramMiB || 0) * 2 ** 20 * 0.8
    const reason = !complete
      ? '分片不完整'
      : addon
        ? '配套文件'
        : kind === '嵌入与排序'
          ? '非对话模型'
          : uncertain
            ? '请先核对仓库的配套要求'
            : !bytes
              ? '大小未知'
              : fits
                ? '权重占可用预算不超过 80%'
                : '超出保守预算'
    const engines = ['llama']
    if (!addon && !/bonsai|ptq1_|pq2_/i.test(name) && /qwen[_.-]?3[_.-]?[56]/i.test(name))
      engines.push('betelgeuse')
    if (/qwen[-_.]?(4|3[._]8).*?(35b|flash)|deepseek[-_.]?v4[._]1.*flash/i.test(name))
      engines.push('tandem')
    if (/qwen[._ -]?3[._-]?6.*35b|ornith.*35b/i.test(name)) engines.push('strata', 'poly')
    result.push({
      file,
      parts,
      bytes,
      kind,
      quant,
      reason,
      engines,
      deploy: complete && !addon && kind !== '嵌入与排序',
      fits: fits && complete && !addon && !uncertain && kind !== '嵌入与排序',
    })
  }
  const picks = result
    .filter((x) => x.fits)
    .sort(
      (a, b) =>
        Number(/Q[45]/i.test(b.quant)) - Number(/Q[45]/i.test(a.quant)) || b.bytes - a.bytes,
    )
  if (picks.length) picks[0].recommended = true
  return result.sort(
    (a, b) => Number(!!b.recommended) - Number(!!a.recommended) || Number(b.fits) - Number(a.fits),
  )
}
