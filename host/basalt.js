// These are the targets of the Windows x64 binaries. The card name alone
// can be misleading, especially on workstation and laptop GPUs.
const builds = new Map([
  [
    86,
    {
      label: 'RTX 30 系列 · Ampere',
      repo: 'dunkman/Basalt-Ampere',
      tag: /^v\d+\.\d+\.\d+-ampere\.\d+$/,
      slot: 'basalt-sm86',
    },
  ],
  [
    89,
    {
      label: 'RTX 40 系列 · Ada',
      repo: 'KurrynDev13/Basalt-Ada',
      tag: /^v\d+\.\d+\.\d+-ada\.\d+$/,
      // Keep the original slot so existing Ada installs and rollbacks still work.
      slot: 'basalt',
    },
  ],
  [
    120,
    {
      label: 'RTX 50 系列 · Blackwell',
      repo: 'jesdga95/basalt',
      tag: /^v\d+\.\d+\.\d+$/,
      slot: 'basalt-sm120',
    },
  ],
])

export const basaltTargets = 'RTX 30、40、50 系列（SM 8.6、8.9、12.0）'

export function basaltBuild(gpu) {
  return gpu?.error ? undefined : builds.get(gpu?.sm)
}

export function basaltMatches(entry, gpu) {
  // Prior to multi-architecture support the only unmarked builds were Ada.
  return !!entry && (entry.basaltSm ?? 89) === gpu?.sm
}
