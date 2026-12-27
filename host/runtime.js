import { engineArgs, createEngines } from './engines.js'
import { deviceEnv } from './devices.js'
import { latestTiming, measure } from './timings.js'
import { join } from 'node:path'
import { statSync, fstatSync, openSync, closeSync, existsSync, unlinkSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { atomicWrite } from './store.js'
import { probePort, processGpuMemory, readCmdline } from './system.js'

export const killTree = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      killer.once('error', () => {})
      return
    }
    // The child is spawned detached, so it leads its own process group: kill
    // the group, not just the leader. llama-server keeps worker threads and
    // child helpers that otherwise survive and hold the port open.
    try {
      process.kill(-pid, 'SIGTERM')
    } catch {
      process.kill(pid, 'SIGTERM')
    }
    const hard = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        /* gone already */
      }
    }, 5000)
    hard.unref?.()
  } catch {
    /* already gone */
  }
}

// Windows may count host-side buffers even on a fast GPU. Confirm memory
// pressure with a cold prompt, repeating only if the GPU might be waking up.
export async function slowPrefill(model, signal) {
  const count = Math.min(128, Math.floor((model.launch.contextSize - 16) / 4))
  // Leave a minute for generation and overhead within the 300 s idle timer.
  const minimum = Math.min(28800, model.launch.contextSize * 0.75) / 240
  for (const words of [' red blue green orange', ' one two three four']) {
    signal.throwIfAborted()
    const timeout = AbortSignal.timeout(10000)
    try {
      const response = await fetch('http://127.0.0.1:' + model.port + '/completion', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.any([signal, timeout]),
        headers: {
          'content-type': 'application/json',
          ...(model.lanAccess ? { authorization: 'Bearer ' + model.apiKey } : {}),
        },
        body: JSON.stringify({
          prompt: words.repeat(count),
          n_predict: 1,
          cache_prompt: false,
          temperature: 0,
        }),
      })
      if (!response.ok) {
        await response.body?.cancel()
        return null
      }
      const { timings } = await response.json()
      const speed = timings?.prompt_per_second
      if (!Number.isFinite(speed) || speed <= 0 || !(timings.prompt_n >= count)) return null
      if (speed >= minimum) return false
    } catch {
      signal.throwIfAborted()
      if (!timeout.aborted) return null
    }
  }
  return true
}

