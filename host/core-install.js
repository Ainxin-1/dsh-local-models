import { installMagnitude, magnitudeLocal } from './magnitude.js'
import { deviceEnv } from './devices.js'
import { binaryServer, nativeBin } from './native.js'
import { commit, tokenizer } from './ninfer-assets.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { existsSync, constants } from 'node:fs'
import {
  rename,
  mkdir,
  mkdtemp,
  copyFile,
  rm,
  readFile,
  writeFile,
  readdir,
  stat,
} from 'node:fs/promises'
import { join, dirname, sep } from 'node:path'
import { withSources } from './core-sources.js'
import { uv, download } from './core-releases.js'
const exec = promisify(execFile)
export const bin = {
  ...nativeBin,
  magnitude: 'magnitude.exe',
  ninfer: 'native/ninfer-serve.exe',
  strata: 'strata.exe',
  poly: 'strata-poly.exe',
  basalt: 'bin/basalt.exe',
}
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
  if (!names.length || names.length > 30000) throw Error('引擎包文件数异常')
  for (const n of names) cleanEntry(n)
  const types = await run(['-tvf', file, ...pattern])
  if (types.length !== names.length || types.some((s) => !/^[-d]/.test(s)))
    throw Error('引擎包不允许链接或特殊文件')
  await run(['-xf', file, '-C', folder, ...options, ...pattern])
}
export function layout(dir, id) {
  const home =
    id === 'ninfer'
      ? join(dir, 'native')
      : id === 'strata'
        ? join(dir, 'control')
        : id === 'poly'
          ? join(dir, 'terminal')
          : dir
  return {
    dir,
    home,
    exe: join(dir, bin[id]),
    python: join(dir, id === 'strata' ? 'control/python/python.exe' : '.venv/Scripts/python.exe'),
    server:
      id === 'ninfer' ? join(dir, 'tools/convert/__main__.py') : join(home, 'serve/server.py'),
    tool:
      id === 'ninfer' ? join(dir, 'qwen/tokenizer.json') : join(home, 'tools/strata_tokenizer.py'),
  }
}
export function envFor(dir, libs = []) {
  const env = { ...process.env }
  for (const key of Object.keys(env))
    if (
      /^(?:PYTHON|VIRTUAL_ENV|UV_|PIP_|STRATA_|NINFER_|BASALT_)/i.test(key) ||
      /^path$/i.test(key)
    )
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
async function verifyPoly(file, rel, stage, signal) {
  const src = await mkdtemp(join(stage, 'src-'))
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
  }
  return src
}
async function preparePoly(rel, home, src, signal) {
  for (const item of rel.tree) {
    signal.throwIfAborted()
    const name = cleanEntry(item.path)
    const dst = join(home, name)
    await mkdir(dirname(dst), { recursive: true })
    await copyFile(join(src, name), dst, constants.COPYFILE_EXCL)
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
  ninfer: ['torch==2.8.0', 'numpy==2.2.6', 'safetensors==0.6.2', 'packaging==25.0'],
  basalt: [...common, 'pillow==13.0.0', 'pypdf==7.0.1'],
  poly: [...common, 'pillow==13.0.0', 'requests==2.34.2', 'truststore==0.10.5'],
}
async function python(id, paths, stage, fetchFile, cfg, job) {
  const { dir, python } = paths
  const env = envFor(dir)
  const { signal } = job
  const tool = await fetchFile(uv)
  await unpack(tool, stage, signal, [], ['uv.exe'])
  const cmd = join(stage, 'uv.exe')
  const py = id === 'ninfer' ? '3.11' : '3.13'
  job.step('配置独立 Python ' + py)
  const pythonBase = 'https://github.com/astral-sh/python-build-standalone/releases/download'
  await withSources(pythonBase, signal, (mirror, base) =>
    run(
      cmd,
      ['venv', '--no-project', '--managed-python', '--python', py, '.venv'],
      dir,
      mirror
        ? { ...env, UV_PYTHON_INSTALL_MIRROR: base, UV_HTTP_RETRIES: '0', UV_HTTP_TIMEOUT: '25' }
        : env,
      signal,
    ),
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
  if (id === 'ninfer') return []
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
    job.step(
      binaryServer(id)
        ? a.name.startsWith('cudart-')
          ? '下载 CUDA 依赖'
          : '下载推理引擎'
        : '下载 ' + a.name,
      a.size,
    )
    await cfg.transfers?.pace(0, signal)
    await get(
      get === download ? { ...a, resumeDir: dirname(dir) } : a,
      file,
      signal,
      async (n, delta) => {
        if (delta) await cfg.transfers?.pace(delta, signal)
        job.done = n
      },
    )
    job.step('解压并检查文件')
    return file
  }
  if (id === 'magnitude') {
    const archive = magnitudeLocal() ? null : await fetchFile(rel.files[0])
    job.step(archive ? '校验并安装 Magnitude 命令行内核' : '通过官方命令更新 Magnitude')
    await installMagnitude(stage, rel, archive, signal, unpack)
    return {}
  }
  if (binaryServer(id)) return installNative(id, rel, paths, stage, fetchFile, job)
  const first = await fetchFile(rel.files[0])
  let libs = [dir]
  if (id === 'strata') {
    await unpack(first, paths.home, signal)
    await unpack(await fetchFile(rel.files[1]), dir, signal)
  } else if (id === 'ninfer') {
    await unpack(first, paths.home, signal, ['--strip-components', '1', '--exclude', '*.bat'])
    await unpack(
      await fetchFile(rel.files[1]),
      dir,
      signal,
      ['--strip-components', '1'],
      ['ninfer-all-' + commit + '/tools'],
    )
    await mkdir(join(dir, 'qwen'))
    for (const a of tokenizer)
      await writeFile(join(dir, 'qwen', a.name), await readFile(await fetchFile(a)), { flag: 'wx' })
    libs = await python(id, paths, stage, fetchFile, cfg, job)
  } else {
    await unpack(first, dir, signal, id === 'basalt' ? ['--strip-components', '1'] : [])
    if (id === 'poly') {
      let src
      const verify = async (file, active) => {
        src = await verifyPoly(file, rel, stage, active)
      }
      const archive = await fetchFile({ ...rel.files[1], verify })
      if (!src) await verify(archive, signal)
      await preparePoly(rel, paths.home, src, signal)
    }
    libs = await python(id, paths, stage, fetchFile, cfg, job)
  }
  for (const file of [
    paths.exe,
    paths.server,
    paths.python,
    ...(id === 'basalt' ? [] : [paths.tool]),
  ]) {
    if (!(await stat(file)).isFile()) throw Error('缺少引擎组件 ' + file)
  }
  const env = deviceEnv(job.target, envFor(dir, libs))
  job.step('检查命令行服务')
  if (id === 'ninfer')
    await run(paths.python, ['-s', '-m', 'tools.convert', '--help'], dir, env, signal)
  else await run(paths.python, ['-s', '-m', 'serve.server', '--help'], paths.home, env, signal)
  if (id !== 'basalt' && id !== 'ninfer')
    await run(paths.python, ['-s', paths.tool, '--help'], paths.home, env, signal)
  await run(paths.exe, id === 'basalt' ? ['--list-flags'] : ['--help'], paths.home, env, signal)
  await rm(stage, { recursive: true, force: true })
  await rm(join(dir, 'cache'), { recursive: true, force: true })
  return { libs }
}

// Install server binaries and their DLLs in a fresh version directory.
// Do not run any scripts or installers shipped inside the archives.
async function installNative(id, rel, paths, stage, fetchFile, job) {
  const { dir, exe } = paths,
    { signal } = job
  const required = []
  for (const [index, asset] of rel.files.entries()) {
    const source = await fetchFile(asset)
    const dest = join(stage, String(index))
    job.step(index ? '解压 CUDA 依赖' : '解压推理引擎')
    await unpack(source, dest, signal)
    for (const f of await readdir(dest, { recursive: true, withFileTypes: true })) {
      signal.throwIfAborted()
      if (!f.isFile()) continue
      const name = f.name
      if (id === 'betelgeuse' && name.toLowerCase() === 'llama-cli-impl.dll') continue
      if (
        !/^[\w.-]+\.dll$/i.test(name) &&
        !(
          index === 0 &&
          (name === nativeBin[id] ||
            (id === 'tandem' && name === 'llama-server.exe') ||
            (id === 'betelgeuse' &&
              [
                'AUTHORS',
                'NVIDIA-EULA.txt',
                'THIRD_PARTY_LICENSES',
                'CONTRIBUTING-Inkling.md',
              ].includes(name)) ||
            /^licen[cs]e[\w.-]*$/i.test(name))
        )
      )
        continue
      const target = join(dir, name)
      if (existsSync(target)) throw Error('安装包包含重复文件 ' + name)
      await rename(join(f.parentPath, name), target)
      if (/\.dll$/i.test(name)) required.push(name)
    }
  }
  if (!existsSync(exe) || !required.length) throw Error('未找到完整的推理服务')
  if (
    rel.files.length > 1 &&
    !['ggml-cuda', 'cudart64_', 'cublas64_', 'cublasLt64_'].every((s) =>
      required.some((n) => n.toLowerCase().startsWith(s.toLowerCase())),
    )
  )
    throw Error('CUDA 依赖不完整')
  job.step('验证引擎和运行环境')
  const verify = async (flag) => {
    try {
      const { stdout, stderr } = await exec(exe, [flag], {
        cwd: dir,
        env: deviceEnv(job.target, envFor(dir, [dir])),
        windowsHide: true,
        timeout: 45000,
        signal,
        maxBuffer: 2097152,
      })
      return stdout + '\n' + stderr
    } catch (e) {
      signal.throwIfAborted()
      throw Error('引擎启动检查失败 · ' + (e.stderr?.trim() || e.message).slice(-220))
    }
  }
  const help = await verify('--help')
  if (
    id === 'betelgeuse' &&
    !['--alias', '--shard', '--cors-origins', '--no-webui', '--kv-host-mib', '--fit-target'].every(
      (flag) => help.includes(flag),
    )
  )
    throw Error('Betelgeuse 服务缺少必要启动选项')
  if (!help.includes('--port')) throw Error('未检测到兼容的服务命令')
  if (
    (rel.files.length > 1 || id === 'betelgeuse') &&
    !/CUDA\d+:/i.test(await verify('--list-devices'))
  )
    throw Error('引擎未能识别 CUDA 显卡，请检查 NVIDIA 驱动')
  await rm(stage, { recursive: true, force: true })
  return { required, libs: [dir] }
}
