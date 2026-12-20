import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { fitsCore, coreManager } from '../host/cores.js'
import { serverSpec, coreServer } from '../host/core-server.js'
import { release } from '../host/core-releases.js'
import { bundledRelease } from '../host/ninfer-assets.js'
import { convertArgs, copyInfo, publish, convert } from '../host/ninfer.js'
import { ranked } from '../host/core-race.js'
const example = {
  id: 'm_1',
  architecture: 'qwen35',
  path: 'Ternary-Bonsai-2.5-27B-Uncensored-PTQ1_0-mtp.gguf',
}
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-ninfer-'))
  t.after(() => rm(dir, { force: true, recursive: true, maxRetries: 3 }))
  const entry = { dir: join(dir, 'ninfer-x') }
  const m = { ...example, path: join(dir, example.path) }
  await writeFile(m.path, 'original')
  return { dir, entry, m }
}
test('NInfer only accepts supported local 27B variants', () => {
  assert(fitsCore('ninfer', example))
  assert(fitsCore('ninfer', { ...example, path: 'Bonsai-2-27B-PTQ1_0.gguf' }))
  for (const path of ['Bonsai-2-9B-PQ2_0-MTP-Q8_0.gguf', 'Bonsai-2-27B-Q4_0.gguf', 'other.gguf'])
    assert(!fitsCore('ninfer', { ...example, path }))
  assert(!fitsCore('ninfer', { ...example, architecture: 'qwen35moe' }))
  assert(!fitsCore('ninfer', { ...example, missing: true }))
})
test('NInfer installation requires a compatible single-volume CUDA binary and pinned converter assets', async () => {
  const lookup = (r, sm = 89) => release('ninfer', { sm }, null, async () => r)
  const r = await lookup(bundledRelease)
  assert.equal(r.files.length, 7)
  assert(r.files.every((a) => /^[a-f0-9]{64}$/.test(a.sha) && a.size > 0))
  await assert.rejects(lookup(bundledRelease, 70))
  const bad = structuredClone(bundledRelease)
  bad.assets.push({ name: bad.assets[0].name.slice(0, -1) + '2' })
  await assert.rejects(lookup(bad), /多卷/)
  bad.assets[0].digest = ''
  await assert.rejects(lookup(bad), /校验/)
})
test('text conversion preserves original, rejects invalid or stale output and never overwrites', async (t) => {
  const { entry, m } = await fixture(t),
    x = copyInfo(entry, m)
  assert(x.mtp && !x.ready)
  const part = join(x.dir, 'stage.ninfer')
  await mkdir(x.dir)
  const header = Buffer.from('NINFER\0\x04')
  await writeFile(part, 'wrong file')
  await assert.rejects(publish(entry, m, x, part))
  await writeFile(part, header)
  await publish(entry, m, x, part)
  assert(copyInfo(entry, m).ready)
  assert.equal(await convert(entry, m, {}), x.file)
  await writeFile(part, header)
  await assert.rejects(publish(entry, m, x, part), { code: 'EEXIST' })
  assert.equal(await readFile(m.path, 'utf8'), 'original')
  await writeFile(m.path, 'original changed')
  assert(!copyInfo(entry, m).ready)
  await assert.rejects(publish(entry, m, x, part))
  assert.throws(() => copyInfo(entry, { ...m, id: '../invalid' }))
  assert(!convertArgs(entry.dir, m, false, part).includes('--proposal'))
  assert(convertArgs(entry.dir, m, true, part).includes('--proposal'))
})
test('unconverted GGUF is never passed to ninfer-serve', async (t) => {
  const { dir, entry, m } = await fixture(t)
  const server = coreServer(
    dir,
    () => {},
    () => assert.fail('must not spawn'),
  )
  await assert.rejects(
    server.launch('ninfer', entry, { models: [m] }, { modelId: m.id, contextSize: 8192 }, () => {}),
    /转换/,
  )
  assert(!server.live)
})
test('NInfer binds only loopback, reserves the requested window, and avoids oversized MTP', () => {
  for (const contextSize of [8192, 32768, 65536]) {
    const { args } = serverSpec(
      'ninfer',
      {},
      [],
      null,
      { id: 'm_1', port: 8123, launch: { contextSize, hasDraftHead: true } },
      'a b.ninfer',
    )
    const arg = (k) => args[args.indexOf(k) + 1]
    assert.equal(arg('--host'), '127.0.0.1')
    assert(args.includes('--no-webui'))
    assert.equal(arg('--kv-capacity'), String(contextSize))
    assert.equal(arg('--max-context'), String(contextSize))
    assert.equal(arg('--kv-dtype'), contextSize >= 32768 ? 'rk2v4-e8' : 'rk4v4-e8')
    assert.equal(arg('--spec'), contextSize > 32768 ? 'none' : 'mtp')
  }
})
test('race rejects invalid, failed and unstable candidates before ranking', () => {
  const good = { ok: true, tps: 26 }
  assert.deepEqual(
    ranked([
      { ok: false, tps: 78 },
      { ok: true, tps: Infinity },
      { ok: true, tps: 80, unstable: true },
      good,
      { ok: true, tps: 38 },
    ]),
    [{ ok: true, tps: 38 }, good],
  )
})
test('cancel and dispose release the converter and comparison lock', async (t) => {
  const { dir } = await fixture(t)
  const c = coreManager({}, dir)
  for (const finish of [() => c.cancel(), () => c.dispose()]) {
    const task = c.withTask(async (job) => {
      job.step('test')
      await new Promise((resolve) => job.signal.addEventListener('abort', resolve, { once: true }))
      job.signal.throwIfAborted()
    })
    assert.equal(c.snapshot().task.stage, 'test')
    await assert.rejects(
      c.withTask(() => {}),
      /忙/,
    )
    finish()
    await assert.rejects(task)
    assert.equal(c.busy, false)
  }
})
