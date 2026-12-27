import { amdDevices, nvidiaDevices } from './memory.js'
import { engineDevices, inventory, selectHardware } from './devices.js'
import { statSync, existsSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { freemem, homedir, totalmem, cpus } from 'node:os'
import { delimiter, dirname, extname, join } from 'node:path'
import { execFile } from 'node:child_process'
import { connect } from 'node:net'
import { promisify } from 'node:util'
import { fileRole, roleNames } from './model-files.js'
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

async function adapters() {
  if (process.platform === 'win32') {
    // The volatile video map lists active display adapters. Each additional output
    // has its own subkey, so only read the primary one per adapter.
    const raw = await runQuiet(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        String.raw`
      [Console]::OutputEncoding=[Text.Encoding]::UTF8
      $video=Get-ItemProperty -LiteralPath 'HKLM:\HARDWARE\DEVICEMAP\VIDEO'
      $video.psobject.Properties | Where-Object { $_.Name -like '\Device\Video*' -and $_.Value -like '*\Control\Video\*\0000' } |
        ForEach-Object { Get-ItemProperty -LiteralPath ($_.Value -replace '^\\Registry\\Machine','HKLM:') } |
        Select-Object DriverDesc,MatchingDeviceId,'HardwareInformation.qwMemorySize' | ConvertTo-Json -Compress`,
      ],
      4500,
    )
    try {
      return [JSON.parse(raw)]
        .flat()
        .filter((x) => x?.DriverDesc)
        .map((x) => {
          const bytes = x['HardwareInformation.qwMemorySize']
          return {
            name: x.DriverDesc,
            id: x.MatchingDeviceId,
            source: 'windows',
            ...(bytes > 0 ? { totalMiB: bytes / 2 ** 20, memoryKind: 'dedicated' } : {}),
          }
        })
    } catch {
      return []
    }
  }
  if (process.platform === 'linux') {
    const raw = await runQuiet('lspci', ['-D'], 2000)
    return raw.split('\n').flatMap((line) => {
      const m = /^(\S+) (?:VGA compatible controller|3D controller|Display controller): (.+)/.exec(
        line,
      )
      return m ? [{ id: m[1], bus: m[1], name: m[2], source: 'pci' }] : []
    })
  }
  if (process.platform === 'darwin') {
    const raw = await runQuiet('system_profiler', ['SPDisplaysDataType', '-json'], 5000)
    try {
      return JSON.parse(raw).SPDisplaysDataType.map((x) => ({
        name: x.sppci_model || x._name,
        id: x._name,
        source: 'macOS',
        memoryKind: process.arch === 'arm64' ? 'unified' : 'unknown',
      }))
    } catch {
      return []
    }
  }
  return []
}
async function nvidiaCards() {
  const query = async (fields) =>
    runQuiet('nvidia-smi', ['--query-gpu=' + fields, '--format=csv,noheader,nounits'], 3000)
  const fields = 'name,memory.total,memory.free,memory.used,uuid,driver_version'
  const full = await query(fields + ',compute_cap,index,pci.bus_id')
  if (full) return nvidiaDevices(full)
  // Older drivers may reject the compute_cap field entirely.
  return nvidiaDevices(await query(fields))
}
async function listDevices(path, uuid) {
  if (!path) return []
  try {
    const { stdout, stderr } = await execFileAsync(path, ['--list-devices'], {
      windowsHide: true,
      // On Windows a cold CUDA driver took 9.8 s here, then 0.3 s warm.
      // A five-second kill makes a usable device look unsupported.
      timeout: process.platform === 'win32' ? 15000 : 5000,
      env: uuid ? { ...process.env, CUDA_VISIBLE_DEVICES: uuid } : process.env,
    })
    return engineDevices(stdout + '\n' + stderr)
  } catch {
    return []
  }
}

export function createDetector(engines) {
  let osCards,
    osAt = 0,
    cached,
    key,
    at = 0
  return async (refresh = false) => {
    if (!osCards || Date.now() - osAt > 60000) {
      osAt = Date.now()
      osCards = adapters()
    }
    const [ram, nvidia, amd, os] = await Promise.all([
      systemMemory(),
      nvidiaCards(),
      runQuiet(
        'rocm-smi',
        ['--showmeminfo', 'vram', 'gtt', '--showproductname', '--showbus'],
        3500,
      ).then(amdDevices),
      osCards,
    ])
    const llama = engines?.exe(),
      tandem = engines?.exe('tandem')
    const next = JSON.stringify([
      llama,
      tandem,
      nvidia.map((x) => [x.uuid, x.driver]),
      os.map((x) => x.id),
    ])
    // Listing backends can create a short-lived GPU context. Reuse topology while polling.
    if (!cached || key !== next || Date.now() - at > (nvidia.length ? 60000 : 5000) || refresh) {
      key = next
      at = Date.now()
      cached = Promise.all(
        [llama, tandem].map(async (path) => {
          const rows = await listDevices(path)
          const visible = {}
          if (
            path &&
            process.env.CUDA_VISIBLE_DEVICES == null &&
            nvidia.length > 1 &&
            rows.some((d) => d.backend === 'cuda')
          ) {
            await Promise.all(
              nvidia
                .filter((x) => x.uuid)
                .map(async (x) => {
                  const isolated = await listDevices(path, x.uuid)
                  visible[x.uuid] = isolated.some((d) => d.token === 'CUDA0' && d.name === x.name)
                }),
            )
          }
          return { rows, visible }
        }),
      )
    }
    const [main, hybrid] = await cached
    const result = inventory({
      ram,
      nvidia: nvidia.map((d) => {
        const masked = process.env.CUDA_VISIBLE_DEVICES != null
        const restricted =
          masked &&
          (nvidia.filter((x) => x.name === d.name).length > 1 ||
            (!main.rows.some((x) => x.backend === 'cuda' && x.name === d.name) &&
              !hybrid.rows.some((x) => x.backend === 'cuda' && x.name === d.name)))
        return {
          ...d,
          restricted,
          visible: main.visible[d.uuid],
          tandemVisible: hybrid.visible[d.uuid],
        }
      }),
      amd,
      adapters: os,
      listed: main.rows,
      tandem: hybrid.rows,
      hasLlama: !!llama,
      hasTandem: !!tandem,
      unified: process.platform === 'darwin' && process.arch === 'arm64',
    })
    result.devices.find((d) => d.id === 'cpu').model = cpus()[0]?.model
    return result
  }
}
async function detectHardware(cpuOnly = false) {
  const data = cpuOnly ? inventory({ ram: await systemMemory() }) : await createDetector()()
  return selectHardware(data, { backend: cpuOnly ? 'cpu' : 'auto' })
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
const browse = async (requested, directoriesOnly = false, basalt = false, header) => {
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
  const extras = []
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
      const row = { name: entry.name, path: full, kind: 'file', size }
      if (header && isModelFile(entry.name)) {
        const info = await header(full).catch((e) => ({ error: e.message }))
        const role = fileRole(entry.name, info)
        if (role !== 'chat') {
          extras.push({ ...row, role, reason: info.error || roleNames[role] })
          continue
        }
      }
      files.push(row)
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
    extras,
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
