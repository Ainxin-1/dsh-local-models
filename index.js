/**
 * dsh-local-models — Host half.
 *
 * Skeleton stage: model list, file browsing, and the process-control surface
 * exist; GGUF parsing and the recommendation engine return placeholders.
 * See docs/DETAIL.md for what is and is not implemented.
 */

import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { homedir, networkInterfaces } from 'node:os'
import { randomBytes } from 'node:crypto'
import { basename, dirname, extname, join } from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { connect } from 'node:net'
import { get as httpGet } from 'node:http'
import { promisify } from 'node:util'
import { kvBytesPerToken, readGguf } from './gguf.js'

const execFileAsync = promisify(execFile)

/** Host services this plugin reads. */
export const inject = ['webServer']

const DEFAULTS = {
  modelsDir: 'local-models',
  portStart: 8200,
  // Path to llama-server. Empty means "not configured yet"; start reports it
  // rather than guessing a location.
  serverExe: '',
  threads: 8,
  startupTimeoutMs: 180000,
  // Attach a matching vision projector automatically. It costs the same VRAM
  // budget as weights, so on a small card it can drop the context by a tier;
  // set false for text-only use and the full context comes back.
  attachProjector: true,
  // Start the current model as soon as DSH loads, so a restart does not leave
  // the model menu pointing at nothing.
  autoStart: false,
}

/** Extensions offered in the browser and accepted by `add`. */
const MODEL_EXTENSIONS = ['.gguf']

/** Read a JSON file, returning `fallback` when it is absent or unreadable. */
function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

/** Write JSON with a trailing newline so diffs stay readable. */
function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/** Read a request body as UTF-8 text, bounded. */
function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** Answer with JSON and no-store caching. */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * Admit only this machine's own page.
 *
 * Three independent gates, because this route can spawn a process:
 *   1. the peer must be loopback;
 *   2. the Origin header must match Host (browsers always send it cross-origin);
 *   3. a custom header must be present, which no cross-origin simple request
 *      can set — a page that tries triggers a CORS preflight we never answer.
 */
function allowOwnerRequest(req) {
  const remote = req.socket?.remoteAddress ? String(req.socket.remoteAddress) : ''
  const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  if (!loopback) {
    const host = typeof req.headers.host === 'string' ? req.headers.host : ''
    const origin = req.headers.origin
    let sameHost = false
    try {
      sameHost = typeof origin === 'string' && new URL(origin).host === host
    } catch {
      sameHost = false
    }
    if (!sameHost) return false
  }

  // A browser cannot attach this header cross-origin without a preflight.
  if (req.headers['x-local-models'] !== '1') return false

  // JSON only: a text/plain body is a CORS-simple request, so accepting it
  // would reopen the hole the header above closes.
  const contentType = String(req.headers['content-type'] ?? '')
  if (!contentType.toLowerCase().startsWith('application/json')) return false

  return true
}

/**
 * Headroom to keep free, in MiB.
 *
 * This absorbs the desktop compositor plus llama.cpp's own compute buffers,
 * which the estimate below does not model. It is calibrated, not guessed: on
 * this machine a 27B model with a 600 MB projector at 64K q4_0 measures 7896 MiB
 * used out of 8188, i.e. ~292 MiB free, and that runs at full speed. So the
 * figure must sit below 8188 - 7423 = 765 for the top context tier to be
 * reachable, and a flat 700 reproduces the proven configuration exactly.
 *
 * A flat value beats a percentage: the desktop does not grow with the card, so
 * 12% starved this 8 GB card of a whole context tier while doing nothing useful
 * on a large one.
 */
const RESERVE_MIB = 700

/** Every drive letter that exists, for the browser's root listing. */
async function listDrives() {
  const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZAB'.split('')
  const found = []
  await Promise.all(
    letters.map(async (letter) => {
      const root = `${letter}:\\`
      try {
        await stat(root)
        found.push(root)
      } catch {
        /* absent drive */
      }
    }),
  )
  return found.sort()
}

/**
 * Probe whether something is listening on a loopback port.
 * @returns {Promise<boolean>}
 */
