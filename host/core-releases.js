import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'

export const catalog = {
  strata: {
    name: 'Strata',
    repo: 'Niko1221/Strata',
    models: 'Qwen3.6 35B A3B、Ornith 1.5 35B 的 GGUF',
  },
  poly: {
    name: 'PolyStrata',
    repo: 'simplexai-labs/PolyStrata',
    models: 'Qwen3.6 35B、Ornith、Gemma 4、Inkling 2 等 GGUF',
  },
  basalt: {
    name: 'Basalt-Ada',
    repo: 'KurrynDev13/Basalt-Ada',
    models: 'Ada 显卡专用 · 原生 .basalt 模型包',
  },
}
export const uv = {
  name: 'uv.zip',
  url: 'https://github.com/astral-sh/uv/releases/download/0.14.0/uv-x86_64-pc-windows-msvc.zip',
  size: 15809813,
  sha: '4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f',
}
export const ids = Object.keys(catalog)
const allowed = new Set([
  'api.github.com',
  'github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
  'codeload.github.com',
])
export async function receive(url, signal, max, consume) {
  for (let i = 0; i < 5; i++) {
    const u = new URL(url)
    if (u.protocol !== 'https:' || u.port || u.username || u.password || !allowed.has(u.hostname))
      throw Error('非官方发布地址')
    const r = await fetch(u, {
      signal,
      redirect: 'manual',
      headers: { 'User-Agent': 'dsh-local-models-core-updater' },
    })
    if (r.status >= 300 && r.status < 400) {
      await r.body?.cancel()
      url = new URL(r.headers.get('location'), u).href
      continue
    }
    if (!r.ok || Number(r.headers.get('content-length')) > max) {
      await r.body?.cancel()
      throw Error(
        r.status === 403 || r.status === 429
          ? 'GitHub 限流，请稍后重试'
          : '下载失败或文件过大 · HTTP ' + r.status,
      )
    }
    let n = 0
    for await (const b of r.body) {
      n += b.length
      if (n > max) throw Error('超过下载大小限制')
      await consume(b)
    }
    return n
  }
  throw Error('发布地址重定向过多')
}
async function json(url, signal, asset) {
  const data = []
  const n = await receive(
    url,
    AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    asset?.size || 12 * 1024 * 1024,
    (b) => data.push(b),
  )
  const buf = Buffer.concat(data)
  if (asset && (n !== asset.size || createHash('sha256').update(buf).digest('hex') !== asset.sha))
    throw Error('内核清单校验失败')
  return JSON.parse(buf.toString())
}
export function asset(repo, r, re) {
  const a = r.assets?.find((a) => re.test(a.name))
  if (
    !a ||
    !/^[\w.-]+$/.test(a.name) ||
    !/^sha256:[a-f0-9]{64}$/.test(a.digest) ||
    !Number.isSafeInteger(a.size) ||
    a.size < 1 ||
    a.size > 1600 * 1024 ** 2
  )
    throw Error('官方未提供可校验的 Windows x64 内核包')
  const url = 'https://github.com/' + repo + '/releases/download/' + r.tag_name + '/' + a.name
  if (a.browser_download_url !== url) throw Error('内核包来源不匹配')
  return { name: a.name, url, size: a.size, sha: a.digest.slice(7) }
}
export function strataEngine(feed, gpu) {
  const variant = gpu.driver >= 580.65 && gpu.sm >= 75 ? 'cuda13' : 'cuda12'
  const e = Object.values(feed.engine.packages).find(
    (e) => e.platform === 'windows-x86_64' && e.backend === 'cuda' && e.variant === variant,
  )
  if (
    !e ||
    !/^https:\/\/github\.com\/Niko1221\/Strata\/releases\/download\/v[\w.-]+\/strata-engine-[\d.]+-windows-x86_64-cuda-cuda1[23]\.tar\.gz$/.test(
      e.url,
    ) ||
    !/^[a-f0-9]{64}$/.test(e.sha256) ||
    !Number.isSafeInteger(e.size) ||
    e.size < 1 ||
    e.size > 1600 * 1024 ** 2 ||
    !e.url.endsWith('-' + variant + '.tar.gz')
  )
    throw Error('Strata 官方清单缺少匹配的 CUDA 内核')
  if (gpu.driver < Number(e.min_driver?.nvidia))
    throw Error('需 NVIDIA 驱动 ' + e.min_driver.nvidia + ' 或更高版本')
  return {
    name: e.url.split('/').pop(),
    url: e.url,
    size: e.size,
    sha: e.sha256,
    version: e.version,
    variant,
  }
}
export async function release(id, gpu, signal, read = json) {
  if (!ids.includes(id)) throw Error('未知内核')
  const { repo } = catalog[id]
  const api = 'https://api.github.com/repos/' + repo
  const r = await read(api + '/releases/latest', signal)
  const tag = r.tag_name
  if (!/^v[\d][\w.-]{1,60}$/.test(tag) || r.draft || r.prerelease) throw Error('发布版本无效')
  let files,
    version = tag,
    tree
  if (id === 'strata') {
    const manifest = asset(repo, r, /^strata-feed\.json$/)
    const feed = await read(manifest.url, signal, manifest)
    const engine = strataEngine(feed, gpu)
    version += ' · ' + engine.version + ' ' + engine.variant.toUpperCase()
    files = [asset(repo, r, /^strata-control-[\d.]+-windows-x86_64\.zip$/), engine]
  } else if (id === 'poly') {
    const binary = asset(repo, r, /^strata-poly-windows-x64-[0-9a-f]+\.zip$/)
    const t = await read(api + '/git/trees/' + tag + '?recursive=1', signal)
    if (t.truncated) throw Error('无法验证完整服务组件')
    tree = t.tree
      .filter(
        (x) =>
          /^terminal\/(?:serve\/|strata_control\/|tools\/|strata_cli\/|[^/]+$)/.test(x.path) &&
          !/(^|\/)tests?\/|\/test_/i.test(x.path) &&
          /\.(?:py|json|jinja|txt|jinja2)$/.test(x.path) &&
          x.type === 'blob' &&
          /^100(644|755)$/.test(x.mode),
      )
      .map((x) => ({ path: x.path.slice(9), sha: x.sha }))
    if (!tree.some((f) => f.path === 'serve/server.py')) throw Error('缺少推理服务组件')
    files = [
      binary,
      {
        name: 'terminal.zip',
        url: 'https://codeload.github.com/' + repo + '/zip/refs/tags/' + tag,
        source: true,
      },
    ]
  } else files = [asset(repo, r, /^basalt-v[\w.-]+-windows-x64\.zip$/)]
  const key = createHash('sha256')
    .update(JSON.stringify([tag, files, tree]))
    .digest('hex')
  return { tag, version, key, files, tree, size: files.reduce((n, f) => n + (f.size || 0), 0) }
}
export async function download(a, path, signal, progress, read = receive) {
  const hash = createHash('sha256')
  const timeout = AbortSignal.timeout(45 * 60000)
  const active = AbortSignal.any([signal, timeout])
  const file = await open(path, 'wx')
  let size = 0
  try {
    await read(a.url, active, a.size || 256 * 1024 ** 2, async (b) => {
      active.throwIfAborted()
      hash.update(b)
      size += b.length
      await file.writeFile(b)
      progress(size)
    })
  } finally {
    await file.close()
  }
  if (!size || (!a.source && (size !== a.size || hash.digest('hex') !== a.sha)))
    throw Error(a.name + ' 大小或 SHA-256 不匹配')
}
