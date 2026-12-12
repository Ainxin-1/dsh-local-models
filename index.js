/**
 * dsh-local-models — Host half.
 *
 * Fork of Ainxin-1/dsh-local-models (MIT). Every surface described in
 * docs/DETAIL.md is implemented: GGUF metadata, the budget engine, llama-server
 * process control, automatic provider registration and the web panel.
 *
 * Local additions (see docs/FORK.md): vendor-agnostic budget detection (NVIDIA,
 * AMD discrete and AMD integrated parts), a configurable backend / device /
 * extra argv, binary auto-discovery, and a CPU-only fallback.
 */

import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { readFile, readdir, rename, stat, unlink } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { freemem, homedir, networkInterfaces, totalmem } from 'node:os'
import { randomBytes, randomUUID } from 'node:crypto'
import { basename, delimiter, dirname, extname, join } from 'node:path'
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
  // Path to llama-server. Empty means "search for it": the plugin then looks at
  // $LLAMA_SERVER, <modelsDir>/bin/llama-server and every PATH entry, so a
  // system-wide install needs no configuration at all.
  serverExe: '',
  // Backend hint. `auto` lets llama-server pick whatever the binary was built
  // with; `cpu` forces zero offloaded layers, which is the only way to run on a
  // machine with no supported accelerator.
  backend: 'auto',
  // Passed through as `--device` when set (e.g. 'Vulkan0' or 'Vulkan0,Vulkan1').
  device: '',
  // Overrides the computed layer count. null keeps the recommendation.
  gpuLayers: null,
  // Manual budget in MiB, for cards or drivers the probes cannot read. 0 keeps
  // whatever was detected.
  vramOverrideMiB: 0,
  // Extra argv tokens, one per entry (no shell splitting). Useful for a backend
  // flag this plugin does not model, e.g. '-fa' or '--no-mmap'.
  extraArgs: [],
  // Draft-head speculative decoding. Combining MTP with ngram is the only
  // combination that pays: measured on a 27B with an MTP file, ngram alone came
  // out at 0.98x, MTP alone at 0.21x, and the two together at 1.43-1.73x.
  //
  // It costs memory for the verify pass, and that memory scales with context:
  // 15K ran at 61 t/s while 16K collapsed to 11 t/s. `speculativeContext` caps
  // the context while this is on, so the two settings cannot fight each other.
  speculativeDecode: true,
  // Ceiling for the context while drafting is on. `null` derives one from the
  // model's own budget instead of carrying a number that only suits one model:
  // the verify pass needs roughly 5% more room than plain decoding, measured on
  // the 27B where the budget was 50534 and 48K ran while 50K collapsed. Set a
  // number here to override that.
  speculativeContext: null,
  // Drafts per step. 1 is the memory-cheap setting; raise it for more speed on
  // a card with headroom. It trades against the context ceiling above.
  speculativeDrafts: 1,
  // Hugging Face access token, only needed for gated or private repositories.
  // $HF_TOKEN / $HUGGING_FACE_HUB_TOKEN are read when this is empty.
  hfToken: '',
  // Default relay for the panel's one-click provider setup. Empty disables the
  // prefill but the field stays usable.
  relayUrl: '',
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

/**
 * Ids that a chat-completions endpoint lists but that no chat turn can use:
 * embeddings, rerankers, speech, and image/video generators. A relay publishes
 * all of them from the same catalogue, so the picker has to drop them by name.
 */
const NON_CHAT_MODEL = /embed|rerank|tts|asr|whisper|sdxl|flux|lyria|bge|clip|cosyvoice|sensevoice|image|audio|video/i

/**
 * Downloadable models, mirror-first.
 *
 * `bytes` is the published `x-linked-size`: a finished `.part` is verified
 * against it instead of trusted, and a mismatch keeps the partial file so the
 * next attempt resumes. The table is the same one install.sh offers, so the
 * panel and the installer never disagree.
 */
