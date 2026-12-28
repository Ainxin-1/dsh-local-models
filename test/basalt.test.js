import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createService } from '../index.js'
import { coreManager, gpuProfile, runtimeIssue, unsupported } from '../host/cores.js'
import { catalog, ids, release } from '../host/core-releases.js'
import { layout } from '../host/core-install.js'
import { trialEntry } from '../host/core-race.js'
import { inventory, selectHardware } from '../host/devices.js'
import { nvidiaDevices } from '../host/memory.js'
import { modelEngines } from '../host/model-engines.js'

const targets = [
  [86, 'RTX 30 系列 · Ampere', 'dunkman/Basalt-Ampere', 'v0.11.0-ampere.4'],
  [89, 'RTX 40 系列 · Ada', 'KurrynDev13/Basalt-Ada', 'v0.11.0-ada.4'],
  [120, 'RTX 50 系列 · Blackwell', 'jesdga95/basalt', 'v0.11.0'],
]
const signal = new AbortController().signal
const gpu = (sm) => ({ id: 'GPU-' + sm, uuid: 'GPU-' + sm, sm, driver: 621.24 })
const hw = (sm) => ({ ...gpu(sm), backend: 'cuda', vramMiB: 8000 })
const windows = { skip: process.platform !== 'win32' || process.arch !== 'x64' }
const row = (info) => info.items.find((item) => item.id === 'basalt')
function metadata(repo, tag, filename = 'basalt-' + tag + '-windows-x64.zip') {
  return {
    tag_name: tag,
    assets: [
      { name: 'basalt-' + tag + '-windows-arm64.zip' },
      {
        name: filename,
        size: 100,
        digest: 'sha256:' + 'a'.repeat(64),
        browser_download_url:
          'https://github.com/' + repo + '/releases/download/' + tag + '/' + filename,
      },
    ],
  }
}

test('one Basalt entry selects the matching Windows x64 release from the selected card', async () => {
  assert.equal(catalog.basalt.name, 'Basalt')
  assert.deepEqual(
    ids.filter((id) => id.startsWith('basalt')),
    ['basalt'],
  )
  const data = inventory({
    ram: { freeMiB: 16000 },
    nvidia: nvidiaDevices(
      [
        'RTX 5090, 32000, 30000, 2000, GPU-120, 621.24, 12.0, 0, 01:00.0',
        'RTX 3000 Ada Generation Laptop GPU, 8000, 6000, 2000, GPU-89, 621.24, 8.9, 1, 02:00.0',
        'RTX 3080, 10000, 9000, 1000, GPU-86, 621.24, 8.6, 2, 03:00.0',
      ].join('\n'),
    ),
  })
  for (const [sm, , repo, tag] of targets) {
    const profile = gpuProfile(selectHardware(data, {}, gpu(sm).id), 'win32', 'x64')
    assert.deepEqual(profile, gpu(sm))
    const r = await release('basalt', profile, signal, async (url) => {
      assert.equal(url, 'https://api.github.com/repos/' + repo + '/releases/latest')
      return metadata(repo, tag)
    })
    assert.equal(r.version, tag)
    assert.equal(r.files.length, 1)
    assert.equal(r.files[0].url, metadata(repo, tag).assets[1].browser_download_url)
    const other = targets.find(([otherSm]) => otherSm !== sm)
    for (const bad of [
      metadata(repo, other[3]),
      metadata(other[2], tag),
      metadata(repo, tag, 'basalt-' + other[3] + '-windows-x64.zip'),
      metadata(repo, tag, 'basalt-' + tag + '-windows-arm64.zip'),
    ])
      await assert.rejects(release('basalt', profile, signal, async () => bad))
  }
})

test('unknown, server, split, CPU and unsupported GPUs never default to Ada', async () => {
  for (const profile of [
    ...[null, 75, 80, 87, 90, 100, 121].map(gpu),
    gpuProfile({ ...hw(89), split: true }, 'win32', 'x64'),
    gpuProfile({ ...hw(89), uuid: null }, 'win32', 'x64'),
    gpuProfile({ backend: 'cpu' }, 'win32', 'x64'),
    gpuProfile(hw(120), 'win32', 'arm64'),
  ]) {
    assert(unsupported('basalt', profile))
    let requests = 0
    await assert.rejects(release('basalt', profile, signal, async () => requests++))
    assert.equal(requests, 0)
  }
  assert.match(unsupported('basalt', { ...gpu(86), driver: 570 }), /驱动/)
})

