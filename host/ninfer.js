import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs'
import { open, rename, mkdir, statfs, unlink } from 'node:fs/promises'
import { join, dirname, basename, isAbsolute } from 'node:path'
import { layout, envFor } from './core-install.js'
import { commit } from './ninfer-assets.js'
import { killTree } from './runtime.js'

export function compatible(m) {
  return !!(
    m &&
    !m.missing &&
    m.architecture === 'qwen35' &&
    /bonsai[._ -]?2(?:[._]5)?[._ -]+27b[._ -].*ptq1_0(?:[._ -].*)?\.gguf$/i.test(
      basename(m.path || ''),
    )
  )
}
export function location(entry, m) {
  if (!compatible(m) || !/^[-\w]+$/.test(m.id) || !isAbsolute(m.path) || /^[/\\]{2}/.test(m.path))
    throw Error('请选择本机 Bonsai 27B PTQ1_0 文件')
  const { size, mtimeMs } = statSync(m.path)
  const mtp = m.launch?.hasDraftHead ?? /[._ -]mtp[._ -]/i.test(basename(m.path))
  const key = createHash('sha256')
    .update(JSON.stringify([commit, m.path, size, mtimeMs, mtp]))
    .digest('hex')
    .slice(0, 20)
  const dir = join(dirname(entry.dir), 'ninfer-models')
  return { dir, size, mtp, file: join(dir, m.id + '-' + key + '.ninfer') }
}
function valid(file, size) {
  const st = statSync(file, { throwIfNoEntry: false })
  if (!st?.isFile() || st.size < size * 0.8) return false
  const fd = openSync(file, 'r')
  try {
    const head = Buffer.alloc(8)
    return readSync(fd, head) === 8 && head.equals(Buffer.from('NINFER\0\x04'))
  } finally {
    closeSync(fd)
  }
}
export function copyInfo(entry, m) {
  const x = location(entry, m)
  const ready = valid(x.file, x.size)
  return { ...x, ready, bytes: ready ? statSync(x.file).size : undefined }
}
export async function publish(entry, m, x, part) {
  if (dirname(part) !== x.dir || location(entry, m).file !== x.file || !valid(part, x.size))
    throw Error('转换副本校验失败或源文件已变化')
  // Reserve the destination exclusively, even on volumes without hard links.
  const slot = await open(x.file, 'wx')
  try {
    await slot.close()
    await rename(part, x.file)
  } catch (e) {
    await unlink(x.file).catch(() => {})
    throw e
  }
}
export function convertArgs(dir, m, mtp, part) {
  const qwen = join(dir, 'qwen')
  return [
    '-s',
    '-m',
    'tools.convert',
    '--model',
    qwen,
    '--recipe',
    'bonsai2_27b_ternary',
    '--source',
    'ternary=' + m.path,
    '--components',
    mtp ? 'text,mtp' : 'text',
    '--resource',
    'chat_template.jinja=' + join(qwen, 'chat_template.jinja'),
    ...(mtp ? ['--proposal'] : []),
    '--name',
    mtp ? 'Bonsai-2.5-27B' : 'Bonsai-2-27B',
    '--out',
    part,
    '--device',
    'cpu',
    '--rows-per-chunk',
    '512',
  ]
}
export async function convert(entry, m, job) {
  const x = copyInfo(entry, m)
  if (x.ready) return x.file
  await mkdir(x.dir, { recursive: true })
  const space = await statfs(x.dir)
  if (space.bavail * space.bsize < x.size + 1024 ** 3)
    throw Error('副本目录可用空间不足，请预留模型大小加 1 GiB')
  const part = join(x.dir, m.id + '.staging-' + randomUUID() + '.ninfer')
  const { dir } = entry
  const { python } = layout(dir, 'ninfer')
  const signal = AbortSignal.any([job.signal, AbortSignal.timeout(3300000)])
  job.step('正在转换文本副本', x.size)
  const scratch = () =>
    readdirSync(x.dir)
      .filter((f) => f.startsWith('.' + basename(part) + '.') && f.endsWith('.tmp'))
      .map((f) => join(x.dir, f))
  const timer = setInterval(() => {
    try {
      const f = scratch()[0]
      if (f) job.done = Math.min(x.size, statSync(f, { throwIfNoEntry: false })?.size || 0)
    } catch {}
  }, 1200)
  try {
    signal.throwIfAborted()
    await new Promise((resolve, reject) => {
      const proc = spawn(python, convertArgs(dir, m, x.mtp, part), {
        cwd: dir,
        env: { ...envFor(dir), OMP_NUM_THREADS: '4' },
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      })
      let tail = ''
      proc.stderr.on('data', (chunk) => {
        tail = (tail + chunk).slice(-480)
      })
      const cancel = () => {
        if (proc.pid && proc.exitCode === null) killTree(proc.pid)
      }
      signal.addEventListener('abort', cancel, { once: true })
      proc.once('error', reject)
      proc.once('close', (code) => {
        signal.removeEventListener('abort', cancel)
        if (signal.aborted) reject(Error(job.signal.aborted ? '转换已取消' : '转换超时'))
        else if (code) reject(Error('转换失败 · ' + (tail.trim() || code)))
        else resolve()
      })
    })
    signal.throwIfAborted()
    await publish(entry, m, x, part)
    return x.file
  } finally {
    clearInterval(timer)
    for (const f of [part, part + '.conversion.json', ...scratch()]) await unlink(f).catch(() => {})
  }
}
