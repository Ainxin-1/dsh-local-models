import { MagnitudeError, magnitudePaths, checkPublisher, prepareMagnitude } from './magnitude.js'
import { deviceEnv } from './devices.js'
import { belArgs, scaleShard } from './betelgeuse.js'
import { readGguf } from '../gguf.js'
import { copyInfo } from './ninfer.js'
import { measure } from './timings.js'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { basename, isAbsolute, join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { mkdir, stat, open, writeFile, unlink } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { layout, envFor } from './core-install.js'
import { redact } from './diagnostics.js'
import { fitsCore } from './cores.js'
import { catalog } from './core-releases.js'
import { findFreePort, readCmdline } from './system.js'
import { discover } from './connections.js'
import { nativeId } from './native.js'
import { killTree } from './runtime.js'

export function serverSpec(core, paths, libs, folder, m, file, token) {
  if (core === 'betelgeuse') return { args: belArgs(m, file) }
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
  if (['llama', 'tandem', 'ninfer', 'betelgeuse'].includes(m.core)) {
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
  const mag = m.core === 'magnitude'
  const r = await fetch(
    'http://127.0.0.1:' + m.port + (mag ? '/inference' : '') + '/v1/chat/completions',
    {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: m.remoteId,
        messages: [{ role: 'user', content: 'Hello' }],
        ...(mag ? { reasoning_effort: 'none' } : {}),
        max_tokens: mag ? 64 : 1,
        stream: false,
      }),
    },
  )
  if (!r.ok) {
    await r.body?.cancel()
    throw Error('对话自检失败 · HTTP ' + r.status)
  }
  const msg = (await r.json())?.choices?.[0]?.message
  if (!msg || (mag && !msg.content?.trim())) throw Error('对话自检未返回消息')
}
export function coreServer(storeDir, onExit, spawnServer = spawn) {
  let live, closing
  async function drain() {
    stop()
    if (!closing) return
    const timer = new AbortController()
    try {
      await Promise.race([
        closing,
        delay(15000, null, { signal: timer.signal }).then(() => {
          throw Error('上一个引擎未退出，已中止验证')
        }),
      ])
    } finally {
      timer.abort()
    }
  }
  function stop() {
    const old = live
    if (!old) return
    live = null
    old.controller.abort()
    if (old.child?.pid && old.child.exitCode === null && old.child.signalCode === null)
      if (
        process.platform === 'win32' &&
        ['llama', 'tandem', 'betelgeuse', 'ninfer'].includes(old.model.core)
      )
        old.child.kill()
      else killTree(old.child.pid)
  }
  async function launch(core, entry, state, params, save, abort, target) {
    if (live) throw Error('请先停止正在运行的引擎')
    const { contextSize } = params
    if (
      !(core === 'magnitude' && contextSize === null) &&
      ![2048, 4096, 8192, 16384, 32768, 65536, 131072].includes(contextSize) &&
      !(contextSize === 262144 && nativeId(core))
    )
      throw Error('请选择上下文档位')
    const model = state.models.find((x) => x.id === params.modelId)
    const llama = nativeId(core) && typeof entry.argv === 'function'
    const mag = core === 'magnitude'
    const basalt = core === 'basalt'
    const file = basalt && !model ? params.path : model?.path
    if (
      typeof file !== 'string' ||
      !isAbsolute(file) ||
      /^[\\/]{2}/.test(file) ||
      (basalt
        ? !/\.basalt$/i.test(file)
        : llama
          ? !model || !/\.gguf$/i.test(file)
          : !fitsCore(core, model))
    )
      throw Error('该引擎不适用于所选模型')
    if (!(await stat(file)).isFile()) throw Error('找不到模型文件')
    if (!basalt && model.contextTrain && model.contextTrain < contextSize)
      throw Error('超出模型声明的上下文窗口')
    let scales
    if (core === 'betelgeuse') {
      const info = await readGguf(file, { includeScales: true })
      if (
        info.error ||
        info.architecture !== model.architecture ||
        !fitsCore(core, { ...model, ...info })
      )
        throw Error('模型文件有变化或量化格式不受 Betelgeuse 支持，请重新添加模型')
      scales = scaleShard(info)
      if (info.contextTrain && contextSize > info.contextTrain)
        throw Error('超出模型声明的上下文窗口')
    }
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
      ...(core === 'betelgeuse' ? { architecture: model.architecture } : {}),
      source: catalog[core].name,
      port,
      launch: {
        target,
        contextSize,
        hasDraftHead: copy?.mtp,
        disableThinking: model?.disableThinking === true,
      },
    }
    const folder = join(storeDir, 'sessions', id)
    const p = llama ? { home: entry.dir, exe: entry.exe } : layout(entry.dir, core)
    const env = deviceEnv(target, envFor(entry.dir, entry.libs))
    if (core === 'betelgeuse') {
      for (const k of Object.keys(env)) if (/^(?:BEL_|LLAMA_ARG_)/i.test(k)) delete env[k]
    }
    const cli = mag ? magnitudePaths().launcher : null
    if (mag) env.MAGNITUDE_PORT = String(port)
    const spec = mag
      ? { args: ['serve'] }
      : llama
        ? { args: entry.argv(model, port) }
        : serverSpec(core, p, entry.libs, folder, m, copy?.file || file, token)
    const controller = new AbortController()
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(mag ? 900000 : 300000),
      ...(abort ? [abort] : []),
    ])
    const log = join(folder, 'service.log')
    const current = (live = { controller, model: m, stage: '准备模型', since: Date.now() })
    const check = () => {
      signal.throwIfAborted()
      if (current.failure) throw Error(current.failure)
    }
    try {
      await mkdir(folder, { recursive: true })
      if (mag) await checkPublisher(dirname(cli), ['magnitude.exe'], signal)
      if (scales) {
        const shard = join(folder, token + '.gguf')
        await writeFile(shard, scales, { flag: 'wx' })
        current.shard = shard
        spec.args.push('--shard', basename(shard))
      }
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
        const child = (current.child = spawnServer(
          cli || (llama || copy || core === 'betelgeuse' ? p.exe : p.python),
          spec.args,
          {
            cwd: current.shard ? folder : p.home,
            env,
            windowsHide: true,
            stdio: ['ignore', output.fd, output.fd],
          },
        ))
        if (child.pid) closing = new Promise((resolve) => child.once('close', resolve))
        const failed = (message) => {
          current.failure = message
          if (live === current && current.ready) {
            live = null
            onExit(m)
          }
        }
        if (current.shard) child.once('close', () => unlink(current.shard).catch(() => {}))
        child.once('error', (err) => failed(err.message))
        child.once('exit', (code) => failed('引擎退出，代码 ' + code))
        if (child.pid) {
          m.pid = child.pid
          save(m)
        }
      } finally {
        await output.close()
      }
      if (mag) {
        const resolved = await prepareMagnitude({
          exe: cli,
          env,
          signal,
          current,
          model,
          check,
          allowFolder: params.allowFolder,
        })
        m.remoteId = resolved.id
        m.launch.contextSize = resolved.contextSize
        if (!(await discover(port, m.source)).includes(m.remoteId))
          throw new MagnitudeError('Magnitude 未提供此模型的对话接口')
        if (params.allowFolder) model.magnitudeFolderApproved = model.path
      } else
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
      if (!params.trial) await warmup(m, signal)
      check()
      current.stage = '运行中'
      current.readyAt = Date.now()
      current.ready = true
      save(m)
      return m
    } catch (err) {
      if (current.shard && !current.child) await unlink(current.shard).catch(() => {})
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
      if (mag && err instanceof MagnitudeError) throw err
      if (mag)
        throw Error(
          timedOut ? 'Magnitude 初始化超时，请检查网络与运行组件' : redact(err.message).slice(-320),
        )
      if (
        !timedOut &&
        err.name !== 'AbortError' &&
        current.child?.pid &&
        /out of memory|cudaMalloc.*(?:fail|error)|allocation failed|CUDA_ERROR_OUT_OF_MEMORY|reservation requires/i.test(
          tail,
        )
      ) {
        const failure = Error(m.source + ' 显存不足，请释放显存或换用其他引擎')
        failure.memoryFailure = true
        throw failure
      }
      throw Error(
        (timedOut
          ? '加载超时'
          : err.name === 'AbortError'
            ? '已取消启动'
            : redact(err.message).slice(-400)) + (tail ? ' · ' + redact(tail) : ''),
      )
    }
  }
  async function reclaim(m) {
    if (!Number.isSafeInteger(m?.pid) || m.pid <= 0 || !/^dsh-[\da-f-]{36}$/.test(m.token)) return
    const cmd = await readCmdline(m.pid)
    if (
      cmd &&
      ['llama', 'tandem', 'ninfer', 'betelgeuse'].includes(m.core) &&
      /^m_[a-f0-9-]+$/i.test(m.id) &&
      Number.isInteger(m.port)
    ) {
      const binary =
        m.core === 'betelgeuse'
          ? 'bel-server.exe'
          : nativeId(m.core)
            ? m.core + '-server'
            : 'ninfer-serve.exe'
      const flag = m.core === 'ninfer' ? '--model-id' : '--alias'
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
    drain,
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
        pid: live.model.pid,
        contextSize: launch.contextSize,
        stage: live.stage,
        since: live.since,
        readyAt: live.readyAt,
        ready: !!live.ready,
        measurement: live.measurement,
      }
    },
  }
}
