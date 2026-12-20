import { copyInfo } from './ninfer.js'
import { measure } from './timings.js'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { basename, isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { mkdir, stat, open, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { layout, envFor } from './core-install.js'
import { fitsCore } from './cores.js'
import { catalog } from './core-releases.js'
import { findFreePort, readCmdline } from './system.js'
import { discover } from './connections.js'
import { killTree } from './runtime.js'

export function serverSpec(core, paths, libs, folder, m, file, token) {
  const server = ['-s', '-m', 'serve.server', '--host', '127.0.0.1', '--port', String(m.port)]
  const ctx = String(m.launch.contextSize)
  if (core === 'ninfer')
    return {
      args: [
        file,
        '--model-id',
        m.id,
        '--host',
        '127.0.0.1',
        '--port',
        String(m.port),
        '--no-webui',
        ...(m.launch.disableThinking ? ['--no-thinking'] : []),
        '--device-profile',
        'off',
        '--max-context',
        ctx,
        '--kv-capacity',
        ctx,
        '--kv-dtype',
        Number(ctx) >= 32768 ? 'rk2v4-e8' : 'rk4v4-e8',
        '--gdn-state-fp16',
        '--max-concurrency',
        '1',
        '--prefill-chunk',
        '128',
        '--no-prefix-reuse',
        '--spec',
        ...(m.launch.hasDraftHead && Number(ctx) <= 32768
          ? ['mtp', '--draft-tokens', '2']
          : ['none']),
      ],
    }
  if (core === 'basalt')
    return {
      args: [
        ...server,
        '--engine-bin',
        paths.exe,
        '--model',
        file,
        '--alias',
        token,
        '--max-context',
        ctx,
      ],
    }
  const strata = core === 'strata'
  const profile = join(folder, token + '.json')
  const args = strata
    ? ['--native', file, '--max-context', ctx, '--prefill', 'auto', '--mtp', '2']
    : ['--model', file, '--max-context', ctx, '--expert-profile', join(folder, 'experts.bin')]
  const config = {
    exe: paths.exe,
    cwd: paths.home,
    args,
    tokenizer: join(folder, 'tokenizer'),
    model_name: m.id || token,
    log: join(folder, 'engine.log'),
    lib_dirs: libs,
    port: m.port,
    host: '127.0.0.1',
    open_browser: false,
    parallel: 1,
    ...(strata ? { arch: 'qwen35moe' } : {}),
  }
  return { config, profile, args: [...server, '--engine', 'strata', '--config', profile] }
}
async function warmup(m, signal) {
  if (['ninfer', 'llama'].includes(m.core)) {
    const result = await measure({
      port: m.port,
      alias: m.remoteId,
      signal,
      prompt: 'What is 17 plus 26? Answer with the words "The result is" and then the number.',
      limit: 32,
    })
    if (!/\b43\b/.test(result.text)) throw Error('基础算术对话校验未通过')
    return
  }
  const r = await fetch('http://127.0.0.1:' + m.port + '/v1/chat/completions', {
    method: 'POST',
    signal,
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: m.remoteId,
      messages: [{ role: 'user', content: 'Hello' }],
      max_tokens: 1,
      stream: false,
    }),
  })
  if (!r.ok) {
    await r.body?.cancel()
    throw Error('对话自检失败 · HTTP ' + r.status)
  }
  if (!(await r.json())?.choices?.[0]?.message) throw Error('对话自检未返回消息')
}
export function coreServer(storeDir, onExit, spawnServer = spawn) {
  let live
  function stop() {
    const old = live
    if (!old) return
    live = null
    old.controller.abort()
    if (old.child?.pid && old.child.exitCode === null && old.child.signalCode === null)
      killTree(old.child.pid)
  }
  async function launch(core, entry, state, params, save, abort) {
    if (live) throw Error('请先停止正在运行的引擎')
    const { contextSize } = params
    if (![2048, 4096, 8192, 16384, 32768, 65536, 131072].includes(contextSize))
      throw Error('请选择上下文档位')
    const model = state.models.find((x) => x.id === params.modelId)
    const llama = core === 'llama'
    const basalt = core === 'basalt'
    const file = basalt && !model ? params.path : model?.path
    if (
      typeof file !== 'string' ||
      !isAbsolute(file) ||
      /^[\\/]{2}/.test(file) ||
      (basalt ? !/\.basalt$/i.test(file) : !fitsCore(llama ? 'ninfer' : core, model))
    )
      throw Error('该引擎不适用于所选模型')
    if (!(await stat(file)).isFile()) throw Error('找不到模型文件')
    if (!basalt && model.contextTrain && model.contextTrain < contextSize)
      throw Error('超出模型声明的上下文窗口')
    const copy = core === 'ninfer' ? copyInfo(entry, model) : null
    if (copy && !copy.ready) throw Error('请先转换 NInfer 文本副本')
    const port = await findFreePort(
      8620,
      new Set([...state.models, ...(state.connections || [])].map((x) => x.port)),
    )
    if (!port) throw Error('没有可用端口')
    const id = basalt && !model ? 'm_' + randomUUID() : model.id
    const token = 'dsh-' + randomUUID()
    const m = {
      id,
      core,
      token,
      name: basename(file).replace(/\.basalt$/i, ''),
      source: llama ? 'llama.cpp' : catalog[core].name,
      port,
      launch: {
        contextSize,
        hasDraftHead: copy?.mtp,
        disableThinking: model?.disableThinking === true,
      },
    }
    const folder = join(storeDir, 'sessions', id)
    const p = llama ? { home: entry.dir, exe: entry.exe } : layout(entry.dir, core)
    const env = envFor(entry.dir, entry.libs)
    const spec = llama
      ? { args: entry.argv(model, port) }
      : serverSpec(core, p, entry.libs, folder, m, copy?.file || file, token)
    const controller = new AbortController()
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(300000),
      ...(abort ? [abort] : []),
    ])
    const log = join(folder, 'service.log')
    const current = (live = { controller, model: m, stage: '准备模型' })
    const check = () => {
      signal.throwIfAborted()
      if (current.failure) throw Error(current.failure)
    }
    try {
      await mkdir(folder, { recursive: true })
      if (spec.config) {
        await promisify(execFile)(p.python, ['-s', p.tool, '--gguf', file, '--out', folder], {
          cwd: p.home,
          env,
          signal,
          windowsHide: true,
          timeout: 90000,
        })
        await writeFile(spec.profile, JSON.stringify(spec.config))
      }
      const output = await open(log, 'w')
      try {
        check()
        current.stage = '加载模型'
        const child = (current.child = spawnServer(llama || copy ? p.exe : p.python, spec.args, {
          cwd: p.home,
          env,
          windowsHide: true,
          stdio: ['ignore', output.fd, output.fd],
        }))
        const failed = (message) => {
          current.failure = message
          if (live === current && current.ready) {
            live = null
            onExit(m)
          }
        }
        child.once('error', (err) => failed(err.message))
        child.once('exit', (code) => failed('引擎退出，代码 ' + code))
        if (child.pid) {
          m.pid = child.pid
          save(m)
        }
      } finally {
        await output.close()
      }
      for (;;) {
        check()
        const names = await discover(port).catch(() => [])
        if (names.length) {
          const expected = basalt ? token : id
          if (!names.includes(expected)) throw Error('端口响应与本次启动的模型不匹配')
          m.remoteId = expected
          break
        }
        await delay(600, null, { signal })
      }
      check()
      current.stage = '验证对话'
      await warmup(m, signal)
      check()
      current.stage = '运行中'
      current.ready = true
      save(m)
      return m
    } catch (err) {
      const timedOut = signal.reason?.name === 'TimeoutError'
      if (live === current) stop()
      let tail = ''
      try {
        const f = await open(log, 'r')
        try {
          const size = (await f.stat()).size
          const { buffer } = await f.read(
            Buffer.alloc(Math.min(600, size)),
            0,
            Math.min(600, size),
            Math.max(0, size - 600),
          )
          tail = buffer.toString().trim()
        } finally {
          await f.close()
        }
      } catch {}
      if (copy && /reservation requires|out of memory|cudaMalloc/i.test(tail))
        throw Error('NInfer 显存不足，请选择更小的窗口或使用原模型')
      throw Error(
        (timedOut
          ? '加载超时'
          : err.name === 'AbortError'
            ? '已取消启动'
            : err.message.slice(-400)) + (tail ? ' · ' + tail : ''),
      )
    }
  }
  async function reclaim(m) {
    if (!Number.isSafeInteger(m?.pid) || m.pid <= 0 || !/^dsh-[\da-f-]{36}$/.test(m.token)) return
    const cmd = await readCmdline(m.pid)
    if (
      cmd &&
      ['llama', 'ninfer'].includes(m.core) &&
      /^m_[a-f0-9-]+$/i.test(m.id) &&
      Number.isInteger(m.port)
    ) {
      const binary = m.core === 'llama' ? 'llama-server.exe' : 'ninfer-serve.exe'
      const flag = m.core === 'llama' ? '--alias' : '--model-id'
      if (
        cmd.toLowerCase().includes(binary) &&
        (' ' + cmd + ' ').includes(' --port ' + m.port + ' ') &&
        (' ' + cmd + ' ').includes(' ' + flag + ' ' + m.id + ' ')
      )
        killTree(m.pid)
      return
    }
    if (cmd && cmd.includes('serve.server') && cmd.includes(m.token)) killTree(m.pid)
  }
  return {
    launch,
    stop,
    reclaim,
    get live() {
      return live
    },
    snapshot() {
      if (!live) return null
      const { name, core, source, launch, port, id } = live.model
      return {
        name,
        source,
        core,
        port,
        id,
        contextSize: launch.contextSize,
        stage: live.stage,
        ready: !!live.ready,
        measurement: live.measurement,
        comparison: live.comparison,
      }
    },
  }
}
