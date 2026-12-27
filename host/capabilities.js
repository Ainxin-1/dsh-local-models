import { crc32, deflateSync } from 'node:zlib'

// Uniform synthetic PNG fixtures keep vision checks independent of user files.
function swatch(index) {
  const u32 = (n) => {
    const b = Buffer.alloc(4)
    b.writeUInt32BE(n)
    return b
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    return Buffer.concat([u32(data.length), body, u32(crc32(body))])
  }
  const raw = Buffer.alloc(64 * 193)
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) raw[y * 193 + 1 + x * 3 + index] = 255
  return (
    'data:image/png;base64,' +
    Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      chunk('IHDR', Buffer.concat([u32(64), u32(64), Buffer.from([8, 2, 0, 0, 0])])),
      chunk('IDAT', deflateSync(raw)),
      chunk('IEND', Buffer.alloc(0)),
    ]).toString('base64')
  )
}
export async function probeCapabilities({ port, alias, key, vision, signal }) {
  const result = { at: Date.now() }
  async function ask(content, params = {}) {
    const r = await fetch('http://127.0.0.1:' + port + '/v1/chat/completions', {
      signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
      redirect: 'error',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(key ? { authorization: 'Bearer ' + key } : {}),
      },
      body: JSON.stringify({
        model: alias,
        stream: false,
        temperature: 0,
        max_tokens: 128,
        messages: [{ role: 'user', content }],
        chat_template_kwargs: { enable_thinking: false },
        ...params,
      }),
    })
    if (!r.ok) {
      await r.body?.cancel()
      throw Error('HTTP ' + r.status)
    }
    const data = await r.json()
    return data.choices[0].message
  }
  const test = async (k, fn) => {
    signal.throwIfAborted()
    try {
      result[k] = !!(await fn())
    } catch {
      signal.throwIfAborted()
      result[k] = false
    }
  }
  await test('text', async () => /\b43\b/.test((await ask('17+26? Give only the number.')).content))
  await test('json', async () => {
    const m = await ask('Return JSON only. Set the key value to 43.', {
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'test',
          strict: true,
          schema: {
            type: 'object',
            properties: { value: { type: 'integer' } },
            required: ['value'],
            additionalProperties: false,
          },
        },
      },
    })
    const x = JSON.parse(m.content)
    return x.value === 43 && Object.keys(x).length === 1
  })
  await test('tools', async () => {
    const m = await ask('Call record once with value 43.', {
      tool_choice: 'required',
      tools: [
        {
          type: 'function',
          function: {
            name: 'record',
            parameters: {
              type: 'object',
              properties: { value: { type: 'integer' } },
              required: ['value'],
            },
          },
        },
      ],
    })
    const call = m.tool_calls?.[0]?.function
    return (
      m.tool_calls?.length === 1 &&
      call?.name === 'record' &&
      JSON.parse(call.arguments).value === 43
    )
  })
  await test('thinking', async () => {
    const m = await ask('Solve 19 times 13.', { chat_template_kwargs: { enable_thinking: true } })
    return !!(m.reasoning_content || m.reasoning || /<think>[\s\S]+?<\/think>/.test(m.content))
  })
  if (vision)
    await test('image', async () => {
      for (const i of [2, 0]) {
        const m = await ask([
          { type: 'image_url', image_url: { url: swatch(i) } },
          { type: 'text', text: 'What color is this square? One English word.' },
        ])
        if (!new RegExp('^' + (i === 2 ? 'blue' : 'red') + '[.!]?$', 'i').test(m.content.trim()))
          return false
      }
      return true
    })
  return result
}