const CATALOG = `
qwen3-0.6b|unsloth/Qwen3-0.6B-GGUF|Qwen3-0.6B-Q4_K_M.gguf|396705472|0.4 GB · 最快，用于验证链路
qwen3-1.7b|unsloth/Qwen3-1.7B-GGUF|Qwen3-1.7B-Q4_K_M.gguf|1107409472|1.1 GB · 通用小模型
qwen3-4b|unsloth/Qwen3-4B-GGUF|Qwen3-4B-Q4_K_M.gguf|2497281312|2.5 GB · 推荐起步
qwen3-8b|unsloth/Qwen3-8B-GGUF|Qwen3-8B-Q4_K_M.gguf|5027784512|5.0 GB · 8 GB 内存可跑
qwen3-14b|unsloth/Qwen3-14B-GGUF|Qwen3-14B-Q4_K_M.gguf|9001753984|9.0 GB · 需 16 GB 内存
qwen3-32b|unsloth/Qwen3-32B-GGUF|Qwen3-32B-Q4_K_M.gguf|19762150048|19.8 GB · 需 32 GB 内存
qwen3-30b-a3b|unsloth/Qwen3-30B-A3B-GGUF|Qwen3-30B-A3B-Q4_K_M.gguf|18556686912|18.6 GB · MoE，激活 3B
qwen2.5-0.5b|Qwen/Qwen2.5-0.5B-Instruct-GGUF|qwen2.5-0.5b-instruct-q4_k_m.gguf|491400032|0.5 GB
qwen2.5-1.5b|Qwen/Qwen2.5-1.5B-Instruct-GGUF|qwen2.5-1.5b-instruct-q4_k_m.gguf|1117320736|1.1 GB
qwen2.5-3b|Qwen/Qwen2.5-3B-Instruct-GGUF|qwen2.5-3b-instruct-q4_k_m.gguf|2104932768|2.1 GB
qwen2.5-7b|bartowski/Qwen2.5-7B-Instruct-GGUF|Qwen2.5-7B-Instruct-Q4_K_M.gguf|4683074240|4.7 GB
qwen2.5-coder-1.5b|bartowski/Qwen2.5-Coder-1.5B-Instruct-GGUF|Qwen2.5-Coder-1.5B-Instruct-Q4_K_M.gguf|986048800|1.0 GB · 写代码
qwen2.5-coder-7b|Qwen/Qwen2.5-Coder-7B-Instruct-GGUF|qwen2.5-coder-7b-instruct-q4_k_m.gguf|4683073536|4.7 GB · 写代码
qwen2.5-coder-14b|bartowski/Qwen2.5-Coder-14B-Instruct-GGUF|Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf|8988111072|9.0 GB · 写代码
deepseek-r1-qwen-1.5b|bartowski/DeepSeek-R1-Distill-Qwen-1.5B-GGUF|DeepSeek-R1-Distill-Qwen-1.5B-Q4_K_M.gguf|1117320800|1.1 GB · 带推理
deepseek-r1-qwen-7b|bartowski/DeepSeek-R1-Distill-Qwen-7B-GGUF|DeepSeek-R1-Distill-Qwen-7B-Q4_K_M.gguf|4683073504|4.7 GB · 带推理
deepseek-r1-0528-qwen3-8b|unsloth/DeepSeek-R1-0528-Qwen3-8B-GGUF|DeepSeek-R1-0528-Qwen3-8B-Q4_K_M.gguf|5027785216|5.0 GB · 带推理
llama-3.2-1b|bartowski/Llama-3.2-1B-Instruct-GGUF|Llama-3.2-1B-Instruct-Q4_K_M.gguf|807694464|0.8 GB
llama-3.2-3b|bartowski/Llama-3.2-3B-Instruct-GGUF|Llama-3.2-3B-Instruct-Q4_K_M.gguf|2019377696|2.0 GB
gemma-2-2b|bartowski/gemma-2-2b-it-GGUF|gemma-2-2b-it-Q4_K_M.gguf|1708582752|1.7 GB
gemma-3-4b|unsloth/gemma-3-4b-it-GGUF|gemma-3-4b-it-Q4_K_M.gguf|2489894016|2.5 GB · 多模态
phi-4-mini|bartowski/microsoft_Phi-4-mini-instruct-GGUF|microsoft_Phi-4-mini-instruct-Q4_K_M.gguf|2491874688|2.5 GB
mistral-7b-v0.3|bartowski/Mistral-7B-Instruct-v0.3-GGUF|Mistral-7B-Instruct-v0.3-Q4_K_M.gguf|4372812000|4.4 GB
`.trim().split('\n').map((line) => {
  const [alias, repo, file, bytes, note] = line.split('|')
  return { alias, repo, file, bytes: Number(bytes), note }
})

/**
 * Candidate URLs for one model, in the order they are tried.
 *
 * `HF_ENDPOINT` wins when set, then the two China mirrors, then upstream. The
 * mirrors serve identical bytes; ModelScope uses `/resolve/master/` while the
 * Hugging Face protocol uses `/resolve/main/`.
 */
function mirrorUrls(repo, file) {
  const urls = []
  const endpoint = (process.env.HF_ENDPOINT ?? '').trim().replace(/\/+$/, '')
  if (endpoint) urls.push(`${endpoint}/${repo}/resolve/main/${file}`)
  urls.push(`https://hf-mirror.com/${repo}/resolve/main/${file}`)
  urls.push(`https://modelscope.cn/models/${repo}/resolve/master/${file}`)
  urls.push(`https://huggingface.co/${repo}/resolve/main/${file}`)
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
  const token = (cfg.hfToken || process.env.HF_TOKEN || process.env.HUGGING_FACE_HUB_TOKEN || '').trim()
  return token ? { authorization: `Bearer ${token}` } : {}
}

