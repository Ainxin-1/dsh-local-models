// Observe only the first ordinary request in a turn. Keep a bounded set of
// numeric samples in memory. The session key is discarded at stream start.
export function chatTimings(now = Date.now) {
  const starts = new Map()
  const samples = new Map()
  function event(id, event) {
    if (event.type === 'turn/start') starts.set(id, { at: now(), turn: event.data?.turn })
    if (event.type === 'turn/end') starts.delete(id)
  }
  function begin(opts, id, engine) {
    const start = starts.get(opts.sessionId)
    if (!start || opts.purpose) return
    starts.delete(opts.sessionId)
    const sent = now()
    const row = {
      turn: start.turn,
      engine,
      prepareMs: sent - start.at,
      tools: opts.tools?.length || 0,
      systemChars: opts.system?.length || 0,
    }
    for (const message of opts.messages || []) {
      if (message.role !== 'system') continue
      if (typeof message.content === 'string') row.systemChars += message.content.length
      else if (Array.isArray(message.content))
        for (const block of message.content) row.systemChars += block.text?.length || 0
    }
    let first, last
    return {
      observe(chunk) {
        if (chunk?.type === 'text-delta' && chunk.text) {
          last = now()
          first ??= last
        }
        if (chunk?.type === 'usage' && chunk.usage) {
          const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = chunk.usage
          if (Number.isFinite(inputTokens))
            row.input = inputTokens + (cacheReadTokens || 0) + (cacheWriteTokens || 0)
          if (Number.isFinite(cacheReadTokens)) row.cached = cacheReadTokens
          if (Number.isFinite(outputTokens)) row.output = outputTokens
        }
      },
      finish() {
        if (first == null) return
        row.firstMs = first - sent
        row.generationMs = last - first
        row.at = now()
        samples.set(id, [row, ...(samples.get(id) || [])].slice(0, 4))
      },
    }
  }
  return { event, begin, recent: (id) => samples.get(id), remove: (id) => samples.delete(id) }
}

// Parse only aggregate server timings. Never retain prompt or reply text.
export function latestTiming(log) {
  const pending = new Map()
  let last
  for (const line of log.split(/\r?\n/)) {
    const event = line.match(
      /prompt processing,.*?progress =\s*([\d.]+).*?([\d.]+) tokens per second/,
    )
    if (event) last = { progress: Number(event[1]), pp: Number(event[2]) }
    const m = line.match(
      /(prompt )?eval time\s*=\s*([\d.]+)\s*ms\s*\/\s*(\d+) tokens?.*?([\d.]+) tokens per second/,
    )
    if (!m) continue
    const id = line.match(/\btask\s+(\d+)/)?.[1] || 'single'
    const [, prompt, ms, count, tps] = m
    if (prompt) pending.set(id, { pp: Number(tps), promptMs: Number(ms), input: Number(count) })
    else if (Number(tps) > 0 && Number(count) > 1)
      last = { ...pending.get(id), tps: Number(tps), output: Number(count) }
  }
  return last
}

