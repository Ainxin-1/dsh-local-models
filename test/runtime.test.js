import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntime, slowPrefill } from '../host/runtime.js'
import { openStore } from '../host/store.js'
import { findFreePort } from '../host/system.js'

const chatResponse =
  "if(req.url==='/v1/chat/completions'){res.end('data: '+JSON.stringify({choices:[{delta:{content:\'OK\'},finish_reason:\'stop\'}]})+'\\n\\n');return}"
async function rig(t, script, sampleMemory) {
  const dir = mkdtempSync(join(tmpdir(), 'lm-runtime-'))
  const store = openStore(dir)
  const port = await findFreePort(23231)
  const model = {
    id: 'm_test',
    path: join(dir, 'fixture.gguf'),
    port,
    launch: { contextSize: 4096, kvType: 'q4_0' },
  }
  const state = { models: [model] }
  const cfg = { serverExe: process.execPath, threads: 1, startupTimeoutMs: 6000 }
  const exits = []
  const runtime = createRuntime(
    cfg,
    dir,
    store,
    (id) => exits.push(id),
    (exe, args, options) =>
      spawn(
        exe,
        [
          '-e',
          script,
          String(args[args.indexOf('--port') + 1]),
          String(args[args.indexOf('--ctx-size') + 1]),
        ],
        options,
      ),
    sampleMemory,
  )
  t.after(async () => {
    await runtime.stop(state, model.id)
    runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  return { state, runtime, model, exits, store, dir }
}
test('loading is cancellable before /health is ready', async (t) => {
  const { runtime, state, model, store } = await rig(t, 'setInterval(()=>{},1000)')
  autoModel(model)
  const start = runtime.launch(state, model, {})
  const rejected = assert.rejects(start, /取消/)
  for (let i = 0; !runtime.live && i < 100; i++) await delay(10)
  assert.equal(runtime.snapshot()[0].phase, 'loading')
  runtime.cancel(model.id)
  await rejected
  assert.deepEqual(runtime.snapshot(), [])
  assert.equal(store.load().models[0].runtime, undefined)
})
test('a child exiting before readiness is never marked ready', async (t) => {
  const { runtime, state, model, store } = await rig(t, 'process.exit(12)')
  await assert.rejects(runtime.launch(state, model, {}), /12/)
  assert.equal(runtime.live, null)
  assert.equal(store.load().currentId, undefined)
})
test('health gates readiness, stop waits for exit, port can be reused', async (t) => {
  const { runtime, state, model, exits } = await rig(
    t,
    `
 if(process.env.CUDA_VISIBLE_DEVICES!=='GPU-aaa') process.exit(19)
 const http=require('node:http')
 let ready=false
 setTimeout(()=>{ready=true},450)
 http.createServer((req,res)=>{${chatResponse};res.writeHead(ready?200:503);res.end()}).listen(+process.argv[1],'127.0.0.1')
 `,
  )
  model.launch.target = { id: 'GPU-aaa', uuid: 'GPU-aaa', device: 'CUDA0' }
  await assert.rejects(runtime.launch(state, model, { id: 'GPU-bbb' }), /设备已变化/)
  for (let i = 0; i < 2; i++) {
    const result = await runtime.launch(state, model, { id: 'GPU-aaa' })
    assert.equal(result.phase, 'ready')
    assert.ok(result.readyAt - result.since >= 450)
    await runtime.stop(state, model.id)
    assert.equal(runtime.live, null)
    assert.deepEqual(exits, [])
  }
})
function autoModel(model) {
  Object.assign(model.launch, {
    profile: 'fixture',
    budgetMiB: 7956,
    recommended: 4096,
    candidates: [4096, 2048, 1024],
    weightsBytes: 5000,
    warnings: [],
    kvBytesPerToken: 40,
  })
}
test('only auto retries a fresh allocation error and persists the ready size', async (t) => {
  const { runtime, state, model, store } = await rig(
    t,
    `
    if (+process.argv[2] > 2048) {
      console.error('CUDA error: out of memory')
      process.exit(1)
    }
    require('node:http').createServer((req,res)=>{${chatResponse};res.end()}).listen(+process.argv[1],'127.0.0.1')
  `,
  )
  autoModel(model)
  const result = await runtime.launch(state, model, {})
  assert.equal(result.launch.contextSize, 2048)
  assert.equal(result.launch.estimatedVramBytes, 5000 + 2048 * 40)
  assert.equal(model.contextSize, undefined)
  assert.deepEqual(
    store.load().models[0].contextTrials.map((r) => [r.size, r.ok]),
    [[4096, false]],
  )
  await runtime.stop(state, model.id)
  model.contextSize = 4096
  model.launch.contextSize = 4096
  await assert.rejects(runtime.launch(state, model, {}), /已退出/)
  assert.equal(model.launch.contextSize, 4096)
})
test('a cold wake-up or an unsupported timing endpoint does not blacklist a tier', async (t) => {
  const rates = [32, 333, 48, 30, null]
  const model = { port: 8200, launch: { contextSize: 65536 } }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:8200/completion')
    assert.equal(JSON.parse(options.body).n_predict, 1)
    return Response.json({ timings: { prompt_n: 512, prompt_per_second: rates.shift() } })
  })
  const c = new AbortController()
  assert.equal(await slowPrefill(model, c.signal), false)
  assert.equal(await slowPrefill(model, c.signal), true)
  assert.equal(await slowPrefill(model, c.signal), null)
  assert.equal(rates.length, 0)
  c.abort()
  await assert.rejects(slowPrefill(model, c.signal), /abort/i)
})
test('shared memory pressure backs off auto only and a ready endpoint never promotes a manual tier', async (t) => {
  const spill = { dedicatedMiB: 7941, sharedMiB: 4494 }
  const samples = [spill, { dedicatedMiB: 7810, sharedMiB: 96 }, spill, null]
  const { runtime, state, model } = await rig(
    t,
    "require('node:http').createServer((req,res)=>{" +
      chatResponse +
      ";res.end(JSON.stringify({timings:{prompt_per_second:5,prompt_n:512}}))}).listen(+process.argv[1],'127.0.0.1')",
    async () => samples.shift(),
  )
  autoModel(model)
  model.launch.gpuLayers = 66
  const budget = { source: 'nvidia-smi' }
  const result = await runtime.launch(state, model, budget)
  assert.equal(result.launch.contextSize, 2048)
  assert.equal(model.contextTrials[0].reason, 'slow-prefill')
  await runtime.stop(state, model.id)
  for (const shared of [true, false]) {
    model.contextSize = 4096
    Object.assign(model.launch, { contextSize: 4096, fitsEntirely: false, warnings: [] })
    const manual = await runtime.launch(state, model, budget)
    assert.equal(manual.launch.contextSize, 4096)
    assert.equal(manual.launch.recommended, 2048)
    assert.equal(manual.launch.fitsEntirely, false)
    assert.equal(manual.launch.warnings.length, Number(shared))
    await runtime.stop(state, model.id)
  }
  assert.equal(samples.length, 0)
})
test('an old OOM line cannot trigger retries for a different startup error', async (t) => {
  const { runtime, state, model, dir } = await rig(t, 'process.exit(3)')
  autoModel(model)
  writeFileSync(join(dir, 'server-' + model.id + '.log'), 'failed to allocate memory\n')
  await assert.rejects(runtime.launch(state, model, {}), /已退出/)
  assert.equal(model.launch.contextSize, 4096)
  assert.equal(model.contextTrials, undefined)
})

test('a healthy process with HTTP 500 chat must never become ready', async (t) => {
  const { runtime, state, model, store } = await rig(
    t,
    "require('node:http').createServer((req,res)=>{res.writeHead(req.url==='/health'?200:500);res.end('{}')}).listen(+process.argv[1],'127.0.0.1')",
  )
  autoModel(model)
  await assert.rejects(runtime.launch(state, model, {}), /启动对话检查失败.*500/)
  assert.equal(runtime.live, null)
  assert.equal(store.load().models[0].runtime, undefined)
  assert.equal(model.contextTrials, undefined)
})
