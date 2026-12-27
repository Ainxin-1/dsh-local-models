import { atomicWrite } from './store.js'
import { join, basename, dirname, isAbsolute } from 'node:path'
import { mkdir, stat, lstat, rename, unlink } from 'node:fs/promises'
import { createWriteStream, createReadStream, existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { readGguf } from '../gguf.js'
import { fileRole } from './model-files.js'
import { transfers, room } from './transfers.js'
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
  if (!job.sha256) offset = 0
  if (job.total && offset === job.total) return
  if (job.total && offset > job.total) offset = 0
  const headers = { ...downloadAuthHeader(cfg, url), 'accept-encoding': 'identity' }
  if (offset) headers.range = 'bytes=' + offset + '-'
  const timeout = new AbortController()
  let idle = setTimeout(() => timeout.abort(), 60000)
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
    await room(dirname(part), Math.max(0, job.total - offset))
    await pipeline(
      res.body,
      async function* (source) {
        for await (const chunk of source) {
          clearTimeout(idle)
          await cfg.transfers.pace(chunk.length, signal)
          idle = setTimeout(() => timeout.abort(), 60000)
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
  cfg = { ...cfg, transfers: cfg.transfers ?? transfers() }
  const downloads = new Map()
  const destination = downloadDirectory(storeDir)
  const manifest = join(storeDir, 'pending-downloads.json')
  let closed = false,
    persistenceError = ''
  const pending = new Map()
  function persist() {
    if (closed || persistenceError || !downloads.size) return
    try {
      const rows = [...downloads.values()]
        .filter((j) => j.state !== 'done')
        .map(({ repo, file, dir, total, verify, sha256, modelId, deviceId, downloadOnly }) => ({
          repo,
          file,
          dir,
          total,
          verify,
          sha256,
          modelId,
          deviceId,
          downloadOnly,
        }))
      atomicWrite(manifest, JSON.stringify(rows))
    } catch {
      persistenceError = '下载记录保存失败，重启后请从模型市场重新选择'
    }
  }
  try {
    if (existsSync(manifest))
      for (const j of JSON.parse(readFileSync(manifest, 'utf8'))) {
        validateFile(j.file)
        if (
          !validRepo(j.repo) ||
          typeof j.dir !== 'string' ||
          !isAbsolute(j.dir) ||
          !Number.isSafeInteger(j.total) ||
          j.total < 0
        )
          throw Error()
        const { repo, file, dir, total, sha256, verify, modelId, deviceId } = j
        const alias = repo + '/' + file,
          target = join(dir, repo, file)
        const retry = verify && modelId && existsSync(target)
        downloads.set(alias, {
          repo,
          file,
          dir,
          total,
          sha256,
          verify,
          modelId,
          deviceId,
          downloadOnly: j.downloadOnly === true,
          alias,
          target,
          received: retry ? total : 0,
          state: retry ? 'verifyFailed' : 'cancelled',
          error: retry ? '请重新验证' : '上次下载未完成，可继续',
          controller: new AbortController(),
        })
      }
  } catch {
    persistenceError = '未能读取下载记录，已保留原文件'
  }
  function waitForIdle(job) {
    job.state = 'waiting'
    job.error = '模型或引擎忙，空闲后会自动验证'
    const timer = setTimeout(() => {
      pending.delete(job)
      void verifyJob(job)
    }, 3000)
    timer.unref?.()
    pending.set(job, timer)
  }
  async function verifyJob(job) {
    if (closed) return
    job.state = 'verifying'
    job.error = ''
    try {
      if (!existsSync(job.target)) throw Error('模型文件已移动，请在已安装中验证')
      const r = await dispatch({
        op: 'compareCore',
        only: job.verify,
        modelId: job.modelId,
        contextSize: 2048,
        deviceId: job.deviceId,
        deployment: true,
      })
      if (closed) return
      if (
        r.busy ||
        (!r.ok && /请先停止模型并等待任务完成|正在执行引擎任务|正在跑分|能力检测完成/.test(r.error))
      )
        return waitForIdle(job)
      const row = r.report?.rows?.[0]
      if (!row?.ok || row.unstable) throw Error(row?.error || r.error || '未通过验证')
      const saved = await dispatch({
        op: 'setEngine',
        id: job.modelId,
        engine: job.verify,
        deviceId: job.deviceId,
      })
      if (!saved.ok || saved.warning) throw Error(saved.error || saved.warning)
      job.verified = true
      job.state = 'done'
    } catch (e) {
      job.state = 'verifyFailed'
      job.error = e.message
    } finally {
      persist()
    }
  }
  const hfSearch = async (args) => {
    const query = String(args.query ?? '').trim()
    const category = ['Instruct', 'Coder', 'Thinking', 'VL'].includes(args.purpose)
      ? args.purpose
      : ''
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50)
    const sorts = ['downloads', 'likes', 'lastModified', 'trendingScore']
    const sort = sorts.includes(args.sort) ? args.sort : 'downloads'
    const params = new URLSearchParams({
      limit: String(category && query ? 100 : limit),
      sort,
      direction: '-1',
      filter: 'gguf',
    })
    if (query || category) params.set('search', query || category)
    if (args.author) params.set('author', String(args.author))
    const payload = await hfApiGet(cfg, `/api/models?${params.toString()}`)
    const results = (Array.isArray(payload) ? payload : []).map((item) => ({
      repo: item.id,
      downloads: item.downloads ?? 0,
      likes: item.likes ?? 0,
      pipeline: item.pipeline_tag ?? '',
      updated: item.lastModified ?? '',
    }))
    const match = {
      Instruct: /instruct|chat/i,
      Coder: /coder|code[-_.]|starcoder/i,
      Thinking: /think|reason|math|r1[-_.]/i,
      VL: /vision|[-_.]vl[-_.]|multimodal|llava/i,
    }[category]
    return {
      ok: true,
      query,
      sort,
      results: match && query ? results.filter((x) => match.test(x.repo)).slice(0, limit) : results,
    }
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
      persistenceError,
      jobs: [...downloads.values()].map(({ controller, ...job }) => job),
    }
  }
  async function run(job, target) {
    const part = target + '.part'
    const { repo, file, sha256, controller } = job
    const signal = controller.signal
    await mkdir(dirname(target), { recursive: true })
    const prior = job.sha256 ? await stat(part).catch(() => null) : null
    await room(dirname(target), Math.max(0, job.total - (prior?.size || 0)))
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
        if (job.downloadOnly) {
          job.state = 'done'
          return
        }
        job.state = 'registering'
        const first =
          info.splitCount > 1 ? target.replace(/-\d{5}-of-(\d{5}\.gguf)$/i, '-00001-of-$1') : target
        const split = info.splitCount || 1
        const complete =
          split === 1 ||
          (split <= 512 &&
            /-00001-of-\d{5}\.gguf$/i.test(first) &&
            Array.from({ length: split }, (_, i) =>
              first.replace(
                /-00001-of-(\d{5}\.gguf)$/i,
                '-' + String(i + 1).padStart(5, '0') + '-of-$1',
              ),
            ).every((path) => existsSync(path)))
        if (!complete) job.error = '等待其余分片下载完成'
        if (
          complete &&
          existsSync(first) &&
          fileRole(basename(first), split > 1 ? await readGguf(first) : info) === 'chat'
        ) {
          try {
            const r = await dispatch({ op: 'add', path: first })
            if (r.ok) job.modelId = r.id
            if (r.ok && info.splitCount > 1) {
              for (const j of downloads.values())
                if (
                  j.target.replace(/-\d{5}-of-(\d{5}\.gguf)$/i, '-00001-of-$1') === first &&
                  j.error === '等待其余分片下载完成'
                )
                  j.error = ''
            }
            job.registered = r.ok
            job.error = r.warning || r.error || ''
          } catch (err) {
            job.error = '已下载，登记失败。' + err.message
          }
        }
        job.state = 'done'
        if (job.modelId && job.verify) await verifyJob(job)
        return
      } catch (err) {
        if (job.state !== 'running') {
          job.state = 'done'
          job.error = err.message
          return
        }
        error = err
      }
    }
    throw error
  }
  function downloadEntry(
    { repo, file, bytes = 0, sha256, verify, deviceId, downloadOnly },
    previous,
  ) {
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
          ['running', 'queued', 'registering', 'verifying', 'waiting'].includes(j.state) &&
          j.alias.toLowerCase() === alias.toLowerCase(),
      )
    )
      return { ok: true, already: true }
    if (existsSync(target)) throw Error('已下载到 ' + target + '，可从本地添加')
    const job = {
      alias,
      dir: previous?.dir ?? downloadDir,
      downloadOnly: downloadOnly === true,
      deviceId,
      verify,
      file,
      repo,
      sha256,
      total: bytes,
      state: cfg.transfers.snapshot().tasks.length ? 'queued' : 'running',
      received: 0,
      error: '',
      controller: new AbortController(),
      target,
    }
    downloads.set(alias, job)
    persist()
    job.controller.signal.addEventListener(
      'abort',
      () => {
        if (['running', 'queued'].includes(job.state)) {
          job.state = 'cancelled'
          job.error = '已取消，可继续下载'
        }
      },
      { once: true },
    )
    void cfg.transfers
      .use('模型', alias, job.controller.signal, () => {
        job.state = 'running'
        return run(job, target)
      })
      .catch((err) => {
        job.state = job.controller.signal.aborted ? 'cancelled' : 'error'
        job.error = job.state === 'error' ? err.message : '已取消，可继续下载'
      })
      .finally(persist)
    return { ok: true, file: basename(file), total: bytes, target }
  }
  function cancel({ alias }) {
    const job = downloads.get(alias)
    if (job && ['running', 'queued'].includes(job.state)) job.controller.abort()
    if (job?.state === 'waiting') {
      clearTimeout(pending.get(job))
      pending.delete(job)
      job.state = 'verifyFailed'
      job.error = '已暂停验证'
      persist()
    }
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
    deploy: async ({ repo, parts, engine, deviceId }) => {
      if (
        !validRepo(repo) ||
        !Array.isArray(parts) ||
        !parts.length ||
        parts.length > 512 ||
        !destination.info().downloadDir
      )
        throw Error('部署清单无效')
      const dir = destination.info().downloadDir
      const seen = new Set()
      let bytes = 0
      const missing = []
      for (const p of parts) {
        validateFile(p.file)
        if (!['chat', 'shard'].includes(fileRole(p.file))) throw Error('配套文件不能单独部署')
        if (seen.has(p.file.toLowerCase())) throw Error('部署清单中有重复文件')
        seen.add(p.file.toLowerCase())
        if (
          !Number.isSafeInteger(p.bytes) ||
          p.bytes < 0 ||
          (p.sha256 && !/^[a-f0-9]{64}$/.test(p.sha256))
        )
          throw Error('文件信息无效')
        const target = join(dir, repo, p.file)
        if (
          ['queued', 'running', 'registering', 'waiting', 'verifying'].includes(
            downloads.get(repo + '/' + p.file)?.state,
          )
        )
          throw Error('已有同名任务，请等待完成')
        if (existsSync(target)) {
          const st = await lstat(target)
          if (!p.sha256 || !st.isFile() || st.size !== p.bytes)
            throw Error('无法确认已有文件，请检查本地文件')
          const hash = createHash('sha256')
          for await (const b of createReadStream(target)) hash.update(b)
          if (hash.digest('hex') !== p.sha256) throw Error('已有分片校验不通过，原文件已保留')
          continue
        }
        const prior = p.sha256 && (await stat(target + '.part').catch(() => null))
        bytes += p.bytes - (prior && prior.size <= p.bytes ? prior.size : 0)
        missing.push(p)
      }
      if (!missing.length) throw Error('全部文件已下载，请从本地添加或在已安装中验证')
      await mkdir(dir, { recursive: true })
      await room(dir, bytes)
      if (destination.info().downloadDir !== dir) throw Error('下载目录已变化，请重新确认')
      for (const p of missing)
        downloadEntry({
          repo,
          file: p.file,
          bytes: p.bytes,
          sha256: p.sha256,
          verify: engine,
          deviceId,
        })
      return { ok: true }
    },
    downloadResume({ alias }) {
      const job = downloads.get(alias)
      if (!job || !['cancelled', 'error'].includes(job.state)) throw Error('没有可继续的下载任务')
      return downloadEntry({ ...job, bytes: job.total }, job)
    },
    retryVerification({ alias }) {
      const job = downloads.get(alias)
      if (job?.state !== 'verifyFailed' || !job.modelId || !job.verify)
        throw Error('没有可重试的验证')
      void verifyJob(job)
      return { ok: true }
    },
    downloadCancel: cancel,
    dispose() {
      persist()
      closed = true
      for (const timer of pending.values()) clearTimeout(timer)
      pending.clear()
      for (const job of downloads.values()) job.controller.abort()
    },
  }
}