export async function measure({
  port,
  alias,
  key,
  signal,
  prompt,
  limit = 96,
  wallOnly = false,
  allowUnknown = false,
  minOutput = 4,
  prefix = '/v1',
}) {
  const start = performance.now()
  const r = await fetch('http://127.0.0.1:' + port + prefix + '/chat/completions', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(65000)]),
    headers: {
      'content-type': 'application/json',
      ...(key ? { authorization: 'Bearer ' + key } : {}),
    },
    body: JSON.stringify({
      model: alias,
      messages: [{ role: 'user', content: prompt }],
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0,
      cache_prompt: false,
      max_tokens: limit,
      chat_template_kwargs: { enable_thinking: false },
    }),
  })
  if (!r.ok) {
    const reader = r.body?.getReader()
    let error = ''
    try {
      if (reader) error = new TextDecoder().decode((await reader.read()).value?.subarray(0, 4096))
    } finally {
      await reader?.cancel().catch(() => {})
    }
    if (/out of (?:device |gpu |host )?memory|cudaMalloc|failed to allocate|显存不足/i.test(error))
      throw Error('显存不足')
    throw Error('本地对话请求失败 HTTP ' + r.status)
  }
  let firstMs,
    lastMs,
    usage,
    timing,
    done,
    text = '',
    rest = '',
    size = 0,
    finish
  for await (const chunk of r.body.pipeThrough(new TextDecoderStream())) {
    size += chunk.length
    if (size > 2097152) throw Error('测速响应超出限制')
    const lines = (rest + chunk).split('\n')
    rest = lines.pop()
    for (const line of lines) {
      if (!line.startsWith('data:')) continue
      const value = line.slice(5).trim()
      if (value === '[DONE]') {
        done = true
        continue
      }
      if (!value) continue
      const x = JSON.parse(value)
      if (x.error) throw Error('本地引擎报告推理错误')
      const c = x.choices?.[0]
      if (c?.delta?.content) {
        firstMs ??= performance.now() - start
        lastMs = performance.now() - start
        text += c.delta.content
      }
      finish ||= c?.finish_reason
      usage = x.usage ?? usage
      timing = x.timings ?? timing
    }
  }
  if (!firstMs || !text.trim() || (!done && !finish)) throw Error('未收到完整的可见回复')
  if (/\uFFFD|[\x00-\x08\x0e-\x1f]|(\S{4,})\1{7}/.test(text)) throw Error('回复乱码或重复')
  if (wallOnly) timing = undefined
  const output = timing?.predicted_n ?? usage?.completion_tokens
  const input = timing?.prompt_n ?? usage?.prompt_tokens
  const duration = wallOnly ? lastMs : performance.now() - start
  const tps =
    timing?.predicted_per_second ?? ((output - 1) * 1000) / Math.max(1, duration - firstMs)
  const pp = timing?.prompt_per_second ?? (input * 1000) / firstMs
  if (
    (!allowUnknown &&
      ![tps, pp, firstMs, output, input].every((x) => Number.isFinite(x) && x > 0)) ||
    (output != null && output < minOutput)
  )
    throw Error('有效测速数据不足')
  return {
    tps: Number.isFinite(tps) && tps > 0 && (!wallOnly || lastMs - firstMs >= 1) ? tps : null,
    pp: Number.isFinite(pp) && pp > 0 ? pp : null,
    firstMs,
    output,
    input,
    text,
    estimated: !timing?.prompt_per_second || !timing?.predicted_per_second,
  }
}

export async function sample(opts, step) {
  step('预热')
  const warm = await measure({
    ...opts,
    prompt: 'What is 17 plus 26? Answer with the words "The result is" and then the number.',
    limit: 32,
  })
  if (!/\b43\b/.test(warm.text)) throw Error('基础算术校验未通过')
  const texts = [
    'Write a Python function called dedupe that removes duplicate words from a list while keeping the original order. Start directly with def dedupe. Include an example and explain the time complexity.',
    'Project notes. The reference code is RIVER-731. ' +
      'The team builds desktop software for drawing simple diagrams and exporting them to SVG. '.repeat(
        opts.small ? 3 : 32,
      ) +
      '\nStart the answer with the reference code. Then give five concrete steps to improve export quality. Use English.',
  ]
  const result = []
  for (const [i, prompt] of texts.entries()) {
    step(i ? '长输入与检索' : '代码生成')
    const v = await measure({ ...opts, prompt })
    if (
      (v.output == null ? v.text.length < 40 : v.output < 20) ||
      !(i ? /RIVER-731/i : /def\s+dedupe\s*\(/).test(v.text) ||
      /\uFFFD|[\x00-\x08\x0e-\x1f]|(\S{4,})\1{7}/.test(v.text)
    )
      throw Error((i ? '检索' : '代码') + '输出校验未通过')
    result.push(v)
  }
  const [a, b] = result
  return {
    ok: true,
    pp: b.pp,
    firstMs: b.firstMs,
    tps: a.tps && b.tps ? (a.output + b.output) / (a.output / a.tps + b.output / b.tps) : null,
    shortFirstMs: a.firstMs,
    estimated: a.estimated || b.estimated,
    input: b.input,
    quality: 3,
    unstable:
      b.firstMs > 30000 ||
      (b.tps != null && b.tps < 2) ||
      (b.pp != null && b.pp < Math.min(28800, opts.contextSize * 0.75) / 240),
  }
}
