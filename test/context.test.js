import test from 'node:test'
import assert from 'node:assert/strict'
import { recommend } from '../host/planner.js'

const gpu = { source: 'nvidia-smi', uuid: 'GPU-1', vramMiB: 7956, totalMiB: 8188 }
const info = {
  layerCount: 64,
  kvLayerCount: 16,
  kvHeadCount: 4,
  keyLength: 256,
  sizeBytes: 6575895904,
  contextTrain: 262144,
}
const m = { path: 'test.gguf' }
test('auto uses the largest fitting preset without reserving the desktop twice', () => {
  const plan = recommend(info, gpu, {}, m)
  assert.equal(plan.contextSize, 65536)
  assert.equal(plan.recommended, 65536)
  assert.equal(plan.candidates[1], 49152)
  assert.equal(
    recommend({ ...info, kvLayerCount: 17, sizeBytes: 6862065920 }, gpu, {}, m).contextSize,
    65536,
  )
  assert.equal(recommend(info, { ...gpu, vramMiB: 7300 }, {}, m).contextSize, 49152)
  const manual = recommend(info, gpu, {}, { ...m, contextSize: 98304 })
  assert.equal(manual.contextSize, 98304)
  assert.deepEqual(manual.warnings, [])
  assert.throws(() => recommend(info, gpu, {}, { ...m, contextSize: 262145 }), /范围/)
})
test('256K health-only records never promote an oversized tier on an 8 GiB GPU', () => {
  const bonsai = { ...info, kvLayerCount: 17, sizeBytes: 6862065920 }
  const { profile } = recommend(bonsai, gpu, {}, m)
  const contextTrials = [262144, 131072, 98304, 65536].map((size) => ({
    profile,
    size,
    ok: true,
    budgetMiB: 7956,
  }))
  const history = { ...m, contextTrials }
  const plan = recommend(bonsai, gpu, {}, history)
  assert.equal(plan.contextSize, 65536)
  assert.ok(plan.candidates.every((n) => n <= plan.maxContext))
  const manual = recommend(bonsai, gpu, {}, { ...history, contextSize: 262144 })
  assert.equal(manual.fitsEntirely, false)
  assert.equal(manual.recommended, 65536)
  assert.equal(manual.contextSize, 262144)
  assert.equal(
    recommend(bonsai, { ...gpu, vramMiB: 16384, freeMiB: 7956 }, {}, history).contextSize,
    65536,
  )
  assert.equal(
    recommend(bonsai, { ...gpu, vramMiB: 16000, totalMiB: 16384 }, {}, history).contextSize,
    262144,
  )
})
test('auto skips a failed allocation, permits a manual retry and respects MTP and native limits', () => {
  const { profile } = recommend(info, gpu, {}, m)
  const trial = { profile, ok: false, size: 65536, budgetMiB: 7956, reason: 'shared-memory' }
  const pick = (changes) =>
    recommend(info, gpu, {}, { ...m, contextTrials: [{ ...trial, ...changes }] }).contextSize
  assert.equal(pick({}), 65536)
  assert.equal(pick({ reason: 'slow-prefill', at: Date.now() }), 49152)
  assert.equal(pick({ reason: 'slow-prefill', at: Date.now() - 3601000 }), 65536)
  const history = { ...m, contextTrials: [{ profile, ok: false, size: 65536, budgetMiB: 7956 }] }
  assert.equal(recommend(info, gpu, {}, history).contextSize, 49152)
  assert.equal(recommend(info, gpu, {}, { ...history, contextSize: 65536 }).contextSize, 65536)
  assert.equal(recommend({ ...info, contextTrain: 32768 }, gpu, {}, m).contextSize, 32768)
  const draft = recommend(
    { ...info, hasDraftHead: true },
    gpu,
    { speculativeContext: 16384, speculativeDecode: true },
    m,
  )
  assert.equal(draft.contextSize, 16384)
  assert.equal(draft.speculative, true)
})