async function folder(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-basalt-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}
async function files(dir) {
  const p = layout(dir, 'basalt')
  for (const f of [p.exe, p.server, p.python]) {
    await mkdir(dirname(f), { recursive: true })
    await writeFile(f, 'fixture')
  }
}

test('Basalt keeps the existing Ada install and independent updates and rollbacks across restarts', async (t) => {
  const dir = await folder(t)
  const registry = join(dir, 'engine-versions.json')
  const ada = { dir: join(dir, 'legacy'), key: 'old', version: 'v0.9.0-ada.2' }
  await files(ada.dir)
  await writeFile(registry, JSON.stringify({ basalt: { current: ada } }))
  let selected = gpu(86),
    revision = 1
  const installs = [],
    checked = []
  const open = () => {
    const manager = coreManager({ engineDir: join(dir, 'engines') }, dir, {
      detectGPU: async () => selected,
      async lookup(id, profile, signal, read, installed) {
        if (id !== 'basalt') return
        checked.push([profile.sm, installed?.key])
        const version = profile.sm + '-' + revision
        return { version, key: version, size: 1 }
      },
      async setup(id, rel, target, cfg, job) {
        assert.equal(job.target.uuid, selected.uuid)
        installs.push(rel.key)
        await files(target)
        return {}
      },
    })
    t.after(() => manager.dispose())
    return manager
  }
  let manager = open()
  const item = () => row(manager.snapshot())
  const apply = () => manager.apply('basalt', item().key)
  for (const [sm, label, repo] of targets) {
    selected = gpu(sm)
    await manager.check()
    assert.equal(item().variant, label)
    assert.equal(item().repo, repo)
    assert.equal(item().ready, sm === 89)
    assert.deepEqual(checked.at(-1), [sm, sm === 89 ? 'old' : undefined])
    if (sm === 89) assert.deepEqual(manager.active('basalt'), ada)
    else assert.throws(() => manager.active('basalt'), /请先安装/)
    await apply()
    assert.equal(manager.active('basalt').basaltSm, sm)
    assert.equal(item().previous, sm === 89 ? ada.version : null)
  }
  selected = gpu(86)
  await assert.rejects(manager.apply('basalt', '120-1'), /设备信息已变化/)
  await manager.check()
  assert.equal(item().current, '86-1')
  revision++
  await manager.check(true)
  assert.equal(item().update, true)
  await apply()
  assert.equal(item().previousKey, '86-1')
  selected = gpu(89)
  await assert.rejects(manager.apply('basalt', '86-1', true), /设备信息已变化/)
  manager.invalidate()
  await assert.rejects(manager.apply('basalt', '86-1', true), /回退版本已变更/)
  await manager.apply('basalt', ada.key, true)
  manager.dispose()
  manager = open()
  await manager.check()
  assert.deepEqual(manager.active('basalt'), ada)
  selected = gpu(86)
  await manager.check()
  assert.equal(item().current, '86-2')
  await manager.apply('basalt', item().previousKey, true)
  assert.equal(item().current, '86-1')
  await apply()
  assert.equal(item().current, '86-2')
  assert.deepEqual(installs, ['86-1', '89-1', '120-1', '86-2'])
  selected = gpu(120)
  await manager.check()
  assert.equal(item().current, '120-1')
  assert.equal(item().previous, null)
  assert.deepEqual(checked.at(-1), [120, '120-1'])
  selected = gpu(75)
  await manager.check()
  assert.equal(item().ready, false)
  assert.equal(item().latest, undefined)
  assert.match(item().blocked, /RTX 30、40、50/)
  assert.throws(() => manager.active('basalt'), /RTX/)
  await assert.rejects(manager.apply('basalt', null, true), /RTX/)
})

