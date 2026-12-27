import { isAbsolute, join } from 'node:path'
import { statSync } from 'node:fs'

export const nativeId = (id) => id === 'llama' || id === 'tandem'
export const binaryServer = (id) => nativeId(id) || id === 'betelgeuse'
export const nativeBin = {
  betelgeuse: 'bel-server.exe',
  llama: 'llama-server.exe',
  tandem: 'tandem-server.exe',
}

export function nativePath(id, entry) {
  if (
    !binaryServer(id) ||
    typeof entry?.dir !== 'string' ||
    !isAbsolute(entry.dir) ||
    /^[/\\]{2}/.test(entry.dir)
  )
    return null
  try {
    const exe = join(entry.dir, nativeBin[id])
    if (
      !statSync(exe).isFile() ||
      !Array.isArray(entry.required) ||
      !entry.required.length ||
      !entry.required.every(
        (name) => /^[\w.-]+\.dll$/i.test(name) && statSync(join(entry.dir, name)).isFile(),
      )
    )
      return null
    return exe
  } catch {
    return null
  }
}

export function backend(id, gpu) {
  if (gpu.unsupportedOS) throw Error('自动安装目前支持 Windows x64')
  if (id === 'betelgeuse') {
    if (![86, 89].includes(gpu.sm))
      throw Error('当前预编译包面向 NVIDIA SM 8.6，其他架构需要专用构建')
    if (gpu.driver >= 580.65) return '13'
    if (gpu.driver >= 576.02) return '12'
    throw Error('请先更新 NVIDIA 显卡驱动至 576.02 或以上')
  }
  if (gpu.sm >= 75 && gpu.driver >= 580.65) return '13'
  if (gpu.sm >= 60 && gpu.driver >= (id === 'llama' ? 551.78 : 576.02)) return '12'
  if (id === 'llama') return 'cpu'
  throw Error('tandem.cpp 需要支持 CUDA 的 NVIDIA 显卡和 576.02 或更高版本的驱动')
}
export function nativeFiles(id, repo, r, gpu, asset) {
  const tag = r.tag_name,
    llama = id === 'llama'
  if (
    r.draft ||
    r.prerelease ||
    !(llama ? /^prism-b\d+-[a-f0-9]{7,40}$/ : /^v\d+\.\d+\.\d+$/).test(tag)
  )
    throw Error('引擎版本无效')
  const kind = backend(id, gpu)
  if (id === 'betelgeuse') {
    const name = 'betelgeuse-' + tag.slice(1) + '-windows-x86_64-cuda' + kind + '.zip'
    return {
      files: [asset(repo, r, { test: (n) => n === name })],
      version: tag + ' · CUDA ' + kind,
    }
  }
  const prefix = llama ? 'llama-' + tag + '-bin-win-' : 'tandem-' + tag + '-win-'
  const variant = kind === 'cpu' ? 'cpu' : 'cuda-' + kind
  const files = []
  const candidates = r.assets
    .filter((a) => a.name.startsWith(prefix + variant) && a.name.endsWith('-x64.zip'))
    .map((a) => a.name.slice(prefix.length, -8))
    .filter(
      (v) =>
        v === variant ||
        (kind !== 'cpu' && v.startsWith(variant + '.') && /^cuda-\d+\.\d+$/.test(v)),
    )
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  for (const v of candidates) {
    const tail = v + '-x64.zip'
    const names = [prefix + tail]
    if (kind !== 'cpu') names.push((llama ? 'cudart-llama-bin-win-' : 'cudart-' + prefix) + tail)
    if (!names.every((name) => r.assets.some((a) => a.name === name))) continue
    for (const name of names) files.push(asset(repo, r, { test: (n) => n === name }))
    return { files, version: tag + ' · ' + v.toUpperCase().replace('-', ' ') }
  }
  throw Error('没有匹配的 Windows 引擎或 CUDA 依赖包')
}
