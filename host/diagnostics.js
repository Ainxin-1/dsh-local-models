export function redact(value) {
  return String(value ?? '')
    .slice(-32768)
    .split(/\r?\n/)
    .slice(-100)
    .map((line) => {
      if (
        /^(?:端口响应与本次启动的模型不匹配|基础算术对话校验未通过|对话自检未返回消息|显存不足|引擎退出，代码 -?\d+|(?:对话自检失败 · |本地对话请求失败 )HTTP \d{3})$/.test(
          line,
        )
      )
        return line
      // Bodies may span lines or begin before the log tail. Never export arbitrary text.
      if (
        /client[-_]?secret|secret|password|authorization|cookie|(?:api[-_]?key|token)\s*["']?\s*[=:]|bearer\s+/i.test(
          line,
        )
      )
        return '[已隐藏凭据]'
      if (
        !/^(?:\s*(?:\d+[.:/ -]+)*\s*)?(?:[IWD]\s+)?(?:ggml\w*|llama\w*|load_tensors|print_info|srv\s+|slot\s+|CUDA\b|Vulkan\b|Metal\b|n_ctx\b|n_batch\b|prompt eval time|eval time|error\b|warning\b|EADDRINUSE|ENOSPC|out of memory)/i.test(
          line,
        )
      )
        return '[已隐藏日志内容]'
      if (
        /(?:^|\s|["'])((?:system[_ -]?)?prompt|messages?|content|tool_calls?|user_input|chat_template|response)["']?\s*[:=]/i.test(
          line,
        )
      )
        return '[已隐藏请求内容]'
      const known = diagnose(line)
      if (!known.title.startsWith('未识别')) {
        if (known.title === '显存或内存不足') return '显存或内存不足 (out of memory)'
        return known.title + (known.detail ? ' · ' + known.detail : '')
      }
      // Return only numeric telemetry, never echo partial request lines.
      const fields = line.match(
        /\b(?:n_ctx(?:_slot|_per_seq)?|n_parallel|n_seq_max|n_batch|n_ubatch|n_tokens|n_past|truncated|(?:prompt )?eval time|total time|draft acceptance)\s*[:=]\s*\d+(?:\.\d+)?(?:\s*ms)?|\b\d+(?:\.\d+)?\s+(?:MiB|GiB|tokens per second|tok\/s)|\bHTTP [1-5]\d\d\b/gi,
      )
      return fields?.join(' · ') || '[已隐藏日志内容]'
    })
    .filter((line, i, all) => i === 0 || line !== all[i - 1])
    .join('\n')
}
const issues = [
  [
    /EADDRINUSE|address already in use|failed to bind|端口.*(?:占用|冲突)/i,
    '端口冲突',
    '停止模型后重新分配端口并同步菜单。',
    'port',
  ],
  [
    /context (?:window|length|size).*(?:exceed|limit|small)|exceed.*(?:context|n_ctx|token)|too (?:many tokens|long)|\d+\s*(?:tokens?)?\s*(?:>|超过)\s*\d+|上下文.*(?:超|不足)|prompt is too long/i,
    '上下文超限',
    '先精简工具或压缩对话，再选用已验证的更大窗口。手动设置不会自动覆盖。',
  ],
  [
    /out of (?:device |gpu |host )?memory|cudaErrorMemoryAllocation|failed to allocate|cannot allocate memory|VK_ERROR_OUT_OF_DEVICE_MEMORY|显存不足|内存不足/i,
    '显存或内存不足',
    '释放其他负载，降低上下文或切换到更小量化。',
    'auto',
  ],
  [
    /driver version|nvcuda|cudart|cuda_error|no cuda|no kernel image|驱动|DLL.*(?:missing|not found)/i,
    '驱动或运行库不兼容',
    '检查设备、驱动版本和引擎后端，或切回上个可用版本。',
  ],
  [
    /invalid magic|invalid (?:gguf|tensor)|unexpected (?:eof|end of file)|truncat|tensor.*out of bounds|SHA-256|文件损坏|分片.*缺|不是.*GGUF/i,
    '模型文件异常',
    '核对文件大小、所有分片和 SHA-256，保留原件后重新下载。',
  ],
  [/ENOSPC|空间不足/i, '磁盘空间不足', '检查下载及解压目录，迁移闲置文件。'],
]
export function diagnose(text) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .reverse()
  for (const line of lines) {
    for (const [re, title, advice, repair] of issues)
      if (re.test(line)) {
        const pair =
          line.match(/(\d{3,})\s*(?:tokens?)?\s*(?:>|超过)\s*(\d{3,})/i) ||
          line.match(/(\d{3,})\s*tokens?.{0,80}exceed.{0,80}?(\d{3,})/i)
        return {
          title,
          advice,
          repair,
          ...(pair && title === '上下文超限'
            ? { detail: pair[1] + ' > ' + pair[2] + ' tokens' }
            : {}),
        }
      }
  }
  return { title: '未识别到常见故障', advice: '请核对引擎版本、设备、模型路径和最近的错误。' }
}
