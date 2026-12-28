import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile, mkdir, readdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { coreManager, fitsCore, unsupported } from '../host/cores.js'
import { asset, download, receive, strataEngine, release, ids } from '../host/core-releases.js'
import { cleanEntry, layout, verifyBlob } from '../host/core-install.js'
import { serverSpec, coreServer } from '../host/core-server.js'

const gpu = { sm: 89, driver: 621.24 }
const signal = new AbortController().signal
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-test-core-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}
test('Windows release selector uses the official Strata feed even when the compute engine ships under an earlier tag', () => {
  const files = ['cuda12', 'cuda13'].map((variant) => ({
    platform: 'windows-x86_64',
    backend: 'cuda',
    variant,
    version: '0.1.84',
    url:
      'https://github.com/Niko1221/Strata/releases/download/v0.2.34/strata-engine-0.1.84-windows-x86_64-cuda-' +
      variant +
      '.tar.gz',
    sha256: 'a'.repeat(64),
    size: 512,
  }))
  const feed = { engine: { packages: files } }
  assert.equal(strataEngine(feed, gpu).variant, 'cuda13')
  assert.equal(strataEngine(feed, { ...gpu, driver: 577.1 }).variant, 'cuda12')
  files[1].url = files[1].url.replace('Niko1221', 'other')
  assert.throws(() => strataEngine(feed, gpu))
})
test('updater only accepts official assets with digests and rejects unapproved hosts and unsafe paths', async () => {
  const r = {
    tag_name: 'v2',
    assets: [
      {
        name: 'test.zip',
        size: 4,
        browser_download_url: 'https://github.com/author/repo/releases/download/v2/test.zip',
      },
    ],
  }
  assert.throws(() => asset('author/repo', r, /test/))
  r.assets[0].digest = 'sha256:' + '0'.repeat(64)
  assert.equal(asset('author/repo', r, /test/).size, 4)
  assert.throws(() => asset('other/repo', r, /test/))
  for (const url of [
    'https://github.com.example.com/',
    'http://github.com/',
    'https://user@github.com/',
  ])
    await assert.rejects(
      receive(url, signal, 0, () => {}),
      /非官方/,
    )
  for (const name of [
    '../bin/evil',
    'C:/bin/exe',
    'x\\y',
    'x/../y',
    '/abs',
    'a.bin:alt',
    'CON.exe',
    'dir./file',
  ])
    assert.throws(() => cleanEntry(name))
  assert.equal(cleanEntry('bin/basalt.exe'), 'bin/basalt.exe')
  await assert.rejects(release('constructor', gpu, signal), /未知/)
})
test('streamed release downloads enforce length and digest, including Git blob identity for terminal files', async (t) => {
  const dir = await temp(t),
    bytes = Buffer.from('abc')
  const r = { url: 'url', size: 3, sha: createHash('sha256').update(bytes).digest('hex') }
  const stream = async (u, s, max, put) => {
    await put(bytes.subarray(0, 1))
    await put(bytes.subarray(1))
  }
  const out = join(dir, 'out')
  const seen = []
  await download(r, out, signal, (n) => seen.push(n), stream)
  assert.deepEqual(seen, [1, 3])
  assert.deepEqual(await readFile(out), bytes)
  await assert.rejects(
    download({ ...r, size: 4 }, join(dir, 'bad'), signal, () => {}, stream),
    /SHA-256/,
  )
  await assert.rejects(
    download({ ...r, sha: 'a'.repeat(64) }, join(dir, 'wrong'), signal, () => {}, stream),
    /SHA-256/,
  )
  verifyBlob(bytes, createHash('sha1').update('blob 3\0abc').digest('hex'))
  assert.throws(() => verifyBlob(bytes, '0'.repeat(40)))
})
test('Bonsai is never offered as an MoE target, Basalt requires a supported GPU and native file', async () => {
  const m = { architecture: 'qwen35moe', name: 'Qwen3.6-35B-A3B.gguf', path: '/x.gguf' }
  assert(fitsCore('strata', m) && fitsCore('poly', m))
  assert(!fitsCore('poly', { ...m, name: 'Bonsai-27B.gguf' }))
  assert(!fitsCore('basalt', m))
  assert(fitsCore('basalt', { path: 'x.basalt', format: 'basalt' }))
  for (const sm of [86, 89, 120]) assert(!unsupported('basalt', { ...gpu, sm }))
  assert(unsupported('basalt', { ...gpu, sm: 80 }))
  assert(unsupported('poly', { ...gpu, driver: 550 }))
  await assert.rejects(
    coreServer('x', () => {}).launch(
      'basalt',
      {},
      { models: [] },
      { path: m.path, contextSize: 8192 },
    ),
    /不适用/,
  )
})
test('all server commands bind loopback, pass filenames as arguments and use no browser launcher', () => {
  const m = { port: 8844, launch: { contextSize: 8192 } }
  for (const id of ['strata', 'poly', 'basalt']) {
    const path = 'E:\\models\\test name & 中文.' + (id === 'basalt' ? 'basalt' : 'gguf')
    const spec = serverSpec(id, layout('root', id), [], 'folder', m, path, 'dsh-test')
    assert(
      spec.args.includes('127.0.0.1') &&
        spec.args.includes('8844') &&
        spec.args.includes('serve.server'),
    )
    assert(!spec.args.includes('--open'))
    if (id !== 'basalt') assert.equal(spec.config.open_browser, false)
    const args = spec.config?.args || spec.args
    assert(args.includes(path) && args.includes('8192'))
  }
})
async function fixture(t) {
  const dir = await temp(t)
  const state = { version: 'r1', checks: 0 }
  const manager = coreManager({ engineDir: join(dir, 'cores') }, dir, {
    detectGPU: async () => gpu,
    lookup: async (id) => {
      state.checks++
      if (state.unavailable === id) throw Error('offline')
      return { version: state.version, key: id + state.version, size: 1 }
    },
    setup: async (id, r, target, c, job) => {
      const p = layout(target, id)
      for (const f of [p.exe, p.server, p.python, p.tool]) {
        await mkdir(dirname(f), { recursive: true })
        await writeFile(f, r.version)
      }
      if (state.fail) throw Error('broken')
      if (state.hold) await state.hold(job)
      return { libs: [target] }
    },
  })
  t.after(() => manager.dispose())
  await manager.check()
  return { manager, state, dir }
}
test('update, failed update and rollback preserve working versions and leave model data alone', async (t) => {
  const { manager: m, state: s, dir } = await fixture(t)
  await writeFile(join(dir, 'models.json'), 'untouched')
  await m.apply('poly', 'polyr1')
  const orig = m.active('poly')
  await m.check()
  assert.equal(s.checks, ids.length)
  s.version = 'r2'
  s.fail = true
  await m.check(true)
  await assert.rejects(m.apply('poly', 'polyr1'), /重新检查/)
  await assert.rejects(m.apply('poly', 'polyr2'), /broken/)
  assert.deepEqual(m.active('poly'), orig)
  assert.equal((await readdir(join(dir, 'cores'))).length, 1)
  s.fail = false
  await m.apply('poly', 'polyr2')
  assert.equal(m.active('poly').version, 'r2')
  await m.apply('poly', null, true)
  assert.deepEqual(m.active('poly'), orig)
  assert.equal(await readFile(join(dir, 'models.json'), 'utf8'), 'untouched')
})
test('cancelling an install prevents activation and concurrent installs are refused', async (t) => {
  const { manager: m, state: s, dir } = await fixture(t)
  let ready
  const entered = new Promise((r) => (ready = r))
  s.hold = async (job) =>
    new Promise((resolve) => {
      job.signal.addEventListener('abort', resolve, { once: true })
      ready()
    })
  const p = m.apply('strata', 'stratar1')
  await entered
  await assert.rejects(m.apply('poly', 'polyr1'), /忙/)
  m.cancel()
  await assert.rejects(p, /已取消/)
  assert.equal(m.busy, false)
  assert.deepEqual(await readdir(join(dir, 'cores')), [])
})
test('an offline release does not block other checks or disable the existing installation', async (t) => {
  const { manager: m, state: s } = await fixture(t)
  await m.apply('strata', 'stratar1')
  s.unavailable = 'strata'
  await m.check(true)
  const [strata, poly] = m.snapshot().items.filter(x=>!x.native)
  assert(strata.ready && strata.error && !strata.latest)
  assert.equal(poly.latest, 'r1')
})

