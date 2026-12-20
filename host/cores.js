import { join, isAbsolute, dirname } from 'node:path'
import { readFileSync, existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, statfs } from 'node:fs/promises'
import { downloadDirectory } from './download-directory.js'
import { atomicWrite } from './store.js'
import { runQuiet } from './system.js'
import { catalog, ids, release } from './core-releases.js'
import { install, layout, cudaDir } from './core-install.js'

async function detect() {
  if (process.platform !== 'win32' || process.arch !== 'x64')
    return { error: '目前支持 Windows x64' }
  const first = (
    await runQuiet('nvidia-smi', [
      '--query-gpu=driver_version,compute_cap',
      '--format=csv,noheader',
    ])
  )
    .trim()
    .split(/\r?\n/)[0]
  const [driver, sm] = first.split(',').map(Number)
  return driver && sm
    ? { driver, sm: Math.round(sm * 10) }
    : { error: '未检测到 NVIDIA 显卡或驱动' }
}
export function unsupported(id, gpu) {
  if (gpu.error) return gpu.error
  if (id === 'basalt' && gpu.sm !== 89) return '仅支持 Ada 显卡（SM 8.9）'
  if (id === 'strata' && (gpu.sm < 60 || gpu.driver < 576.02))
    return '需要 SM 6.0 及以上显卡和 NVIDIA 576.02 以上驱动'
  if (id !== 'strata' && (gpu.driver < 580.65 || gpu.sm < 75))
    return '需要 SM 7.5 及以上显卡和 NVIDIA 580.65 以上驱动'
}
export function fitsCore(id, m) {
  if (m.missing || !m.path || m.architecture == null || /bonsai|PTQ1_/i.test(m.name)) return false
  if (id === 'strata' || id === 'poly') {
    if (m.architecture === 'qwen35moe' && /qwen[._ -]?3[._-]?6.*35b|ornith.*35b/i.test(m.name))
      return true
    if (id === 'poly')
      return [
        'gemma4',
        'glm5-next',
        'glm5next',
        'lfm2moe',
        'kolibri1',
        'clover_moe',
        'inkling2_loop',
        'inkling2',
        'flint',
      ].includes(m.architecture)
  }
  return false
}
export function coreManager(
  cfg,
  storeDir,
  { detectGPU = detect, lookup = release, setup = install } = {},
) {
  const statePath = join(storeDir, 'engine-versions.json')
  const local = () => {
    try {
      const state = JSON.parse(readFileSync(statePath, 'utf8'))
      if (!state || Array.isArray(state) || typeof state !== 'object') throw Error('bad registry')
      return state
    } catch (e) {
      if (e.code === 'ENOENT') return {}
      throw Error('无法读取内核版本记录，已阻止覆盖')
    }
  }
  const root = () => {
    if (cfg.engineDir) return isAbsolute(cfg.engineDir) ? cfg.engineDir : null
    const { downloadDir } = downloadDirectory(storeDir).info()
    return downloadDir && join(downloadDir, '.dsh-engines')
  }
  const known = {},
    errors = {},
    controller = new AbortController()
  let checking,
    at = 0,
    gpu = null,
    task = null
  function check(force = false) {
    if (checking) return checking
    if (!force && Date.now() - at < 900000) return
    checking = (async () => {
      gpu = await detectGPU()
      await Promise.all(
        ids.map(async (id) => {
          delete known[id]
          delete errors[id]
          try {
            known[id] = await lookup(id, gpu, controller.signal)
          } catch (e) {
            errors[id] =
              e.message === 'fetch failed' ? '无法连接 GitHub，请检查网络后重试' : e.message
          }
        }),
      )
      at = Date.now()
    })().finally(() => {
      checking = null
    })
    return checking
  }
  function usable(id, entry) {
    if (typeof entry?.dir !== 'string' || !isAbsolute(entry.dir) || !ids.includes(id)) return false
    const p = layout(entry.dir, id)
    return [p.exe, p.python, p.server, ...(id === 'basalt' ? [] : [p.tool])].every((x) =>
      existsSync(x),
    )
  }
  function active(id) {
    if (!ids.includes(id)) throw Error('未知内核')
    const v = local()[id]?.current
    if (!usable(id, v)) throw Error('内核未安装或文件不完整，请先安装或修复')
    return v
  }
  function snapshot(models = []) {
    let state
    try {
      state = local()
    } catch (e) {
      return { error: e.message, items: [] }
    }
    return {
      at,
      checking: !!checking,
      root: root(),
      task: task && { id: task.id, stage: task.stage, total: task.total, done: task.done },
      items: ids.map((id) => {
        const { current, previous } = state[id] || {}
        const r = known[id],
          ok = usable(id, current)
        return {
          id,
          ...catalog[id],
          current: current?.version,
          dir: current?.dir,
          ready: ok,
          previous: usable(id, previous) ? previous.version : null,
          latest: r?.version,
          key: r?.key,
          size: r?.size,
          extra: id !== 'strata' && !cudaDir(cfg),
          update: !!(r && current && r.key !== current.key),
          error: errors[id],
          blocked: gpu && unsupported(id, gpu),
          choices: models.filter((m) => fitsCore(id, m) && existsSync(m.path)).map((m) => m.id),
        }
      }),
    }
  }
  async function apply(id, key, back = false) {
    if (!ids.includes(id)) throw Error('未知内核')
    if (task || checking) throw Error('内核管理器忙，请稍候')
    const state = local()
    const { current, previous } = state[id] || {}
    if (back) {
      if (!usable(id, previous)) throw Error('未找到可回退版本')
      state[id] = { current: previous, previous: current }
      atomicWrite(statePath, JSON.stringify(state, null, 2))
      return
    }
    const r = known[id]
    if (!r || r.key !== key) throw Error('版本信息已变更，请重新检查更新')
    if (unsupported(id, gpu)) throw Error(unsupported(id, gpu))
    if (usable(id, current) && current.key === key) throw Error('当前已是最新版本')
    if (usable(id, previous) && previous.key === key) {
      state[id] = { current: previous, previous: current }
      atomicWrite(statePath, JSON.stringify(state, null, 2))
      return
    }
    const base = root()
    if (!base || !isAbsolute(base) || /^[/\\]{2}/.test(base)) throw Error('请先设置本机下载目录')
    const ac = new AbortController()
    const job = (task = {
      id,
      ac,
      signal: AbortSignal.any([controller.signal, ac.signal]),
      step(stage, total = 0) {
        this.stage = stage
        this.total = total
        this.done = 0
      },
    })
    job.step('检查磁盘空间')
    let dir,
      committed = false
    try {
      await mkdir(base, { recursive: true })
      const space = await statfs(base)
      if (space.bavail * space.bsize < r.size + 2 * 1024 ** 3)
        throw Error('安装目录可用空间不足，请额外预留 2 GiB')
      dir = await mkdtemp(join(base, id + '-'))
      const info = await setup(id, r, dir, cfg, job)
      job.signal.throwIfAborted()
      const next = { ...info, dir, key, version: r.version }
      if (!usable(id, next)) throw Error('内核安装不完整')
      if (JSON.stringify(state) !== JSON.stringify(local()))
        throw Error('安装期间版本记录已变化，请重试')
      state[id] = { current: next, previous: usable(id, current) ? current : previous }
      atomicWrite(statePath, JSON.stringify(state, null, 2))
      committed = true
    } catch (e) {
      throw Error(job.signal.aborted ? '已取消安装' : job.stage + ' · ' + e.message)
    } finally {
      if (!committed && dir && dirname(dir) === base)
        await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
      task = null
    }
  }
  return {
    check,
    active,
    apply,
    snapshot,
    get busy() {
      return !!task
    },
    cancel() {
      task?.ac.abort()
    },
    dispose() {
      controller.abort()
    },
  }
}