/** GET one API path from the first base that answers. Throws a readable error. */
async function hfApiGet(cfg, path, timeoutMs = 20000) {
  let lastError = ''
  for (const base of hfApiBases()) {
    try {
      const res = await fetch(base + path, {
        headers: { accept: 'application/json', ...hfAuthHeader(cfg) },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (res.status === 401 || res.status === 403) {
        throw new Error(`Hugging Face 返回 ${res.status}：该仓库需要访问令牌，请在插件配置里填 hfToken（或设置环境变量 HF_TOKEN）`)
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

/** Read a JSON file, returning `fallback` when it is absent or unreadable. */
function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

/** Write JSON with a trailing newline so diffs stay readable. */
function writeJson(path, value, mode = 0o644) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode })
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

/** KV cache element types llama-server accepts. */
const KV_TYPES = ['f16', 'q8_0', 'q4_0']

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

/**
 * First free port at or above `start`, scanning a bounded range.
 *
 * `taken` holds ports already promised to other models. A port probes as free
 * while its model is stopped, so without this every model added in one session
 * received the same port — and the model picker then pointed every entry at
 * whichever model happened to be running.
 */
async function findFreePort(start, taken = null) {
  for (let port = start; port < start + 100; port += 1) {
    if (taken?.has(port)) continue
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
 * Three sources are probed, most trustworthy first:
 *   1. nvidia-smi — a dedicated pool, total plus free;
 *   2. amd-smi / rocm-smi — a discrete card reports VRAM, an integrated part
 *      reports a small carve-out plus a large GTT window backed by system RAM,
 *      so its budget is `carve-out + GTT` capped by what the kernel can still
 *      hand out;
 *   3. the kernel itself — no accelerator, which is still a usable budget for
 *      CPU inference.
 *
 * The figure is a budget (bytes the model may occupy), not the size of the
 * card, and `source` travels with it so the panel can say where the number came
 * from instead of presenting a guess as a measurement.
 */
async function runQuiet(cmd, args, timeoutMs = 8000) {
  try {
    const { stdout } = await execFileAsync(cmd, args, { timeout: timeoutMs, windowsHide: true })
    return String(stdout ?? '')
  } catch {
    return ''
  }
}

/** Total and available system RAM in MiB, from /proc/meminfo or os. */
async function systemBudgetMiB() {
  const totalMiB = Math.round(totalmem() / 1024 ** 2)
  try {
    const text = await readFile('/proc/meminfo', 'utf8')
    const available = /^MemAvailable:\s+(\d+) kB/m.exec(text)
    if (available) {
      // 0.85: leave the desktop and the model's own compute buffers room; a
      // budget taken to the last MiB ends in swap thrash, not a faster answer.
      return { totalMiB, freeMiB: Math.round((Number(available[1]) / 1024) * 0.85) }
    }
  } catch {
    /* not Linux, or unreadable */
  }
  return { totalMiB, freeMiB: Math.round(Math.max(0, freemem() / 1024 ** 2) * 0.85) }
}

/** First `(B)` figure on the line carrying `label`, or null. */
function pickBytes(text, label) {
  const line = text.split('\n').find((row) => row.includes(label))
  if (!line) return null
  const match = /\(B\):\s*(\d+)/.exec(line)
  return match ? Number.parseInt(match[1], 10) : null
}

/** AMD budget through rocm-smi; null when no AMD tooling answers. */
async function detectAmdBudget() {
  const vramText = await runQuiet('rocm-smi', ['--showmeminfo', 'vram'])
  const gttText = await runQuiet('rocm-smi', ['--showmeminfo', 'gtt'])
  if (!vramText && !gttText) return null
  const dedicated = (pickBytes(vramText, 'VRAM Total Memory') ?? 0)
    - (pickBytes(vramText, 'VRAM Total Used Memory') ?? 0)
  const shared = (pickBytes(gttText, 'GTT Total Memory') ?? 0)
    - (pickBytes(gttText, 'GTT Total Used Memory') ?? 0)
  if (dedicated <= 0 && shared <= 0) return null
  const productText = await runQuiet('rocm-smi', ['--showproductname'])
  const model = /Card model:\s*(.+)/.exec(productText)?.[1]?.trim()
  const system = await systemBudgetMiB()
  // On an integrated part the carve-out is a token 512 MiB and the real pool is
  // GTT, which is the same RAM the kernel hands out — so the smaller of the two
  // is the honest figure. Promising the sum would double-count.
  const budgetMiB = Math.min(Math.round((dedicated + shared) / 1024 ** 2), system.freeMiB)
  if (budgetMiB <= 0) return null
  return {
    vramMiB: budgetMiB,
    freeMiB: budgetMiB,
    source: 'rocm-smi',
    name: model ?? 'AMD GPU',
    backend: shared > dedicated ? 'vulkan' : 'rocm',
  }
}

/** Everything the budget engine needs to know about this machine. */
async function detectHardware() {
  const nvidia = await runQuiet('nvidia-smi', [
    '--query-gpu=name,memory.total,memory.free',
    '--format=csv,noheader,nounits',
  ])
  if (nvidia.trim()) {
    const [name, total, free] = nvidia.trim().split('\n')[0].split(',').map((s) => s.trim())
    const totalMiB = Number.parseInt(total, 10)
    if (Number.isFinite(totalMiB) && totalMiB > 0) {
      const freeMiB = Number.parseInt(free, 10)
      return {
        vramMiB: totalMiB,
        freeMiB: Number.isFinite(freeMiB) ? freeMiB : null,
        source: 'nvidia-smi',
        name: name || 'NVIDIA GPU',
        backend: 'cuda',
      }
    }
  }
  const amd = await detectAmdBudget()
  if (amd) return amd
  const system = await systemBudgetMiB()
  return {
    vramMiB: system.freeMiB,
    freeMiB: system.freeMiB,
    source: 'system-ram',
    name: 'CPU',
    backend: 'cpu',
  }
}

/** Budget in MiB, kept for callers that only need the number. */
async function detectVramMiB() {
  const hardware = await detectHardware()
  return hardware?.vramMiB ?? null
}

/**
 * Command line of one live pid, or null when it cannot be read.
 *
 * Used to prove a surviving process is ours before killing it. Null is a
 * distinct answer from "not ours": without a command line there is no evidence
 * either way, so the caller must leave the process and its record intact.
 */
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
        ['-NoProfile', '-Command',
         `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
        { timeout: 8000, windowsHide: true },
      )
      return String(stdout).trim() || null
    }
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'command='], { timeout: 8000 })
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
      if (existsSync(candidate)) return candidate
    } catch {
      /* an unreadable PATH entry is not an error */
    }
  }
  return null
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
    // 0600: the store holds per-model LAN API keys, and the default 0644 made
    // them world-readable on a shared machine.
    writeJson(storeFile, state, 0o600)
  }

  // ---- model downloads ------------------------------------------------

  /**
   * Live downloads, keyed by alias.
   *
   * The HTTP request returns at once and the panel polls `catalog` for
   * progress: a 2.5 GB model must not hold an open request open for minutes.
   * A failed attempt leaves its `.part` in place so the next one resumes.
   */
  const downloads = new Map()

  /** Stream one URL into `part`, resuming from whatever is already there. */
  const fetchInto = async (url, part, entry, job) => {
    let offset = 0
    if (existsSync(part)) offset = (await stat(part)).size
    if (entry.bytes > 0 && offset > entry.bytes) {
      // A truncated or foreign file: start over rather than append garbage.
      await unlink(part).catch(() => {})
      offset = 0
    }

    const headers = offset > 0 ? { range: `bytes=${offset}-` } : {}
    const res = await fetch(url, { headers, redirect: 'follow', signal: job.controller.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    // 206 means the range was honoured; 200 with a Range header means the
    // server ignored it and is resending from byte zero.
    const append = offset > 0 && res.status === 206
    if (!append) offset = 0

    job.received = offset
    const sink = createWriteStream(part, { flags: append ? 'a' : 'w' })
    try {
      for await (const chunk of Readable.fromWeb(res.body)) {
        job.received += chunk.length
        if (!sink.write(chunk)) await new Promise((resolve) => sink.once('drain', resolve))
      }
    } finally {
      await new Promise((resolve, reject) => sink.end((error) => (error ? reject(error) : resolve())))
    }
  }

  /**
   * Download one model file, then register it.
   *
   * `entry` is a catalog row or an arbitrary Hugging Face file:
   * `{ alias, repo, file, bytes }`. `bytes` may be 0 when the API publishes no
   * size for that file (repos built from a script often omit it), in which case
   * the length check is skipped rather than guessed.
   */
  const downloadEntry = (entry) => {
    if (!entry?.repo || !entry?.file) return { ok: false, error: '缺少仓库或文件名' }
    const alias = entry.alias ?? `${entry.repo}/${entry.file}`
    const live = downloads.get(alias)
    if (live && live.state === 'running') return { ok: true, already: true }

    const name = basename(entry.file)
    const target = join(storeDir, name)
    if (existsSync(target)) return { ok: false, error: '这个模型已经下载过了' }

    const job = {
      alias,
      file: name,
      total: entry.bytes ?? 0,
      received: 0,
      state: 'running',
      error: '',
      url: '',
      controller: new AbortController(),
    }
    downloads.set(alias, job)
    mkdirSync(storeDir, { recursive: true })

    // Detached from the request that started it; progress lives in `downloads`.
    void (async () => {
      const part = `${target}.part`
      let lastError = ''
      try {
        for (const url of mirrorUrls(entry.repo, entry.file)) {
          job.url = url
          try {
            await fetchInto(url, part, entry, job)
            if (entry.bytes > 0) {
              const size = (await stat(part)).size
              if (size !== entry.bytes) {
                throw new Error(`体积不符：期望 ${entry.bytes}，实得 ${size}`)
              }
            }
            await rename(part, target)
            job.state = 'done'
            job.received = entry.bytes || job.received
            // Registering reuses `add`, so a downloaded model gets the same
            // port allocation, launch derivation and provider row as a
            // hand-picked file.
            const added = await dispatch({ op: 'add', path: target })
            job.registered = Boolean(added?.ok)
            if (!added?.ok) job.error = added?.error ?? '登记失败'
            return
          } catch (error) {
            if (job.controller.signal.aborted) {
              job.state = 'cancelled'
              job.error = '已取消'
              return
            }
            lastError = String(error?.message ?? error)
          }
        }
        job.state = 'error'
        job.error = lastError || '所有镜像都失败了'
      } catch (error) {
        job.state = 'error'
        job.error = String(error?.message ?? error)
      }
    })()

    return { ok: true, file: name, total: job.total }
  }

  /** Download one built-in catalog alias. */
  const downloadModel = (alias) => {
    const entry = CATALOG.find((item) => item.alias === alias)
    if (!entry) return { ok: false, error: `未知模型：${alias}` }
    return downloadEntry(entry)
  }

  /** Search Hugging Face for GGUF repositories (mirror-first). */
  const hfSearch = async (args) => {
    const query = String(args.query ?? '').trim()
    const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50)
    const sorts = ['downloads', 'likes', 'lastModified', 'trendingScore']
    const sort = sorts.includes(args.sort) ? args.sort : 'downloads'
    const params = new URLSearchParams({ limit: String(limit), sort, direction: '-1', filter: 'gguf' })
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
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { ok: false, error: '仓库格式应为 owner/name' }
    const data = await hfApiGet(cfg, `/api/models/${repo}?blobs=true`)
    const files = (data.siblings ?? [])
      .filter((sibling) => /\.gguf$/i.test(sibling.rfilename ?? ''))
      .map((sibling) => ({ file: sibling.rfilename, bytes: sibling.size ?? 0 }))
      .sort((a, b) => a.file.localeCompare(b.file))
    return {
      ok: true,
      repo: data.id ?? repo,
      gated: Boolean(data.gated) || data.gated === 'auto' || data.gated === 'manual',
      isPrivate: Boolean(data.private),
      files,
    }
  }

  /** Catalog with per-entry download state, plus the mirror order in use. */
  const catalogView = async () => {
    const onDisk = new Set()
    try {
      for (const name of await readdir(storeDir)) onDisk.add(name)
    } catch {
      // A missing store directory simply means nothing is downloaded yet.
    }
    const state = load()
    const registered = new Set(state.models.map((m) => basename(m.path)))
    return {
      ok: true,
      modelsDir: storeDir,
      mirrors: mirrorUrls('OWNER/REPO', 'FILE'),
      entries: CATALOG.map((entry) => {
        const live = downloads.get(entry.alias)
        return {
          alias: entry.alias,
          repo: entry.repo,
          file: entry.file,
          bytes: entry.bytes,
          note: entry.note,
          downloaded: onDisk.has(entry.file),
          registered: registered.has(entry.file),
          progress: live
            ? {
                state: live.state,
                received: live.received,
                total: live.total,
                error: live.error,
                url: live.url,
              }
            : null,
        }
      }),
      // Arbitrary Hugging Face downloads are not catalog rows, so their live
      // state is reported separately and the client joins on the alias.
      jobs: [...downloads.values()].map((job) => ({
        alias: job.alias,
        state: job.state,
        received: job.received,
        total: job.total,
        error: job.error,
        url: job.url,
      })),
    }
  }

  // ---- process control ------------------------------------------------

  /** Live children keyed by model id. Only these may be killed. */
  const running = new Map()

  /** Why the last launch-parameter derivation failed, per model id. */
  const launchFailures = new Map()

  /** Launch configuration for one model: derived once, then remembered. */
  const launchParams = async (model, force = false) => {
    if (model.launch && !force) return model.launch
    const info = await readGguf(model.path)
    if (info.error) {
      launchFailures.set(model.id, info.error)
      return null
    }
    const hardware = await detectHardware()
    // A configured budget wins: on some drivers the probe is simply wrong, and
    // the user is the only one who knows what the card can hold.
    const vramMiB = cfg.vramOverrideMiB > 0 ? cfg.vramOverrideMiB : hardware?.vramMiB
    if (!vramMiB) {
      launchFailures.set(model.id, '探测不到可用的显存或内存预算')
      return null
    }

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
    }, model)
    if (!plan.fitsEntirely || !plan.contextSize) {
      launchFailures.set(model.id, (plan.warnings ?? []).join(' '))
      return null
    }

    // Every value below reaches argv verbatim. A missing one produced
    // `--ctx-size undefined`, which llama-server reported as a parse error far
    // from the cause, so the values are validated here instead of trusted.
    const contextSize = Number(model.contextSize ?? plan.contextSize)
    const kvType = KV_TYPES.includes(plan.kvType) ? plan.kvType : 'f16'
    const requestedLayers = Number.isInteger(cfg.gpuLayers)
      ? cfg.gpuLayers
      : (cfg.backend === 'cpu' ? 0 : plan.gpuLayers)
    const gpuLayers = Number.isInteger(requestedLayers) && requestedLayers >= 0
      ? requestedLayers
      // Same +1 as the recommendation: a draft head lives in its own block.
      : info.layerCount + 1
    if (!Number.isInteger(contextSize) || contextSize < 512) {
      launchFailures.set(model.id, '上下文大小缺失或过小，无法启动')
      return null
    }
    launchFailures.delete(model.id)
    return {
      contextSize,
      kvType,
      gpuLayers,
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
      // Carried from the plan so `buildArgv` can gate the spec flag on the
      // file's own capability, and the panel knows whether to offer the switch.
      hasDraftHead: plan.hasDraftHead === true || info.hasDraftHead === true,
      speculative: plan.speculative === true,
      speculativeContext: plan.speculativeContext ?? null,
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
    //
    // The key goes into a 0600 file, not argv: any local user can read
    // /proc/<pid>/cmdline, and `ps` must never print a credential.
    if (lan && apiKey) {
      try {
        const keyFile = join(storeDir, `server-${model.id}.keys`)
        writeFileSync(keyFile, `${apiKey}\n`, { encoding: 'utf8', mode: 0o600 })
        argv.push('--api-key-file', keyFile)
      } catch {
        argv.push('--api-key', apiKey)
      }
    }
    // Device pinning and escape hatches for backends this plugin does not
    // model; empty entries are skipped so the default argv stays minimal.
    if (typeof cfg.device === 'string' && cfg.device.trim()) {
      argv.push('--device', cfg.device.trim())
    }
    for (const extra of Array.isArray(cfg.extraArgs) ? cfg.extraArgs : []) {
      if (typeof extra === 'string' && extra.trim()) argv.push(extra.trim())
    }

    // Speculative decoding, only for files that actually carry a draft head.
    //
    // `model.speculative` is the per-model switch the panel writes; the config
    // value is the default for models that have not been toggled. Both must
    // agree, and a model without a head never gets the flag — MTP on a plain
    // model was measured at a fifth of its normal speed.
    const wantSpeculative = (model.speculative ?? cfg.speculativeDecode) === true
    if (wantSpeculative && launch.hasDraftHead) {
      argv.push('--spec-type', 'draft-mtp,ngram-mod')
      // Drafting depth is what decides the context ceiling, so it travels with
      // the spec flag rather than being a free-floating option.
      const drafts = Number.isInteger(cfg.speculativeDrafts) && cfg.speculativeDrafts >= 1
        ? cfg.speculativeDrafts
        : 1
      argv.push('--spec-draft-n-max', String(drafts))
    }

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
        // Verify it is ours before touching it. Reading the command line used
        // to be a powershell-only call, so on Linux every orphan stayed alive
        // while its record was deleted — the process then held the port with
        // nothing left to find it by.
        const commandLine = await readCmdline(pid)
        if (commandLine === null) {
          // No evidence either way: keep the record so the next attempt can
          // still find this process. Deleting it would orphan it for good.
          continue
        }
        if (!commandLine.includes('llama-server') || !commandLine.includes(model.path)) {
          // Not ours: forget the record rather than leaving a wrong pid.
          delete model.runtime
          continue
        }
        killTree(pid)
        // Wait for the port to be free instead of asking once with a 1 ms
        // budget, which only ever proved the answer was unknowable.
        if (port) {
          for (let i = 0; i < 20; i += 1) {
            if (await probePort(port)) break
            await new Promise((resolve) => setTimeout(resolve, 250))
          }
        }
      }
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
    const serverExe = resolveServerExe(cfg, storeDir)
    if (!serverExe) {
      return {
        ok: false,
        error: '找不到 llama-server：请设置 serverExe、环境变量 LLAMA_SERVER，或把二进制放到 <模型目录>/bin/llama-server',
      }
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

    const proc = spawn(serverExe, buildArgv(model, launch, port), {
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

    /**
     * How many leading characters two filenames share.
     *
     * The embedding-width check cannot tell two projectors apart when both map
     * into the same hidden size — which is exactly what happens when a model
     * and its successor ship side by side (`…-2-27B-mmproj` against
     * `…-2.5-27B-mmproj`). Picking the alphabetically first attached the
     * previous generation's projector to the new weights: it loaded without
     * complaint and quietly used the older vision tower.
     */
    const nameAffinity = (a, b) => {
      const n = Math.min(a.length, b.length)
      let i = 0
      while (i < n && a[i].toLowerCase() === b[i].toLowerCase()) i += 1
      return i
    }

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
          // Ranked later: a projector whose filename tracks the model's own is
          // the one that shipped with it.
          affinity: nameAffinity(base, name),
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

    // Best first: a matching dimension beats one that does not, and among the
    // matches the closest filename wins. Callers take `projector[0]`, so the
    // ordering is what decides which tower gets attached.
    projector.sort((x, y) => {
      if (x.matches !== y.matches) return x.matches ? -1 : 1
      if (y.affinity !== x.affinity) return y.affinity - x.affinity
      return x.name.length - y.name.length
    })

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

  // ---- relay / provider onboarding ------------------------------------

  /**
   * Normalize an endpoint root so both `https://host/relay` and
   * `https://host/relay/` reach `https://host/relay/v1`.
   */
  const endpointBase = (raw) => {
    let text = String(raw ?? '').trim()
    if (!text) throw new Error('请填写端点地址，例如 https://api.example.com/v1')
    if (!/^https?:\/\//i.test(text)) text = `https://${text}`
    text = text.replace(/\/+$/, '')
    if (!/\/v1$/i.test(text)) text += '/v1'
    return text
  }

  /**
   * Provider ids address credential records, so they follow the record
   * grammar: lowercase and hyphen-separated.
   */
  const providerIdOf = (raw) => {
    const id = String(raw ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    if (!id) throw new Error('供应商 id 不能为空，示例：myendpoint')
    return id
  }

  /** Read the endpoint's model catalogue. Public relays answer without a key. */
  const fetchEndpointModels = async (base, key, timeoutMs = 20000) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(`${base}/models`, {
        headers: { accept: 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
        signal: controller.signal,
      })
      const text = await response.text()
      if (!response.ok) {
        const hint = response.status === 401 || response.status === 403
          ? '（这个端点需要密钥，请在「密钥」里填写，或先写进凭据库）'
          : ` ${text.slice(0, 120)}`
        throw new Error(`拉取模型清单失败：HTTP ${response.status}${hint}`)
      }
      let body
      try {
        body = JSON.parse(text)
      } catch {
        throw new Error(`拉取模型清单失败：${base}/models 返回的不是 JSON（这个地址不是 OpenAI 兼容端点？）`)
      }
      const list = Array.isArray(body) ? body : body?.data
      if (!Array.isArray(list)) throw new Error('模型清单里没有 data 数组')
      return list.map((item) => String(item?.id ?? '').trim()).filter(Boolean)
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * One short chat turn against the endpoint, so "connected" means "answered",
   * not "the model list parsed". Throws on any non-2xx or empty reply.
   */
  const verifyEndpoint = async (base, key, model, timeoutMs = 30000) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const started = Date.now()
    try {
      const response = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: '只回复两个字：在线' }],
          // Reasoning models spend the whole budget on thinking and then answer
          // nothing, which the relay reports as "neither text nor tool calls".
          // 64 leaves room for the thinking block plus a short reply.
          max_tokens: 64,
          stream: false,
        }),
        signal: controller.signal,
      })
      const text = await response.text()
      if (!response.ok) throw new Error(`HTTP ${response.status} ${text.slice(0, 120)}`)
      const body = JSON.parse(text)
      const message = body?.choices?.[0]?.message ?? {}
      const reply = String(message.content ?? '').trim()
        || String(message.reasoning_content ?? message.reasoning ?? '').trim()
        || (message.tool_calls?.length ? '(tool call)' : '')
      if (!reply) throw new Error('返回内容为空')
      return { model, reply: reply.slice(0, 40), ms: Date.now() - started, tokens: body?.usage?.total_tokens ?? null }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Turn any OpenAI-compatible endpoint into a provider row, live.
   *
   * The config editor applies the write to the running profile, and the
   * credential service notifies `llm-pi-ai`, so the models show up in the
   * picker without restarting DSH. The key is written to the credential store
   * under `<ID>_API_KEY` and only that name lands in the config file.
   */
  const connectProvider = async (args) => {
    const editor = ctx.get('configEditor')
    if (!editor) return { ok: false, error: '这个 profile 没有配置编辑器，无法接入供应商' }
    const target = editor.entries().find((entry) => entry.options?.id === 'llm-pi-ai')
    if (!target) return { ok: false, error: '找不到 llm-pi-ai 配置行，无法接入供应商' }

    const base = endpointBase(args.url || cfg.relayUrl)
    const id = providerIdOf(args.id || 'relay')
    const keyEnv = `${id.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
    const credentials = ctx.get('credentials')
    const typed = String(args.key ?? '').trim()

    if (typed) {
      if (!credentials) return { ok: false, error: '这个 profile 没有凭据服务，无法保存密钥' }
      try {
        await credentials.set(keyEnv, typed)
      } catch (error) {
        return { ok: false, error: `写入凭据库失败：${String(error?.message ?? error)}` }
      }
    }
    // resolve() may hand back the secret directly or a descriptor wrapping it.
    const resolved = credentials?.resolve ? await credentials.resolve(keyEnv) : undefined
    const stored = typed || (typeof resolved === 'string' ? resolved : resolved?.value) || ''

    const all = await fetchEndpointModels(base, stored)
    const chat = all.filter((model) => !NON_CHAT_MODEL.test(model))
    const max = Number(args.max) || 0
    const picked = max > 0 ? chat.slice(0, max) : chat
    if (!picked.length) return { ok: false, error: `${base} 上没有可用的对话模型` }
    const models = picked.map((model) => ({ id: model, name: model }))

    // Replace the identity fields but keep whatever else the row carries:
    // retryPolicy, headers, compat and context defaults are usually hand-tuned,
    // and a model-list refresh has no business deleting them.
    const previous = editor.entries()
      .find((entry) => entry.options?.id === 'llm-pi-ai')?.value?.providers?.[id] ?? {}
    const row = {
      ...previous,
      displayName: String(args.name || id),
      apiKeyEnv: keyEnv,
      api: 'openai-completions',
      baseURL: base,
      models,
    }
    const kept = Object.keys(previous).filter((name) => !['displayName', 'apiKeyEnv', 'api', 'baseURL', 'models'].includes(name))

    await editor.edit(target, (current) => ({
      ...(current ?? {}),
      providers: {
        ...(current?.providers ?? {}),
        [id]: row,
      },
    }))

    // Verify after the write: a failing chat means the row exists but cannot
    // answer, which is exactly what the caller needs to know.
    let verified = null
    const verifyErrors = []
    if (args.verify !== false && stored) {
      // A relay fronts many upstreams and any single one can be down; try a few
      // before calling the whole endpoint broken.
      for (const candidate of models.slice(0, 4)) {
        try {
          verified = await verifyEndpoint(base, stored, candidate.id)
          break
        } catch (error) {
          verifyErrors.push(`${candidate.id}: ${String(error?.message ?? error).slice(0, 80)}`)
        }
      }
    }
    const verifyError = verified ? '' : verifyErrors.join('; ')

    return {
      ok: true,
      id,
      baseURL: base,
      keyEnv,
      keyStored: Boolean(stored),
      models: models.length,
      total: all.length,
      dropped: all.length - chat.length,
      keptFields: kept,
      verified,
      verifyError,
    }
  }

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
  const recommend = (info, hardware, model = null) => {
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
    // Show the whole ladder the model can physically address, not just what the
    // estimate says fits.
    //
    // The estimate is deliberately conservative and was measured to undershoot:
    // on this 27B it computed a 50K ceiling while 64K ran at full speed in
    // 7572 MiB. Filtering the list by that number left 64K unselectable — the
    // tier simply was not drawn, which reads as "the option disappeared" rather
    // than "this is over budget". Over-budget tiers now stay visible and carry a
    // warning when chosen.
    const tierList = TIERS.filter((t) => t <= nativeCtx)

    // Speculative decoding needs room for the verify pass, and that room grows
    // with context. Rather than carry a number tuned for one model, reserve a
    // share of the budget: measured on the 27B, drafting needed about 5% more
    // than plain decoding (budget 50534; 48K ran, 50K collapsed). A model that
    // fits in far less memory gets a proportionally smaller ceiling, and one
    // with room to spare is not held back by a constant.
    const speculativeWanted = (model?.speculative ?? cfg.speculativeDecode) === true
    const speculativeOn = speculativeWanted && info.hasDraftHead === true
    const speculativeCap = !speculativeOn
      ? null
      : Number.isInteger(cfg.speculativeContext) && cfg.speculativeContext >= 512
        ? Math.min(cfg.speculativeContext, nativeCtx)
        // Derived: 95% of what plain decoding could use, snapped down to a tier.
        : (() => {
          const plainCap = Math.floor((availableBytes - weightsBytes) / chosen.perToken)
          const draftingCap = Math.floor(plainCap * 0.95)
          const fitting = TIERS.filter((t) => t <= draftingCap && t <= nativeCtx)
          return fitting.length ? fitting[fitting.length - 1] : null
        })()
    let contextSize = chosen.contextSize
    if (speculativeOn && speculativeCap && contextSize > speculativeCap) {
      contextSize = speculativeCap
      warnings.push(
        `投机解码开启，上下文压到 ${Math.round(speculativeCap / 1024)}K：`
        + `实测超过这个值（16K 起）会溢出到共享显存，速度从 61 掉到 11 t/s。`
        + '需要更长上下文就关掉投机。',
      )
    } else if (!speculativeOn && info.hasDraftHead) {
      warnings.push(
        `这个文件带 MTP 草稿头，开投机解码后这里能跑 61 t/s（当前约 35）——`
        + '代价是上下文上限降到 15K 左右。',
      )
    }

    if (chosen.kvType === 'q4_0') {
      warnings.push('KV 用 q4_0：实测在本机比 q8_0 能开出更大上下文，显存余量也更足，解码速度相当。')
    }
    if (contextSize < nativeCtx) {
      warnings.push(`上下文受显存限制最多 ${contextSize}，低于模型原生上限 ${nativeCtx}。`)
    }

    return {
      contextSize,
      kvType: chosen.kvType,
      // One extra layer past the block count.
      //
      // Models that carry a multi-token-prediction head keep it in a block of
      // its own (`blk.<N>.nextn.*`, one past the last transformer block), so
      // `block_count` understates how many blocks the file actually has. Asking
      // llama.cpp for exactly `block_count` leaves that head on the CPU, and
      // measured on the 27B + MTP file it costs 25% of decode throughput:
      // 45.4 t/s at 65 layers against 59.4 t/s at 66. llama.cpp clamps the
      // request to the blocks that exist, so +1 is safe for models without a
      // draft head.
      gpuLayers: info.layerCount + 1,
      // Whether the file carries a draft head, so `buildArgv` can gate
      // speculative decoding on the capability rather than the config alone.
      hasDraftHead: info.hasDraftHead === true,
      speculative: speculativeOn,
      speculativeContext: speculativeOn ? contextSize : null,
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
      // ---- downloadable catalog (mirror-first) ----
      case 'catalog':
        return catalogView()

      case 'download':
        if (typeof args.alias !== 'string' || !args.alias) {
          return { ok: false, error: 'alias required' }
        }
        return downloadModel(args.alias)

      case 'connect':
        return connectProvider(args)

      case 'hfSearch':
        return hfSearch(args)

      case 'hfFiles':
        return hfFiles(args)

      case 'downloadFile':
        if (typeof args.repo !== 'string' || typeof args.file !== 'string') {
          return { ok: false, error: 'repo and file required' }
        }
        return downloadEntry({
          alias: `${args.repo}/${args.file}`,
          repo: args.repo,
          file: args.file,
          bytes: Number(args.bytes) || 0,
        })

      case 'downloadCancel': {
        const job = downloads.get(args.alias)
        if (!job || job.state !== 'running') return { ok: true, idle: true }
        job.state = 'cancelled'
        job.error = '已取消'
        job.controller.abort()
        return { ok: true }
      }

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

        const detected = await detectHardware()
        // The same override the launcher honours: a preview that ignored it
        // would recommend against what `start` actually does.
        const vramMiB = cfg.vramOverrideMiB > 0 ? cfg.vramOverrideMiB : detected?.vramMiB
        const hardware = {
          vramMiB,
          source: detected?.source ?? 'unknown',
          name: detected?.name ?? '',
          backend: detected?.backend ?? 'cpu',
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
          // No model record exists yet — this is the preview before `add`, so
          // the speculative default comes from config alone. Passing a record
          // here is not possible; `null` is what the signature expects.
          ? recommend(info, { ...budget, extraBytes }, null)
          : {
              contextSize: null, kvType: null, gpuLayers: null,
              estimatedVramBytes: null, fitsEntirely: null, tiers: [],
              warnings: ['探测不到可用的显存或内存预算，无法给出推荐参数；可在配置里用 vramOverrideMiB 手动指定。'],
            }

        // Only mention the projector when it actually costs something. Naming a
        // price that is not charged made the card read as self-contradictory:
        // it warned about losing context in the same breath as recommending the
        // full 64K tier.
        if (usableProjector) {
          const without = vramMiB ? recommend(info, { ...budget, extraBytes: 0 }, null) : null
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
          hardware,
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

        // randomUUID, not a timestamp: two adds in the same millisecond used to
        // produce the same id, and the second silently overwrote the first.
        const id = `m_${randomUUID()}`
        // A dedicated port from the start: the registered endpoint must not move
        // when the model is stopped and started again.
        const taken = new Set(state.models.map((m) => m.port).filter(Boolean))
        const port = await findFreePort(cfg.portStart, taken)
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

      // ---- draft-head speculative decoding ----
      case 'setSpeculative': {
        const state = load()
        const model = state.models.find((m) => m.id === args.id)
        if (!model) return { ok: false, error: '找不到这个模型' }
        const enable = Boolean(args.enable)

        // Refuse on files without a head: MTP drafting on a plain model
        // measured a fifth of its normal speed, so a switch that silently made
        // things five times slower would be worse than no switch.
        if (enable) {
          const info = await readGguf(model.path)
          if (info.error) return { ok: false, error: info.error }
          if (!info.hasDraftHead) {
            return {
              ok: false,
              error: '这个模型文件没有 MTP 草稿头，开投机解码会明显变慢。需要带 -mtp 的文件。',
            }
          }
        }

        model.speculative = enable
        // The context cap lives in launchParams; drop the cache so the next
        // start picks it up.
        delete model.launch
        save(state)

        if (running.has(model.id)) {
          const port = model.port
          await stop(state, model.id)
          const restarted = await start(load(), model.id, { exactPort: port })
          return {
            ok: restarted.ok,
            restarted: true,
            speculative: enable,
            error: restarted.ok ? undefined : restarted.error,
          }
        }
        return { ok: true, needsRestart: false, speculative: enable }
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

        // A context past the speculative cap cannot coexist with drafting: the
        // verify buffer would not fit, and 16K measured 11 t/s against 61 at
        // 15K. Picking a larger context means wanting the context, so drafting
        // is dropped rather than the number the user just chose being clamped
        // behind their back.
        let warning = check.warning
        const specCap = Number.isInteger(cfg.speculativeContext) && cfg.speculativeContext >= 512
          ? cfg.speculativeContext
          : null
        const draftingOn = (model.speculative ?? cfg.speculativeDecode) === true
          && model.launch?.hasDraftHead === true
        let droppedDrafting = false
        if (draftingOn && specCap && size > specCap) {
          model.speculative = false
          droppedDrafting = true
          warning = [
            check.warning,
            `${Math.round(size / 1024)}K 放不下投机解码的验证缓冲，已关闭投机。`
            + `想保留 1.7 倍速度就把上下文设回 ${Math.round(specCap / 1024)}K 以内。`,
          ].filter(Boolean).join(' ')
        }

        // Restarting is the only way the new size takes effect, so store the
        // override on the record and let the next start rebuild its argv.
        model.contextSize = size
        model.launch = {
          ...(model.launch ?? {}),
          contextSize: size,
          ...(droppedDrafting ? { speculative: false } : {}),
        }
        save(state)
        if (running.has(model.id)) {
          return { ok: true, needsRestart: true, contextSize: size, warning, speculative: !droppedDrafting ? undefined : false }
        }
        await registerProvider(model, model.port, model.launch).catch(() => ({ ok: false }))
        return { ok: true, needsRestart: false, contextSize: size, warning, speculative: !droppedDrafting ? undefined : false }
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
        const hardware = await detectHardware()
        const resolvedExe = resolveServerExe(cfg, storeDir)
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
          // The resolved path, not the configured one: the panel decides whether
          // a model can be started from this, and an empty serverExe is a valid
          // configuration when the binary sits on PATH.
          serverExe: resolvedExe ?? '',
          serverExeFound: Boolean(resolvedExe),
          hardware,
          // Why the last launch-parameter derivation failed, per model. Without
          // it the panel could only say "cannot start" and never why.
          launchFailures: Object.fromEntries(launchFailures),
          // Prefill for the panel's relay tab, so the address lives in one place.
          relayUrl: cfg.relayUrl,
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
          const taken = new Set(state.models.map((m) => m.port).filter(Boolean))
          const port = await findFreePort(cfg.portStart, taken)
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
