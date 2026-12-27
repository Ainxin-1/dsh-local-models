import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createBench } from '../host/benchmark.js'
import { createService } from '../index.js'
import { createPlanner, recommend } from '../host/planner.js'
import { createRuntime } from '../host/runtime.js'
import { nvidiaDevices, amdDevices } from '../host/memory.js'
import { engineDevices, inventory, selectHardware, binding, deviceEnv } from '../host/devices.js'
import { gpuProfile, runtimeIssue, unsupported } from '../host/cores.js'
import { signature } from '../host/engines.js'

const ram = { totalMiB: 32000, freeMiB: 10000, usedMiB: 22000 }
const two = nvidiaDevices(
  'Small, 6000, 4000, 1800, GPU-aaa, 577.1, 7.5, 0, 0000:01:00.0\nLarge, 16000, 12000, 3500, GPU-bbb, 621.24, 8.9, 1, 0000:02:00.0',
)
const listed = engineDevices(
  'Available devices:\n  CUDA0: Large (16000 MiB, 11700 MiB free)\n  CUDA1: Small (6000 MiB, 3600 MiB free)',
)
const machine = (nvidia = two) =>
  inventory({
    ram,
    nvidia,
    listed: listed.filter((d) => nvidia.some((c) => c.name === d.name)),
    hasLlama: true,
  })
const cfg = { backend: 'auto', threads: 8, extraArgs: ['--min-p', '0'] }
const gguf = {
  sizeBytes: 50 * 2 ** 20,
  layerCount: 24,
  contextTrain: 4096,
  kvLayerCount: 24,
  kvHeadCount: 4,
  keyLength: 128,
  valueLength: 128,
}
const model = { id: 'm_x', path: 'x.gguf' }

test('ranking, drivers and launch handles all refer to the same physical card', () => {
  const hw = selectHardware(machine())
  assert.deepEqual(
    [hw.id, hw.driver, hw.sm, hw.vramMiB, hw.usedMiB],
    ['GPU-bbb', 621.24, 89, 12000, 3500],
  )
  assert.equal(unsupported('basalt', hw), undefined)
  assert(unsupported('basalt', two[0]))
  const small = selectHardware(machine([...two].reverse()), cfg, 'GPU-aaa')
  assert.equal(small.token, 'CUDA1')
  assert.equal(small.vramMiB, 4000)
  assert.deepEqual(binding(small), { id: 'GPU-aaa', uuid: 'GPU-aaa', device: 'CUDA0' })
  const env = { PATH: 'test' }
  for (const engine of ['llama', 'tandem', 'ninfer', 'strata', 'basalt', 'betelgeuse', 'poly']) {
    assert.equal(deviceEnv(binding(small, engine), env).CUDA_VISIBLE_DEVICES, small.uuid)
  }
  assert.deepEqual(env, { PATH: 'test' })
  const key = (h) => signature(gguf, model, h, cfg, { exe: () => null }, null, [])
  assert.notEqual(key(hw), key(small))
  assert.equal(key(hw), key(selectHardware(machine([...two].reverse()))))
})

test('duplicate GPU names rely on per-UUID visibility, never SMI or engine position', () => {
  const cards = two.map((c, i) => ({ ...c, name: 'Twin', visible: i === 0 }))
  const data = inventory({
    ram,
    nvidia: cards,
    hasLlama: true,
    listed: engineDevices('CUDA0: Twin\nCUDA1: Twin'),
  })
  assert.equal(selectHardware(data).id, 'GPU-aaa')
  assert(runtimeIssue('llama', selectHardware(data, cfg, 'GPU-bbb')))
  assert(selectHardware(data, { device: 'CUDA1' }).error)
  assert.equal(selectHardware(inventory({ ram, nvidia: two, hasLlama: true })).backend, 'cpu')
})

