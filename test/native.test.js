import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, writeFile, rm, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { nativeBin, nativePath } from '../host/native.js'
import { pinned } from '../host/native-assets.js'
import { release } from '../host/core-releases.js'
import { coreManager } from '../host/cores.js'
import { createEngines } from '../host/engines.js'
const gpu = { driver: 621.24, sm: 89 }
const resolve = (id, device = gpu, metadata = pinned[id]) =>
  release(id, device, null, async () => metadata)
test('Windows stable CUDA builds always pair server and driver-specific runtime', async () => {
  for (const id of ['llama', 'tandem']) {
    const current = await resolve(id)
    const old = await resolve(id, { sm: 61, driver: 577 })
    for (const [version, number] of [
      [current, '13'],
      [old, '12'],
    ]) {
      assert.equal(version.files.length, 2)
      for (const f of version.files) {
        assert(f.name.includes('win-cuda-' + number))
        assert.match(f.sha, /^[a-f0-9]{64}$/)
        assert.match(f.name, /-x64\.zip$/)
      }
      assert.match(version.files[1].name, /^cudart-/)
      assert.equal(version.size, version.files[0].size + version.files[1].size)
    }
    assert.notEqual(current.key, old.key)
  }
})
test('llama.cpp can use CPU on Windows without NVIDIA, tandem cannot', async () => {
  const cpu = await resolve('llama', { error: 'no GPU' })
  assert.equal(cpu.files.length, 1)
  assert.match(cpu.files[0].name, /win-cpu-x64/)
  await assert.rejects(resolve('tandem', { error: 'no GPU' }), /NVIDIA/)
  await assert.rejects(resolve('llama', { unsupportedOS: true }), /Windows/)
})
test('missing or untrusted CUDA components never reach the installer', async () => {
  for (const id of ['llama', 'tandem']) {
    const r = structuredClone(pinned[id])
    const f = r.assets.find((a) => a.name.startsWith('cudart-') && a.name.includes('cuda-13'))
    f.browser_download_url = 'https://example.org/mirror.zip'
    await assert.rejects(resolve(id, gpu, r), /来源/)
    r.assets = r.assets.filter((a) => a !== f)
    await assert.rejects(resolve(id, gpu, r), /匹配/)
  }
})
test('managed binaries are picked up without restart, can switch back, and fall back when a DLL is missing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'native-engines-'))
  t.after(() => rm(dir, { force: true, recursive: true, maxRetries: 3 }))
  const cfg = { serverExe: join(dir, 'original.exe'), engineDir: join(dir, 'installed') }
  await writeFile(cfg.serverExe, 'untouched')
  let version = 'first'
  const c = coreManager(cfg, dir, {
    detectGPU: async () => gpu,
    lookup: async (id) => ({ key: id + version, version, size: 1 }),
    setup: async (id, r, path) => {
      await writeFile(join(path, nativeBin[id]), 'test')
      await writeFile(join(path, 'ggml.dll'), 'test')
      return { required: ['ggml.dll'] }
    },
  })
  t.after(() => c.dispose())
  const e = createEngines(cfg, dir)
  assert.equal(e.exe(), cfg.serverExe)
  await c.check()
  assert(c.snapshot().items.find((x) => x.id === 'llama').usingOriginal)
  await c.apply('llama', 'llamafirst')
  const first = e.exe()
  assert.equal(first, join(c.active('llama').dir, nativeBin.llama))
  await c.apply('tandem', 'tandemfirst')
  assert.equal(e.exe('tandem'), join(c.active('tandem').dir, nativeBin.tandem))
  c.switchNative('llama', true)
  assert.equal(e.exe(), cfg.serverExe)
  c.switchNative('llama', false)
  assert.equal(e.exe(), first)
  version = 'next'
  await c.check(true)
  await c.apply('llama', 'llamanext')
  assert.notEqual(e.exe(), first)
  await c.apply('llama', null, true)
  assert.equal(e.exe(), first)
  const current = c.active('llama')
  assert.equal(nativePath('llama', { ...current, required: ['../other.dll'] }), null)
  await unlink(join(current.dir, 'ggml.dll'))
  assert.equal(e.exe(), cfg.serverExe)
  const row = c.snapshot().items.find((i) => i.id === 'llama')
  assert(!row.ready && row.usingOriginal)
  assert.throws(() => c.switchNative('llama', false))
  assert.equal(await readFile(cfg.serverExe, 'utf8'), 'untouched')
})
