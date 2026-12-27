import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { download, release, uv } from '../host/core-releases.js'
import { pinned } from '../host/native-assets.js'
import { converter, tokenizer } from '../host/ninfer-assets.js'

const gpu = { sm: 89, driver: 620 }
const signal = new AbortController().signal
const first = 'gh-proxy.com',
  second = 'gh-proxy.org'
const data = Buffer.from('good')
const file = { ...uv, size: data.length, sha: createHash('sha256').update(data).digest('hex') }
async function output(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-sources-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return join(dir, 'asset.zip')
}
function mock(t, handler) {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const u = new URL(url)
    assert.equal(init.credentials, 'omit')
    assert.equal(init.redirect, 'manual')
    assert.equal(new Headers(init.headers).has('Authorization'), false)
    calls.push(u.hostname)
    return handler(u, calls.length, init)
  })
  return calls
}
test('a pinned release resolves through the first mirror with no direct API request', async (t) => {
  const hosts = mock(t, (u) => {
    assert.equal(
      u.href,
      'https://' + first + '/https://api.github.com/repos/PrismML-Eng/llama.cpp/releases/latest',
    )
    return Response.json(pinned.llama)
  })
  const r = await release('llama', gpu, signal)
  assert.equal(r.files[0].url, pinned.llama.assets.at(-1).browser_download_url)
  assert.deepEqual(hosts, [first])
})
test('an HTML success response falls through to the next mirror', async (t) => {
  const hosts = mock(t, (_, n) => (n === 1 ? new Response('<html>') : Response.json(pinned.tandem)))
  await release('tandem', gpu, signal)
  assert.deepEqual(hosts, [first, second])
})
test('two mirrors cannot authorize tampered executable digests', async (t) => {
  const fake = structuredClone(pinned.llama)
  fake.assets.at(-1).digest = 'sha256:' + '1'.repeat(64)
  const hosts = mock(t, (_, n) => Response.json(n < 3 ? fake : pinned.llama))
  const r = await release('llama', gpu, signal)
  assert.equal('sha256:' + r.files[0].sha, pinned.llama.assets.at(-1).digest)
  assert.deepEqual(hosts, [first, second, 'api.github.com'])
})
test('unverified metadata is refused when official confirmation fails', async (t) => {
  const fake = structuredClone(pinned.llama)
  fake.assets.at(-1).size++
  mock(t, (_, n) => (n < 3 ? Response.json(fake) : new Response(null, { status: 429 })))
  await assert.rejects(release('llama', gpu, signal), /限流/)
})
test('a corrupted stream is discarded before retrying, then official download is verified', async (t) => {
  const out = await output(t),
    progress = []
  const hosts = mock(t, (_, n) => new Response(n === 1 ? 'evil' : n === 2 ? 'x' : data))
  await download(file, out, signal, (n) => progress.push(n))
  assert.deepEqual(hosts, [first, second, 'github.com'])
  assert.deepEqual(progress, [4, 0, 1, 0, 4])
  assert.deepEqual(await readFile(out), data)
})
test('redirects cannot add arbitrary origins, and failed mirrors never forward signed links', async (t) => {
  const out = await output(t)
  const hosts = mock(t, (u, n) => {
    if (n === 1) return Response.redirect('https://unknown.invalid/file')
    if (n === 2)
      return Response.redirect('https://release-assets.githubusercontent.com/file?sig=secret')
    if (n === 3) return new Response(null, { status: 403 })
    assert.equal(u.href, uv.url)
    return new Response(data)
  })
  await download(file, out, signal, () => {})
  assert.deepEqual(hosts, [first, second, 'release-assets.githubusercontent.com', 'github.com'])
})
test('cancelling a partial transfer neither retries nor leaves a file', async (t) => {
  const out = await output(t),
    ac = new AbortController()
  const hosts = mock(t, () => new Response(data))
  await assert.rejects(
    download(file, out, ac.signal, (n) => {
      if (n) ac.abort()
    }),
    { name: 'AbortError' },
  )
  assert.deepEqual(hosts, [first])
  assert.deepEqual(await readdir(join(out, '..')), [])
})
test('all routes failing cleans up the partial package and preserves existing files', async (t) => {
  const out = await output(t)
  const hosts = mock(t, () => new Response('bad'))
  await assert.rejects(
    download(file, out, signal, () => {}),
    /SHA-256/,
  )
  assert.deepEqual(await readdir(join(out, '..')), [])
  await writeFile(out, 'old')
  await assert.rejects(
    download(file, out, signal, () => {}),
    { code: 'EEXIST' },
  )
  assert.equal(await readFile(out, 'utf8'), 'old')
  assert.equal(hosts.length, 3)
})
test('source archive retry covers Git blob verification, with GitHub archive syntax', async (t) => {
  const out = await output(t)
  const hosts = mock(t, (u, n) => {
    assert(u.pathname.includes('/https://github.com/iamwavecut/ninfer-all/archive/'))
    return new Response(n === 1 ? 'invalid' : 'good')
  })
  await download(
    {
      url: converter.url,
      source: true,
      verify: async (p) => assert.deepEqual(await readFile(p), data),
    },
    out,
    signal,
    () => {},
  )
  assert.deepEqual(hosts, [first, second])
})
test('tokenizer downloads use a separate HF mirror then official fallback', async (t) => {
  const out = await output(t)
  const hosts = mock(t, (_, n) =>
    n === 1 ? new Response(null, { status: 502 }) : new Response(data),
  )
  await download({ ...file, url: tokenizer[0].url }, out, signal, () => {})
  assert.deepEqual(hosts, ['hf-mirror.com', 'huggingface.co'])
})

test('a stale mirror cannot advertise a downgrade as an upgrade', async (t) => {
  const hosts = mock(t, () => Response.json(pinned.llama))
  await assert.rejects(
    release('llama', gpu, signal, undefined, { version: 'prism-b12369-aabbccd · CUDA 13.3' }),
    /早于本机/,
  )
  assert.deepEqual(hosts, [first, second, 'api.github.com'])
})
test('a stalled mirror fails over without aborting the user request', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const out = await output(t)
  let start
  const started = new Promise((resolve) => {
    start = resolve
  })
  const hosts = mock(t, (_, n, opts) =>
    n === 1
      ? new Promise((_, reject) => {
          opts.signal.addEventListener('abort', () => reject(opts.signal.reason))
          start()
        })
      : new Response(data),
  )
  const pending = download(file, out, signal, () => {})
  await started
  t.mock.timers.tick(12500)
  await pending
  assert.deepEqual(hosts, [first, second])
})

test('engine archives resume only with a pinned checksum and exact byte range', async (t) => {
  const out = await output(t)
  const dir = join(out, '..')
  const partial = join(dir, '.' + file.sha + '.part')
  await writeFile(partial, 'go')
  const calls = mock(t, (_, n, init) => {
    assert.equal(init.headers.Range, 'bytes=2-')
    return new Response('od', { status: 206, headers: { 'content-range': 'bytes 2-3/4' } })
  })
  await download({ ...file, resumeDir: dir }, out, signal, () => {})
  assert.equal(calls.length, 1)
  assert.deepEqual(await readFile(out), data)
  await assert.rejects(readFile(partial), { code: 'ENOENT' })
})
