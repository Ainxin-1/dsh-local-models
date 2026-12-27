import { isAbsolute, join, basename, dirname, resolve } from 'node:path'
import { copyFile, lstat, link, mkdir, realpath, opendir, unlink } from 'node:fs/promises'
import { constants, createReadStream } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { readGguf } from '../gguf.js'
import { room } from './transfers.js'
import { fileRole, roleNames, menuName } from './model-files.js'

const key = (path) => (process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path))
async function digest(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}
async function folder(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || /^[/\\]{2}/.test(path))
    throw Error('请选择本机的完整目录路径')
  const dir = await realpath(path)
  if (!(await lstat(dir)).isDirectory()) throw Error('请选择目录')
  return dir
}
// Windows expands 8.3 aliases (including the usual %TEMP% path) in realpath.
// Allow those aliases only after checking every component for links/junctions.
async function plainPath(path) {
  if (key(await realpath(path)) === key(path)) return true
  if (process.platform !== 'win32' || !/~\d/.test(path)) return false
  for (let p = resolve(path); p !== dirname(p); p = dirname(p)) {
    if ((await lstat(p)).isSymbolicLink()) return false
  }
  return true
}
async function stamp(path) {
  const st = await lstat(path)
  if (!st.isFile() || !st.size || !(await plainPath(path)))
    throw Error('只支持普通文件，不支持链接')
  return { size: st.size, mtime: st.mtimeMs, dev: st.dev, ino: st.ino }
}
export async function scan({ path, duplicates }, models) {
  const rows = [],
    pending = [[await folder(path), 0]],
    sizes = new Map(),
    known = new Map(),
    reasons = []
  for (const m of models) {
    const path =
      process.platform === 'win32' && /~\d/.test(m.path)
        ? await realpath(m.path).catch(() => m.path)
        : m.path
    known.set(key(path), m)
  }
  let visited = 0,
    skipped = 0,
    limited = false
  function skip(path, reason) {
    skipped++
    if (reasons.length < 100) reasons.push({ path, reason })
  }
  outer: while (pending.length) {
    const [dir, depth] = pending.shift()
    try {
      for await (const ent of await opendir(dir)) {
        if (++visited > 10000 || rows.length >= 256) {
          limited = true
          break outer
        }
        if (ent.isSymbolicLink() || ent.name.startsWith('.')) continue
        const p = join(dir, ent.name)
        if (ent.isDirectory()) {
          if (depth < 5) pending.push([p, depth + 1])
          else limited = true
          continue
        }
        if (!ent.isFile() || !/\.(gguf|basalt)$/i.test(p)) continue
        if (fileRole(ent.name) === 'shard') {
          skip(p, roleNames.shard)
          continue
        }
        try {
          const st = await stamp(p)
          const info = /\.gguf$/i.test(p)
            ? await readGguf(p)
            : { role: 'chat', architecture: 'Basalt' }
          const role = fileRole(ent.name, info)
          if (role !== 'chat') {
            skip(p, info.error || roleNames[role])
            continue
          }
          const existing = known.get(key(p))
          const row = {
            path: existing?.path || p,
            ...menuName(ent.name),
            size: st.size,
            architecture: info.architecture,
            id: existing?.id,
            split: info.splitCount > 1,
          }
          rows.push(row)
          if (!row.split) {
            if (!sizes.has(row.size)) sizes.set(row.size, [])
            sizes.get(row.size).push(row)
          }
        } catch (e) {
          skip(p, e.code || e.message)
        }
      }
    } catch (e) {
      skip(dir, '无法读取目录 · ' + (e.code || e.message))
    }
  }
  if (duplicates) {
    for (const group of sizes.values()) {
      if (group.length < 2) continue
      const byHash = new Map()
      for (const row of group.sort((a, b) => Number(!!b.id) - Number(!!a.id))) {
        const key = await digest(row.path)
        if (byHash.has(key)) row.duplicate = byHash.get(key)
        else byHash.set(key, row.path)
      }
    }
  }
  return { ok: true, rows, limited, skipped, reasons }
}

// One short-lived, server-side preview. No arbitrary source or destination
// paths are taken from the confirmation request.
export function storage() {
  let pending
  async function preview(m, { action, dir }) {
    if (!['trash', 'move'].includes(action) || !/\.(gguf|basalt)$/i.test(m.path))
      throw Error('不支持的文件操作')
    const st = await stamp(m.path)
    if (
      /\.gguf$/i.test(m.path) &&
      ((await readGguf(m.path)).splitCount > 1 || /-\d{5}-of-\d{5}\.gguf$/i.test(m.path))
    )
      throw Error('分片模型请整组手动管理')
    const token = randomUUID()
    const dest =
      action === 'trash'
        ? join(dirname(m.path), '.dsh-trash', token + '-' + basename(m.path))
        : join(await folder(dir), basename(m.path))
    if (
      await lstat(dest).catch((e) => {
        if (e.code !== 'ENOENT') throw e
      })
    )
      throw Error('目标已存在')
    if (action === 'move') await room(dirname(dest), st.size)
    pending = { id: m.id, from: m.path, dest, action, token, st, expires: Date.now() + 120000 }
    return { ok: true, ...pending }
  }
  async function apply(m, token, commit) {
    const plan = pending
    if (
      !plan ||
      plan.token !== token ||
      plan.from !== m.path ||
      plan.id !== m.id ||
      Date.now() > plan.expires
    )
      throw Error('预览无效或已过期')
    pending = null
    const { from, dest, action, st } = plan
    const check = async () => {
      if (JSON.stringify(await stamp(from)) !== JSON.stringify(st))
        throw Error('文件已变化，请重新确认')
    }
    await check()
    if (action === 'trash') await mkdir(dirname(dest), { recursive: true })
    if (!(await plainPath(dirname(dest)))) throw Error('目标目录已变化')
    let linked = false
    if (action === 'trash') {
      try {
        await link(from, dest)
        linked = true
      } catch (err) {
        if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS'].includes(err.code)) throw err
      }
    }
    let created
    try {
      if (!linked) {
        await room(dirname(dest), st.size)
        await copyFile(from, dest, constants.COPYFILE_EXCL)
      }
      created = await stamp(dest)
      if (!linked && (await digest(from)) !== (await digest(dest)))
        throw Error('迁移校验失败，原文件已保留')
      await check()
      if (JSON.stringify(await stamp(dest)) !== JSON.stringify(created))
        throw Error('目标文件已变化')
      await commit(action, dest)
    } catch (err) {
      // Roll back only our own unchanged copy while the original is still present.
      if (created) {
        try {
          await check()
          if (JSON.stringify(await stamp(dest)) === JSON.stringify(created)) await unlink(dest)
          else throw Error('目标文件已变化')
        } catch {
          throw Error(err.message + '，请核对原件和目标文件 ' + dest)
        }
      }
      throw err
    }
    try {
      await check()
      await unlink(from)
    } catch {
      return { ok: true, warning: '清单已更新，源文件未移除，请检查 ' + from }
    }
    return { ok: true, dest }
  }
  return { preview, apply }
}