test(
  'launch and comparison resolve the selected build even before an online check',
  windows,
  async (t) => {
    const dir = await folder(t)
    const registry = {}
    const model = {
      id: 'test',
      preferredCore: 'basalt',
      format: 'basalt',
      path: join(dir, 'sample.basalt'),
    }
    for (const [sm, , , version] of targets) {
      const entry = { dir: join(dir, String(sm)), version, basaltSm: sm }
      await files(entry.dir)
      registry[sm === 89 ? 'basalt' : 'basalt-sm' + sm] = { current: entry }
    }
    const path = join(dir, 'engine-versions.json')
    await writeFile(path, JSON.stringify(registry))
    const cores = coreManager({}, dir)
    t.after(() => cores.dispose())
    assert.throws(() => cores.active('basalt'), /选择/)
    for (const [sm, variant, , version] of targets) {
      const card = hw(sm)
      const item = row(cores.snapshot([model], card))
      assert.equal(item.current, version)
      assert.equal(item.ready, true)
      assert.equal(item.latest, undefined)
      assert.equal(cores.active('basalt', card).version, version)
      assert.equal((await trialEntry({ cores }, model, 'basalt', 4096, card)).version, version)
      const [option] = modelEngines(model, [item], card).options
      assert.equal(option.variant, variant)
      assert.equal(option.available, true)
    }
    assert.match(runtimeIssue('basalt', hw(120), registry.basalt.current), /不匹配/)
    registry['basalt-sm120'].current = registry.basalt.current
    await writeFile(path, JSON.stringify(registry))
    const item = row(cores.snapshot([model], hw(120)))
    assert.equal(item.ready, false)
    assert.match(modelEngines(model, [item], hw(120)).options[0].reason, /RTX 50/)
    await assert.rejects(trialEntry({ cores }, model, 'basalt', 4096, hw(120)), /RTX 50/)
  },
)

test(
  'selection survives service restart and old Ada model labels remain readable',
  windows,
  async (t) => {
    const dir = await folder(t)
    const path = join(dir, 'example.basalt')
    await writeFile(path, 'sample')
    const state = {
      models: [
        {
          id: 'm_a',
          path,
          name: 'test',
          format: 'basalt',
          preferredCore: 'basalt',
          architecture: 'Basalt-Ada',
        },
      ],
      connections: [
        { id: 'm_b', name: 'remote', remoteId: 'remote', port: 8200, source: 'Basalt-Ada' },
      ],
    }
    await writeFile(join(dir, 'models.json'), JSON.stringify(state))
    const data = inventory({
      ram: { totalMiB: 32000, freeMiB: 18000 },
      nvidia: targets.map(([sm]) => ({ ...hw(sm), name: 'Card ' + sm, totalMiB: 10000 })),
    })
    let service
    const open = async () => {
      service?.dispose()
      service = createService({}, { modelsDir: dir }, { detect: async () => data })
      await service.ready
    }
    t.after(() => service?.dispose())
    await open()
    const snapshot = () => service.dispatch({ op: 'snapshot' })
    for (const [sm, variant, repo] of targets) {
      const deviceId = gpu(sm).id
      assert((await service.dispatch({ op: 'setDevice', deviceId })).ok)
      const view = await snapshot()
      assert.equal(view.hardware.id, deviceId)
      assert.equal(row(view.coreInfo).variant, variant)
      assert.equal(row(view.coreInfo).repo, repo)
      assert.equal(view.models[0].architecture, 'Basalt')
      assert.equal(view.connections[0].source, 'Basalt')
      assert.deepEqual(
        view.sources.filter((name) => name.includes('Basalt')),
        ['Basalt'],
      )
      assert.equal(view.modelEngines.m_a.options[0].variant, variant)
    }
    data.devices.reverse()
    await open()
    assert.equal(row((await snapshot()).coreInfo).variant, targets[2][1])
    assert((await service.dispatch({ op: 'setDevice', deviceId: 'cpu' })).ok)
    const view = await snapshot()
    assert.equal(row(view.coreInfo).repo, undefined)
    assert.match(view.modelEngines.m_a.options[0].reason, /NVIDIA/)
    const saved = JSON.parse(await readFile(join(dir, 'models.json'), 'utf8'))
    assert.deepEqual(saved.models, state.models)
    assert.deepEqual(saved.connections, state.connections)
  },
)
