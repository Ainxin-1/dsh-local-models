import { randomUUID } from 'node:crypto'
import { sample } from './timings.js'
export const apiPath = (source) => (source === 'Magnitude' ? '/inference/v1' : '/v1')
export const sources = [
  'Magnitude',
  'Strata',
  'PolyStrata',
  'Basalt',
  'Betelgeuse',
  'RustingStrata',
  'Atomic Engine',
  '其他本地引擎',
]
export const sourceName = (source) => (source === 'Basalt-Ada' ? 'Basalt' : source)
export async function discover(port, source, key) {
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535)
    throw Error('端口范围为 1024–65535')
  const r = await fetch('http://127.0.0.1:' + port + apiPath(source) + '/models', {
    redirect: 'error',
    ...(key ? { headers: { authorization: 'Bearer ' + key } } : {}),
    signal: AbortSignal.timeout(4500),
  })
  if (!r.ok) {
    await r.body?.cancel()
    throw Error('本地引擎返回 HTTP ' + r.status + '，请检查端口和访问限制')
  }
  let body = ''
  for await (const chunk of r.body.pipeThrough(new TextDecoderStream())) {
    body += chunk
    if (body.length > 1048576) throw Error('引擎返回的模型清单过大')
  }
  const data = JSON.parse(body)?.data
  const ids = Array.isArray(data)
    ? data
        .map((x) => x?.id)
        .filter((x) => typeof x === 'string' && /^[^\s\x00-\x1f]{1,250}$/u.test(x))
    : []
  if (!ids.length)
    throw Error('未发现可用模型，请确认本机引擎已启动并支持 ' + apiPath(source) + '/models')
  return [...new Set(ids)].slice(0, 250)
}
export async function connect(state, args) {
  const { port, remoteId, contextSize } = args
  const source = sourceName(args.source)
  if (
    !sources.includes(source) ||
    !Number.isSafeInteger(contextSize) ||
    contextSize < 512 ||
    contextSize > 1048576
  )
    throw Error('请检查引擎和实际上下文')
  if (state.models.some((m) => m.port === port)) throw Error('该端口已分配给插件管理的模型')
  if (state.connections?.some((m) => m.port === port && m.remoteId === remoteId))
    throw Error('该服务和模型已接入')
  if (!(await discover(port, source)).includes(remoteId)) throw Error('模型已变化，请重新检测')
  return {
    id: 'm_' + randomUUID(),
    source,
    remoteId,
    name: remoteId.split('/').at(-1) || remoteId,
    port,
    launch: { contextSize },
  }
}
export async function checkConnection(m, signal) {
  if (!(await discover(m.port, m.source)).includes(m.remoteId)) throw Error('模型已离线')
  return {
    ...(await sample(
      {
        alias: m.remoteId,
        prefix: apiPath(m.source),
        port: m.port,
        signal,
        contextSize: m.launch.contextSize,
        small: m.launch.contextSize < 1536,
      },
      () => {},
    )),
    at: Date.now(),
  }
}
