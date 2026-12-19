import { readFileSync } from 'node:fs'
import { mkdir, open, unlink } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWrite } from './store.js'

function absoluteDirectory(value) {
  const path = typeof value === 'string' ? value.trim().replace(/^"(.+)"$/, '$1') : ''
  if (
    !isAbsolute(path) ||
    path.includes('\0') ||
    (process.platform === 'win32' && !/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/?.]+[\\/][^\\/]+)/i.test(path))
  ) {
    throw Error('请输入完整的下载目录路径，或从列表中选择文件夹')
  }
  return resolve(path)
}

// Keep the location independent of the model registry and runtime files.
// An unreadable setting must never silently redirect a large download.
export function downloadDirectory(storeDir) {
  const file = join(storeDir, 'download-settings.json')
  const defaultDownloadDir = join(storeDir, 'downloads')
  let downloadDir = defaultDownloadDir
  let directoryError
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    downloadDir = absoluteDirectory(saved.downloadDir)
  } catch (err) {
    if (err.code !== 'ENOENT') {
      downloadDir = null
      directoryError = '无法读取下载目录，请重新选择并保存'
    }
  }
  const info = () => ({ downloadDir, defaultDownloadDir, directoryError })
  async function save({ path }) {
    const next = absoluteDirectory(path)
    try {
      await mkdir(next, { recursive: true })
      const probe = join(next, '.dsh-write-' + randomUUID())
      const handle = await open(probe, 'wx', 0o600)
      try {
        await handle.close()
      } finally {
        await unlink(probe)
      }
    } catch (err) {
      throw Error('无法创建或写入下载目录，请检查路径和权限（' + (err.code || err.message) + '）')
    }
    atomicWrite(file, JSON.stringify({ downloadDir: next }, null, 2) + '\n')
    downloadDir = next
    directoryError = undefined
    return { ok: true, ...info() }
  }
  return { info, save }
}
