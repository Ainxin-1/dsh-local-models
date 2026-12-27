// Harness requires workspace membership for an enabled composer, but its
// New Session action then reuses the newest blank in that workspace. Track
// only drafts opened by this card. No text or model credentials are stored.
const key = '@ainxin/dsh-local-models/blank-v1'

function readDrafts() {
  try {
    const rows = JSON.parse(window.localStorage.getItem(key) || '[]')
    return new Map(
      rows.filter(
        (row) =>
          Array.isArray(row) && row.length === 2 && row.every((id) => typeof id === 'string'),
      ),
    )
  } catch {
    return new Map()
  }
}

export function createChatNavigation(ctx, call) {
  const pending = readDrafts()
  const counts = new Map()
  const opening = new Set()
  let unsubscribe,
    disposed = false,
    hasMain = false

  function save() {
    try {
      if (pending.size) window.localStorage.setItem(key, JSON.stringify([...pending]))
      else window.localStorage.removeItem(key)
    } catch {
      // Sandboxed clients may only support an in-memory draft list.
    }
  }

  async function restoreOrdinary(id) {
    const sessions = ctx.get('sessions')
    const layout = ctx.get('layout')
    const current = () => {
      const row = sessions.list.getSnapshot().byId[id]
      return (
        !disposed &&
        pending.has(id) &&
        !opening.has(id) &&
        row?.blank &&
        row.retainedBy?.mainView &&
        !row.running
      )
    }
    if (!current() || layout?.panelInfo?.getSnapshot().activePanelId != null) return
    const list = sessions.list.getSnapshot()
    const groups = ctx.get('workspaces').list.getSnapshot()
    const group = groups.items.find((w) => w.sessionIds.includes(id))
    if (groups.phase !== 'ready' || list.phase !== 'ready' || !group) return
    const ordinary = list.ids.find((other) => {
      const row = list.byId[other]
      return (
        row?.blank &&
        !row.running &&
        !pending.has(other) &&
        row.cwd === group.path &&
        group.sessionIds.includes(other) &&
        !groups.archivedSessionIds.includes(other)
      )
    })
    const signal = layout?.beginNavigation?.()
    const fresh = await sessions.create({
      workspaceId: group.workspaceId,
      ...(ordinary ? { sessionId: ordinary } : {}),
    })
    if (!signal?.aborted && current() && !pending.has(fresh))
      ctx.get('uiWorkspace').openSession(fresh)
  }

  function watch(sessions) {
    if (disposed || !pending.size || unsubscribe || !sessions?.list.subscribe) return
    function changed() {
      const list = sessions.list.getSnapshot()
      if (list.phase !== 'ready') return
      const size = pending.size
      for (const id of pending.keys()) {
        const row = list.byId[id]
        if (!row?.blank || row.running) {
          pending.delete(id)
          counts.delete(id)
          continue
        }
        // New Session acquires another main-view reference before releasing
        // the previous one. Ignore initial restoration and explicit card opens.
        const count = row.retainedBy?.mainView || 0
        if (hasMain && count > (counts.get(id) ?? count) && !opening.has(id))
          queueMicrotask(() => restoreOrdinary(id).catch((e) => console.warn(e.message)))
        counts.set(id, count)
      }
      hasMain ||= list.ids.some((id) => list.byId[id]?.retainedBy?.mainView)
      if (size !== pending.size) save()
      if (!pending.size) {
        unsubscribe?.()
        unsubscribe = undefined
      }
    }
    unsubscribe = sessions.list.subscribe(changed)
    changed()
  }

  // The plugin can load before the client has installed the sessions service.
  if (pending.size) ctx.inject?.(['sessions'], (scope) => watch(scope.get('sessions')))
  ctx.effect?.(() => () => {
    disposed = true
    unsubscribe?.()
    pending.clear()
  })

  return async function openLocalChat(id, pid) {
    const sessions = ctx.get('sessions')
    const workspace = ctx.get('uiWorkspace')
    const groups = ctx.get('workspaces')?.list
    const directories = ctx.get('modelDirectories')
    if (
      !sessions?.using ||
      !sessions.refresh ||
      !sessions.create ||
      !sessions.list.subscribe ||
      !workspace?.openSession ||
      !directories?.directoryFor ||
      !groups
    )
      throw Error('当前 Harness 无法确认会话模型，请检查客户端版本')
    const list = sessions.list.getSnapshot()
    const workspaces = groups.getSnapshot()
    if (list.phase !== 'ready' || workspaces.phase !== 'ready')
      throw Error('工作区尚未加载，请稍后重试')
    const current = list.ids.find((key) => list.byId[key]?.retainedBy?.mainView)
    const target =
      workspaces.items.find((w) => w.sessionIds.includes(current)) ||
      (workspaces.items.length === 1 && workspaces.items[0])
    if (!target) throw Error('请先打开目标工作区的会话，再从模型卡片开始对话')
    const { workspaceId } = target
    const draftId = list.ids.find(
      (key) =>
        pending.get(key) === id &&
        target.sessionIds.includes(key) &&
        list.byId[key]?.blank &&
        !workspaces.archivedSessionIds.includes(key),
    )
    const signal = ctx.get('layout')?.beginNavigation?.()
    const r = await call(
      'beginChat',
      { id, pid, workspaceId, ...(draftId ? { draftId } : {}) },
      signal,
    )
    if (!r.ok) throw Error(r.error)
    const { sessionId } = r
    opening.add(sessionId)
    try {
      await sessions.refresh()
      await sessions.using(sessionId, { source: 'mainView', signal }, async () => {
        const state = await directories.directoryFor(sessionId).load()
        signal?.throwIfAborted()
        if (
          !state.routable ||
          state.current?.provider !== r.provider ||
          state.current.model !== r.model
        )
          throw Error('会话模型尚未同步，已取消打开。请刷新后重试')
        const group = groups.getSnapshot().items.find((w) => w.workspaceId === workspaceId)
        if (!group?.sessionIds.includes(sessionId)) throw Error('工作区尚未同步，请稍后重试')
        workspace.openSession(sessionId)
      })
    } finally {
      opening.delete(sessionId)
      const row = sessions.list.getSnapshot().byId[sessionId]
      if (!disposed && row?.blank) {
        pending.set(sessionId, id)
        counts.set(sessionId, row.retainedBy?.mainView || 0)
        save()
        watch(sessions)
      }
    }
  }
}
