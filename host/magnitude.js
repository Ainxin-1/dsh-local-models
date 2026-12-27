import { setTimeout as delay } from 'node:timers/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join, dirname, resolve } from 'node:path'
import { probePort } from './system.js'
import { homedir } from 'node:os'
import { existsSync, readFileSync, constants } from 'node:fs'
import { copyFile, mkdir, rename, writeFile, unlink, readdir, stat } from 'node:fs/promises'

export class MagnitudeError extends Error {}
const exec = promisify(execFile)
const signed = [
  'magnitude.exe',
  'magnitude-service.exe',
  'magnitude-launcher.exe',
  'desktop-host.node',
]
export function magnitudePaths(
  home = homedir(),
  local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'),
) {
  const root = join(home, '.magnitude', 'cli')
  const launcher = join(local, 'Programs', 'Magnitude CLI', 'magnitude.exe')
  return {
    root,
    launcher,
    current: join(root, 'current'),
    desktop: join(local, 'Programs', 'Magnitude', 'Magnitude.exe'),
  }
}
export function magnitudeLocal(p = magnitudePaths()) {
  try {
    const version = readFileSync(p.current, 'utf8').trim()
    if (!/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(version)) return
    const dir = join(p.root, version)
    if (
      [...signed, 'update-configuration.json', 'update-trust.json'].every((f) =>
        existsSync(join(dir, f)),
      ) &&
      existsSync(p.launcher)
    )
      return { version, dir }
  } catch {}
}
export function magnitudeBlocked(p = magnitudePaths()) {
  if (
    existsSync(p.desktop) ||
    (!magnitudeLocal(p) && (existsSync(p.launcher) || existsSync(p.current)))
  )
    return '检测到已有 Magnitude 安装，请展开「使用已有服务」或用官方安装程序修复'
}
export async function checkMagnitudeService(p = magnitudePaths(), probe = probePort) {
  let network
  try {
    network = JSON.parse(
      readFileSync(join(dirname(p.root), 'config.json'), 'utf8').replace(/^\uFEFF/, ''),
    ).network
  } catch (error) {
    if (error.code !== 'ENOENT') throw new MagnitudeError('无法检查 Magnitude 网络设置，已取消启动')
  }
  if (network?.enabled)
    throw new MagnitudeError('Magnitude 已开启网络共享，请从引擎详情使用已有服务')
  const port = Number.isInteger(network?.port) ? network.port : 10100
  if (await probe(port))
    throw new MagnitudeError('Magnitude 默认服务端口已被占用，请关闭独立服务或在引擎详情中接入')
}
export async function checkPublisher(dir, names, signal) {
  const ps = join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  const script =
    '$ErrorActionPreference="Stop"; foreach ($file in ($env:DSH_MAG_FILES -split ";")) { $s=Get-AuthenticodeSignature -LiteralPath (Join-Path $env:DSH_MAG_DIR $file); if ($s.Status -ne "Valid" -or $s.SignerCertificate.GetNameInfo("SimpleName",$false) -ne "Magnitude AI Inc.") { throw "Publisher verification failed" } }'
  try {
    await exec(ps, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: {
        ...process.env,
        PSModulePath: join(dirname(ps), 'Modules'),
        DSH_MAG_DIR: dir,
        DSH_MAG_FILES: names.join(';'),
      },
      signal,
      windowsHide: true,
      timeout: 90000,
    })
  } catch {
    signal.throwIfAborted()
    throw new MagnitudeError('无法确认 Magnitude 官方数字签名')
  }
}
export async function verifyMagnitude(dir, rel, archive, signal) {
  await checkPublisher(dir, signed, signal)
  const offer = join(dirname(dir), 'offer.json')
  await writeFile(offer, JSON.stringify(rel.offer), { flag: 'wx' })
  const exe = join(dir, 'magnitude.exe')
  const options = { windowsHide: true, timeout: 90000, signal, cwd: dir }
  await exec(exe, ['_verify-windows-installation', offer, archive, 'stable', 'cli-only'], options)
  if ((await exec(exe, ['--version'], options)).stdout.trim() !== rel.version)
    throw new MagnitudeError('Magnitude 版本不一致')
}
// Windows serve requires the official per-user launcher and CLI layout. Do
// not write PATH, replace an external launcher, or change Desktop settings.
export async function installMagnitude(stage, rel, archive, signal, unpack, p = magnitudePaths()) {
  const blocked = magnitudeBlocked(p)
  if (blocked) throw new MagnitudeError(blocked)
  const prior = magnitudeLocal(p)
  if (prior) {
    // Use the installed command for upgrades, so it maintains its launcher.
    await checkPublisher(dirname(p.launcher), ['magnitude.exe'], signal)
    await exec(p.launcher, ['update'], { windowsHide: true, timeout: 600000, signal })
    if ((magnitudeLocal(p)?.version || '').localeCompare(rel.version, 'en', { numeric: true }) < 0)
      throw new MagnitudeError('请先退出 Magnitude 再更新')
    return
  }
  const target = join(p.root, rel.version)
  if (existsSync(target)) throw new MagnitudeError('该版本目录已存在，已保留原文件')
  const dir = join(stage, 'cli')
  await unpack(archive, dir, signal)
  await verifyMagnitude(dir, rel, archive, signal)
  signal.throwIfAborted()
  await mkdir(dirname(p.launcher), { recursive: true })
  let moved = false,
    created = false
  try {
    await rename(dir, target)
    moved = true
    await copyFile(join(target, 'magnitude-launcher.exe'), p.launcher, constants.COPYFILE_EXCL)
    created = true
    signal.throwIfAborted()
    await writeFile(p.current, rel.version + '\n', { flag: 'wx' })
  } catch (e) {
    if (created) await unlink(p.launcher).catch(() => {})
    if (moved) await rename(target, dir).catch(() => {})
    throw e
  }
}

