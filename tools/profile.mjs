import { existsSync, readFileSync, copyFileSync, constants } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWrite } from '../host/store.js'

const [root, action, phase, plugin, pm, server, backend] = process.argv.slice(2)
if (!root || !['install', 'uninstall'].includes(action) || !['check', 'write'].includes(phase))
  throw Error('无效的配置操作')
const name = 'dsh-local-models'
const pkg = join(root, 'package.json'),
  patch = join(root, 'cordis.patch.yml')
const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : null)
const raw = read(pkg),
  original = read(patch),
  text = original ?? ''
const data = JSON.parse(raw.replace(/^\uFEFF/, ''))
const begin = '# >>> dsh-local-models installer <<<',
  end = '# <<< dsh-local-models installer <<<'
const fail = (msg) => {
  throw Error(msg + '。未改动配置，请先备份并核对 ' + root)
}
const lines = text.split('\n')
const start = lines.findIndex((x) => x.trim() === begin),
  stop = lines.findIndex((x) => x.trim() === end)
if (
  [begin, end].some((marker) => text.split(marker).length - 1 !== (start < 0 ? 0 : 1)) ||
  (start >= 0 && stop <= start)
)
  fail('安装器标记缺失、顺序错误或重复')
const matches = (line) =>
  /^\s*-?\s*["']?(id|name)["']?\s*:\s*["']?(?:@ainxin\/)?dsh-local-models["']?\s*(?:#.*)?$/.test(
    line,
  )
if (lines.some((line, i) => matches(line) && (start < 0 || i < start || i > stop)))
  fail('发现已有的手动配置，请沿用原链接')
if (start >= 0) {
  const block = lines.slice(start + 1, stop).filter((x) => x.trim() && !x.trim().startsWith('#'))
  if (!matches(block[0]) || block.slice(1).some((x) => !/^\s{2,}\S/.test(x) || matches(x)))
    fail('配置块中有其他条目')
}
const deps = data.dependencies ?? {},
  bundles = data.dsh?.profile?.bundles ?? []
const spec = deps[name]
if (deps['@ainxin/dsh-local-models'] || bundles.includes('@ainxin/dsh-local-models'))
  fail('已使用作用域包安装')
if (spec && (!/^(?:file|link):/.test(spec) || resolve(root, spec.slice(5)) !== resolve(plugin)))
  fail('现有插件来自其他路径')
if (pm === 'npm' && Object.values(deps).some((x) => String(x).startsWith('link:')))
  fail('此配置包含 link: 依赖，请使用 pnpm')
if (action === 'uninstall' && start < 0 && spec) fail('找不到安装器管理的配置块')
if (phase === 'write') {
  const install = action === 'install'
  let out = text
  if (install) {
    data.dependencies = deps
    deps[name] = (pm === 'npm' ? 'file:' : 'link:') + plugin.replaceAll('\\', '/')
    data.dsh ??= {}
    data.dsh.profile ??= {}
    data.dsh.profile.bundles = [...new Set([...bundles, name])]
    if (start < 0) {
      const added = [
        begin,
        '# 由 install.sh 维护',
        '- id: ' + name,
        '  config:',
        '    modelsDir: local-models',
        '    serverExe: ' + JSON.stringify(server || ''),
        '    portStart: 8200',
        '    threads: 8',
        '    backend: ' + (backend === 'cpu' ? 'cpu' : 'auto'),
        '    vramOverrideMiB: 0',
        '    extraArgs: []',
        '    attachProjector: true',
        '    autoStart: false',
        end,
        '',
      ]
      out =
        text +
        (text && !text.endsWith('\n') ? '\n' : '') +
        added.join(text.includes('\r\n') ? '\r\n' : '\n')
    } else {
      // Keep custom tuning, even on a second install.
      for (let i = start + 1; i < stop; i++) {
        if (server && /^    serverExe:/.test(lines[i]))
          lines[i] =
            '    serverExe: ' + JSON.stringify(server) + (lines[i].endsWith('\r') ? '\r' : '')
        if (backend && /^    backend:/.test(lines[i]))
          lines[i] =
            '    backend: ' +
            (backend === 'cpu' ? 'cpu' : 'auto') +
            (lines[i].endsWith('\r') ? '\r' : '')
      }
      out = lines.join('\n')
    }
  } else {
    delete deps[name]
    if (data.dsh?.profile?.bundles) data.dsh.profile.bundles = bundles.filter((x) => x !== name)
    if (start >= 0) out = [...lines.slice(0, start), ...lines.slice(stop + 1)].join('\n')
  }
  const edits = [
    [pkg, raw, JSON.stringify(data, null, 2) + '\n'],
    [patch, original, out],
  ].filter(([, prev, next]) => (prev ?? '') !== next)
  const suffix = '.bak-' + randomUUID()
  for (const [f, prev] of edits) {
    if (read(f) !== prev) fail('配置已变化')
    if (prev != null) copyFileSync(f, f + suffix, constants.COPYFILE_EXCL)
  }
  const done = []
  try {
    for (const [f, prev, next] of edits) {
      if (read(f) !== prev) throw Error('配置已变化')
      atomicWrite(f, next)
      done.push([f, prev, next])
    }
  } catch (err) {
    for (const [f, prev, next] of done) if (read(f) === next) atomicWrite(f, prev)
    throw err
  }
}