export function createRuntime(
  cfg,
  storeDir,
  store,
  onExit,
  spawnServer = spawn,
  sampleMemory = processGpuMemory,
) {
  let live = null,
    closed = false
  const failures = new Map()
  const { exe } = createEngines(cfg, storeDir)
  const logFile = (id) => join(storeDir, 'server-' + id + '.log')
  const keyFile = (id) => join(storeDir, 'server-' + id + '.keys')
  function cleanKey(id) {
    try {
      unlinkSync(keyFile(id))
    } catch {}
  }

  async function logs(model, since = 0, managed = false) {
    const file = await open(
      managed ? join(storeDir, 'sessions', model.id, 'service.log') : logFile(model.id),
      'r',
    )
    try {
      const { size } = await file.stat()
      if (since > size) since = 0
      const buf = Buffer.alloc(Math.min(Math.max(0, size - since), 32768))
      await file.read(buf, 0, buf.length, size - buf.length)
      const text = buf.toString('utf8').split(/\r?\n/).slice(-100).join('\n')
      return (model.apiKey ? text.replaceAll(model.apiKey, '***') : text).replace(
        /(?:bearer\s+|sk-)[^\s"']+/gi,
        '***',
      )
    } finally {
      await file.close()
    }
  }

  const buildArgv = (model, launch, port) => {
    // Bind to loopback unless the user opened it to the LAN. The default keeps
    // a keyless server unreachable from other machines.
    const lan = Boolean(model.lanAccess)
    const host = lan ? '0.0.0.0' : '127.0.0.1'
    const apiKey = typeof model.apiKey === 'string' ? model.apiKey.trim() : ''

    const argv = [
      '--model',
      model.path,
      '--alias',
      model.id,
      '--n-gpu-layers',
      String(launch.gpuLayers ?? 99),
      '--ctx-size',
      String(launch.contextSize),
      '--flash-attn',
      'on',
      '--cache-type-k',
      launch.kvType,
      '--cache-type-v',
      launch.kvType,
      '--threads',
      String(launch.threads || cfg.threads),
      '--jinja',
      '--host',
      host,
      '--port',
      String(port),
    ]
    // llama-server validates the Authorization header itself, so this is real
    // access control rather than a client-side convention.
    //
    // The key goes into a 0600 file, not argv: any local user can read
    // /proc/<pid>/cmdline, and `ps` must never print a credential.
    if (lan) {
      if (!apiKey || /\s/.test(apiKey)) throw Error('局域网访问需要有效密钥')
      atomicWrite(keyFile(model.id), apiKey + '\n')
      argv.push('--api-key-file', keyFile(model.id))
    }
    // Device pinning and escape hatches for backends this plugin does not
    // model; empty entries are skipped so the default argv stays minimal.
    if (typeof cfg.device === 'string' && cfg.device.trim()) {
      argv.push('--device', cfg.device.trim())
    } else if (launch.target?.device) argv.push('--device', launch.target.device)
    argv.push(...engineArgs(launch, cfg))
    for (const extra of Array.isArray(cfg.extraArgs) ? cfg.extraArgs : []) {
      if (typeof extra === 'string' && extra.trim()) argv.push(extra.trim())
    }

    if (launch.hybrid) argv.splice(argv.indexOf('--n-gpu-layers'), 2)
    if (launch.mmproj && existsSync(launch.mmproj)) argv.push('--mmproj', launch.mmproj)
    // The effort levels only nudge the model with a sentence of prompt text it
    // is free to ignore; this flag is the one hard switch. It lives on the
    // server because the chat template rejects any value it does not know, and
    // the "off" level name cannot survive the config editor's YAML round-trip.
    //
    // Read both places: a cached launch object can lag behind the record, and
    // the record is what the user actually toggled.
    const disableThinking = launch.disableThinking ?? model.disableThinking ?? false
    if (disableThinking) argv.push('--reasoning', 'off')
    return argv
  }

  async function reclaim(state) {
    for (const model of state.models) {
      const pid = model.runtime?.pid
      if (!Number.isInteger(pid) || pid <= 0) {
        delete model.runtime
        continue
      }
      let alive = true
      try {
        process.kill(pid, 0)
      } catch {
        alive = false
      }
      if (alive) {
        const cmd = await readCmdline(pid)
        if (!cmd) {
          failures.set(model.id, '上次进程身份未知，未自动终止')
          continue
        }
        if (
          (cmd.includes('llama-server') || cmd.includes('tandem-server')) &&
          cmd.includes(model.path) &&
          cmd.split(/\s+/).includes(model.id) &&
          cmd.includes('--alias ' + model.id)
        ) {
          killTree(pid)
          for (let i = 0; i < 40; i++) {
            try {
              process.kill(pid, 0)
            } catch {
              alive = false
              break
            }
            await delay(150)
          }
          if (alive) {
            failures.set(model.id, '旧进程未退出，请检查服务状态')
            continue
          }
        }
      }
      cleanKey(model.id)
      delete model.runtime
    }
  }
  function fstatLog(path) {
    try {
      return statSync(path).size
    } catch {
      return null
    }
  }
  async function updateTiming() {
    const entry = live
    if (entry?.phase !== 'ready') return
    const n = fstatLog(logFile(entry.id))
    if (!n || n === entry.seen) return
    const raw = await logs({ id: entry.id }, entry.logStart).catch(() => null)
    if (raw == null) return
    entry.seen = n
    const timing = latestTiming(raw)
    if (timing) entry.timing = timing
  }
  function snapshot() {
    if (!live) return []
    const { id, port, proc, phase, since, readyAt } = live
    return [
      {
        id,
        model: id,
        port,
        pid: proc.pid,
        phase,
        since,
        readyAt,
        engine: live.launch.engine || 'llama',
        timing: live.timing,
        test: live.test,
        endpoint: 'http://127.0.0.1:' + port + '/v1',
      },
    ]
  }
  function cancel(id) {
    if (live && live.id === id && live.phase === 'loading') {
      live.cancel = true
      live.probe.abort(Error('启动已取消'))
    }
  }
  async function stop(state, id) {
    const entry = live
    if (!entry || entry.id !== id) return
    entry.phase = 'stopping'
    if (!entry.finished) {
      if (process.platform === 'win32') entry.proc.kill()
      else killTree(entry.proc.pid)
    }
    for (let i = 0; i < 80 && !entry.finished; i++) await delay(100)
    if (!entry.finished) throw Error('进程未退出，已中止切换')
    if (live === entry) live = null
    cleanKey(id)
    const m = state.models.find((m) => m.id === id)
    if (m) delete m.runtime
    store.save(state)
  }
  function rememberFailure(model, reason) {
    const plan = model.launch
    const { profile, contextSize: size, budgetMiB } = plan
    if (!profile) return
    const prior = (model.contextTrials ?? []).filter(
      (r) =>
        r.ok === false && !(r.profile === profile && r.size === size && r.budgetMiB <= budgetMiB),
    )
    model.contextTrials = [
      { profile, size, budgetMiB, ok: false, reason, at: Date.now() },
      ...prior.slice(0, 63),
    ]
    plan.candidates = plan.candidates.filter((n) => n < size)
    plan.recommended = plan.candidates[0]
    plan.fitsEntirely = false
  }
  async function launch(state, model, budget) {
    for (;;) {
      try {
        return await launchOnce(state, model, budget)
      } catch (error) {
        const plan = model.launch
        const smaller = plan.candidates?.filter((n) => n < plan.contextSize)
        if (!error.memoryFailure || closed || model.contextSize != null || !smaller?.length)
          throw error
        const next = smaller[0]
        model.launch = {
          ...plan,
          candidates: smaller,
          recommended: next,
          contextSize: next,
          speculativeContext: plan.speculative ? next : null,
          estimatedVramBytes: plan.hybrid ? null : plan.weightsBytes + next * plan.kvBytesPerToken,
          fitsEntirely: true,
        }
      }
    }
  }
  async function launchOnce(state, model, budget) {
    const { id, port } = model
    if (closed) throw Error('插件已卸载')
    const target = model.launch.target
    if (budget?.error || (target?.id && target.id !== budget?.id))
      throw Error(budget?.error || '启动设备已变化，请重试')
    if (model.launch.engine !== 'tandem' && budget?.llama === false)
      throw Error('当前 llama.cpp 未报告此设备，请切换设备或安装匹配版本')
    const binary = exe(model.launch.engine)
    if (!binary) throw Error('请先在「引擎」页下载安装对应的推理引擎')
    if (await probePort(port)) throw Error('端口 ' + port + ' 被占用')
    if (closed || cfg.cancelSignal?.aborted) throw Error('启动已取消')
    const args = buildArgv(model, model.launch, port)
    const fd = openSync(logFile(id), 'a', 0o600)
    let proc, logStart
    try {
      logStart = fstatSync(fd).size
      proc = spawnServer(binary, args, {
        env: deviceEnv(target),
        windowsHide: true,
        detached: true,
        stdio: ['ignore', fd, fd],
      })
    } finally {
      closeSync(fd)
    }
    const entry = {
      id,
      proc,
      probe: new AbortController(),
      port,
      budget,
      launch: model.launch,
      phase: 'loading',
      since: Date.now(),
    }
    live = entry
    failures.delete(id)
    function finish(message) {
      entry.finished = true
      entry.message = message
      if (live !== entry || closed || entry.phase !== 'ready') return
      live = null
      cleanKey(id)
      failures.set(id, message)
      onExit(id, proc.pid)
    }
    proc.once('error', (err) => {
      if (!proc.pid) finish(err.message)
      else entry.message = err.message
    })
    proc.once('exit', (code, signal) =>
      finish('llama-server 已退出 (' + (code ?? signal) + ')，请查看日志'),
    )
    proc.unref()
    try {
      model.runtime = { pid: proc.pid, port }
      store.save(state)
      const deadline = Date.now() + Number(cfg.startupTimeoutMs)
      while (Date.now() < deadline) {
        if (entry.cancel || closed || cfg.cancelSignal?.aborted) throw Error('启动已取消')
        if (entry.finished) throw Error(entry.message)
        let response
        try {
          response = await fetch('http://127.0.0.1:' + port + '/health', {
            signal: AbortSignal.timeout(1200),
            redirect: 'error',
            headers: model.lanAccess ? { authorization: 'Bearer ' + model.apiKey } : {},
          })
          await response.body?.cancel()
        } catch {}
        if (response?.status === 200 && !entry.finished && !entry.cancel && !closed) {
          const plan = model.launch
          if (plan.gpuLayers > 0 && budget?.source === 'nvidia-smi') {
            const usage = await sampleMemory(proc.pid)
            if (entry.cancel || closed) throw Error('启动已取消')
            if (entry.finished) throw Error(entry.message)
            if (usage && usage.sharedMiB >= 1024 && usage.dedicatedMiB >= plan.budgetMiB * 0.8) {
              const slow = await slowPrefill(model, entry.probe.signal)
              if (entry.cancel || closed) throw Error('启动已取消')
              if (entry.finished) throw Error(entry.message)
              if (slow === true) {
                const warning =
                  '进程使用 ' +
                  (usage.sharedMiB / 1024).toFixed(2) +
                  ' GiB 共享显存，两次输入测速均偏慢，长对话可能超时。'
                rememberFailure(model, 'slow-prefill')
                if (model.contextSize == null) {
                  const error = Error(warning)
                  error.memoryFailure = true
                  throw error
                }
                plan.warnings.push(warning)
              } else if (slow === null) {
                plan.warnings.push('检测到大量共享显存，当前服务未返回有效测速数据。')
              }
            }
          }
          // The chat route must produce a complete visible stream, even when /health succeeds.
          try {
            await measure({
              alias: id,
              port,
              key: model.lanAccess ? model.apiKey : undefined,
              signal: entry.probe.signal,
              prompt: 'Reply with just the word OK.',
              limit: 32,
              minOutput: 1,
              allowUnknown: true,
            })
          } catch (cause) {
            if (entry.cancel || closed) throw Error('启动已取消')
            const error = Error('启动对话检查失败 · ' + cause.message)
            if (cause.message === '显存不足') {
              error.memoryFailure = true
              rememberFailure(model, 'allocation')
            }
            throw error
          }
          if (entry.finished || entry.cancel || closed) throw Error(entry.message || '启动已取消')
          entry.logStart = fstatLog(logFile(id)) ?? logStart
          entry.phase = 'ready'
          entry.readyAt = Date.now()
          state.currentId = id
          store.save(state)
          return { ok: true, ...snapshot()[0], logPath: logFile(id), launch: model.launch }
        }
        await delay(350)
      }
      throw Error('启动超时，请检查服务日志')
    } catch (err) {
      // Restrict retries to allocation errors emitted by this child. A stale
      // log, cancellation, timeout, invalid flag or busy port must never retry.
      if (entry.finished && !closed && !entry.cancel) {
        const tail = await logs(model, logStart).catch(() => '')
        if (
          !entry.cancel &&
          !closed &&
          /out of (?:device |host |gpu )?memory|cudaErrorMemoryAllocation|failed to allocate|cannot allocate memory|VK_ERROR_OUT_OF_DEVICE_MEMORY/i.test(
            tail,
          )
        ) {
          err.memoryFailure = true
          rememberFailure(model, 'allocation')
        }
      }
      if (!entry.cancel) failures.set(id, err.message)
      if (!closed) await stop(state, id)
      throw err
    }
  }
  function dispose() {
    closed = true
    live?.probe.abort(Error('插件已卸载'))
    if (live && !live.finished) {
      if (process.platform === 'win32') live.proc.kill()
      else killTree(live.proc.pid)
    }
  }
  return {
    exe,
    buildArgv,
    failures,
    snapshot,
    updateTiming,
    cancel,
    reclaim,
    stop,
    launch,
    dispose,
    logs,
    logSize(id, managed) {
      try {
        return statSync(managed ? join(storeDir, 'sessions', id, 'service.log') : logFile(id)).size
      } catch {
        return 0
      }
    },
    logTime(id, managed) {
      try {
        return statSync(managed ? join(storeDir, 'sessions', id, 'service.log') : logFile(id))
          .mtimeMs
      } catch {
        return 0
      }
    },
    cleanKey,
    get live() {
      return live
    },
  }
}
