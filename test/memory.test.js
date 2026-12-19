import test from 'node:test'
import assert from 'node:assert/strict'
import { detectHardware } from '../host/system.js'
import { cardMemory, nvidiaHardware } from '../host/memory.js'

test('card usage excludes driver reservations and does not use the planning limit', () => {
  const hw = nvidiaHardware('RTX 4060 Laptop, 8188, 66, 7891, GPU-1')
  assert.equal(hw.usedMiB, 7891)
  assert.equal(hw.totalMiB, 8188)
  assert.equal(hw.freeMiB, 66)
  assert.equal(hw.vramMiB, 66)
  assert.ok(hw.sampledAt > 0)
  assert.equal(hw.uuid, 'GPU-1')
})

test('the same counter tracks idle, loading, ready and stopped, including zero', () => {
  const readings = [0, 3100, 7891, 32].map((used) =>
    nvidiaHardware('GPU, 8188, ' + (7956 - used) + ', ' + used + ', GPU-1'),
  )
  assert.deepEqual(
    readings.map((r) => r.usedMiB),
    [0, 3100, 7891, 32],
  )
  assert.ok(readings.every((r) => r.totalMiB === 8188))
})

test('unknown counters stay unknown and separate cards are never added together', () => {
  for (const used of ['', 'N/A', '-1', '20000']) {
    const hw = nvidiaHardware('A, 8192, 4000, ' + used + ', GPU-1\r\nB, 4096, 2000, 2000, GPU-2')
    assert.equal(hw.usedMiB, null)
    assert.equal(hw.name, 'A')
  }
  assert.equal(nvidiaHardware(''), null)
  assert.equal(nvidiaHardware('A, 8192, 0, 8192, GPU-1').vramMiB, 0)
})

test('missing dedicated counters cannot be replaced with shared or system memory', () => {
  assert.equal(cardMemory(0, 400, 0), null)
  assert.equal(cardMemory(512, null, null).usedMiB, null)
  assert.equal(cardMemory(512, 450, 62).totalMiB, 512)
})

test('physical RAM uses the OS counters before the planning reserve', async () => {
  const hw = await detectHardware(true)
  const { totalMiB, usedMiB, freeMiB, sampledAt } = hw.ram
  assert.ok(totalMiB > 0 && usedMiB >= 0 && freeMiB >= 0 && sampledAt > 0)
  assert.equal(usedMiB + freeMiB, totalMiB)
  assert.equal(hw.vramMiB, Math.round(freeMiB * 0.85))
  assert.equal(hw.freeMiB, freeMiB)
})
