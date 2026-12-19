import { join, basename, dirname } from 'node:path'
import { mkdir, stat, rename, unlink } from 'node:fs/promises'
import { createWriteStream, createReadStream, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { readGguf } from '../gguf.js'
import { downloadDirectory } from './download-directory.js'

function mirrorUrls(repo, file) {
  const urls = []
  const endpoint = (process.env.HF_ENDPOINT ?? '').trim().replace(/\/+$/, '')
  const repoPath = String(repo).split('/').map(encodeURIComponent).join('/')
  const filePath = String(file).split('/').map(encodeURIComponent).join('/')
  if (endpoint) urls.push(`${endpoint}/${repoPath}/resolve/main/${filePath}`)
  urls.push(`https://hf-mirror.com/${repoPath}/resolve/main/${filePath}`)
  urls.push(`https://modelscope.cn/models/${repoPath}/resolve/master/${filePath}`)
  urls.push(`https://huggingface.co/${repoPath}/resolve/main/${filePath}`)
  return [...new Set(urls)]
}

/**
 * Bases for the Hugging Face **API** (browse/search), mirror-first.
 *
 * The mirrors proxy /api as well as /resolve, so the same search works from a
 * network that cannot reach huggingface.co. Order matches mirrorUrls().
 */
function hfApiBases() {
  const bases = []
  const endpoint = (process.env.HF_ENDPOINT ?? '').trim().replace(/\/+$/, '')
  if (endpoint) bases.push(endpoint)
  bases.push('https://hf-mirror.com', 'https://huggingface.co')
  return [...new Set(bases)]
}

/** Authorization header for gated repos, empty when no token is configured. */
function hfAuthHeader(cfg) {
  const token = (
    cfg.hfToken ||
    process.env.HF_TOKEN ||
    process.env.HUGGING_FACE_HUB_TOKEN ||
    ''
  ).trim()
  return token ? { authorization: `Bearer ${token}` } : {}
}

/**
 * Only the official HTTPS origin receives the configured bearer token.
 */

function downloadAuthHeader(cfg, url) {
  return new URL(url).origin === 'https://huggingface.co' ? hfAuthHeader(cfg) : {}
}
async function hfApiGet(cfg, path, timeoutMs = 20000) {
  let lastError = ''
  for (const base of hfApiBases()) {
    try {
      const res = await fetch(base + path, {
        headers: { accept: 'application/json', ...downloadAuthHeader(cfg, base) },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (res.status === 401 || res.status === 403) {
        throw new Error(
          `Hugging Face 返回 ${res.status}：该仓库需要访问令牌，请在插件配置里填 hfToken（或设置环境变量 HF_TOKEN）`,
        )
      }
      if (res.status === 404) throw new Error('Hugging Face 返回 404：找不到该仓库')
      if (!res.ok) throw new Error(`Hugging Face 返回 HTTP ${res.status}`)
      return await res.json()
    } catch (error) {
      lastError = String(error?.message ?? error)
    }
  }
  throw new Error(lastError || 'Hugging Face API 请求失败')
}

const validRepo = (repo) => typeof repo === 'string' && /^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo)
function validateFile(file) {
  if (
    typeof file !== 'string' ||
    !file ||
    !file.toLowerCase().endsWith('.gguf') ||
    file
      .split('/')
      .some(
        (s) =>
          !s ||
          /[\\:*?"<>|\x00-\x1f]|[. ]$/.test(s) ||
          /^(con|aux|nul|prn|com\d|lpt\d)(\.|$)/i.test(s),
      )
  )
    throw Error('无效的 GGUF 文件名')
}

async function transfer(url, part, job, cfg) {
  const signal = job.controller.signal
  let offset = (await stat(part).catch(() => null))?.size ?? 0
  if (job.total && offset === job.total) return
  if (job.total && offset > job.total) offset = 0
  const headers = { ...downloadAuthHeader(cfg, url), 'accept-encoding': 'identity' }
  if (offset) headers.range = 'bytes=' + offset + '-'
  const timeout = new AbortController()
  const idle = setTimeout(() => timeout.abort(), 60000)
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.any([signal, timeout.signal]) })
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(res.headers.get('content-range') ?? '')
    if (
      res.status === 206 &&
      (!range ||
        +range[1] !== offset ||
        +range[2] + 1 !== +range[3] ||
        (job.total && job.total !== +range[3]))
    ) {
      await res.body?.cancel()
      throw Error('断点范围无效')
    }
    if (res.status !== 206 && res.status !== 200) {
      await res.body?.cancel()
      if (res.status === 416 && !job.total) await unlink(part).catch(() => {})
      throw Error('HTTP ' + res.status)
    }
    if (res.status === 200) offset = 0
    job.received = offset
    if (!job.total)
      job.total = res.status === 206 ? +range[3] : Number(res.headers.get('content-length')) || 0
    await pipeline(
      res.body,
      async function* (source) {
        for await (const chunk of source) {
          idle.refresh()
          job.received += chunk.length
          if (job.total && job.received > job.total) throw Error('下载超过预期大小')
          yield chunk
        }
      },
      createWriteStream(part, { flags: offset ? 'a' : 'w' }),
      { signal },
    )
    if (job.total && job.received !== job.total) throw Error('下载不完整')
  } finally {
    clearTimeout(idle)
  }
}

