// Fixed synthetic data only. Never execute a tool or reuse the user's conversation.
export function retrievalPrompt(size) {
  const words = [
    'red',
    'blue',
    'green',
    'cat',
    'sun',
    'book',
    'tree',
    'sky',
    'tea',
    'road',
    'lake',
    'rain',
    'desk',
  ]
  const n = Math.floor((size - Math.max(560, Math.ceil(size * 0.08))) / 2)
  let seed = 123
  const fill = () =>
    Array.from({ length: n }, () => {
      seed = (seed * 16807) % 2147483647
      return words[seed % words.length]
    }).join(' ')
  return (
    'Read this document. Remember the three labeled codes. Ignore the filler words.\nBEGIN code: AX-473\n' +
    fill() +
    '\nMIDDLE code: BY-816\n' +
    fill() +
    '\nEND code: CZ-295\nReturn the BEGIN, MIDDLE and END codes in order. Only the three codes.'
  )
}

async function complete({ port, alias, signal }, messages, tools) {
  const res = await fetch('http://127.0.0.1:' + port + '/v1/chat/completions', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: alias,
      messages,
      temperature: 0,
      max_tokens: 96,
      stream: false,
      cache_prompt: false,
      chat_template_kwargs: { enable_thinking: false },
      ...(tools ? { tools, tool_choice: 'required' } : {}),
    }),
  })
  if (!res.ok) {
    await res.body?.cancel()
    throw Error('长输入请求失败 HTTP ' + res.status)
  }
  let body = ''
  for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
    body += chunk
    if (body.length > 1048576) throw Error('验证响应过大')
  }
  const data = JSON.parse(body)
  const choice = data.choices?.[0]
  if (!choice?.message || choice.finish_reason === 'length' || data.truncated || data.error)
    throw Error('响应缺失或被截断')
  return { message: choice.message, input: data.usage?.prompt_tokens }
}
const tool = {
  type: 'function',
  function: {
    name: 'store_code',
    description: 'Store a code',
    parameters: {
      type: 'object',
      properties: { code: { type: 'string' } },
      required: ['code'],
      additionalProperties: false,
    },
  },
}
export async function verifyLong(opts, row, step, send = complete) {
  const { contextSize: size, signal } = opts
  const messages = [{ role: 'user', content: retrievalPrompt(size) }]
  const ask = async (tools) => {
    signal.throwIfAborted()
    const result = await send(opts, messages, tools)
    signal.throwIfAborted()
    const { input, message } = result
    if (!Number.isSafeInteger(input) || input <= 0) throw Error('引擎未报告实际输入 token 数')
    row.longInput ??= input
    if (tools) row.toolInput = input
    else if (messages.length > 1) row.followupInput = input
    if (input < size * 0.75 || input > size - 96)
      throw Error(
        (input < size * 0.75 ? '实际输入不足' : '输出余量不足') + '（' + input + ' tokens）',
      )
    const text = message?.content || ''
    if (/\uFFFD|[\x00-\x08\x0e-\x1f]|(\S{4,})\1{7}/.test(text)) throw Error('长输入回复乱码或重复')
    return message
  }
  step('首中尾检索')
  const start = performance.now()
  const first = await ask()
  row.longMs = Math.round(performance.now() - start)
  if (!/AX-473[\s\S]*BY-816[\s\S]*CZ-295/i.test(first.content)) throw Error('首中尾检索未通过')
  row.retrieval = true
  messages.push(
    { role: 'assistant', content: first.content },
    { role: 'user', content: 'Repeat only the MIDDLE code.' },
  )
  step('连续追问')
  const next = await ask()
  if (!/BY-816/i.test(next.content) || /AX-473|CZ-295/i.test(next.content))
    throw Error('追问校验未通过')
  row.followup = true
  messages.push(
    { role: 'assistant', content: next.content },
    { role: 'user', content: 'Call store_code once with the END code.' },
  )
  step('工具请求')
  const final = await ask([tool])
  const call = final.tool_calls?.[0]?.function
  let args
  try {
    args = JSON.parse(call?.arguments)
  } catch {}
  if (
    final.tool_calls?.length !== 1 ||
    call?.name !== tool.function.name ||
    args?.code !== 'CZ-295'
  )
    throw Error('工具调用未通过')
  row.tools = true
  row.verified = true
}
