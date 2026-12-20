import { cardMemory, nvidiaHardware } from './memory.js'
import { statSync, existsSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { freemem, homedir, totalmem } from 'node:os'
import { delimiter, dirname, extname, join } from 'node:path'
import { execFile } from 'node:child_process'
import { connect } from 'node:net'
import { promisify } from 'node:util'
const execFileAsync = promisify(execFile)
const MODEL_EXTENSIONS = ['.gguf']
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

/**
 * First free port at or above `start`, scanning a bounded range.
 *
 * `taken` holds ports already promised to other models. A port probes as free
 * while its model is stopped, so without this every model added in one session
 * received the same port — and the model picker then pointed every entry at
 * whichever model happened to be running.
 */
async function findFreePort(start, taken = null) {
  for (let port = start; port <= 65535 && port < start + 100; port += 1) {
    if (taken?.has(port)) continue
    if (!(await probePort(port))) return port
  }
  return null
}
async function runQuiet(cmd, args, timeoutMs = 8000) {
  try {
    const { stdout } = await execFileAsync(cmd, args, { timeout: timeoutMs, windowsHide: true })
    return String(stdout ?? '')
  } catch {
    return ''
  }
}

// Windows can report successful CUDA allocations backed by system RAM.
// Query only the newly launched process, once before declaring it ready.
export async function processGpuMemory(pid) {
  if (process.platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0) return null
  const raw = await runQuiet('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory -Filter "Name LIKE 'pid_${pid}_%'" | Where-Object { $_.Name.StartsWith('pid_${pid}_') } | Sort-Object DedicatedUsage -Descending | Select-Object -First 1 DedicatedUsage,SharedUsage | ConvertTo-Json -Compress`,
  ])
  try {
    const { DedicatedUsage, SharedUsage } = JSON.parse(raw)
    if (![DedicatedUsage, SharedUsage].every((n) => Number.isSafeInteger(n) && n >= 0)) return null
    return { dedicatedMiB: DedicatedUsage / 2 ** 20, sharedMiB: SharedUsage / 2 ** 20 }
  } catch {
    return null
  }
}

// Keep physical RAM counters separate from the launch planner's headroom.
async function systemMemory() {
  const totalMiB = Math.round(totalmem() / 2 ** 20)
  let available = freemem() / 2 ** 20
  if (process.platform === 'linux') {
    try {
      const text = await readFile('/proc/meminfo', 'utf8')
      const match = /^MemAvailable:\s+(\d+) kB/m.exec(text)
      if (match) available = Number(match[1]) / 1024
    } catch {
      // Some containers do not expose /proc. Fall back to os.freemem().
    }
  }
  const freeMiB = Math.min(totalMiB, Math.max(0, Math.round(available)))
  return { totalMiB, freeMiB, usedMiB: totalMiB - freeMiB, sampledAt: Date.now() }
}

/** First `(B)` figure on the line carrying `label`, or null. */
function pickBytes(text, label) {
  const line = text.split('\n').find((row) => row.includes(label))
  if (!line) return null
  const match = /\(B\):\s*(\d+)/.exec(line)
  return match ? Number.parseInt(match[1], 10) : null
}

