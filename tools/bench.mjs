// bench.mjs — 起一个 llama-server，发一次 chat completion，记下服务端 timings。
// 用法: node bench.mjs --model PATH [--ctx 4096] [--kv q4_0] [--ngl 0] [--port 8300]
//                     [--prompt file] [--out file] [--max-tokens 2048] [--threads 8]
import { spawn } from "node:child_process"
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"

const argv = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = argv.indexOf("--" + name)
  return i === -1 ? fallback : argv[i + 1]
}

const model = arg("model")
const server = arg("server", process.env.LLAMA_SERVER || "llama-server")
const ctx = Number(arg("ctx", "4096"))
const kv = arg("kv", "q4_0")
const ngl = arg("ngl", "0")
const port = Number(arg("port", "8300"))
const maxTokens = Number(arg("max-tokens", "2048"))
const threads = arg("threads", "8")
const promptFile = arg("prompt")
const outFile = arg("out")
const extra = argv.filter((v, i) => argv[i - 1] === "--extra")

if (!model) { console.error("需要 --model"); process.exit(2) }

const args = [
  "--model", model,
  "--host", "127.0.0.1",
  "--port", String(port),
  "--ctx-size", String(ctx),
  "--cache-type-k", kv,
  "--cache-type-v", kv,
  "--n-gpu-layers", ngl,
  "--threads", threads,
  "--jinja",
  ...[].concat(...extra.map((e) => e.includes("=") ? ["--" + e.split("=")[0], e.split("=").slice(1).join("=")] : ["--" + e])),
]

const started = Date.now()
const proc = spawn(server, args, { stdio: ["ignore", "pipe", "pipe"], detached: true })
let log = ""
proc.stdout.on("data", (b) => { log += b })
proc.stderr.on("data", (b) => { log += b })

const stop = () => { try { process.kill(-proc.pid, "SIGTERM") } catch { try { proc.kill("SIGTERM") } catch {} } }
process.on("exit", stop)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitHealth(limitMs) {
  const deadline = Date.now() + limitMs
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error("llama-server 退出：" + log.slice(-800))
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`)
      if (r.ok) return Date.now() - started
    } catch {}
    await sleep(1000)
  }
  throw new Error("等待 /health 超时：" + log.slice(-800))
}

const loadMs = await waitHealth(900_000)
const prompt = promptFile ? readFileSync(promptFile, "utf8") : "Say hello in one word."

const t0 = Date.now()
const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    messages: [{ role: "user", content: prompt }],
    temperature: 0.7,
    max_tokens: maxTokens,
    stream: false,
  }),
})
const wallMs = Date.now() - t0
const text = await res.text()
if (!res.ok) { console.error("HTTP " + res.status + "\n" + text.slice(0, 800)); stop(); process.exit(3) }
const body = JSON.parse(text)
const t = body.timings || {}

const report = {
  model,
  ctx, kv, ngl, threads,
  loadMs,
  wallMs,
  promptTokens: t.prompt_n,
  promptTokPerSec: t.prompt_per_second,
  genTokens: t.predicted_n,
  genTokPerSec: t.predicted_per_second,
  truncated: body.choices?.[0]?.finish_reason,
  chars: (body.choices?.[0]?.message?.content || "").length,
  reasoningChars: (body.choices?.[0]?.message?.reasoning_content || "").length,
}

console.log(JSON.stringify(report, null, 2))
if (outFile) {
  mkdirSync(dirname(outFile), { recursive: true })
  const content = body.choices?.[0]?.message?.content || ""
  writeFileSync(outFile, content)
  writeFileSync(outFile + ".json", JSON.stringify({ report, raw: body }, null, 2))
}
stop()
await sleep(1500)
process.exit(0)