test('manual launch flags retain order and cannot be silently masked or duplicated', () => {
  for (const c of [
    { device: 'CUDA1' },
    { extraArgs: ['--device=CUDA1'] },
    { extraArgs: ['-dev', 'CUDA1'] },
  ]) {
    const options = { ...cfg, ...c }
    const hw = selectHardware(machine(), options, 'cpu')
    assert(hw.locked && hw.custom)
    assert.equal(hw.id, 'GPU-aaa')
    const target = binding(hw)
    const rt = createRuntime(options, '.', {}, () => {})
    const args = rt.buildArgv(model, { target, kvType: 'q4_0' }, 8000)
    assert.equal(
      args.filter((x) => x === '--device' || x === '-dev' || x.startsWith('--device=')).length,
      1,
    )
    assert.deepEqual(deviceEnv(target, {}), {})
    assert.deepEqual(args.slice(-options.extraArgs.length), options.extraArgs)
  }
  const split = selectHardware(machine(), { extraArgs: ['-ts', '1,1'] })
  assert.equal(split.vramMiB, 4000)
  assert.equal(split.backend, 'custom')
  assert.equal(
    selectHardware(machine(), { backend: 'cuda', vramOverrideMiB: 19999 }, 'cpu').vramMiB,
    12000,
  )
  assert(selectHardware(machine(), { backend: 'vulkan' }).error)
})

test('CPU uses RAM reserve, zero layers and no device offload, even with a GPU installed', () => {
  const hw = selectHardware(machine(), cfg, 'cpu')
  assert.equal(hw.vramMiB, 8500)
  assert(runtimeIssue('ninfer', hw))
  assert.equal(runtimeIssue('llama', hw), undefined)
  assert(gpuProfile(hw).error)
  const plan = recommend(gguf, hw, cfg, model)
  assert.equal(plan.gpuLayers, 0)
  const argv = createRuntime(cfg, '.', {}, () => {}).buildArgv(model, plan, 8000)
  assert.equal(argv[argv.indexOf('--device') + 1], 'none')
  assert.equal(argv[argv.indexOf('--n-gpu-layers') + 1], '0')
  assert.equal(deviceEnv(plan.target, {}).CUDA_VISIBLE_DEVICES, '-1')
  for (const c of [{ backend: 'cpu' }, { extraArgs: ['-ngl', '0'] }, { gpuLayers: 0 }]) {
    assert.equal(selectHardware(machine(), c).id, 'cpu')
    assert(selectHardware(machine(), c).locked)
  }
})

test('GTT, unified memory and unknown counters are not added to dedicated video memory', () => {
  const amd = amdDevices(
    [
      'GPU[0] : Card model: Radeon',
      'GPU[1] : Card model: Integrated',
      'GPU[1] : GTT Total Memory (B): ' + 16000 * 2 ** 20,
      'GPU[0] : VRAM Total Memory (B): ' + 4000 * 2 ** 20,
      'GPU[0] : GTT Total Memory (B): ' + 3000 * 2 ** 20,
      'GPU[0] : VRAM Total Used Memory (B): ' + 1200 * 2 ** 20,
      'GPU[1] : GTT Total Used Memory (B): ' + 500 * 2 ** 20,
    ].join('\n'),
  )
  const listed = engineDevices(
    'HIP0: Radeon\nVulkan1: Integrated\nMetal: Apple M (32000 MiB, 26000 MiB free)\nSYCL0: Other',
  )
  const data = inventory({
    ram,
    listed,
    amd,
    unified: true,
    adapters: [{ id: 'other', name: 'Unsupported' }],
  })
  const [a, b, c, d, e] = data.devices
  assert.equal(a.vramMiB, 2800)
  assert.equal(a.shared.totalMiB, 3000)
  assert.equal(b.memoryKind, 'shared')
  assert.equal(b.vramMiB, 8500)
  assert.equal(c.memoryKind, 'unified')
  assert.equal(c.vramMiB, 8500)
  assert.equal(binding(selectHardware(data, cfg, b.id)).device, 'Vulkan1')
  assert(selectHardware(data, cfg, d.id).error)
  assert(e.blocked)
  assert.equal(selectHardware(data, { backend: 'rocm' }).id, a.id)
  const unknown = nvidiaDevices('A, 8000, N/A, 10, GPU-abc, N/A, N/A')[0]
  assert.equal(unknown.vramMiB, null)
  assert.equal(unknown.sm, null)
})

test('auto rechecks a cold engine once before pinning CPU and respects explicit choices', async () => {
  const engines = { exe: () => 'isolated-llama' }
  const calls = []
  const cold = inventory({ ram, nvidia: two, listed: [], hasLlama: true })
  const probe = async (refresh) => {
    calls.push(refresh)
    return calls.length === 1 ? cold : machine()
  }
  const planner = createPlanner(cfg, engines, 'auto', probe)
  assert.equal((await planner.hardware()).id, 'GPU-bbb')
  assert.deepEqual(calls, [false, true])
  assert.equal((await planner.hardware()).id, 'GPU-bbb')
  assert.equal(calls.length, 2)
  calls.length = 0
  assert.equal((await createPlanner(cfg, engines, 'cpu', probe).hardware()).id, 'cpu')
  assert.deepEqual(calls, [false])
  let probes = 0
  const cpu = createPlanner(cfg, engines, 'auto', async () => {
    probes++
    return machine([])
  })
  assert.equal((await cpu.hardware()).id, 'cpu')
  assert.equal(probes, 2)
  await cpu.hardware(true)
  assert.equal(probes, 3)
})

