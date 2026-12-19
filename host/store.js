import { readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export function atomicWrite(file, data) {
  const tmp = file + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(tmp, data, { flag: 'wx', mode: 0o600, flush: true })
    renameSync(tmp, file)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {}
    throw err
  }
}

export function openStore(dir) {
  const file = join(dir, 'models.json')
  function load() {
    try {
      const state = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
      const ids = new Set()
      if (!Array.isArray(state.models)) throw Error('缺少 models 数组')
      for (const m of state.models) {
        if (
          typeof m?.path !== 'string' ||
          typeof m.id !== 'string' ||
          !/^[-\w]+$/.test(m.id) ||
          ids.has(m.id)
        )
          throw Error('模型记录损坏或 ID 重复')
        ids.add(m.id)
      }
      return state
    } catch (err) {
      if (err.code === 'ENOENT') return { models: [], currentId: null }
      throw Error('无法读取模型清单，已阻止覆盖。' + err.message)
    }
  }
  function save(state) {
    mkdirSync(dir, { recursive: true })
    atomicWrite(file, JSON.stringify(state, null, 2) + '\n')
  }
  return { load, save }
}