test('a managed session requires both correct service identity and a working chat request', async (t) => {
  const { createServer } = await import('node:http')
  const { EventEmitter } = await import('node:events')
  const dir = await temp(t)
  const file = join(dir, 'tiny.basalt')
  await writeFile(file, 'test placeholder')
  const state = { models: [] }
  const params = { path: file, contextSize: 8192 }
  const entry = { dir, libs: [] }
  let response = 'fail',
    alias,
    observed
  const spawn = (_, args, { windowsHide,env }) => {
    assert.equal(windowsHide, true)
    if(response==='ok') assert.equal(env.CUDA_VISIBLE_DEVICES,'GPU-bbb')
    alias = args[args.indexOf('--alias') + 1]
    const http = createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/json')
      if (req.url === '/v1/models')
        return res.end(
          JSON.stringify({ data: [{ id: response === 'foreign' ? 'unknown' : alias }] }),
        )
      assert.equal(req.url, '/v1/chat/completions')
      let body = ''
      for await (const b of req) body += b
      observed = JSON.parse(body)
      if (response === 'fail') {
        res.writeHead(503)
        return res.end('{}')
      }
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
    })
    http.listen(Number(args[args.indexOf('--port') + 1]), '127.0.0.1')
    t.after(() => {
      http.closeAllConnections()
      http.close()
    })
    return new EventEmitter()
  }
  const server = coreServer(dir, () => {}, spawn)
  await assert.rejects(
    server.launch('basalt', entry, state, params, () => {}),
    /503/,
  )
  assert.equal(server.snapshot(), null)
  response = 'foreign'
  await assert.rejects(
    server.launch('basalt', entry, state, params, () => {}),
    /不匹配/,
  )
  assert.equal(server.snapshot(), null)
  response = 'ok'
  const m = await server.launch('basalt', entry, state, params, () => {},undefined,{id:'GPU-bbb',uuid:'GPU-bbb'})
  assert.equal(m.remoteId, alias)
  assert.equal(observed.model, alias)
  assert.equal(observed.max_tokens, 1)
  assert.equal(server.snapshot().ready, true)
  server.stop()
  assert.equal(server.snapshot(), null)
})
test('damaged engine registry does not break the ordinary GGUF snapshot or allow an overwrite', async (t) => {
  const { manager: m, dir } = await fixture(t)
  const file = join(dir, 'engine-versions.json')
  await writeFile(file, '{')
  assert.match(m.snapshot().error, /阻止覆盖/)
  await assert.rejects(m.apply('poly', 'polyr1'), /阻止覆盖/)
  assert.equal(await readFile(file, 'utf8'), '{')
})
