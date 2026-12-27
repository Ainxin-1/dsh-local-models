import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { createChatNavigation } from '../ui/local-chat.js'

const route = { provider: 'local-m-test', model: 'm_test' }

function fixture(t, draft = true) {
  const store = new Map()
  const prev = globalThis.window
  globalThis.window = {
    localStorage: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
      removeItem: (k) => store.delete(k),
    },
  }
  t.after(() => {
    if (prev === undefined) delete globalThis.window
    else globalThis.window = prev
  })
  const list = { phase: 'ready', ids: [], byId: {} }
  const group = { workspaceId: 'work', path: '/test', sessionIds: [] }
  const groups = { phase: 'ready', items: [group], archivedSessionIds: [] }
  const subs = new Set()
  const publish = () => {
    for (const cb of subs) cb()
  }
  const add = (id, blank = true) => {
    list.ids.unshift(id)
    list.byId[id] = { id, cwd: group.path, blank, retainedBy: {} }
    group.sessionIds.unshift(id)
    publish()
  }
  let current
  const retain = (id, delta) => {
    const holds = list.byId[id].retainedBy
    holds.mainView = (holds.mainView || 0) + delta
    publish()
  }
  const openSession = (id) => {
    retain(id, 1)
    if (current) retain(current, -1)
    current = id
  }
  add('original', draft)
  openSession('original')
  const created = [],
    calls = [],
    cleanups = []
  let navigation
  const services = {
    layout: {
      panelInfo: { getSnapshot: () => ({ activePanelId: null }) },
      beginNavigation() {
        navigation?.abort()
        navigation = new AbortController()
        return navigation.signal
      },
    },
    uiWorkspace: { openSession },
    sessions: {
      list: {
        getSnapshot: () => list,
        subscribe(cb) {
          subs.add(cb)
          return () => subs.delete(cb)
        },
      },
      async refresh() {},
      async using(id, opts, cb) {
        assert.equal(opts.source, 'mainView')
        retain(id, 1)
        try {
          await cb()
        } finally {
          retain(id, -1)
        }
      },
      async create(request) {
        created.push(request)
        if (request.sessionId) return request.sessionId
        const id = 'normal-' + created.length
        add(id)
        return id
      },
    },
    workspaces: { list: { getSnapshot: () => groups } },
    modelDirectories: {
      directoryFor: () => ({ load: async () => ({ routable: true, current: route }) }),
    },
  }
  const ctx = {
    get: (name) => services[name],
    effect: (fn) => cleanups.push(fn()),
    inject: (_, fn) => fn(ctx),
  }
  const call = async (op, args) => {
    assert.equal(op, 'beginChat')
    calls.push(args)
    if (!args.draftId) add('local-' + calls.length)
    return { ok: true, sessionId: args.draftId || 'local-' + calls.length, ...route }
  }
  const setup = () => createChatNavigation(ctx, call)
  const dispose = () => cleanups.splice(0).forEach((fn) => fn())
  t.after(dispose)
  let open = setup()
  return {
    launch: () => open('m_test', 22),
    async newSession() {
      // Native New first tries to reuse the newest member blank.
      const id = list.ids.find((id) => list.byId[id].blank && group.sessionIds.includes(id))
      openSession(id)
      await setImmediate()
    },
    reload() {
      dispose()
      open = setup()
    },
    current: () => current,
    created,
    calls,
    store,
    list,
    group,
    groups,
    subs,
    services,
    publish,
    openSession,
    dispose,
  }
}

test('card and ordinary unsent drafts remain independent across reload and reuse', async (t) => {
  const f = fixture(t)
  await f.launch()
  assert.equal(f.current(), 'local-1')
  assert.deepEqual(f.calls[0], { id: 'm_test', pid: 22, workspaceId: 'work' })
  assert.deepEqual(JSON.parse([...f.store.values()][0]), [['local-1', 'm_test']])
  f.reload()
  await f.newSession()
  assert.equal(f.current(), 'original')
  assert.deepEqual(f.created, [{ workspaceId: 'work', sessionId: 'original' }])
  await f.launch()
  await setImmediate()
  assert.equal(f.calls[1].draftId, 'local-1')
  assert.equal(f.current(), 'local-1')
  assert.equal(f.created.length, 1)
  f.list.byId['local-1'].blank = false
  f.publish()
  assert.equal(f.store.size, 0)
  assert.equal(f.subs.size, 0)
  await f.newSession()
  assert.equal(f.current(), 'original')
  await f.launch()
  assert.equal(f.calls[2].draftId, undefined)
  assert.equal(f.current(), 'local-3')
})

test('ordinary New creates a fresh default when no eligible draft remains', async (t) => {
  const f = fixture(t, false)
  await f.launch()
  await f.newSession()
  assert.equal(f.current(), 'normal-1')
  assert.deepEqual(f.created, [{ workspaceId: 'work' }])
})

test('never restore an archived blank or a draft in another workspace', async (t) => {
  const f = fixture(t)
  f.groups.archivedSessionIds.push('original')
  f.groups.items.push({ workspaceId: 'elsewhere', path: '/other', sessionIds: ['other'] })
  f.list.ids.unshift('other')
  f.list.byId.other = { blank: true, cwd: '/other', retainedBy: {} }
  await f.launch()
  await f.newSession()
  assert.deepEqual(f.created, [{ workspaceId: 'work' }])
  assert.equal(f.current(), 'normal-1')
})

test('a later navigation wins while a default session is being prepared', async (t) => {
  const f = fixture(t)
  await f.launch()
  let complete
  f.services.sessions.create = () =>
    new Promise((resolve) => {
      complete = resolve
    })
  await f.newSession()
  f.services.layout.beginNavigation()
  complete('original')
  await setImmediate()
  assert.equal(f.current(), 'local-1')
  f.dispose()
  assert.equal(f.subs.size, 0)
})

test('a stale model directory cannot expose a fallback selection', async (t) => {
  const f = fixture(t)
  f.services.modelDirectories.directoryFor = () => ({
    load: async () => ({ routable: true, current: { provider: 'cloud', model: 'other' } }),
  })
  await assert.rejects(f.launch(), /会话模型尚未同步/)
  assert.equal(f.current(), 'original')
  await f.newSession()
  assert.equal(f.current(), 'original')
})

test('an ambiguous workspace fails before creating a session', async (t) => {
  const f = fixture(t)
  f.groups.items.push({ workspaceId: 'second', path: '/other', sessionIds: [] })
  f.list.byId.original.retainedBy = {}
  await assert.rejects(f.launch(), /目标工作区/)
  assert.equal(f.calls.length, 0)
})
