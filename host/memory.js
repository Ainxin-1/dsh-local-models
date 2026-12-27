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

const number = (s) => (s && Number.isFinite(Number(s)) ? Number(s) : null)
export function nvidiaDevices(csv) {
  return csv
    .trim()
    .split(/\r?\n/)
    .flatMap((row) => {
      const [name, total, free, used, rawUuid, driver, cap, index, bus] = row
        .split(',')
        .map((s) => s.trim())
      if (!name || !total) return []
      const uuid = /^GPU-[\da-f-]+$/i.test(rawUuid) ? rawUuid : null
      const memory = cardMemory(number(total), number(used), number(free))
      if (!memory && !uuid && !bus) return []
      return [
        {
          ...memory,
          vramMiB: memory?.freeMiB ?? null,
          uuid,
          id: uuid || 'pci:' + bus,
          bus,
          index: number(index),
          driver: number(driver),
          sm: number(cap) ? Math.round(Number(cap) * 10) : null,
          memoryKind: 'dedicated',
          source: 'nvidia-smi',
          name: name || 'NVIDIA GPU',
          backend: 'cuda',
        },
      ]
    })
}
export function nvidiaHardware(csv) {
  return nvidiaDevices(csv)[0] ?? null
}

// Group by the card tag before reading any counter. GTT shares system RAM.
export function amdDevices(text) {
  const cards = new Map()
  for (const line of text.split(/\r?\n/)) {
    const match = /GPU\s*\[(\d+)\]\s*:\s*(.*)/i.exec(line)
    if (!match) continue
    const [, index, value] = match
    if (!cards.has(index)) cards.set(index, {})
    const card = cards.get(index)
    const mem = /^(VRAM|GTT) Total (Used )?Memory \(B\):\s*(\d+)/i.exec(value)
    if (mem) card[mem[1].toUpperCase() + (mem[2] ? 'Used' : 'Total')] = Number(mem[3]) / 2 ** 20
    const bus = /[\da-f]{4}:[\da-f]{2}:[\da-f]{2}\.\d/i.exec(value)
    if (bus) card.bus = bus[0].toLowerCase()
    if (/^Card (model|series):/i.test(value)) card.name = value.split(':').slice(1).join(':').trim()
  }
  return [...cards.values()].map((c) => {
    const pool = (t, u) => cardMemory(t, u, u == null ? null : t - u)
    const dedicated = pool(c.VRAMTotal, c.VRAMUsed)
    const shared = pool(c.GTTTotal, c.GTTUsed)
    return {
      name: c.name || 'AMD GPU',
      bus: c.bus,
      source: 'rocm-smi',
      ...dedicated,
      shared,
      memoryKind: dedicated ? 'dedicated' : shared ? 'shared' : 'unknown',
    }
  })
}
