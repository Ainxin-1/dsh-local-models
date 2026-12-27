// Only public, canonical repository URLs enter this module. Never forward credentials
// or a signed redirect URL to another provider when a request fails.
const github = ['gh-proxy.com', 'gh-proxy.org']
const official = new Set([
  'magnitude.dev',
  'api.github.com',
  'github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
  'codeload.github.com',
  'huggingface.co',
  'us.aws.cdn.hf.co',
  'cas-bridge.xethub.hf.co',
])
function checked(url, mirror) {
  const u = new URL(url)
  if (
    u.protocol !== 'https:' ||
    u.port ||
    u.username ||
    u.password ||
    (!official.has(u.hostname) && u.hostname !== mirror)
  )
    throw Error('非官方发布地址')
  return u
}
function mirrors(url) {
  const u = checked(url)
  if (u.hostname === 'huggingface.co') return ['hf-mirror.com']
  if (['github.com', 'api.github.com', 'codeload.github.com'].includes(u.hostname)) return github
  return []
}
function route(url, mirror) {
  if (!mirror) return url
  if (mirror === 'hf-mirror.com')
    return url.replace('https://huggingface.co/', 'https://hf-mirror.com/')
  // Archive gateways take GitHub's public archive path, not codeload's direct URL.
  const target = url.replace(
    /^https:\/\/codeload\.github\.com\/([\w.-]+\/[\w.-]+)\/zip\/(.+)$/,
    'https://github.com/$1/archive/$2.zip',
  )
  return 'https://' + mirror + '/' + target
}

export async function withSources(url, signal, attempt) {
  for (const mirror of [...mirrors(url), null]) {
    signal.throwIfAborted()
    try {
      const result = await attempt(mirror, route(url, mirror))
      signal.throwIfAborted()
      return result
    } catch (e) {
      signal.throwIfAborted()
      if (!mirror || ['EACCES', 'EPERM', 'EEXIST', 'ENOSPC', 'EROFS', 'EIO'].includes(e.code))
        throw e
    }
  }
}

export async function receive(url, signal, max, consume, mirror = null, offset = 0) {
  checked(url)
  if (mirror !== null && !mirrors(url).includes(mirror)) throw Error('无效下载源')
  let target = route(url, mirror)
  const idle = new AbortController()
  const active = AbortSignal.any([signal, idle.signal])
  let timer
  const reset = (ms) => {
    clearTimeout(timer)
    timer = setTimeout(() => idle.abort(Error('下载超时')), ms)
    timer.unref?.()
  }
  try {
    for (let i = 0; i < 5; i++) {
      const u = checked(target, mirror)
      reset(mirror ? 12000 : 25000)
      const r = await fetch(u, {
        signal: active,
        redirect: 'manual',
        credentials: 'omit',
        headers: {
          'User-Agent': 'dsh-local-models-core-updater',
          'Accept-Encoding': 'identity',
          ...(offset ? { Range: 'bytes=' + offset + '-' } : {}),
        },
      })
      if (r.status >= 300 && r.status < 400) {
        await r.body?.cancel()
        const location = r.headers.get('location')
        if (!location) throw Error('发布地址无效')
        target = new URL(location, u).href
        continue
      }
      if (
        (offset
          ? r.status !== 206 ||
            r.headers.get('content-range') !== 'bytes ' + offset + '-' + (max - 1) + '/' + max
          : r.status !== 200) ||
        !r.body ||
        Number(r.headers.get('content-length')) > max ||
        /text\/html|application\/xhtml/i.test(r.headers.get('content-type') || '')
      ) {
        await r.body?.cancel()
        throw Error(
          r.status === 403 || r.status === 429
            ? '下载源拒绝请求或限流，请稍后重试'
            : '下载响应无效或文件过大 · HTTP ' + r.status,
        )
      }
      let n = offset
      for await (const b of r.body) {
        active.throwIfAborted()
        reset(25000)
        n += b.length
        if (n > max) throw Error('超过下载大小限制')
        clearTimeout(timer)
        await consume(b)
        reset(25000)
      }
      active.throwIfAborted()
      return n
    }
    throw Error('发布地址重定向过多')
  } finally {
    clearTimeout(timer)
  }
}
