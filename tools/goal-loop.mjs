// goal-loop.mjs — 模拟 DSH goal 模式的最小闭环：生成 → 校验 → 把错误喂回去 → 重试。
// 用一次 llama-server，多轮 chat，逐轮记录服务端 timings。
// 用法: node goal-loop.mjs --server PATH --model PATH --port 8310 [--ngl 0] [--ctx 4096]
//                          [--turns 3] [--out eval/snake-qwen4.html] [--extra reasoning=off]
import { spawn } from "node:child_process"
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const argv = process.argv.slice(2)
const arg = (n, d) => { const i = argv.indexOf("--" + n); return i === -1 ? d : argv[i + 1] }
const extras = argv.flatMap((v, i) => (argv[i - 1] === "--extra" ? [v] : []))

const server = arg("server", process.env.LLAMA_SERVER || "llama-server")
const model = arg("model")
const port = Number(arg("port", "8310"))
const ctx = Number(arg("ctx", "4096"))
const kv = arg("kv", "q4_0")
const ngl = arg("ngl", "0")
const turns = Number(arg("turns", "3"))
const maxTokens = Number(arg("max-tokens", "2200"))
const outFile = arg("out", "snake.html")
const promptFile = arg("prompt", join(dirname(fileURLToPath(import.meta.url)), "snake-prompt.txt"))
if (!model) { console.error("需要 --model"); process.exit(2) }

const launchArgs = [
  "--model", model, "--host", "127.0.0.1", "--port", String(port),
  "--ctx-size", String(ctx), "--cache-type-k", kv, "--cache-type-v", kv,
  "--n-gpu-layers", ngl, "--threads", "8", "--jinja",
  ...extras.flatMap((e) => ["--" + e.split("=")[0], e.split("=").slice(1).join("=")]),
]

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const t0 = Date.now()
const proc = spawn(server, launchArgs, { stdio: ["ignore", "pipe", "pipe"], detached: true })
let log = ""
proc.stdout.on("data", (b) => (log += b))
proc.stderr.on("data", (b) => (log += b))
const stop = () => { try { process.kill(-proc.pid, "SIGTERM") } catch { try { proc.kill("SIGTERM") } catch {} } }
process.on("exit", stop)

const deadline = Date.now() + 1_800_000
let up = false
while (Date.now() < deadline) {
  if (proc.exitCode !== null) { console.error(log.slice(-1500)); process.exit(3) }
  try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) { up = true; break } } catch {}
  await sleep(1000)
}
if (!up) { console.error("加载超时"); stop(); process.exit(3) }
const loadMs = Date.now() - t0
console.log(`load ${(loadMs / 1000).toFixed(1)}s`)

const goal = readFileSync(promptFile, "utf8")
const messages = [{ role: "user", content: goal }]
const rounds = []

function check(html) {
  const problems = []
  if (!/<html/i.test(html)) problems.push("缺少 <html> 根元素")
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  if (scripts.length === 0) problems.push("没有 <script> 代码块")
  for (const [i, s] of scripts.entries()) {
    try { new Function(s) } catch (e) { problems.push(`第 ${i + 1} 段脚本语法错误：${e.message}`) }
  }
  if (!/ArrowUp|arrowup|keydown/i.test(html)) problems.push("没有方向键监听")
  if (!/restart|重新开始|game ?over|按下.*重/i.test(html)) problems.push("结束后没有重开机制")
  if (!/setInterval|requestAnimationFrame|setTimeout/.test(html)) problems.push("没有游戏循环")
  return problems
}

for (let turn = 1; turn <= turns; turn += 1) {
  const started = Date.now()
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages, temperature: 0.6, max_tokens: maxTokens, stream: false }),
  })
  const wallMs = Date.now() - started
  if (!res.ok) { console.error("HTTP " + res.status + " " + (await res.text()).slice(0, 400)); break }
  const body = await res.json()
  const msg = body.choices?.[0]?.message ?? {}
  const content = (msg.content || msg.reasoning_content || "").trim()
  const t = body.timings || {}
  const codeMatch = content.match(/```(?:html)?\n([\s\S]*?)```/)
  const html = codeMatch ? codeMatch[1] : content
  const problems = check(html)
  rounds.push({
    turn, wallMs,
    promptTokens: t.prompt_n, promptTokPerSec: t.prompt_per_second,
    genTokens: t.predicted_n, genTokPerSec: t.predicted_per_second,
    chars: html.length, problems,
  })
  console.log(`turn ${turn}: ${t.predicted_n ?? "?"} tok @ ${(t.predicted_per_second ?? 0).toFixed(2)} tok/s, ${html.length} chars, problems=${problems.length}`)
  mkdirSync(dirname(outFile), { recursive: true })
  writeFileSync(outFile, html)
  if (problems.length === 0) { console.log("校验通过"); break }
  messages.push({ role: "assistant", content })
  messages.push({
    role: "user",
    content: "校验器报告这些问题，请只输出修正后的完整 HTML 代码块：\n- " + problems.join("\n- "),
  })
}

const report = { model, ctx, kv, ngl, extras, loadMs, rounds, outFile }
writeFileSync(outFile + ".report.json", JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))
stop()
await sleep(1500)
process.exit(0)