test('auto stays pinned under pressure and a missing GPU requires explicit recovery', async () => {
  let data = machine()
  const planner = createPlanner(cfg, null, 'auto', async () => data)
  assert.equal((await planner.hardware()).id, 'GPU-bbb')
  data = machine([two[0], { ...two[1], vramMiB: 100, freeMiB: 100 }])
  const loaded = await planner.hardware(true)
  assert.equal(loaded.id, 'GPU-bbb')
  assert.equal(loaded.recommended, 'GPU-aaa')
  await assert.rejects(planner.select('auto', 'GPU-bbb'), /推荐设备已变化/)
  data = machine([two[0]])
  const missing = await planner.hardware(true)
  assert.match(missing.error, /丢失/)
  assert.throws(() => recommend(gguf, missing, cfg, model), /丢失/)
  assert.equal((await planner.select('auto')).id, 'GPU-aaa')
})

test('a benchmark aborts before the first spawn if the active device disappears', async () => {
  let reads = 0
  const hw = selectHardware(machine(), cfg, 'GPU-aaa')
  const planner = {
    hardware: async () => (reads++ === 0 ? hw : selectHardware(machine([two[1]]), cfg, 'GPU-aaa')),
    inspect: async (m) => ({ plan: recommend(gguf, hw, cfg, m), info: gguf }),
    invalidate() {},
  }
  const bench = createBench(
    planner,
    { exe: () => process.execPath, inspect: async () => ({ available: true }) },
    cfg,
  )
  await assert.rejects(bench.run(model), /丢失/)
  assert.equal(bench.snapshot(), null)
})

test('non-CUDA launch tokens follow device names when the list is reordered', () => {
  const detect = (rows) => inventory({ ram, listed: engineDevices(rows) })
  const before = detect(
    'Vulkan0: A (4096 MiB, 3200 MiB free)\nVulkan1: B (8192 MiB, 7000 MiB free)',
  )
  const after = detect('Vulkan1: A (4096 MiB, 3200 MiB free)\nVulkan0: B (8192 MiB, 7000 MiB free)')
  const selected = selectHardware(before)
  assert.equal(binding(selected).device, 'Vulkan1')
  assert.equal(binding(selectHardware(after, {}, selected.id)).device, 'Vulkan0')
  const duplicate = detect(
    'Vulkan0: A (4096 MiB, 3000 MiB free)\nVulkan1: A (4096 MiB, 3000 MiB free)',
  )
  assert.equal(selectHardware(duplicate).id, 'cpu')
  assert.equal(selectHardware(duplicate, { device: 'Vulkan1' }).token, 'Vulkan1')
})

test('manual preference is local, validated, survives restart and can be cleared after removal', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-device-'))
  let data = machine(),
    service
  const open = async (options) => {
    service?.dispose()
    service = createService({}, { modelsDir: dir, ...options }, { detect: async () => data })
    await service.ready
  }
  t.after(async () => {
    service?.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const change = (deviceId) => service.dispatch({ op: 'setDevice', deviceId })
  const current = async () => (await service.dispatch({ op: 'snapshot' })).hardware
  await open()
  assert(!(await change('GPU-fake')).ok)
  assert((await change('GPU-aaa')).ok)
  assert.equal(JSON.parse(await readFile(join(dir, 'models.json'))).devicePreference, 'GPU-aaa')
  data = machine([...two].reverse())
  await open()
  assert.equal((await current()).id, 'GPU-aaa')
  await open({ device: 'CUDA0' })
  assert.equal((await current()).id, 'GPU-bbb')
  assert(!(await change('cpu')).ok)
  data = machine([two[1]])
  await open()
  assert.match((await current()).error, /丢失/)
  assert((await change('cpu')).ok)
  await open()
  assert.equal((await current()).backend, 'cpu')
  assert((await change('auto')).ok)
  assert.equal((await current()).id, 'GPU-bbb')
})
