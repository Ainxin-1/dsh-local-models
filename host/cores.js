import { magnitudePaths, magnitudeLocal, magnitudeBlocked } from './magnitude.js'
import { join, isAbsolute, dirname } from 'node:path'
import { readFileSync, existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, statfs } from 'node:fs/promises'
import { downloadDirectory } from './download-directory.js'
import { atomicWrite } from './store.js'
import { detectHardware } from './system.js'
import { catalog, ids, release } from './core-releases.js'
import { install, layout, cudaDir } from './core-install.js'
import { basaltBuild, basaltMatches, basaltTargets } from './basalt.js'

import { binaryServer, nativeId, nativePath, backend } from './native.js'
import { createEngines } from './engines.js'
import { pinned } from './native-assets.js'
import { compatible as supportsBetelgeuse } from './betelgeuse.js'
import { compatible, convert, copyInfo } from './ninfer.js'
import { bundledRelease, tokenizer } from './ninfer-assets.js'
export function gpuProfile(hw, platform = process.platform, arch = process.arch) {
  if (platform !== 'win32' || arch !== 'x64')
    return { id: hw.id, error: '自动安装目前支持 Windows x64', unsupportedOS: true }
  if (hw.error) return { id: hw.id, error: hw.error, missing: true }
  if (hw.backend !== 'cuda' || !hw.uuid || hw.split)
    return { id: hw.id, cpuOnly: hw.backend === 'cpu', error: '需要可单独绑定的 NVIDIA CUDA 显卡' }
  if (!hw.driver || !hw.sm) return { id: hw.id, error: '显卡驱动或计算能力未知' }
  return { id: hw.id, uuid: hw.uuid, driver: hw.driver, sm: hw.sm }
}
async function detect() {
  return gpuProfile(await detectHardware())
}
export function unsupported(id, gpu) {
  if (id === 'magnitude') return gpu.unsupportedOS ? gpu.error : magnitudeBlocked()
  if (gpu.error && !gpu.cpuOnly && id === 'llama' && !gpu.unsupportedOS && !gpu.missing)
    return '自动安装包不支持此设备，可使用兼容的本机版或选择 CPU'
  if (gpu.error && (id !== 'llama' || !gpu.cpuOnly)) return gpu.error
  if (binaryServer(id)) {
    try {
      backend(id, gpu)
      return
    } catch (e) {
      return e.message
    }
  }
  if (!gpu.sm || !gpu.driver) return '显卡驱动或计算能力未知'
  if (id === 'basalt') {
    if (!basaltBuild(gpu))
      return '当前显卡为 SM ' + (gpu.sm / 10).toFixed(1) + '，Basalt 需要 ' + basaltTargets
    if (gpu.driver < 580.65) return 'Basalt 需要 NVIDIA 580.65 或更高版本驱动'
    return
  }
  if (id === 'strata' && (gpu.sm < 60 || gpu.driver < 576.02))
    return '需要 SM 6.0 及以上显卡和 NVIDIA 576.02 以上驱动'
  if (id !== 'strata' && (gpu.driver < 580.65 || gpu.sm < 75))
    return '需要 SM 7.5 及以上显卡和 NVIDIA 580.65 以上驱动'
}
// A downloadable build and a locally selected binary may support different backends.
export function runtimeIssue(id, hw, entry) {
  if (!hw) return
  if (hw.error) return hw.error
  if (id === 'llama') return hw.llama === false ? '当前 llama.cpp 未列出所选设备' : undefined
  if (id === 'tandem')
    return hw.backend !== 'cuda' || hw.tandem === false || hw.custom
      ? '当前 tandem.cpp 无法使用所选设备'
      : undefined
  const gpu = gpuProfile(hw)
  const issue = unsupported(id, gpu)
  if (issue) return issue
  if (id === 'basalt' && entry && !basaltMatches(entry, gpu))
    return '已装 Basalt 版本与所选显卡不匹配，请安装 ' + basaltBuild(gpu).label + ' 版本'
  if (/CUDA\s*13/i.test(entry?.version) && (gpu.driver < 580.65 || gpu.sm < 75))
    return '已装 CUDA 13 版本与所选设备不兼容，请检查更新'
}
export function fitsCore(id, m) {
  if (!m) return false
  if (id === 'magnitude')
    return !!(
      !m.tensorTypes?.some((t) => t === 142 || t === 143) &&
      !/bonsai.*(?:PTQ1_0|PQ2_0)/i.test(m.path || '') &&
      !m.missing &&
      m.format !== 'basalt' &&
      /\.gguf$/i.test(m.path || '') &&
      !/mmproj/i.test(m.name || '')
    )
  if (id === 'betelgeuse') return supportsBetelgeuse(m)
  if (id === 'basalt')
    return !!(m && !m.missing && m.format === 'basalt' && /\.basalt$/i.test(m.path))
  if (id === 'ninfer') return compatible(m)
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

// Keep one public core ID while resolving both versions against the same GPU.
function versions(state, id, profile) {
  if (id !== 'basalt') return state[id] || {}
  const build = basaltBuild(profile)
  if (!build) return {}
  const { current, previous } = state[build.slot] || {}
  return {
    current: basaltMatches(current, profile) ? current : undefined,
    previous: basaltMatches(previous, profile) ? previous : undefined,
  }
}

export function coreManager(
  cfg,
  storeDir,
  { detectGPU = detect, lookup = release, setup = install } = {},
) {
  const engines = createEngines(cfg, storeDir)
  const statePath = join(storeDir, 'engine-versions.json')
  const registry = () => {
    try {
      const state = JSON.parse(readFileSync(statePath, 'utf8'))
      if (!state || Array.isArray(state) || typeof state !== 'object') throw Error('bad registry')
      return state
    } catch (e) {
      if (e.code === 'ENOENT') return {}
      throw Error('无法读取引擎版本记录，已阻止覆盖')
    }
  }
  function local() {
    const state = registry()
    const current = magnitudeLocal()
    delete state.magnitude
    if (current)
      Object.defineProperty(state, 'magnitude', { value: { current }, enumerable: false })
    return state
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
    checking = (async () => {
      const detected = await detectGPU()
      if (!force && Date.now() - at < 900000 && JSON.stringify(detected) === JSON.stringify(gpu))
        return
      gpu = detected
      const installed = local()
      await Promise.all(
        ids.map(async (id) => {
          delete known[id]
          delete errors[id]
          try {
            if ((lookup === release || id === 'basalt') && unsupported(id, gpu)) return
            const { current } = versions(installed, id, gpu)
            known[id] = await lookup(id, gpu, controller.signal, undefined, current)
          } catch (e) {
            if (
              (id === 'ninfer' || binaryServer(id)) &&
              !installed[id]?.current &&
              !controller.signal.aborted &&
              lookup === release
            ) {
              try {
                known[id] = await release(
                  id,
                  gpu,
                  controller.signal,
                  async () => pinned[id] || bundledRelease,
                )
                errors[id] = '在线检查失败，提供已校验版本'
                return
              } catch {}
            }
            errors[id] =
              e.message === 'fetch failed' ? '镜像和官方源均连接失败，请稍后重试' : e.message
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
    if (id === 'magnitude') return entry.dir === magnitudeLocal()?.dir
    if (binaryServer(id)) return !!nativePath(id, entry)
    const p = layout(entry.dir, id)
    return [
      p.exe,
      p.python,
      p.server,
      ...(id === 'basalt' ? [] : [p.tool]),
      ...(id === 'ninfer' ? tokenizer.map((a) => join(entry.dir, 'qwen', a.name)) : []),
    ].every((x) => existsSync(x))
  }
  function active(id, hw) {
    if (!ids.includes(id)) throw Error('未知引擎')
    const profile = hw ? gpuProfile(hw) : gpu
    if (id === 'basalt') {
      if (!profile) throw Error('请先选择 Basalt 使用的显卡')
      const issue = unsupported(id, profile)
      if (issue) throw Error(issue)
    }
    const { current: v } = versions(local(), id, profile)
    if (!usable(id, v)) {
      if (id === 'basalt')
        throw Error('请先安装或修复 Basalt（' + basaltBuild(profile).label + '）')
      throw Error('引擎未安装或文件不完整，请先安装或修复')
    }
    return v
  }
  function snapshot(models = [], hw) {
    const profile = hw ? gpuProfile(hw) : gpu
    const valid = JSON.stringify(profile) === JSON.stringify(gpu)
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
      task: task && {
        id: task.id,
        modelId: task.modelId,
        stage: task.stage,
        total: task.total,
        done: task.done,
      },
      items: ids.map((id) => {
        const { current, previous, external } = versions(state, id, profile)
        const build = id === 'basalt' && basaltBuild(profile)
        const original = nativeId(id) ? engines.external(id) : null
        const r = valid && known[id],
          ok = usable(id, current)
        return {
          id,
          ...catalog[id],
          ...(build && { repo: build.repo, variant: build.label, sm: profile.sm }),
          native: nativeId(id),
          installRoot: id === 'magnitude' ? magnitudePaths().root : undefined,
          original,
          usingOriginal: !!original && (!ok || !!external),
          current: current?.version,
          installedKey: current?.key,
          dir: current?.dir,
          ready: ok,
          previous: usable(id, previous) ? previous.version : null,
          previousKey: previous?.key,
          latest: r?.version,
          key: r?.key,
          size: r?.size,
          copies:
            id === 'ninfer' && ok
              ? Object.fromEntries(
                  models.filter(compatible).map((m) => {
                    try {
                      return [m.id, copyInfo(current, m)]
                    } catch {
                      return [m.id, null]
                    }
                  }),
                )
              : undefined,
          extra:
            id !== 'magnitude' &&
            !binaryServer(id) &&
            id !== 'ninfer' &&
            id !== 'strata' &&
            !cudaDir(cfg),
          update: !!(
            r &&
            current &&
            (id === 'magnitude' ? r.version !== current.version : r.key !== current.key)
          ),
          error: r?.pinned ? '在线检查失败，提供已校验版本' : valid ? errors[id] : undefined,
          runtimeIssue: runtimeIssue(id, hw, current),
          blocked: profile && unsupported(id, profile),
          choices: models.filter((m) => fitsCore(id, m) && existsSync(m.path)).map((m) => m.id),
        }
      }),
    }
  }
  function switchNative(id, external) {
    if (!nativeId(id) || typeof external !== 'boolean' || task) throw Error('无法切换引擎版本')
    const state = local()
    if (!state[id]?.current || !(external ? engines.external(id) : usable(id, state[id].current)))
      throw Error('目标版本不可用')
    state[id].external = external
    atomicWrite(statePath, JSON.stringify(state, null, 2))
  }
  async function apply(id, key, back = false) {
    if (!ids.includes(id)) throw Error('未知引擎')
    if (task || checking) throw Error('引擎管理器忙，请稍候')
    let profile = gpu
    if (!back || id === 'basalt') {
      profile = await detectGPU()
      if (task || checking) throw Error('引擎管理器忙，请稍候')
      if ((!back || gpu) && JSON.stringify(profile) !== JSON.stringify(gpu))
        throw Error('设备信息已变化，请重新检查更新')
      const issue = unsupported(id, profile)
      if (issue) throw Error(issue)
    }
    const state = local()
    const { current, previous } = versions(state, id, profile)
    const slot = id === 'basalt' ? basaltBuild(profile).slot : id
    if (back) {
      if (!usable(id, previous)) throw Error('未找到可回退版本')
      if (key && previous.key !== key) throw Error('回退版本已变更，请重新确认')
      state[slot] = { current: previous, previous: current }
      atomicWrite(statePath, JSON.stringify(state, null, 2))
      return
    }
    const r = known[id]
    if (!r || r.key !== key) throw Error('版本信息已变更，请重新检查更新')
    if (
      usable(id, current) &&
      (id === 'magnitude' ? current.version === r.version : current.key === key)
    )
      throw Error('当前已是最新版本')
    if (usable(id, previous) && previous.key === key) {
      state[slot] = { current: previous, previous: current }
      atomicWrite(statePath, JSON.stringify(state, null, 2))
      return
    }
    const base = id === 'magnitude' ? magnitudePaths().root : root()
    if (!base || !isAbsolute(base) || /^[/\\]{2}/.test(base)) throw Error('请先设置本机下载目录')
    const ac = new AbortController()
    const job = (task = {
      id,
      target: profile.uuid ? { uuid: profile.uuid } : undefined,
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
      if (space.bavail * space.bsize < r.size + (id === 'ninfer' ? 7 : 2) * 1024 ** 3)
        throw Error('安装目录可用空间不足，请为解压和依赖预留额外空间')
      dir = await mkdtemp(join(base, id + '-'))
      const info = await setup(id, r, dir, cfg, job)
      if (id === 'magnitude') {
        if (!magnitudeLocal()) throw Error('安装未完成')
        return
      }
      job.signal.throwIfAborted()
      const next = { ...info, dir, key, version: r.version }
      if (id === 'basalt') next.basaltSm = profile.sm
      if (!usable(id, next)) throw Error('引擎安装不完整')
      if (JSON.stringify(state) !== JSON.stringify(local()))
        throw Error('安装期间版本记录已变化，请重试')
      state[slot] = { current: next, previous: usable(id, current) ? current : previous }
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
  async function withTask(action) {
    if (task) throw Error('引擎管理器忙，请稍候')
    const ac = new AbortController()
    const job = (task = {
      id: 'ninfer',
      ac,
      signal: AbortSignal.any([controller.signal, ac.signal]),
      step(stage, total) {
        Object.assign(this, { stage, total, done: 0 })
      },
    })
    try {
      return await action(job)
    } finally {
      task = null
    }
  }
  return {
    switchNative,
    get checking() {
      return !!checking
    },
    invalidate() {
      gpu = null
      at = 0
      for (const id of ids) {
        delete known[id]
        delete errors[id]
      }
    },
    withTask,
    prepare: (model) =>
      withTask((job) => {
        job.modelId = model.id
        return convert(active('ninfer'), model, job)
      }),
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
