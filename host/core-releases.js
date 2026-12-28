import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { createReadStream } from 'node:fs'
import { constants } from 'node:fs'
import { open, unlink, link, lstat, copyFile } from 'node:fs/promises'
import { receive, withSources } from './core-sources.js'
export { receive }

import { binaryServer, nativeFiles } from './native.js'
import { basaltBuild, basaltTargets } from './basalt.js'
import { chooseArchive, converter, tokenizer } from './ninfer-assets.js'
export const catalog = {
  llama: {
    name: 'llama.cpp',
    repo: 'PrismML-Eng/llama.cpp',
    models: '推荐入门 · 通用 GGUF 和 Bonsai 系列，使用 PrismML 版',
  },
  tandem: {
    name: 'tandem.cpp',
    repo: 'ewhacc/tandem.cpp',
    models: '适合部分大于显存的 MoE 模型，如 Qwen4 35B。Bonsai 请用 llama.cpp 或 NInfer。',
  },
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
    name: 'Basalt',
    models: '原生 .basalt 模型包 · 按所选显卡自动匹配 ' + basaltTargets,
  },
  betelgeuse: {
    name: 'Betelgeuse',
    repo: 'Betelgeuse-AI/Betelgeuse',
    models: '实验性 · Qwen3.5、Qwen4 GGUF 纯文本。暂不支持 Bonsai 和 Inkling。',
  },
  ninfer: {
    name: 'NInfer',
    repo: 'iamwavecut/ninfer-all',
    models: 'Bonsai 2 / 2.5 · 27B PTQ1_0 · 纯文本，首次启动自动转换，暂不支持 9B',
  },
  magnitude: {
    name: 'Magnitude',
    repo: 'magnitudedev/magnitude',
    models: '本地 GGUF · 由 Magnitude 检查格式和设备，自动选择上下文。',
  },
}
export const uv = {
  name: 'uv.zip',
  url: 'https://github.com/astral-sh/uv/releases/download/0.14.0/uv-x86_64-pc-windows-msvc.zip',
  size: 15809813,
  sha: '4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f',
}
export const ids = Object.keys(catalog)
async function json(url, signal, asset, mirror) {
  const data = []
  const n = await receive(
    url,
    AbortSignal.any([signal, AbortSignal.timeout(mirror ? 15500 : 30000)]),
    asset?.size || 12 * 1024 * 1024,
    (b) => data.push(b),
    mirror,
  )
  const buf = Buffer.concat(data)
  if (asset && (n !== asset.size || createHash('sha256').update(buf).digest('hex') !== asset.sha))
    throw Error('引擎清单校验失败')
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
    throw Error('官方未提供可校验的 Windows x64 引擎包')
  const url = 'https://github.com/' + repo + '/releases/download/' + r.tag_name + '/' + a.name
  if (a.browser_download_url !== url) throw Error('引擎包来源不匹配')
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
    throw Error('Strata 官方清单缺少匹配的 CUDA 引擎')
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
async function selectRelease(id, gpu, signal, read, repo) {
  const api = 'https://api.github.com/repos/' + repo
  const r = await read(api + '/releases/latest', signal)
  const tag = r.tag_name
  if (
    typeof tag !== 'string' ||
    (!binaryServer(id) && id !== 'ninfer' && !/^v[\d][\w.-]{1,60}$/.test(tag)) ||
    r.draft ||
    r.prerelease
  )
    throw Error('发布版本无效')
  let files,
    version = tag,
    tree
  if (binaryServer(id)) {
    const bundle = nativeFiles(id, repo, r, gpu, asset)
    files = bundle.files
    version = bundle.version
  } else if (id === 'ninfer') files = [chooseArchive(r, gpu, asset), converter, ...tokenizer]
  else if (id === 'strata') {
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
  } else if (id === 'basalt') {
    if (!basaltBuild(gpu).tag.test(tag)) throw Error('Basalt 发布版本与所选显卡不匹配')
    const file = asset(repo, r, /^basalt-v[\w.-]+-windows-x64\.zip$/)
    if (file.name !== 'basalt-' + tag + '-windows-x64.zip')
      throw Error('Basalt 安装包与发布版本不匹配')
    files = [file]
  } else throw Error('未知引擎')
  const key = createHash('sha256')
    .update(JSON.stringify([tag, files, tree]))
    .digest('hex')
  return { tag, version, key, files, tree, size: files.reduce((n, f) => n + (f.size || 0), 0) }
}
// The release key covers the tag, canonical URLs, file sizes, hashes and the
// selected PolyStrata Git blobs. A mirror alone must never choose executable bytes.
const verified = new Set([
  // Basalt v0.11.0-ampere.4, v0.11.0-ada.4 and v0.11.0 (Blackwell)
  'e03b4982944ec1d4a4d1bd3d039c2d3ec879322e94fe97150e0c6b9e03635a81',
  '71d8822907bd90ec991068197ebb7a5350dca3be1e712f841eb163487ad69861',
  '43c939fc05d603706e2233565824d38f1470f60da1a6032fd0d9a110c91fa322',
  // Betelgeuse v0.10.0, CUDA 12 and 13
  'c2829486de1a74b4be646476675b3c046d9ea1de7aca522e7be7b5d75047de22',
  '77d7036217dbfca755a0ebb45b86e2974858555989e974bca9dc902fa7bae3f2',
  // PrismML b12368 CUDA 13, CUDA 12 and CPU
  '90505bd9c69f8e78162693455f8a132ab3105e746e3ebb7698d84ad929421ae1',
  '57f72c1eeb034c848397ea1020771b8f7188a41bc3efbfc9f138f5cef0b230ac',
  'fb4d6a715e78ab2c01d93e035d922eaacf74e47f8c60b43598e27a9dd1fdee64',
  // tandem.cpp v0.7.3
  'bcc3af3c559cc5d64c0f8329d3141ffe2b70baffa88fc84224544c86d761d34d',
  'abc6e68435739ddca0e75b3fef6309602eac5338647a0b77cc53c84dcf562373',
  // Strata v0.2.35
  '30c45d349defef4183267f5182adc50c743f0b8ade67ad6df7c9718a7a08785a',
  'ad2c653ddf27d0b81791d8c1add667bf7807adda2091138c354489617c61a263',
  // PolyStrata v0.2.20-poly.16, Basalt v0.9.0-ada.2, NInfer 2026-12-20.1
  '4f812e5b7a4d81cacbc98ac0f5aea8a7f7a4bc5a4ad57b5c7c3adcaba345ce18',
  '2cb982bcbd1b65022ff99b0ef5ef5c0ff6304b5ea3519f282942b89422e6d3e1',
  '31c3ba83d23738f0e3d6284dfc63719e188cf4461d7aa1c2fd110ffe24034abe',
])

const cliOffer = {
  release: {
    version: '0.3.47',
    bytes: 170575386,
    sha256: 'e0f848582ee4c5c7b657a27c54c3ea08a79ca78bf06c6270d0af752010bcbe36',
    signature:
      'Xgcq86yO7zgP3HWSpjAhMok0DAFv+g1jeqpsBmBKFxqFNnw9btcA4hMV7iwU490OazkJ9keZMSeG8jO4okQMDg==',
  },
  download:
    'https://github.com/magnitudedev/magnitude/releases/download/%40magnitudedev/cli%400.3.47/magnitude-cli-only-windows-x64-msvc.tar.gz',
}

export function magnitudeRelease(offer) {
  const { version, bytes, sha256, signature } = offer?.release || {}
  const name = 'magnitude-cli-only-windows-x64-msvc.tar.gz'
  const url =
    'https://github.com/magnitudedev/magnitude/releases/download/%40magnitudedev/cli%40' +
    version +
    '/' +
    name
  if (
    !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version) ||
    offer.download !== url ||
    !Number.isSafeInteger(bytes) ||
    bytes < 1 ||
    bytes > 2147483648 ||
    !/^[a-f0-9]{64}$/.test(sha256) ||
    typeof signature !== 'string' ||
    Buffer.from(signature, 'base64').length !== 64
  )
    throw Error('Magnitude 官方安装信息不完整')
  return {
    tag: version,
    version,
    size: bytes,
    key: sha256,
    offer,
    files: [{ name, url, sha: sha256, size: bytes }],
  }
}
export async function release(id, gpu, signal, read, installed) {
  if (id === 'magnitude') {
    const url = 'https://magnitude.dev/api/installer?os=windows&arch=x64&package=cli-only&offer=1'
    try {
      const next = magnitudeRelease(await (read || json)(url, signal))
      if (
        next.version.localeCompare(installed?.version || cliOffer.release.version, 'en', {
          numeric: true,
        }) < 0
      )
        throw Error('在线版本早于本机版本')
      return next
    } catch (e) {
      if (installed || read || signal.aborted) throw e
      return { ...magnitudeRelease(cliOffer), pinned: true }
    }
  }
  if (!ids.includes(id)) throw Error('未知引擎')
  const repo = id === 'basalt' ? basaltBuild(gpu)?.repo : catalog[id].repo
  if (!repo) throw Error('Basalt 需要 ' + basaltTargets)
  if (read) return selectRelease(id, gpu, signal, read, repo)
  const api = 'https://api.github.com/repos/' + repo + '/releases/latest'
  return withSources(api, signal, async (mirror) => {
    const candidate = await selectRelease(
      id,
      gpu,
      signal,
      (url, s, asset) => json(url, s, asset, mirror),
      repo,
    )
    // A stale mirror must not turn a downgrade into an update.
    const current = installed?.version?.split(' ')[0]
    if (current && candidate.tag.localeCompare(current, 'en', { numeric: true }) < 0)
      throw Error('在线版本早于本机版本')
    if (mirror && !verified.has(candidate.key)) throw Error('需从官方核实新版本')
    if (!mirror) verified.add(candidate.key)
    return candidate
  })
}

