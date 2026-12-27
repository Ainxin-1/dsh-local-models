import { setTimeout as delay } from 'node:timers/promises'
import { statfs } from 'node:fs/promises'

export async function room(dir, bytes) {
  const f = await statfs(dir)
  if (f.bavail * f.bsize < bytes) throw Error('磁盘剩余空间不足，请更换目录或释放空间')
}

export function transfers() {
  const tasks = []
  let paused = false,
    rate = 0,
    due = 0,
    tail = Promise.resolve()
  async function pace(bytes, signal) {
    signal.throwIfAborted()
    if (bytes && rate) due = Math.max(performance.now(), due) + (bytes * 1000) / (rate * 1048576)
    while (paused || due > performance.now()) {
      await delay(paused ? 150 : Math.min(150, Math.ceil(due - performance.now())), null, {
        signal,
      })
    }
  }
  function use(kind, name, signal, fn) {
    const row = { kind, name }
    tasks.push(row)
    const remove = () => {
      const i = tasks.indexOf(row)
      if (i >= 0) tasks.splice(i, 1)
    }
    signal.addEventListener('abort', remove, { once: true })
    let started = false
    const promise = tail
      .then(async () => {
        await pace(0, signal)
        started = true
        return fn()
      })
      .finally(() => {
        signal.removeEventListener('abort', remove)
        remove()
      })
    tail = promise.catch(() => {})
    return new Promise((resolve, reject) => {
      const cancel = () => {
        if (!started) reject(Error('已取消排队任务'))
      }
      signal.addEventListener('abort', cancel, { once: true })
      promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
    })
  }
  return {
    use,
    pace,
    snapshot: () => ({ paused, rate, tasks: tasks.slice() }),
    set(args) {
      if (args.rate !== undefined) {
        if (![0, 1, 2, 5, 10, 20, 50, 100].includes(args.rate)) throw Error('限速值无效')
        rate = args.rate
        due = 0
      }
      if (typeof args.paused === 'boolean') paused = args.paused
      return { ok: true }
    },
  }
}