/** AMD budget through rocm-smi; null when no AMD tooling answers. */
async function detectAmdBudget(ramBudgetMiB) {
  const vramText = await runQuiet('rocm-smi', ['--showmeminfo', 'vram'])
  const gttText = await runQuiet('rocm-smi', ['--showmeminfo', 'gtt'])
  if (!vramText && !gttText) return null
  const total = pickBytes(vramText, 'VRAM Total Memory')
  const used = pickBytes(vramText, 'VRAM Total Used Memory')
  const dedicated = (total ?? 0) - (used ?? 0)
  const MiB = 1024 ** 2
  const card = cardMemory(
    total / MiB,
    used == null ? null : used / MiB,
    used == null ? null : dedicated / MiB,
  )
  const shared =
    (pickBytes(gttText, 'GTT Total Memory') ?? 0) -
    (pickBytes(gttText, 'GTT Total Used Memory') ?? 0)
  if (dedicated <= 0 && shared <= 0) return null
  const productText = await runQuiet('rocm-smi', ['--showproductname'])
  const model = /Card model:\s*(.+)/.exec(productText)?.[1]?.trim()
  // On an integrated part the carve-out is a token 512 MiB and the real pool is
  // GTT, which is the same RAM the kernel hands out — so the smaller of the two
  // is the honest figure. Promising the sum would double-count.
  const budgetMiB = Math.min(Math.round((dedicated + shared) / 1024 ** 2), ramBudgetMiB)
  if (budgetMiB <= 0) return null
  return {
    vramMiB: budgetMiB,
    ...card,
    source: 'rocm-smi',
    name: model ?? 'AMD GPU',
    backend: shared > dedicated ? 'vulkan' : 'rocm',
  }
}

/** Everything the budget engine needs to know about this machine. */
async function detectHardware(cpuOnly = false) {
  const ram = await systemMemory()
  // Reserve 15% for the desktop and compute buffers only when planning a launch.
  const ramBudgetMiB = Math.round(ram.freeMiB * 0.85)
  if (!cpuOnly) {
    const nvidia = await runQuiet('nvidia-smi', [
      '--query-gpu=name,memory.total,memory.free,memory.used,uuid',
      '--format=csv,noheader,nounits',
    ])
    const gpu = nvidiaHardware(nvidia) ?? (await detectAmdBudget(ramBudgetMiB))
    if (gpu) return { ...gpu, ram }
  }
  return {
    ram,
    totalMiB: ram.totalMiB,
    vramMiB: ramBudgetMiB,
    freeMiB: ram.freeMiB,
    source: 'system-ram',
    name: 'CPU',
    backend: 'cpu',
  }
}
async function readCmdline(pid) {
  try {
    if (process.platform === 'linux') {
      const raw = await readFile(`/proc/${pid}/cmdline`, 'utf8')
      const text = raw.split('\0').join(' ').trim()
      return text || null
    }
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
        ],
        { timeout: 8000, windowsHide: true },
      )
      return String(stdout).trim() || null
    }
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'command='], {
      timeout: 8000,
    })
    return String(stdout).trim() || null
  } catch {
    return null
  }
}

/**
 * Find llama-server: the configured path, then $LLAMA_SERVER, then the managed
 * `bin` directory beside the model store, then every PATH entry.
 *
 * A machine-wide install therefore needs no configuration at all, which is the
 * difference between a plugin that works on first launch and one that fails
 * with "找不到 llama-server". Null means genuinely absent.
 */
function resolveServerExe(cfg, storeDir) {
  const exe = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
  const candidates = []
  if (cfg.serverExe) candidates.push(cfg.serverExe)
  if (process.env.LLAMA_SERVER) candidates.push(process.env.LLAMA_SERVER)
  candidates.push(join(storeDir, 'bin', exe))
  for (const dir of String(process.env.PATH ?? '').split(delimiter)) {
    if (dir) candidates.push(join(dir, exe))
  }
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
    } catch {
      /* an unreadable PATH entry is not an error */
    }
  }
  return null
}
function isModelFile(name) {
  return MODEL_EXTENSIONS.includes(extname(name).toLowerCase())
}
const browse = async (requested, directoriesOnly = false, basalt = false) => {
  // No path: the root listing, i.e. drives on Windows.
  if (typeof requested !== 'string' || requested === '') {
    const roots =
      process.platform === 'win32'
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
    } else if (
      !directoriesOnly &&
      entry.isFile() &&
      ((basalt && /\.basalt$/i.test(entry.name)) || (basalt !== true && isModelFile(entry.name)))
    ) {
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

export {
  probePort,
  findFreePort,
  detectHardware,
  readCmdline,
  resolveServerExe,
  isModelFile,
  browse,
  runQuiet,
}