const canonical = (p) => resolve(p).replaceAll('\\', '/').toLowerCase()
export function matchMagnitude(list, file, sizes, architecture) {
  const path = canonical(file)
  if (list.unsupported?.some((r) => r.path && canonical(r.path) === path))
    throw new MagnitudeError('Magnitude 不支持此 GGUF 的格式或量化，请切回其他引擎')
  const matches = (list.models || []).filter((r) => {
    if (r.path) return canonical(r.path) === path
    const source = r.origin?.source
    return (
      source?._tag === 'Folder' &&
      source.path &&
      path.startsWith(canonical(source.path) + '/') &&
      sizes.includes(r.storageBytes) &&
      (!r.servingState?.metadata?.architecture ||
        r.servingState.metadata.architecture === architecture)
    )
  })
  if (matches.length > 1)
    throw new MagnitudeError(
      'Magnitude 检测到同目录多个同体积模型，无法确定文件。请在引擎详情中按服务模型接入。',
    )
  const row = matches[0]
  if (!row || row.servingState?._tag !== 'Assessed') return
  if (!/^local:[a-zA-Z0-9._:-]{1,240}$/.test(row.modelId))
    throw new MagnitudeError('Magnitude 模型标识无效')
  const assessment = row.servingState.assessment
  if (assessment?._tag !== 'Fits')
    throw new MagnitudeError('Magnitude 评估此模型无法装入当前设备，请换用其他引擎')
  const size = assessment.served?.contextLength
  if (!Number.isSafeInteger(size) || size < 512 || size > 1048576)
    throw new MagnitudeError('Magnitude 未返回有效的实际上下文')
  return { id: row.modelId, contextSize: size }
}

export async function magnitudeCommand(
  { exe, env, signal, current, check },
  args,
  execute = exec,
  available = probePort,
) {
  check()
  // Status calls can briefly fail while the service replaces its worker.
  // Do not repeat state-changing commands.
  const retryable =
    args[0] === 'list' ||
    (args[0] === 'folders' && args[1] === 'list') ||
    (args[0] === 'context' && args.length === 2)
  const reconnectUntil = Date.now() + 150000
  for (let attempt = 0; ; attempt++)
    try {
      const { stdout } = await execute(exe, ['models', ...args, '--json'], {
        env,
        windowsHide: true,
        signal,
        timeout: 180000,
        maxBuffer: 8 * 1024 * 1024,
      })
      return JSON.parse(stdout)
    } catch (err) {
      check()
      // An official CLI upgrade restarts the service under the same launcher.
      // A short retry can interrupt installation and trap it in a restart loop.
      let code
      try {
        code = JSON.parse(err.stderr || err.stdout)?.error?.code
      } catch {}
      if (
        retryable &&
        ['service_unavailable', 'no_service_running'].includes(code) &&
        Date.now() < reconnectUntil
      ) {
        current.stage = 'Magnitude 正在更新或重启，等待服务恢复'
        do {
          await delay(1700, null, { signal })
          check()
        } while (Date.now() < reconnectUntil && !(await available(current.model.port)))
        continue
      }
      if (retryable && attempt < 3) {
        await delay(1000 * (attempt + 1), null, { signal })
        continue
      }
      throw new MagnitudeError('Magnitude ' + args[0] + ' 操作失败，请检查服务状态或可用容量')
    }
}

