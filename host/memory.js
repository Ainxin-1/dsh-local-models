// Device counters and the planner's available memory are separate. In particular,
// NVIDIA's total minus free also includes driver reservations.
export function cardMemory(totalMiB, usedMiB, freeMiB) {
  if (!Number.isFinite(totalMiB) || totalMiB <= 0) return null
  const valid = (n) => Number.isFinite(n) && n >= 0 && n <= totalMiB
  return {
    totalMiB,
    usedMiB: valid(usedMiB) ? usedMiB : null,
    freeMiB: valid(freeMiB) ? freeMiB : null,
    sampledAt: Date.now(),
  }
}

export function nvidiaHardware(csv) {
  const [name, total, free, used, uuid] = csv
    .trim()
    .split('\n')[0]
    .split(',')
    .map((s) => s.trim())
  const number = (s) => (s ? Number(s) : null)
  const memory = cardMemory(number(total), number(used), number(free))
  if (!memory) return null
  return {
    ...memory,
    vramMiB: memory.freeMiB ?? memory.totalMiB,
    uuid,
    source: 'nvidia-smi',
    name: name || 'NVIDIA GPU',
    backend: 'cuda',
  }
}