function probePort(port, host = '127.0.0.1', timeoutMs = 700) {
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

/** First free port at or above `start`, scanning a bounded range. */
async function findFreePort(start) {
  for (let port = start; port < start + 100; port += 1) {
    if (!(await probePort(port))) return port
  }
  return null
}

/**
 * Wait until the server reports healthy.
 *
 * A TCP connect is not enough: llama-server binds its listening socket before
 * it finishes loading weights, so a raw connect succeeds seconds before the
 * model is usable. Only `GET /health` returning 200 means requests can be
 * served.
 */
async function waitReady(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  const probe = () => new Promise((resolve) => {
    const req = httpGet(`http://127.0.0.1:${port}/health`, (res) => {
      res.resume()
      resolve(res.statusCode === 200)
    })
    req.setTimeout(1200, () => { req.destroy(); resolve(false) })
    req.on('error', () => resolve(false))
  })

  while (Date.now() < deadline) {
    if (await probe()) return true
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  return false
}

/**
 * Read the GPU's total memory in MiB.
 *
 * Only NVIDIA is probed: this machine's toolchain is CUDA, and pretending to
 * know an AMD or Apple budget would produce a confidently wrong recommendation.
 * A missing value means the caller must ask rather than guess.
 */
async function detectVramMiB() {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=memory.total', '--format=csv,noheader,nounits'],
      { timeout: 8000, windowsHide: true },
    )
    const first = String(stdout).trim().split('\n')[0]
    const value = Number.parseInt(first, 10)
    return Number.isFinite(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

/** True when the path names a file this plugin will accept. */
function isModelFile(name) {
  return MODEL_EXTENSIONS.includes(extname(name).toLowerCase())
}

/**
 * Register the plugin.
 * @param ctx - Host Context.
 * @param config - Row config from `cordis.patch.yml`.
 */
export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...config }

  const storeDir = join(process.env.DSH_HOME ?? process.cwd(), cfg.modelsDir)
  const storeFile = join(storeDir, 'models.json')

  const load = () => readJson(storeFile, { models: [], currentId: null })
  const save = (state) => {
    mkdirSync(storeDir, { recursive: true })
    writeJson(storeFile, state)
  }

  // ---- process control ------------------------------------------------

  /** Live children keyed by model id. Only these may be killed. */
  const running = new Map()

  /** Launch configuration for one model: derived once, then remembered. */
  const launchParams = async (model, force = false) => {
    if (model.launch && !force) return model.launch
    const info = await readGguf(model.path)
    if (info.error) return null
    const vramMiB = await detectVramMiB()
    if (!vramMiB) return null

    // A vision projector only joins the launch when its width matches, so a
    // mismatched file in the same folder cannot silently corrupt output.
    //
    // `attachProjector` is per-model so the state is visible and switchable
    // after the preflight card is gone; the config value only seeds it.
    const wantProjector = model.attachProjector ?? cfg.attachProjector
    let mmproj = null
    let mmprojAvailable = null
    {
      const companions = await companionFiles(model.path, info)
      const usable = companions.projector.find((p) => p.matches)
      if (usable) {
        mmprojAvailable = usable.path
        if (wantProjector) mmproj = usable.path
      }
    }

    const projectorBytes = mmproj ? (await stat(mmproj).catch(() => ({ size: 0 }))).size : 0
    const plan = recommend(info, {
      vramMiB,
      reserveMiB: Math.min(RESERVE_MIB, Math.round(vramMiB * 0.2)),
      extraBytes: projectorBytes,
    })
    if (!plan.fitsEntirely || !plan.contextSize) return null
    return {
      contextSize: model.contextSize ?? plan.contextSize,
      kvType: plan.kvType,
      gpuLayers: plan.gpuLayers,
      mmproj,
      // Tiers are computed once and stored on the record: the client polls the
      // model list every few seconds and must not re-read a 6 GB header.
      tiers: plan.tiers ?? [],
      // Budget facts, kept so a custom value can be checked without re-reading
      // the file.
      maxContext: plan.maxContext ?? null,
      nativeContext: plan.nativeContext ?? null,
      kvBytesPerToken: plan.kvBytesPerToken ?? null,
      // A user preference, not a computed value: carry it across recomputes.
      disableThinking: model.disableThinking ?? model.launch?.disableThinking ?? false,
      // Active projector plus whatever exists on disk, so the panel can show
      // "off but available" instead of silently having no vision.
      mmproj,
      mmprojAvailable,
    }
  }

  /** Build the argv for one model. */
  const buildArgv = (model, launch, port) => {
    // Bind to loopback unless the user opened it to the LAN. The default keeps
    // a keyless server unreachable from other machines.
    const lan = Boolean(model.lanAccess)
    const host = lan ? '0.0.0.0' : '127.0.0.1'
    const apiKey = typeof model.apiKey === 'string' ? model.apiKey.trim() : ''

    const argv = [
      '--model', model.path,
      '--alias', model.id,
      '--n-gpu-layers', String(launch.gpuLayers ?? 99),
      '--ctx-size', String(launch.contextSize),
      '--flash-attn', 'on',
      '--cache-type-k', launch.kvType,
      '--cache-type-v', launch.kvType,
      '--threads', String(cfg.threads),
      '--jinja',
      '--host', host,
      '--port', String(port),
    ]
    // llama-server validates the Authorization header itself, so this is real
    // access control rather than a client-side convention.
    if (lan && apiKey) argv.push('--api-key', apiKey)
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

  /** Kill a child and everything it started. */
  const killTree = (pid) => {
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      } else {
        process.kill(pid, 'SIGTERM')
      }
    } catch {
      /* already gone */
    }
  }

  /** Snapshot of what is running right now. */
  const runningSnapshot = () => [...running.entries()].map(([id, entry]) => ({
    id,
    pid: entry.proc.pid,
    port: entry.port,
    model: entry.model,
    // The panel prints this; leaving it out rendered "undefined" next to pid.
    endpoint: `http://127.0.0.1:${entry.port}/v1`,
  }))

  /**
   * Drop entries whose process is gone.
   *
   * The `exit` handler covers a child that ends normally, but a process killed
   * from outside (Task Manager, a crash in a detached child, a reload that
   * outran its own cleanup) can leave the map pointing at a pid that no longer
   * exists. Reporting that as "running" sends the user to a dead endpoint.
   */
  const pruneRunning = () => {
    let removed = false
    for (const [id, entry] of [...running]) {
      let alive = true
      try {
        process.kill(entry.proc.pid, 0)
      } catch {
        alive = false
      }
      if (!alive) {
        running.delete(id)
        removed = true
      }
    }
    return removed
  }

  /**
   * Reclaim processes left behind by a previous session.
   *
   * A plugin restart drops the child handles but not the children, so the store
   * records each pid and its command line marker. Only a process whose command
   * line still carries our own marker is adopted as stale — anything else on
   * that port belongs to someone else.
   */
  const reclaimOrphans = async (state) => {
    for (const model of state.models) {
      if (!model.runtime?.pid) continue
      const { pid, port } = model.runtime
      let alive = false
      try {
        process.kill(pid, 0)
        alive = true
      } catch {
        alive = false
      }
      if (alive) {
        // Verify it is ours before touching it.
        try {
          const { stdout } = await execFileAsync(
            'powershell',
            ['-NoProfile', '-Command',
             `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
            { timeout: 8000, windowsHide: true },
          )
          const commandLine = String(stdout)
          const ours = commandLine.includes('llama-server') && commandLine.includes(model.path)
          if (ours) {
            killTree(pid)
          } else {
            // Not ours: forget the record rather than leaving a wrong pid.
            delete model.runtime
            continue
          }
        } catch {
          /* cannot inspect: leave it alone */
        }
      }
      if (port) await waitReady(port, 1).catch(() => false)
      delete model.runtime
      // The model stays registered with its own port: on the next start it will
      // listen there again, so the picker entry remains valid.
    }
    save(state)
  }

  const start = async (state, id, options = {}) => {
    pruneRunning()
    const model = state.models.find((m) => m.id === id)
    if (!model) return { ok: false, error: '找不到这个模型' }
    if (running.has(id)) {
      return { ok: true, message: '已经在运行', port: running.get(id).port }
    }
    if (!existsSync(cfg.serverExe)) {
      return { ok: false, error: `找不到 llama-server：${cfg.serverExe}` }
    }
    if (!existsSync(model.path)) {
      return { ok: false, error: '模型文件不存在，可能已被移动' }
    }

    // One GPU cannot hold two loaded models at this size, so switching models
    // means replacing the running one. Doing that here keeps the menu honest:
    // the user picks a model, presses start, and gets exactly that model.
    const displaced = []
    for (const [otherId, entry] of [...running]) {
      if (otherId === id) continue
      killTree(entry.proc.pid)
      running.delete(otherId)
      const other = state.models.find((m) => m.id === otherId)
      if (other) delete other.runtime
      displaced.push(entry.port)
    }
    for (const port of displaced) {
      for (let i = 0; i < 30; i += 1) {
        if (!(await probePort(port))) break
        await new Promise((resolve) => setTimeout(resolve, 400))
      }
    }
    if (displaced.length) save(state)

    const launch = await launchParams(model)
    if (!launch) {
      return {
        ok: false,
        error: '这个模型放不进当前显存，或缺少必要的元数据，无法自动启动。',
      }
    }
    // The record is authoritative for a user preference; a stale cache must not
    // decide whether thinking is on.
    launch.disableThinking = model.disableThinking ?? launch.disableThinking ?? false

    // A model keeps one port for its whole life so its registered endpoint stays
    // valid across start/stop cycles.
    //
    // `exactPort` is used by a reload: the caller just stopped the previous
    // process and must reuse its port. Drifting to a free one there would start
    // a second server next to a dying first one, and the endpoint registered in
    // the catalog would point at neither.
    let port = model.port
    if (options.exactPort) {
      port = options.exactPort
      for (let i = 0; i < 20; i += 1) {
        if (!(await probePort(port))) break
        await new Promise((resolve) => setTimeout(resolve, 300))
      }
      if (await probePort(port)) {
        return { ok: false, error: `端口 ${port} 仍被占用，重启取消` }
      }
    } else if (!port || (await probePort(port))) {
      port = await findFreePort(cfg.portStart)
      if (port === null) return { ok: false, error: '找不到可用端口' }
      model.port = port
      save(state)
    }

    const logPath = join(storeDir, `server-${id}.log`)
    let stdio = ['ignore', 'ignore', 'ignore']
    let streams = []
    try {
      mkdirSync(storeDir, { recursive: true })
      const out = createWriteStream(logPath, { flags: 'a' })
      const err = createWriteStream(logPath, { flags: 'a' })
      await Promise.all([
        new Promise((r, j) => { out.once('open', r); out.once('error', j) }),
        new Promise((r, j) => { err.once('open', r); err.once('error', j) }),
      ])
      stdio = ['ignore', out, err]
      streams = [out, err]
    } catch {
      stdio = ['ignore', 'ignore', 'ignore']
    }

    const proc = spawn(cfg.serverExe, buildArgv(model, launch, port), {
      detached: true,
      windowsHide: true,
      stdio,
    })
    proc.unref()
    for (const stream of streams) {
      setTimeout(() => { try { stream.close() } catch { /* already closed */ } }, 2000)
    }

    // Only retire the entry this child owns. A reload stops the old process and
    // immediately records the new one under the same id, so an unguarded delete
    // here erases the replacement and the plugin then believes nothing runs.
    proc.once('exit', () => {
      const current = running.get(id)
      if (current && current.proc === proc) running.delete(id)
    })
    running.set(id, { proc, port, model: model.id })

    // Record before waiting: a crash during load must still be reclaimable.
    model.runtime = { pid: proc.pid, port }
    model.launch = launch
    // "The model I last started" is what autoStart should bring back, now that
    // the panel no longer offers a separate 设为当前 control.
    state.currentId = model.id
    save(state)

    const ready = await waitReady(port, cfg.startupTimeoutMs)
    if (!ready) {
      killTree(proc.pid)
      running.delete(id)
      delete model.runtime
      save(state)
      const exited = proc.exitCode
      return {
        ok: false,
        error: exited === null
          ? `等待 ${Math.round(cfg.startupTimeoutMs / 1000)} 秒仍未就绪，详见日志 ${logPath}`
          : `llama-server 启动后退出（code ${exited}），详见日志 ${logPath}`,
      }
    }

    // Refresh the route: the model was registered at add time with an estimate,
    // and the real launch parameters are now known.
    const registration = await registerProvider(model, port, launch).catch((error) => ({
      ok: false,
      error: String(error?.message ?? error),
    }))

    return {
      ok: true,
      port,
      pid: proc.pid,
      endpoint: `http://127.0.0.1:${port}/v1`,
      logPath,
      launch,
      displaced: displaced.length,
      registered: registration.ok,
      registerError: registration.ok ? undefined : registration.error,
    }
  }

  const stop = async (state, id) => {
    const entry = running.get(id)
    const model = state.models.find((m) => m.id === id)
    if (!entry) {
      if (model) {
        delete model.runtime
        save(state)
      }
      return { ok: true, message: '当前未运行' }
    }
    killTree(entry.proc.pid)
    running.delete(id)
    if (model) {
      // The model stays registered: it keeps its menu entry and its port, so
      // selecting it again and pressing start is all it takes. The endpoint is
      // dead while stopped, which is why the switch is the only thing to touch.
      delete model.runtime
      save(state)
    }
    // Give the OS a moment, then confirm the port is free.
    for (let i = 0; i < 30; i += 1) {
      if (!(await probePort(entry.port))) break
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    return { ok: true, message: '已停止' }
  }

  /**
   * Scan a directory for files that could belong to the same model.
   *
   * Filenames are only a hint: every candidate is confirmed by its GGUF
   * architecture, because users rename files and a wrong projector produces
   * garbled output rather than an obvious failure.
   */
  const companionFiles = async (mainPath, mainInfo) => {
    const dir = dirname(mainPath)
    const base = basename(mainPath)
    let names
    try {
      names = await readdir(dir)
    } catch {
      return { projector: [], shards: [], adapters: [], problems: [] }
    }

    const projector = []
    const shards = []
    const adapters = []
    const problems = []

    // Same model name without the `-0000N-of-0000M` suffix, for shard pairing.
    const stem = base.replace(/-\d{5}-of-\d{5}\.gguf$/i, '')

    for (const name of names) {
      if (!isModelFile(name) || name === base) continue
      const full = join(dir, name)
      const looksProjector = /mmproj|projector/i.test(name)
      const looksShard = new RegExp(`^${escapeRegExp(stem)}-\\d{5}-of-\\d{5}\\.gguf$`, 'i').test(name)
      const looksAdapter = /lora|adapter/i.test(name)
      if (!looksProjector && !looksShard && !looksAdapter) continue

      const info = await readGguf(full)
      if (info.error) continue

      if (looksProjector || info.role === 'projector') {
        // A projector only fits a model whose embedding width it can map into.
        const matches =
          mainInfo.embeddingLength && info.embeddingLength
            ? info.embeddingLength === mainInfo.embeddingLength
            : true
        projector.push({
          path: full, name, sizeBytes: info.sizeBytes,
          embeddingLength: info.embeddingLength ?? null,
          matches,
        })
        if (!matches) {
          problems.push(
            `视觉投影器 ${name} 的维度 (${info.embeddingLength}) 与主模型 (${mainInfo.embeddingLength}) 不一致，已排除。`,
          )
        }
      } else if (looksAdapter) {
        adapters.push({ path: full, name, sizeBytes: info.sizeBytes })
      } else if (looksShard) {
        shards.push({ path: full, name, sizeBytes: info.sizeBytes, index: info.splitIndex })
      }
    }

    // Shard completeness: a declared split must be fully present.
    const declared = mainInfo.splitCount
    if (declared && shards.length + 1 !== declared) {
      problems.push(`这是 ${declared} 分片的模型，目前只找到 ${shards.length + 1} 个文件，缺片无法启动。`)
    }

    return { projector, shards, adapters, problems }
  }

  /** Escape a literal string for use inside a RegExp. */
  const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  /**
   * A display name a person can read.
   *
   * The filename stays the source of truth for the model's identity, but
   * `Ternary-Bonsai-2-27B-Abliterated-v2-PTQ1_0.gguf` is not what belongs in a
   * menu — drop the extension and hold the quant tag in a parenthetical.
   */
  const displayNameOf = (fileName) => {
    const stem = fileName.replace(/\.gguf$/i, '')
    // Split off a trailing quantization tag such as `-PTQ1_0`, `-Q4_K_M` or
    // `-Q8_0`; `\w` covers the internal underscores those tags use.
    const match = stem.match(/^(.*?)[-_ ]((?:IQ|Q)\d[\w]*|PTQ[\w.]+|BF16|F16|F32)$/i)
    if (!match) return stem.replace(/[-_]+/g, ' ').trim()
    const base = match[1].replace(/[-_]+/g, ' ').trim()
    return `${base}（${match[2]}）`
  }


  // ---- provider registration -----------------------------------------

  /**
   * Write this model into `llm-pi-ai` so it appears in DSH's model picker.
   *
   * The plugin's config editor may edit any uniquely addressed entry under the
   * profile's root Include, not only its own row, so the endpoint is registered
   * without the user touching a config file.
   *
   * @returns {Promise<{ok: boolean, error?: string}>}
   */
  const registerProvider = async (model, port, launch) => {
    const editor = ctx.get('configEditor')
    if (!editor) return { ok: false, error: '这个 profile 没有配置编辑器，无法自动注册' }

    const target = editor.entries().find((entry) => entry.options?.id === 'llm-pi-ai')
    if (!target) return { ok: false, error: '找不到 llm-pi-ai 配置行，无法自动注册' }

    // Provider ids follow the record grammar: lowercase, hyphen-separated.
    const providerId = `local-${model.id.replace(/_/g, '-')}`

    await editor.edit(target, (current) => {
      const providers = { ...(current?.providers ?? {}) }
      // Repair a row that an earlier round-trip damaged: YAML 1.1 reads a bare
      // `off` key as boolean false, and a false key inside reasoningEfforts
      // makes the adapter reject every provider in this row. Also fill in the
      // thinking format older builds did not write, so the effort actually
      // reaches the model instead of being decoration.
      for (const [key, value] of Object.entries(providers)) {
        const efforts = value?.models?.[0]?.reasoningEfforts
        if (efforts) {
          const cleaned = {}
          for (const [effort, spelling] of Object.entries(efforts)) {
            if (effort === 'false' || effort === 'true') continue
            cleaned[effort] = spelling
          }
          providers[key] = {
            ...value,
            models: value.models.map((entry, index) =>
              index === 0 ? { ...entry, reasoningEfforts: cleaned } : entry),
          }
        }
      }
      providers[providerId] = {
        // One group for every locally hosted model keeps them together in the
        // menu instead of scattering a heading per file.
        displayName: '本地模型',
        api: 'openai-completions',
        baseURL: `http://127.0.0.1:${port}/v1`,
        // pi-ai's OpenAI-compatible path refuses a keyless route, and
        // llama-server ignores the header, so a placeholder satisfies it.
        headers: { Authorization: 'Bearer local' },
        compat: {
          supportsDeveloperRole: false,
          maxTokensField: 'max_tokens',
          // The model's chat template raises on any effort it does not know,
          // so the value has to travel as a template variable rather than as a
          // plain OpenAI field. `chat-template` does exactly that, and
          // `thinking.effort` resolves to the mapped wire value below.
          thinkingFormat: 'chat-template',
          chatTemplateKwargs: {
            reasoning_effort: { $var: 'thinking.effort' },
          },
        },
        models: [{
          id: model.id,
          // The readable file-derived name, not the raw filename: the menu entry
          // sits beside the group heading, so it should still say which model
          // this is once more than one is installed.
          name: displayNameOf(model.name),
          contextWindow: launch.contextSize,
          maxTokens: Math.min(8192, launch.contextSize),
          input: launch.mmproj ? ['text', 'image'] : ['text'],
          // Level names are pi-ai's, wire values are the template's. This
          // template accepts only xhigh/medium/low and raises otherwise, so
          // `high` maps to `xhigh` instead of being sent verbatim — sending
          // "high" returns HTTP 500 from llama-server.
          //
          // There is deliberately no `off` level. pi-ai resolves the
          // `thinking.enabled` template variable as `!!reasoningEffort`, and
          // the string "off" is truthy, so an Off selection would explicitly
          // switch thinking *on*; measured, it produced 305 tokens against 122
          // for the default. Thinking is turned off by the server flag instead
          // (see `buildArgv`), which is the only mechanism that actually works.
          //
          // Declared unconditionally, even while thinking is off. Withdrawing it
          // would hide the host's 推理等级 row, but that means rewriting this
          // config on every toggle, and the rewrite forces a client rebuild:
          // the open popover remounts, the outside-click handler sees a stale
          // node, and the menu closes under the user's cursor. A visible-but-
          // inert row is the cheaper trade.
          reasoningEfforts: { low: 'low', medium: 'medium', high: 'xhigh' },
        }],
      }
      return { ...current, providers }
    })

    return { ok: true, providerId }
  }

  /** Drop a previously registered provider. */
  const unregisterProvider = async (model) => {
    const editor = ctx.get('configEditor')
    if (!editor) return { ok: false }
    const target = editor.entries().find((entry) => entry.options?.id === 'llm-pi-ai')
    if (!target) return { ok: false }

    const providerId = `local-${model.id.replace(/_/g, '-')}`
    await editor.edit(target, (current) => {
      if (!current?.providers?.[providerId]) return current
      const providers = { ...current.providers }
      delete providers[providerId]
      return { ...current, providers }
    })
    return { ok: true }
  }

  /**
   * Recommend launch parameters from what the file actually declares.
   *
   * The rule that matters: every layer must fit on the GPU. Measured on this
   * machine, leaving 4 of 64 layers on CPU halves throughput, so "most layers
   * on GPU" is not a useful compromise — either all of them fit or the context
   * and KV type give way first.
   */
  const recommend = (info, hardware) => {
    const warnings = []
    const availableBytes =
      (hardware.vramMiB - hardware.reserveMiB) * 1024 * 1024

    // A companion projector shares the same budget.
    const weightsBytes = info.sizeBytes + (hardware.extraBytes ?? 0)
    const nativeCtx = info.contextTrain ?? 4096

    if (!info.kvLayerCount || !info.kvHeadCount || !info.keyLength) {
      // Without the attention fields there is no honest estimate to give.
      return {
        contextSize: null, kvType: null, gpuLayers: null,
        estimatedVramBytes: null, fitsEntirely: null,
        warnings: [...warnings, '这个模型缺少注意力相关的元数据，无法估算参数，请手动指定。'],
      }
    }

    // Standard context tiers, coarse enough to stay readable and covering the
    // whole range consumer cards reach. Anything else goes through a custom
    // value, so the list does not have to enumerate every number.
    const TIERS = [
      4096, 8192, 16384, 32768, 65536,
      131072, 262144, 524288, 1048576,
    ]

    /**
     * Largest tier that fits, or null.
     *
     * `headroomMiB` is what must stay free after the KV allocation. Measured on
     * this machine: a configuration that leaves under ~300 MiB free still
     * starts, but decode collapses from 33 to 13 tok/s — the compute buffers
     * end up spilling. So the estimate has to reserve that margin, not just
     * check that the arithmetic fits.
     */
    const fitTier = (info, kvType, availableBytes) => {
      const perToken = kvBytesPerToken(info, kvType)
      if (!perToken) return null
      const budget = availableBytes - weightsBytes
      if (budget <= 0) return null
      const maxTokens = Math.floor(budget / perToken)
      const usable = TIERS.filter((tier) => tier <= maxTokens && tier <= nativeCtx)
      if (usable.length === 0) return null
      return { kvType, perToken, contextSize: usable[usable.length - 1], maxTokens }
    }

    // q4_0 first: on this hardware it reaches a larger context with *more*
    // VRAM headroom than q8_0 at a smaller one, at the same decode speed.
    // q8_0 stays as the fallback when even a minimal q4_0 context would not fit.
    const ladder = ['q4_0', 'q8_0']
    let chosen = null
    for (const kvType of ladder) {
      const candidate = fitTier(info, kvType, availableBytes)
      if (candidate && candidate.contextSize >= 8192) {
        chosen = candidate
        break
      }
    }

    if (!chosen) {
      const shortfallGb = ((weightsBytes + 2 * 1024 ** 3 - availableBytes) / 1024 ** 3).toFixed(1)
      return {
        contextSize: null, kvType: null, gpuLayers: null,
        estimatedVramBytes: null, fitsEntirely: false, tiers: [],
        warnings: [
          `权重本身约 ${(weightsBytes / 1024 ** 3).toFixed(1)} GB，可用显存约 ${(availableBytes / 1024 ** 3).toFixed(1)} GB，放不下全部层。`,
          `按实测，部分层留在 CPU 会把速度砍到 1/8 以下。建议换更小的模型，或预留约 ${shortfallGb} GB。`,
        ],
      }
    }

    const kvBytes = chosen.perToken * chosen.contextSize
    const estimatedVramBytes = weightsBytes + kvBytes
    const tierList = TIERS.filter((t) => t <= chosen.contextSize && t <= nativeCtx)

    if (chosen.kvType === 'q4_0') {
      warnings.push('KV 用 q4_0：实测在本机比 q8_0 能开出更大上下文，显存余量也更足，解码速度相当。')
    }
    if (chosen.contextSize < nativeCtx) {
      warnings.push(`上下文受显存限制最多 ${chosen.contextSize}，低于模型原生上限 ${nativeCtx}。`)
    }

    return {
      contextSize: chosen.contextSize,
      kvType: chosen.kvType,
      gpuLayers: info.layerCount,
      estimatedVramBytes,
      fitsEntirely: true,
      tiers: tierList,
      // Budget facts the UI needs to offer a custom value honestly.
      maxContext: Math.min(chosen.maxTokens, nativeCtx),
      nativeContext: nativeCtx,
      kvBytesPerToken: Math.round(chosen.perToken),
      warnings,
    }
  }

  /**
   * Check a hand-entered context size against the same budget.
   *
   * A custom value is allowed to exceed the recommendation — the user may be
   * trading speed for length on purpose — but it must not silently exceed what
   * the model was trained for, and going past the VRAM budget is worth saying
   * out loud because it spills to shared memory instead of failing.
   */
  const checkCustomContext = (launch, size) => {
    const native = launch.nativeContext ?? null
    const max = launch.maxContext ?? null
    if (native && size > native) {
      return {
        ok: false,
        error: `超过模型原生上限 ${Math.round(native / 1024)}K`,
      }
    }
    if (max && size > max) {
      return {
        ok: true,
        warning: `超过显存预算（约 ${Math.round(max / 1024)}K），多出的部分会溢出到共享内存，速度会明显下降。`,
      }
    }
    return { ok: true }
  }

  /**
   * List one directory for the in-app file browser.
   *
   * Rendered entirely from the Host so the browser works on every platform:
   * the Electron `dialog` module is not reachable from a plugin here, and the
   * shipped directory pickers only choose directories, not files.
   */
  const browse = async (requested) => {
    // No path: the root listing, i.e. drives on Windows.
    if (typeof requested !== 'string' || requested === '') {
      const roots = process.platform === 'win32'
        ? (await listDrives()).map((p) => ({ name: p, path: p, kind: 'dir' }))
        : [{ name: '/', path: '/', kind: 'dir' }]
      return {
        ok: true,
        path: '',
        parent: null,
        home: homedir(),
        entries: roots,
      }
    }

    let info
    try {
      info = await stat(requested)
    } catch (error) {
      return { ok: false, error: `打不开这个位置：${error.code ?? error.message}` }
    }
    if (!info.isDirectory()) {
      return { ok: false, error: '这不是一个文件夹' }
    }

    let names
    try {
      names = await readdir(requested, { withFileTypes: true })
    } catch (error) {
      return { ok: false, error: `无法读取目录：${error.code ?? error.message}` }
    }

    const dirs = []
    const files = []
    for (const entry of names) {
      // Dot-prefixed entries stay hidden; this browser is for picking models.
      if (entry.name.startsWith('.')) continue
      const full = join(requested, entry.name)
      if (entry.isDirectory()) {
        dirs.push({ name: entry.name, path: full, kind: 'dir' })
      } else if (entry.isFile() && isModelFile(entry.name)) {
        let size = 0
        try {
          size = (await stat(full)).size
        } catch {
          /* unreadable file still lists */
        }
        files.push({ name: entry.name, path: full, kind: 'file', size })
      }
    }

    dirs.sort((a, b) => a.name.localeCompare(b.name))
    files.sort((a, b) => a.name.localeCompare(b.name))

    const parent = dirname(requested)
    return {
      ok: true,
      path: requested,
      // A drive root has no parent above it.
      parent: parent === requested ? null : parent,
      home: homedir(),
      entries: [...dirs, ...files],
    }
  }

  /** Route table: one POST endpoint, dispatched by `op`. */
  const handle = async (req, res) => {
    if (!allowOwnerRequest(req)) {
      sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' })
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'POST only' })
      return
    }

    let request
    try {
      const raw = await readBody(req)
      request = raw.trim() ? JSON.parse(raw) : {}
    } catch (error) {
      sendJson(res, 400, { ok: false, error: `bad request: ${error.message}` })
      return
    }

    try {
      sendJson(res, 200, await dispatch(request))
    } catch (error) {
      sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
    }
  }

  const dispatch = async ({ op, ...args }) => {
    switch (op) {
      // ---- model list ----
      case 'list': {
        const state = load()
        // Records written before GGUF parsing existed carry no metadata; fill
        // them in on first read so the card never shows a permanent `[—]`.
        let changed = false
        for (const model of state.models) {
          if (model.architecture) continue
          if (!existsSync(model.path)) continue
          const info = await readGguf(model.path)
          if (info.error) continue
          model.architecture = info.architecture
          model.sizeBytes = info.sizeBytes
          model.contextTrain = info.contextTrain
          changed = true
        }
        if (changed) save(state)
        return { ok: true, models: state.models, currentId: state.currentId }
      }

      // ---- file browser ----
      case 'browse':
        return browse(args.path)

      // ---- inspect a chosen file, before adding ----
      case 'inspect': {
        if (typeof args.path !== 'string' || !args.path) {
          return { ok: false, error: 'path required' }
        }
        const info = await readGguf(args.path)
        if (info.error) return { ok: false, error: info.error }

        if (info.role === 'projector') {
          return {
            ok: false,
            error: '这是视觉投影器（mmproj），不是主模型。请选择主模型文件，投影器会被自动关联。',
          }
        }
        if (info.role === 'embedding') {
          return {
            ok: false,
            error: `这是嵌入模型（${info.architecture}），用于检索和向量化，不能用来聊天。`,
          }
        }

        const vramMiB = await detectVramMiB()
        const hardware = {
          vramMiB,
          // Desktop compositing and other apps keep a slice; a flat reserve is
          // more honest than pretending the whole card is available.
          reserveMiB: vramMiB ? Math.min(RESERVE_MIB, Math.round(vramMiB * 0.2)) : 0,
        }

        const companions = await companionFiles(args.path, info)
        // The projector shares the same VRAM budget, so the preview must count
        // it: what the card promises has to be what `start` actually launches.
        const usableProjector = cfg.attachProjector
          ? companions.projector.find((p) => p.matches)
          : null
        const extraBytes = usableProjector ? usableProjector.sizeBytes : 0

        const budget = {
          vramMiB,
          reserveMiB: hardware.reserveMiB,
        }
        const plan = vramMiB
          ? recommend(info, { ...budget, extraBytes })
          : {
              contextSize: null, kvType: null, gpuLayers: null,
              estimatedVramBytes: null, fitsEntirely: null, tiers: [],
              warnings: ['没有探测到 NVIDIA 显卡，无法估算显存预算。'],
            }

        // Only mention the projector when it actually costs something. Naming a
        // price that is not charged made the card read as self-contradictory:
        // it warned about losing context in the same breath as recommending the
        // full 64K tier.
        if (usableProjector) {
          const without = vramMiB ? recommend(info, { ...budget, extraBytes: 0 }) : null
          const costs = without && plan.contextSize !== null
            && without.contextSize !== null
            && without.contextSize > plan.contextSize
          plan.warnings.unshift(
            costs
              ? `已计入视觉投影器 ${usableProjector.name}：上下文因此从 ${without.contextSize.toLocaleString()} 降到 ${plan.contextSize.toLocaleString()}。不想损失可把 attachProjector 设为 false。`
              : `已计入视觉投影器 ${usableProjector.name}（${(usableProjector.sizeBytes / 1024 ** 2).toFixed(0)} MB），不影响可用的上下文档位。`,
          )
        } else if (companions.projector.length && !cfg.attachProjector) {
          plan.warnings.unshift(
            '同目录有视觉投影器，但 attachProjector 已关闭，按纯文本启动。',
          )
        }

        const state = load()
        return {
          ok: true,
          info,
          plan,
          companions,
          hardware: { vramMiB, reserveMiB: hardware.reserveMiB },
          // Re-picking an installed file must not offer to add it twice.
          alreadyAdded: state.models.find((m) => m.path === args.path)?.id ?? null,
        }
      }

      // ---- register a model ----
      case 'add': {
        if (typeof args.path !== 'string' || !args.path) {
          return { ok: false, error: '请选择一个模型文件' }
        }
        if (!isModelFile(args.path)) {
          return {
            ok: false,
            error: `只接受 ${MODEL_EXTENSIONS.join(' / ')} 文件`,
          }
        }
        if (!existsSync(args.path)) {
          return { ok: false, error: '文件不存在，可能已被移动或删除' }
        }
        const state = load()
        if (state.models.some((m) => m.path === args.path)) {
          return { ok: false, error: '这个文件已经在列表里了' }
        }

        // Re-read rather than trusting the client: the record must stand on its
        // own, and a file can change between inspection and confirmation.
        const info = await readGguf(args.path)
        if (info.error) return { ok: false, error: info.error }
        if (info.role !== 'chat') {
          return {
            ok: false,
            error: info.role === 'projector'
              ? '这是视觉投影器，不是主模型'
              : '这是嵌入模型，不能用来聊天',
          }
        }

        const id = `m_${Date.now().toString(36)}`
        // A dedicated port from the start: the registered endpoint must not move
        // when the model is stopped and started again.
        const port = await findFreePort(cfg.portStart)
        if (port === null) return { ok: false, error: '找不到可用端口' }

        const model = {
          id,
          path: args.path,
          name: basename(args.path),
          addedAt: Date.now(),
          port,
          architecture: info.architecture,
          sizeBytes: info.sizeBytes,
          contextTrain: info.contextTrain,
        }
        state.models.push(model)
        save(state)

        // Register immediately so the model shows up in the picker even before
        // it is running — the user picks it first, then starts it.
        const launch = await launchParams(model)
        if (launch) {
          model.launch = launch
          save(state)
          await registerProvider(model, port, launch).catch(() => ({ ok: false }))
        }
        return { ok: true, id, port, canStart: Boolean(launch) }
      }

      // ---- remove a model ----
      case 'remove': {
        const state = load()
        const target = state.models.find((m) => m.id === args.id)

        // Never leave a process behind for a model that no longer exists.
        const entry = running.get(args.id)
        if (entry) {
          killTree(entry.proc.pid)
          running.delete(args.id)
        }
        if (target) await unregisterProvider(target).catch(() => ({ ok: false }))

        const before = state.models.length
        state.models = state.models.filter((m) => m.id !== args.id)
        if (state.currentId === args.id) state.currentId = null
        save(state)
        return { ok: true, removed: before - state.models.length }
      }

      // ---- turn vision (the projector) on or off ----
      case 'setProjector': {
        const state = load()
        const model = state.models.find((m) => m.id === args.id)
        if (!model) return { ok: false, error: '找不到这个模型' }
        const want = Boolean(args.enable)
        model.attachProjector = want
        // Recompute: the projector changes both the VRAM budget and the context
        // tiers the model can reach, so a stale launch would misreport both.
        const launch = await launchParams(model, true)
        if (!launch) return { ok: false, error: '重新计算启动参数失败' }
        if (want && !launch.mmprojAvailable) {
          model.attachProjector = false
          save(state)
          return { ok: false, error: '同目录没有找到维度匹配的视觉投影器' }
        }
        model.launch = launch
        save(state)
        if (running.has(model.id)) {
          return { ok: true, needsRestart: true, enabled: want }
        }
        await registerProvider(model, model.port, launch).catch(() => ({ ok: false }))
        return { ok: true, needsRestart: false, enabled: want }
      }

      // ---- expose the model to the local network ----
      case 'setLan': {
        const state = load()
        const model = state.models.find((m) => m.id === args.id)
        if (!model) return { ok: false, error: '找不到这个模型' }
        const enable = Boolean(args.enable)

        // Generate the key rather than asking for one, the way a hosted API
        // hands you a token.
        //
        // `sk-` is only a naming convention (OpenAI popularized it, DeepSeek and
        // most self-hosted gateways follow), and llama-server compares the
        // header verbatim — so the prefix adds no security. It is there so the
        // value is recognisable as a key instead of looking like noise.
        // 24 random bytes give 32 base64url characters, far past guessing range.
        const mint = () => `sk-${randomBytes(24).toString('base64url')}`

        let generated = null
        if (args.regenerateKey) {
          generated = mint()
          model.apiKey = generated
        } else if (typeof args.apiKey === 'string' && args.apiKey.trim()) {
          model.apiKey = args.apiKey.trim()
        }

        // Exposing a keyless endpoint puts the GPU on offer to anyone on the
        // same network, so mint a key instead of refusing the switch.
        if (enable && !model.apiKey) {
          generated = mint()
          model.apiKey = generated
        }

        model.lanAccess = enable
        save(state)

        // The bind address is a launch flag; a running server keeps the old one.
        if (running.has(model.id)) {
          const port = model.port
          await stop(state, model.id)
          const restarted = await start(load(), model.id, { exactPort: port })
          return {
            ok: restarted.ok,
            restarted: true,
            lanAccess: enable,
            apiKey: model.apiKey ?? null,
            generated,
            error: restarted.ok ? undefined : restarted.error,
          }
        }
        return {
          ok: true,
          needsRestart: false,
          lanAccess: enable,
          apiKey: model.apiKey ?? null,
          generated,
        }
      }

      // ---- turn the model's thinking on or off ----
      case 'setThinking': {
        const state = load()
        const model = state.models.find((m) => m.id === args.id)
        if (!model) return { ok: false, error: '找不到这个模型' }
        const disable = Boolean(args.disable)
        model.disableThinking = disable
        model.launch = { ...(model.launch ?? {}), disableThinking: disable }
        save(state)

        // No re-registration here on purpose. Rewriting the provider config to
        // withdraw the 推理等级 row forced a client rebuild, which remounted the
        // open popover and made its outside-click handler close the menu.
        //
        // `--reasoning` is a launch flag, so a live process keeps the old
        // behaviour: reload it the same way the 启动 button would.
        if (running.has(model.id)) {
          const port = model.port
          await stop(state, model.id)
          // Reuse the same port: a reload that quietly moved to a new one could
          // leave two servers alive at once.
          const restarted = await start(load(), model.id, { exactPort: port })
          return {
            ok: restarted.ok,
            restarted: true,
            disableThinking: disable,
            error: restarted.ok ? undefined : restarted.error,
          }
        }
        return { ok: true, needsRestart: false, disableThinking: disable }
      }

      // ---- override the architecture label shown on the card ----
      //
      // `general.architecture` is an internal llama.cpp id (`qwen35`), not a
      // product name. The file cannot tell us the marketing version, so this
      // stays a user-set label rather than a guess.
      case 'setArchLabel': {
        const state = load()
        const model = state.models.find((m) => m.id === args.id)
        if (!model) return { ok: false, error: '找不到这个模型' }
        const label = typeof args.label === 'string' ? args.label.trim() : ''
        if (label) model.archLabel = label
        else delete model.archLabel
        save(state)
        return { ok: true, archLabel: model.archLabel ?? null }
      }

      // ---- change the context a model launches with ----
      case 'setContext': {
        const state = load()
        const model = state.models.find((m) => m.id === args.id)
        if (!model) return { ok: false, error: '找不到这个模型' }
        const size = Math.round(Number(args.contextSize))
        if (!Number.isFinite(size) || size < 512) {
          return { ok: false, error: '上下文至少要 512' }
        }
        const check = checkCustomContext(model.launch ?? {}, size)
        if (!check.ok) return { ok: false, error: check.error }

        // Restarting is the only way the new size takes effect, so store the
        // override on the record and let the next start rebuild its argv.
        model.contextSize = size
        model.launch = { ...(model.launch ?? {}), contextSize: size }
        save(state)
        if (running.has(model.id)) {
          return { ok: true, needsRestart: true, contextSize: size, warning: check.warning }
        }
        await registerProvider(model, model.port, model.launch).catch(() => ({ ok: false }))
        return { ok: true, needsRestart: false, contextSize: size, warning: check.warning }
      }

      // ---- pick the active model ----
      case 'select': {
        const state = load()
        if (!state.models.some((m) => m.id === args.id)) {
          return { ok: false, error: 'unknown model' }
        }
        state.currentId = args.id
        save(state)
        return { ok: true }
      }

      // ---- diagnostics: what the Host actually registered ----
      case 'providers': {
        const llm = ctx.get('llm')
        if (!llm) return { ok: false, error: 'llm service unavailable' }
        let providers = []
        try {
          providers = llm.listProviders?.() ?? []
        } catch (error) {
          return { ok: false, error: String(error?.message ?? error) }
        }
        let models = []
        try {
          models = await llm.listModels?.() ?? []
        } catch (error) {
          models = [`error: ${error?.message ?? error}`]
        }
        return { ok: true, providers, models }
      }

      // ---- diagnostics: does 推理等级 actually reach the model ----
      case 'reasoningProbe': {
        const llm = ctx.get('llm')
        if (!llm) return { ok: false, error: 'llm service unavailable' }
        const state = load()
        const model = state.models.find((m) => m.id === args.id)
        if (!model) return { ok: false, error: '找不到这个模型' }
        const providerId = `local-${model.id.replace(/_/g, '-')}`
        const prompt = '9.11 和 9.9 哪个大？简短说明理由。'
        const efforts = [null, 'low', 'medium', 'high']
        const results = []

        for (const effort of efforts) {
          const started = Date.now()
          let textChars = 0
          let reasoningChars = 0
          let events = 0
          let error = null
          try {
            const options = {
              provider: providerId,
              model: model.id,
              messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
              maxTokens: 400,
            }
            if (effort) options.reasoningEffort = effort
            const stream = await llm.stream(options)
            for await (const event of stream) {
              events += 1
              // Harvest whatever text the adapter reports; the shape differs
              // between delta and final forms, so accept both.
              const walk = (value) => {
                if (!value || typeof value !== 'object') return
                for (const [key, inner] of Object.entries(value)) {
                  if (typeof inner === 'string') {
                    if (key === 'reasoning' || key === 'reasoningText' || key === 'thinking') {
                      reasoningChars += inner.length
                    } else if (key === 'text' || key === 'delta') {
                      textChars += inner.length
                    }
                  } else if (typeof inner === 'object') walk(inner)
                }
              }
              walk(event)
            }
          } catch (caught) {
            error = String(caught?.message ?? caught)
          }
          results.push({
            effort: effort ?? '(默认)',
            ms: Date.now() - started,
            events,
            textChars,
            reasoningChars,
            error,
          })
        }
        return { ok: true, results }
      }

      // ---- start / stop / status ----
      case 'status': {
        pruneRunning()
        const snapshot = runningSnapshot()
        const state = load()
        // Addresses another machine could reach, for the card to print once LAN
        // access is on. Loopback and link-local entries are not useful there.
        const lanAddresses = []
        for (const list of Object.values(networkInterfaces())) {
          for (const item of list ?? []) {
            if (item.family !== 'IPv4' || item.internal) continue
            if (item.address.startsWith('169.254.')) continue
            lanAddresses.push(item.address)
          }
        }
        return {
          ok: true,
          running: snapshot,
          // A model whose recorded port answers but has no live handle belongs
          // to a previous session; report it rather than pretending it is ours.
          stale: state.models
            .filter((m) => m.runtime && !running.has(m.id))
            .map((m) => ({ id: m.id, pid: m.runtime.pid, port: m.runtime.port })),
          serverExe: cfg.serverExe,
          serverExeFound: existsSync(cfg.serverExe),
          lanAddresses,
          // Keys are shown once, on generation. The card needs to know whether
          // one exists, not what it is.
          apiKeys: Object.fromEntries(
            state.models.map((m) => [m.id, m.apiKey ? `…${m.apiKey.slice(-4)}` : null]),
          ),
        }
      }

      case 'start': {
        if (typeof args.id !== 'string') return { ok: false, error: 'id required' }
        return start(load(), args.id)
      }

      case 'stop': {
        if (typeof args.id !== 'string') return { ok: false, error: 'id required' }
        return stop(load(), args.id)
      }

      default:
        return { ok: false, error: `unknown op: ${String(op)}` }
    }
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/local-models/api',
        handler: handle,
      }),
    'dsh-local-models: bridge',
  )

  // Reclaim anything a previous session left running, then own the cleanup of
  // whatever this session starts.
  ctx.effect(() => {
    void (async () => {
      const state = load()
      await reclaimOrphans(state).catch(() => {})

      // Keep the picker in sync with the store: a model that has no port or no
      // registration is invisible in the menu, which looks like the plugin lost
      // it. Repair both, then start the selected model if autoStart is on.
      let changed = false
      for (const model of state.models) {
        if (!model.port) {
          const port = await findFreePort(cfg.portStart)
          if (port === null) continue
          model.port = port
          changed = true
        }
        // A cached launch from an older build lacks the budget fields the
        // custom-context check needs, so treat it as stale and recompute.
        // `== null` covers both undefined and the null the planner emits when a
        // figure is unavailable.
        const stale = !model.launch || model.launch.nativeContext == null
        const launch = stale ? (await launchParams(model, true)) : model.launch
        if (!launch) continue
        if (stale) { model.launch = launch; changed = true }
        await registerProvider(model, model.port, launch).catch(() => ({ ok: false }))
      }
      if (changed) save(state)

      if (!cfg.autoStart) return
      const target = state.models.find((m) => m.id === state.currentId) ?? state.models[0]
      if (!target) return
      await start(load(), target.id).catch(() => {})
    })()
    return () => {
      for (const [, entry] of running) killTree(entry.proc.pid)
      running.clear()
    }
  }, 'dsh-local-models: process lifetime')

  ctx.logger?.info?.('local-models ready — POST /local-models/api')
}