export async function download(a, path, signal, progress, read = receive) {
  const active = AbortSignal.any([signal, AbortSignal.timeout(45 * 60000)])
  active.throwIfAborted()
  const partial =
    a.resumeDir && !a.source && /^[a-f0-9]{64}$/.test(a.sha)
      ? join(a.resumeDir, '.' + a.sha + '.part')
      : null
  const attempt = async (mirror, resume = true) => {
    const hash = createHash('sha256')
    const file = await open(path, 'wx')
    let size = 0,
      complete = false,
      offset = 0,
      discard = false
    try {
      try {
        const stat = partial && (await lstat(partial).catch(() => null))
        if (stat?.isFile()) {
          if (resume && stat.size > 0 && stat.size < a.size) {
            for await (const b of createReadStream(partial, {
              signal: active,
              end: stat.size - 1,
            })) {
              hash.update(b)
              await file.writeFile(b)
              size += b.length
            }
            offset = size
            await progress(size)
          }
          await unlink(partial)
        }
        await read(
          a.url,
          active,
          a.size || 256 * 1024 ** 2,
          async (b) => {
            active.throwIfAborted()
            hash.update(b)
            size += b.length
            await file.writeFile(b)
            await progress(size, b.length)
          },
          mirror,
          offset,
        )
      } finally {
        await file.close()
      }
      active.throwIfAborted()
      if (!size || (!a.source && (size !== a.size || hash.digest('hex') !== a.sha)))
        throw Error(a.name + ' 大小或 SHA-256 不匹配')
      if (a.source) {
        if (!a.verify) throw Error('缺少源文件校验')
        await a.verify(path, active)
      }
      active.throwIfAborted()
      complete = true
    } catch (err) {
      if (offset && !active.aborted && (size === offset || size === a.size)) discard = true
      else throw err
    } finally {
      if (!complete) {
        if (partial && !discard && size > 0 && size < a.size)
          await link(path, partial).catch(() =>
            copyFile(path, partial, constants.COPYFILE_EXCL).catch(() => {}),
          )
        await unlink(path)
        progress(0)
      }
    }
    if (discard) return attempt(mirror, false)
  }
  if (read !== receive) return attempt(null)
  return withSources(a.url, active, (mirror) => attempt(mirror))
}