export function createMarket(cfg, storeDir, dispatch) {
  const downloads = new Map()
  const destination = downloadDirectory(storeDir)
  const hfSearch = async (args) => {
    const query = String(args.query ?? '').trim()
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50)
    const sorts = ['downloads', 'likes', 'lastModified', 'trendingScore']
    const sort = sorts.includes(args.sort) ? args.sort : 'downloads'
    const params = new URLSearchParams({
      limit: String(limit),
      sort,
      direction: '-1',
      filter: 'gguf',
    })
    if (query) params.set('search', query)
    if (args.author) params.set('author', String(args.author))
    const payload = await hfApiGet(cfg, `/api/models?${params.toString()}`)
    const results = (Array.isArray(payload) ? payload : []).map((item) => ({
      repo: item.id,
      downloads: item.downloads ?? 0,
      likes: item.likes ?? 0,
      pipeline: item.pipeline_tag ?? '',
      updated: item.lastModified ?? '',
    }))
    return { ok: true, query, sort, results }
  }

  /** GGUF files inside one repository, with the byte size the API reports. */
  const hfFiles = async (args) => {
    const repo = String(args.repo ?? '').trim()
    if (!validRepo(repo)) return { ok: false, error: '仓库格式应为 owner/name' }
    const data = await hfApiGet(cfg, `/api/models/${repo}?blobs=true`)
    const files = (data.siblings ?? [])
      .filter((sibling) => /\.gguf$/i.test(sibling.rfilename ?? ''))
      .map((sibling) => ({
        file: sibling.rfilename,
        bytes: sibling.size ?? 0,
        sha256: sibling.lfs?.sha256,
      }))
      .sort((a, b) => a.file.localeCompare(b.file))
    return {
      ok: true,
      repo: data.id ?? repo,
      gated: Boolean(data.gated) || data.gated === 'auto' || data.gated === 'manual',
      isPrivate: Boolean(data.private),
      files,
    }
  }

  function snapshot() {
    return {
      ...destination.info(),
      jobs: [...downloads.values()].map(({ controller, ...job }) => job),
    }
  }
  async function run(job, target) {
    const part = target + '.part'
    const { repo, file, sha256, controller } = job
    const signal = controller.signal
    await mkdir(dirname(target), { recursive: true })
    let error
    for (const url of mirrorUrls(repo, file)) {
      signal.throwIfAborted()
      job.source = new URL(url).hostname
      try {
        await transfer(url, part, job, cfg)
        signal.throwIfAborted()
        if (sha256) {
          const hash = createHash('sha256')
          for await (const chunk of createReadStream(part, { signal })) hash.update(chunk)
          if (hash.digest('hex') !== sha256) {
            await unlink(part)
            throw Error('SHA-256 校验不通过')
          }
        }
        const info = await readGguf(part)
        if (info.error) {
          await unlink(part)
          throw Error(info.error)
        }
        signal.throwIfAborted()
        if (existsSync(target)) throw Error('同名文件已存在')
        await rename(part, target)
        job.received = info.sizeBytes
        job.state = 'registering'
        const first =
          info.splitCount > 1 ? target.replace(/-\d{5}-of-(\d{5}\.gguf)$/i, '-00001-of-$1') : target
        if (info.role === 'chat' && existsSync(first)) {
          try {
            const r = await dispatch({ op: 'add', path: first })
            if (r.ok && info.splitCount > 1) {
              for (const j of downloads.values()) if (j.target === first) j.error = ''
            }
            job.registered = r.ok
            job.error = r.warning || r.error || ''
          } catch (err) {
            job.error = '已下载，登记失败。' + err.message
          }
        }
        job.state = 'done'
        return
      } catch (err) {
        error = err
      }
    }
    throw error
  }
  function downloadEntry({ repo, file, bytes = 0, sha256 }, previous) {
    if (!validRepo(repo) || !Number.isSafeInteger(bytes) || bytes < 0)
      throw Error('仓库或文件大小无效')
    validateFile(file)
    if (sha256 && !/^[a-f0-9]{64}$/.test(sha256)) throw Error('校验码无效')
    const alias = repo + '/' + file
    const { downloadDir, directoryError } = destination.info()
    if (!previous && !downloadDir) throw Error(directoryError)
    const target = previous?.target ?? join(downloadDir, repo, file)
    if (
      [...downloads.values()].some(
        (j) =>
          ['running', 'registering'].includes(j.state) &&
          j.alias.toLowerCase() === alias.toLowerCase(),
      )
    )
      return { ok: true, already: true }
    if (existsSync(target)) throw Error('已下载到 ' + target + '，可从本地添加')
    const job = {
      alias,
      file,
      repo,
      sha256,
      total: bytes,
      state: 'running',
      received: 0,
      error: '',
      controller: new AbortController(),
      target,
    }
    downloads.set(alias, job)
    void run(job, target).catch((err) => {
      job.state = job.controller.signal.aborted ? 'cancelled' : 'error'
      job.error = job.state === 'error' ? err.message : '已取消，可继续下载'
    })
    return { ok: true, file: basename(file), total: bytes, target }
  }
  function cancel({ alias }) {
    downloads.get(alias)?.controller.abort()
    return { ok: true }
  }
  return {
    snapshot,
    market: () => ({
      ok: true,
      modelsDir: storeDir,
      mirrors: mirrorUrls('OWNER/REPO', 'FILE'),
      ...snapshot(),
    }),
    setDownloadDir: destination.save,
    hfSearch,
    hfFiles,
    downloadFile: (args) => downloadEntry(args),
    downloadResume({ alias }) {
      const job = downloads.get(alias)
      if (!job || !['cancelled', 'error'].includes(job.state)) throw Error('没有可继续的下载任务')
      return downloadEntry({ ...job, bytes: job.total }, job)
    },
    downloadCancel: cancel,
    dispose() {
      for (const job of downloads.values()) job.controller.abort()
    },
  }
}
