import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rm, readFile, writeFile, readdir, stat } from 'node:fs/promises'
import { join, dirname, sep } from 'node:path'
import { uv, download } from './core-releases.js'
const exec = promisify(execFile)
export const bin = { strata: 'strata.exe', poly: 'strata-poly.exe', basalt: 'bin/basalt.exe' }
const tar =
  process.platform === 'win32'
    ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar'
export function cleanEntry(name) {
  if (
    !name ||
    /^[\\/]|[\\:\x00-\x1f]/.test(name) ||
    name
      .split('/')
      .some(
        (p) =>
          p === '..' ||
          p === '.' ||
          /[. ]$/.test(p) ||
          /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p),
      )
  )
    throw Error('压缩包路径无效')
  return name
}
async function unpack(file, folder, signal, options = [], pattern = []) {
  await mkdir(folder, { recursive: true })
  const run = async (args) =>
    (
      await exec(tar, args, {
        windowsHide: true,
        signal,
        timeout: 180000,
        maxBuffer: 12 * 1024 * 1024,
      })
    ).stdout
      .trimEnd()
      .split(/\r?\n/)
  const names = await run(['-tf', file, ...pattern])
  if (!names.length || names.length > 30000) throw Error('内核包文件数异常')
  for (const n of names) cleanEntry(n)
  const types = await run(['-tvf', file, ...pattern])
  if (types.length !== names.length || types.some((s) => !/^[-d]/.test(s)))
    throw Error('内核包不允许链接或特殊文件')
  await run(['-xf', file, '-C', folder, ...options, ...pattern])
}
export function layout(dir, id) {
  const home = id === 'strata' ? join(dir, 'control') : id === 'poly' ? join(dir, 'terminal') : dir
  return {
    dir,
    home,
    exe: join(dir, bin[id]),
    python: join(dir, id === 'strata' ? 'control/python/python.exe' : '.venv/Scripts/python.exe'),
    server: join(home, 'serve/server.py'),
    tool: join(home, 'tools/strata_tokenizer.py'),
  }
}
export function envFor(dir, libs = []) {
  const env = { ...process.env }
  for (const key of Object.keys(env))
    if (/^(?:PYTHON|VIRTUAL_ENV|UV_|PIP_|STRATA_|BASALT_)/i.test(key) || /^path$/i.test(key))
      delete env[key]
  return {
    ...env,
    PATH: [...libs, process.env.PATH].join(';'),
    PYTHONUTF8: '1',
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    UV_NO_CONFIG: '1',
    UV_NO_PROGRESS: '1',
    UV_PYTHON_INSTALL_DIR: join(dir, 'py'),
    UV_CACHE_DIR: join(dir, 'cache'),
    UV_PYTHON_BIN_DIR: join(dir, 'pybin'),
    UV_LINK_MODE: 'copy',
    UV_NO_MODIFY_PATH: '1',
  }
}
async function run(cmd, args, cwd, env, signal) {
  try {
    await exec(cmd, args, {
      env,
      cwd,
      windowsHide: true,
      timeout: 900000,
      signal,
      maxBuffer: 1024 * 1024,
    })
  } catch (err) {
    signal.throwIfAborted()
    // This release prints a complete usage page to stderr and exits nonzero for --help.
    if (
      cmd.endsWith('strata-poly.exe') &&
      args[0] === '--help' &&
      /^usage: strata-poly --model .*--serve/m.test(err.stderr || err.stdout || '')
    )
      return
    throw Error('运行环境检查失败 · ' + (err.stderr?.trim() || err.message).slice(-600))
  }
}
export function verifyBlob(bytes, sha) {
  const digest = createHash('sha1')
    .update('blob ' + bytes.length + '\0')
    .update(bytes)
    .digest('hex')
  if (digest !== sha) throw Error('PolyStrata 服务代码与官方版本不一致')
}
async function preparePoly(file, rel, home, stage, signal) {
  const src = join(stage, 'src')
  await unpack(
    file,
    src,
    signal,
    ['--strip-components', '2'],
    ['PolyStrata-' + rel.tag.slice(1) + '/terminal'],
  )
  for (const item of rel.tree) {
    signal.throwIfAborted()
    const name = cleanEntry(item.path)
    const bytes = await readFile(join(src, name))
    verifyBlob(bytes, item.sha)
    const dst = join(home, name)
    await mkdir(dirname(dst), { recursive: true })
    await writeFile(dst, bytes, { flag: 'wx' })
  }
}
const dlls = ['cublas64_13.dll', 'cublasLt64_13.dll', 'cudart64_13.dll']
export function cudaDir(cfg) {
  const lib = cfg.serverExe && dirname(cfg.serverExe)
  return lib && dlls.every((d) => existsSync(join(lib, d))) ? lib : null
}
const common = [
  'numpy==2.5.3',
  'jinja2==3.1.6',
  'markupsafe==3.0.3',
  'regex==2026.9.10',
  'pyyaml==6.0.3',
  'tqdm==4.70.1',
  'psutil==7.2.2',
]
const packages = {
  basalt: [...common, 'pillow==12.3.0', 'pypdf==7.0.1'],
  poly: [...common, 'pillow==13.0.0', 'requests==2.34.2', 'truststore==0.10.5'],
}
async function python(id, paths, stage, fetchFile, cfg, job) {
  const { dir, python } = paths
  const env = envFor(dir)
  const { signal } = job
  const tool = await fetchFile(uv)
  await unpack(tool, stage, signal, [], ['uv.exe'])
  const cmd = join(stage, 'uv.exe')
  job.step('配置独立 Python 3.13')
  await run(
    cmd,
    ['venv', '--no-project', '--managed-python', '--python', '3.13', '.venv'],
    dir,
    env,
    signal,
  )
  job.step('安装服务依赖')
  const install = (args) =>
    run(
      cmd,
      [
        'pip',
        'install',
        '--python',
        python,
        '--only-binary',
        ':all:',
        '--index-url',
        'https://pypi.org/simple',
        ...args,
      ],
      dir,
      env,
      signal,
    )
  await install(packages[id])
  let lib = cudaDir(cfg)
  if (!lib) {
    job.step('安装 CUDA 13 运行库')
    await install(['nvidia-cublas==13.0.2.14', 'nvidia-cuda-runtime==13.0.96'])
    const base = join(dir, '.venv/Lib/site-packages/nvidia')
    const files = await readdir(base, { recursive: true })
    const libs = new Set()
    for (const dll of dlls) {
      const f = files.find((v) => v.toLowerCase().endsWith(sep + dll.toLowerCase()))
      if (!f) throw Error('缺少 ' + dll)
      libs.add(dirname(join(base, f)))
    }
    return [...libs]
  }
  return [lib]
}
export async function install(id, rel, dir, cfg, job, get = download) {
  const { signal } = job
  const paths = layout(dir, id)
  const stage = join(dir, '.stage')
  await mkdir(stage)
  async function fetchFile(a) {
    signal.throwIfAborted()
    const file = join(stage, cleanEntry(a.name))
    job.step('下载 ' + a.name, a.size)
    await get(a, file, signal, (n) => {
      job.done = n
    })
    job.step('解压并检查文件')
    return file
  }
  const first = await fetchFile(rel.files[0])
  let libs = [dir]
  if (id === 'strata') {
    await unpack(first, paths.home, signal)
    await unpack(await fetchFile(rel.files[1]), dir, signal)
  } else {
    await unpack(first, dir, signal, id === 'basalt' ? ['--strip-components', '1'] : [])
    if (id === 'poly')
      await preparePoly(await fetchFile(rel.files[1]), rel, paths.home, stage, signal)
    libs = await python(id, paths, stage, fetchFile, cfg, job)
  }
  for (const file of [
    paths.exe,
    paths.server,
    paths.python,
    ...(id === 'basalt' ? [] : [paths.tool]),
  ]) {
    if (!(await stat(file)).isFile()) throw Error('缺少内核组件 ' + file)
  }
  const env = envFor(dir, libs)
  job.step('检查命令行服务')
  await run(paths.python, ['-s', '-m', 'serve.server', '--help'], paths.home, env, signal)
  if (id !== 'basalt')
    await run(paths.python, ['-s', paths.tool, '--help'], paths.home, env, signal)
  await run(paths.exe, id === 'basalt' ? ['--list-flags'] : ['--help'], paths.home, env, signal)
  await rm(stage, { recursive: true, force: true })
  await rm(join(dir, 'cache'), { recursive: true, force: true })
  return { libs }
}
