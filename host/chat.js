import { checkProvider } from './providers.js'
import { discover } from './connections.js'
import { chatTimings } from './timings.js'

// An ungrouped blank has an inert composer in Harness. Let the controller
// attach a fresh session up front. Omit sessionId to avoid claiming a draft.
// Never call selectModel, which saves a global default.
export function localChats(ctx, current) {
  const timings = chatTimings()
  const off = ctx.on?.('session/event', (session, event) => timings.event(session.id, event), {
    global: true,
  })

  async function create({ id, pid, workspaceId, draftId }) {
    const controller = ctx.get('sessionController')
    const agents = ctx.get('agents')
    const llm = ctx.get('llm')
    if (
      !controller?.create ||
      !agents?.get ||
      !llm?.isModelInCatalog ||
      !llm.resolveCallConfig ||
      !ctx.on
    )
      throw Error('当前 Harness 不支持为新会话单独指定模型，请检查会话服务')
    const registry = ctx.get('workspaceRegistry')
    const workspace = registry?.get?.(workspaceId)
    if (!workspace?.path || !workspace.sessionIds?.includes)
      throw Error('请先在 Harness 打开一个工作区')
    const live = current()
    function verify() {
      if (
        !live ||
        live.service !== current()?.service ||
        live.model.id !== id ||
        !pid ||
        live.pid !== pid
      )
        throw Error('模型已停止或重新启动，请刷新后重试')
      return checkProvider(ctx, live.model)
    }
    const route = verify()
    const model = live.model
    const ids = await discover(model.port, model.source, model.lanAccess ? model.apiKey : null)
    if (!ids.includes(route.model)) throw Error('本地服务没有提供选定的模型，请重新启动')
    if (!(await llm.isModelInCatalog(route.provider, route.model)))
      throw Error('模型还未出现在对话菜单，请同步菜单后重试')
    await llm.resolveCallConfig(route)
    verify()
    // Only revisit an unsent card draft with this exact route. A supplied id
    // never authorizes changing a pre-existing session's model or preset.
    if (
      typeof draftId === 'string' &&
      workspace.sessionIds.includes(draftId) &&
      !registry.archivedSessionIds?.includes(draftId) &&
      agents.turnBoundaryOf
    ) {
      const existing = agents.get(draftId) ?? (await controller.resolveAgent?.(draftId))?.agent
      verify()
      const selected = existing?.model?.current?.()
      if (selected?.provider === route.provider && selected.model === route.model) {
        const boundary = agents.turnBoundaryOf(existing.session)
        if (boundary.openTurnStartSeq === null && boundary.lastTurn === 0)
          return { ok: true, sessionId: draftId, ...route }
      }
    }
    const previous = new Set(workspace.sessionIds)
    const { sessionId } = await controller.create({ workspaceId })
    verify()
    if (!sessionId || !registry.get(workspaceId)?.sessionIds?.includes(sessionId))
      throw Error('新会话未能加入工作区，已取消打开')
    if (previous.has(sessionId)) throw Error('宿主返回了已有会话，已保留原模型和草稿')
    const agent = agents.get(sessionId)
    if (!agent?.model?.select || !agent.model.current)
      throw Error('新会话无法指定本地模型，已取消打开')
    agent.model.select(route)
    const saved = agent.model.current()
    if (saved?.provider !== route.provider || saved.model !== route.model)
      throw Error('新会话的模型选择未生效，已取消打开')
    return { ok: true, sessionId, ...route }
  }
  return {
    create,
    timings,
    dispose() {
      if (typeof off === 'function') off()
    },
  }
}