export async function prepareMagnitude({ exe, env, signal, current, model, check, allowFolder }) {
  const run = (...args) => magnitudeCommand({ exe, env, signal, current, check }, args)
  const { port } = current.model
  current.stage = '准备 Magnitude 推理组件'
  for (;;) {
    check()
    const r = await fetch('http://127.0.0.1:' + port + '/inference/v1/models', {
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      redirect: 'error',
    }).catch(() => null)
    if (r) {
      await r.body?.cancel()
      if (r.ok) break
      if (r.status === 401 || r.status === 403)
        throw new MagnitudeError('Magnitude 服务限制本机访问，请检查认证设置')
    }
    await delay(500, null, { signal })
  }
  const folder = dirname(model.path)
  const locations = (await run('folders', 'list')).locations
  const known = locations?.some(
    (l) =>
      l.enabled !== false &&
      l.paths?.some((p) => p.path && canonical(model.path).startsWith(canonical(p.path) + '/')),
  )
  if (!known) {
    if (
      (!allowFolder && model.magnitudeFolderApproved !== model.path) ||
      dirname(folder) === folder
    )
      throw new MagnitudeError('请从模型页确认允许 Magnitude 识别模型目录')
    await run('folders', 'add', folder)
  }
  current.stage = 'Magnitude 正在评估模型和设备'
  const size = (await stat(model.path)).size
  const sizes = [size]
  for (const f of await readdir(folder, { withFileTypes: true })) {
    if (f.isFile() && /mmproj.*\.gguf$/i.test(f.name))
      sizes.push(size + (await stat(join(folder, f.name))).size)
  }
  let selected
  for (let i = 0; i < 100; i++) {
    selected = matchMagnitude(await run('list', '--all'), model.path, sizes, model.architecture)
    if (selected) break
    await delay(1700, null, { signal })
  }
  if (!selected) throw new MagnitudeError('Magnitude 未能确认此 GGUF，请展开引擎详情按服务模型接入')
  const manual = model.coreWindows?.magnitude
  let sizeToUse = selected.contextSize
  const window = await run('context', selected.id)
  if (manual || window.current?._tag !== 'Auto') {
    const desired = manual || window.autoRung
    if (!window.rungs?.some((r) => r.fits && r.tokens === desired))
      throw new MagnitudeError('Magnitude 不支持该窗口，请在高级设置里选择自动')
    await run('context', selected.id, manual ? String(manual) : 'auto')
    sizeToUse = desired
  }
  current.stage = 'Magnitude 正在加载模型'
  await run('load', selected.id)
  check()
  // 'models load' acknowledges the request while the service is still optimizing.
  // Keep the activity cancellable and show the actual stage until the worker is ready.
  current.model.launch.contextSize = sizeToUse
  let list
  for (;;) {
    list = await run('list', '--all')
    const residency = list.models?.find((m) => m.modelId === selected.id)?.acquisitionState
      ?.residencyState
    if (residency?._tag !== 'Loading') break
    const phase =
      {
        preparing: '准备运行组件',
        optimizing: '优化模型',
        initializing: '初始化模型',
        loading: '加载模型',
      }[residency.stage] || '加载模型'
    const n = residency.fraction
    current.stage =
      'Magnitude · ' +
      phase +
      (Number.isFinite(n) && n >= 0 && n <= 1 ? ' ' + Math.floor(100 * n) + '%' : '')
    await delay(2500, null, { signal })
  }
  const loaded = matchMagnitude(list, model.path, sizes, model.architecture)
  if (!loaded || loaded.id !== selected.id || loaded.contextSize !== sizeToUse)
    throw new MagnitudeError('Magnitude 实际加载的模型或上下文已变化，请重试')
  return loaded
}
